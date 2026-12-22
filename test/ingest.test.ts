import { describe, expect, it } from 'vitest';
import { ev, heartbeat, makeCtx } from './helpers.js';

const ID = 'relay-a1b2c3';
const HB = `tele/${ID}/heartbeat`;

function events(ctx: ReturnType<typeof makeCtx>, includeBaseline = false) {
  return ctx.history.query({ includeBaseline }).reverse();
}

describe('enrollment', () => {
  it('enrolls on the first valid heartbeat, with installed relays, names and an initial-state baseline', () => {
    const ctx = makeCtx();
    ctx.ingest.handle(HB, heartbeat({ relays: 0b101 }));
    const [d] = ctx.devices.list(ctx.now());
    expect(d).toMatchObject({ deviceId: ID, panelName: 'Panel A', location: 'Basement', fw: '1.0.0' });
    expect(d!.connectivity.status).toBe('online');
    expect(d!.relays).toHaveLength(16); // boards 3 and 4 disabled (modEn)
    expect(d!.relays[0]).toMatchObject({ relayNo: 1, name: 'Light 1', state: true, board: 1, boardOnline: true });
    expect(d!.relays[1]!.state).toBe(false);
    expect(events(ctx)).toHaveLength(0);
    const base = events(ctx, true);
    expect(base).toHaveLength(16);
    expect(base.every((e) => e.baseline && e.origin === 'device')).toBe(true);
  });

  it('enrolls on stat and event messages too', () => {
    const ctx = makeCtx();
    ctx.ingest.handle('stat/dev-1/relay/3', 'ON');
    ctx.ingest.handle('stat/dev-2/event', ev(1, 'ON', 'web'));
    expect(ctx.devices.list().map((d) => d.deviceId).sort()).toEqual(['dev-1', 'dev-2']);
    // An event is a real change, not a baseline.
    expect(events(ctx)).toMatchObject([{ deviceId: 'dev-2', relayNo: 1, state: 'ON', origin: 'device', deviceSource: 'web' }]);
  });

  it('an LWT alone does not enroll (Tasmota uses the same topic); it is applied when the device identifies itself', () => {
    const ctx = makeCtx();
    ctx.ingest.handle('tele/dev-3/LWT', 'Offline', true);
    expect(ctx.devices.list()).toHaveLength(0);
    ctx.ingest.handle('stat/dev-3/relay/1', 'ON', true);
    const [d] = ctx.devices.list(ctx.now());
    expect(d).toMatchObject({ deviceId: 'dev-3', kind: 'modbus', lwt: 'Offline' });
    expect(d!.connectivity.status).toBe('offline');
  });

  it('ignores invalid messages and does not enroll from them', () => {
    const ctx = makeCtx();
    ctx.ingest.handle(HB, 'garbage');
    ctx.ingest.handle(HB, '{"name":"no mask"}');
    ctx.ingest.handle('stat/x/relay/33', 'ON');
    ctx.ingest.handle('stat/x/relay/1', 'MAYBE');
    ctx.ingest.handle('stat/x/event', '{"relay":40,"state":"ON"}');
    ctx.ingest.handle('tele/x/LWT', 'dunno');
    ctx.ingest.handle('stat/a+b/relay/1', 'ON');
    expect(ctx.devices.list()).toHaveLength(0);
  });

  it('a device known only from retained messages is shown offline', () => {
    const ctx = makeCtx();
    ctx.ingest.handle(`stat/${ID}/relay/1`, 'ON', true);
    ctx.ingest.handle(`tele/${ID}/LWT`, 'Online', true);
    const [d] = ctx.devices.list(ctx.now());
    expect(d!.connectivity).toEqual({ status: 'offline', reason: 'never-seen' });
    expect(d!.relays.find((r) => r.relayNo === 1)!.state).toBe(true);
  });
});

describe('connectivity', () => {
  it('goes offline on LWT Offline and after heartbeats stop, and back online on a heartbeat', () => {
    const ctx = makeCtx();
    ctx.ingest.handle(HB, heartbeat());
    ctx.advance(1000);
    ctx.ingest.handle(`tele/${ID}/LWT`, 'Offline');
    expect(ctx.devices.list(ctx.now())[0]!.connectivity).toEqual({ status: 'offline', reason: 'lwt-offline' });
    ctx.advance(1000);
    ctx.ingest.handle(`tele/${ID}/LWT`, 'Online');
    ctx.ingest.handle(HB, heartbeat());
    expect(ctx.devices.list(ctx.now())[0]!.connectivity.status).toBe('online');
    ctx.advance(36_000);
    expect(ctx.devices.list(ctx.now())[0]!.connectivity).toEqual({ status: 'offline', reason: 'no-recent-messages' });
    // Device data is kept while offline.
    expect(ctx.devices.list(ctx.now())[0]!.relays).toHaveLength(16);
  });
});

describe('state changes and de-duplication', () => {
  it('records one row per change: stat then event (firmware order) gives one row with the event source', () => {
    const ctx = makeCtx();
    ctx.ingest.handle(HB, heartbeat());
    ctx.advance(5000);
    ctx.ingest.handle(`stat/${ID}/relay/4`, 'ON');
    ctx.ingest.handle(`stat/${ID}/event`, ev(4, 'ON', 'schedule'));
    ctx.advance(5000);
    ctx.ingest.handle(HB, heartbeat({ relays: 1 << 3 })); // heartbeat agrees: no new row
    ctx.ingest.handle(`stat/${ID}/relay/4`, 'ON', true); // retained replay: no new row
    const e = events(ctx);
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ relayNo: 4, state: 'ON', origin: 'device', deviceSource: 'schedule', detectedVia: 'stat',
      relayName: 'Light 4', panelName: 'Panel A', location: 'Basement', deviceTime: '2026-12-21 16:00:01', baseline: false });
  });

  it('event first, then stat: one row', () => {
    const ctx = makeCtx();
    ctx.ingest.handle(HB, heartbeat());
    ctx.ingest.handle(`stat/${ID}/event`, ev(2, 'ON', 'button'));
    ctx.ingest.handle(`stat/${ID}/relay/2`, 'ON');
    expect(events(ctx)).toMatchObject([{ relayNo: 2, deviceSource: 'button', detectedVia: 'event' }]);
  });

  it('ignores a redelivered event (QoS 1 duplicate)', () => {
    const ctx = makeCtx();
    ctx.ingest.handle(HB, heartbeat());
    ctx.ingest.handle(`stat/${ID}/event`, ev(2, 'ON', 'web'));
    ctx.ingest.handle(`stat/${ID}/event`, ev(2, 'ON', 'web'));
    expect(events(ctx)).toHaveLength(1);
  });

  it('records a change only seen in the heartbeat (event dropped by the device)', () => {
    const ctx = makeCtx();
    ctx.ingest.handle(HB, heartbeat());
    ctx.advance(10_000);
    ctx.ingest.handle(HB, heartbeat({ relays: 0b11 }));
    expect(events(ctx)).toMatchObject([
      { relayNo: 1, state: 'ON', detectedVia: 'heartbeat', deviceSource: null, origin: 'device' },
      { relayNo: 2, state: 'ON', detectedVia: 'heartbeat' },
    ]);
    // A late event (outside the 10 s window) does not change or duplicate it.
    ctx.advance(11_000);
    ctx.ingest.handle(`stat/${ID}/event`, ev(1, 'ON', 'modbus'));
    expect(events(ctx)[0]!.deviceSource).toBeNull();
    expect(events(ctx)).toHaveLength(2);
  });

  it('ON, OFF, ON records three rows', () => {
    const ctx = makeCtx();
    ctx.ingest.handle(HB, heartbeat());
    for (const s of ['ON', 'OFF', 'ON'] as const) {
      ctx.advance(1000);
      ctx.ingest.handle(`stat/${ID}/relay/1`, s);
      ctx.ingest.handle(`stat/${ID}/event`, ev(1, s, 'web'));
    }
    expect(events(ctx).map((e) => e.state)).toEqual(['ON', 'OFF', 'ON']);
  });

  it('pushes live updates on the bus', () => {
    const ctx = makeCtx();
    ctx.ingest.handle(HB, heartbeat());
    ctx.busEvents.length = 0;
    ctx.ingest.handle(`stat/${ID}/relay/1`, 'ON');
    expect(ctx.busEvents.map((e) => e.type)).toEqual(['device', 'relay-event']);
  });
});

describe('origin attribution', () => {
  async function online() {
    const ctx = makeCtx();
    ctx.ingest.handle(HB, heartbeat());
    const user = await ctx.auth.createUser('alice', 'password1', 'user');
    const pk = ctx.devices.list()[0]!.id;
    return { ctx, user, pk };
  }

  it('a confirmed portal command is recorded as origin "portal" with the user', async () => {
    const { ctx, user, pk } = await online();
    await ctx.commands.switchRelay(pk, 5, true, { id: user.id, username: user.username });
    expect(ctx.pub.sent).toEqual([{ topic: `cmnd/${ID}/relay/5`, payload: 'ON', retain: false }]);
    // Not changed until the device confirms.
    expect(ctx.devices.list()[0]!.relays.find((r) => r.relayNo === 5)!.state).toBe(false);
    ctx.advance(800);
    ctx.ingest.handle(`stat/${ID}/relay/5`, 'ON');
    ctx.ingest.handle(`stat/${ID}/event`, ev(5, 'ON', 'mqtt'));
    expect(events(ctx)).toMatchObject([{ relayNo: 5, state: 'ON', origin: 'portal', deviceSource: 'mqtt', username: 'alice' }]);
    const cmd = ctx.db.prepare('SELECT matched_event_id FROM commands').get() as { matched_event_id: number };
    expect(cmd.matched_event_id).toBe(events(ctx)[0]!.id);
  });

  it('a change from another source at the same moment is not credited to the portal', async () => {
    const { ctx, user, pk } = await online();
    await ctx.commands.switchRelay(pk, 5, true, { id: user.id, username: user.username });
    ctx.ingest.handle(`stat/${ID}/relay/5`, 'ON');
    ctx.ingest.handle(`stat/${ID}/event`, ev(5, 'ON', 'schedule'));
    expect(events(ctx)).toMatchObject([{ origin: 'device', deviceSource: 'schedule', username: null }]);
    const cmd = ctx.db.prepare('SELECT matched_event_id FROM commands').get() as { matched_event_id: number | null };
    expect(cmd.matched_event_id).toBeNull();
  });

  it('an MQTT change with no portal command (another MQTT client) is a device-side action', async () => {
    const { ctx } = await online();
    ctx.ingest.handle(`stat/${ID}/event`, ev(6, 'ON', 'mqtt'));
    expect(events(ctx)).toMatchObject([{ origin: 'device', deviceSource: 'mqtt' }]);
  });

  it('a confirmation after the match window is not credited to the portal', async () => {
    const { ctx, user, pk } = await online();
    await ctx.commands.switchRelay(pk, 5, true, { id: user.id, username: user.username });
    ctx.advance(16_000);
    ctx.ingest.handle(`stat/${ID}/event`, ev(5, 'ON', 'mqtt'));
    expect(events(ctx)[0]!.origin).toBe('device');
  });
});

describe('deleted devices', () => {
  it('a deleted device is not revived by retained messages but is re-enrolled by a live message; history is kept', async () => {
    const ctx = makeCtx();
    ctx.ingest.handle(HB, heartbeat());
    ctx.ingest.handle(`stat/${ID}/event`, ev(1, 'ON', 'web'));
    const pk = ctx.devices.list()[0]!.id;
    ctx.ingest.handle(`tele/${ID}/LWT`, 'Offline');
    await ctx.commands.deleteDevice(pk, { id: 1, username: 'admin' });
    expect(ctx.devices.list()).toHaveLength(0);

    ctx.ingest.handle(`stat/${ID}/relay/1`, 'ON', true);
    ctx.ingest.handle(`tele/${ID}/LWT`, 'Offline');
    expect(ctx.devices.list()).toHaveLength(0);
    const h = ctx.history.query({});
    expect(h).toHaveLength(1);
    expect(h[0]!.deviceDeleted).toBe(true);

    ctx.advance(1000);
    ctx.ingest.handle(HB, heartbeat({ relays: 1 })); // same state as before: nothing new to record
    const [d] = ctx.devices.list(ctx.now());
    expect(d!.id).toBe(pk); // same record, history still linked
    expect(d!.connectivity.status).toBe('online');
    expect(ctx.history.query({ devicePk: pk })).toHaveLength(1);
  });
});

describe('device web UI link', () => {
  it('links to http://<ip>/ from the heartbeat, only for a usable IPv4 address', async () => {
    const { deviceWebUrl } = await import('../src/devices.js');
    expect(deviceWebUrl('192.168.1.50')).toBe('http://192.168.1.50/');
    expect(deviceWebUrl(' 10.0.0.5 ')).toBe('http://10.0.0.5/');
    for (const bad of [null, '', '0.0.0.0', '127.0.0.1', '255.255.255.255', '224.0.0.1', '300.1.1.1',
      '192.168.1', 'evil.example', 'javascript:alert(1)', '192.168.1.5/x', '192.168.1.5:8080']) {
      expect(deviceWebUrl(bad), String(bad)).toBeNull();
    }
  });

  it('is part of the device data, and disappears when the device reports no IP', () => {
    const ctx = makeCtx();
    ctx.ingest.handle(HB, heartbeat({ ip: '192.168.1.77' }));
    expect(ctx.devices.list()[0]!.webUrl).toBe('http://192.168.1.77/');
    ctx.ingest.handle(HB, heartbeat({ ip: '' })); // firmware sends "" when WiFi is not connected
    expect(ctx.devices.list()[0]!.webUrl).toBeNull();
  });
});
