/**
 * MQTT protocol of Tasmota devices (e.g. the Nous D3T DIN-rail switch with energy metering), as
 * documented by Tasmota:
 *   https://tasmota.github.io/docs/MQTT/                     topics, POWER command flow, LWT, defaults
 *   https://tasmota.github.io/docs/Commands/                 POWER<x>, TelePeriod, Status, SetOption4/26
 *   https://tasmota.github.io/docs/JSON-Status-Responses/    STATUS payloads (StatusNET, StatusFWR, ENERGY)
 *   https://tasmota.github.io/docs/devices/Sonoff-Pow-R2/    tele/<topic>/SENSOR "ENERGY" fields and units
 *   https://tasmota.github.io/docs/API/                      INFO1/INFO2 sent after connecting
 *
 * Supported with Tasmota's default FullTopic "%prefix%/%topic%/" and default prefixes cmnd/stat/tele, and
 * with the default state texts ON/OFF (StateText1/2). <topic> is the device's Topic (default
 * tasmota_XXXXXX) and is used as its Device ID in the portal.
 *
 *   device → portal
 *     tele/<topic>/LWT        Online | Offline (retained)       ← same topic and payload as the controllers
 *     tele/<topic>/STATE      {"Time":..,"Uptime":..,"UptimeSec":13,..,"POWER":"ON","Wifi":{..,"RSSI":86,"Signal":-57,..}}
 *     tele/<topic>/SENSOR     {"Time":..,"ENERGY":{"TotalStartTime":..,"Total":6.294,..,"Power":2635,..,"Current":11.661}}
 *     tele/<topic>/INFO1      {"Module":"Generic","Version":"7.0.0.3(tasmota)",..}     after connecting
 *     tele/<topic>/INFO2      {"WebServerMode":"Admin","Hostname":"wemos2","IPAddress":"192.168.2.191"}
 *     stat/<topic>/RESULT     command replies, e.g. {"POWER":"ON"} or {"POWER1":"OFF"}
 *     stat/<topic>/POWER[x]   ON | OFF                         (always sent as well, whatever SetOption4 says)
 *     stat/<topic>/STATUS5    {"StatusNET":{"Hostname":..,"IPAddress":..,"Mac":..,..}}   reply to Status 5
 *     stat/<topic>/STATUS2    {"StatusFWR":{"Version":..,..}}                           reply to Status 2
 *   portal → device
 *     cmnd/<topic>/POWER[x]   ON | OFF
 *     cmnd/<topic>/TelePeriod (empty payload) reports the period and publishes STATE and SENSOR now
 *     cmnd/<topic>/Status     5 | 2
 */
import { MAX_RELAYS, isValidDeviceId } from './protocol.js';
import { validateEnergy, type MeterReadings } from './meter.js';

/** Tasmota's default TelePeriod (seconds), used until a device reports its own. */
export const DEFAULT_TELE_PERIOD_S = 300;

export type TasmotaTopic =
  | { kind: 't-state' | 't-sensor' | 't-info1' | 't-info2' | 't-result' | 't-status2' | 't-status5'; deviceId: string }
  | { kind: 't-power'; deviceId: string; relayNo: number; indexed: boolean };

export function parseTasmotaTopic(topic: string): TasmotaTopic | null {
  const parts = topic.split('/');
  if (parts.length !== 3) return null;
  const [prefix, deviceId, leaf] = parts as [string, string, string];
  if (!isValidDeviceId(deviceId)) return null;
  if (prefix === 'tele') {
    const k = { STATE: 't-state', SENSOR: 't-sensor', INFO1: 't-info1', INFO2: 't-info2' }[leaf];
    return k ? { kind: k as 't-state', deviceId } : null;
  }
  if (prefix === 'stat') {
    if (leaf === 'RESULT') return { kind: 't-result', deviceId };
    if (leaf === 'STATUS2') return { kind: 't-status2', deviceId };
    if (leaf === 'STATUS5') return { kind: 't-status5', deviceId };
    const m = /^POWER(\d{1,2})?$/.exec(leaf);
    if (m) {
      const relayNo = m[1] ? Number(m[1]) : 1;
      if (relayNo >= 1 && relayNo <= MAX_RELAYS) return { kind: 't-power', deviceId, relayNo, indexed: !!m[1] };
    }
  }
  return null;
}

/** ON | OFF exactly (Tasmota's default state texts). */
export function parsePowerValue(v: unknown): boolean | null {
  if (v === 'ON') return true;
  if (v === 'OFF') return false;
  return null;
}

function jsonObject(payload: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(payload);
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const str = (v: unknown, max = 128) => (typeof v === 'string' && v.length <= max ? v : null);
const num = (v: unknown, min: number, max: number) =>
  (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null);

export interface PowerReport { relayNo: number; indexed: boolean; on: boolean }

/** "POWER" / "POWER<x>" keys of a STATE or RESULT object. `invalid` lists keys with another value. */
export function powerKeys(o: Record<string, unknown>): { powers: PowerReport[]; invalid: string[] } {
  const powers: PowerReport[] = [];
  const invalid: string[] = [];
  for (const [k, v] of Object.entries(o)) {
    const m = /^POWER(\d{1,2})?$/.exec(k);
    if (!m) continue;
    const relayNo = m[1] ? Number(m[1]) : 1;
    const on = parsePowerValue(v);
    if (relayNo < 1 || relayNo > MAX_RELAYS || on === null) { invalid.push(k); continue; }
    powers.push({ relayNo, indexed: !!m[1], on });
  }
  return { powers, invalid };
}

export interface TasmotaState {
  time: string;
  uptimeS: number | null;
  /** Wi-Fi signal in dBm ("Signal"); "RSSI" in Tasmota is a 0-100 % quality, not dBm. */
  signalDbm: number | null;
  powers: PowerReport[];
  invalidPowers: string[];
}

/** tele/<topic>/STATE. Must be a JSON object with a "Time" string, as in every documented example. */
export function parseState(payload: string): TasmotaState | null {
  const o = jsonObject(payload);
  const time = o && str(o.Time, 40);
  if (!o || !time) return null;
  const wifi = o.Wifi && typeof o.Wifi === 'object' ? o.Wifi as Record<string, unknown> : {};
  const { powers, invalid } = powerKeys(o);
  return {
    time,
    uptimeS: num(o.UptimeSec, 0, 1e10),
    signalDbm: num(wifi.Signal, -150, 0),
    powers,
    invalidPowers: invalid,
  };
}

export interface TasmotaSensor {
  time: string;
  /** Present when the message has an "ENERGY" object. */
  energy: { readings: MeterReadings; rejected: string[]; totalStartTime: string | null } | null;
}

/** tele/<topic>/SENSOR. Must be a JSON object with a "Time" string. Other sensors are ignored. */
export function parseSensor(payload: string): TasmotaSensor | null {
  const o = jsonObject(payload);
  const time = o && str(o.Time, 40);
  if (!o || !time) return null;
  const e = o.ENERGY;
  if (e === undefined) return { time, energy: null };
  if (!e || typeof e !== 'object' || Array.isArray(e)) return { time, energy: { readings: {}, rejected: ['ENERGY'], totalStartTime: null } };
  const { readings, rejected } = validateEnergy(e);
  return { time, energy: { readings, rejected, totalStartTime: str((e as Record<string, unknown>).TotalStartTime, 40) } };
}

export interface TasmotaInfo { module: string | null; version: string | null; ip: string | null; mac: string | null }

/** INFO1, INFO2, STATUS2 or STATUS5: identification fields. null if none of the expected fields is there. */
export function parseInfo(kind: 't-info1' | 't-info2' | 't-status2' | 't-status5', payload: string): TasmotaInfo | null {
  const o = jsonObject(payload);
  if (!o) return null;
  const info: TasmotaInfo = { module: null, version: null, ip: null, mac: null };
  if (kind === 't-info1') { info.module = str(o.Module, 64); info.version = str(o.Version, 64); }
  if (kind === 't-info2') info.ip = str(o.IPAddress, 45);
  if (kind === 't-status2') {
    const f = o.StatusFWR && typeof o.StatusFWR === 'object' ? o.StatusFWR as Record<string, unknown> : {};
    info.version = str(f.Version, 64);
  }
  if (kind === 't-status5') {
    const n = o.StatusNET && typeof o.StatusNET === 'object' ? o.StatusNET as Record<string, unknown> : {};
    info.ip = str(n.IPAddress, 45);
    info.mac = str(n.Mac, 32);
  }
  return Object.values(info).some((v) => v !== null) ? info : null;
}

export interface TasmotaResult { powers: PowerReport[]; invalidPowers: string[]; telePeriodS: number | null }

/** stat/<topic>/RESULT. Replies to other commands simply carry none of the keys used here. */
export function parseResult(payload: string): TasmotaResult | null {
  const o = jsonObject(payload);
  if (!o) return null;
  const { powers, invalid } = powerKeys(o);
  const tp = o.TelePeriod;
  // TelePeriod: 0 (off) or 10..3600 seconds (Commands: TelePeriod).
  const telePeriodS = typeof tp === 'number' && Number.isInteger(tp) && (tp === 0 || (tp >= 10 && tp <= 3600)) ? tp : null;
  return { powers, invalidPowers: invalid, telePeriodS };
}

/** Command topic for relay `relayNo`: POWER for a device that reports one unindexed relay, else POWER<x>. */
export function tasmotaPowerTopic(topic: string, relayNo: number, indexed: boolean | null): string {
  return indexed === false && relayNo === 1 ? `cmnd/${topic}/POWER` : `cmnd/${topic}/POWER${relayNo}`;
}

/** Queries sent when a Tasmota device is first seen, comes online, or is refreshed. */
export const tasmotaQueries = (topic: string): { topic: string; payload: string }[] => [
  { topic: `cmnd/${topic}/TelePeriod`, payload: '' }, // reply {"TelePeriod":n} and publish STATE + SENSOR now
  { topic: `cmnd/${topic}/Status`, payload: '5' },    // network: IP address, MAC
  { topic: `cmnd/${topic}/Status`, payload: '2' },    // firmware version
];

/** Topics a Tasmota device may publish retained (LWT always; others with the *Retain options). */
export const tasmotaRetainedTopics = (topic: string, relayNos: number[]): string[] => [
  `tele/${topic}/LWT`, `tele/${topic}/STATE`, `tele/${topic}/SENSOR`,
  `tele/${topic}/INFO1`, `tele/${topic}/INFO2`, `tele/${topic}/INFO3`,
  `stat/${topic}/RESULT`, `stat/${topic}/POWER`, ...relayNos.map((n) => `stat/${topic}/POWER${n}`),
  `stat/${topic}/STATUS2`, `stat/${topic}/STATUS5`,
];

/** Offline/stale window for a Tasmota device: 2.5 telemetry periods (at least `minMs`). */
export function tasmotaWindowMs(telePeriodS: number | null, minMs: number): number | null {
  const p = telePeriodS ?? DEFAULT_TELE_PERIOD_S;
  if (p === 0) return null; // telemetry switched off: rely on the LWT alone
  return Math.max(minMs, Math.round(p * 2500));
}
