import { DatabaseSync } from 'node:sqlite';
import type { Sep10Entry } from './sep10.js';
import type { DirectoryEntry } from './verify.js';

export type EventKind = 'seeded' | 'added' | 'replaced' | 'revoked' | 'restored';

export interface Payee {
  domain: string;
  org_name: string | null;
  verified: number;
}

export interface DomainRow {
  address: string;
  source: string;
  verified: number;
  proof: string;
}

export interface VerifiedRow {
  address: string;
  domain: string;
  org_name: string | null;
  proof: string;
}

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

// An address gets an event the first time it is seen verified; later runs refresh the row, and record
// revoked / restored when they flip a recorded address's verified state, so no state change goes unlogged.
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
  const current = db.prepare('SELECT domain, verified FROM payees WHERE address = ?');
  const addEvent = db.prepare('INSERT INTO events (address, domain, kind, at) VALUES (?, ?, ?, ?)');
  const hadRecorded = db.prepare(
    'SELECT 1 FROM payees p WHERE p.domain = ? AND p.verified = 1 AND EXISTS (SELECT 1 FROM events e WHERE e.address = p.address) LIMIT 1',
  );
  const kindFor = new Map<string, string>();
  for (const e of entries) {
    if (!kindFor.has(e.domain)) kindFor.set(e.domain, mode === 'added' && hadRecorded.get(e.domain) ? 'replaced' : mode);
  }

  inTransaction(db, () => {
    for (const e of entries) {
      if (e.checkError) continue;
      const before = current.get(e.address) as { domain: string; verified: number } | undefined;
      const recorded = !!hasEvent.get(e.address);
      const written = upsert.run(e.address, e.domain, e.orgName, tomlProof(e), e.verified ? 1 : 0, e.checkedAt).changes > 0;
      if (e.verified && !recorded) addEvent.run(e.address, e.domain, kindFor.get(e.domain)!, e.checkedAt);
      else if (written && recorded && before && before.domain === e.domain && !!before.verified !== e.verified) {
        addEvent.run(e.address, e.domain, e.verified ? 'restored' : 'revoked', e.checkedAt);
      }
    }
  });
}

// Runs fn as one unit of work: a throw rolls the whole unit back.
export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function ping(db: DatabaseSync): void {
  db.prepare('SELECT 1').get();
}

export function isEmpty(db: DatabaseSync): boolean {
  return !db.prepare('SELECT 1 FROM payees LIMIT 1').get();
}

export function getPayee(db: DatabaseSync, address: string): Payee | undefined {
  return db.prepare('SELECT domain, org_name, verified FROM payees WHERE address = ?').get(address) as Payee | undefined;
}

export function hasEvents(db: DatabaseSync, address: string): boolean {
  return !!db.prepare('SELECT 1 FROM events WHERE address = ? LIMIT 1').get(address);
}

export function hasOtherVerified(db: DatabaseSync, domain: string, address: string): boolean {
  return !!db.prepare('SELECT 1 FROM payees WHERE domain = ? AND address != ? AND verified = 1 LIMIT 1').get(domain, address);
}

// The latest first-time verification of address at or after sinceIso, on a domain that already had
// another address before it, or of an address that was earlier bound to another domain (it moved).
export function recentChangeSince(db: DatabaseSync, address: string, sinceIso: string): string | undefined {
  const row = db
    .prepare(
      `SELECT e.at FROM events e
       WHERE e.address = ? AND e.kind IN ('added', 'replaced') AND e.at >= ?
         AND EXISTS (SELECT 1 FROM events p WHERE p.at < e.at
                     AND ((p.domain = e.domain AND p.address != e.address) OR (p.address = e.address AND p.domain != e.domain)))
       ORDER BY e.at DESC LIMIT 1`,
    )
    .get(address, sinceIso) as { at: string } | undefined;
  return row?.at;
}

export function listVerified(db: DatabaseSync): VerifiedRow[] {
  return db
    .prepare('SELECT address, domain, org_name, proof FROM payees WHERE verified = 1 ORDER BY domain, address')
    .all() as unknown as VerifiedRow[];
}

export function listDomains(db: DatabaseSync): string[] {
  const rows = db.prepare('SELECT DISTINCT domain FROM payees ORDER BY domain').all() as { domain: string }[];
  return rows.map((r) => r.domain);
}

export function rowsForDomain(db: DatabaseSync, domain: string): DomainRow[] {
  return db.prepare('SELECT address, source, verified, proof FROM payees WHERE domain = ?').all(domain) as unknown as DomainRow[];
}

export function addEvent(db: DatabaseSync, address: string, domain: string, kind: EventKind, at: string): void {
  db.prepare('INSERT INTO events (address, domain, kind, at) VALUES (?, ?, ?, ?)').run(address, domain, kind, at);
}

// Recheck's toml writes. insertTomlRow is a plain INSERT: callers check getPayee first.
export function insertTomlRow(db: DatabaseSync, domain: string, e: DirectoryEntry, at: string): void {
  db.prepare(
    `INSERT INTO payees (address, domain, org_name, source, proof, verified, checked_at)
     VALUES (?, ?, ?, 'toml', ?, ?, ?)`,
  ).run(e.address, domain, e.orgName, tomlProof(e), e.verified ? 1 : 0, at);
}

export function updateTomlRow(db: DatabaseSync, e: DirectoryEntry, verified: boolean, at: string): void {
  db.prepare('UPDATE payees SET org_name = ?, proof = ?, verified = ?, checked_at = ? WHERE address = ?').run(
    e.orgName,
    tomlProof(e),
    verified ? 1 : 0,
    at,
    e.address,
  );
}

export function setVerified(db: DatabaseSync, address: string, verified: boolean, at: string): void {
  db.prepare('UPDATE payees SET verified = ?, checked_at = ? WHERE address = ?').run(verified ? 1 : 0, at, address);
}

// Upserts a SEP-10 registration as verified and writes its event (if any), in one transaction.
export function persistSep10(db: DatabaseSync, e: Sep10Entry, kind: EventKind | null): void {
  const at = e.proof.checked_at;
  inTransaction(db, () => {
    db.prepare(
      `INSERT INTO payees (address, domain, org_name, source, proof, verified, checked_at)
       VALUES (?, ?, NULL, 'sep10', ?, 1, ?)
       ON CONFLICT (address) DO UPDATE SET
         domain = excluded.domain, source = excluded.source, proof = excluded.proof,
         verified = 1, checked_at = excluded.checked_at`,
    ).run(e.address, e.domain, JSON.stringify(e.proof), at);
    if (kind) addEvent(db, e.address, e.domain, kind, at);
  });
}
