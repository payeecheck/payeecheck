import { verifyDomain, type DirectoryEntry } from './verify.js';

// Dry-run crawler: checks each domain given as an argument against public Horizon, one at a
// time, and prints the entries as JSON. A domain that fails is skipped, not retried.
const entries: DirectoryEntry[] = [];
for (const domain of process.argv.slice(2)) {
  try {
    entries.push(...(await verifyDomain(domain, { horizonUrl: 'https://horizon.stellar.org' })));
  } catch (e) {
    console.error(`skip ${domain}: ${e instanceof Error ? e.message : e}`);
  }
}
const verified = entries.filter((e) => e.verified);
console.log(JSON.stringify(entries, null, 2));
console.error(
  `${entries.length} listed, ${verified.length} verified, ${new Set(verified.map((e) => e.domain)).size} domains with a verified address`,
);
