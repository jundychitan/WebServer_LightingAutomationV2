import { EventEmitter } from 'node:events';
import type { DeviceDTO } from './devices.js';
import type { ScheduleDTO } from './schedules.js';

export type BusEvent =
  | { type: 'device'; device: DeviceDTO }
  | { type: 'device-removed'; id: number }
  | { type: 'relay-event'; event: unknown }
  /** A device went offline or came back online (a HistoryEvent of kind "connection"). */
  | { type: 'history-event'; event: unknown }
  | { type: 'mqtt'; connected: boolean }
  | { type: 'schedule'; schedule: ScheduleDTO }
  | { type: 'schedule-removed'; id: number };

/** In-process fan-out of live changes to SSE clients. */
export class Bus {
  private ee = new EventEmitter();
  constructor() {
    this.ee.setMaxListeners(0);
  }
  emit(e: BusEvent): void {
    this.ee.emit('e', e);
  }
  on(fn: (e: BusEvent) => void): () => void {
    this.ee.on('e', fn);
    return () => this.ee.off('e', fn);
  }
}
