import type { DB } from './db/index.js';
import type { Bus } from './bus.js';
import type { DeviceStore } from './devices.js';
import type { Logger } from './log.js';
import { commandTopic, RELAYS_PER_MODULE, retainedTopics, stateRequestTopic } from './protocol.js';
import { tasmotaPowerTopic, tasmotaQueries, tasmotaRetainedTopics } from './tasmota.js';

export interface Publisher {
  isConnected(): boolean;
  publish(topic: string, payload: string, opts: { qos: 0 | 1; retain: boolean }): Promise<void>;
}

/** Who sends a command. A server-run schedule has no user id; its username names the schedule. */
export interface Actor { id: number | null; username: string }

/** A failure the API reports to the client with this HTTP status. */
export class ServiceError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export class CommandService {
  constructor(
    private db: DB,
    private devices: DeviceStore,
    private mqtt: Publisher,
    private bus: Bus,
    private log: Logger,
    private now: () => number = Date.now,
  ) {}

  private activeDevice(devicePk: number) {
    const d = this.devices.getRow(devicePk);
    if (!d || d.deleted_at !== null) throw new ServiceError(404, 'device_not_found', 'Device not found');
    return d;
  }

  private requireBroker(): void {
    if (!this.mqtt.isConnected()) {
      throw new ServiceError(503, 'mqtt_disconnected', 'The portal is not connected to the MQTT broker');
    }
  }

  /**
   * Publishes cmnd/<id>/relay/<n> ON|OFF (controller) or cmnd/<topic>/POWER[n] ON|OFF (Tasmota).
   * The relay state is NOT changed here: it changes when the device confirms (controller: stat/event,
   * sent after the relay board acknowledged; Tasmota: stat/<topic>/RESULT and POWER).
   */
  async switchRelay(
    devicePk: number, relayNo: number, on: boolean, actor: Actor,
    /** Called synchronously after all checks, right before publishing (schedules claim their run here). */
    opts: { beforePublish?: (commandId: number) => void } = {},
  ): Promise<{ commandId: number }> {
    const d = this.activeDevice(devicePk);
    const dto = this.devices.toDTO(d, this.now());
    if (!dto.relays.some((r) => r.relayNo === relayNo)) {
      throw new ServiceError(404, 'relay_not_found', `Relay ${relayNo} is not installed on this device`);
    }
    if (dto.connectivity.status !== 'online') {
      throw new ServiceError(409, 'device_offline', 'The device is offline; the command would not be delivered');
    }
    const board = Math.floor((relayNo - 1) / RELAYS_PER_MODULE);
    if (d.kind === 'modbus' && dto.modulesOnline?.[board] === false) {
      throw new ServiceError(409, 'board_offline', `Relay board ${board + 1} of this device is not responding`);
    }
    this.requireBroker();

    const topic = d.kind === 'tasmota'
      ? tasmotaPowerTopic(d.device_id, relayNo, d.power_indexed === null ? null : d.power_indexed === 1)
      : commandTopic(d.device_id, relayNo);
    // Recorded before publishing so a fast confirmation can always be matched to it.
    const res = this.db.prepare(`INSERT INTO commands (device_pk, relay_no, requested_state, user_id, username, sent_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(d.id, relayNo, on ? 1 : 0, actor.id, actor.username, this.now());
    const commandId = Number(res.lastInsertRowid);
    try {
      opts.beforePublish?.(commandId);
    } catch (err) {
      this.db.prepare('DELETE FROM commands WHERE id = ?').run(commandId); // not sent: must not match a device change
      throw err;
    }
    try {
      await this.mqtt.publish(topic, on ? 'ON' : 'OFF', { qos: 1, retain: false });
    } catch (err) {
      this.db.prepare('DELETE FROM commands WHERE id = ? AND matched_event_id IS NULL').run(commandId);
      this.log.error({ err, topic }, 'publishing relay command failed');
      throw new ServiceError(502, 'publish_failed', 'The command could not be sent to the broker');
    }
    this.log.info({ deviceId: d.device_id, relay: relayNo, state: on ? 'ON' : 'OFF', user: actor.username }, 'relay command sent');
    return { commandId };
  }

  /**
   * Asks the device to report again. Controller: cmnd/<id>/state (republishes every relay state).
   * Tasmota: TelePeriod query (publishes STATE and SENSOR now), Status 5 and Status 2.
   */
  async requestState(devicePk: number): Promise<void> {
    const d = this.activeDevice(devicePk);
    if (!this.devices.isOnline(d, this.now())) throw new ServiceError(409, 'device_offline', 'The device is offline');
    this.requireBroker();
    if (d.kind === 'tasmota') {
      for (const q of tasmotaQueries(d.device_id)) await this.mqtt.publish(q.topic, q.payload, { qos: 1, retain: false });
    } else {
      await this.mqtt.publish(stateRequestTopic(d.device_id), '1', { qos: 1, retain: false });
    }
  }

  /**
   * Name (panel), location and relay names of a Tasmota device, set by an admin: Tasmota reports none of them.
   * Controllers report all three (set on the controller's own web page), so they are refused.
   * Relay names apply to events recorded from now on; past History rows keep the name they were recorded with.
   */
  updateDevice(
    devicePk: number,
    patch: { name?: string | null; location?: string | null; relays?: { relayNo: number; name: string | null }[] },
    actor: Actor,
  ): void {
    const d = this.activeDevice(devicePk);
    if (d.kind !== 'tasmota') {
      throw new ServiceError(409, 'managed_by_device',
        "This controller reports its own name and location. Change them on the controller's web page.");
    }
    const clean = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);
    const name = clean(patch.name);
    const location = clean(patch.location);
    // Stored as '' when cleared (relays.name is NOT NULL); the UI then shows "Relay <n>".
    const relays = (patch.relays ?? []).map((r) => ({ relayNo: r.relayNo, name: clean(r.name) ?? '' }));
    const known = new Set((this.db.prepare('SELECT relay_no FROM relays WHERE device_pk = ?').all(d.id) as { relay_no: number }[])
      .map((r) => r.relay_no));
    const missing = relays.find((r) => !known.has(r.relayNo));
    if (missing) throw new ServiceError(404, 'relay_not_found', `The device does not report relay ${missing.relayNo}`);
    if (new Set(relays.map((r) => r.relayNo)).size !== relays.length) {
      throw new ServiceError(400, 'bad_request', 'Each relay may be named once');
    }
    const setRelay = this.db.prepare('UPDATE relays SET name = ? WHERE device_pk = ? AND relay_no = ?');
    this.db.transaction(() => { for (const r of relays) setRelay.run(r.name, d.id, r.relayNo); })();
    this.db.prepare(`UPDATE devices SET
        name = CASE WHEN ? THEN ? ELSE name END, location = CASE WHEN ? THEN ? ELSE location END WHERE id = ?`)
      .run(name !== undefined ? 1 : 0, name ?? null, location !== undefined ? 1 : 0, location ?? null, d.id);
    this.log.info({ deviceId: d.device_id, name, location, relays: relays.length ? relays : undefined, user: actor.username },
      'device name/location changed');
    const dto = this.devices.get(d.id, this.now());
    if (dto) this.bus.emit({ type: 'device', device: dto });
  }

  /**
   * Removes a device that no longer reports. Soft delete: the device disappears from the dashboard,
   * but its relay rows and full event history are kept for reports. Only allowed while the device is
   * offline (an online device would be re-enrolled by its next heartbeat anyway).
   * Its retained topics are cleared on the broker (best effort). If it ever reports live again, it is re-enrolled.
   */
  async deleteDevice(devicePk: number, actor: Actor): Promise<{ retainedCleared: boolean }> {
    const d = this.activeDevice(devicePk);
    if (this.devices.isOnline(d, this.now())) {
      throw new ServiceError(409, 'device_online', 'The device is still reporting. Disconnect it first, then delete it.');
    }
    let retainedCleared = false;
    if (this.mqtt.isConnected()) {
      try {
        const topics = d.kind === 'tasmota'
          ? tasmotaRetainedTopics(d.device_id, (this.db.prepare('SELECT relay_no FROM relays WHERE device_pk = ?')
            .all(d.id) as { relay_no: number }[]).map((r) => r.relay_no))
          : retainedTopics(d.device_id);
        await Promise.all(topics.map((t) => this.mqtt.publish(t, '', { qos: 1, retain: true })));
        retainedCleared = true;
      } catch (err) {
        this.log.warn({ err, deviceId: d.device_id }, 'could not clear retained topics of deleted device');
      }
    }
    this.db.prepare('UPDATE devices SET deleted_at = ? WHERE id = ?').run(this.now(), d.id);
    this.log.info({ deviceId: d.device_id, user: actor.username, retainedCleared }, 'device deleted (history kept)');
    this.bus.emit({ type: 'device-removed', id: d.id });
    return { retainedCleared };
  }
}
