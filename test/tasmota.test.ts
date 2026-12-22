/**
 * Tasmota devices (e.g. Nous D3T). The payloads below are copied from the Tasmota documentation:
 *   STATE   docs/DeepSleep (rules example), SENSOR docs/devices/Sonoff-Pow-R2 (telemetry),
 *   INFO1/2 docs/API (init sequence), RESULT/POWER docs/MQTT (command flow).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/http/app.js';
import { heartbeat, makeCtx } from './helpers.js';
import {
  parseInfo, parseResult, parseSensor, parseState, parseTasmotaTopic, tasmotaPowerTopic, tasmotaWindowMs,
} from '../src/tasmota.js';
import { formatReading, validateEnergy } from '../src/meter.js';

const T = 'tasmota_D3T001';
const DOC_STATE = '{"Time":"2021-06-27T15:03:44+02:00","Uptime":"0T00:00:13","UptimeSec":13,"Heap":28,"SleepMode":"Dynamic","Sleep":50,"LoadAvg":19,"MqttCount":1,"POWER":"ON","Wifi":{"AP":1,"SSId":"DEMOAP","BSSId":"XX:XX:XX:XX:XX:XX","Channel":1,"Mode":"11n","RSSI":86,"Signal":-57,"LinkCount":1,"Downtime":"0T00:00:07"}}';
const DOC_SENSOR = '{"Time":"2018-02-15T17:37:10","ENERGY":{"TotalStartTime":"2018-11-14T18:39:40","Total":6.294,"Yesterday":5.340,"Today":0.954,"Period":217,"Power":2635,"ApparentPower":2650,"ReactivePower":282,"Factor":0.99,"Voltage":227,"Current":11.661}}';
const DOC_INFO1 = '{"Module":"Generic","Version":"7.0.0.3(tasmota)","FallbackTopic":"cmnd/DVES_15568C_fb/","GroupTopic":"cmnd/sonoffs/"}';
const DOC_INFO2 = '{"WebServerMode":"Admin","Hostname":"wemos2","IPAddress":"192.168.2.191"}';
const STATUS5 = '{"StatusNET":{"Hostname":"d3t","IPAddress":"192.168.1.60","Gateway":"192.168.1.1","Subnetmask":"255.255.255.0","DNSServer":"192.168.1.1","Mac":"2C:3A:E8:12:34:56","Webserver":2,"WifiConfig":4}}';

describe('Tasmota protocol', () => {
  it('parses the documented topics with the default FullTopic %prefix%/%topic%/', () => {
    expect(parseTasmotaTopic(`tele/${T}/STATE`)).toEqual({ kind: 't-state', deviceId: T });
    expect(parseTasmotaTopic(`tele/${T}/SENSOR`)).toEqual({ kind: 't-sensor', deviceId: T });
    expect(parseTasmotaTopic(`stat/${T}/RESULT`)).toEqual({ kind: 't-result', deviceId: T });
    expect(parseTasmotaTopic(`stat/${T}/POWER`)).toEqual({ kind: 't-power', deviceId: T, relayNo: 1, indexed: false });
    expect(parseTasmotaTopic(`stat/${T}/POWER2`)).toEqual({ kind: 't-power', deviceId: T, relayNo: 2, indexed: true });
    expect(parseTasmotaTopic(`stat/${T}/STATUS5`)).toEqual({ kind: 't-status5', deviceId: T });
    for (const bad of [`stat/${T}/POWER33`, `stat/${T}/POWER0`, `tele/${T}/LWT`, `tele/${T}/heartbeat`,
      `stat/${T}/event`, `tele/${T}/STATE/x`, 'tele/a+b/STATE', `cmnd/${T}/POWER`, `tele/${T}/POWER_LOW`]) {
      expect(parseTasmotaTopic(bad), bad).toBeNull();
    }
  });

  it('STATE: time, uptime, Wi-Fi signal in dBm and relay state', () => {
    expect(parseState(DOC_STATE)).toEqual({
      time: '2021-06-27T15:03:44+02:00', uptimeS: 13, signalDbm: -57,
      powers: [{ relayNo: 1, indexed: false, on: true }], invalidPowers: [],
    });
    expect(parseState('{"Time":"x","POWER1":"OFF","POWER2":"ON"}')!.powers).toEqual([
      { relayNo: 1, indexed: true, on: false }, { relayNo: 2, indexed: true, on: true }]);
    // A changed StateText (e.g. "AN") is not guessed at.
    expect(parseState('{"Time":"x","POWER":"AN"}')).toMatchObject({ powers: [], invalidPowers: ['POWER'] });
    for (const bad of ['', 'nope', '[]', '{"POWER":"ON"}', '{"Time":5}']) expect(parseState(bad), bad).toBeNull();
  });

  it('SENSOR: the ENERGY fields with plausible numbers only', () => {
    expect(parseSensor(DOC_SENSOR)).toEqual({
      time: '2018-02-15T17:37:10',
      energy: {
        readings: { Power: 2635, Voltage: 227, Current: 11.661, Factor: 0.99, ApparentPower: 2650, ReactivePower: 282,
          Today: 0.954, Yesterday: 5.34, Total: 6.294, Period: 217 },
        rejected: [], totalStartTime: '2018-11-14T18:39:40',
      },
    });
    // A SENSOR without energy monitoring (only another sensor) has no readings to show.
    expect(parseSensor('{"Time":"2019-01-01T00:00:00","AM2301":{"Temperature":24.6,"Humidity":58.2},"TempUnit":"C"}'))
      .toEqual({ time: '2019-01-01T00:00:00', energy: null });
    expect(parseSensor('{"Time":"t","ENERGY":{"Power":"12","Voltage":-5,"Current":null,"Factor":3,"Today":0.5}}')!.energy)
      .toEqual({ readings: { Today: 0.5 }, rejected: ['Power', 'Voltage', 'Current', 'Factor'], totalStartTime: null });
    expect(parseSensor('{"Time":"t","ENERGY":[1,2]}')!.energy!.readings).toEqual({});
  });

  it('INFO1/INFO2/STATUS: module, firmware, IP and MAC', () => {
    expect(parseInfo('t-info1', DOC_INFO1)).toEqual({ module: 'Generic', version: '7.0.0.3(tasmota)', ip: null, mac: null });
    expect(parseInfo('t-info2', DOC_INFO2)).toEqual({ module: null, version: null, ip: '192.168.2.191', mac: null });
    expect(parseInfo('t-status5', STATUS5)).toEqual({ module: null, version: null, ip: '192.168.1.60', mac: '2C:3A:E8:12:34:56' });
    expect(parseInfo('t-status2', '{"StatusFWR":{"Version":"14.3.0(tasmota32)"}}')!.version).toBe('14.3.0(tasmota32)');
    expect(parseInfo('t-info1', '{"RestartReason":"x"}')).toBeNull();
  });

  it('RESULT: relay states and the TelePeriod reply; other replies carry neither', () => {
    expect(parseResult('{"POWER":"ON"}')).toEqual({ powers: [{ relayNo: 1, indexed: false, on: true }], invalidPowers: [], telePeriodS: null });
    expect(parseResult('{"TelePeriod":60}')!.telePeriodS).toBe(60);
    expect(parseResult('{"TelePeriod":5}')!.telePeriodS).toBeNull(); // outside 0 / 10..3600
    expect(parseResult('{"PowerOnState":3}')).toEqual({ powers: [], invalidPowers: [], telePeriodS: null });
  });

  it('command topics and the reporting window', () => {
    expect(tasmotaPowerTopic(T, 1, false)).toBe(`cmnd/${T}/POWER`);
    expect(tasmotaPowerTopic(T, 1, true)).toBe(`cmnd/${T}/POWER1`);
    expect(tasmotaPowerTopic(T, 2, null)).toBe(`cmnd/${T}/POWER2`);
    expect(tasmotaWindowMs(null, 35_000)).toBe(750_000); // default TelePeriod 300 s × 2.5
    expect(tasmotaWindowMs(10, 35_000)).toBe(35_000);
    expect(tasmotaWindowMs(0, 35_000)).toBeNull();
  });

  it('meter definitions: validation and units', () => {
    expect(validateEnergy({ Power: Number.NaN, Voltage: 231.2, Bogus: 1 })).toEqual({ readings: { Voltage: 231.2 }, rejected: ['Power'] });
    expect(formatReading('Voltage', 231.24)).toMatch(/^231[.,]2 V$/);
    expect(formatReading('Factor', 0.97)).toMatch(/^0[.,]97$/);
    expect(formatReading('Total', 6.2944)).toMatch(/^6[.,]294 kWh$/);
    expect(formatReading('Unknown', 1)).toBe('—');
  });
});

describe('Tasmota devices in the portal', () => {
  const boot = (ctx: ReturnType<typeof makeCtx>, topic = T) => {
    ctx.ingest.handle(`tele/${topic}/LWT`, 'Online', true);
    ctx.ingest.handle(`tele/${topic}/INFO1`, DOC_INFO1);
    ctx.ingest.handle(`tele/${topic}/INFO2`, DOC_INFO2);
    ctx.ingest.handle(`stat/${topic}/RESULT`, '{"POWER":"OFF"}');
    ctx.ingest.handle(`stat/${topic}/POWER`, 'OFF');
  };

  it('enrolls from its documented messages, with only the relay it reports and no boards', () => {
    const ctx = makeCtx();
    boot(ctx);
    const [d] = ctx.devices.list(ctx.now());
    expect(d).toMatchObject({
      deviceId: T, kind: 'tasmota', panelName: T, location: null, model: 'Generic', fw: '7.0.0.3(tasmota)',
      ip: '192.168.2.191', webUrl: 'http://192.168.2.191/', lwt: 'Online', meter: null,
      connectivity: { status: 'online', reason: null },
    });
    expect(d!.relays).toEqual([{ relayNo: 1, name: '', state: false, stateChangedAt: ctx.now(), board: null, boardOnline: null }]);
    // Initial state recorded once (RESULT and POWER both report it).
    expect(ctx.history.query({ includeBaseline: true })).toHaveLength(1);
  });

  it('asks a newly seen device for its details (callback), once per enrolment or live LWT Online', async () => {
    const { Ingestor } = await import('../src/ingest.js');
    const { silentLogger } = await import('../src/log.js');
    const ctx = makeCtx();
    const seen: string[] = [];
    const ingest = new Ingestor(ctx.db, ctx.devices, ctx.history, ctx.bus, silentLogger,
      { commandMatchWindowMs: 15_000, onTasmotaSeen: (id) => seen.push(id) }, ctx.now);
    ingest.handle(`tele/${T}/STATE`, DOC_STATE, true); // retained: not live, no query
    ingest.handle(`tele/${T}/STATE`, DOC_STATE);
    ingest.handle(`tele/${T}/SENSOR`, DOC_SENSOR);
    ingest.handle(`tele/${T}/LWT`, 'Online');
    ingest.handle('tele/relay-x1/heartbeat', heartbeat({ id: 'relay-x1' }));
    expect(seen).toEqual([T, T]);
  });

  it('a STATE message: state, uptime and signal; a portal command is attributed to the user', async () => {
    const ctx = makeCtx();
    boot(ctx);
    const pk = ctx.devices.list()[0]!.id;
    const ann = await ctx.auth.createUser('ann', 'annpass123', 'user');
    const { commandId } = await ctx.commands.switchRelay(pk, 1, true, { id: ann.id, username: 'ann' });
    expect(commandId).toBeGreaterThan(0);
    expect(ctx.pub.sent.at(-1)).toEqual({ topic: `cmnd/${T}/POWER`, payload: 'ON', retain: false });
    ctx.advance(500);
    ctx.ingest.handle(`stat/${T}/RESULT`, '{"POWER":"ON"}');
    ctx.ingest.handle(`stat/${T}/POWER`, 'ON');
    ctx.ingest.handle(`tele/${T}/STATE`, DOC_STATE);
    const ev = ctx.history.query({});
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ relayNo: 1, state: 'ON', origin: 'portal', username: 'ann', detectedVia: 'stat' });
    expect(ctx.devices.list()[0]).toMatchObject({ rssi: -57, uptimeS: 13, deviceTime: '2021-06-27T15:03:44+02:00' });
    // Button on the device: no matching command, so a device action.
    ctx.advance(60_000);
    ctx.ingest.handle(`stat/${T}/POWER`, 'OFF');
    expect(ctx.history.query({})[0]).toMatchObject({ state: 'OFF', origin: 'device', username: null });
  });

  it('uses POWER<x> for a device that reports indexed relays', async () => {
    const ctx = makeCtx();
    ctx.ingest.handle(`tele/${T}/STATE`, '{"Time":"t","POWER1":"OFF","POWER2":"ON"}');
    const d = ctx.devices.list()[0]!;
    expect(d.relays.map((r) => [r.relayNo, r.state])).toEqual([[1, false], [2, true]]);
    const a = await ctx.auth.createUser('a', 'apass12345', 'user');
    await ctx.commands.switchRelay(d.id, 1, true, { id: a.id, username: 'a' });
    expect(ctx.pub.sent.at(-1)!.topic).toBe(`cmnd/${T}/POWER1`);
    await expect(ctx.commands.switchRelay(d.id, 3, true, { id: a.id, username: 'a' })).rejects.toMatchObject({ status: 404 });
  });

  it('stores live energy readings; keeps them on a malformed message; marks them stale, never current', () => {
    const ctx = makeCtx();
    boot(ctx);
    ctx.ingest.handle(`tele/${T}/SENSOR`, DOC_SENSOR);
    let m = ctx.devices.list(ctx.now())[0]!.meter!;
    expect(m).toMatchObject({ readings: { Power: 2635, Voltage: 227, Total: 6.294 }, totalStartTime: '2018-11-14T18:39:40', stale: false });
    const at = m.receivedAt;

    ctx.advance(1000);
    ctx.ingest.handle(`tele/${T}/SENSOR`, '{"Time":"t","ENERGY":{"Power":"broken"}}');
    ctx.ingest.handle(`tele/${T}/SENSOR`, 'not json');
    ctx.ingest.handle(`tele/${T}/SENSOR`, '{"Time":"t","ENERGY":{"Power":5,"Voltage":230}}', true); // retained: not current
    m = ctx.devices.list(ctx.now())[0]!.meter!;
    expect(m.receivedAt).toBe(at);
    expect(m.readings.Power).toBe(2635);

    // A later valid message replaces the set: fields it does not carry are not shown any more.
    ctx.ingest.handle(`tele/${T}/SENSOR`, '{"Time":"t2","ENERGY":{"Power":40,"Voltage":231}}');
    expect(ctx.devices.list(ctx.now())[0]!.meter!.readings).toEqual({ Power: 40, Voltage: 231 });

    // Device stays online (LWT) but SENSOR stops: stale after 2.5 TelePeriods (default 300 s).
    ctx.advance(749_000);
    expect(ctx.devices.list(ctx.now())[0]!.meter!.stale).toBe(false);
    ctx.advance(2_000);
    const d = ctx.devices.list(ctx.now())[0]!;
    expect(d.meter!.stale).toBe(true);
    expect(d.connectivity).toEqual({ status: 'offline', reason: 'no-recent-messages' });
  });

  it('readings of a device that went offline (LWT) are stale; a SENSOR without ENERGY shows none', () => {
    const ctx = makeCtx();
    boot(ctx);
    ctx.ingest.handle(`tele/${T}/SENSOR`, DOC_SENSOR);
    ctx.ingest.handle(`tele/${T}/LWT`, 'Offline');
    expect(ctx.devices.list(ctx.now())[0]!.meter!.stale).toBe(true);

    const c2 = makeCtx();
    c2.ingest.handle('tele/plug1/SENSOR', '{"Time":"t","AM2301":{"Temperature":24.6}}');
    expect(c2.devices.list()[0]).toMatchObject({ kind: 'tasmota', meter: null, relays: [] });
  });

  it('uses the reported TelePeriod for its online window; with TelePeriod 0 only the LWT counts', () => {
    const ctx = makeCtx();
    boot(ctx);
    ctx.ingest.handle(`stat/${T}/RESULT`, '{"TelePeriod":60}');
    expect(ctx.devices.list()[0]!.telePeriodS).toBe(60);
    ctx.advance(151_000);
    expect(ctx.devices.list(ctx.now())[0]!.connectivity.status).toBe('offline');
    ctx.ingest.handle(`stat/${T}/RESULT`, '{"TelePeriod":0}');
    ctx.advance(3_600_000);
    expect(ctx.devices.list(ctx.now())[0]!.connectivity.status).toBe('online');
    ctx.ingest.handle(`tele/${T}/LWT`, 'Offline');
    expect(ctx.devices.list(ctx.now())[0]!.connectivity).toEqual({ status: 'offline', reason: 'lwt-offline' });
  });

  it('ignores malformed messages without enrolling', () => {
    const ctx = makeCtx();
    for (const [topic, p] of [[`stat/${T}/POWER`, 'MAYBE'], [`stat/${T}/RESULT`, '{"PowerOnState":3}'],
      [`stat/${T}/RESULT`, 'x'], [`tele/${T}/STATE`, '{"POWER":"ON"}'], [`tele/${T}/SENSOR`, '[]'],
      [`tele/${T}/INFO1`, '{}'], [`stat/${T}/POWER`, '']] as const) {
      ctx.ingest.handle(topic, p);
    }
    expect(ctx.devices.list()).toHaveLength(0);
  });

  it('converts an empty controller record created from its LWT by an older version', () => {
    const ctx = makeCtx();
    // What an older portal stored for a Tasmota LWT: a controller with 32 unknown relays, no heartbeat.
    const pk = Number(ctx.db.prepare("INSERT INTO devices (device_id, enrolled_at, lwt, lwt_at) VALUES (?, 1, 'Online', 1)").run(T).lastInsertRowid);
    const ins = ctx.db.prepare('INSERT INTO relays (device_pk, relay_no) VALUES (?, ?)');
    for (let n = 1; n <= 32; n++) ins.run(pk, n);
    ctx.ingest.handle(`tele/${T}/STATE`, DOC_STATE);
    const [d] = ctx.devices.list(ctx.now());
    expect(d).toMatchObject({ id: pk, kind: 'tasmota', lwt: 'Online' });
    expect(d!.relays.map((r) => r.relayNo)).toEqual([1]);
  });

  it('does not mix up a controller and a Tasmota device that share an ID', () => {
    const ctx = makeCtx();
    ctx.ingest.handle('tele/shared1/heartbeat', heartbeat({ id: 'shared1' }));
    ctx.ingest.handle('tele/shared1/STATE', DOC_STATE);
    ctx.ingest.handle('tele/tas1/STATE', DOC_STATE);
    ctx.ingest.handle('tele/tas1/heartbeat', heartbeat({ id: 'tas1' }));
    const kinds = Object.fromEntries(ctx.devices.list().map((d) => [d.deviceId, [d.kind, d.relays.length]]));
    expect(kinds).toEqual({ shared1: ['modbus', 16], tas1: ['tasmota', 1] });
  });

  it('refresh sends the documented queries; delete clears its retained topics', async () => {
    const ctx = makeCtx();
    boot(ctx);
    const pk = ctx.devices.list()[0]!.id;
    await ctx.commands.requestState(pk);
    expect(ctx.pub.sent.map((m) => [m.topic, m.payload])).toEqual([
      [`cmnd/${T}/TelePeriod`, ''], [`cmnd/${T}/Status`, '5'], [`cmnd/${T}/Status`, '2']]);
    ctx.ingest.handle(`tele/${T}/LWT`, 'Offline');
    ctx.pub.sent = [];
    await ctx.commands.deleteDevice(pk, { id: 1, username: 'admin' });
    const cleared = ctx.pub.sent.map((m) => m.topic);
    expect(ctx.pub.sent.every((m) => m.retain && m.payload === '')).toBe(true);
    expect(cleared).toEqual(expect.arrayContaining([`tele/${T}/LWT`, `tele/${T}/SENSOR`, `tele/${T}/STATE`,
      `stat/${T}/POWER`, `stat/${T}/POWER1`, `stat/${T}/RESULT`]));
    // Deleted: the empty retained messages coming back are ignored, not re-enrolling it.
    for (const t of cleared) ctx.ingest.handle(t, '', true);
    expect(ctx.devices.list()).toHaveLength(0);
  });
});

describe('Tasmota device API', () => {
  let ctx: ReturnType<typeof makeCtx>;
  let app: FastifyInstance;
  const login = async (u: string, p: string) => {
    const r = await app.inject({ method: 'POST', url: '/api/login', payload: { username: u, password: p } });
    return `sid=${r.cookies.find((c) => c.name === 'sid')!.value}`;
  };
  beforeEach(async () => {
    ctx = makeCtx();
    ctx.clock.t = Date.now(); // the API reads connectivity and staleness against the real clock
    await ctx.auth.createUser('admin', 'adminpass1', 'admin');
    await ctx.auth.createUser('bob', 'userpass1', 'user');
    app = await buildApp({ auth: ctx.auth, devices: ctx.devices, history: ctx.history, commands: ctx.commands, bus: ctx.bus,
      mqttConnected: () => true, cookieSecure: false });
  });
  afterEach(async () => { await app.close(); });

  it('admins set the panel name and location of a Tasmota device; controllers are refused', async () => {
    ctx.ingest.handle(`tele/${T}/STATE`, DOC_STATE);
    ctx.ingest.handle('tele/relay-z9/heartbeat', heartbeat({ id: 'relay-z9' }));
    const [tas, ctl] = [ctx.devices.list().find((d) => d.kind === 'tasmota')!, ctx.devices.list().find((d) => d.kind === 'modbus')!];
    const admin = await login('admin', 'adminpass1');
    const patch = (id: number, payload: unknown, cookie = admin) =>
      app.inject({ method: 'PATCH', url: `/api/devices/${id}`, payload: payload as object, headers: { cookie } });

    const r = await patch(tas.id, { name: '  Corridor D3T ', location: 'Ground Floor' });
    expect(r.statusCode).toBe(200);
    expect(r.json().device).toMatchObject({ panelName: 'Corridor D3T', location: 'Ground Floor' });
    expect((await patch(tas.id, { location: '' })).json().device).toMatchObject({ location: null, panelName: 'Corridor D3T' });
    expect((await patch(tas.id, { name: 'x'.repeat(65) })).statusCode).toBe(400);
    expect((await patch(tas.id, { name: 'a\u0007b' })).statusCode).toBe(400);
    expect((await patch(tas.id, { ip: '1.2.3.4' })).statusCode).toBe(400);
    expect((await patch(ctl.id, { name: 'X' })).statusCode).toBe(409);
    expect((await patch(tas.id, { name: 'X' }, await login('bob', 'userpass1'))).statusCode).toBe(403);
    // Events after a rename carry the new name and location.
    ctx.ingest.handle(`stat/${T}/POWER`, 'OFF');
    expect(ctx.history.query({})[0]).toMatchObject({ panelName: 'Corridor D3T', location: null });
  });

  it('admins name the relays of a Tasmota device; device messages do not overwrite the names', async () => {
    ctx.ingest.handle(`tele/${T}/STATE`, '{"Time":"t","POWER1":"OFF","POWER2":"OFF"}');
    ctx.ingest.handle('tele/relay-z9/heartbeat', heartbeat({ id: 'relay-z9' }));
    const tas = ctx.devices.list().find((d) => d.kind === 'tasmota')!;
    const ctl = ctx.devices.list().find((d) => d.kind === 'modbus')!;
    const admin = await login('admin', 'adminpass1');
    const patch = (id: number, payload: unknown, cookie = admin) =>
      app.inject({ method: 'PATCH', url: `/api/devices/${id}`, payload: payload as object, headers: { cookie } });

    ctx.ingest.handle(`stat/${T}/POWER1`, 'ON'); // recorded with the old (empty) name
    const r = await patch(tas.id, { relays: [{ relayNo: 1, name: '  Corridor lights ' }, { relayNo: 2, name: 'Stairs' }] });
    expect(r.statusCode).toBe(200);
    expect(r.json().device.relays.map((x: { name: string }) => x.name)).toEqual(['Corridor lights', 'Stairs']);
    expect(r.json().device.panelName).toBe(T); // name and location untouched when not sent

    // Clearing a name falls back to "Relay <n>" in the UI.
    const cleared = await patch(tas.id, { relays: [{ relayNo: 2, name: '' }] });
    expect(cleared.json().device.relays[1].name).toBe('');
    // Validation, permissions, controllers.
    expect((await patch(tas.id, { relays: [{ relayNo: 3, name: 'x' }] })).statusCode).toBe(404);
    expect((await patch(tas.id, { relays: [{ relayNo: 1, name: 'a' }, { relayNo: 1, name: 'b' }] })).statusCode).toBe(400);
    expect((await patch(tas.id, { relays: [{ relayNo: 1, name: 'x'.repeat(65) }] })).statusCode).toBe(400);
    expect((await patch(tas.id, { relays: [{ relayNo: 1, name: 'a\tb' }] })).statusCode).toBe(400);
    expect((await patch(tas.id, { relays: [{ relayNo: 1 }] })).statusCode).toBe(400);
    expect((await patch(tas.id, { relays: [{ relayNo: 1, name: 'x' }] }, await login('bob', 'userpass1'))).statusCode).toBe(403);
    expect((await patch(ctl.id, { relays: [{ relayNo: 1, name: 'x' }] })).statusCode).toBe(409);
    expect(ctx.devices.get(tas.id)!.relays[0]!.name).toBe('Corridor lights');

    // Device messages keep the names; new events carry the new name, the earlier one keeps its own.
    ctx.ingest.handle(`tele/${T}/STATE`, '{"Time":"t","POWER1":"ON","POWER2":"OFF"}');
    ctx.ingest.handle(`stat/${T}/RESULT`, '{"POWER1":"OFF"}');
    expect(ctx.devices.get(tas.id)!.relays.map((x) => x.name)).toEqual(['Corridor lights', '']);
    const [latest, earlier] = ctx.history.query({});
    expect(latest).toMatchObject({ relayNo: 1, state: 'OFF', relayName: 'Corridor lights' });
    expect(earlier).toMatchObject({ relayNo: 1, state: 'ON', relayName: '' });
  });

  it('lists Tasmota devices with their readings, and switches them over the API', async () => {
    ctx.ingest.handle(`tele/${T}/STATE`, DOC_STATE);
    ctx.ingest.handle(`tele/${T}/SENSOR`, DOC_SENSOR);
    const cookie = await login('bob', 'userpass1');
    const { devices } = (await app.inject({ url: '/api/devices', headers: { cookie } })).json();
    expect(devices[0]).toMatchObject({ kind: 'tasmota', meter: { readings: { Power: 2635 }, stale: false } });
    const r = await app.inject({ method: 'POST', url: `/api/devices/${devices[0].id}/relays/1`, payload: { state: 'OFF' }, headers: { cookie } });
    expect(r.statusCode).toBe(202);
    expect(ctx.pub.sent.at(-1)).toMatchObject({ topic: `cmnd/${T}/POWER`, payload: 'OFF' });
  });
});
