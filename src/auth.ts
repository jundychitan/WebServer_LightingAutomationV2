import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { DB } from './db/index.js';
import type { Logger } from './log.js';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export type Role = 'admin' | 'user';
export interface User { id: number; username: string; role: Role; created_at: number }

export const USERNAME_RE = /^[A-Za-z0-9._-]{3,32}$/;
export const MIN_PASSWORD = 8;

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(pw, salt, 32);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scrypt(pw, Buffer.from(salt, 'base64'), expected.length);
  return timingSafeEqual(actual, expected);
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Users, sessions and a simple per-username login throttle. */
export class AuthService {
  private failures = new Map<string, { count: number; until: number }>();

  constructor(private db: DB, private sessionTtlMs: number, private log: Logger, private now: () => number = Date.now) {}

  /** Creates the first admin when there are no users. Returns the generated password, if any. */
  async bootstrap(initialPassword?: string): Promise<string | null> {
    const n = (this.db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
    if (n > 0) return null;
    const pw = initialPassword ?? randomBytes(9).toString('base64url');
    await this.createUser('admin', pw, 'admin');
    return initialPassword ? null : pw;
  }

  listUsers(): User[] {
    return this.db.prepare('SELECT id, username, role, created_at FROM users ORDER BY username').all() as User[];
  }

  getUser(id: number): User | undefined {
    return this.db.prepare('SELECT id, username, role, created_at FROM users WHERE id = ?').get(id) as User | undefined;
  }

  async createUser(username: string, password: string, role: Role): Promise<User> {
    const hash = await hashPassword(password);
    const res = this.db.prepare('INSERT INTO users (username, password_hash, role, created_at) VALUES (?, ?, ?, ?)')
      .run(username, hash, role, this.now());
    return this.getUser(Number(res.lastInsertRowid))!;
  }

  async setPassword(userId: number, password: string): Promise<void> {
    const hash = await hashPassword(password);
    this.db.transaction(() => {
      this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, userId);
      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId); // log out everywhere
    })();
  }

  async checkPassword(userId: number, password: string): Promise<boolean> {
    const r = this.db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId) as { password_hash: string } | undefined;
    return !!r && verifyPassword(password, r.password_hash);
  }

  adminCount(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM users WHERE role = 'admin'`).get() as { n: number }).n;
  }

  setRole(userId: number, role: Role): void {
    this.db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, userId);
  }

  deleteUser(userId: number): void {
    this.db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  }

  /** Returns a session token, or a reason. 5 failures lock the username for 30 s. */
  async login(username: string, password: string): Promise<{ token: string; user: User } | { error: 'locked' | 'invalid' }> {
    const key = username.toLowerCase();
    const f = this.failures.get(key);
    if (f && f.until > this.now()) return { error: 'locked' };
    const row = this.db.prepare('SELECT * FROM users WHERE username = ?').get(username) as (User & { password_hash: string }) | undefined;
    // Hash even for unknown users so response time doesn't reveal which usernames exist.
    const ok = row ? await verifyPassword(password, row.password_hash) : (await hashPassword(password), false);
    if (!ok || !row) {
      const count = (f?.count ?? 0) + 1;
      this.failures.set(key, count >= 5 ? { count: 0, until: this.now() + 30_000 } : { count, until: 0 });
      this.log.warn({ username }, 'failed login');
      return { error: 'invalid' };
    }
    this.failures.delete(key);
    const token = randomBytes(32).toString('base64url');
    const now = this.now();
    this.db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, last_used_at) VALUES (?, ?, ?, ?)')
      .run(sha256(token), row.id, now, now);
    this.log.info({ username: row.username }, 'login');
    return { token, user: this.getUser(row.id)! };
  }

  /** Resolves a session cookie (sliding idle timeout). */
  session(token: string | undefined): User | null {
    if (!token) return null;
    const now = this.now();
    const h = sha256(token);
    const s = this.db.prepare('SELECT user_id, last_used_at FROM sessions WHERE token_hash = ?').get(h) as
      { user_id: number; last_used_at: number } | undefined;
    if (!s) return null;
    if (now - s.last_used_at > this.sessionTtlMs) {
      this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(h);
      return null;
    }
    if (now - s.last_used_at > 60_000) this.db.prepare('UPDATE sessions SET last_used_at = ? WHERE token_hash = ?').run(now, h);
    return this.getUser(s.user_id) ?? null;
  }

  logout(token: string | undefined): void {
    if (token) this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  }

  purgeExpiredSessions(): void {
    this.db.prepare('DELETE FROM sessions WHERE last_used_at < ?').run(this.now() - this.sessionTtlMs);
  }
}
