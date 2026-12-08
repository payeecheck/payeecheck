import type { DatabaseSync } from 'node:sqlite';
import { listVerified } from './store.js';

export interface DirectoryRow {
  address: string;
  domain: string;
  org_name: string | null;
  proof: unknown;
}

export function listDirectory(db: DatabaseSync): DirectoryRow[] {
  return listVerified(db).map((r) => ({ ...r, proof: JSON.parse(r.proof) }));
}
