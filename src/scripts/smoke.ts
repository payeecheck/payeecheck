// Proves the deploy-day criteria of D3a, D3c and Infra against a running server and saves the evidence.
// Run: npm run build && node dist/scripts/smoke.js https://<domain> [--out evidence/smoke.json]
// The lookalike case uses the testnet attack in evidence/poisoning.json, so the server needs HORIZON_URL on testnet.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Keypair } from '@stellar/stellar-sdk';
import type { CheckResult } from '../check.js';
import type { DirectoryRow } from '../directory.js';

const EVIDENCE = new URL('../../evidence/', import.meta.url);

export interface SmokeCheck {
  name: string;
  request: string;
  observed: unknown;
  pass: boolean;
}

const errorText = (e: unknown): string => {
  const err = e as Error & { cause?: { code?: string } };
  return err.cause?.code ? `${err.message}: ${err.cause.code}` : String(err.message ?? e);
};

export async function smoke(baseUrl: string, { timeoutMs = 15_000 } = {}): Promise<SmokeCheck[]> {
  const base = baseUrl.replace(/\/+$/, '');
  const send = (path: string, init?: RequestInit) => fetch(base + path, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const json = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const res = await send(path, init);
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as T;
  };
  const checks: SmokeCheck[] = [];
  const run = async (name: string, request: string, fn: () => Promise<[observed: unknown, pass: boolean]>) => {
    try {
      const [observed, pass] = await fn();
      checks.push({ name, request, observed, pass });
    } catch (e) {
      checks.push({ name, request, observed: errorText(e), pass: false });
    }
  };

  await run('healthz returns 200', 'GET /healthz', async () => {
    const res = await send('/healthz');
    return [`${res.status} ${await res.text()}`, res.status === 200];
  });

  let verified = '';
  await run('directory lists a verified address', 'GET /v1/directory', async () => {
    const rows = await json<DirectoryRow[]>('/v1/directory');
    verified = rows[0]?.address ?? '';
    return [{ entries: rows.length, first: rows[0] && { address: verified, domain: rows[0].domain } }, rows.length > 0];
  });

  const single = `/v1/check?recipient=${verified}`;
  await run('single check of a directory address is verified with org and domain', `GET ${single}`, async () => {
    const r = await json<CheckResult>(single);
    return [{ status: r.status, org_name: r.org_name, domain: r.domain }, r.status === 'verified' && !!r.org_name && !!r.domain];
  });

  const csv = await readFile(new URL('payout-3rows.csv', EVIDENCE), 'utf8');
  const csvRecipients = csv.split(/\r?\n/).slice(1).filter(Boolean).map((line) => line.split(',')[0].trim());
  await run('3-row CSV batch returns 3 results in row order', 'POST /v1/check/batch (text/csv, evidence/payout-3rows.csv)', async () => {
    const results = await json<CheckResult[]>('/v1/check/batch', { method: 'POST', headers: { 'content-type': 'text/csv' }, body: csv });
    const observed = results.map((r) => ({ recipient: r.recipient, status: r.status, domain: r.domain }));
    return [observed, results.length === 3 && results.every((r, i) => r.recipient === csvRecipients[i])];
  });

  await run('API docs page returns 200', 'GET /docs', async () => {
    const res = await send('/docs');
    return [`${res.status} ${res.headers.get('content-type')}`, res.status === 200];
  });

  await run('openapi.json parses', 'GET /openapi.json', async () => {
    const doc = await json<{ openapi?: string; paths?: object }>('/openapi.json');
    return [{ openapi: doc.openapi, paths: Object.keys(doc.paths ?? {}) }, typeof doc.openapi === 'string'];
  });

  const poisoning = JSON.parse(await readFile(new URL('poisoning.json', EVIDENCE), 'utf8')) as { victim: string; attacker: string };
  const cases: [name: string, recipient: string, sender: string | undefined, expected: (r: CheckResult) => boolean][] = [
    ['verified', verified, undefined, (r) => r.status === 'verified'],
    ['unknown', Keypair.random().publicKey(), undefined, (r) => r.reasons.some((x) => x.code === 'unknown')],
    ['lookalike', poisoning.attacker, poisoning.victim, (r) => r.reasons.some((x) => x.code === 'lookalike')],
  ];
  for (const [name, recipient, sender, expected] of cases) {
    const s = sender ? `&sender=${sender}` : '';
    const page = `/?address=${recipient}${s}`;
    const api = `/v1/check?recipient=${recipient}${s}`;
    await run(`lookup page and API agree: ${name}`, `GET ${page} vs GET ${api}`, async () => {
      const res = await send(page);
      const html = await res.text();
      const attr = (a: string) => html.match(new RegExp(`data-${a}="([^"]*)"`))?.[1];
      const pageResult = { http: res.status, status: attr('status'), reasons: attr('reasons') };
      const r = await json<CheckResult>(api);
      const apiResult = { status: r.status, reasons: r.reasons.map((x) => x.code).join(',') };
      const agree = pageResult.status === apiResult.status && pageResult.reasons === apiResult.reasons;
      return [{ page: pageResult, api: apiResult }, res.status === 200 && agree && expected(r)];
    });
  }

  return checks;
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { out: { type: 'string' } } });
  const baseUrl = positionals[0];
  if (positionals.length !== 1 || !/^https?:\/\//.test(baseUrl) || !URL.canParse(baseUrl)) {
    process.stderr.write('usage: node dist/scripts/smoke.js <base-url> [--out evidence/smoke.json]\n');
    process.exitCode = 2;
    return;
  }
  const checks = await smoke(baseUrl);
  const passed = checks.filter((c) => c.pass).length;
  const out = resolve(values.out ?? fileURLToPath(new URL('smoke.json', EVIDENCE)));
  const evidence = { base_url: baseUrl, created_at: new Date().toISOString(), passed: passed === checks.length, checks };
  await writeFile(out, `${JSON.stringify(evidence, null, 2)}\n`);
  for (const c of checks) process.stdout.write(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}\n      ${JSON.stringify(c.observed)}\n`);
  process.stdout.write(`\n${passed}/${checks.length} passed against ${baseUrl}; evidence in ${out}\n`);
  process.exitCode = evidence.passed ? 0 : 1;
}

if (import.meta.main) await main();
