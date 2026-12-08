import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BODY = 1_048_576;
const MAX_FIELD = 256;
const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const TRUSTED_PROXIES = new Set(['127.0.0.1', '::ffff:127.0.0.1']);
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
};

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const badRequest = (message: string) => new HttpError(400, 'bad_request', message);

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function sendError(res: ServerResponse, e: HttpError): void {
  if (e.status === 413) res.setHeader('connection', 'close');
  sendJson(res, e.status, { error: { code: e.code, message: e.message } });
}

export async function sendFile(res: ServerResponse, relPath: string): Promise<void> {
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

export async function readBody(req: IncomingMessage): Promise<string> {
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

export async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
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

export function field(value: unknown, name: string, { required = false, max = MAX_FIELD } = {}): string | undefined {
  if (value === undefined || value === null || value === '') {
    if (required) throw badRequest(`${name} is required`);
    return undefined;
  }
  if (typeof value !== 'string') throw badRequest(`${name} must be a string`);
  if (value.length > max) throw badRequest(`${name} is longer than ${max} characters`);
  return value;
}

export function clientIp(req: IncomingMessage): string {
  const peer = req.socket.remoteAddress ?? '';
  const forwarded = req.headers['x-forwarded-for'];
  if (TRUSTED_PROXIES.has(peer) && typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',').at(-1)!.trim();
  }
  return peer;
}

const MAX_BUCKETS = 10_000;

// Each hit moves its key to the end of the Map, so past the cap the least recently seen 10% are dropped
// and active clients keep their limits.
export function rateLimiter(now: () => number) {
  const buckets = new Map<string, { tokens: number; at: number }>();
  return (key: string, perMinute: number): boolean => {
    const t = now();
    if (buckets.size >= MAX_BUCKETS && !buckets.has(key)) {
      let drop = MAX_BUCKETS / 10;
      for (const k of buckets.keys()) {
        buckets.delete(k);
        if (--drop === 0) break;
      }
    }
    const b = buckets.get(key) ?? { tokens: perMinute, at: t };
    b.tokens = Math.min(perMinute, b.tokens + ((t - b.at) * perMinute) / 60_000);
    b.at = t;
    buckets.delete(key);
    buckets.set(key, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  };
}
