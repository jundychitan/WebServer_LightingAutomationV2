import type { Publisher } from './commands.js';
import type { DeviceStore } from './devices.js';
import type { Logger } from './log.js';
import { tasmotaQueries } from './tasmota.js';

/**
 * Asks Tasmota devices for their details when they are first seen, come online, or the portal
 * (re)connects to the broker: TelePeriod (publishes STATE and SENSOR at once, so state, signal and
 * readings do not wait up to a full TelePeriod), Status 5 (IP address, MAC) and Status 2 (firmware).
 * These are read-only queries (empty payload / Status n). At most one round per device per minDelayMs.
 */
export class TasmotaQueries {
  private last = new Map<string, number>();
  private timers = new Set<NodeJS.Timeout>();

  constructor(
    private mqtt: Publisher,
    private devices: DeviceStore,
    private log: Logger,
    private delayMs = 1000,
    private minIntervalMs = 60_000,
    private now: () => number = Date.now,
  ) {}

  /** A device was enrolled or came online (live LWT). */
  seen(deviceId: string): void {
    const at = this.last.get(deviceId);
    if (at !== undefined && this.now() - at < this.minIntervalMs) return;
    this.last.set(deviceId, this.now());
    const t = setTimeout(() => { this.timers.delete(t); void this.send(deviceId); }, this.delayMs);
    this.timers.add(t);
  }

  /** The portal (re)connected to the broker: query every known Tasmota device. */
  onBrokerConnected(): void {
    this.last.clear();
    for (const d of this.devices.listActiveRows()) if (d.kind === 'tasmota') this.seen(d.device_id);
  }

  private async send(deviceId: string): Promise<void> {
    if (!this.mqtt.isConnected()) return;
    try {
      for (const q of tasmotaQueries(deviceId)) await this.mqtt.publish(q.topic, q.payload, { qos: 1, retain: false });
      this.log.debug({ deviceId }, 'Tasmota device queried');
    } catch (err) {
      this.log.warn({ err, deviceId }, 'could not query Tasmota device');
    }
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
}
