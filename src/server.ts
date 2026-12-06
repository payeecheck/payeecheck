import { randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { extname, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import { check, type CheckDeps, type CheckInput } from './check.js';
import { listDirectory } from './directory.js';
import { logger } from './logger.js';
import { renderLookupPage } from './lookup-page.js';
import { findLookalike, paymentHistory, type PoisoningFinding } from './poison.js';
import { createChallenge, normalizeDomain, register, verifyChallenge, type ProofDeps, type Sep10Entry } from './sep10.js';
import { openStore } from './store.js';

const log = logger.child({ component: 'server' });

export type PoisoningScorer = (recipient: string) => PoisoningFinding | null;

export interface ServerDeps {
  db: DatabaseSync;
  horizonUrl?: string;
  networkPassphrase?: string;
  sep10Keypair?: Keypair;
  homeDomain?: string;
  now?: () => Date;
  poisoningFor?: (sender: string) => Promise<PoisoningScorer>;
  lookupHost?: (host: string) => Promise<{ address: string }[]>;
  proofDeps?: ProofDeps;
}

const MAX_BODY = 1_048_576;
const MAX_ROWS = 1000;
const MAX_FIELD = 256;
const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const TRUSTED_PROXIES = new Set(['127.0.0.1', '::ffff:127.0.0.1']);
const CORS_PATHS = new Set(['/v1/check', '/v1/check/batch']);
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
};

const PRIVATE_RANGES = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) PRIVATE_RANGES.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) PRIVATE_RANGES.addSubnet(net, prefix, 'ipv6');

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  return family === 0 || PRIVATE_RANGES.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const badRequest = (message: string) => new HttpError(400, 'bad_request', message);

interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
}

type Handler = (ctx: Ctx) => Promise<void> | void;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function sendError(res: ServerResponse, e: HttpError): void {
  if (e.status === 413) res.setHeader('connection', 'close');
  sendJson(res, e.status, { error: { code: e.code, message: e.message } });
}

async function sendFile(res: ServerResponse, relPath: string): Promise<void> {
  let rel: string;
  try {
    rel = decodeURIComponent(relPath);
  } catch {
    throw new HttpError(404, 'not_found', 'not found');
  }
  const file = resolve(PUBLIC_DIR, `./${rel}`);
  if (rel.includes('\0') || !file.startsWith(PUBLIC_DIR)) throw new HttpError(404, 'not_found', 'not found');
  let body: Buffer;
  try {
    body = await readFile(file);
  } catch {
    throw new HttpError(404, 'not_found', 'not found');
  }
  res.writeHead(200, { 'content-type': CONTENT_TYPES[extname(file)] ?? 'application/octet-stream' });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const tooLarge = () => new HttpError(413, 'payload_too_large', `body exceeds ${MAX_BODY} bytes`);
  if (Number(req.headers['content-length']) > MAX_BODY) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const text = await readBody(req);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw badRequest('body must be valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest('body must be a JSON object');
  return value as Record<string, unknown>;
}

function field(value: unknown, name: string, { required = false, max = MAX_FIELD } = {}): string | undefined {
  if (value === undefined || value === null || value === '') {
    if (required) throw badRequest(`${name} is required`);
    return undefined;
  }
  if (typeof value !== 'string') throw badRequest(`${name} must be a string`);
  if (value.length > max) throw badRequest(`${name} is longer than ${max} characters`);
  return value;
}

function parseCsv(body: string): CheckInput[] {
  const rows = body
    .split(/\r?\n/)
    .map((line) => line.split(',').map((cell) => cell.trim().replace(/^"(.*)"$/, '$1')))
    .filter((cells) => cells.some(Boolean));
  if (rows[0]?.[0].toLowerCase() === 'recipient') rows.shift();
  return rows.map(([recipient, expected_domain]) => ({ recipient, expected_domain }));
}

function parseJsonRecipients(value: unknown): CheckInput[] {
  if (!Array.isArray(value)) throw badRequest('recipients must be an array');
  return value.map((item) =>
    typeof item === 'string' ? { recipient: item } : { recipient: item?.recipient, expected_domain: item?.expected_domain },
  );
}

function validateRows(rows: CheckInput[]): CheckInput[] {
  if (rows.length === 0) throw badRequest('no recipients given');
  if (rows.length > MAX_ROWS) throw new HttpError(413, 'too_many_rows', `at most ${MAX_ROWS} recipients per batch`);
  return rows.map((r, i) => ({
    recipient: field(r.recipient, `row ${i + 1} recipient`, { required: true })!,
    expected_domain: field(r.expected_domain, `row ${i + 1} expected_domain`, { max: 253 }),
  }));
}

function clientIp(req: IncomingMessage): string {
  const peer = req.socket.remoteAddress ?? '';
  const forwarded = req.headers['x-forwarded-for'];
  if (TRUSTED_PROXIES.has(peer) && typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',').at(-1)!.trim();
  }
  return peer;
}

function rateLimiter(now: () => number) {
  const buckets = new Map<string, { tokens: number; at: number }>();
  return (key: string, perMinute: number): boolean => {
    const t = now();
    // ponytail: wiping all buckets bounds memory but resets every client; use an LRU if this ever triggers
    if (buckets.size > 10_000 && !buckets.has(key)) buckets.clear();
    const b = buckets.get(key) ?? { tokens: perMinute, at: t };
    b.tokens = Math.min(perMinute, b.tokens + ((t - b.at) * perMinute) / 60_000);
    b.at = t;
    buckets.set(key, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  };
}

function rateClass(path: string, url: URL): [string, number] | null {
  if (path.startsWith('/v1/register/')) return ['register', 10];
  if (path.startsWith('/v1/') || (path === '/' && url.searchParams.has('address'))) return ['api', 60];
  return null;
}

function persistSep10(db: DatabaseSync, e: Sep10Entry): 'added' | 'replaced' | null {
  const prev = db.prepare('SELECT domain, verified FROM payees WHERE address = ?').get(e.address) as
    | { domain: string; verified: number }
    | undefined;
  const other = db
    .prepare('SELECT 1 FROM payees WHERE domain = ? AND address != ? AND verified = 1 LIMIT 1')
    .get(e.domain, e.address);
  const kind = prev?.verified && prev.domain === e.domain ? null : other ? 'replaced' : 'added';
  const at = e.proof.checked_at;

  db.exec('BEGIN');
  try {
    db.prepare(
      `INSERT INTO payees (address, domain, org_name, source, proof, verified, checked_at)
       VALUES (?, ?, NULL, 'sep10', ?, 1, ?)
       ON CONFLICT (address) DO UPDATE SET
         domain = excluded.domain, source = excluded.source, proof = excluded.proof,
         verified = 1, checked_at = excluded.checked_at`,
    ).run(e.address, e.domain, JSON.stringify(e.proof), at);
    if (kind) db.prepare('INSERT INTO events (address, domain, kind, at) VALUES (?, ?, ?, ?)').run(e.address, e.domain, kind, at);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return kind;
}

export function createServer(deps: ServerDeps): Server {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  const horizonUrl = deps.horizonUrl ?? 'https://horizon.stellar.org';
  const networkPassphrase = deps.networkPassphrase ?? Networks.PUBLIC;
  const homeDomain = deps.homeDomain ?? 'localhost';
  const lookupHost = deps.lookupHost ?? ((host: string) => dnsLookup(host, { all: true, verbatim: true }));
  const poisoningFor =
    deps.poisoningFor ??
    (async (sender: string): Promise<PoisoningScorer> => {
      const history = await paymentHistory(horizonUrl, sender);
      return (recipient) => findLookalike(history, sender, recipient);
    });
  const allow = rateLimiter(() => now().getTime());

  // One poisoning lookup per sender per request, so a batch hits Horizon once.
  function checkDeps(): CheckDeps {
    const scorers = new Map<string, Promise<PoisoningScorer>>();
    return {
      now,
      horizonUrl,
      poisoning: async (sender, recipient) => {
        let scorer = scorers.get(sender);
        if (!scorer) scorers.set(sender, (scorer = poisoningFor(sender)));
        return (await scorer)(recipient);
      },
    };
  }

  function sep10(): Keypair {
    if (!deps.sep10Keypair) throw new HttpError(503, 'registration_disabled', 'registration is not configured on this server');
    return deps.sep10Keypair;
  }

  async function assertPublicHost(domain: string): Promise<void> {
    let addresses: { address: string }[] = [];
    try {
      addresses = await lookupHost(domain);
    } catch {
      // no A/AAAA records: nothing to fetch the toml from, DNS TXT may still prove it
    }
    const blocked = addresses.find((a) => isPrivateAddress(a.address));
    if (blocked) {
      throw new HttpError(422, 'private_address', `${domain} resolves to a non-public address (${blocked.address})`);
    }
  }

  const routes: Record<string, Handler> = {
    'GET /healthz': ({ res }) => {
      db.prepare('SELECT 1').get();
      sendJson(res, 200, { ok: true });
    },

    'GET /v1/check': async ({ res, url }) => {
      const q = url.searchParams;
      const input = {
        recipient: field(q.get('recipient'), 'recipient', { required: true })!,
        sender: field(q.get('sender'), 'sender'),
        expected_domain: field(q.get('expected_domain'), 'expected_domain', { max: 253 }),
      };
      sendJson(res, 200, await check(db, input, checkDeps()));
    },

    'POST /v1/check/batch': async ({ req, res, url }) => {
      const isCsv = (req.headers['content-type'] ?? '').toLowerCase().startsWith('text/csv');
      let sender = field(url.searchParams.get('sender'), 'sender');
      let rows: CheckInput[];
      if (isCsv) {
        rows = parseCsv(await readBody(req));
      } else {
        const body = await readJsonObject(req);
        sender = field(body.sender, 'sender') ?? sender;
        rows = parseJsonRecipients(body.recipients);
      }
      const d = checkDeps();
      const results = await Promise.all(validateRows(rows).map((r) => check(db, { ...r, sender }, d)));
      sendJson(res, 200, results);
    },

    'GET /v1/directory': ({ res }) => sendJson(res, 200, listDirectory(db)),

    'POST /v1/register/challenge': async ({ req, res }) => {
      const serverKeypair = sep10();
      const body = await readJsonObject(req);
      const account = field(body.account, 'account', { required: true })!;
      const domain = field(body.domain, 'domain', { required: true, max: 253 })!;
      try {
        normalizeDomain(domain);
      } catch (e) {
        throw new HttpError(400, 'invalid_domain', (e as Error).message);
      }
      let transaction: string;
      try {
        transaction = createChallenge({ serverKeypair, account, homeDomain, webAuthDomain: homeDomain, networkPassphrase });
      } catch (e) {
        throw new HttpError(400, 'invalid_account', (e as Error).message);
      }
      sendJson(res, 200, { transaction, network_passphrase: networkPassphrase });
    },

    'POST /v1/register/verify': async ({ req, res }) => {
      const serverKeypair = sep10();
      const body = await readJsonObject(req);
      const signedXdr = field(body.transaction, 'transaction', { required: true, max: 20_000 })!;
      let domain: string;
      try {
        domain = normalizeDomain(field(body.domain, 'domain', { required: true, max: 253 })!);
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(400, 'invalid_domain', (e as Error).message);
      }
      const params = { signedXdr, serverAccountId: serverKeypair.publicKey(), homeDomain, webAuthDomain: homeDomain, networkPassphrase };
      try {
        verifyChallenge(params);
      } catch (e) {
        throw new HttpError(401, 'bad_signature', (e as Error).message);
      }
      await assertPublicHost(domain);
      let entry: Sep10Entry;
      try {
        entry = await register({ ...params, domain, deps: deps.proofDeps });
      } catch (e) {
        throw new HttpError(422, 'missing_proof', (e as Error).message);
      }
      const event = persistSep10(db, entry);
      log.info(
        { event: 'register.verified', address: entry.address, domain, method: entry.proof.method, kind: event },
        'payee registered',
      );
      sendJson(res, 200, { ...entry, verified: true, event });
    },

    'GET /docs': ({ res }) => sendFile(res, 'docs.html'),
    'GET /openapi.json': ({ res }) => sendFile(res, 'openapi.json'),

    'GET /': async ({ res, url }) => {
      const address = url.searchParams.get('address')?.trim() || undefined;
      const sender = url.searchParams.get('sender')?.trim() || undefined;
      const result = address ? await check(db, { recipient: address, sender }, checkDeps()) : undefined;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(renderLookupPage({ address, sender, result }));
    },
  };

  async function dispatch({ req, res, url }: Ctx, ip: string): Promise<void> {
    const method = req.method ?? 'GET';
    const path = url.pathname;

    if (CORS_PATHS.has(path)) {
      res.setHeader('access-control-allow-origin', '*');
      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'content-type',
          'access-control-max-age': '86400',
        });
        res.end();
        return;
      }
    }

    const limit = rateClass(path, url);
    if (limit && !allow(`${limit[0]}:${ip}`, limit[1])) {
      res.setHeader('retry-after', String(Math.ceil(60 / limit[1])));
      throw new HttpError(429, 'rate_limited', 'too many requests, slow down');
    }

    if (method === 'GET' && path.startsWith('/static/')) return sendFile(res, path.slice('/static/'.length));
    const handler = routes[`${method} ${path}`];
    if (!handler) throw new HttpError(404, 'not_found', 'not found');
    await handler({ req, res, url });
  }

  return createHttpServer(async (req, res) => {
    const started = performance.now();
    const reqLog = log.child({ req_id: randomUUID() });
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    const route = url.pathname.startsWith('/static/')
      ? '/static/*'
      : routes[`${method} ${url.pathname}`] || CORS_PATHS.has(url.pathname)
        ? url.pathname
        : 'unmatched';
    let failure: unknown;

    res.on('close', () => {
      const line = { event: 'http.request', method, route, status: res.statusCode, duration_ms: Math.round(performance.now() - started) };
      if (res.statusCode >= 500) reqLog.error({ ...line, err: failure }, 'request failed');
      else reqLog.info(line, 'request served');
    });

    try {
      await dispatch({ req, res, url }, clientIp(req));
    } catch (e) {
      if (res.headersSent) {
        failure = e;
        res.destroy();
      } else if (e instanceof HttpError) {
        sendError(res, e);
      } else {
        failure = e;
        sendError(res, new HttpError(500, 'internal', 'internal error'));
      }
    }
  });
}

function main(): void {
  const db = openStore(process.env.PAYEECHECK_DB ?? './payeecheck.db');
  const secret = process.env.SEP10_SIGNING_SECRET;
  const domain = process.env.PAYEECHECK_DOMAIN;
  const host = process.env.HOST ?? '127.0.0.1';
  const port = Number(process.env.PORT ?? 8080);
  const server = createServer({
    db,
    horizonUrl: process.env.HORIZON_URL || undefined,
    networkPassphrase: process.env.NETWORK_PASSPHRASE || undefined,
    sep10Keypair: secret ? Keypair.fromSecret(secret) : undefined,
    homeDomain: domain && !domain.startsWith(':') ? domain : undefined,
  });

  server.listen(port, host, () => {
    log.info({ event: 'server.started', host, port, registration_enabled: Boolean(secret) }, 'server started');
  });

  const shutdown = (signal: string) => {
    log.info({ event: 'server.stopping', signal }, 'server stopping');
    setTimeout(() => process.exit(1), 10_000).unref();
    server.close(() => {
      db.close();
      log.info({ event: 'server.stopped' }, 'server stopped');
      process.exit(0);
    });
    server.closeIdleConnections();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

if (import.meta.main) main();
