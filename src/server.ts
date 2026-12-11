import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { Keypair, Networks, Transaction } from '@stellar/stellar-sdk';
import { accountOf, check, type CheckDeps, type CheckInput } from './check.js';
import { listDirectory } from './directory.js';
import { badRequest, clientIp, field, HttpError, rateLimiter, readBody, readJsonObject, sendError, sendFile, sendJson } from './http.js';
import { logger } from './logger.js';
import { renderLookupPage } from './lookup-page.js';
import { findLookalike, paymentHistory, type PoisoningFinding } from './poison.js';
import { createChallenge, normalizeDomain, register, type ProofDeps, type Sep10Entry, type Sep10Failure } from './sep10.js';
import { getPayee, hasEvents, hasOtherVerified, openStore, persistSep10, ping } from './store.js';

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
  proofDeps?: ProofDeps;
}

const MAX_ROWS = 1000;
// Matches the challenge's own time bounds; the SDK alone would accept it for a further 5 minutes of grace.
const CHALLENGE_TTL_MS = 300_000;
const CORS_PATHS = new Set(['/v1/check', '/v1/check/batch']);

const SEP10_STATUS: Record<Sep10Failure['code'], number> = {
  invalid_domain: 400,
  invalid_account: 400,
  bad_signature: 401,
  missing_proof: 422,
  private_address: 422,
};
const sep10Error = (f: Sep10Failure) => new HttpError(SEP10_STATUS[f.code], f.code, f.message);

interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
}

type Handler = (ctx: Ctx) => Promise<void> | void;

// RFC 4180: quoted cells may hold commas, newlines and "" for a quote. Payout exports name the first
// column in different ways, so a first row starting with one of HEADER_NAMES is a header.
const HEADER_NAMES = new Set(['recipient', 'address', 'account', 'destination', 'wallet']);

export function parseCsv(body: string): CheckInput[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quoted) {
      if (c === '"' && body[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') row.push(cell), (cell = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && body[i + 1] === '\n') i++;
      rows.push([...row, cell]), (row = []), (cell = '');
    } else cell += c;
  }
  rows.push([...row, cell]);
  const cells = rows.map((r) => r.map((x) => x.trim())).filter((r) => r.some(Boolean));
  if (HEADER_NAMES.has(cells[0]?.[0].replace(/^\uFEFF/, '').toLowerCase())) cells.shift();
  return cells.map(([recipient, expected_domain]) => ({ recipient, expected_domain: expected_domain || undefined }));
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

// A sender that is given but is not an address would silently turn the lookalike check off.
function checkSender(sender: string | undefined): string | undefined {
  if (sender !== undefined && sender.trim() && !accountOf(sender)) throw badRequest('sender must be a Stellar G… or M… address');
  return sender;
}

function rateClass(path: string, url: URL): [string, number] | null {
  if (path.startsWith('/v1/register/')) return ['register', 10];
  if (path.startsWith('/v1/') || (path === '/' && url.searchParams.has('address'))) return ['api', 60];
  return null;
}

// A revoked address proving again for the same domain is restored. Under a new domain it counts as new,
// so check() still flags it as recently changed.
function registerSep10(db: DatabaseSync, e: Sep10Entry): 'added' | 'replaced' | 'restored' | null {
  const prev = getPayee(db, e.address);
  const other = hasOtherVerified(db, e.domain, e.address);
  const sameDomain = prev?.domain === e.domain;
  const revoked = sameDomain && !prev.verified && hasEvents(db, e.address);
  const kind = sameDomain && prev.verified ? null : revoked ? 'restored' : other ? 'replaced' : 'added';
  persistSep10(db, e, kind);
  return kind;
}

export function createServer(deps: ServerDeps): Server {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  const horizonUrl = deps.horizonUrl ?? 'https://horizon.stellar.org';
  const networkPassphrase = deps.networkPassphrase ?? Networks.PUBLIC;
  const homeDomain = deps.homeDomain ?? 'localhost';
  const poisoningFor =
    deps.poisoningFor ??
    (async (sender: string): Promise<PoisoningScorer> => {
      const history = await paymentHistory(horizonUrl, sender);
      return (recipient) => findLookalike(history, sender, recipient);
    });
  const allow = rateLimiter(() => now().getTime());

  // Challenges this server issued and not yet used, by transaction hash (signatures are not part of it).
  // The account signs no domain, so this binds each challenge to the domain it was asked for and makes it
  // single-use: a signed XDR cannot be replayed or re-bound to another domain.
  // ponytail: in-memory, so a restart drops pending challenges (clients ask again); fine for one process.
  const issued = new Map<string, { domain: string; expiresAt: number }>();
  const txHash = (xdr: string) => Buffer.from(new Transaction(xdr, networkPassphrase).hash()).toString('hex');
  // The hash of a live challenge issued for this domain, or undefined. It is deleted only once registration
  // succeeds, so a client whose proof is not live yet can fix its DNS or toml and retry with the same challenge.
  function issuedChallenge(xdr: string, domain: string): string | undefined {
    let hash: string;
    try {
      hash = txHash(xdr);
    } catch {
      return undefined;
    }
    const c = issued.get(hash);
    return c && c.domain === domain && c.expiresAt > now().getTime() ? hash : undefined;
  }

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

  const routes: Record<string, Handler> = {
    'GET /healthz': ({ res }) => {
      ping(db);
      sendJson(res, 200, { ok: true });
    },

    'GET /v1/check': async ({ res, url }) => {
      const q = url.searchParams;
      const input = {
        recipient: field(q.get('recipient'), 'recipient', { required: true })!,
        sender: checkSender(field(q.get('sender'), 'sender')),
        expected_domain: field(q.get('expected_domain'), 'expected_domain', { max: 253 }),
      };
      sendJson(res, 200, await check(db, input, checkDeps()));
    },

    'POST /v1/check/batch': async ({ req, res, url }) => {
      const isCsv = /^(text|application)\/csv\b/i.test(req.headers['content-type'] ?? '');
      let sender = field(url.searchParams.get('sender'), 'sender');
      let rows: CheckInput[];
      if (isCsv) {
        rows = parseCsv(await readBody(req));
      } else {
        const body = await readJsonObject(req);
        sender = field(body.sender, 'sender') ?? sender;
        rows = parseJsonRecipients(body.recipients);
      }
      checkSender(sender);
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
      const d = normalizeDomain(domain);
      if (!d.ok) throw sep10Error(d);
      const challenge = createChallenge({ serverKeypair, account, homeDomain, webAuthDomain: homeDomain, networkPassphrase });
      if (!challenge.ok) throw sep10Error(challenge);
      const t = now().getTime();
      for (const [h, c] of issued) if (c.expiresAt <= t) issued.delete(h);
      issued.set(txHash(challenge.value), { domain: d.value, expiresAt: t + CHALLENGE_TTL_MS });
      sendJson(res, 200, { transaction: challenge.value, network_passphrase: networkPassphrase });
    },

    'POST /v1/register/verify': async ({ req, res }) => {
      const serverKeypair = sep10();
      const body = await readJsonObject(req);
      const signedXdr = field(body.transaction, 'transaction', { required: true, max: 20_000 })!;
      // Strict check first: proofDeps.allowHttp (tests) must not loosen what public input may name.
      const d = normalizeDomain(field(body.domain, 'domain', { required: true, max: 253 })!);
      if (!d.ok) throw sep10Error(d);
      const domain = d.value;
      const challengeHash = issuedChallenge(signedXdr, domain);
      if (!challengeHash) {
        throw new HttpError(401, 'bad_signature', 'challenge was not issued by this server for this domain, has expired, or was already used');
      }
      const params = { signedXdr, serverAccountId: serverKeypair.publicKey(), homeDomain, webAuthDomain: homeDomain, networkPassphrase };
      // register checks the signature before the proof, so failures map in the same order as before.
      const registered = await register({ ...params, domain, deps: deps.proofDeps, now });
      if (!registered.ok) throw sep10Error(registered);
      const entry = registered.value;
      issued.delete(challengeHash);
      const event = registerSep10(db, entry);
      log.info(
        { event: 'register.verified', address: entry.address, domain, method: entry.proof.method, kind: event },
        'payee registered',
      );
      sendJson(res, 200, { ...entry, verified: true, event });
    },

    'GET /docs': ({ res }) => sendFile(res, 'docs.html'),
    'GET /docs/api': ({ res }) => sendFile(res, 'swagger.html'),
    'GET /openapi.json': ({ res }) => sendFile(res, 'openapi.json'),

    'GET /': async ({ res, url }) => {
      const address = url.searchParams.get('address')?.trim() || undefined;
      const sender = url.searchParams.get('sender')?.trim() || undefined;
      const senderInvalid = !!sender && !accountOf(sender);
      const result = address ? await check(db, { recipient: address, sender: senderInvalid ? undefined : sender }, checkDeps()) : undefined;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(renderLookupPage({ address, sender, senderInvalid, result }));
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

    // HEAD runs the GET handler; Node drops the body of a HEAD response.
    const get = method === 'HEAD' ? 'GET' : method;
    if (get === 'GET' && path.startsWith('/static/')) return sendFile(res, path.slice('/static/'.length));
    const handler = routes[`${get} ${path}`];
    if (!handler) {
      const allowed = Object.keys(routes).filter((k) => k.endsWith(` ${path}`)).map((k) => k.split(' ')[0]);
      if (allowed.length === 0) throw new HttpError(404, 'not_found', 'not found');
      if (allowed.includes('GET')) allowed.push('HEAD');
      res.setHeader('allow', allowed.join(', '));
      throw new HttpError(405, 'method_not_allowed', `use ${allowed.join(' or ')}`);
    }
    await handler({ req, res, url });
  }

  return createHttpServer(async (req, res) => {
    const started = performance.now();
    const reqLog = log.child({ req_id: randomUUID() });
    const method = req.method ?? 'GET';
    // A request-target URL cannot parse (e.g. "//[") must get a 400, not an unhandled rejection that exits the process.
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      res.on('close', () => reqLog.info({ event: 'http.request', method, route: 'unmatched', status: res.statusCode }, 'request served'));
      sendError(res, badRequest('invalid request target'));
      return;
    }
    const route = url.pathname.startsWith('/static/')
      ? '/static/*'
      : routes[`${method === 'HEAD' ? 'GET' : method} ${url.pathname}`] || CORS_PATHS.has(url.pathname)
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
