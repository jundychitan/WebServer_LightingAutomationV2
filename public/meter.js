// Energy readings a Tasmota power-monitoring device publishes in tele/<topic>/SENSOR, "ENERGY" object.
// Shared by the server (validation) and the browser (labels and units), like relay-match.js.
//
// Source: Tasmota docs - devices/Sonoff-Pow-R2 "Telemetry" (field table with units) and
// JSON-Status-Responses "POW". Units of ApparentPower/ReactivePower: VA and var (the Pow R2 table writes
// "W" for both; these are apparent and reactive power). Only fields listed here are used; any other key is
// ignored. A field the device does not send is not shown.

/** key: [label, unit, decimals, min, max]. Values outside [min, max] are rejected as implausible. */
export const METER_FIELDS = {
  Power:         ['Active power',   'W',   1, -1e6, 1e6],
  Voltage:       ['Voltage',        'V',   1, 0, 1000],
  Current:       ['Current',        'A',   3, 0, 1000],
  Factor:        ['Power factor',   '',    2, -1, 1],
  ApparentPower: ['Apparent power', 'VA',  1, 0, 1e6],
  ReactivePower: ['Reactive power', 'var', 1, -1e6, 1e6],
  Today:         ['Energy today',   'kWh', 3, 0, 1e9],
  Yesterday:     ['Energy yesterday', 'kWh', 3, 0, 1e9],
  Total:         ['Energy total',   'kWh', 3, 0, 1e9],
  Period:        ['Energy since last report', 'Wh', 0, 0, 1e9],
};

/** Display order. */
export const METER_ORDER = Object.keys(METER_FIELDS);

/**
 * Validates an ENERGY object. Returns { readings, rejected }: readings holds only known fields with a
 * finite number in range; rejected lists known fields whose value was not acceptable.
 */
export function validateEnergy(energy) {
  const readings = {};
  const rejected = [];
  if (!energy || typeof energy !== 'object' || Array.isArray(energy)) return { readings, rejected };
  for (const key of METER_ORDER) {
    if (!(key in energy)) continue;
    const v = energy[key];
    const [, , , min, max] = METER_FIELDS[key];
    if (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max) readings[key] = v;
    else rejected.push(key);
  }
  return { readings, rejected };
}

/** "231.0 V" style text for one reading. */
export function formatReading(key, value) {
  const f = METER_FIELDS[key];
  if (!f || typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const [, unit, decimals] = f;
  const n = value.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return unit ? `${n} ${unit}` : n;
}
