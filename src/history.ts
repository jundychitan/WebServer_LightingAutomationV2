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

interface ConnectionRow {
  id: number;
  device_pk: number;
  status: 'online' | 'offline';
  reason: 'lwt' | 'timeout' | null;
  occurred_at: number;
  last_seen_at: number | null;
  offline_ms: number | null;
  device_name: string | null;
  location: string | null;
}

/**
 * One history entry: a relay state change (kind "relay") or a device going offline / coming back
 * online (kind "connection", with relay fields null and state ONLINE / OFFLINE).
 */
export interface HistoryEvent {
  kind: 'relay' | 'connection';
  /** Unique within its kind only. */
  id: number;
  /** Opaque paging position: pass as `before` to get the entries after this one. */
  cursor: string;
  devicePk: number;
  deviceId: string;
  deviceDeleted: boolean;
  relayNo: number | null;
  relayName: string | null;
  panelName: string;
  location: string | null;
  state: 'ON' | 'OFF' | 'ONLINE' | 'OFFLINE';
  occurredAt: number;
  origin: 'device' | 'portal' | null;
  deviceSource: string | null;
  detectedVia: 'event' | 'stat' | 'heartbeat' | null;
  baseline: boolean;
  deviceTime: string | null;
  username: string | null;
  /** Offline entries: "lwt" (connection lost, reported by the broker) or "timeout" (no messages). */
  reason: 'lwt' | 'timeout' | null;
  /** Offline entries: the device's last live message. */
  lastSeenAt: number | null;
  /** Online entries: how long the device had been offline. */
  offlineMs: number | null;
}

type JoinedRow = EventRow & { device_id: string; deleted_at: number | null };
type JoinedConnRow = ConnectionRow & { device_id: string; deleted_at: number | null };

const cursorOf = (at: number, k: 'r' | 'c', id: number) => `${at}.${k}${id}`;
const CURSOR_RE = /^(\d{1,16})\.([rc])(\d{1,16})$/;
export const isCursor = (s: string) => CURSOR_RE.test(s);

function toDTO(r: JoinedRow): HistoryEvent {
  return {
    kind: 'relay',
    cursor: cursorOf(r.occurred_at, 'r', r.id),
    reason: null,
    lastSeenAt: null,
    offlineMs: null,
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

function connDTO(r: JoinedConnRow): HistoryEvent {
  return {
    kind: 'connection',
    id: r.id,
    cursor: cursorOf(r.occurred_at, 'c', r.id),
    devicePk: r.device_pk,
    deviceId: r.device_id,
    deviceDeleted: r.deleted_at !== null,
    relayNo: null,
    relayName: null,
    panelName: r.device_name?.trim() || r.device_id,
    location: r.location,
    state: r.status === 'online' ? 'ONLINE' : 'OFFLINE',
    occurredAt: r.occurred_at,
    origin: null,
    deviceSource: null,
    detectedVia: null,
    baseline: false,
    deviceTime: null,
    username: null,
    reason: r.reason,
    lastSeenAt: r.last_seen_at,
    offlineMs: r.offline_ms,
  };
}

/** Newest first: by time, then relay entries before connection entries, then id. */
function newerFirst(a: HistoryEvent, b: HistoryEvent): number {
  return b.occurredAt - a.occurredAt || (a.kind === b.kind ? b.id - a.id : a.kind === 'relay' ? -1 : 1);
}

const SELECT = `SELECT e.*, d.device_id, d.deleted_at FROM relay_events e JOIN devices d ON d.id = e.device_pk`;
const SELECT_CONN = `SELECT e.*, d.device_id, d.deleted_at FROM connection_events e JOIN devices d ON d.id = e.device_pk`;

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
  /** Only relay changes, or only online/offline entries. Default: both. */
  type?: 'relay' | 'connection';
  limit?: number;
  /** Paging: entries after this cursor (a HistoryEvent's `cursor`), newest first. */
  before?: string;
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
        WHERE EXISTS (SELECT 1 FROM relay_events e WHERE e.device_pk = d.id)
           OR EXISTS (SELECT 1 FROM connection_events c WHERE c.device_pk = d.id)`,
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

  getConnection(id: number): HistoryEvent | undefined {
    const r = this.db.prepare(`${SELECT_CONN} WHERE e.id = ?`).get(id) as JoinedConnRow | undefined;
    return r && connDTO(r);
  }

  /** Which kinds a query can return: online/offline entries have no relay and no origin. */
  private kinds(q: HistoryQuery): { relay: boolean; conn: boolean } {
    const relayFilter = q.relayNo !== undefined || !!q.relayText?.trim() || !!q.origin;
    return { relay: q.type !== 'connection', conn: q.type !== 'relay' && !relayFilter };
  }

  /** Keyset condition for "after `before`" in newest-first order, for one kind. */
  private after(before: string | undefined, k: 'r' | 'c'): { sql: string; args: unknown[] } | null {
    const m = before ? CURSOR_RE.exec(before) : null;
    if (!m) return null;
    const t = Number(m[1]);
    const ck = m[2];
    const id = Number(m[3]);
    if (ck === k) return { sql: '(e.occurred_at < ? OR (e.occurred_at = ? AND e.id < ?))', args: [t, t, id] };
    // At equal times relay entries come first: after a connection entry no relay entry at that time is left.
    return k === 'r' ? { sql: 'e.occurred_at < ?', args: [t] } : { sql: 'e.occurred_at <= ?', args: [t] };
  }

  private whereConn(q: HistoryQuery): { sql: string; args: unknown[] } {
    const w: string[] = [];
    const args: unknown[] = [];
    if (q.unassigned) w.push("COALESCE(TRIM(e.location), '') = ''");
    else if (q.location) { w.push('TRIM(e.location) = ?'); args.push(q.location.trim()); }
    if (q.devicePk !== undefined) { w.push('e.device_pk = ?'); args.push(q.devicePk); }
    if (q.from !== undefined) { w.push('e.occurred_at >= ?'); args.push(q.from); }
    if (q.to !== undefined) { w.push('e.occurred_at < ?'); args.push(q.to); }
    const a = this.after(q.before, 'c');
    if (a) { w.push(a.sql); args.push(...a.args); }
    return { sql: w.length ? ` WHERE ${w.join(' AND ')}` : '', args };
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
    const a = this.after(q.before, 'r');
    if (a) { w.push(a.sql); args.push(...a.args); }
    return { sql: w.length ? ` WHERE ${w.join(' AND ')}` : '', args };
  }

  /** Newest first. Each kind is read with its own index and the two are merged. */
  query(q: HistoryQuery): HistoryEvent[] {
    const limit = Math.min(Math.max(q.limit ?? 100, 1), 1000);
    const k = this.kinds(q);
    const out: HistoryEvent[] = [];
    if (k.relay) {
      const { sql, args } = this.where(q);
      out.push(...(this.db.prepare(`${SELECT}${sql} ORDER BY e.occurred_at DESC, e.id DESC LIMIT ?`)
        .all(...args, limit) as JoinedRow[]).map(toDTO));
    }
    if (k.conn) {
      const { sql, args } = this.whereConn(q);
      out.push(...(this.db.prepare(`${SELECT_CONN}${sql} ORDER BY e.occurred_at DESC, e.id DESC LIMIT ?`)
        .all(...args, limit) as JoinedConnRow[]).map(connDTO));
    }
    return out.sort(newerFirst).slice(0, limit);
  }

  /** Oldest first, streamed (for CSV reports of any size). */
  *iterate(q: HistoryQuery): Generator<HistoryEvent> {
    const k = this.kinds(q);
    // Online/offline entries are few; they are read first and merged into the relay stream (at equal
    // times before relay changes: the reverse of the newest-first order).
    const conns: HistoryEvent[] = [];
    if (k.conn) {
      const { sql, args } = this.whereConn({ ...q, before: undefined });
      conns.push(...(this.db.prepare(`${SELECT_CONN}${sql} ORDER BY e.occurred_at, e.id`).all(...args) as JoinedConnRow[]).map(connDTO));
    }
    let i = 0;
    if (k.relay) {
      const { sql, args } = this.where({ ...q, before: undefined });
      for (const r of this.db.prepare(`${SELECT}${sql} ORDER BY e.occurred_at, e.id`).iterate(...args)) {
        const e = toDTO(r as JoinedRow);
        while (i < conns.length && conns[i]!.occurredAt <= e.occurredAt) yield conns[i++]!;
        yield e;
      }
    }
    while (i < conns.length) yield conns[i++]!;
  }
}

const CSV_HEADER = [
  'event_id', 'time_utc', 'location', 'panel', 'device_id', 'relay', 'relay_name', 'state',
  'origin', 'device_source', 'user', 'detected_via', 'initial_state', 'device_time',
  // Added with online/offline entries (relay and origin columns are empty on those rows).
  'event_type', 'offline_reason', 'last_seen_utc', 'offline_seconds',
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
      e.state, e.origin, e.deviceSource, e.username, e.detectedVia, e.kind === 'relay' ? (e.baseline ? 'yes' : 'no') : null,
      e.deviceTime, e.kind === 'relay' ? 'relay' : e.state.toLowerCase(), e.reason,
      e.lastSeenAt === null ? null : new Date(e.lastSeenAt).toISOString(),
      e.offlineMs === null ? null : Math.round(e.offlineMs / 1000),
    ].map(csvCell).join(',') + '\r\n';
  }
}
