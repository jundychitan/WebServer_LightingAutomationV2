import { loadConfig } from '../config.js';
import { openDb, migrate } from '../db/index.js';

const db = openDb(loadConfig().dbPath);
const applied = migrate(db);
console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date');
db.close();
