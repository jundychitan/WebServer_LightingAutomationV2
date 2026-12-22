import type { DB } from './db/index.js';
import type { Bus } from './bus.js';
import type { DeviceKind, DeviceRow, DeviceStore } from './devices.js';
import type { HistoryStore, EventRow } from './history.js';
import type { Logger } from './log.js';
import {
  installedRelays, maskBit, MAX_RELAYS, parseEvent, parseHeartbeat, parseLwt, parseRelayState, parseTopic,
} from './protocol.js';
import {
  parseInfo, parsePowerValue, parseResult, parseSensor, parseState, parseTasmotaTopic,
  type PowerReport, type TasmotaTopic,
} from './tasmota.js';

/** An event message arriving this soon after the same state was seen on stat/heartbeat enriches that row. */
export const SOURCE_UPGRADE_WINDOW_MS = 10_000;

type Via = 'event' | 'stat' | 'heartbeat';

interface Attribution {
  origin: 'device' | 'portal';
  userId: number | null;
  username: string | null;
  commandId: number | null;
}

interface CommandRow { id: number; user_id: number | null; username: string | null }

/** LWTs of devices not enrolled yet, kept until the device identifies itself (bounded). */
const MAX_PENDING_LWT = 10_000;

/**
 * Turns device MQTT messages into database state:
 *  - enrolls a Device ID on its first valid status/telemetry message, as a controller (heartbeat,
 *    stat/<id>/relay/<n>, stat/<id>/event) or a Tasmota device (STATE, SENSOR, INFO, RESULT, POWER, STATUS).
 *    An LWT alone does not enroll: controllers and Tasmota use the same LWT topic and payloads, so it does
 *    not say what the device is. It is remembered and applied when the device identifies itself;
 *  - tracks the last known state of every relay;
 *  - writes one relay_events row per actual state change (no row when a message repeats the known state);
 *  - attributes a change to the portal when it confirms a recent portal command.
 */
export class Ingestor {
  constructor(
    private db: DB,
    private devices: DeviceStore,
    private history: HistoryStore,
    private bus: Bus,
    private log: Logger,
    private opts: {
      commandMatchWindowMs: number;
      /** A Tasmota device was enrolled or came online (live LWT): the portal asks it for its details. */
      onTasmotaSeen?: (deviceId: string) => void;
    },
    private now: () => number = Date.now,
  ) {}

  private pendingLwt = new Map<string, { value: 'Online' | 'Offline'; at: number; live: boolean }>();
  private warnedConflicts = new Set<string>();

  /** Entry point for every received MQTT message. Never throws. */
  handle(topic: string, payload: Buffer | string, retained = false): void {
    const t = parseTopic(topic);
    const tt = t ? null : parseTasmotaTopic(topic);
    if (!t && !tt) return;
    const text = typeof payload === 'string' ? payload : payload.toString('utf8');
    try {
      const newEvents: number[] = [];
      let device: DeviceRow | null = null;
      let tasmotaSeen = false;
      this.db.transaction(() => {
        const now = this.now();
        if (tt) {
          const r = this.handleTasmota(tt, topic, text, retained, now, newEvents);
          device = r.device;
          tasmotaSeen = r.seen;
          return;
        }
        if (!t) return;
        switch (t.kind) {
          case 'heartbeat': {
            const hb = parseHeartbeat(text);
            if (!hb) return this.invalid(topic, text, 'heartbeat is not valid JSON with a numeric "relays" mask');
            if (hb.id && hb.id !== t.deviceId) {
              this.log.warn({ topic, payloadId: hb.id }, 'heartbeat "id" differs from the topic; using the topic');
            }
            device = this.ensureDevice(t.deviceId, now, !retained, false, 'modbus');
            if (!device) return;
            const live = !retained;
            this.db.prepare(`UPDATE devices SET
                name = COALESCE(?, name), location = COALESCE(?, location), mac = COALESCE(?, mac),
                fw = COALESCE(?, fw), ip = COALESCE(?, ip), rssi = ?, uptime_s = ?, device_time = ?,
                modules_online = ?, modules_enabled = ?, ap_active = ?,
                last_heartbeat_at = CASE WHEN ? THEN ? ELSE last_heartbeat_at END
              WHERE id = ?`).run(
              hb.name ?? null, hb.location ?? null, hb.mac ?? null, hb.fw ?? null, hb.ip ?? null,
              hb.rssi ?? null, hb.uptime ?? null, hb.time ?? null,
              hb.modules ? JSON.stringify(hb.modules) : null, hb.modEn ? JSON.stringify(hb.modEn) : null,
              hb.ap === undefined ? null : hb.ap ? 1 : 0, live ? 1 : 0, now, device.id,
            );
            if (hb.names) {
              const upd = this.db.prepare('UPDATE relays SET name = ? WHERE device_pk = ? AND relay_no = ?');
              hb.names.forEach((n, i) => upd.run(n, device!.id, i + 1));
            }
            device = this.devices.getRow(device.id)!;
            for (const n of installedRelays(hb.modEn)) {
              const id = this.applyState(device, n, maskBit(hb.relays, n), 'heartbeat', now);
              if (id) newEvents.push(id);
            }
            break;
          }
          case 'lwt': {
            if (!text.length) return; // retained clear
            const v = parseLwt(text);
            if (!v) return this.invalid(topic, text, 'LWT must be Online or Offline');
            // "Offline" is sent by the broker on the device's behalf, so it is not a sign of life.
            const live = !retained && v === 'Online';
            const known = this.devices.getRowByDeviceId(t.deviceId);
            if (!known) {
              // Not enrolled yet: an LWT does not say whether this is a controller or a Tasmota device.
              if (this.pendingLwt.size >= MAX_PENDING_LWT) this.pendingLwt.clear();
              this.pendingLwt.set(t.deviceId, { value: v, at: now, live });
              return;
            }
            device = this.ensureDevice(t.deviceId, now, live, v === 'Offline', known.kind);
            if (!device) return;
            this.db.prepare('UPDATE devices SET lwt = ?, lwt_at = ? WHERE id = ?').run(v, now, device.id);
            if (v === 'Offline') this.log.info({ deviceId: t.deviceId, retained }, 'device reported Offline (LWT)');
            if (device.kind === 'tasmota' && live) tasmotaSeen = true;
            break;
          }
          case 'relay': {
            const on = parseRelayState(text);
            if (on === null) {
              // An empty retained payload is a broker-side clear (the portal does this on delete).
              if (text.length) this.invalid(topic, text, 'relay state must be ON or OFF');
              return;
            }
            device = this.ensureDevice(t.deviceId, now, !retained, false, 'modbus');
            if (!device) return;
            const id = this.applyState(device, t.relayNo, on, 'stat', now);
            if (id) newEvents.push(id);
            break;
          }
          case 'event': {
            const ev = parseEvent(text);
            if (!ev) return this.invalid(topic, text, 'event must have "relay" 1-32 and "state" ON|OFF');
            device = this.ensureDevice(t.deviceId, now, !retained, false, 'modbus');
            if (!device) return;
            if (ev.name !== undefined) {
              this.db.prepare('UPDATE relays SET name = ? WHERE device_pk = ? AND relay_no = ?')
                .run(ev.name, device.id, ev.relay);
            }
            const id = this.applyState(device, ev.relay, ev.state === 'ON', 'event', now, ev.source ?? null, ev.time ?? null);
            if (id) newEvents.push(id);
            break;
          }
        }
      })();
      const d = device as DeviceRow | null;
      if (d) {
        const dto = this.devices.get(d.id);
        if (dto) this.bus.emit({ type: 'device', device: dto });
        for (const id of newEvents) this.bus.emit({ type: 'relay-event', event: this.history.get(id) });
        if (tasmotaSeen) this.opts.onTasmotaSeen?.(d.device_id);
      }
    } catch (err) {
      this.log.error({ err, topic }, 'failed to process MQTT message');
    }
  }

  private invalid(topic: string, payload: string, why: string): void {
    this.log.warn({ topic, payload: payload.slice(0, 200) }, `ignored invalid message: ${why}`);
  }

  /**
   * Returns the device row, enrolling it if needed. `live` = a non-retained message from the device
   * itself. A device deleted in the portal is re-enrolled only by a live message: a stale retained
   * message alone must not bring it back.
   */
  private ensureDevice(deviceId: string, now: number, live: boolean, brokerOffline: boolean, kind: DeviceKind): DeviceRow | null {
    let row = this.devices.getRowByDeviceId(deviceId);
    if (row && row.kind !== kind && !(row = this.resolveKind(row, kind) ?? undefined)) return null;
    if (!row) {
      const res = this.db
        .prepare('INSERT INTO devices (device_id, kind, enrolled_at, last_seen_at) VALUES (?, ?, ?, ?)')
        .run(deviceId, kind, now, live ? now : null);
      const pk = Number(res.lastInsertRowid);
      if (kind === 'modbus') {
        // A controller always has 32 relay channels; a Tasmota device gets a row per relay it reports.
        const ins = this.db.prepare('INSERT INTO relays (device_pk, relay_no) VALUES (?, ?)');
        for (let n = 1; n <= MAX_RELAYS; n++) ins.run(pk, n);
      }
      const lwt = this.pendingLwt.get(deviceId);
      if (lwt) {
        this.pendingLwt.delete(deviceId);
        this.db.prepare(`UPDATE devices SET lwt = ?, lwt_at = ?,
            last_seen_at = CASE WHEN ? THEN MAX(COALESCE(last_seen_at, 0), ?) ELSE last_seen_at END WHERE id = ?`)
          .run(lwt.value, lwt.at, lwt.live ? 1 : 0, lwt.at, pk);
      }
      this.log.info({ deviceId, kind }, 'device enrolled');
      return this.devices.getRow(pk)!;
    }
    if (row.deleted_at !== null) {
      if (!live || brokerOffline) return null;
      this.db.prepare('UPDATE devices SET deleted_at = NULL, last_seen_at = ? WHERE id = ?').run(now, row.id);
      this.log.info({ deviceId }, 'deleted device reported again: re-enrolled');
      return this.devices.getRow(row.id)!;
    }
    if (live) {
      this.db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(now, row.id);
      row.last_seen_at = now;
    }
    return row;
  }

  /**
   * A message of the other device type arrived for a known Device ID. Before this version an LWT alone
   * enrolled a device as a controller, so a Tasmota device may exist as an empty controller record: one
   * that never sent a heartbeat and has no relay state or history. That record becomes a Tasmota device.
   * Any other mix-up (e.g. a controller and a Tasmota device using the same ID) is logged and ignored.
   */
  private resolveKind(row: DeviceRow, kind: DeviceKind): DeviceRow | null {
    if (row.kind === 'modbus' && kind === 'tasmota' && row.last_heartbeat_at === null) {
      const used = this.db.prepare(`SELECT
          (SELECT COUNT(*) FROM relays WHERE device_pk = ? AND state IS NOT NULL) +
          (SELECT COUNT(*) FROM relay_events WHERE device_pk = ?) AS n`).get(row.id, row.id) as { n: number };
      if (used.n === 0) {
        this.db.prepare('DELETE FROM commands WHERE device_pk = ?').run(row.id);
        this.db.prepare('DELETE FROM relays WHERE device_pk = ?').run(row.id);
        this.db.prepare("UPDATE devices SET kind = 'tasmota' WHERE id = ?").run(row.id);
        this.log.info({ deviceId: row.device_id }, 'device identified as Tasmota (was enrolled from its LWT only)');
        return this.devices.getRow(row.id)!;
      }
    }
    const key = `${row.device_id}:${kind}`;
    if (!this.warnedConflicts.has(key)) {
      this.warnedConflicts.add(key);
      this.log.warn({ deviceId: row.device_id, known: row.kind, received: kind },
        'message from a different device type on a known Device ID: ignored (two devices share this topic?)');
    }
    return null;
  }

  /** Messages of a Tasmota device. Returns the device (if any) and whether it should be queried. */
  private handleTasmota(t: TasmotaTopic, topic: string, text: string, retained: boolean, now: number,
    newEvents: number[]): { device: DeviceRow | null; seen: boolean } {
    if (!text.length) return { device: null, seen: false }; // a retained clear
    const live = !retained;
    const enroll = () => {
      const existed = this.devices.getRowByDeviceId(t.deviceId);
      const d = this.ensureDevice(t.deviceId, now, live, false, 'tasmota');
      // First live message (new, converted, re-enrolled, or so far known only from retained messages):
      // ask it for its details.
      const seen = !!d && live && (!existed || existed.kind !== 'tasmota' || existed.deleted_at !== null
        || existed.last_seen_at === null);
      return { d, seen };
    };
    const powers = (d: DeviceRow, list: PowerReport[], via: 'stat' | 'heartbeat') => {
      for (const p of list) {
        this.db.prepare('INSERT OR IGNORE INTO relays (device_pk, relay_no) VALUES (?, ?)').run(d.id, p.relayNo);
        if (p.relayNo === 1 || p.indexed) {
          this.db.prepare('UPDATE devices SET power_indexed = ? WHERE id = ?').run(p.indexed ? 1 : 0, d.id);
        }
        const id = this.applyState(this.devices.getRow(d.id)!, p.relayNo, p.on, via, now);
        if (id) newEvents.push(id);
      }
    };
    switch (t.kind) {
      case 't-power': {
        const on = parsePowerValue(text.trim());
        if (on === null) { this.invalid(topic, text, 'POWER must be ON or OFF'); break; }
        const { d, seen } = enroll();
        if (!d) break;
        powers(d, [{ relayNo: t.relayNo, indexed: t.indexed, on }], 'stat');
        return { device: d, seen };
      }
      case 't-result': {
        const r = parseResult(text);
        if (!r) { this.invalid(topic, text, 'RESULT is not a JSON object'); break; }
        if (r.invalidPowers.length) this.invalid(topic, text, `${r.invalidPowers.join(', ')} must be ON or OFF`);
        if (!r.powers.length && r.telePeriodS === null) break; // a reply to some other command
        const { d, seen } = enroll();
        if (!d) break;
        if (r.telePeriodS !== null) this.db.prepare('UPDATE devices SET tele_period_s = ? WHERE id = ?').run(r.telePeriodS, d.id);
        powers(d, r.powers, 'stat');
        return { device: d, seen };
      }
      case 't-state': {
        const st = parseState(text);
        if (!st) { this.invalid(topic, text, 'STATE must be a JSON object with "Time"'); break; }
        if (st.invalidPowers.length) this.invalid(topic, text, `${st.invalidPowers.join(', ')} must be ON or OFF`);
        const { d, seen } = enroll();
        if (!d) break;
        this.db.prepare('UPDATE devices SET device_time = ?, uptime_s = ?, rssi = ? WHERE id = ?')
          .run(st.time, st.uptimeS, st.signalDbm, d.id);
        powers(d, st.powers, 'heartbeat');
        return { device: d, seen };
      }
      case 't-sensor': {
        const sn = parseSensor(text);
        if (!sn) { this.invalid(topic, text, 'SENSOR must be a JSON object with "Time"'); break; }
        const { d, seen } = enroll();
        if (!d) break;
        if (sn.energy) {
          if (sn.energy.rejected.length) {
            this.invalid(topic, text, `ENERGY fields not numbers in the expected range: ${sn.energy.rejected.join(', ')}`);
          }
          // Only a live message is a current reading; a retained one may be from long ago.
          if (Object.keys(sn.energy.readings).length && live) {
            this.db.prepare(`INSERT INTO meter_readings (device_pk, readings, total_start_time, device_time, received_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT (device_pk) DO UPDATE SET readings = excluded.readings,
                  total_start_time = excluded.total_start_time, device_time = excluded.device_time,
                  received_at = excluded.received_at`)
              .run(d.id, JSON.stringify(sn.energy.readings), sn.energy.totalStartTime, sn.time, now);
          }
        }
        return { device: d, seen };
      }
      default: {
        const info = parseInfo(t.kind, text);
        if (!info) { this.invalid(topic, text, `${t.kind.slice(2).toUpperCase()} has none of the expected fields`); break; }
        const { d, seen } = enroll();
        if (!d) break;
        this.db.prepare(`UPDATE devices SET model = COALESCE(?, model), fw = COALESCE(?, fw), ip = COALESCE(?, ip),
            mac = COALESCE(?, mac) WHERE id = ?`).run(info.module, info.version, info.ip, info.mac, d.id);
        return { device: d, seen };
      }
    }
    return { device: null, seen: false };
  }

  private findCommand(devicePk: number, relayNo: number, state: number, now: number): CommandRow | undefined {
    return this.db.prepare(`SELECT id, user_id, username FROM commands
        WHERE device_pk = ? AND relay_no = ? AND requested_state = ? AND matched_event_id IS NULL AND sent_at >= ?
        ORDER BY sent_at DESC LIMIT 1`)
      .get(devicePk, relayNo, state, now - this.opts.commandMatchWindowMs) as CommandRow | undefined;
  }

  /**
   * The firmware reports changes from portal commands with source "mqtt" (they arrive over MQTT).
   * stat/heartbeat carry no source at all. Either way, a matching recent portal command means the
   * change came from the portal. Any other firmware source (web, schedule, ...) is a device action.
   */
  private attribute(devicePk: number, relayNo: number, state: number, source: string | null, now: number): Attribution {
    if (source === null || source === 'mqtt') {
      const cmd = this.findCommand(devicePk, relayNo, state, now);
      if (cmd) return { origin: 'portal', userId: cmd.user_id, username: cmd.username, commandId: cmd.id };
    }
    return { origin: 'device', userId: null, username: null, commandId: null };
  }

  /** Records a relay state observation. Returns the id of a new history row, or null. */
  private applyState(
    device: DeviceRow, relayNo: number, on: boolean, via: Via, now: number,
    source: string | null = null, deviceTime: string | null = null,
  ): number | null {
    const state = on ? 1 : 0;
    const relay = this.db.prepare('SELECT name, state FROM relays WHERE device_pk = ? AND relay_no = ?')
      .get(device.id, relayNo) as { name: string; state: number | null };

    if (relay.state === state) {
      if (via === 'event') this.enrichFromEvent(device.id, relayNo, state, source, deviceTime, now);
      return null; // no change: not recorded again
    }

    // First time this relay's state is learnt from stat/heartbeat: an initial-state (baseline) row.
    // An event message is always an actual change.
    const baseline = relay.state === null && via !== 'event';
    const a = baseline
      ? { origin: 'device' as const, userId: null, username: null, commandId: null }
      : this.attribute(device.id, relayNo, state, source, now);

    this.db.prepare('UPDATE relays SET state = ?, state_changed_at = ? WHERE device_pk = ? AND relay_no = ?')
      .run(state, now, device.id, relayNo);
    const res = this.db.prepare(`INSERT INTO relay_events
        (device_pk, relay_no, state, occurred_at, origin, device_source, detected_via, is_baseline, device_time,
         user_id, username, relay_name, device_name, location)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(device.id, relayNo, state, now, a.origin, source, via, baseline ? 1 : 0, deviceTime,
        a.userId, a.username, relay.name, device.name, device.location);
    const eventId = Number(res.lastInsertRowid);
    if (a.commandId) this.db.prepare('UPDATE commands SET matched_event_id = ? WHERE id = ?').run(eventId, a.commandId);
    this.log.info({ deviceId: device.device_id, relay: relayNo, state: on ? 'ON' : 'OFF', origin: a.origin, source, via, baseline },
      baseline ? 'relay initial state' : 'relay state changed');
    return eventId;
  }

  /**
   * The firmware publishes stat/<id>/relay/<n> just before stat/<id>/event, and a heartbeat may also
   * show the change first. The event message then carries the source the earlier row lacked: add it
   * to that row instead of recording the change twice.
   */
  private enrichFromEvent(devicePk: number, relayNo: number, state: number, source: string | null,
    deviceTime: string | null, now: number): void {
    const last = this.db.prepare(`SELECT * FROM relay_events WHERE device_pk = ? AND relay_no = ?
        ORDER BY id DESC LIMIT 1`).get(devicePk, relayNo) as EventRow | undefined;
    if (!last || last.state !== state || last.device_source !== null || last.detected_via === 'event') return;
    if (now - last.occurred_at > SOURCE_UPGRADE_WINDOW_MS) return;

    let { origin, user_id: userId, username } = last;
    if (source !== null && source !== 'mqtt' && origin === 'portal') {
      // Not the portal after all (e.g. a schedule fired at the same moment): release the command.
      this.db.prepare('UPDATE commands SET matched_event_id = NULL WHERE matched_event_id = ?').run(last.id);
      origin = 'device'; userId = null; username = null;
    } else if (origin === 'device' && (source === null || source === 'mqtt')) {
      const cmd = this.findCommand(devicePk, relayNo, state, now);
      if (cmd) {
        this.db.prepare('UPDATE commands SET matched_event_id = ? WHERE id = ?').run(last.id, cmd.id);
        origin = 'portal'; userId = cmd.user_id; username = cmd.username;
      }
    }
    this.db.prepare(`UPDATE relay_events SET device_source = ?, device_time = COALESCE(?, device_time),
        is_baseline = 0, origin = ?, user_id = ?, username = ? WHERE id = ?`)
      .run(source, deviceTime, origin, userId, username, last.id);
  }
}
