import { openStore } from './store.js';

const db = openStore(process.env.PAYEECHECK_DB ?? './payeecheck.db');
const rows = db
  .prepare('SELECT address, domain, org_name, proof FROM payees WHERE verified = 1 ORDER BY domain, address')
  .all() as { address: string; domain: string; org_name: string | null; proof: string }[];
db.close();
process.stdout.write(JSON.stringify(rows.map((r) => ({ ...r, proof: JSON.parse(r.proof) })), null, 2) + '\n');
