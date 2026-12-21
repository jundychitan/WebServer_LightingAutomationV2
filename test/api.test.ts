import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/http/app.js';
import { ev, heartbeat, makeCtx } from './helpers.js';

const ID = 'relay-a1b2c3';
let ctx: ReturnType<typeof makeCtx>;
let app: FastifyInstance;

beforeEach(async () => {
  ctx = makeCtx();
  // The API uses the real clock for connectivity; align the test clock with it.
  ctx.clock.t = Date.now();
  await ctx.auth.createUser('admin', 'adminpass1', 'admin');
  await ctx.auth.createUser('bob', 'userpass1', 'user');
  app = await buildApp({
    auth: ctx.auth, devices: ctx.devices, history: ctx.history, commands: ctx.commands, bus: ctx.bus,
    mqttConnected: () => ctx.pub.connected, cookieSecure: false,
  });
});
afterEach(async () => { await app.close(); });

async function login(username: string, password: string): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/api/login', payload: { username, password } });
  expect(r.statusCode).toBe(200);
  const c = r.cookies.find((x) => x.name === 'sid')!;
  expect(c.httpOnly).toBe(true);
  expect(c.sameSite).toBe('Strict');
  return `sid=${c.value}`;
}

function enroll(over: Record<string, unknown> = {}) {
  ctx.ingest.handle(`tele/${ID}/heartbeat`, heartbeat(over));
  return ctx.devices.list()[0]!.id;
}

describe('authentication', () => {
  it('requires a session for the API', async () => {
    for (const url of ['/api/devices', '/api/history', '/api/me', '/api/history.csv']) {
      expect((await app.inject({ url })).statusCode, url).toBe(401);
    }
  });

  it('rejects wrong passwords and locks after 5 failures', async () => {
    for (let i = 0; i < 5; i++) {
      const r = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'bob', password: 'nope' } });
      expect(r.statusCode).toBe(401);
    }
    const r = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'bob', password: 'userpass1' } });
    expect(r.statusCode).toBe(429);
  });

  it('logout ends the session', async () => {
    const cookie = await login('bob', 'userpass1');
    expect((await app.inject({ url: '/api/me', headers: { cookie } })).json().user.username).toBe('bob');
    await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie } });
    expect((await app.inject({ url: '/api/me', headers: { cookie } })).statusCode).toBe(401);
  });

  it('refuses cross-origin state changes', async () => {
    const cookie = await login('bob', 'userpass1');
    const pk = enroll();
    const r = await app.inject({
      method: 'POST', url: `/api/devices/${pk}/relays/1`, payload: { state: 'ON' },
      headers: { cookie, origin: 'http://evil.example', host: 'localhost:80' },
    });
    expect(r.statusCode).toBe(403);
    expect(ctx.pub.sent).toHaveLength(0);
  });

  it('sets security headers', async () => {
    const r = await app.inject({ url: '/' });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-security-policy']).toContain("default-src 'self'");
    expect(r.headers['x-content-type-options']).toBe('nosniff');
  });
});

describe('devices and relay control', () => {
  it('lists devices with relays', async () => {
    const cookie = await login('bob', 'userpass1');
    enroll({ relays: 1 });
    const r = await app.inject({ url: '/api/devices', headers: { cookie } });
    const [d] = r.json().devices;
    expect(d).toMatchObject({ deviceId: ID, panelName: 'Panel A', location: 'Basement', connectivity: { status: 'online' } });
    expect(d.relays[0]).toMatchObject({ relayNo: 1, state: true, name: 'Light 1' });
  });

  it('switches a relay by publishing the documented command, and validates input', async () => {
    const cookie = await login('bob', 'userpass1');
    const pk = enroll();
    const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url, payload: payload as object, headers: { cookie } });

    const ok = await post(`/api/devices/${pk}/relays/3`, { state: 'ON' });
    expect(ok.statusCode).toBe(202);
    expect(ctx.pub.sent).toEqual([{ topic: `cmnd/${ID}/relay/3`, payload: 'ON', retain: false }]);

    expect((await post(`/api/devices/${pk}/relays/3`, { state: 'maybe' })).statusCode).toBe(400);
    expect((await post(`/api/devices/${pk}/relays/33`, { state: 'ON' })).statusCode).toBe(400);
    expect((await post(`/api/devices/${pk}/relays/20`, { state: 'ON' })).json().error).toBe('relay_not_found'); // board 3 disabled
    expect((await post(`/api/devices/999/relays/1`, { state: 'ON' })).statusCode).toBe(404);

    ctx.pub.connected = false;
    expect((await post(`/api/devices/${pk}/relays/3`, { state: 'ON' })).statusCode).toBe(503);
    ctx.pub.connected = true;
    ctx.pub.fail = true;
    expect((await post(`/api/devices/${pk}/relays/3`, { state: 'ON' })).statusCode).toBe(502);
    ctx.pub.fail = false;

    ctx.ingest.handle(`tele/${ID}/LWT`, 'Offline');
    const off = await post(`/api/devices/${pk}/relays/3`, { state: 'ON' });
    expect(off.statusCode).toBe(409);
    expect(off.json().error).toBe('device_offline');
  });

  it('refuses to switch a relay whose board is not responding', async () => {
    const cookie = await login('bob', 'userpass1');
    const pk = enroll({ modules: [true, false, false, false] });
    const r = await app.inject({ method: 'POST', url: `/api/devices/${pk}/relays/9`, payload: { state: 'ON' }, headers: { cookie } });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('board_offline');
  });

  it('refresh publishes cmnd/<id>/state', async () => {
    const cookie = await login('bob', 'userpass1');
    const pk = enroll();
    const r = await app.inject({ method: 'POST', url: `/api/devices/${pk}/refresh`, headers: { cookie } });
    expect(r.statusCode).toBe(202);
    expect(ctx.pub.sent[0]!.topic).toBe(`cmnd/${ID}/state`);
  });
});

describe('device deletion', () => {
  it('is admin-only, refused while online, and keeps history', async () => {
    const pk = enroll();
    ctx.ingest.handle(`stat/${ID}/event`, ev(1, 'ON', 'web'));
    const user = await login('bob', 'userpass1');
    const admin = await login('admin', 'adminpass1');
    const del = (cookie: string) => app.inject({ method: 'DELETE', url: `/api/devices/${pk}`, headers: { cookie } });

    expect((await del(user)).statusCode).toBe(403);
    expect((await del(admin)).json().error).toBe('device_online');

    ctx.ingest.handle(`tele/${ID}/LWT`, 'Offline');
    const r = await del(admin);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, retainedCleared: true });
    // Retained LWT and stat/<id>/relay/<n> cleared with empty retained messages.
    expect(ctx.pub.sent).toHaveLength(33);
    expect(ctx.pub.sent.every((m) => m.payload === '' && m.retain)).toBe(true);

    expect((await app.inject({ url: '/api/devices', headers: { cookie: admin } })).json().devices).toHaveLength(0);
    const h = (await app.inject({ url: '/api/history', headers: { cookie: admin } })).json();
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ deviceId: ID, deviceDeleted: true, relayNo: 1, state: 'ON' });
    expect((await del(admin)).statusCode).toBe(404);
  });
});

describe('history', () => {
  it('filters, paginates and exports CSV', async () => {
    const cookie = await login('bob', 'userpass1');
    const pk = enroll();
    for (let i = 0; i < 5; i++) {
      ctx.ingest.handle(`stat/${ID}/event`, ev(1, i % 2 ? 'OFF' : 'ON', 'schedule'));
    }
    ctx.ingest.handle(`stat/${ID}/event`, ev(2, 'ON', 'web'));
    const get = (q: string) => app.inject({ url: `/api/history${q}`, headers: { cookie } });

    expect((await get('')).json().events).toHaveLength(6);
    expect((await get(`?device=${pk}&relay=2`)).json().events).toHaveLength(1);
    expect((await get('?origin=portal')).json().events).toHaveLength(0);
    expect((await get('?baseline=1')).json().events).toHaveLength(6 + 16);
    expect((await get('?from=2000-01-01&to=2001-01-01')).json().events).toHaveLength(0);
    expect((await get('?from=nonsense')).statusCode).toBe(400);

    const p1 = (await get('?limit=4')).json();
    expect(p1.events).toHaveLength(4);
    const p2 = (await get(`?limit=4&before=${p1.nextBefore}`)).json();
    expect(p2.events).toHaveLength(2);
    expect(p2.nextBefore).toBeNull();

    const csv = await app.inject({ url: `/api/history.csv?relay=1`, headers: { cookie } });
    expect(csv.headers['content-type']).toContain('text/csv');
    const lines = csv.body.trim().split('\r\n');
    expect(lines[0]).toBe('event_id,time_utc,location,panel,device_id,relay,relay_name,state,origin,device_source,user,detected_via,initial_state,device_time');
    expect(lines).toHaveLength(6);
    expect(lines[1]).toContain(',Basement,Panel A,relay-a1b2c3,1,Light 1,ON,device,schedule,');
  });

  it('CSV neutralises formula injection in device-supplied names', async () => {
    const cookie = await login('bob', 'userpass1');
    enroll({ names: ['=HYPERLINK("x")'] });
    ctx.ingest.handle(`stat/${ID}/relay/1`, 'ON');
    const csv = await app.inject({ url: '/api/history.csv', headers: { cookie } });
    expect(csv.body).toContain(`"'=HYPERLINK(""x"")"`);
  });
});

describe('user administration', () => {
  it('admin manages users; the last admin is protected; users cannot administer', async () => {
    const admin = await login('admin', 'adminpass1');
    const user = await login('bob', 'userpass1');
    expect((await app.inject({ url: '/api/users', headers: { cookie: user } })).statusCode).toBe(403);

    const created = await app.inject({ method: 'POST', url: '/api/users', headers: { cookie: admin },
      payload: { username: 'carol', password: 'carolpass', role: 'user' } });
    expect(created.statusCode).toBe(201);
    const dup = await app.inject({ method: 'POST', url: '/api/users', headers: { cookie: admin },
      payload: { username: 'CAROL', password: 'carolpass', role: 'user' } });
    expect(dup.statusCode).toBe(409);
    const weak = await app.inject({ method: 'POST', url: '/api/users', headers: { cookie: admin },
      payload: { username: 'dave', password: 'short', role: 'user' } });
    expect(weak.statusCode).toBe(400);

    const adminId = ctx.auth.listUsers().find((u) => u.username === 'admin')!.id;
    const demote = await app.inject({ method: 'PATCH', url: `/api/users/${adminId}`, headers: { cookie: admin }, payload: { role: 'user' } });
    expect(demote.json().error).toBe('last_admin');
    const self = await app.inject({ method: 'DELETE', url: `/api/users/${adminId}`, headers: { cookie: admin } });
    expect(self.json().error).toBe('self_delete');

    const bobId = ctx.auth.listUsers().find((u) => u.username === 'bob')!.id;
    const reset = await app.inject({ method: 'POST', url: `/api/users/${bobId}/password`, headers: { cookie: admin }, payload: { password: 'newpass123' } });
    expect(reset.statusCode).toBe(200);
    // Reset logs bob out everywhere.
    expect((await app.inject({ url: '/api/me', headers: { cookie: user } })).statusCode).toBe(401);
  });

  it('a user changes their own password with the current one', async () => {
    const cookie = await login('bob', 'userpass1');
    const wrong = await app.inject({ method: 'POST', url: '/api/account/password', headers: { cookie }, payload: { current: 'x', next: 'another123' } });
    expect(wrong.json().error).toBe('wrong_password');
    const ok = await app.inject({ method: 'POST', url: '/api/account/password', headers: { cookie }, payload: { current: 'userpass1', next: 'another123' } });
    expect(ok.statusCode).toBe(200);
    await login('bob', 'another123');
  });
});
