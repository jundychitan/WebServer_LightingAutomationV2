import type { DB } from './db/index.js';
import type { Bus } from './bus.js';
import { connectivity, offlineWindowMs, type DeviceRow } from './devices.js';
import type { HistoryStore } from './history.js';
import type { Logger } from './log.js';

/**
 * Records in the history each time a device goes offline or comes back online, by the same rule the
 * dashboard uses (devices.ts connectivity()):
 *  - offline, reason "lwt": the broker published the device's Last Will "Offline" (its connection dropped);
 *  - offline, reason "timeout": no live message within the device's window (OFFLINE_AFTER_S for
 *    controllers, 2.5 × TelePeriod for Tasmota);
 *  - online: a live message arrived again.
 *
 * The last recorded status is kept on the device row, so a restart neither repeats nor loses a change.
 * While the portal itself is disconnected from the broker, and for one window after it reconnects, no
 * device is declared offline by timeout: their silence is the portal's outage, not theirs.
 */
export class ConnectionLog {
  private brokerSince: number | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private db: DB,
    private history: HistoryStore,
    private bus: Bus,
    private log: Logger,
    private offlineAfterMs: number,
    private now: () => number = Date.now,
  ) {}

  /** Called when the portal's own broker connection goes up or down. */
  brokerStatus(connected: boolean): void {
    this.brokerSince = connected ? this.now() : null;
  }

  start(intervalMs = 2000): void {
    this.timer = setInterval(() => {
      try { this.check(); } catch (err) { this.log.error({ err }, 'connection history check failed'); }
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  check(): void {
    if (this.brokerSince === null) return;
    const now = this.now();
    const rows = this.db.prepare('SELECT * FROM devices').all() as DeviceRow[];
    for (const d of rows) {
      if (d.deleted_at !== null) {
        // Forget the status of a deleted device: if it is re-enrolled, it starts afresh.
        if (d.conn_status !== null) this.db.prepare('UPDATE devices SET conn_status = NULL, conn_changed_at = NULL WHERE id = ?').run(d.id);
        continue;
      }
      const c = connectivity(d, now, this.offlineAfterMs);
      const status = c.status;
      if (status === d.conn_status) continue;
      const windowMs = offlineWindowMs(d, this.offlineAfterMs);
      if (c.status === 'offline' && c.reason === 'no-recent-messages' && windowMs !== null && now - this.brokerSince < windowMs) {
        continue; // the portal has not been listening for a full window yet
      }
      if (d.conn_status === null || c.reason === 'never-seen') {
        // First status known for this device (new, or recorded before this feature): taken without an entry.
        this.setStatus(d.id, status, now);
        continue;
      }
      if (status === 'offline') {
        const reason = c.reason === 'lwt-offline' ? 'lwt' : 'timeout';
        const at = reason === 'lwt' ? (d.lwt_at ?? now) : Math.min(now, (d.last_seen_at ?? now) + (windowMs ?? 0));
        this.record(d, 'offline', reason, Math.max(at, d.conn_changed_at ?? 0), now, { lastSeenAt: d.last_seen_at });
      } else {
        const at = Math.max(d.last_seen_at ?? now, d.conn_changed_at ?? 0);
        this.record(d, 'online', null, at, now, { offlineMs: d.conn_changed_at === null ? null : at - d.conn_changed_at });
      }
    }
  }

  private setStatus(id: number, status: 'online' | 'offline', at: number): void {
    this.db.prepare('UPDATE devices SET conn_status = ?, conn_changed_at = ? WHERE id = ?').run(status, at, id);
  }

  private record(
    d: DeviceRow, status: 'online' | 'offline', reason: 'lwt' | 'timeout' | null, at: number, now: number,
    extra: { lastSeenAt?: number | null; offlineMs?: number | null },
  ): void {
    const id = this.db.transaction(() => {
      this.setStatus(d.id, status, at);
      return Number(this.db.prepare(
        `INSERT INTO connection_events (device_pk, status, reason, occurred_at, recorded_at, last_seen_at, offline_ms, device_name, location)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(d.id, status, reason, at, now, extra.lastSeenAt ?? null, extra.offlineMs ?? null, d.name, d.location).lastInsertRowid);
    })();
    const ctx = {
      deviceId: d.device_id, devicePk: d.id, panel: d.name ?? undefined, at: new Date(at).toISOString(),
      ...(reason ? { reason } : {}),
      ...(extra.lastSeenAt ? { lastSeenAt: new Date(extra.lastSeenAt).toISOString() } : {}),
      ...(extra.offlineMs != null ? { offlineS: Math.round(extra.offlineMs / 1000) } : {}),
    };
    if (status === 'offline') this.log.warn(ctx, 'device went offline');
    else this.log.info(ctx, 'device back online');
    this.bus.emit({ type: 'history-event', event: this.history.getConnection(id) });
  }
}
