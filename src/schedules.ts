/**
 * Server-run schedules for Tasmota relays.
 *
 * Tasmota devices have no reliable clock, so their schedules run here: when an occurrence is due the server
 * publishes the same command as the dashboard switch (cmnd/<topic>/POWER[n] ON|OFF, QoS 1) through
 * CommandService. Controllers keep their own firmware schedules and are not schedulable here.
 *
 * Execution rules (see README "Schedules"):
 *  - Each occurrence is handled at most once. It is claimed in the database (last_due_at) right before
 *    publishing, so a restart, a clock step backwards or an overlapping tick never sends it twice.
 *  - Up to `graceMs` late (server restarting, device offline, broker disconnected), it is still sent, and
 *    retried every tick while the device is offline or the broker is disconnected.
 *  - After that it is recorded as "missed" (server was not running) or "failed" (retries ran out), not sent.
 *    Only the latest missed occurrence is recorded.
 *  - "sent" means the broker accepted the QoS 1 publish. Whether the device then switched is shown from
 *    the device's own confirmation (the command is matched to the relay event, as for dashboard switches).
 */
import { z } from 'zod';
import type { DB } from './db/index.js';
import type { Bus } from './bus.js';
import type { DeviceStore } from './devices.js';
import type { Logger } from './log.js';
import { ServiceError, type Actor, type CommandService } from './commands.js';
import {
  DAY_CODES, type DayCode, daysToMask, formatLocal, formatOffset, formatTimeOfDay, lastOccurrence, maskToDays,
  nextOccurrence, parseTimeOfDay, TIME_RE,
} from './scheduleTime.js';

export type ScheduleStatus = 'sending' | 'sent' | 'failed' | 'missed';

interface ScheduleRow {
  id: number; device_pk: number; relay_no: number; action: 'ON' | 'OFF'; minute_of_day: number; days: number;
  label: string | null; enabled: 0 | 1; active_since: number; created_by: string | null; created_at: number;
  updated_by: string | null; updated_at: number; last_due_at: number | null; last_status: ScheduleStatus | null;
  last_run_at: number | null; last_error: string | null; last_command_id: number | null;
  retry_due_at: number | null; retry_error: string | null;
}

export interface ScheduleDTO {
  id: number;
  devicePk: number;
  relayNo: number;
  action: 'ON' | 'OFF';
  time: string;
  days: DayCode[];
  label: string | null;
  enabled: boolean;
  device: { deviceId: string; panelName: string; location: string | null; kind: string; deleted: boolean };
  relayName: string;
  /** Next occurrence that will run (null when disabled). */
  nextRunAt: number | null;
  last: null | {
    dueAt: number; at: number | null; status: ScheduleStatus; error: string | null;
    /** The device confirmed the change caused by this command (relay event matched to it). */
    confirmed: boolean;
  };
  /** An occurrence still being retried, until `until`. */
  retry: null | { dueAt: number; error: string; until: number };
  createdBy: string | null; createdAt: number; updatedBy: string | null; updatedAt: number;
}

const label = z.string().trim().max(64, 'At most 64 characters')
  .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), 'Control characters are not allowed').nullable();
export const scheduleInput = z.object({
  devicePk: z.number().int().positive(),
  relayNo: z.number().int().min(1).max(32),
  action: z.enum(['ON', 'OFF']),
  time: z.string().regex(TIME_RE, 'Time must be HH:MM (24 h)'),
  days: z.array(z.enum(DAY_CODES)).min(1, 'Pick at least one day').max(7)
    .refine((d) => new Set(d).size === d.length, 'Each day once'),
  label: label.optional(),
  enabled: z.boolean().optional(),
}).strict();
export const schedulePatch = scheduleInput.partial().strict();
export type ScheduleInput = z.infer<typeof scheduleInput>;
export type SchedulePatch = z.infer<typeof schedulePatch>;

/** Errors from switchRelay that may clear up within the grace period: retried. Others fail the occurrence. */
const TRANSIENT = new Set(['device_offline', 'mqtt_disconnected', 'publish_failed']);

export interface ScheduleOptions { timeZone: string; graceMs: number }

export class ScheduleStore {
  constructor(
    private db: DB,
    private devices: DeviceStore,
    private bus: Bus,
    private log: Logger,
    public opts: ScheduleOptions,
    private now: () => number = Date.now,
  ) {}

  private row(id: number): ScheduleRow | undefined {
    return this.db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as ScheduleRow | undefined;
  }

  rows(enabledOnly = false): ScheduleRow[] {
    return this.db.prepare(`SELECT * FROM schedules ${enabledOnly ? 'WHERE enabled = 1' : ''}
      ORDER BY device_pk, relay_no, minute_of_day, id`).all() as ScheduleRow[];
  }

  toDTO(r: ScheduleRow, now = this.now()): ScheduleDTO {
    const d = this.devices.getRow(r.device_pk)!;
    const relay = this.db.prepare('SELECT name FROM relays WHERE device_pk = ? AND relay_no = ?')
      .get(r.device_pk, r.relay_no) as { name: string | null } | undefined;
    const confirmed = r.last_command_id !== null && (this.db.prepare('SELECT matched_event_id FROM commands WHERE id = ?')
      .get(r.last_command_id) as { matched_event_id: number | null } | undefined)?.matched_event_id != null;
    const rec = { minuteOfDay: r.minute_of_day, days: r.days };
    const tz = this.opts.timeZone;
    // The next occurrence that would run: after the one already handled and not before active_since.
    const from = Math.max(now, r.last_due_at ?? 0, r.active_since);
    let next = r.enabled ? nextOccurrence(rec, from, tz) : null;
    if (r.enabled && r.retry_due_at !== null) next = r.retry_due_at;
    return {
      id: r.id, devicePk: r.device_pk, relayNo: r.relay_no, action: r.action, time: formatTimeOfDay(r.minute_of_day),
      days: maskToDays(r.days), label: r.label, enabled: r.enabled === 1,
      device: { deviceId: d.device_id, panelName: d.name?.trim() || d.device_id, location: d.location, kind: d.kind, deleted: d.deleted_at !== null },
      relayName: relay?.name?.trim() || `Relay ${r.relay_no}`,
      nextRunAt: next,
      last: r.last_due_at === null || r.last_status === null ? null
        : { dueAt: r.last_due_at, at: r.last_run_at, status: r.last_status, error: r.last_error, confirmed },
      retry: r.retry_due_at === null ? null
        : { dueAt: r.retry_due_at, error: r.retry_error ?? '', until: r.retry_due_at + this.opts.graceMs },
      createdBy: r.created_by, createdAt: r.created_at, updatedBy: r.updated_by, updatedAt: r.updated_at,
    };
  }

  list(): ScheduleDTO[] {
    const now = this.now();
    return this.rows().map((r) => this.toDTO(r, now));
  }

  get(id: number): ScheduleDTO | null {
    const r = this.row(id);
    return r ? this.toDTO(r) : null;
  }

  /** Timezone information for the UI. */
  clock() {
    const now = this.now();
    return { timeZone: this.opts.timeZone, utcOffset: formatOffset(now, this.opts.timeZone), now, graceS: this.opts.graceMs / 1000 };
  }

  /**
   * Who and what a log line is about: the device by its Tasmota topic (as on the dashboard) as well as the
   * portal's internal number, and the schedule's label and relay name.
   */
  logContext(r: Pick<ScheduleRow, 'id' | 'label' | 'device_pk' | 'relay_no' | 'action'>): Record<string, unknown> {
    const d = this.devices.getRow(r.device_pk);
    const relay = this.db.prepare('SELECT name FROM relays WHERE device_pk = ? AND relay_no = ?')
      .get(r.device_pk, r.relay_no) as { name: string | null } | undefined;
    return {
      scheduleId: r.id, label: r.label ?? undefined, deviceId: d?.device_id, devicePk: r.device_pk,
      relay: r.relay_no, relayName: relay?.name?.trim() || undefined, action: r.action,
    };
  }

  /** Due time for logs: UTC, and local in the schedules' timezone. */
  dueContext(due: number): Record<string, string> {
    return { dueAt: new Date(due).toISOString(), dueLocal: formatLocal(due, this.opts.timeZone) };
  }

  emit(id: number): void {
    const dto = this.get(id);
    if (dto) this.bus.emit({ type: 'schedule', schedule: dto });
  }

  /** The target must be an existing Tasmota device that reports this relay. */
  private checkTarget(devicePk: number, relayNo: number): void {
    const d = this.devices.getRow(devicePk);
    if (!d || d.deleted_at !== null) throw new ServiceError(404, 'device_not_found', 'Device not found');
    if (d.kind !== 'tasmota') {
      throw new ServiceError(409, 'not_tasmota',
        'Only Tasmota devices are scheduled by the portal. Controllers run their own schedules (controller web page).');
    }
    const has = this.db.prepare('SELECT 1 FROM relays WHERE device_pk = ? AND relay_no = ?').get(devicePk, relayNo);
    if (!has) throw new ServiceError(404, 'relay_not_found', `The device does not report relay ${relayNo}`);
  }

  create(input: ScheduleInput, actor: Actor): ScheduleDTO {
    this.checkTarget(input.devicePk, input.relayNo);
    const now = this.now();
    const id = Number(this.db.prepare(`INSERT INTO schedules (device_pk, relay_no, action, minute_of_day, days, label, enabled,
        active_since, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(input.devicePk, input.relayNo, input.action, parseTimeOfDay(input.time), daysToMask(input.days),
        input.label || null, input.enabled === false ? 0 : 1, now, actor.username, now, actor.username, now).lastInsertRowid);
    this.log.info({ ...this.logContext(this.row(id)!), time: input.time, days: input.days, enabled: input.enabled !== false,
      user: actor.username }, 'schedule created');
    this.emit(id);
    return this.get(id)!;
  }

  update(id: number, patch: SchedulePatch, actor: Actor): ScheduleDTO {
    const r = this.row(id);
    if (!r) throw new ServiceError(404, 'schedule_not_found', 'Schedule not found');
    const devicePk = patch.devicePk ?? r.device_pk;
    const relayNo = patch.relayNo ?? r.relay_no;
    if (devicePk !== r.device_pk || relayNo !== r.relay_no) this.checkTarget(devicePk, relayNo);
    const minute = patch.time !== undefined ? parseTimeOfDay(patch.time)! : r.minute_of_day;
    const days = patch.days !== undefined ? daysToMask(patch.days) : r.days;
    const action = patch.action ?? r.action;
    const enabled = patch.enabled === undefined ? r.enabled : patch.enabled ? 1 : 0;
    const now = this.now();
    // A change of what/when, or (re-)enabling, starts afresh: occurrences already past are not run.
    const restart = devicePk !== r.device_pk || relayNo !== r.relay_no || minute !== r.minute_of_day || days !== r.days
      || action !== r.action || (enabled === 1 && r.enabled === 0);
    this.db.prepare(`UPDATE schedules SET device_pk = ?, relay_no = ?, action = ?, minute_of_day = ?, days = ?, label = ?,
        enabled = ?, active_since = ?, updated_by = ?, updated_at = ?,
        retry_due_at = CASE WHEN ? THEN NULL ELSE retry_due_at END, retry_error = CASE WHEN ? THEN NULL ELSE retry_error END
        WHERE id = ?`)
      .run(devicePk, relayNo, action, minute, days, patch.label !== undefined ? patch.label || null : r.label, enabled,
        restart ? now : r.active_since, actor.username, now, restart || !enabled ? 1 : 0, restart || !enabled ? 1 : 0, id);
    this.log.info({ ...this.logContext(this.row(id)!), changed: patch, user: actor.username }, 'schedule changed');
    this.emit(id);
    return this.get(id)!;
  }

  remove(id: number, actor: Actor): void {
    const r = this.row(id);
    if (!r) throw new ServiceError(404, 'schedule_not_found', 'Schedule not found');
    const ctx = this.logContext(r);
    this.db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
    this.log.info({ ...ctx, time: formatTimeOfDay(r.minute_of_day), days: maskToDays(r.days), user: actor.username }, 'schedule deleted');
    this.bus.emit({ type: 'schedule-removed', id });
  }

  // --- used by the runner ---------------------------------------------------------------------

  /** Claims an occurrence; false if it was already handled. */
  claim(id: number, dueAt: number, status: ScheduleStatus, error: string | null, commandId: number | null): boolean {
    return this.db.prepare(`UPDATE schedules SET last_due_at = ?, last_status = ?, last_run_at = ?, last_error = ?,
        last_command_id = ?, retry_due_at = NULL, retry_error = NULL
        WHERE id = ? AND (last_due_at IS NULL OR last_due_at < ?)`)
      .run(dueAt, status, this.now(), error, commandId, id, dueAt).changes === 1;
  }

  /** Undoes a claim whose publish failed, so the occurrence is retried. */
  unclaim(id: number, dueAt: number, prev: ScheduleRow): void {
    this.db.prepare(`UPDATE schedules SET last_due_at = ?, last_status = ?, last_run_at = ?, last_error = ?, last_command_id = ?
        WHERE id = ? AND last_due_at = ?`)
      .run(prev.last_due_at, prev.last_status, prev.last_run_at, prev.last_error, prev.last_command_id, id, dueAt);
  }

  setStatus(id: number, dueAt: number, status: ScheduleStatus, error: string | null): void {
    this.db.prepare('UPDATE schedules SET last_status = ?, last_error = ? WHERE id = ? AND last_due_at = ?').run(status, error, id, dueAt);
  }

  setRetry(id: number, dueAt: number, error: string): boolean {
    return this.db.prepare(`UPDATE schedules SET retry_due_at = ?, retry_error = ?
        WHERE id = ? AND (retry_due_at IS NOT ? OR retry_error IS NOT ?)`).run(dueAt, error, id, dueAt, error).changes === 1;
  }

  /** At startup: a run interrupted while publishing is not repeated (it may have been delivered). */
  recoverInterrupted(): number {
    return this.db.prepare(`UPDATE schedules SET last_status = 'failed',
        last_error = 'The server stopped while sending this command; it may or may not have been delivered. Not repeated.'
        WHERE last_status = 'sending'`).run().changes;
  }
}

/** Runs due schedules every `tickMs`. */
export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private store: ScheduleStore,
    private commands: CommandService,
    private log: Logger,
    private tickMs = 1000,
    private now: () => number = Date.now,
  ) {}

  start(): void {
    const n = this.store.recoverInterrupted();
    if (n) this.log.warn({ count: n }, 'schedule runs interrupted by a restart were marked failed (not repeated)');
    this.log.info({ timeZone: this.store.opts.timeZone, graceS: this.store.opts.graceMs / 1000 }, 'scheduler started');
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.tickMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Handles every enabled schedule's latest due occurrence. Overlapping calls are skipped. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const r of this.store.rows(true)) {
        try {
          await this.runOne(r);
        } catch (err) {
          this.log.error({ err, ...this.store.logContext(r) }, 'schedule run failed unexpectedly');
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async runOne(r: ScheduleRow): Promise<void> {
    const now = this.now();
    const { timeZone, graceMs } = this.store.opts;
    const due = lastOccurrence({ minuteOfDay: r.minute_of_day, days: r.days }, now, timeZone);
    if (due === null || due <= r.active_since || (r.last_due_at !== null && due <= r.last_due_at)) return;
    const ctx = { ...this.store.logContext(r), ...this.store.dueContext(due) };

    if (now - due > graceMs) {
      const retried = r.retry_due_at === due;
      const status = retried ? 'failed' : 'missed';
      const error = retried
        ? `Not sent: ${r.retry_error ?? 'could not be sent'} (gave up ${Math.round(graceMs / 60_000)} min after the scheduled time)`
        : `Not sent: the server was not running at the scheduled time (more than ${Math.round(graceMs / 60_000)} min ago)`;
      if (this.store.claim(r.id, due, status, error, null)) {
        // Gave up after retrying (device offline / broker down for the whole grace period), or missed.
        if (retried) this.log.warn({ ...ctx, error, afterRetries: true }, 'scheduled command failed');
        else this.log.warn({ ...ctx, error }, 'scheduled run missed');
        this.store.emit(r.id);
      }
      return;
    }

    const actor: Actor = { id: null, username: `Schedule #${r.id}${r.label ? ` (${r.label})` : ''}` };
    let claimed = false;
    try {
      const { commandId } = await this.commands.switchRelay(r.device_pk, r.relay_no, r.action === 'ON', actor, {
        beforePublish: (commandId) => {
          claimed = this.store.claim(r.id, due, 'sending', null, commandId);
          if (!claimed) throw new ServiceError(409, 'already_handled', 'Already handled');
        },
      });
      this.store.setStatus(r.id, due, 'sent', null);
      this.log.info({ ...ctx, commandId, lateMs: now - due }, 'scheduled command sent');
      this.store.emit(r.id);
    } catch (err) {
      if (err instanceof ServiceError && err.code === 'already_handled') return;
      if (claimed) this.store.unclaim(r.id, due, r); // the publish failed: not sent, may be retried
      const code = err instanceof ServiceError ? err.code : 'error';
      const msg = err instanceof Error ? err.message : String(err);
      if (TRANSIENT.has(code)) {
        if (this.store.setRetry(r.id, due, msg)) {
          this.log.warn({ ...ctx, reason: code, error: msg, retryUntil: formatLocal(due + graceMs, timeZone) },
            'scheduled command not sent yet; retrying');
          this.store.emit(r.id);
        }
        return;
      }
      if (this.store.claim(r.id, due, 'failed', `Not sent: ${msg}`, null)) {
        this.log.warn({ ...ctx, reason: code, error: `Not sent: ${msg}`, afterRetries: false }, 'scheduled command failed');
        this.store.emit(r.id);
      }
    }
  }
}
