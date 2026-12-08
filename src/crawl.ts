import { readFileSync } from 'node:fs';
import { logger } from './logger.js';
import { openStore, upsertEntries } from './store.js';
import { DIRECTORY_HORIZON_URL, verifyDomain, type DirectoryEntry } from './verify.js';

const log = logger.child({ component: 'crawl' });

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
    const found = await verifyDomain(domain, { horizonUrl: DIRECTORY_HORIZON_URL });
    if (db) upsertEntries(db, found, kind);
    entries.push(...found);
  } catch (e) {
    log.warn({ event: 'crawl.domain_skipped', domain, err: e }, 'domain skipped');
  }
}
db?.close();

const verified = entries.filter((e) => e.verified);
if (dryRun) process.stdout.write(JSON.stringify(entries, null, 2) + '\n');
log.info(
  {
    event: 'crawl.completed',
    dry_run: dryRun,
    kind: db ? kind : null,
    domain_count: domains.length,
    listed: entries.length,
    verified: verified.length,
    verified_domain_count: new Set(verified.map((e) => e.domain)).size,
  },
  'crawl completed',
);
