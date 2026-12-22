import type { DB } from './db/index.js';
import { installedRelays, RELAYS_PER_MODULE } from './protocol.js';
import { tasmotaWindowMs } from './tasmota.js';
import type { MeterReadings } from './meter.js';

export type DeviceKind = 'modbus' | 'tasmota';

export interface DeviceRow {
  id: number;
  device_id: string;
  name: string | null;
  location: string | null;
  mac: string | null;
  fw: string | null;
  ip: string | null;
  rssi: number | null;
  uptime_s: number | null;
  device_time: string | null;
  modules_online: string | null;
  modules_enabled: string | null;
  ap_active: number | null;
  lwt: 'Online' | 'Offline' | null;
  lwt_at: number | null;
  last_seen_at: number | null;
  last_heartbeat_at: number | null;
  enrolled_at: number;
  deleted_at: number | null;
  kind: DeviceKind;
  model: string | null;
  tele_period_s: number | null;
  power_indexed: 0 | 1 | null;
  conn_status: 'online' | 'offline' | null;
  conn_changed_at: number | null;
}

interface MeterRow {
  readings: string;
  total_start_time: string | null;
  device_time: string | null;
  received_at: number;
}

interface RelayRow {
  device_pk: number;
  relay_no: number;
  name: string;
  state: 0 | 1 | null;
  state_changed_at: number | null;
}

export type Connectivity =
  | { status: 'online'; reason: null }
  | { status: 'offline'; reason: 'lwt-offline' | 'no-recent-messages' | 'never-seen' };

export interface RelayDTO {
  relayNo: number;
  name: string;
  state: boolean | null;
  stateChangedAt: number | null;
  board: number | null; // Modbus ID 1..4 (controllers); null for Tasmota devices
  boardOnline: boolean | null;
}

/** Latest energy readings (Tasmota "ENERGY"): only fields the device sent. */
export interface MeterDTO {
  readings: MeterReadings;
  totalStartTime: string | null;
  deviceTime: string | null;
  receivedAt: number;
  /** True when the readings are older than the device's reporting window, or the device is offline. */
  stale: boolean;
}

export interface DeviceDTO {
  id: number;
  deviceId: string;
  kind: DeviceKind;
  /** Tasmota module name (INFO1 "Module"). */
  model: string | null;
  telePeriodS: number | null;
  panelName: string;
  name: string | null;
  location: string | null;
  mac: string | null;
  fw: string | null;
  ip: string | null;
  /** Link to the controller's own web UI (http://<ip>/), or null without a usable IP. */
  webUrl: string | null;
  rssi: number | null;
  uptimeS: number | null;
  deviceTime: string | null;
  apActive: boolean | null;
  modulesOnline: boolean[] | null;
  modulesEnabled: boolean[] | null;
  lwt: 'Online' | 'Offline' | null;
  lastSeenAt: number | null;
  lastHeartbeatAt: number | null;
  enrolledAt: number;
  connectivity: Connectivity;
  relays: RelayDTO[];
  meter: MeterDTO | null;
}

function jsonBools(s: string | null): boolean[] | null {
  if (!s) return null;
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v.map(Boolean) : null;
  } catch {
    return null;
  }
}

/**
 * Online = the device's Last Will is not "Offline" and a live (non-retained) message arrived within
 * offlineAfterMs. Retained messages replayed by the broker never count as a sign of life.
 */
/**
 * The controller's own web UI is served on http://<station IP>/ (firmware config.h HTTP_PORT = 80).
 * The IP comes from the device's heartbeat, so only a plain, usable IPv4 address becomes a link.
 */
export function deviceWebUrl(ip: string | null): string | null {
  if (!ip) return null;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!m) return null;
  const o = m.slice(1).map(Number);
  if (o.some((n) => n > 255) || o[0] === 0 || o[0]! >= 224 || o[0] === 127) return null;
  return `http://${o.join('.')}/`;
}

/**
 * How long after its last live message a device still counts as online. Controllers send a heartbeat
 * every 10 s (offlineAfterMs). Tasmota devices report every TelePeriod (default 300 s), so their window
 * is 2.5 periods; with telemetry switched off (TelePeriod 0) only the LWT tells (null = no time limit).
 */
export function offlineWindowMs(d: Pick<DeviceRow, 'kind' | 'tele_period_s'>, offlineAfterMs: number): number | null {
  return d.kind === 'tasmota' ? tasmotaWindowMs(d.tele_period_s, offlineAfterMs) : offlineAfterMs;
}

export function connectivity(d: DeviceRow, now: number, offlineAfterMs: number): Connectivity {
  if (d.lwt === 'Offline' && (d.lwt_at ?? 0) >= (d.last_seen_at ?? 0)) {
    return { status: 'offline', reason: 'lwt-offline' };
  }
  if (d.last_seen_at === null) return { status: 'offline', reason: 'never-seen' };
  const windowMs = offlineWindowMs(d, offlineAfterMs);
  if (windowMs !== null && now - d.last_seen_at > windowMs) return { status: 'offline', reason: 'no-recent-messages' };
  return { status: 'online', reason: null };
}

export class DeviceStore {
  constructor(private db: DB, private offlineAfterMs: number) {}

  getRow(id: number): DeviceRow | undefined {
    return this.db.prepare('SELECT * FROM devices WHERE id = ?').get(id) as DeviceRow | undefined;
  }

  getRowByDeviceId(deviceId: string): DeviceRow | undefined {
    return this.db.prepare('SELECT * FROM devices WHERE device_id = ?').get(deviceId) as DeviceRow | undefined;
  }

  listActiveRows(): DeviceRow[] {
    return this.db
      .prepare('SELECT * FROM devices WHERE deleted_at IS NULL ORDER BY location COLLATE NOCASE, name COLLATE NOCASE, device_id')
      .all() as DeviceRow[];
  }

  /** Latest meter readings; stale when older than the device's window or when it is offline. */
  private meter(d: DeviceRow, conn: Connectivity, now: number): MeterDTO | null {
    const m = this.db.prepare('SELECT * FROM meter_readings WHERE device_pk = ?').get(d.id) as MeterRow | undefined;
    if (!m) return null;
    let readings: MeterReadings = {};
    try { readings = JSON.parse(m.readings) as MeterReadings; } catch { return null; }
    const windowMs = offlineWindowMs(d, this.offlineAfterMs);
    const old = windowMs !== null && now - m.received_at > windowMs;
    return {
      readings, totalStartTime: m.total_start_time, deviceTime: m.device_time, receivedAt: m.received_at,
      stale: old || conn.status !== 'online',
    };
  }

  toDTO(d: DeviceRow, now = Date.now()): DeviceDTO {
    const modulesEnabled = jsonBools(d.modules_enabled);
    const modulesOnline = jsonBools(d.modules_online);
    const tasmota = d.kind === 'tasmota';
    // Controllers: the relays of installed boards. Tasmota: the relays the device has reported.
    const installed = tasmota ? null : new Set(installedRelays(modulesEnabled));
    const relayRows = this.db
      .prepare('SELECT * FROM relays WHERE device_pk = ? ORDER BY relay_no')
      .all(d.id) as RelayRow[];
    const relays: RelayDTO[] = relayRows
      .filter((r) => !installed || installed.has(r.relay_no))
      .map((r) => {
        const board = tasmota ? null : Math.floor((r.relay_no - 1) / RELAYS_PER_MODULE) + 1;
        const online = board === null ? undefined : modulesOnline?.[board - 1];
        return {
          relayNo: r.relay_no,
          name: r.name,
          state: r.state === null ? null : r.state === 1,
          stateChangedAt: r.state_changed_at,
          board,
          boardOnline: online === undefined ? null : online,
        };
      });
    const conn = connectivity(d, now, this.offlineAfterMs);
    return {
      id: d.id,
      deviceId: d.device_id,
      kind: d.kind,
      model: d.model,
      telePeriodS: d.tele_period_s,
      panelName: d.name?.trim() || d.device_id,
      name: d.name,
      location: d.location,
      mac: d.mac,
      fw: d.fw,
      ip: d.ip,
      webUrl: deviceWebUrl(d.ip),
      rssi: d.rssi,
      uptimeS: d.uptime_s,
      deviceTime: d.device_time,
      apActive: d.ap_active === null ? null : d.ap_active === 1,
      modulesOnline,
      modulesEnabled,
      lwt: d.lwt,
      lastSeenAt: d.last_seen_at,
      lastHeartbeatAt: d.last_heartbeat_at,
      enrolledAt: d.enrolled_at,
      connectivity: conn,
      relays,
      meter: this.meter(d, conn, now),
    };
  }

  list(now = Date.now()): DeviceDTO[] {
    return this.listActiveRows().map((d) => this.toDTO(d, now));
  }

  get(id: number, now = Date.now()): DeviceDTO | undefined {
    const d = this.getRow(id);
    return d && d.deleted_at === null ? this.toDTO(d, now) : undefined;
  }

  isOnline(d: DeviceRow, now = Date.now()): boolean {
    return connectivity(d, now, this.offlineAfterMs).status === 'online';
  }
}
