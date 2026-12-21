// Usage: npm run user:add -- <username> <password> [admin|user]
// Creates a user, or resets the password (and role) of an existing one. Useful if all admins are locked out.
import { loadConfig } from '../config.js';
import { openDb, migrate } from '../db/index.js';
import { AuthService, MIN_PASSWORD, USERNAME_RE } from '../auth.js';
import { silentLogger } from '../log.js';

const [username, password, role = 'user'] = process.argv.slice(2);
if (!username || !password || !USERNAME_RE.test(username) || password.length < MIN_PASSWORD || !['admin', 'user'].includes(role)) {
  console.error(`Usage: npm run user:add -- <username> <password (>= ${MIN_PASSWORD} chars)> [admin|user]`);
  process.exit(1);
}
const cfg = loadConfig();
const db = openDb(cfg.dbPath);
migrate(db);
const auth = new AuthService(db, cfg.sessionTtlMs, silentLogger);
const existing = auth.listUsers().find((u) => u.username.toLowerCase() === username.toLowerCase());
if (existing) {
  await auth.setPassword(existing.id, password);
  auth.setRole(existing.id, role as 'admin' | 'user');
  console.log(`Updated ${existing.username} (${role})`);
} else {
  await auth.createUser(username, password, role as 'admin' | 'user');
  console.log(`Created ${username} (${role})`);
}
db.close();
