import { readFileSync } from 'node:fs';
import { openStore, upsertEntries } from './store.js';
import { verifyDomain, type DirectoryEntry } from './verify.js';

// Checks each domain (argv, or seed-domains.txt when none given) against public Horizon, one at a
// time, and writes the entries to PAYEECHECK_DB. A domain that fails is skipped, not retried.
// --dry-run prints the entries as JSON and writes nothing.
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
let domains = args.filter((a) => a !== '--dry-run');
if (domains.length === 0) {
  domains = readFileSync(new URL('../seed-domains.txt', import.meta.url), 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

const db = dryRun ? null : openStore(process.env.PAYEECHECK_DB ?? './payeecheck.db');
const kind = db?.prepare('SELECT 1 FROM payees LIMIT 1').get() ? 'added' : 'seeded';

const entries: DirectoryEntry[] = [];
for (const domain of domains) {
  try {
    const found = await verifyDomain(domain, { horizonUrl: 'https://horizon.stellar.org' });
    if (db) upsertEntries(db, found, kind);
    entries.push(...found);
  } catch (e) {
    console.error(`skip ${domain}: ${e instanceof Error ? e.message : e}`);
  }
}
db?.close();

const verified = entries.filter((e) => e.verified);
if (dryRun) console.log(JSON.stringify(entries, null, 2));
console.error(
  `${entries.length} listed, ${verified.length} verified, ${new Set(verified.map((e) => e.domain)).size} domains with a verified address`,
);
