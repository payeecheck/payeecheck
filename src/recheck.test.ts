import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { recheck, type RecheckDeps } from './recheck.js';
import { openStore, upsertEntries } from './store.js';
import { verifyDomain } from './verify.js';

// One local server plays the domain's stellar.toml and Horizon; tests mutate it between runs.
async function fixture(t: TestContext) {
  const state = { accounts: [] as string[], homeDomains: {} as Record<string, string>, tomlStatus: 200, horizonDown: new Set<string>() };
  const server = createServer((req, res) => {
    if (req.url === '/.well-known/stellar.toml') {
      res.statusCode = state.tomlStatus;
      res.setHeader('content-type', 'text/plain');
      res.end(`ACCOUNTS = [${state.accounts.map((a) => `"${a}"`).join(', ')}]\n`);
      return;
    }
    const id = req.url?.match(/^\/accounts\/([A-Z0-9]+)$/)?.[1] ?? '';
    res.setHeader('content-type', 'application/json');
    if (state.horizonDown.has(id)) {
      res.statusCode = 500;
      res.end(JSON.stringify({ status: 500 }));
    } else if (id in state.homeDomains) {
      res.end(JSON.stringify({ id, account_id: id, sequence: '1', home_domain: state.homeDomains[id] }));
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({ status: 404 }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const domain = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const deps: RecheckDeps = { horizonUrl: `http://${domain}`, allowHttp: true, timeoutMs: 500 };

  const list = (...addresses: string[]) => {
    for (const a of addresses) {
      if (!state.accounts.includes(a)) state.accounts.push(a);
      state.homeDomains[a] = domain;
    }
  };
  const unlist = (a: string) => {
    state.accounts = state.accounts.filter((x) => x !== a);
  };

  const db = openStore(':memory:');
  t.after(() => db.close());
  const [a, b] = [Keypair.random().publicKey(), Keypair.random().publicKey()];
  list(a, b);
  upsertEntries(db, await verifyDomain(domain, deps), 'seeded');

  return { db, deps, state, domain, a, b, list, unlist };
}

const verifiedOf = (db: DatabaseSync, address: string) =>
  (db.prepare('SELECT verified FROM payees WHERE address = ?').get(address) as { verified: number } | undefined)?.verified;
const eventsOf = (db: DatabaseSync, address: string) =>
  db.prepare('SELECT kind, at FROM events WHERE address = ? ORDER BY id').all(address) as { kind: string; at: string }[];

test('an address dropped from the toml is revoked with a timestamped event', async (t) => {
  const { db, deps, a, b, unlist } = await fixture(t);
  unlist(b);

  const summary = await recheck(db, deps);

  assert.deepEqual(summary, { domains: 1, skipped: 0, added: 0, replaced: 0, revoked: 1, restored: 0 });
  assert.equal(verifiedOf(db, a), 1);
  assert.equal(verifiedOf(db, b), 0);
  const last = eventsOf(db, b).at(-1);
  assert.equal(last?.kind, 'revoked');
  assert.ok(!Number.isNaN(Date.parse(last!.at)));
});

test('an unreachable toml skips the domain and revokes nothing', async (t) => {
  const { db, deps, state, a, b } = await fixture(t);
  state.tomlStatus = 500;

  const summary = await recheck(db, deps);

  assert.equal(summary.skipped, 1);
  assert.equal(summary.revoked, 0);
  assert.equal(verifiedOf(db, a), 1);
  assert.equal(verifiedOf(db, b), 1);
});

test('a new verified address on an existing domain is recorded as replaced', async (t) => {
  const { db, deps, list } = await fixture(t);
  const c = Keypair.random().publicKey();
  list(c);

  const summary = await recheck(db, deps);

  assert.equal(summary.replaced, 1);
  assert.equal(verifiedOf(db, c), 1);
  assert.deepEqual(eventsOf(db, c).map((e) => e.kind), ['replaced']);
});

test('a Horizon error for one address leaves that row unchanged', async (t) => {
  const { db, deps, state, b } = await fixture(t);
  const before = { ...(db.prepare('SELECT * FROM payees WHERE address = ?').get(b) as object) };
  state.horizonDown.add(b);
  state.homeDomains[b] = 'attacker.example';

  const summary = await recheck(db, deps);

  assert.equal(summary.revoked, 0);
  assert.deepEqual({ ...(db.prepare('SELECT * FROM payees WHERE address = ?').get(b) as object) }, before);
  assert.deepEqual(eventsOf(db, b).map((e) => e.kind), ['seeded']);
});

test('a revoked address listed again is restored', async (t) => {
  const { db, deps, b, list, unlist } = await fixture(t);
  unlist(b);
  await recheck(db, deps);
  list(b);

  const summary = await recheck(db, deps);

  assert.equal(summary.restored, 1);
  assert.equal(verifiedOf(db, b), 1);
  assert.deepEqual(eventsOf(db, b).map((e) => e.kind), ['seeded', 'revoked', 'restored']);
});

test('a sep10 entry is revoked when its domain proof is gone and kept while the toml lists it', async (t) => {
  const { db, deps, domain, list } = await fixture(t);
  const [kept, lost] = [Keypair.random().publicKey(), Keypair.random().publicKey()];
  const add = db.prepare(`INSERT INTO payees (address, domain, org_name, source, proof, verified, checked_at)
    VALUES (?, ?, NULL, 'sep10', '{}', 1, '2026-12-01T00:00:00.000Z')`);
  add.run(kept, domain);
  add.run(lost, domain);
  list(kept);
  const noTxt = async (): Promise<string[][]> => {
    throw Object.assign(new Error('queryTxt ENOTFOUND'), { code: 'ENOTFOUND' });
  };

  const summary = await recheck(db, { ...deps, resolveTxt: noTxt });

  assert.equal(summary.revoked, 1);
  assert.equal(verifiedOf(db, kept), 1);
  assert.equal(verifiedOf(db, lost), 0);
  assert.deepEqual(eventsOf(db, lost).map((e) => e.kind), ['revoked']);
});

test('a sep10 entry is not revoked when the lookup that proved it is down', async (t) => {
  const { db, deps, state, domain } = await fixture(t);
  const [byToml, byTxt] = [Keypair.random().publicKey(), Keypair.random().publicKey()];
  const add = db.prepare(`INSERT INTO payees (address, domain, org_name, source, proof, verified, checked_at)
    VALUES (?, ?, NULL, 'sep10', ?, 1, '2026-12-01T00:00:00.000Z')`);
  add.run(byToml, domain, '{"method":"toml"}');
  add.run(byTxt, domain, '{"method":"dns_txt"}');
  state.tomlStatus = 500;
  const failTxt = (code: string) => async (): Promise<string[][]> => {
    throw Object.assign(new Error(`queryTxt ${code}`), { code });
  };

  await recheck(db, { ...deps, resolveTxt: failTxt('ESERVFAIL') });
  assert.equal(verifiedOf(db, byToml), 1, 'DNS outage must not revoke');
  assert.equal(verifiedOf(db, byTxt), 1, 'DNS outage must not revoke');

  await recheck(db, { ...deps, resolveTxt: failTxt('ENOTFOUND') });
  assert.equal(verifiedOf(db, byToml), 1, 'toml down + no TXT record must not revoke a toml-proven entry');
  assert.equal(verifiedOf(db, byTxt), 0, 'a TXT record that is definitively gone revokes a TXT-proven entry');
});
