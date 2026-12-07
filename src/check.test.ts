import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { check } from './check.js';
import { openStore, upsertEntries } from './store.js';

const NOW = new Date('2026-12-07T12:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();
const deps = { now: () => NOW, poisoning: async () => null };

function seed(db: DatabaseSync, at: string, verified = true): string {
  const address = Keypair.random().publicKey();
  upsertEntries(
    db,
    [
      {
        address,
        domain: 'circle.com',
        orgName: 'Circle',
        tomlUrl: 'https://circle.com/.well-known/stellar.toml',
        homeDomain: verified ? 'circle.com' : 'attacker.example',
        checkedAt: at,
        verified,
      },
    ],
    'seeded',
  );
  return address;
}

test('check: verified payee returns org and domain', async () => {
  const db = openStore(':memory:');
  const address = seed(db, daysAgo(60));
  const r = await check(db, { recipient: ` ${address} ` }, deps);
  assert.deepEqual(r, {
    recipient: address,
    status: 'verified',
    org_name: 'Circle',
    domain: 'circle.com',
    reasons: [],
    checked_at: NOW.toISOString(),
  });
});

test('check: address replaced 3 days ago on a domain with an older address is recently_changed', async () => {
  const db = openStore(':memory:');
  seed(db, daysAgo(60));
  const fresh = Keypair.random().publicKey();
  const since = daysAgo(3);
  db.prepare(
    `INSERT INTO payees (address, domain, org_name, source, proof, verified, checked_at)
     VALUES (?, 'circle.com', 'Circle', 'toml', '{}', 1, ?)`,
  ).run(fresh, since);
  db.prepare(`INSERT INTO events (address, domain, kind, at) VALUES (?, 'circle.com', 'replaced', ?)`).run(fresh, since);

  const r = await check(db, { recipient: fresh }, deps);
  assert.equal(r.status, 'warning');
  assert.deepEqual(r.reasons, [{ code: 'recently_changed', since }]);
});

test('check: address seeded today is not recently_changed', async () => {
  const db = openStore(':memory:');
  seed(db, daysAgo(60));
  const today = seed(db, NOW.toISOString());
  const r = await check(db, { recipient: today }, deps);
  assert.equal(r.status, 'verified');
  assert.deepEqual(r.reasons, []);
});

test('check: unknown address', async () => {
  const db = openStore(':memory:');
  const r = await check(db, { recipient: Keypair.random().publicKey() }, deps);
  assert.equal(r.status, 'warning');
  assert.deepEqual(r.reasons, [{ code: 'unknown' }]);
  assert.equal(r.org_name, null);
});

test('check: one changed character breaks the checksum and is invalid', async () => {
  const db = openStore(':memory:');
  const address = seed(db, daysAgo(60));
  const i = 10;
  const broken = address.slice(0, i) + (address[i] === 'A' ? 'B' : 'A') + address.slice(i + 1);
  const r = await check(db, { recipient: broken }, deps);
  assert.equal(r.status, 'warning');
  assert.deepEqual(r.reasons, [{ code: 'invalid' }]);
});

test('check: revoked row (verified before, now verified=0) is revoked and keeps org and domain', async () => {
  const db = openStore(':memory:');
  const address = seed(db, daysAgo(60));
  db.prepare('UPDATE payees SET verified = 0 WHERE address = ?').run(address);
  db.prepare("INSERT INTO events (address, domain, kind, at) VALUES (?, 'circle.com', 'revoked', ?)").run(address, daysAgo(1));
  const r = await check(db, { recipient: address }, deps);
  assert.deepEqual(r.reasons, [{ code: 'revoked' }]);
  assert.equal(r.org_name, 'Circle');
  assert.equal(r.domain, 'circle.com');
});

test('check: never-verified row (listed, home_domain elsewhere, no events) is unknown, not revoked', async () => {
  const db = openStore(':memory:');
  const address = seed(db, daysAgo(60), false);
  const r = await check(db, { recipient: address }, deps);
  assert.equal(r.status, 'warning');
  assert.deepEqual(r.reasons, [{ code: 'unknown' }]);
  assert.equal(r.org_name, null);
  assert.equal(r.domain, null);
});

test('check: expected_domain differing from the payee domain is domain_mismatch', async () => {
  const db = openStore(':memory:');
  const address = seed(db, daysAgo(60));
  assert.deepEqual((await check(db, { recipient: address, expected_domain: 'CIRCLE.com' }, deps)).reasons, []);
  const r = await check(db, { recipient: address, expected_domain: 'circle.io' }, deps);
  assert.deepEqual(r.reasons, [{ code: 'domain_mismatch', expected: 'circle.io' }]);
});

test('check: poisoning finding for the sender becomes a lookalike reason', async () => {
  const db = openStore(':memory:');
  const address = seed(db, daysAgo(60));
  const sender = Keypair.random().publicKey();
  const finding = { code: 'lookalike' as const, similar_to: Keypair.random().publicKey(), tiny_inbound_tx: 'abc' };
  const calls: string[][] = [];
  const r = await check(db, { recipient: address, sender }, {
    now: () => NOW,
    poisoning: async (s, rcp) => (calls.push([s, rcp]), finding),
  });
  assert.deepEqual(calls, [[sender, address]]);
  assert.equal(r.status, 'warning');
  assert.deepEqual(r.reasons, [finding]);
});

test('check: a failing poisoning lookup adds no reason', async () => {
  const db = openStore(':memory:');
  const address = seed(db, daysAgo(60));
  const r = await check(db, { recipient: address, sender: Keypair.random().publicKey() }, {
    now: () => NOW,
    poisoning: async () => {
      throw new Error('horizon down');
    },
  });
  assert.equal(r.status, 'verified');
});

test('check: muxed address resolves to its base account', async () => {
  const db = openStore(':memory:');
  const address = seed(db, daysAgo(60));
  const id = Buffer.alloc(8);
  id.writeBigUInt64BE(42n);
  const muxed = StrKey.encodeMed25519PublicKey(Buffer.concat([StrKey.decodeEd25519PublicKey(address), id]));
  const r = await check(db, { recipient: muxed }, deps);
  assert.equal(r.recipient, address);
  assert.equal(r.muxed, muxed);
  assert.equal(r.status, 'verified');
  assert.equal(r.org_name, 'Circle');
});
