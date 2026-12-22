import { describe, expect, it } from 'vitest';
import { ConnectionLog } from '../src/connectionLog.js';
import { historyCsv } from '../src/history.js';
import { silentLogger } from '../src/log.js';
import { buildApp } from '../src/http/app.js';
import { heartbeat, makeCtx, ev } from './helpers.js';

const ID = 'relay-a1b2c3';
const T = 'tasmota_D3T001';
const S = 1000;

function setup() {
  const ctx = makeCtx();
  const lines: { msg: string; obj: Record<string, unknown> }[] = [];
  const log = { ...silentLogger, info: (o: object, m?: string) => lines.push({ msg: m!, obj: o as never }),
    warn: (o: object, m?: string) => lines.push({ msg: m!, obj: o as never }) };
  const conn = new ConnectionLog(ctx.db, ctx.history, ctx.bus, log, 35_000, ctx.now);
  const t0 = ctx.clock.t;
  conn.brokerStatus(true);
  const beat = () => ctx.ingest.handle(`tele/${ID}/heartbeat`, heartbeat());
  const at = (ms: number) => { ctx.clock.t = t0 + ms; conn.check(); };
  const entries = () => ctx.history.query({ type: 'connection' }).reverse();
  return { ctx, conn, beat, at, t0, entries, lines };
}

describe('online/offline history', () => {
  it('records offline after the heartbeat window, and online again with the time offline', () => {
    const { ctx, beat, at, t0, entries, lines } = setup();
    beat();
    at(1 * S);
    expect(entries()).toEqual([]); // the first status is taken silently
    at(36 * S); // listening for a full window yet, but the last heartbeat (t0) is only 36 s old
    expect(entries()).toHaveLength(1);
    expect(entries()[0]).toMatchObject({
      kind: 'connection', state: 'OFFLINE', reason: 'timeout', occurredAt: t0 + 35 * S, lastSeenAt: t0,
      deviceId: ID, panelName: 'Panel A', location: 'Basement', relayNo: null, origin: null,
    });
    at(100 * S); // no repeat while it stays offline
    expect(entries()).toHaveLength(1);
    ctx.clock.t = t0 + 600 * S;
    beat();
    at(601 * S);
    expect(entries()).toHaveLength(2);
    expect(entries()[1]).toMatchObject({ state: 'ONLINE', reason: null, occurredAt: t0 + 600 * S, offlineMs: 565 * S });
    expect(lines.map((l) => l.msg)).toEqual(['device went offline', 'device back online']);
    expect(lines[0]!.obj).toMatchObject({ deviceId: ID, reason: 'timeout', lastSeenAt: new Date(t0).toISOString() });
    expect(lines[1]!.obj).toMatchObject({ deviceId: ID, offlineS: 565 });
    const live = ctx.busEvents.filter((e) => e.type === 'history-event');
    expect(live).toHaveLength(2);
  });

  it('records the Last Will at once, and online again on a live message', () => {
    const { ctx, beat, at, t0, entries } = setup();
    beat();
    at(1 * S);
    ctx.clock.t = t0 + 5 * S;
    ctx.ingest.handle(`tele/${ID}/LWT`, 'Offline');
    at(5 * S);
    expect(entries()).toMatchObject([{ state: 'OFFLINE', reason: 'lwt', occurredAt: t0 + 5 * S, lastSeenAt: t0 }]);
    at(60 * S); // no repeat, and no second (timeout) entry
    expect(entries()).toHaveLength(1);
    ctx.clock.t = t0 + 20 * S;
    ctx.ingest.handle(`tele/${ID}/LWT`, 'Online');
    at(20 * S);
    expect(entries()[1]).toMatchObject({ state: 'ONLINE', offlineMs: 15 * S });
  });

  it('does not blame devices for the portal losing the broker; resumes after a full window', () => {
    const { ctx, conn, beat, at, t0, entries } = setup();
    beat();
    at(1 * S);
    conn.brokerStatus(false);
    at(60 * S);
    expect(entries()).toEqual([]);
    ctx.clock.t = t0 + 300 * S;
    conn.brokerStatus(true); // reconnected; the device's last heartbeat is 300 s old
    at(301 * S);
    expect(entries()).toEqual([]);
    beat(); // it is still there
    at(320 * S);
    expect(entries()).toEqual([]);
    at(400 * S); // now really silent for longer than a window since the reconnect
    expect(entries()).toMatchObject([{ state: 'OFFLINE', reason: 'timeout', occurredAt: t0 + 336 * S }]);
  });

  it('keeps its place across a restart, and a Tasmota device uses its TelePeriod window', () => {
    const { ctx, at, t0, entries } = setup();
    ctx.ingest.handle(`tele/${T}/STATE`, JSON.stringify({ Time: '2026-12-21T16:00:00', UptimeSec: 60, POWER: 'OFF' }));
    at(1 * S);
    at(400 * S); // default TelePeriod 300 s: window 750 s
    expect(entries()).toEqual([]);
    at(751 * S);
    expect(entries()).toMatchObject([{ deviceId: T, state: 'OFFLINE', reason: 'timeout', occurredAt: t0 + 750 * S }]);
    // A new monitor (the server restarted) does not record it again.
    const again = new ConnectionLog(ctx.db, ctx.history, ctx.bus, silentLogger, 35_000, ctx.now);
    again.brokerStatus(true);
    ctx.clock.t = t0 + 2000 * S;
    again.check();
    expect(entries()).toHaveLength(1);
  });

  it('merges with relay changes in the list, paging, filters and CSV', async () => {
    const { ctx, beat, at, t0 } = setup();
    beat();
    at(1 * S);
    ctx.clock.t = t0 + 2 * S;
    ctx.ingest.handle(`stat/${ID}/event`, ev(1, 'ON', 'button'));
    at(40 * S); // offline, dated t0 + 37 s (the relay event at 2 s was its last message)
    ctx.clock.t = t0 + 50 * S;
    beat();
    at(50 * S); // online at t0 + 50 s; the heartbeat's relays=0 records relay 1 OFF at the same time
    const all = ctx.history.query({});
    expect(all.map((e) => `${e.kind}:${e.state}`)).toEqual(['relay:OFF', 'connection:ONLINE', 'connection:OFFLINE', 'relay:ON']);
    // Pages of one follow the same order.
    const seen: string[] = [];
    let before: string | undefined;
    for (;;) {
      const [e] = ctx.history.query({ limit: 1, before });
      if (!e) break;
      seen.push(`${e.kind}:${e.state}`);
      before = e.cursor;
    }
    expect(seen).toEqual(all.map((e) => `${e.kind}:${e.state}`));
    expect(ctx.history.query({ type: 'relay' })).toHaveLength(2);
    expect(ctx.history.query({ relayText: 'Light' })).toHaveLength(2); // a relay filter shows relay changes only
    expect(ctx.history.query({ origin: 'device' })).toHaveLength(2);
    expect(ctx.history.query({ location: 'Basement', type: 'connection' })).toHaveLength(2);
    expect(ctx.history.query({ location: 'Roof' })).toHaveLength(0);
    expect(ctx.history.query({ from: t0 + 40 * S })).toHaveLength(2);
    expect(ctx.history.query({ to: t0 + 40 * S }).map((e) => e.state)).toEqual(['OFFLINE', 'ON']);
    expect(ctx.history.options().devices).toHaveLength(1);

    const csv = [...historyCsv(ctx.history.iterate({}))].join('').trim().split('\r\n');
    expect(csv).toHaveLength(5);
    expect(csv[1]).toMatch(/,ON,device,button,.*,relay,,,$/);
    expect(csv[2]).toBe(`1,${new Date(t0 + 37 * S).toISOString()},Basement,Panel A,${ID},,,OFFLINE,,,,,,,offline,timeout,${new Date(t0 + 2 * S).toISOString()},`);
    expect(csv[3]).toBe(`2,${new Date(t0 + 50 * S).toISOString()},Basement,Panel A,${ID},,,ONLINE,,,,,,,online,,,13`);

    // API: type filter, opaque paging position, and a bad one rejected.
    const app = await buildApp({ ...ctx, logger: false, mqttConnected: () => true });
    await ctx.auth.createUser('ann', 'password-123', 'user');
    const login = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'ann', password: 'password-123' } });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const get = (q: string) => app.inject({ url: `/api/history?${q}`, headers: { cookie } });
    const p1 = (await get('type=connection&limit=1')).json();
    expect(p1.events[0]).toMatchObject({ state: 'ONLINE' });
    expect((await get(`type=connection&limit=1&before=${p1.nextBefore}`)).json().events[0]).toMatchObject({ state: 'OFFLINE' });
    expect((await get('before=123')).statusCode).toBe(400);
    expect((await get('type=other')).statusCode).toBe(400);
    await app.close();
  });
});
