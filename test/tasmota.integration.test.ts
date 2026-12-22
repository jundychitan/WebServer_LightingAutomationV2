/**
 * End to end over a real MQTT broker (aedes, in-process): simulated Tasmota device ⇄ broker ⇄ portal ⇄ HTTP API.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server, type AddressInfo } from 'node:net';
import { Aedes } from 'aedes';
import type { FastifyInstance } from 'fastify';
import { openDb, migrate } from '../src/db/index.js';
import { Bus } from '../src/bus.js';
import { DeviceStore } from '../src/devices.js';
import { HistoryStore } from '../src/history.js';
import { Ingestor } from '../src/ingest.js';
import { CommandService } from '../src/commands.js';
import { AuthService } from '../src/auth.js';
import { MqttService } from '../src/mqttService.js';
import { TasmotaQueries } from '../src/tasmotaQueries.js';
import { buildApp } from '../src/http/app.js';
import { silentLogger } from '../src/log.js';
import { TasmotaSim } from '../tools/sim-tasmota.js';
import { Scheduler, ScheduleStore } from '../src/schedules.js';

let broker: Aedes;
let server: Server;
let url: string;
let app: FastifyInstance;
let portalMqtt: MqttService;
let devices: DeviceStore;
let history: HistoryStore;
let queries: TasmotaQueries;
let commands: CommandService;
let bus: Bus;
let db: ReturnType<typeof openDb>;
let cookie: string;
let sim: TasmotaSim;
const TOPIC = 'tasmota_E2E001';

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

  db = openDb(':memory:');
  migrate(db);
  bus = new Bus();
  devices = new DeviceStore(db, 35_000);
  history = new HistoryStore(db);
  const ingest = new Ingestor(db, devices, history, bus, silentLogger,
    { commandMatchWindowMs: 15_000, onTasmotaSeen: (id) => queries.seen(id) });
  portalMqtt = new MqttService({ url, clientId: 'portal-tasmota-test' }, (t, p, r) => ingest.handle(t, p, r), silentLogger);
  queries = new TasmotaQueries(portalMqtt, devices, silentLogger, 50);
  commands = new CommandService(db, devices, portalMqtt, bus, silentLogger);
  const auth = new AuthService(db, 30 * 60_000, silentLogger);
  await auth.createUser('admin', 'adminpass1', 'admin');
  app = await buildApp({ auth, devices, history, commands, bus, mqttConnected: () => portalMqtt.isConnected(), cookieSecure: false });
  portalMqtt.start();
  await waitFor(() => portalMqtt.isConnected());
  const r = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'admin', password: 'adminpass1' } });
  cookie = `sid=${r.cookies.find((c) => c.name === 'sid')!.value}`;
});

afterAll(async () => {
  queries.stop();
  await sim?.stop().catch(() => {});
  await portalMqtt.stop();
  await app.close();
  await new Promise<void>((r) => broker.close(() => r()));
  server.close();
});

describe('portal ⇄ broker ⇄ Tasmota device', () => {
  it('enrolls the device and, by querying it, gets its state, details and energy readings without waiting a TelePeriod', async () => {
    sim = new TasmotaSim({ url, topic: TOPIC, telePeriodS: 300, loadW: 75, ip: '192.168.1.61' });
    await sim.start();
    const d = await waitFor(() => devices.list().find((x) => x.deviceId === TOPIC && x.meter && x.telePeriodS === 300 && x.fw));
    expect(d).toMatchObject({
      kind: 'tasmota', model: 'Nous D3T (simulated)', ip: '192.168.1.61', webUrl: 'http://192.168.1.61/', rssi: -57,
      connectivity: { status: 'online' }, relays: [{ relayNo: 1, state: false }],
    });
    expect(d.meter).toMatchObject({ stale: false, readings: { Power: 0, Voltage: 230.4 } });
  });

  it('switches the relay from the API, confirmed by the device, recorded once as a portal action', async () => {
    const pk = devices.list()[0]!.id;
    const r = await app.inject({ method: 'POST', url: `/api/devices/${pk}/relays/1`, payload: { state: 'ON' }, headers: { cookie } });
    expect(r.statusCode).toBe(202);
    await waitFor(() => devices.get(pk)!.relays[0]!.state === true);
    expect(sim.power[0]).toBe(true);
    await app.inject({ method: 'POST', url: `/api/devices/${pk}/refresh`, headers: { cookie } });
    await waitFor(() => devices.get(pk)!.meter!.readings.Power === 75);
    const ev = history.query({});
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ relayNo: 1, state: 'ON', origin: 'portal', username: 'admin' });
  });

  it('records the device button as a device action', async () => {
    await sim.pressButton();
    await waitFor(() => history.query({}).length === 2);
    expect(history.query({})[0]).toMatchObject({ state: 'OFF', origin: 'device', username: null });
  });

  it('runs a server-side schedule: publishes POWER at the due time and the device switches', async () => {
    const pk = devices.list()[0]!.id;
    const store = new ScheduleStore(db, devices, bus, silentLogger, { timeZone: 'UTC', graceMs: 300_000 });
    const nextMinute = Math.ceil((Date.now() + 1000) / 60_000) * 60_000;
    const hhmm = new Date(nextMinute).toISOString().slice(11, 16);
    const s = store.create({ devicePk: pk, relayNo: 1, action: 'ON', time: hhmm, days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] },
      { id: null, username: 'admin' });
    expect(s.nextRunAt).toBe(nextMinute);
    // The scheduler's clock is moved to the due time (the store keeps real time, so the schedule is active).
    const scheduler = new Scheduler(store, commands, silentLogger, 1000, () => nextMinute + 200);
    await scheduler.tick();
    await waitFor(() => sim.power[0] === true);
    const d = await waitFor(() => store.get(s.id)!.last?.confirmed && store.get(s.id));
    expect(d.last).toMatchObject({ status: 'sent', dueAt: nextMinute, confirmed: true });
    expect(history.query({})[0]).toMatchObject({ state: 'ON', origin: 'portal', username: `Schedule #${s.id}` });
    await scheduler.tick();
    expect(history.query({}).filter((e) => e.state === 'ON')).toHaveLength(2); // the earlier API switch + this run, no repeat
  });

  it('goes offline with stale readings when the device drops off (LWT from the broker)', async () => {
    const pk = devices.list()[0]!.id;
    await sim.stop(false);
    const d = await waitFor(() => devices.get(pk)!.connectivity.status === 'offline' && devices.get(pk));
    expect(d.connectivity.reason).toBe('lwt-offline');
    expect(d.meter!.stale).toBe(true);
    const r = await app.inject({ method: 'POST', url: `/api/devices/${pk}/relays/1`, payload: { state: 'ON' }, headers: { cookie } });
    expect(r.statusCode).toBe(409);
  });
});
