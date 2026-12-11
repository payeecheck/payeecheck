import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { openStore, upsertEntries } from './store.js';
import type { DirectoryEntry } from './verify.js';

function entry(verified: boolean): DirectoryEntry {
  return {
    address: Keypair.random().publicKey(),
    domain: 'example.com',
    orgName: 'Example Ltd',
    tomlUrl: 'https://example.com/.well-known/stellar.toml',
    homeDomain: verified ? 'example.com' : 'attacker.example',
    checkedAt: '2026-12-06T00:00:00.000Z',
    verified,
  };
}

test('store writes one event per newly verified address and none on re-runs', () => {
  const db = openStore(':memory:');
  const events = () => db.prepare('SELECT address, kind FROM events ORDER BY id').all().map((r) => ({ ...r }));
  const [a, b, unverified] = [entry(true), entry(true), entry(false)];

  upsertEntries(db, [a, b, unverified], 'seeded');
  assert.deepEqual(events(), [
    { address: a.address, kind: 'seeded' },
    { address: b.address, kind: 'seeded' },
  ]);
  assert.equal((db.prepare('SELECT count(*) AS n FROM payees').get() as { n: number }).n, 3);

  const later = '2026-12-07T00:00:00.000Z';
  upsertEntries(db, [a, b, unverified].map((e) => ({ ...e, checkedAt: later })), 'added');
  assert.equal(events().length, 2);
  const row = db.prepare('SELECT checked_at, proof FROM payees WHERE address = ?').get(a.address) as {
    checked_at: string;
    proof: string;
  };
  assert.equal(row.checked_at, later);
  assert.deepEqual(JSON.parse(row.proof), { toml_url: a.tomlUrl, home_domain: 'example.com', checked_at: later });

  upsertEntries(db, [{ ...unverified, homeDomain: 'example.com', verified: true }], 'added');
  assert.equal(events().length, 3);
  assert.deepEqual(events().at(-1), { address: unverified.address, kind: 'replaced' });
  db.close();
});

test("'added' mode: first verified address on a domain is added, a new one beside a recorded address is replaced", () => {
  const db = openStore(':memory:');
  const kinds = () => db.prepare('SELECT address, kind FROM events ORDER BY id').all().map((r) => ({ ...r }));
  const [a, b] = [entry(true), entry(true)];

  upsertEntries(db, [a, b], 'added');
  assert.deepEqual(kinds(), [
    { address: a.address, kind: 'added' },
    { address: b.address, kind: 'added' },
  ]);

  const c = entry(true);
  upsertEntries(db, [a, b, c], 'added');
  assert.deepEqual(kinds().at(-1), { address: c.address, kind: 'replaced' });

  const other = { ...entry(true), domain: 'other.example', homeDomain: 'other.example' };
  upsertEntries(db, [other], 'added');
  assert.deepEqual(kinds().at(-1), { address: other.address, kind: 'added' });
  db.close();
});

test('an unverified listing on another domain does not replace a verified row', () => {
  const db = openStore(':memory:');
  const a = entry(true);
  upsertEntries(db, [a], 'seeded');
  upsertEntries(db, [{ ...a, domain: 'other.example', homeDomain: 'example.com', verified: false }], 'added');
  const row = db.prepare('SELECT domain, verified FROM payees WHERE address = ?').get(a.address);
  assert.deepEqual({ ...row }, { domain: 'example.com', verified: 1 });
  db.close();
});

test('a crawl re-run that flips a recorded address records revoked, then restored', () => {
  const db = openStore(':memory:');
  const kinds = (address: string) =>
    db.prepare('SELECT kind FROM events WHERE address = ? ORDER BY id').all(address).map((r) => (r as { kind: string }).kind);
  const a = entry(true);
  upsertEntries(db, [a], 'seeded');

  upsertEntries(db, [{ ...a, verified: false, homeDomain: 'elsewhere.example', checkedAt: '2026-12-07T00:00:00.000Z' }], 'added');
  assert.deepEqual(kinds(a.address), ['seeded', 'revoked']);
  upsertEntries(db, [{ ...a, checkedAt: '2026-12-08T00:00:00.000Z' }], 'added');
  assert.deepEqual(kinds(a.address), ['seeded', 'revoked', 'restored']);
  upsertEntries(db, [{ ...a, checkedAt: '2026-12-09T00:00:00.000Z' }], 'added');
  assert.deepEqual(kinds(a.address), ['seeded', 'revoked', 'restored'], 'no event while the state holds');

  const never = entry(false);
  upsertEntries(db, [never], 'added');
  upsertEntries(db, [{ ...never, checkedAt: '2026-12-07T00:00:00.000Z' }], 'added');
  assert.deepEqual(kinds(never.address), [], 'a never-verified listing has no history to flip');
});
