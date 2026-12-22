import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { Readable } from 'node:stream';
import { z, ZodError } from 'zod';
import type { AuthService, User } from '../auth.js';
import { MIN_PASSWORD, USERNAME_RE } from '../auth.js';
import type { Bus, BusEvent } from '../bus.js';
import { ServiceError, type CommandService } from '../commands.js';
import type { DeviceStore } from '../devices.js';
import { PUBLIC_DIR } from '../relayMatch.js';
import { historyCsv, isCursor, type HistoryQuery, type HistoryStore } from '../history.js';
import { schedulePatch, scheduleInput, type ScheduleStore } from '../schedules.js';
import { formatOffset } from '../scheduleTime.js';

declare module 'fastify' {
  interface FastifyRequest { user: User | null }
}

export interface AppDeps {
  auth: AuthService;
  devices: DeviceStore;
  history: HistoryStore;
  commands: CommandService;
  /** Server-run schedules (Tasmota). Omitted: the schedule routes are not registered. */
  schedules?: ScheduleStore;
  bus: Bus;
  mqttConnected: () => boolean;
  cookieSecure: boolean;
  /** Server timezone (IANA), shown in the UI's clock. Default: the process timezone. */
  timeZone?: string;
  now?: () => number;
  /** pino logger; omit for no request logging (tests). */
  logger?: FastifyBaseLogger;
}

const COOKIE = 'sid';

const idParam = z.object({ id: z.coerce.number().int().positive() });
const relayParam = idParam.extend({ relay: z.coerce.number().int().min(1).max(32) });
const password = z.string().min(MIN_PASSWORD, `Password must be at least ${MIN_PASSWORD} characters`).max(128);

const historyQuery = z.object({
  location: z.string().max(200).optional(),
  unassigned: z.enum(['0', '1']).optional(),
  q: z.string().max(200).optional(),
  match: z.enum(['word', 'part']).optional(),
  device: z.coerce.number().int().positive().optional(),
  relay: z.coerce.number().int().min(1).max(32).optional(),
  origin: z.enum(['device', 'portal']).optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  baseline: z.enum(['0', '1']).optional(),
  type: z.enum(['relay', 'connection']).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  before: z.string().refine(isCursor, 'Invalid paging position').optional(),
});

function parseTime(s: string | undefined, name: string): number | undefined {
  if (!s) return undefined;
  const t = /^\d+$/.test(s) ? Number(s) : Date.parse(s);
  if (!Number.isFinite(t)) throw new ServiceError(400, 'bad_request', `"${name}" must be an ISO date/time or epoch ms`);
  return t;
}

function toHistoryQuery(raw: unknown): HistoryQuery {
  const q = historyQuery.parse(raw);
  return {
    location: q.location || undefined,
    unassigned: q.unassigned === '1',
    devicePk: q.device,
    relayNo: q.relay,
    relayText: q.q,
    match: q.match,
    origin: q.origin,
    from: parseTime(q.from, 'from'),
    to: parseTime(q.to, 'to'),
    includeBaseline: q.baseline === '1',
    type: q.type,
    limit: q.limit,
    before: q.before,
  };
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { auth, devices, history, commands, bus } = deps;
  const app = Fastify({
    ...(deps.logger ? { loggerInstance: deps.logger } : { logger: false }),
    bodyLimit: 16 * 1024,
    trustProxy: true,
  });
  await app.register(fastifyCookie);
  await app.register(fastifyStatic, { root: PUBLIC_DIR, index: 'index.html' });

  app.decorateRequest('user', null);

  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'same-origin');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'");
  });

  // Session + CSRF protection. The cookie is SameSite=Strict; in addition, state-changing requests
  // must come from this origin when the browser says where they come from.
  app.addHook('onRequest', async (req, reply) => {
    req.user = auth.session(req.cookies[COOKIE]);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const origin = req.headers.origin;
      if (origin) {
        let host: string | null = null;
        try { host = new URL(origin).host; } catch { /* invalid */ }
        if (host !== req.headers.host) {
          return reply.code(403).send({ error: 'bad_origin', message: 'Cross-origin request refused' });
        }
      }
    }
  });

  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: 'unauthenticated', message: 'Please log in' });
  };
  const requireAdmin = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: 'unauthenticated', message: 'Please log in' });
    if (req.user.role !== 'admin') return reply.code(403).send({ error: 'forbidden', message: 'Admin role required' });
  };

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ServiceError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof ZodError) {
      return reply.code(400).send({ error: 'bad_request', message: err.issues.map((i) => i.message).join('; ') });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.code(status).send({ error: 'bad_request', message: (err as Error).message });
    req.log.error({ err }, 'request failed');
    return reply.code(500).send({ error: 'internal', message: 'Internal server error' });
  });

  const actor = (req: FastifyRequest) => ({ id: req.user!.id, username: req.user!.username });

  // ---- public -------------------------------------------------------------------------------
  app.get('/api/health', async () => ({ ok: true, mqtt: deps.mqttConnected() }));

  app.post('/api/login', async (req, reply) => {
    const body = z.object({ username: z.string().min(1).max(64), password: z.string().min(1).max(128) }).parse(req.body);
    const r = await auth.login(body.username, body.password);
    if ('error' in r) {
      return r.error === 'locked'
        ? reply.code(429).send({ error: 'locked', message: 'Too many failed logins. Try again in 30 seconds.' })
        : reply.code(401).send({ error: 'invalid_credentials', message: 'Wrong username or password' });
    }
    reply.setCookie(COOKIE, r.token, { httpOnly: true, sameSite: 'strict', secure: deps.cookieSecure, path: '/' });
    return { user: r.user };
  });

  app.post('/api/logout', async (req, reply) => {
    auth.logout(req.cookies[COOKIE]);
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });

  // ---- authenticated ------------------------------------------------------------------------
  app.get('/api/me', { preHandler: requireUser }, async (req) => ({ user: req.user, mqtt: deps.mqttConnected() }));

  // Server clock for the top bar: the time schedules run on. The browser shows it in this timezone,
  // corrected for its own clock's difference from `now`.
  const timeZone = deps.timeZone ?? (new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const now = deps.now ?? Date.now;
  app.get('/api/clock', { preHandler: requireUser }, async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const t = now();
    return { now: t, timeZone, utcOffset: formatOffset(t, timeZone) };
  });

  app.get('/api/devices', { preHandler: requireUser }, async () => ({ devices: devices.list() }));

  app.get('/api/devices/:id', { preHandler: requireUser }, async (req) => {
    const { id } = idParam.parse(req.params);
    const d = devices.get(id);
    if (!d) throw new ServiceError(404, 'device_not_found', 'Device not found');
    return { device: d };
  });

  app.post('/api/devices/:id/relays/:relay', { preHandler: requireUser }, async (req, reply) => {
    const { id, relay } = relayParam.parse(req.params);
    const { state } = z.object({ state: z.enum(['ON', 'OFF']) }).parse(req.body);
    const r = await commands.switchRelay(id, relay, state === 'ON', actor(req));
    // 202: the relay changes only when the device confirms (pushed over /api/stream).
    return reply.code(202).send({ ok: true, commandId: r.commandId });
  });

  // Tasmota devices only: they report no location, and the panel name defaults to their MQTT topic.
  app.patch('/api/devices/:id', { preHandler: requireAdmin }, async (req) => {
    const { id } = idParam.parse(req.params);
    const text = z.string().max(64, 'At most 64 characters')
      .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), 'Control characters are not allowed').nullable();
    const body = z.object({
      name: text.optional(),
      location: text.optional(),
      relays: z.array(z.object({ relayNo: z.number().int().min(1).max(32), name: text }).strict()).max(32).optional(),
    }).strict().parse(req.body);
    commands.updateDevice(id, body, actor(req));
    return { device: devices.get(id) };
  });

  app.post('/api/devices/:id/refresh', { preHandler: requireUser }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    await commands.requestState(id);
    return reply.code(202).send({ ok: true });
  });

  app.delete('/api/devices/:id', { preHandler: requireAdmin }, async (req) => {
    const { id } = idParam.parse(req.params);
    return { ok: true, ...(await commands.deleteDevice(id, actor(req))) };
  });

  // Server-run schedules for Tasmota relays: everyone can view them, admins manage them.
  const schedules = deps.schedules;
  if (schedules) {
    app.get('/api/schedules', { preHandler: requireUser }, async () => ({ schedules: schedules.list(), clock: schedules.clock() }));
    app.post('/api/schedules', { preHandler: requireAdmin }, async (req, reply) => {
      const body = scheduleInput.parse(req.body);
      return reply.code(201).send({ schedule: schedules.create(body, actor(req)) });
    });
    app.patch('/api/schedules/:id', { preHandler: requireAdmin }, async (req) => {
      const { id } = idParam.parse(req.params);
      return { schedule: schedules.update(id, schedulePatch.parse(req.body), actor(req)) };
    });
    app.delete('/api/schedules/:id', { preHandler: requireAdmin }, async (req) => {
      const { id } = idParam.parse(req.params);
      schedules.remove(id, actor(req));
      return { ok: true };
    });
  }

  app.get('/api/history', { preHandler: requireUser }, async (req) => {
    const q = toHistoryQuery(req.query);
    const limit = q.limit ?? 100;
    const events = history.query({ ...q, limit });
    const last = events[events.length - 1];
    return { events, nextBefore: events.length === limit && last ? last.cursor : null };
  });

  app.get('/api/history/options', { preHandler: requireUser }, async () => history.options());

  app.get('/api/history.csv', { preHandler: requireUser }, async (req, reply) => {
    const q = toHistoryQuery(req.query);
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="relay-history-${stamp}.csv"`);
    return reply.send(Readable.from(historyCsv(history.iterate(q))));
  });

  // Live updates (Server-Sent Events).
  app.get('/api/stream', { preHandler: requireUser }, (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (e: BusEvent | { type: 'hello'; mqtt: boolean }) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    send({ type: 'hello', mqtt: deps.mqttConnected() });
    const off = bus.on(send);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.raw.on('close', () => { off(); clearInterval(ping); });
  });

  app.post('/api/account/password', { preHandler: requireUser }, async (req) => {
    const body = z.object({ current: z.string().max(128), next: password }).parse(req.body);
    if (!(await auth.checkPassword(req.user!.id, body.current))) {
      throw new ServiceError(400, 'wrong_password', 'Current password is wrong');
    }
    if (body.current === body.next) throw new ServiceError(400, 'same_password', 'The new password must differ from the current one');
    await auth.setPassword(req.user!.id, body.next);
    return { ok: true, message: 'Password changed. Please log in again.' };
  });

  // ---- user admin ---------------------------------------------------------------------------
  app.get('/api/users', { preHandler: requireAdmin }, async () => ({ users: auth.listUsers() }));

  app.post('/api/users', { preHandler: requireAdmin }, async (req, reply) => {
    const body = z.object({
      username: z.string().regex(USERNAME_RE, 'Username: 3-32 letters, digits, . _ -'),
      password,
      role: z.enum(['admin', 'user']),
    }).parse(req.body);
    if (auth.listUsers().some((u) => u.username.toLowerCase() === body.username.toLowerCase())) {
      throw new ServiceError(409, 'user_exists', 'That username is taken');
    }
    const user = await auth.createUser(body.username, body.password, body.role);
    req.log.info({ by: req.user!.username, username: user.username, role: user.role }, 'user created');
    return reply.code(201).send({ user });
  });

  const targetUser = (req: FastifyRequest) => {
    const { id } = idParam.parse(req.params);
    const u = auth.getUser(id);
    if (!u) throw new ServiceError(404, 'user_not_found', 'User not found');
    return u;
  };
  const guardLastAdmin = (u: User) => {
    if (u.role === 'admin' && auth.adminCount() <= 1) {
      throw new ServiceError(409, 'last_admin', 'The last admin cannot be removed or demoted');
    }
  };

  app.patch('/api/users/:id', { preHandler: requireAdmin }, async (req) => {
    const u = targetUser(req);
    const { role } = z.object({ role: z.enum(['admin', 'user']) }).parse(req.body);
    if (role !== u.role && role === 'user') guardLastAdmin(u);
    auth.setRole(u.id, role);
    return { user: auth.getUser(u.id) };
  });

  app.post('/api/users/:id/password', { preHandler: requireAdmin }, async (req) => {
    const u = targetUser(req);
    const body = z.object({ password }).parse(req.body);
    await auth.setPassword(u.id, body.password);
    req.log.info({ by: req.user!.username, username: u.username }, 'password reset by admin');
    return { ok: true };
  });

  app.delete('/api/users/:id', { preHandler: requireAdmin }, async (req) => {
    const u = targetUser(req);
    if (u.id === req.user!.id) throw new ServiceError(409, 'self_delete', 'You cannot delete your own account');
    guardLastAdmin(u);
    auth.deleteUser(u.id);
    return { ok: true };
  });

  return app;
}

/** Pushes a device update when its online/offline status changes because messages stopped. */
export function startConnectivityWatcher(devices: DeviceStore, bus: Bus, intervalMs = 5000): () => void {
  const last = new Map<number, string>();
  const tick = () => {
    const now = Date.now();
    for (const d of devices.list(now)) {
      // Connectivity, and whether the meter readings went stale (a Tasmota device can stay online while
      // its SENSOR messages stop), are pushed to the browsers when they change.
      const s = `${d.connectivity.status}|${d.meter?.stale ?? ''}`;
      if (last.has(d.id) && last.get(d.id) !== s) bus.emit({ type: 'device', device: d });
      last.set(d.id, s);
    }
  };
  tick();
  const t = setInterval(tick, intervalMs);
  return () => clearInterval(t);
}
