import { openDb, migrate } from '../src/db/index.js';
import { Bus, type BusEvent } from '../src/bus.js';
import { DeviceStore } from '../src/devices.js';
import { HistoryStore } from '../src/history.js';
import { Ingestor } from '../src/ingest.js';
import { CommandService, type Publisher } from '../src/commands.js';
import { AuthService } from '../src/auth.js';
import { silentLogger } from '../src/log.js';

export class FakePublisher implements Publisher {
  connected = true;
  sent: { topic: string; payload: string; retain: boolean }[] = [];
  fail = false;
  isConnected() { return this.connected; }
  async publish(topic: string, payload: string, opts: { qos: 0 | 1; retain: boolean }) {
    if (this.fail) throw new Error('boom');
    this.sent.push({ topic, payload, retain: opts.retain });
  }
}

export function makeCtx() {
  const clock = { t: Date.UTC(2026, 11, 21, 8, 0, 0) };
  const now = () => clock.t;
  const db = openDb(':memory:');
  migrate(db);
  const bus = new Bus();
  const busEvents: BusEvent[] = [];
  bus.on((e) => busEvents.push(e));
  const devices = new DeviceStore(db, 35_000);
  const history = new HistoryStore(db);
  const ingest = new Ingestor(db, devices, history, bus, silentLogger, { commandMatchWindowMs: 15_000 }, now);
  const pub = new FakePublisher();
  const commands = new CommandService(db, devices, pub, bus, silentLogger, now);
  const auth = new AuthService(db, 30 * 60_000, silentLogger, now);
  const advance = (ms: number) => { clock.t += ms; };
  return { db, bus, busEvents, devices, history, ingest, pub, commands, auth, clock, now, advance };
}

export function heartbeat(over: Record<string, unknown> = {}) {
  return JSON.stringify({
    id: 'relay-a1b2c3', name: 'Panel A', location: 'Basement', mac: 'AA:BB', fw: '1.0.0', uptime: 100, rssi: -60,
    ip: '10.0.0.5', heap: 1, time: '2026-12-21 16:00:00', epoch: 1, relays: 0,
    names: Array.from({ length: 32 }, (_, i) => `Light ${i + 1}`),
    modules: [true, true, false, false], modEn: [true, true, false, false], ap: false, ...over,
  });
}

export const ev = (relay: number, state: 'ON' | 'OFF', source: string) =>
  JSON.stringify({ relay, name: `Light ${relay}`, state, source, time: '2026-12-21 16:00:01' });
