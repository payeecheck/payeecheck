import assert from 'node:assert/strict';
import { request } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Account, Keypair, MuxedAccount, Networks, Transaction } from '@stellar/stellar-sdk';
import type { CheckResult } from './check.js';
import { rateLimiter } from './http.js';
import { createServer, parseCsv, type ServerDeps } from './server.js';
import { openStore, upsertEntries } from './store.js';
import { isPrivateAddress, type HostResolver } from './toml-fetch.js';

const NOW = new Date('2026-12-07T12:00:00.000Z');
const networkPassphrase = Networks.TESTNET;
const PUBLIC_IP: HostResolver = async () => [{ address: '93.184.216.34', family: 4 }];

async function start(t: TestContext, deps: Partial<ServerDeps> = {}) {
  const db = deps.db ?? openStore(':memory:');
  const server = createServer({ db, now: () => NOW, poisoningFor: async () => () => null, ...deps });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown, type = 'application/json') =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': type },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return { base, db, post };
}

function seed(db: DatabaseSync, domain = 'circle.com', orgName = 'Circle'): string {
  const address = Keypair.random().publicKey();
  upsertEntries(
    db,
    [
      {
        address,
        domain,
        orgName,
        tomlUrl: `https://${domain}/.well-known/stellar.toml`,
        homeDomain: domain,
        checkedAt: '2026-10-01T00:00:00.000Z',
        verified: true,
      },
    ],
    'seeded',
  );
  return address;
}

function rawGet(base: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    request(base + '/', { path }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    })
      .on('error', reject)
      .end();
  });
}

function sign(xdr: string, signer: Keypair): string {
  const tx = new Transaction(xdr, networkPassphrase);
  tx.sign(signer);
  return tx.toXDR();
}

function registerServer(resolveHost: HostResolver, txt: Record<string, string[][]> = {}) {
  const dnsCalls: string[] = [];
  return {
    dnsCalls,
    deps: {
      sep10Keypair: Keypair.random(),
      homeDomain: 'payeecheck.test',
      networkPassphrase,
      proofDeps: {
        resolveHost,
        timeoutMs: 500,
        resolveTxt: async (host: string) => {
          dnsCalls.push(host);
          if (!txt[host]) throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
          return txt[host];
        },
      },
    } satisfies Partial<ServerDeps>,
  };
}

const attr = (html: string, name: string) => html.match(new RegExp(`${name}="([^"]*)"`))?.[1];

test('1 GET /healthz returns 200 {ok:true}', async (t) => {
  const { base } = await start(t);
  const res = await fetch(`${base}/healthz`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

test('2 GET /v1/check for a verified address returns org and domain; missing recipient is 400', async (t) => {
  const { base, db } = await start(t);
  const address = seed(db);
  const res = await fetch(`${base}/v1/check?recipient=${address}`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as CheckResult;
  assert.equal(body.status, 'verified');
  assert.equal(body.org_name, 'Circle');
  assert.equal(body.domain, 'circle.com');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');

  const missing = await fetch(`${base}/v1/check`);
  assert.equal(missing.status, 400);
  assert.equal(((await missing.json()) as { error: { code: string } }).error.code, 'bad_request');
});

test('3 POST /v1/check/batch JSON: 3 rows -> 3 results in order, sender history fetched once', async (t) => {
  let fetches = 0;
  const { db, post } = await start(t, {
    poisoningFor: async () => {
      fetches++;
      return () => null;
    },
  });
  const verified = seed(db);
  const unknown = Keypair.random().publicKey();
  const res = await post('/v1/check/batch', {
    sender: Keypair.random().publicKey(),
    recipients: [unknown, { recipient: verified, expected_domain: 'evil.example' }, 'not-an-address'],
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as CheckResult[];
  assert.deepEqual(
    body.map((r) => [r.recipient, r.reasons.map((x) => x.code)]),
    [
      [unknown, ['unknown']],
      [verified, ['domain_mismatch']],
      ['not-an-address', ['invalid']],
    ],
  );
  assert.equal(fetches, 1);
});

test('4 POST /v1/check/batch CSV: 3 rows -> 3 results', async (t) => {
  const { db, post } = await start(t);
  const a = seed(db);
  const b = seed(db, 'stellar.org', 'SDF');
  const c = Keypair.random().publicKey();
  const res = await post('/v1/check/batch', `recipient,expected_domain\r\n${a},circle.com\r\n${b}\r\n"${c}",\r\n`, 'text/csv');
  assert.equal(res.status, 200);
  const body = (await res.json()) as CheckResult[];
  assert.deepEqual(
    body.map((r) => [r.recipient, r.status]),
    [
      [a, 'verified'],
      [b, 'verified'],
      [c, 'warning'],
    ],
  );
});

test('5 batch with 1001 rows or a body over 1 MB is rejected with 413', async (t) => {
  const { base, post } = await start(t);
  const rows = Array.from({ length: 1001 }, () => Keypair.random().publicKey());
  const res = await post('/v1/check/batch', { recipients: rows });
  assert.equal(res.status, 413);
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'too_many_rows');

  // Declare the size and send no body: the server answers 413 and closes, so a client still
  // writing a real 1 MB body (as fetch does) gets EPIPE now and then instead of the response.
  const huge = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(`${base}/v1/check/batch`, {
      method: 'POST',
      headers: { 'content-type': 'text/csv', 'content-length': 1_048_577 },
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.setTimeout(2000, () => req.destroy(new Error('no 413 before the body was sent')));
    req.flushHeaders();
  });
  assert.equal(huge, 413);
});

test('6 lookup page data-status/data-reasons match the API for verified, lookalike and unknown', async (t) => {
  const victim = Keypair.random().publicKey();
  const known = Keypair.random().publicKey();
  const attacker = Keypair.random().publicKey();
  const { base, db } = await start(t, {
    poisoningFor: async (sender) => (recipient) =>
      sender === victim && recipient === attacker ? { code: 'lookalike', similar_to: known, tiny_inbound_tx: 'abc123' } : null,
  });
  const verified = seed(db);

  for (const address of [verified, attacker, Keypair.random().publicKey()]) {
    const qs = `sender=${victim}`;
    const api = (await (await fetch(`${base}/v1/check?recipient=${address}&${qs}`)).json()) as CheckResult;
    const page = await fetch(`${base}/?address=${address}&${qs}`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.equal(attr(html, 'data-status'), api.status);
    assert.equal(attr(html, 'data-reasons'), api.reasons.map((r) => r.code).join(','));
    assert.match(html, /role="status"/);
  }
  const lookalike = await (await fetch(`${base}/?address=${attacker}&sender=${victim}`)).text();
  assert.equal(attr(lookalike, 'data-reasons'), 'unknown,lookalike');
  assert.ok(lookalike.includes(known));
});

test('7 lookup page escapes a hostile address param', async (t) => {
  const { base } = await start(t);
  const hostile = '"><script>alert(1)</script><img src=x onerror=alert(2)>';
  const html = await (await fetch(`${base}/?address=${encodeURIComponent(hostile)}`)).text();
  assert.ok(!html.includes('<script>alert(1)'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.equal(attr(html, 'data-status'), 'warning');
  assert.equal(attr(html, 'data-reasons'), 'invalid');
});

test('8 register e2e: challenge -> sign -> verify with DNS TXT proof -> check returns verified', async (t) => {
  const client = Keypair.random();
  const domain = 'demo-biz.example';
  const { deps } = registerServer(PUBLIC_IP, { [domain]: [[`payeecheck-verification=${client.publicKey()}`]] });
  const { base, post } = await start(t, deps);

  const challenge = await post('/v1/register/challenge', { account: client.publicKey(), domain });
  assert.equal(challenge.status, 200);
  const { transaction, network_passphrase } = (await challenge.json()) as { transaction: string; network_passphrase: string };
  assert.equal(network_passphrase, networkPassphrase);

  const verify = await post('/v1/register/verify', { transaction: sign(transaction, client), domain });
  assert.equal(verify.status, 200);
  const entry = (await verify.json()) as { address: string; domain: string; event: string; proof: { method: string } };
  assert.equal(entry.address, client.publicKey());
  assert.equal(entry.proof.method, 'dns_txt');
  assert.equal(entry.event, 'added');

  const checked = (await (await fetch(`${base}/v1/check?recipient=${client.publicKey()}`)).json()) as CheckResult;
  assert.equal(checked.status, 'verified');
  assert.equal(checked.domain, domain);

  const directory = (await (await fetch(`${base}/v1/directory`)).json()) as { address: string; proof: { method: string } }[];
  assert.equal(directory.find((d) => d.address === client.publicKey())?.proof.method, 'dns_txt');
});

test('9 register for a domain resolving to 10.0.0.1 -> 422, toml never fetched, nothing stored', async (t) => {
  const client = Keypair.random();
  const domain = 'rebind.example';
  const resolved: string[] = [];
  const resolveHost: HostResolver = async (host) => {
    resolved.push(host);
    return [{ address: '203.0.113.9', family: 4 }, { address: '10.0.0.1', family: 4 }];
  };
  const reg = registerServer(resolveHost, {
    [domain]: [[`payeecheck-verification=${client.publicKey()}`]],
  });
  const { db, post } = await start(t, reg.deps);
  const { transaction } = (await (await post('/v1/register/challenge', { account: client.publicKey(), domain })).json()) as {
    transaction: string;
  };
  const res = await post('/v1/register/verify', { transaction: sign(transaction, client), domain });
  assert.equal(res.status, 422);
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'private_address');
  // the guard ran in the toml fetch's own socket lookup; a valid DNS TXT proof does not override it
  assert.deepEqual(resolved, [domain]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payees').get()!.n, 0);

  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.5.4', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', '::127.0.0.1', '64:ff9b::7f00:1', '64:ff9b::a9fe:a9fe', '64:ff9b::10.0.0.1', '2002:7f00:1::1', '2002:a9fe:a9fe::', '64:ff9b:1::1', '2001:0:4136:e378::1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::1', '2001:db8::1']) assert.equal(isPrivateAddress(ip), false, ip);
});

test('9b re-registering a revoked address for the same domain records restored', async (t) => {
  const client = Keypair.random();
  const domain = 'demo-biz.example';
  const { deps } = registerServer(PUBLIC_IP, { [domain]: [[`payeecheck-verification=${client.publicKey()}`]] });
  const { db, post } = await start(t, deps);
  const registerOnce = async () => {
    const { transaction } = (await (await post('/v1/register/challenge', { account: client.publicKey(), domain })).json()) as {
      transaction: string;
    };
    const res = await post('/v1/register/verify', { transaction: sign(transaction, client), domain });
    assert.equal(res.status, 200);
    return ((await res.json()) as { event: string | null }).event;
  };

  assert.equal(await registerOnce(), 'added');
  assert.equal(await registerOnce(), null);
  db.prepare('UPDATE payees SET verified = 0 WHERE address = ?').run(client.publicKey());
  db.prepare("INSERT INTO events (address, domain, kind, at) VALUES (?, ?, 'revoked', ?)").run(client.publicKey(), domain, NOW.toISOString());
  assert.equal(await registerOnce(), 'restored');
  const kinds = db.prepare('SELECT kind FROM events WHERE address = ? ORDER BY id').all(client.publicKey()).map((r) => r.kind);
  assert.deepEqual(kinds, ['added', 'revoked', 'restored']);
  assert.equal(db.prepare('SELECT verified FROM payees WHERE address = ?').get(client.publicKey())!.verified, 1);
});

test('10 register with a challenge signed by another key -> 401', async (t) => {
  const client = Keypair.random();
  const { deps } = registerServer(PUBLIC_IP);
  const { post } = await start(t, deps);
  const { transaction } = (await (await post('/v1/register/challenge', { account: client.publicKey(), domain: 'x.example' })).json()) as {
    transaction: string;
  };
  const res = await post('/v1/register/verify', { transaction: sign(transaction, Keypair.random()), domain: 'x.example' });
  assert.equal(res.status, 401);
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'bad_signature');
});

test('11 rate limit: 11th register call in a minute -> 429; registration without a key -> 503', async (t) => {
  const { post } = await start(t);
  const statuses: number[] = [];
  for (let i = 0; i < 11; i++) statuses.push((await post('/v1/register/challenge', {})).status);
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(503));
  assert.equal(statuses[10], 429);
});

test('11b rate limiter past 10k IPs evicts the least recently seen, recent and active clients stay limited', () => {
  const allow = rateLimiter(() => 0);
  for (let i = 0; i < 10_000; i++) assert.equal(allow(`ip${i}`, 1), true); // exactly at the cap
  assert.equal(allow('ip0', 1), false); // ip0 is active again, so it is now the most recently seen
  assert.equal(allow('newcomer', 1), true); // at the cap: evicts the oldest 10%
  assert.equal(allow('newcomer2', 1), true); // a full wipe would also have forgotten everyone below
  assert.equal(allow('ip9999', 1), false);
  assert.equal(allow('ip0', 1), false);
  assert.equal(allow('ip1', 1), true); // least recently seen, evicted, so it starts with a fresh bucket
});

test('12 /static serves public files and refuses path traversal', async (t) => {
  const { base } = await start(t);
  const docs = await fetch(`${base}/static/docs.html`);
  assert.equal(docs.status, 200);
  assert.match(docs.headers.get('content-type')!, /text\/html/);
  for (const path of ['/static/..%2f..%2fpackage.json', '/static/%2e%2e/%2e%2e/package.json', '/static/../../package.json', '/static/%00']) {
    assert.equal(await rawGet(base, path), 404, path);
  }
});

test('13 CORS preflight on /v1/check and /v1/check/batch', async (t) => {
  const { base } = await start(t);
  for (const path of ['/v1/check', '/v1/check/batch']) {
    const res = await fetch(base + path, {
      method: 'OPTIONS',
      headers: { origin: 'https://wallet.example', 'access-control-request-method': 'POST' },
    });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.match(res.headers.get('access-control-allow-methods')!, /POST/);
  }
});

test('14 /docs and /openapi.json are served', async (t) => {
  const { base } = await start(t);
  assert.equal((await fetch(`${base}/docs`)).status, 200);
  const spec = (await (await fetch(`${base}/openapi.json`)).json()) as { openapi: string; paths: Record<string, unknown> };
  assert.equal(spec.openapi, '3.1.0');
  assert.ok(spec.paths['/v1/check/batch']);
});

test('15 an unparseable request target gets 400 and the server keeps serving', async (t) => {
  const { base } = await start(t);
  const { port } = new URL(base);
  for (const target of ['//[', 'http://[', 'http://a:b@/', '//[::1]x']) {
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(port), '127.0.0.1', () => socket.end(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
      let data = '';
      socket.on('data', (d) => (data += d)).on('end', () => resolve(data)).on('error', reject);
    });
    assert.match(reply, /^HTTP\/1\.1 400 /, target);
  }
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});

test('16 a signed challenge is single-use, bound to its domain, and expires with its time bounds', async (t) => {
  const client = Keypair.random();
  const victim = 'victim.example';
  const attacker = 'attacker.example';
  const txt = `payeecheck-verification=${client.publicKey()}`;
  const { deps } = registerServer(PUBLIC_IP, { [victim]: [[txt]], [attacker]: [[txt]] });
  let clock = NOW.getTime();
  const { post } = await start(t, { ...deps, now: () => new Date(clock) });
  const signedFor = async (domain: string) => {
    const r = await post('/v1/register/challenge', { account: client.publicKey(), domain });
    return sign(((await r.json()) as { transaction: string }).transaction, client);
  };
  const verify = async (transaction: string, domain: string) => {
    const r = await post('/v1/register/verify', { transaction, domain });
    return [r.status, ((await r.json()) as { error?: { code: string } }).error?.code] as const;
  };

  const signed = await signedFor(victim);
  assert.deepEqual(await verify(signed, attacker), [401, 'bad_signature'], 'cannot be re-bound to another domain');
  assert.deepEqual((await verify(signed, victim))[0], 200);
  assert.deepEqual(await verify(signed, victim), [401, 'bad_signature'], 'cannot be replayed');

  const late = await signedFor(victim);
  clock += 300_001;
  assert.deepEqual(await verify(late, victim), [401, 'bad_signature'], 'expires after 300 s, no SDK grace');

  const foreign = Keypair.random();
  const { createChallenge } = await import('./sep10.js');
  const notIssued = createChallenge({ serverKeypair: foreign, account: client.publicKey(), homeDomain: 'payeecheck.test', webAuthDomain: 'payeecheck.test', networkPassphrase });
  assert.ok(notIssued.ok);
  assert.deepEqual(await verify(sign(notIssued.value, client), victim), [401, 'bad_signature'], 'not issued by this server');
});

test('16b a challenge stays usable after a missing proof, so the client can fix its DNS and retry', async (t) => {
  const client = Keypair.random();
  const domain = 'slow-dns.example';
  const txt: Record<string, string[][]> = {};
  const { deps } = registerServer(PUBLIC_IP, txt);
  const { post } = await start(t, deps);
  const r = await post('/v1/register/challenge', { account: client.publicKey(), domain });
  const signed = sign(((await r.json()) as { transaction: string }).transaction, client);
  assert.equal((await post('/v1/register/verify', { transaction: signed, domain })).status, 422);
  txt[domain] = [[`payeecheck-verification=${client.publicKey()}`]];
  assert.equal((await post('/v1/register/verify', { transaction: signed, domain })).status, 200);
});

test('17 an address registered under a new domain is recently_changed for 30 days', async (t) => {
  const client = Keypair.random();
  const txt = [[`payeecheck-verification=${client.publicKey()}`]];
  const { deps } = registerServer(PUBLIC_IP, { 'old.example': txt, 'brand-new.example': txt });
  let clock = NOW.getTime();
  const { base, post } = await start(t, { ...deps, now: () => new Date(clock) });
  const register = async (domain: string) => {
    const r = await post('/v1/register/challenge', { account: client.publicKey(), domain });
    const transaction = sign(((await r.json()) as { transaction: string }).transaction, client);
    assert.equal((await post('/v1/register/verify', { transaction, domain })).status, 200);
  };
  const reasons = async () =>
    ((await (await fetch(`${base}/v1/check?recipient=${client.publicKey()}`)).json()) as CheckResult).reasons.map((r) => r.code);

  await register('old.example');
  clock += 40 * 86_400_000;
  assert.deepEqual(await reasons(), []);
  await register('brand-new.example');
  assert.deepEqual(await reasons(), ['recently_changed']);
  clock += 31 * 86_400_000;
  assert.deepEqual(await reasons(), []);
});

test('18 parseCsv follows RFC 4180 and recognises common header names', () => {
  assert.deepEqual(parseCsv('recipient,expected_domain\r\nGA,circle.com\r\n\r\nGB\n'), [
    { recipient: 'GA', expected_domain: 'circle.com' },
    { recipient: 'GB', expected_domain: undefined },
  ]);
  for (const header of ['address,domain', '﻿Recipient', 'Destination,expected', 'wallet']) {
    assert.deepEqual(parseCsv(`${header}\nGA`).map((r) => r.recipient), ['GA'], header);
  }
  assert.deepEqual(parseCsv('GA,"circle.com, Inc"\nGB,"a""b.com"\nGC,"two\nlines"'), [
    { recipient: 'GA', expected_domain: 'circle.com, Inc' },
    { recipient: 'GB', expected_domain: 'a"b.com' },
    { recipient: 'GC', expected_domain: 'two\nlines' },
  ]);
  assert.deepEqual(parseCsv(' GA , circle.com ,extra'), [{ recipient: 'GA', expected_domain: 'circle.com' }]);
});

test('18b application/csv is read as CSV', async (t) => {
  const { post } = await start(t);
  const res = await post('/v1/check/batch', 'recipient\nGABC\n', 'application/csv');
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as unknown[]).length, 1);
});

test('19 HEAD works wherever GET does; a wrong method on a known route is 405 with Allow', async (t) => {
  const { base } = await start(t);
  const head = await fetch(`${base}/healthz`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal((await fetch(`${base}/static/payee-check.js`, { method: 'HEAD' })).status, 200);

  const wrong = await fetch(`${base}/v1/check/batch`);
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get('allow'), 'POST');
  assert.equal(((await wrong.json()) as { error: { code: string } }).error.code, 'method_not_allowed');
  assert.equal((await fetch(`${base}/healthz`, { method: 'DELETE' })).headers.get('allow'), 'GET, HEAD');
  assert.equal((await fetch(`${base}/nope`)).status, 404);
});

test('20 a muxed sender is decoded for the lookalike check; a garbage sender is a 400, not a skipped check', async (t) => {
  const sender = Keypair.random().publicKey();
  const seen: string[] = [];
  const { base, post } = await start(t, { poisoningFor: async (s) => (seen.push(s), () => null) });
  const muxed = new MuxedAccount(new Account(sender, '0'), '42').accountId();
  assert.equal((await fetch(`${base}/v1/check?recipient=${Keypair.random().publicKey()}&sender=${muxed}`)).status, 200);
  assert.deepEqual(seen, [sender]);

  for (const res of [
    await fetch(`${base}/v1/check?recipient=GABC&sender=garbage`),
    await post('/v1/check/batch?sender=garbage', 'GABC', 'text/csv'),
    await post('/v1/check/batch', { sender: 'garbage', recipients: ['GABC'] }),
  ]) {
    assert.equal(res.status, 400);
  }
  const page = await (await fetch(`${base}/?address=GABC&sender=garbage`)).text();
  assert.match(page, /lookalike check did not run/);
});

test('21 openapi.json: every operation exists on the server, every $ref resolves, real responses carry the required fields', async (t) => {
  const { base } = await start(t);
  const spec = (await (await fetch(`${base}/openapi.json`)).json()) as {
    paths: Record<string, Record<string, unknown>>;
    components: { schemas: Record<string, { required?: string[] }> };
  };
  for (const [path, ops] of Object.entries(spec.paths)) {
    for (const method of Object.keys(ops)) {
      const res = await fetch(base + path, { method: method.toUpperCase(), headers: { 'content-type': 'application/json' }, body: method === 'get' ? undefined : '{}' });
      assert.ok(![404, 405].includes(res.status), `${method.toUpperCase()} ${path} -> ${res.status}`);
    }
  }
  const text = JSON.stringify(spec);
  for (const [, ref] of text.matchAll(/"\$ref":"#\/([^"]+)"/g)) {
    const target = ref.split('/').reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], spec);
    assert.ok(target, `unresolved $ref #/${ref}`);
  }
  const result = (await (await fetch(`${base}/v1/check?recipient=GABC`)).json()) as Record<string, unknown>;
  for (const key of spec.components.schemas.CheckResult.required!) assert.ok(key in result, `CheckResult.${key}`);

  const explorer = await fetch(`${base}/docs/api`);
  assert.equal(explorer.status, 200);
  assert.match(await explorer.text(), /SwaggerUIBundle\(\{\s*url: '\/openapi\.json'/);
});
