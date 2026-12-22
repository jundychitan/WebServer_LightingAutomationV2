import type { DB } from './db/index.js';
import { relayMatches, type MatchMode } from './relayMatch.js';

export interface EventRow {
  id: number;
  device_pk: number;
  relay_no: number;
  state: 0 | 1;
  occurred_at: number;
  origin: 'device' | 'portal';
  device_source: string | null;
  detected_via: 'event' | 'stat' | 'heartbeat';
  is_baseline: 0 | 1;
  device_time: string | null;
  user_id: number | null;
  username: string | null;
  relay_name: string | null;
  device_name: string | null;
  location: string | null;
}

export interface HistoryEvent {
  id: number;
  devicePk: number;
  deviceId: string;
  deviceDeleted: boolean;
  relayNo: number;
  relayName: string | null;
  panelName: string;
  location: string | null;
  state: 'ON' | 'OFF';
  occurredAt: number;
  origin: 'device' | 'portal';
  deviceSource: string | null;
  detectedVia: 'event' | 'stat' | 'heartbeat';
  baseline: boolean;
  deviceTime: string | null;
  username: string | null;
}

type JoinedRow = EventRow & { device_id: string; deleted_at: number | null };

function toDTO(r: JoinedRow): HistoryEvent {
  return {
    id: r.id,
    devicePk: r.device_pk,
    deviceId: r.device_id,
    deviceDeleted: r.deleted_at !== null,
    relayNo: r.relay_no,
    relayName: r.relay_name,
    panelName: r.device_name?.trim() || r.device_id,
    location: r.location,
    state: r.state === 1 ? 'ON' : 'OFF',
    occurredAt: r.occurred_at,
    origin: r.origin,
    deviceSource: r.device_source,
    detectedVia: r.detected_via,
    baseline: r.is_baseline === 1,
    deviceTime: r.device_time,
    username: r.username,
  };
}

const SELECT = `SELECT e.*, d.device_id, d.deleted_at FROM relay_events e JOIN devices d ON d.id = e.device_pk`;

export interface HistoryQuery {
  /** Location recorded with the event (as shown in the history table); exact match. */
  location?: string;
  /** Only events recorded without a location ("Unassigned location"). */
  unassigned?: boolean;
  devicePk?: number;
  relayNo?: number;
  /** Relay name/number search text, matched by the shared rule in public/relay-match.js. */
  relayText?: string;
  match?: MatchMode;
  origin?: 'device' | 'portal';
  from?: number; // inclusive, epoch ms
  to?: number; // exclusive, epoch ms
  includeBaseline?: boolean;
  limit?: number;
  beforeId?: number; // keyset pagination: rows with id < beforeId
}

/** Choices for the history filter menus: what has actually been recorded. */
export interface HistoryOptions {
  devices: { id: number; deviceId: string; panelName: string; deleted: boolean }[];
  /** Distinct (device, location, relay) combinations found in the history. */
  relays: { device: number; location: string | null; relayNo: number; relayName: string | null }[];
}

export class HistoryStore {
  constructor(private db: DB) {
    // Lets SQL apply the same relay search rule as the browser, so paging and CSV stay exact.
    db.function('relay_match', { deterministic: true }, (name, no, text, mode) =>
      relayMatches(name as string | null, Number(no), String(text), mode === 'part' ? 'part' : 'word') ? 1 : 0);
  }

  options(): HistoryOptions {
    const devices = (this.db.prepare(
      `SELECT d.id, d.device_id, d.name, d.deleted_at FROM devices d
        WHERE EXISTS (SELECT 1 FROM relay_events e WHERE e.device_pk = d.id)`,
    ).all() as { id: number; device_id: string; name: string | null; deleted_at: number | null }[])
      .map((d) => ({ id: d.id, deviceId: d.device_id, panelName: d.name?.trim() || d.device_id, deleted: d.deleted_at !== null }));
    const relays = (this.db.prepare(
      `SELECT DISTINCT device_pk, NULLIF(TRIM(location), '') AS location, relay_no, relay_name FROM relay_events`,
    ).all() as { device_pk: number; location: string | null; relay_no: number; relay_name: string | null }[])
      .map((r) => ({ device: r.device_pk, location: r.location, relayNo: r.relay_no, relayName: r.relay_name }));
    return { devices, relays };
  }

  get(id: number): HistoryEvent | undefined {
    const r = this.db.prepare(`${SELECT} WHERE e.id = ?`).get(id) as JoinedRow | undefined;
    return r && toDTO(r);
  }

  private where(q: HistoryQuery): { sql: string; args: unknown[] } {
    const w: string[] = [];
    const args: unknown[] = [];
    if (q.unassigned) w.push("COALESCE(TRIM(e.location), '') = ''");
    else if (q.location) { w.push('TRIM(e.location) = ?'); args.push(q.location.trim()); }
    if (q.devicePk !== undefined) { w.push('e.device_pk = ?'); args.push(q.devicePk); }
    if (q.relayNo !== undefined) { w.push('e.relay_no = ?'); args.push(q.relayNo); }
    if (q.relayText?.trim()) {
      w.push('relay_match(e.relay_name, e.relay_no, ?, ?) = 1');
      args.push(q.relayText, q.match ?? 'word');
    }
    if (q.origin) { w.push('e.origin = ?'); args.push(q.origin); }
    if (q.from !== undefined) { w.push('e.occurred_at >= ?'); args.push(q.from); }
    if (q.to !== undefined) { w.push('e.occurred_at < ?'); args.push(q.to); }
    if (!q.includeBaseline) w.push('e.is_baseline = 0');
    if (q.beforeId !== undefined) { w.push('e.id < ?'); args.push(q.beforeId); }
    return { sql: w.length ? ` WHERE ${w.join(' AND ')}` : '', args };
  }

  /** Newest first. */
  query(q: HistoryQuery): HistoryEvent[] {
    const { sql, args } = this.where(q);
    const limit = Math.min(Math.max(q.limit ?? 100, 1), 1000);
    return (this.db.prepare(`${SELECT}${sql} ORDER BY e.id DESC LIMIT ?`).all(...args, limit) as JoinedRow[]).map(toDTO);
  }

  /** Oldest first, streamed (for CSV reports of any size). */
  *iterate(q: HistoryQuery): Generator<HistoryEvent> {
    const { sql, args } = this.where({ ...q, beforeId: undefined });
    for (const r of this.db.prepare(`${SELECT}${sql} ORDER BY e.occurred_at, e.id`).iterate(...args)) {
      yield toDTO(r as JoinedRow);
    }
  }
}

const CSV_HEADER = [
  'event_id', 'time_utc', 'location', 'panel', 'device_id', 'relay', 'relay_name', 'state',
  'origin', 'device_source', 'user', 'detected_via', 'initial_state', 'device_time',
];

function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v);
  // Neutralise spreadsheet formula injection from device-supplied names.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function* historyCsv(events: Iterable<HistoryEvent>): Generator<string> {
  yield CSV_HEADER.join(',') + '\r\n';
  for (const e of events) {
    yield [
      e.id, new Date(e.occurredAt).toISOString(), e.location, e.panelName, e.deviceId, e.relayNo, e.relayName,
      e.state, e.origin, e.deviceSource, e.username, e.detectedVia, e.baseline ? 'yes' : 'no', e.deviceTime,
    ].map(csvCell).join(',') + '\r\n';
  }
}
