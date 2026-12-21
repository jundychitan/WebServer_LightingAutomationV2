/**
 * Simulated ESP32 Modbus relay controller, following the MQTT behaviour documented in the firmware
 * README (§5) and mqtt.cpp. For development and tests only.
 *
 *   npm run sim -- --url mqtt://localhost:1883 --id relay-a1b2c3 --name "Panel A" --location "Basement" [--boards 1,1,0,0]
 */
import mqtt, { type MqttClient } from 'mqtt';
import { fileURLToPath } from 'node:url';

export interface SimOptions {
  url: string;
  deviceId: string;
  name?: string;
  location?: string;
  modEn?: boolean[];
  heartbeatMs?: number;
  names?: string[];
}

export class SimDevice {
  client: MqttClient | null = null;
  mask = 0;
  names: string[];
  modEn: boolean[];
  modulesOnline: boolean[];
  private hbTimer: NodeJS.Timeout | null = null;
  private started = Date.now();

  constructor(public opts: SimOptions) {
    this.modEn = opts.modEn ?? [true, true, true, true];
    this.modulesOnline = [...this.modEn];
    this.names = opts.names ?? Array.from({ length: 32 }, (_, i) => `Circuit ${i + 1}`);
  }

  private t(kind: string, leaf: string) {
    return `${kind}/${this.opts.deviceId}/${leaf}`;
  }

  private enabled(n: number) {
    return this.modEn[Math.floor((n - 1) / 8)] === true;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const c = mqtt.connect(this.opts.url, {
        clientId: `${this.opts.deviceId}-sim`,
        will: { topic: this.t('tele', 'LWT'), payload: Buffer.from('Offline'), qos: 1, retain: true },
        reconnectPeriod: 1000,
      });
      this.client = c;
      c.once('error', reject);
      c.on('connect', async () => {
        await c.subscribeAsync(`cmnd/${this.opts.deviceId}/#`, { qos: 1 });
        await c.publishAsync(this.t('tele', 'LWT'), 'Online', { retain: true, qos: 1 });
        await this.publishAllStates();
        await this.heartbeat();
        if (!this.hbTimer) this.hbTimer = setInterval(() => void this.heartbeat(), this.opts.heartbeatMs ?? 10_000);
        resolve();
      });
      c.on('message', (topic, payload) => void this.onCommand(topic, payload.toString()));
    });
  }

  async publishAllStates() {
    for (let n = 1; n <= 32; n++) {
      if (this.enabled(n)) await this.client!.publishAsync(this.t('stat', `relay/${n}`), this.get(n) ? 'ON' : 'OFF', { retain: true });
    }
  }

  get(n: number) {
    return ((this.mask >>> (n - 1)) & 1) === 1;
  }

  async heartbeat() {
    const d = {
      id: this.opts.deviceId, name: this.opts.name ?? '', location: this.opts.location ?? '',
      mac: 'AA:BB:CC:DD:EE:FF', fw: '1.0.0', uptime: Math.floor((Date.now() - this.started) / 1000),
      rssi: -55, ip: '192.168.1.50', heap: 200000, time: localTime(), epoch: Math.floor(Date.now() / 1000),
      relays: this.mask >>> 0, names: this.names, modules: this.modulesOnline, modEn: this.modEn, ap: false,
    };
    await this.client?.publishAsync(this.t('tele', 'heartbeat'), JSON.stringify(d));
  }

  /** A confirmed relay change, as the firmware reports it: retained stat, then the event. */
  async change(n: number, on: boolean, source: string) {
    if (!this.enabled(n) || this.get(n) === on) return;
    this.mask = on ? (this.mask | (1 << (n - 1))) >>> 0 : (this.mask & ~(1 << (n - 1))) >>> 0;
    await this.client!.publishAsync(this.t('stat', `relay/${n}`), on ? 'ON' : 'OFF', { retain: true });
    await this.client!.publishAsync(this.t('stat', 'event'),
      JSON.stringify({ relay: n, name: this.names[n - 1], state: on ? 'ON' : 'OFF', source, time: localTime() }));
  }

  private async onCommand(topic: string, p: string) {
    const leaf = topic.slice(`cmnd/${this.opts.deviceId}/`.length);
    const v = p.trim().toUpperCase();
    if (leaf.startsWith('relay/')) {
      const n = Number(leaf.slice(6));
      if (!(n >= 1 && n <= 32)) return;
      if (v === 'TOGGLE') return this.change(n, !this.get(n), 'mqtt');
      if (v === 'ON' || v === '1') return this.change(n, true, 'mqtt');
      if (v === 'OFF' || v === '0') return this.change(n, false, 'mqtt');
    } else if (leaf === 'state') {
      await this.publishAllStates();
    }
  }

  /** Clean disconnect: the firmware has no clean shutdown, so publish what the broker's Last Will would. */
  async stop(opts: { crash?: boolean } = {}) {
    if (this.hbTimer) clearInterval(this.hbTimer);
    this.hbTimer = null;
    if (!this.client) return;
    if (opts.crash) {
      this.client.stream.destroy(); // broker publishes the Last Will
      this.client.end(true);
    } else {
      await this.client.publishAsync(this.t('tele', 'LWT'), 'Offline', { retain: true, qos: 1 });
      await this.client.endAsync();
    }
    this.client = null;
  }
}

function localTime() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (k: string, d?: string) => {
    const i = process.argv.indexOf(`--${k}`);
    return i > 0 ? process.argv[i + 1] : d;
  };
  const sim = new SimDevice({
    url: arg('url', 'mqtt://localhost:1883')!,
    deviceId: arg('id', 'relay-sim001')!,
    name: arg('name', 'Simulated Panel'),
    location: arg('location', 'Lab'),
    modEn: arg('boards', '1,1,1,1')!.split(',').map((x) => x.trim() === '1'),
  });
  await sim.start();
  console.log(`Simulating ${sim.opts.deviceId}. Press Ctrl+C to stop (sends LWT Offline).`);
  // Simulate an occasional local (schedule) change so history shows device-originated events.
  setInterval(() => {
    const n = 1 + Math.floor(Math.random() * 8);
    void sim.change(n, !sim.get(n), 'schedule');
  }, 60_000);
  process.on('SIGINT', async () => { await sim.stop(); process.exit(0); });
}
