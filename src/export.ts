import { listDirectory } from './directory.js';
import { openStore } from './store.js';

const db = openStore(process.env.PAYEECHECK_DB ?? './payeecheck.db');
const rows = listDirectory(db);
db.close();
process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
