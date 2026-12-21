/**
 * End to end over a real MQTT broker (aedes, in-process): simulated firmware ⇄ broker ⇄ portal ⇄ HTTP API.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server, type AddressInfo } from 'node:net';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
import type { FastifyInstance } from 'fastify';
import { openDb, migrate } from '../src/db/index.js';
import { Bus } from '../src/bus.js';
import { DeviceStore } from '../src/devices.js';
import { HistoryStore } from '../src/history.js';
import { Ingestor } from '../src/ingest.js';
import { CommandService } from '../src/commands.js';
import { AuthService } from '../src/auth.js';
import { MqttService } from '../src/mqttService.js';
import { buildApp } from '../src/http/app.js';
import { TimeBroadcaster } from '../src/timeSync.js';
import { silentLogger } from '../src/log.js';
import { SimDevice } from '../tools/sim-device.js';

let broker: Aedes;
let server: Server;
let url: string;
let app: FastifyInstance;
let portalMqtt: MqttService;
let devices: DeviceStore;
let history: HistoryStore;
let cookie: string;
let sim: SimDevice;
let timeSync: TimeBroadcaster;

async function waitFor<T>(fn: () => T | undefined | null | false, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 25));
  }
}

beforeAll(async () => {
  broker = await Aedes.createBroker();
  server = createServer(broker.handle);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `mqtt://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const db = openDb(':memory:');
  migrate(db);
  const bus = new Bus();
  devices = new DeviceStore(db, 35_000);
  history = new HistoryStore(db);
  const ingest = new Ingestor(db, devices, history, bus, silentLogger, { commandMatchWindowMs: 15_000 });
  portalMqtt = new MqttService({ url, clientId: 'portal-test' }, (t, p, r) => {
    ingest.handle(t, p, r);
    timeSync.onMessage(t, p, r);
  }, silentLogger);
  timeSync = new TimeBroadcaster(portalMqtt, 'server_data/timeSync', 60_000, silentLogger, () => new Date(), 50);
  const commands = new CommandService(db, devices, portalMqtt, bus, silentLogger);
  const auth = new AuthService(db, 30 * 60_000, silentLogger);
  await auth.createUser('admin', 'adminpass1', 'admin');
  app = await buildApp({ auth, devices, history, commands, bus, mqttConnected: () => portalMqtt.isConnected(), cookieSecure: false });
  portalMqtt.start();
  await waitFor(() => portalMqtt.isConnected());

  const r = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'admin', password: 'adminpass1' } });
  cookie = `sid=${r.cookies.find((c) => c.name === 'sid')!.value}`;
});

afterAll(async () => {
  timeSync.stop();
  await sim?.stop().catch(() => {});
  await portalMqtt.stop();
  await app.close();
  await new Promise<void>((r) => broker.close(() => r()));
  server.close();
});

describe('portal ⇄ broker ⇄ device', () => {
  it('auto-enrolls a device from its MQTT messages, and sends it the server time when it comes online', async () => {
    const probe = mqtt.connect(url);
    const times: string[] = [];
    probe.on('message', (_t, p) => times.push(p.toString()));
    await probe.subscribeAsync('server_data/timeSync');
    sim = new SimDevice({ url, deviceId: 'relay-e2e001', name: 'Main DB', location: 'Level 1', modEn: [true, false, false, false], heartbeatMs: 300 });
    await sim.start();
    const msg = await waitFor(() => times[0]);
    await probe.endAsync();
    const sent = Date.parse(JSON.parse(msg).time);
    expect(Math.abs(sent - Date.now())).toBeLessThan(5000);
    const d = await waitFor(() => devices.list().find((x) => x.deviceId === 'relay-e2e001' && x.connectivity.status === 'online' && x.relays.length === 8));
    expect(d).toMatchObject({ panelName: 'Main DB', location: 'Level 1' });
  });

  it('switches a relay from the API, confirmed by the device, recorded once as a portal action', async () => {
    const pk = devices.list()[0]!.id;
    const r = await app.inject({ method: 'POST', url: `/api/devices/${pk}/relays/2`, payload: { state: 'ON' }, headers: { cookie } });
    expect(r.statusCode).toBe(202);
    await waitFor(() => devices.get(pk)!.relays.find((x) => x.relayNo === 2)!.state === true);
    await waitFor(() => history.query({}).find((e) => e.deviceSource === 'mqtt'));
    // Let several heartbeats and the retained stat pass: still a single row.
    await new Promise((res) => setTimeout(res, 800));
    const ev = history.query({});
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ relayNo: 2, state: 'ON', origin: 'portal', deviceSource: 'mqtt', username: 'admin' });
  });

  it('records a change made at the device as a device action', async () => {
    await sim.change(3, true, 'schedule');
    const e = await waitFor(() => history.query({ relayNo: 3 })[0]);
    expect(e).toMatchObject({ origin: 'device', deviceSource: 'schedule', state: 'ON' });
  });

  it('shows the device offline when its connection drops (Last Will), then deletes it and clears retained topics', async () => {
    const pk = devices.list()[0]!.id;
    await sim.stop({ crash: true });
    await waitFor(() => devices.get(pk)!.connectivity.status === 'offline');
    expect(devices.get(pk)!.connectivity.reason).toBe('lwt-offline');

    const r = await app.inject({ method: 'DELETE', url: `/api/devices/${pk}`, headers: { cookie } });
    expect(r.json()).toEqual({ ok: true, retainedCleared: true });
    expect(devices.list()).toHaveLength(0);
    expect(history.query({})).toHaveLength(2); // history kept

    // Nothing retained is left on the broker for this device.
    const probe = mqtt.connect(url);
    const got: string[] = [];
    probe.on('message', (t, p) => { if (p.length) got.push(t); });
    await probe.subscribeAsync(['stat/relay-e2e001/#', 'tele/relay-e2e001/#']);
    await new Promise((res) => setTimeout(res, 300));
    await probe.endAsync();
    expect(got).toEqual([]);
  });

  it('re-enrolls the deleted device when it reports again', async () => {
    sim = new SimDevice({ url, deviceId: 'relay-e2e001', name: 'Main DB', location: 'Level 1', modEn: [true, false, false, false], heartbeatMs: 300 });
    await sim.start();
    const d = await waitFor(() => devices.list().find((x) => x.connectivity.status === 'online'));
    expect(history.query({ devicePk: d.id }).length).toBeGreaterThanOrEqual(2);
  });
});
