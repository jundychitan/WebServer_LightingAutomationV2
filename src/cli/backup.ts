// Online, consistent SQLite backup (safe while the portal is running).
// Usage: node dist/src/cli/backup.js [backup-dir] [--keep N]
//   Writes <dir>/portal-YYYYMMDD-HHMMSS.db and keeps the newest N backups (default 14).
import Database from 'better-sqlite3';
import { mkdirSync, readdirSync, unlinkSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadConfig } from '../config.js';

const args = process.argv.slice(2);
const keepIdx = args.indexOf('--keep');
const keep = keepIdx >= 0 ? Number(args[keepIdx + 1]) : 14;
const positional = args.filter((_, i) => i !== keepIdx && i !== keepIdx + 1);
const cfg = loadConfig();
const dir = resolve(positional[0] ?? join(resolve(cfg.dbPath, '..'), 'backups'));
if (!Number.isInteger(keep) || keep < 1) {
  console.error('--keep must be a positive integer');
  process.exit(1);
}
if (!existsSync(cfg.dbPath)) {
  console.error(`Database not found: ${cfg.dbPath}`);
  process.exit(1);
}
mkdirSync(dir, { recursive: true });
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const dest = join(dir, `portal-${stamp}.db`);
const db = new Database(cfg.dbPath, { readonly: true, fileMustExist: true });
await db.backup(dest);
db.close();
const old = readdirSync(dir).filter((f) => /^portal-\d{8}-\d{6}\.db$/.test(f)).sort().reverse().slice(keep);
for (const f of old) unlinkSync(join(dir, f));
console.log(`Backup written: ${dest}${old.length ? ` (removed ${old.length} old)` : ''}`);
