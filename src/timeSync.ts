/**
 * Server time broadcast for the relay controllers (firmware README §5/§6):
 *   server_data/timeSync   {"time": "2026-12-20T16:31:18+08:00"}
 * The firmware applies it only when its RTC is off by more than 5 s.
 *
 * Sent NOT retained: a retained copy would hand a stale time to every device that (re)connects.
 * Instead it is sent when the portal connects to the broker, every `intervalMs`, and shortly after
 * any device comes online (live LWT "Online"), so a rebooted controller gets the time within seconds.
 */
import type { Publisher } from './commands.js';
import type { Logger } from './log.js';
import { parseLwt, parseTopic } from './protocol.js';

/** ISO-8601 local time with the server's UTC offset, e.g. 2026-12-20T16:31:18+08:00. */
export function isoWithOffset(d: Date): string {
  const p = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, '0');
  const off = -d.getTimezoneOffset(); // minutes east of UTC
  const sign = off >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    + `${sign}${p(off / 60)}:${p(off % 60)}`;
}

export class TimeBroadcaster {
  private timer: NodeJS.Timeout | null = null;
  private soon: NodeJS.Timeout | null = null;

  constructor(
    private mqtt: Publisher,
    private topic: string,
    private intervalMs: number,
    private log: Logger,
    private now: () => Date = () => new Date(),
    /** Delay after a device comes online, so bursts of reconnects share one broadcast. */
    private onlineDelayMs = 2000,
  ) {}

  get enabled(): boolean {
    return this.topic.length > 0;
  }

  start(): void {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => void this.send(), this.intervalMs);
    this.log.info({ topic: this.topic, intervalS: this.intervalMs / 1000 }, 'server time broadcast enabled');
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.soon) clearTimeout(this.soon);
    this.timer = this.soon = null;
  }

  /** Call on broker (re)connect. */
  onBrokerConnected(): void {
    void this.send();
  }

  /** Call with every received MQTT message: a live LWT "Online" schedules a broadcast. */
  onMessage(topic: string, payload: Buffer | string, retained: boolean): void {
    if (!this.enabled || retained || this.soon) return;
    const t = parseTopic(topic);
    if (t?.kind !== 'lwt' || parseLwt(payload.toString()) !== 'Online') return;
    this.soon = setTimeout(() => {
      this.soon = null;
      void this.send();
    }, this.onlineDelayMs);
  }

  async send(): Promise<boolean> {
    if (!this.enabled || !this.mqtt.isConnected()) return false;
    const payload = JSON.stringify({ time: isoWithOffset(this.now()) });
    try {
      await this.mqtt.publish(this.topic, payload, { qos: 0, retain: false });
      this.log.debug({ topic: this.topic, payload }, 'server time broadcast');
      return true;
    } catch (err) {
      this.log.warn({ err, topic: this.topic }, 'server time broadcast failed');
      return false;
    }
  }
}
