import { DatabaseSync } from 'node:sqlite';
import type { DirectoryEntry } from './verify.js';

export function openStore(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS payees (
      address TEXT PRIMARY KEY,
      domain TEXT NOT NULL,
      org_name TEXT,
      source TEXT NOT NULL,
      proof TEXT NOT NULL,
      verified INTEGER NOT NULL,
      checked_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY,
      address TEXT NOT NULL,
      domain TEXT NOT NULL,
      kind TEXT NOT NULL,
      at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_address_at ON events (address, at);
  `);
  return db;
}

export function tomlProof(e: DirectoryEntry): string {
  return JSON.stringify({ toml_url: e.tomlUrl, home_domain: e.homeDomain, checked_at: e.checkedAt });
}

// An address gets an event only the first time it is seen verified; later runs just refresh the row.
// Entries Horizon could not check are left alone.
// Another domain listing a verified address (e.g. centre.io listing Circle's issuer) does not replace it.
// In 'added' mode a first-seen address is 'replaced' when its domain already had another verified,
// recorded address before this call (the same rule as recheck).
export function upsertEntries(db: DatabaseSync, entries: DirectoryEntry[], mode: 'seeded' | 'added'): void {
  const upsert = db.prepare(`
    INSERT INTO payees (address, domain, org_name, source, proof, verified, checked_at)
    VALUES (?, ?, ?, 'toml', ?, ?, ?)
    ON CONFLICT (address) DO UPDATE SET
      domain = excluded.domain, org_name = excluded.org_name, source = excluded.source,
      proof = excluded.proof, verified = excluded.verified, checked_at = excluded.checked_at
    WHERE excluded.verified = 1 OR payees.verified = 0 OR payees.domain = excluded.domain
  `);
  const hasEvent = db.prepare('SELECT 1 FROM events WHERE address = ? LIMIT 1');
  const addEvent = db.prepare('INSERT INTO events (address, domain, kind, at) VALUES (?, ?, ?, ?)');
  const hadRecorded = db.prepare(
    'SELECT 1 FROM payees p WHERE p.domain = ? AND p.verified = 1 AND EXISTS (SELECT 1 FROM events e WHERE e.address = p.address) LIMIT 1',
  );
  const kindFor = new Map<string, string>();
  for (const e of entries) {
    if (!kindFor.has(e.domain)) kindFor.set(e.domain, mode === 'added' && hadRecorded.get(e.domain) ? 'replaced' : mode);
  }

  db.exec('BEGIN');
  try {
    for (const e of entries) {
      if (e.checkError) continue;
      upsert.run(e.address, e.domain, e.orgName, tomlProof(e), e.verified ? 1 : 0, e.checkedAt);
      if (e.verified && !hasEvent.get(e.address)) addEvent.run(e.address, e.domain, kindFor.get(e.domain)!, e.checkedAt);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
