import assert from 'node:assert/strict';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { smoke } from './scripts/smoke.js';
import { createServer } from './server.js';
import { openStore, upsertEntries } from './store.js';

async function listen(t: TestContext, server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('smoke passes every check against a seeded server', async (t) => {
  const db = openStore(':memory:');
  const entry = {
    address: Keypair.random().publicKey(),
    domain: 'circle.com',
    orgName: 'Circle',
    tomlUrl: 'https://circle.com/.well-known/stellar.toml',
    homeDomain: 'circle.com',
    checkedAt: '2026-10-01T00:00:00.000Z',
    verified: true,
  };
  upsertEntries(db, [entry], 'seeded');
  // Only the lookalike case sends a sender, so every scored recipient is a lookalike.
  const poisoningFor = async () => (recipient: string) => ({ code: 'lookalike' as const, similar_to: recipient });
  const base = await listen(t, createServer({ db, poisoningFor }));

  const checks = await smoke(base);
  assert.equal(checks.length, 9);
  assert.deepEqual(checks.filter((c) => !c.pass), []);
});

test('smoke reports every check as failed, without hanging, when the server never answers', async (t) => {
  const base = await listen(t, createHttpServer(() => {}));
  const checks = await smoke(base, { timeoutMs: 100 });
  assert.equal(checks.length, 9);
  assert.ok(checks.every((c) => !c.pass && String(c.observed).includes('timeout')), JSON.stringify(checks));
});
