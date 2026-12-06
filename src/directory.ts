import type { DatabaseSync } from 'node:sqlite';

export interface DirectoryRow {
  address: string;
  domain: string;
  org_name: string | null;
  proof: unknown;
}

export function listDirectory(db: DatabaseSync): DirectoryRow[] {
  const rows = db
    .prepare('SELECT address, domain, org_name, proof FROM payees WHERE verified = 1 ORDER BY domain, address')
    .all() as { address: string; domain: string; org_name: string | null; proof: string }[];
  return rows.map((r) => ({ ...r, proof: JSON.parse(r.proof) }));
}
