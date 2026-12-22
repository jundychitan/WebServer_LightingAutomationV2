/**
 * MQTT protocol of the ESP32 Modbus relay controller firmware
 * (modbus_relayV2/ESP32_Modbus_Relay_Controller/README.md §5 and mqtt.cpp).
 *
 *   device → portal
 *     tele/<id>/heartbeat     JSON every 10 s: id, name, location, mac, fw, uptime, rssi, ip, heap, time,
 *                             epoch, relays (bitmask, bit 0 = relay 1), names[32], modules[], modEn[], ap
 *     tele/<id>/LWT           Online | Offline (retained)
 *     stat/<id>/relay/<n>     ON | OFF (retained), on every confirmed change and on reconnect
 *     stat/<id>/event         {"relay":5,"name":"Pump","state":"ON","source":"...","time":"..."}
 *   portal → device
 *     cmnd/<id>/relay/<n>     ON | OFF
 *     cmnd/<id>/state         any payload: device republishes stat/<id>/relay/<n>
 *
 * Nothing here goes beyond what the firmware documents.
 */
import { z } from 'zod';

export const RELAYS_PER_MODULE = 8;
export const MAX_RELAYS = 32;

/**
 * Topic filters the portal subscribes to: the controllers' topics (tele/<id>/heartbeat|LWT,
 * stat/<id>/event, stat/<id>/relay/<n>) and Tasmota's (tele/<topic>/LWT|STATE|SENSOR|INFO1|INFO2,
 * stat/<topic>/RESULT|POWER[x]|STATUS2|STATUS5, see tasmota.ts). Single-level wildcards keep the two
 * filters from overlapping, so no message is delivered twice; anything else is ignored by the parsers.
 */
export const SUBSCRIPTIONS = ['tele/+/+', 'stat/+/+', 'stat/+/relay/+'] as const;

/** Firmware relay-change sources (relays.cpp relaySourceName). */
export const DEVICE_SOURCES = ['web', 'mqtt', 'schedule', 'restore', 'modbus', 'button'] as const;

// A Device ID is a single topic level: no '/', no MQTT wildcards, no whitespace or control chars.
const DEVICE_ID_RE = /^[^\s/#+\u0000-\u001f]{1,64}$/;
export function isValidDeviceId(id: string): boolean {
  return DEVICE_ID_RE.test(id);
}

export type ParsedTopic =
  | { kind: 'heartbeat'; deviceId: string }
  | { kind: 'lwt'; deviceId: string }
  | { kind: 'event'; deviceId: string }
  | { kind: 'relay'; deviceId: string; relayNo: number };

export function parseTopic(topic: string): ParsedTopic | null {
  const parts = topic.split('/');
  const [prefix, deviceId, leaf, sub] = parts;
  if (!deviceId || !isValidDeviceId(deviceId)) return null;
  if (prefix === 'tele' && parts.length === 3) {
    if (leaf === 'heartbeat') return { kind: 'heartbeat', deviceId };
    if (leaf === 'LWT') return { kind: 'lwt', deviceId };
  }
  if (prefix === 'stat') {
    if (parts.length === 3 && leaf === 'event') return { kind: 'event', deviceId };
    if (parts.length === 4 && leaf === 'relay' && sub && /^\d{1,2}$/.test(sub)) {
      const relayNo = Number(sub);
      if (relayNo >= 1 && relayNo <= MAX_RELAYS) return { kind: 'relay', deviceId, relayNo };
    }
  }
  return null;
}

/** stat/<id>/relay/<n> payload. Returns null for anything but ON/OFF (e.g. an empty retained clear). */
export function parseRelayState(payload: string): boolean | null {
  const p = payload.trim().toUpperCase();
  if (p === 'ON') return true;
  if (p === 'OFF') return false;
  return null;
}

export function parseLwt(payload: string): 'Online' | 'Offline' | null {
  const p = payload.trim();
  return p === 'Online' || p === 'Offline' ? p : null;
}

const optStr = z.string().max(256).optional().catch(undefined);
const optNum = z.number().finite().optional().catch(undefined);
const optBoolArr = z.array(z.boolean()).max(8).optional().catch(undefined);

const heartbeatSchema = z.object({
  id: optStr,
  name: optStr,
  location: optStr,
  mac: optStr,
  fw: optStr,
  ip: optStr,
  time: optStr,
  uptime: optNum,
  rssi: optNum,
  relays: z.number().int().min(0).max(0xffffffff),
  names: z.array(z.string().max(64)).max(MAX_RELAYS).optional().catch(undefined),
  modules: optBoolArr,
  modEn: optBoolArr,
  ap: z.boolean().optional().catch(undefined),
});
export type Heartbeat = z.infer<typeof heartbeatSchema>;

function parseJson(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    return undefined;
  }
}

/** Validates a heartbeat. `relays` (the state bitmask) is required; other fields are optional. */
export function parseHeartbeat(payload: string): Heartbeat | null {
  const r = heartbeatSchema.safeParse(parseJson(payload));
  return r.success ? r.data : null;
}

const eventSchema = z.object({
  relay: z.number().int().min(1).max(MAX_RELAYS),
  state: z.enum(['ON', 'OFF']),
  name: optStr,
  source: optStr,
  time: optStr,
});
export type RelayEventMsg = z.infer<typeof eventSchema>;

export function parseEvent(payload: string): RelayEventMsg | null {
  const r = eventSchema.safeParse(parseJson(payload));
  return r.success ? r.data : null;
}

/** Relay state from the heartbeat bitmask (bit 0 = relay 1). */
export function maskBit(mask: number, relayNo: number): boolean {
  return ((mask >>> (relayNo - 1)) & 1) === 1;
}

/**
 * Relays on boards that are installed. A board is installed unless the heartbeat's modEn marks it
 * false. Board m (0-based) carries relays m*8+1 .. m*8+8. Without modEn, all 32 are assumed.
 */
export function installedRelays(modEn: boolean[] | undefined | null): number[] {
  const boards = modEn && modEn.length ? modEn : [true, true, true, true];
  const out: number[] = [];
  boards.forEach((en, m) => {
    if (en === false) return;
    for (let i = 1; i <= RELAYS_PER_MODULE; i++) {
      const n = m * RELAYS_PER_MODULE + i;
      if (n <= MAX_RELAYS) out.push(n);
    }
  });
  return out;
}

export const commandTopic = (deviceId: string, relayNo: number) => `cmnd/${deviceId}/relay/${relayNo}`;
export const stateRequestTopic = (deviceId: string) => `cmnd/${deviceId}/state`;
/** Retained topics the firmware publishes for a device (cleared on delete). */
export const retainedTopics = (deviceId: string) => [
  `tele/${deviceId}/LWT`,
  ...Array.from({ length: MAX_RELAYS }, (_, i) => `stat/${deviceId}/relay/${i + 1}`),
];
