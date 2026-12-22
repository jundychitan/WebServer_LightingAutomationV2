/** Server-side access to the energy reading definitions in public/meter.js (shared with the browser). */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PUBLIC_DIR } from './relayMatch.js';

export type MeterReadings = Record<string, number>;

interface MeterModule {
  METER_FIELDS: Record<string, [string, string, number, number, number]>;
  METER_ORDER: string[];
  validateEnergy(energy: unknown): { readings: MeterReadings; rejected: string[] };
  formatReading(key: string, value: number): string;
}

const mod = (await import(pathToFileURL(resolve(PUBLIC_DIR, 'meter.js')).href)) as MeterModule;

export const { METER_FIELDS, METER_ORDER, validateEnergy, formatReading } = mod;
