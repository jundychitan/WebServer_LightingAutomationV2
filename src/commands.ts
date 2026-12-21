import type { DB } from './db/index.js';
import type { Bus } from './bus.js';
import type { DeviceStore } from './devices.js';
import type { Logger } from './log.js';
import { commandTopic, installedRelays, RELAYS_PER_MODULE, retainedTopics, stateRequestTopic } from './protocol.js';

export interface Publisher {
  isConnected(): boolean;
  publish(topic: string, payload: string, opts: { qos: 0 | 1; retain: boolean }): Promise<void>;
}

export interface Actor { id: number; username: string }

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
   * Publishes cmnd/<id>/relay/<n> ON|OFF. The relay state is NOT changed here: it changes when the
   * device confirms (stat/event), which the firmware only does after the relay board acknowledged.
   */
  async switchRelay(devicePk: number, relayNo: number, on: boolean, actor: Actor): Promise<{ commandId: number }> {
    const d = this.activeDevice(devicePk);
    const dto = this.devices.toDTO(d, this.now());
    if (!installedRelays(dto.modulesEnabled).includes(relayNo)) {
      throw new ServiceError(404, 'relay_not_found', `Relay ${relayNo} is not installed on this device`);
    }
    if (dto.connectivity.status !== 'online') {
      throw new ServiceError(409, 'device_offline', 'The device is offline; the command would not be delivered');
    }
    const board = Math.floor((relayNo - 1) / RELAYS_PER_MODULE);
    if (dto.modulesOnline?.[board] === false) {
      throw new ServiceError(409, 'board_offline', `Relay board ${board + 1} of this device is not responding`);
    }
    this.requireBroker();

    const topic = commandTopic(d.device_id, relayNo);
    // Recorded before publishing so a fast confirmation can always be matched to it.
    const res = this.db.prepare(`INSERT INTO commands (device_pk, relay_no, requested_state, user_id, username, sent_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(d.id, relayNo, on ? 1 : 0, actor.id, actor.username, this.now());
    const commandId = Number(res.lastInsertRowid);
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

  /** cmnd/<id>/state: asks the device to republish every relay state. */
  async requestState(devicePk: number): Promise<void> {
    const d = this.activeDevice(devicePk);
    if (!this.devices.isOnline(d, this.now())) throw new ServiceError(409, 'device_offline', 'The device is offline');
    this.requireBroker();
    await this.mqtt.publish(stateRequestTopic(d.device_id), '1', { qos: 1, retain: false });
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
        await Promise.all(retainedTopics(d.device_id).map((t) => this.mqtt.publish(t, '', { qos: 1, retain: true })));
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
