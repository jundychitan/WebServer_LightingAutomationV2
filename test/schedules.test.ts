import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/http/app.js';
import { silentLogger } from '../src/log.js';
import { Scheduler, ScheduleStore } from '../src/schedules.js';
import {
  daysToMask, formatOffset, lastOccurrence, maskToDays, nextOccurrence, parseTimeOfDay, zonedParts, zonedToUtc,
} from '../src/scheduleTime.js';
import { heartbeat, makeCtx } from './helpers.js';

const TZ = 'Asia/Manila'; // UTC+08:00, no daylight saving
const T = 'tasmota_D3T001';
const STATE = (power = 'OFF') => JSON.stringify({ Time: '2026-12-21T16:00:00', UptimeSec: 60, POWER: power });
const MIN = 60_000;
const ADMIN = { id: null, username: 'admin' };
/** 2026-12-21 is a Monday. Local Manila time → UTC ms. */
const manila = (day: number, hh: number, mm = 0, ss = 0) => Date.UTC(2026, 11, day, hh - 8, mm, ss);

function setup(graceMs = 5 * MIN) {
  const ctx = makeCtx();
  ctx.clock.t = manila(21, 17, 0); // Monday 17:00 local
  const alive = (power?: string) => {
    ctx.ingest.handle(`tele/${T}/LWT`, 'Online');
    ctx.ingest.handle(`tele/${T}/STATE`, STATE(power ?? (ctx.devices.list()[0]?.relays[0]?.state ? 'ON' : 'OFF')));
  };
  alive('OFF');
  const pk = ctx.devices.list().find((d) => d.deviceId === T)!.id;
  const store = new ScheduleStore(ctx.db, ctx.devices, ctx.bus, silentLogger, { timeZone: TZ, graceMs }, ctx.now);
  const scheduler = new Scheduler(store, ctx.commands, silentLogger, 1000, ctx.now);
  const sentPower = () => ctx.pub.sent.filter((m) => m.topic.startsWith(`cmnd/${T}/POWER`));
  /** Moves the clock to `t`, keeping the device online, and runs one scheduler tick. */
  const at = async (t: number, keepAlive = true) => {
    ctx.clock.t = t;
    if (keepAlive) alive();
    await scheduler.tick();
  };
  return { ctx, pk, store, scheduler, alive, sentPower, at };
}

describe('schedule time arithmetic', () => {
  it('days and times', () => {
    expect(daysToMask(['mon', 'sun'])).toBe(0b1000001);
    expect(maskToDays(0b0011111)).toEqual(['mon', 'tue', 'wed', 'thu', 'fri']);
    expect(parseTimeOfDay('07:05')).toBe(425);
    for (const bad of ['7:05', '24:00', '12:60', '12:00:00', '']) expect(parseTimeOfDay(bad), bad).toBeNull();
  });

  it('computes occurrences in the given timezone, independent of the process TZ', () => {
    const r = { minuteOfDay: 18 * 60, days: 0b1111111 };
    expect(nextOccurrence(r, manila(21, 17), TZ)).toBe(manila(21, 18));
    expect(new Date(manila(21, 18)).toISOString()).toBe('2026-12-21T10:00:00.000Z');
    expect(lastOccurrence(r, manila(21, 17), TZ)).toBe(manila(20, 18));
    expect(lastOccurrence(r, manila(21, 18), TZ)).toBe(manila(21, 18)); // due at exactly 18:00:00
    expect(formatOffset(manila(21, 18), TZ)).toBe('+08:00');
    // The same wall-clock time elsewhere is a different instant.
    expect(nextOccurrence(r, Date.UTC(2026, 11, 21, 0), 'UTC')).toBe(Date.UTC(2026, 11, 21, 18));
  });

  it('only on the chosen weekdays', () => {
    const weekdays = { minuteOfDay: 7 * 60, days: daysToMask(['mon', 'tue', 'wed', 'thu', 'fri']) };
    // Friday 25 Dec 08:00 → next is Monday 28 Dec 07:00.
    expect(nextOccurrence(weekdays, manila(25, 8), TZ)).toBe(manila(28, 7));
    expect(lastOccurrence(weekdays, manila(27, 12), TZ)).toBe(manila(25, 7)); // Sunday → last Friday
  });

  it('daylight saving: a skipped local time runs after the gap, a repeated one runs once', () => {
    const NY = 'America/New_York';
    // 2026-03-08 02:30 does not exist in New York (clocks go 02:00 → 03:00): runs at 03:30 EDT.
    const gap = zonedToUtc(2026, 3, 8, 150, NY);
    expect(new Date(gap).toISOString()).toBe('2026-03-08T07:30:00.000Z');
    expect(zonedParts(gap, NY)).toMatchObject({ h: 3, mi: 30 });
    // 2026-11-01 01:30 happens twice (EDT then EST): the first one.
    expect(new Date(zonedToUtc(2026, 11, 1, 90, NY)).toISOString()).toBe('2026-11-01T05:30:00.000Z');
    // Daily 18:00 keeps its wall-clock time across the change.
    const r = { minuteOfDay: 18 * 60, days: 127 };
    expect(new Date(nextOccurrence(r, Date.UTC(2026, 2, 7, 12), NY)!).toISOString()).toBe('2026-03-07T23:00:00.000Z');
    expect(new Date(nextOccurrence(r, Date.UTC(2026, 2, 8, 12), NY)!).toISOString()).toBe('2026-03-08T22:00:00.000Z');
  });
});

describe('scheduler', () => {
  it('publishes the dashboard command at the scheduled time, once, and shows the device confirmation', async () => {
    const { ctx, pk, store, sentPower, at } = setup();
    const s = store.create({ devicePk: pk, relayNo: 1, action: 'ON', time: '18:00', days: ['mon'], label: 'Corridor on' }, ADMIN);
    expect(s).toMatchObject({ nextRunAt: manila(21, 18), last: null, enabled: true, time: '18:00', days: ['mon'] });

    await at(manila(21, 17, 59, 59));
    expect(sentPower()).toHaveLength(0);
    await at(manila(21, 18, 0, 0));
    expect(sentPower()).toEqual([{ topic: `cmnd/${T}/POWER`, payload: 'ON', retain: false }]);
    expect(store.get(s.id)!.last).toMatchObject({ dueAt: manila(21, 18), status: 'sent', confirmed: false, error: null });

    // The device confirms: recorded as a portal action by the schedule, and the run shows as confirmed.
    ctx.ingest.handle(`stat/${T}/RESULT`, '{"POWER":"ON"}');
    ctx.ingest.handle(`stat/${T}/POWER`, 'ON');
    expect(ctx.history.query({})[0]).toMatchObject({ state: 'ON', origin: 'portal', username: 'Schedule #1 (Corridor on)' });
    expect(store.get(s.id)!.last!.confirmed).toBe(true);

    // Further ticks in the same minute and later: no duplicate.
    await at(manila(21, 18, 0, 1));
    await at(manila(21, 18, 3));
    expect(sentPower()).toHaveLength(1);
    expect(store.get(s.id)!.nextRunAt).toBe(manila(28, 18)); // next Monday
    expect(ctx.busEvents.some((e) => e.type === 'schedule')).toBe(true);
  });

  it('uses POWER<n> for a device that reports indexed relays', async () => {
    const { ctx, pk, store, sentPower, at } = setup();
    ctx.ingest.handle(`tele/${T}/STATE`, '{"Time":"t","POWER1":"OFF","POWER2":"OFF"}');
    store.create({ devicePk: pk, relayNo: 2, action: 'OFF', time: '18:00', days: ['mon'] }, ADMIN);
    ctx.clock.t = manila(21, 18);
    ctx.ingest.handle(`tele/${T}/STATE`, '{"Time":"t","POWER1":"OFF","POWER2":"ON"}');
    await at(manila(21, 18), false);
    expect(sentPower()).toEqual([{ topic: `cmnd/${T}/POWER2`, payload: 'OFF', retain: false }]);
  });

  it('a schedule saved after its time today first runs at the next occurrence', async () => {
    const { store, pk, sentPower, at } = setup();
    const s = store.create({ devicePk: pk, relayNo: 1, action: 'ON', time: '16:30', days: ['mon', 'tue'] }, ADMIN);
    expect(s.nextRunAt).toBe(manila(22, 16, 30));
    await at(manila(21, 17, 1));
    expect(sentPower()).toHaveLength(0);
    expect(store.get(s.id)!.last).toBeNull(); // not "missed": it did not exist then
    await at(manila(22, 16, 30));
    expect(sentPower()).toHaveLength(1);
  });

  it('retries while the device is offline and sends late once it is back (within the grace period)', async () => {
    const { ctx, pk, store, sentPower, at } = setup();
    const s = store.create({ devicePk: pk, relayNo: 1, action: 'ON', time: '18:00', days: ['mon'] }, ADMIN);
    ctx.ingest.handle(`tele/${T}/LWT`, 'Offline');
    await at(manila(21, 18), false);
    expect(sentPower()).toHaveLength(0);
    let d = store.get(s.id)!;
    expect(d.retry).toMatchObject({ dueAt: manila(21, 18), until: manila(21, 18, 5) });
    expect(d.retry!.error).toMatch(/offline/);
    expect(d.last).toBeNull();
    await at(manila(21, 18, 2)); // device reconnected
    expect(sentPower()).toHaveLength(1);
    d = store.get(s.id)!;
    expect(d.retry).toBeNull();
    expect(d.last).toMatchObject({ status: 'sent', dueAt: manila(21, 18), at: manila(21, 18, 2) });
  });

  it('gives up after the grace period: failed, not sent, and the schedule stays for next time', async () => {
    const { ctx, pk, store, sentPower, at } = setup();
    const s = store.create({ devicePk: pk, relayNo: 1, action: 'OFF', time: '18:00', days: ['mon', 'tue'] }, ADMIN);
    ctx.ingest.handle(`tele/${T}/LWT`, 'Offline');
    await at(manila(21, 18), false);
    await at(manila(21, 18, 5, 1), false);
    expect(sentPower()).toHaveLength(0);
    const d = store.get(s.id)!;
    expect(d.last).toMatchObject({ status: 'failed', dueAt: manila(21, 18) });
    expect(d.last!.error).toMatch(/^Not sent: The device is offline.*gave up 5 min/);
    expect(d.enabled).toBe(true);
    expect(d.nextRunAt).toBe(manila(22, 18));
    await at(manila(22, 18));
    expect(sentPower()).toHaveLength(1);
  });

  it('retries while the broker is disconnected or a publish fails, without leaving a stray command', async () => {
    const { ctx, pk, store, sentPower, at } = setup();
    const s = store.create({ devicePk: pk, relayNo: 1, action: 'ON', time: '18:00', days: ['mon'] }, ADMIN);
    ctx.pub.connected = false;
    await at(manila(21, 18));
    expect(store.get(s.id)!.retry!.error).toMatch(/not connected to the MQTT broker/);
    ctx.pub.connected = true;
    ctx.pub.fail = true;
    await at(manila(21, 18, 0, 5));
    expect(store.get(s.id)!.retry!.error).toMatch(/could not be sent/);
    expect(store.get(s.id)!.last).toBeNull();
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM commands').get()).toEqual({ n: 0 });
    ctx.pub.fail = false;
    await at(manila(21, 18, 0, 10));
    expect(sentPower()).toHaveLength(1);
    expect(store.get(s.id)!.last!.status).toBe('sent');
  });

  it('fails at once for a deleted device, and keeps the schedule', async () => {
    const { ctx, pk, store, sentPower, at } = setup();
    const s = store.create({ devicePk: pk, relayNo: 1, action: 'ON', time: '18:00', days: ['mon'] }, ADMIN);
    ctx.ingest.handle(`tele/${T}/LWT`, 'Offline');
    await ctx.commands.deleteDevice(pk, { id: null, username: 'admin' });
    await at(manila(21, 18), false);
    expect(sentPower()).toHaveLength(0);
    const d = store.get(s.id)!;
    expect(d.device.deleted).toBe(true);
    expect(d.last).toMatchObject({ status: 'failed', error: 'Not sent: Device not found' });
  });

  it('disabled schedules do not run; enabling does not run an occurrence that is already past', async () => {
    const { store, pk, sentPower, at } = setup();
    const s = store.create({ devicePk: pk, relayNo: 1, action: 'ON', time: '18:00', days: ['mon', 'tue'], enabled: false }, ADMIN);
    expect(store.get(s.id)!.nextRunAt).toBeNull();
    await at(manila(21, 18));
    store.update(s.id, { enabled: true }, ADMIN);
    await at(manila(21, 18, 1));
    expect(sentPower()).toHaveLength(0);
    expect(store.get(s.id)!.nextRunAt).toBe(manila(22, 18));
    await at(manila(22, 18));
    expect(sentPower()).toHaveLength(1);
  });

  it('editing the time restarts from the next occurrence; editing only the label does not', async () => {
    const { ctx, store, pk, sentPower, at } = setup();
    const s = store.create({ devicePk: pk, relayNo: 1, action: 'ON', time: '18:00', days: ['mon'] }, ADMIN);
    ctx.clock.t = manila(21, 17, 30);
    store.update(s.id, { label: 'renamed' }, ADMIN);
    await at(manila(21, 18));
    expect(sentPower()).toHaveLength(1);
    ctx.clock.t = manila(21, 18, 10);
    const e = store.update(s.id, { time: '18:05' }, { id: 1, username: 'ann' });
    expect(e).toMatchObject({ time: '18:05', nextRunAt: manila(28, 18, 5), updatedBy: 'ann', label: 'renamed' });
  });
});

describe('restarts and missed runs', () => {
  it('a run due while the server was down is sent at startup if within the grace period', async () => {
    const { ctx, pk, store, sentPower, alive } = setup();
    store.create({ devicePk: pk, relayNo: 1, action: 'ON', time: '18:00', days: ['mon'] }, ADMIN);
    // The server was down 17:58 → 18:03, then starts a new scheduler on the same database.
    ctx.clock.t = manila(21, 18, 3);
    alive();
    const s2 = new Scheduler(new ScheduleStore(ctx.db, ctx.devices, ctx.bus, silentLogger, store.opts, ctx.now), ctx.commands, silentLogger, 1000, ctx.now);
    await s2.tick();
    expect(sentPower()).toHaveLength(1);
  });

  it('beyond the grace period it is recorded as missed (once, latest occurrence only) and not sent', async () => {
    const { ctx, pk, store, sentPower, at } = setup();
    const s = store.create({ devicePk: pk, relayNo: 1, action: 'ON', time: '18:00', days: ['mon', 'tue', 'wed'] }, ADMIN);
    await at(manila(23, 20)); // down from Monday 17:00 to Wednesday 20:00
    expect(sentPower()).toHaveLength(0);
    const d = store.get(s.id)!;
    expect(d.last).toMatchObject({ status: 'missed', dueAt: manila(23, 18) });
    expect(d.last!.error).toMatch(/server was not running/);
    await at(manila(23, 20, 1));
    expect(store.get(s.id)!.last!.at).toBe(manila(23, 20));
    expect(d.nextRunAt).toBe(manila(28, 18));
  });

  it('a run interrupted while sending is marked failed at startup and not repeated', async () => {
    const { ctx, pk, store, sentPower } = setup();
    const s = store.create({ devicePk: pk, relayNo: 1, action: 'ON', time: '18:00', days: ['mon'] }, ADMIN);
    store.claim(s.id, manila(21, 18), 'sending', null, null); // the process died here
    ctx.clock.t = manila(21, 18, 1);
    const s2 = new Scheduler(store, ctx.commands, silentLogger, 60_000, ctx.now);
    s2.start();
    s2.stop();
    await s2.tick();
    expect(sentPower()).toHaveLength(0);
    expect(store.get(s.id)!.last).toMatchObject({ status: 'failed' });
    expect(store.get(s.id)!.last!.error).toMatch(/may or may not have been delivered/);
  });

  it('a clock step backwards does not repeat a run', async () => {
    const { pk, store, sentPower, at } = setup();
    store.create({ devicePk: pk, relayNo: 1, action: 'ON', time: '18:00', days: ['mon'] }, ADMIN);
    await at(manila(21, 18, 1));
    await at(manila(21, 17, 59));
    await at(manila(21, 18, 0, 30));
    expect(sentPower()).toHaveLength(1);
  });
});

describe('schedule API', () => {
  let ctx: ReturnType<typeof makeCtx>;
  let app: FastifyInstance;
  let store: ScheduleStore;
  let pk: number;
  let admin: string;
  let user: string;
  const login = async (u: string, p: string) => {
    const r = await app.inject({ method: 'POST', url: '/api/login', payload: { username: u, password: p } });
    return `sid=${r.cookies.find((c) => c.name === 'sid')!.value}`;
  };
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, cookie: string, payload?: object) =>
    app.inject({ method, url, payload, headers: { cookie } });
  const valid = () => ({ devicePk: pk, relayNo: 1, action: 'ON', time: '18:30', days: ['mon', 'fri'], label: 'Evening' });

  beforeEach(async () => {
    ctx = makeCtx();
    ctx.clock.t = Date.now();
    await ctx.auth.createUser('admin', 'adminpass1', 'admin');
    await ctx.auth.createUser('bob', 'userpass1', 'user');
    ctx.ingest.handle(`tele/${T}/STATE`, STATE());
    ctx.ingest.handle('tele/relay-z9/heartbeat', heartbeat({ id: 'relay-z9' }));
    pk = ctx.devices.list().find((d) => d.kind === 'tasmota')!.id;
    store = new ScheduleStore(ctx.db, ctx.devices, ctx.bus, silentLogger, { timeZone: TZ, graceMs: 5 * MIN }, ctx.now);
    app = await buildApp({ auth: ctx.auth, devices: ctx.devices, history: ctx.history, commands: ctx.commands, schedules: store,
      bus: ctx.bus, mqttConnected: () => true, cookieSecure: false });
    admin = await login('admin', 'adminpass1');
    user = await login('bob', 'userpass1');
  });
  afterEach(async () => { await app.close(); });

  it('admins create, edit, enable/disable and delete; users can only view', async () => {
    const r = await call('POST', '/api/schedules', admin, valid());
    expect(r.statusCode).toBe(201);
    const s = r.json().schedule;
    expect(s).toMatchObject({ relayNo: 1, action: 'ON', time: '18:30', days: ['mon', 'fri'], label: 'Evening', enabled: true,
      device: { deviceId: T, kind: 'tasmota', deleted: false }, relayName: 'Relay 1', createdBy: 'admin' });

    const list = (await call('GET', '/api/schedules', user)).json();
    expect(list.schedules).toHaveLength(1);
    expect(list.clock).toMatchObject({ timeZone: TZ, utcOffset: '+08:00', graceS: 300 });

    expect((await call('PATCH', `/api/schedules/${s.id}`, admin, { enabled: false })).json().schedule).toMatchObject({ enabled: false, nextRunAt: null });
    expect((await call('PATCH', `/api/schedules/${s.id}`, admin, { time: '06:00', days: ['sat', 'sun'], action: 'OFF', label: '' })).json().schedule)
      .toMatchObject({ time: '06:00', days: ['sat', 'sun'], action: 'OFF', label: null });

    for (const [m, url, body] of [['POST', '/api/schedules', valid()], ['PATCH', `/api/schedules/${s.id}`, { enabled: true }],
      ['DELETE', `/api/schedules/${s.id}`, undefined]] as const) {
      expect((await call(m, url, user, body)).statusCode, `${m} ${url}`).toBe(403);
    }
    expect((await call('DELETE', `/api/schedules/${s.id}`, admin)).statusCode).toBe(200);
    expect((await call('GET', '/api/schedules', admin)).json().schedules).toEqual([]);
    expect((await call('DELETE', `/api/schedules/${s.id}`, admin)).statusCode).toBe(404);
    expect(ctx.busEvents.some((e) => e.type === 'schedule-removed')).toBe(true);
  });

  it('validates the input', async () => {
    const bad: [Record<string, unknown>, number, RegExp?][] = [
      [{ time: '25:00' }, 400, /HH:MM/],
      [{ time: '6:00' }, 400],
      [{ days: [] }, 400, /at least one day/],
      [{ days: ['mon', 'mon'] }, 400],
      [{ days: ['monday'] }, 400],
      [{ action: 'TOGGLE' }, 400],
      [{ relayNo: 0 }, 400],
      [{ label: 'x'.repeat(65) }, 400],
      [{ label: 'a\nb' }, 400],
      [{ extra: 1 }, 400],
      [{ relayNo: 2 }, 404, /does not report relay 2/],
      [{ devicePk: 999 }, 404],
    ];
    for (const [over, status, msg] of bad) {
      const r = await call('POST', '/api/schedules', admin, { ...valid(), ...over });
      expect(r.statusCode, JSON.stringify(over)).toBe(status);
      if (msg) expect(r.json().message).toMatch(msg);
    }
    const ctl = ctx.devices.list().find((d) => d.kind === 'modbus')!.id;
    const r = await call('POST', '/api/schedules', admin, { ...valid(), devicePk: ctl });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('not_tasmota');
    const s = (await call('POST', '/api/schedules', admin, valid())).json().schedule;
    expect((await call('PATCH', `/api/schedules/${s.id}`, admin, { devicePk: ctl })).statusCode).toBe(409);
    expect((await call('PATCH', '/api/schedules/999', admin, { enabled: true })).statusCode).toBe(404);
  });
});

describe('schedule logs', () => {
  function capture() {
    const lines: { level: string; msg: string; obj: Record<string, unknown> }[] = [];
    const at = (level: string) => (obj: object | string, msg?: string) => {
      lines.push({ level, msg: msg ?? String(obj), obj: typeof obj === 'object' ? obj as Record<string, unknown> : {} });
    };
    return { lines, log: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') } };
  }
  function setupLogged() {
    const base = setup();
    const { lines, log } = capture();
    const store = new ScheduleStore(base.ctx.db, base.ctx.devices, base.ctx.bus, log, { timeZone: TZ, graceMs: 5 * MIN }, base.ctx.now);
    const scheduler = new Scheduler(store, base.ctx.commands, log, 1000, base.ctx.now);
    base.ctx.ingest.handle(`stat/${T}/POWER`, 'OFF');
    base.ctx.db.prepare("UPDATE relays SET name = 'Corridor' WHERE device_pk = ? AND relay_no = 1").run(base.pk);
    const at = async (t: number, alive = true) => { base.ctx.clock.t = t; if (alive) base.alive(); await scheduler.tick(); };
    return { ...base, store, scheduler, lines, at };
  }
  const who = (pk: number) => ({
    scheduleId: 1, label: 'Night', deviceId: T, devicePk: pk, relay: 1, relayName: 'Corridor', action: 'OFF',
    dueAt: '2026-12-21T10:00:00.000Z', dueLocal: '2026-12-21T18:00:00+08:00',
  });

  it('device offline: one "retrying" warning, no repeats, then "failed" after the grace period', async () => {
    const { ctx, pk, store, lines, at } = setupLogged();
    store.create({ devicePk: pk, relayNo: 1, action: 'OFF', time: '18:00', days: ['mon'], label: 'Night' }, ADMIN);
    expect(lines.at(-1)).toMatchObject({ msg: 'schedule created',
      obj: { scheduleId: 1, deviceId: T, devicePk: pk, label: 'Night', relayName: 'Corridor', time: '18:00', days: ['mon'], user: 'admin' } });
    ctx.ingest.handle(`tele/${T}/LWT`, 'Offline');
    lines.length = 0;
    for (const t of [manila(21, 18), manila(21, 18, 0, 1), manila(21, 18, 2)]) await at(t, false);
    expect(lines).toEqual([{ level: 'warn', msg: 'scheduled command not sent yet; retrying', obj: {
      ...who(pk), reason: 'device_offline', error: 'The device is offline; the command would not be delivered',
      retryUntil: '2026-12-21T18:05:00+08:00' } }]);
    await at(manila(21, 18, 5, 1), false);
    expect(lines.at(-1)).toMatchObject({ level: 'warn', msg: 'scheduled command failed', obj: { ...who(pk), afterRetries: true } });
    expect(String(lines.at(-1)!.obj.error)).toMatch(/^Not sent: The device is offline.*gave up 5 min/);
    expect(lines).toHaveLength(2);
  });

  it('sent late after retrying; missed after downtime; deleted device', async () => {
    const { ctx, pk, store, lines, at } = setupLogged();
    store.create({ devicePk: pk, relayNo: 1, action: 'OFF', time: '18:00', days: ['mon', 'tue', 'wed'], label: 'Night' }, ADMIN);
    ctx.ingest.handle(`tele/${T}/LWT`, 'Offline');
    await at(manila(21, 18), false);
    lines.length = 0;
    await at(manila(21, 18, 1));
    expect(lines).toEqual([{ level: 'info', msg: 'scheduled command sent', obj: { ...who(pk), commandId: 1, lateMs: 60_000 } }]);

    lines.length = 0;
    await at(manila(22, 19)); // the server was down at Tuesday 18:00
    expect(lines).toEqual([{ level: 'warn', msg: 'scheduled run missed', obj: {
      ...who(pk), dueAt: '2026-12-22T10:00:00.000Z', dueLocal: '2026-12-22T18:00:00+08:00',
      error: 'Not sent: the server was not running at the scheduled time (more than 5 min ago)' } }]);

    ctx.ingest.handle(`tele/${T}/LWT`, 'Offline');
    await ctx.commands.deleteDevice(pk, ADMIN);
    lines.length = 0;
    await at(manila(23, 18), false);
    expect(lines).toEqual([{ level: 'warn', msg: 'scheduled command failed', obj: {
      ...who(pk), dueAt: '2026-12-23T10:00:00.000Z', dueLocal: '2026-12-23T18:00:00+08:00',
      reason: 'device_not_found', error: 'Not sent: Device not found', afterRetries: false } }]);

    store.remove(1, { id: 1, username: 'ann' });
    expect(lines.at(-1)).toMatchObject({ msg: 'schedule deleted', obj: { scheduleId: 1, deviceId: T, time: '18:00', user: 'ann' } });
  });
});
