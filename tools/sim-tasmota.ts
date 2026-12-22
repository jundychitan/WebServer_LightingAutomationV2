/**
 * Simulated Tasmota power-monitoring switch (in the style of a Nous D3T), publishing only messages whose
 * format is documented by Tasmota (see src/tasmota.ts for the sources). For development and tests only.
 *
 *   npx tsx tools/sim-tasmota.ts --url mqtt://localhost:1883 --topic tasmota_D3T001 [--relays 1] [--tele 300] [--load 60]
 *
 * --relays 1 reports "POWER" (one relay, Tasmota's default); --relays 2 reports "POWER1"/"POWER2".
 */
import mqtt, { type MqttClient } from 'mqtt';
import { fileURLToPath } from 'node:url';

export interface TasmotaSimOptions {
  url: string;
  topic: string;
  relays?: number;
  telePeriodS?: number;
  /** Load in watts on relay 1 while it is ON. */
  loadW?: number;
  ip?: string;
  /** Publish ENERGY in SENSOR (true) or a SENSOR without energy monitoring (false). */
  energy?: boolean;
}

export class TasmotaSim {
  client: MqttClient | null = null;
  power: boolean[];
  telePeriodS: number;
  today = 0.127;
  yesterday = 3.058;
  total = 3.185;
  private teleTimer: NodeJS.Timeout | null = null;
  private lastEnergyAt = Date.now();
  private started = Date.now();

  constructor(public opts: TasmotaSimOptions) {
    this.power = Array.from({ length: opts.relays ?? 1 }, () => false);
    this.telePeriodS = opts.telePeriodS ?? 300;
  }

  private t(prefix: string, leaf: string) { return `${prefix}/${this.opts.topic}/${leaf}`; }
  private key(i: number) { return this.power.length === 1 ? 'POWER' : `POWER${i + 1}`; }
  private time() { return new Date().toISOString().slice(0, 19); }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const c = mqtt.connect(this.opts.url, {
        clientId: `DVES_${this.opts.topic.slice(-6).toUpperCase()}`,
        will: { topic: this.t('tele', 'LWT'), payload: Buffer.from('Offline'), qos: 1, retain: true },
        reconnectPeriod: 1000,
      });
      this.client = c;
      c.once('error', reject);
      c.on('connect', async () => {
        await c.subscribeAsync(`cmnd/${this.opts.topic}/#`, { qos: 1 });
        // Init sequence as in the Tasmota API docs: LWT, INFO1-3, then the power state of each relay.
        await c.publishAsync(this.t('tele', 'LWT'), 'Online', { retain: true, qos: 1 });
        await this.pub('tele', 'INFO1', { Module: 'Nous D3T (simulated)', Version: '14.3.0(tasmota32)',
          FallbackTopic: `cmnd/DVES_${this.opts.topic.slice(-6).toUpperCase()}_fb/`, GroupTopic: 'cmnd/tasmotas/' });
        await this.pub('tele', 'INFO2', { WebServerMode: 'Admin', Hostname: this.opts.topic, IPAddress: this.opts.ip ?? '192.168.1.60' });
        await this.pub('tele', 'INFO3', { RestartReason: 'Software/System restart' });
        for (let i = 0; i < this.power.length; i++) await this.publishPower(i);
        if (!this.teleTimer && this.telePeriodS > 0) {
          this.teleTimer = setInterval(() => void this.telemetry(), this.telePeriodS * 1000);
        }
        resolve();
      });
      c.on('message', (topic, payload) => void this.onCommand(topic, payload.toString()));
    });
  }

  private async pub(prefix: string, leaf: string, body: unknown) {
    await this.client!.publishAsync(this.t(prefix, leaf), typeof body === 'string' ? body : JSON.stringify(body), { qos: 0 });
  }

  /** stat/<topic>/RESULT {"POWER":"ON"} and stat/<topic>/POWER ON, as in the docs' command flow. */
  async publishPower(i: number) {
    const v = this.power[i] ? 'ON' : 'OFF';
    await this.pub('stat', 'RESULT', { [this.key(i)]: v });
    await this.pub('stat', this.key(i), v);
  }

  private accumulate() {
    const now = Date.now();
    const wh = (this.watts() * (now - this.lastEnergyAt)) / 3_600_000;
    this.lastEnergyAt = now;
    this.today += wh / 1000;
    this.total += wh / 1000;
    return wh;
  }

  watts() { return this.power[0] ? (this.opts.loadW ?? 60) : 0; }

  async telemetry() {
    const period = this.accumulate();
    const state: Record<string, unknown> = {
      Time: this.time(), Uptime: '0T00:10:00', UptimeSec: Math.round((Date.now() - this.started) / 1000),
      Heap: 28, SleepMode: 'Dynamic', Sleep: 50, LoadAvg: 19, MqttCount: 1,
    };
    this.power.forEach((on, i) => { state[this.key(i)] = on ? 'ON' : 'OFF'; });
    state.Wifi = { AP: 1, SSId: 'Lighting', BSSId: '00:00:00:00:00:00', Channel: 1, Mode: '11n', RSSI: 86, Signal: -57, LinkCount: 1, Downtime: '0T00:00:07' };
    await this.pub('tele', 'STATE', state);
    const p = this.watts();
    const v = 230.4;
    const sensor: Record<string, unknown> = { Time: this.time() };
    if (this.opts.energy !== false) {
      sensor.ENERGY = {
        TotalStartTime: '2026-01-01T00:00:00', Total: +this.total.toFixed(3), Yesterday: this.yesterday,
        Today: +this.today.toFixed(3), Period: Math.round(period), Power: p, ApparentPower: p ? p + 2 : 0,
        ReactivePower: p ? 9 : 0, Factor: p ? 0.97 : 0, Voltage: v, Current: +(p / v).toFixed(3),
      };
    }
    await this.pub('tele', 'SENSOR', sensor);
  }

  private async onCommand(topic: string, payload: string) {
    const cmd = topic.split('/')[2]?.toUpperCase() ?? '';
    const m = /^POWER(\d*)$/.exec(cmd);
    if (m) {
      const i = m[1] ? Number(m[1]) - 1 : 0;
      if (i < 0 || i >= this.power.length) return;
      const p = payload.trim().toUpperCase();
      this.accumulate();
      if (p === 'ON' || p === '1') this.power[i] = true;
      else if (p === 'OFF' || p === '0') this.power[i] = false;
      else if (p === 'TOGGLE' || p === '2') this.power[i] = !this.power[i];
      await this.publishPower(i);
      return;
    }
    if (cmd === 'TELEPERIOD') {
      if (payload.trim()) this.telePeriodS = Number(payload);
      await this.pub('stat', 'RESULT', { TelePeriod: this.telePeriodS });
      await this.telemetry();
      return;
    }
    if (cmd === 'STATUS' && payload.trim() === '5') {
      await this.pub('stat', 'STATUS5', { StatusNET: { Hostname: this.opts.topic, IPAddress: this.opts.ip ?? '192.168.1.60',
        Gateway: '192.168.1.1', Subnetmask: '255.255.255.0', DNSServer: '192.168.1.1', Mac: '2C:3A:E8:12:34:56', Webserver: 2, WifiConfig: 4 } });
    } else if (cmd === 'STATUS' && payload.trim() === '2') {
      await this.pub('stat', 'STATUS2', { StatusFWR: { Version: '14.3.0(tasmota32)', BuildDateTime: '2026-11-01T10:00:00' } });
    }
  }

  /** Physical button: toggles relay 1 locally. */
  async pressButton() {
    this.accumulate();
    this.power[0] = !this.power[0];
    await this.publishPower(0);
  }

  async stop(graceful = true) {
    if (this.teleTimer) clearInterval(this.teleTimer);
    this.teleTimer = null;
    if (!this.client) return;
    if (graceful) {
      await this.client.publishAsync(this.t('tele', 'LWT'), 'Offline', { retain: true, qos: 1 });
      await this.client.endAsync();
    } else {
      this.client.end(true); // the broker publishes the LWT "Offline"
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (k: string, d?: string) => {
    const i = process.argv.indexOf(`--${k}`);
    return i > 0 ? process.argv[i + 1] : d;
  };
  const sim = new TasmotaSim({
    url: arg('url', 'mqtt://localhost:1883')!, topic: arg('topic', 'tasmota_D3T001')!,
    relays: Number(arg('relays', '1')), telePeriodS: Number(arg('tele', '300')), loadW: Number(arg('load', '60')),
    ip: arg('ip'), energy: arg('energy', '1') !== '0',
  });
  await sim.start();
  console.log(`Simulated Tasmota device on topic ${sim.opts.topic}`);
  process.on('SIGINT', () => void sim.stop().then(() => process.exit(0)));
}
