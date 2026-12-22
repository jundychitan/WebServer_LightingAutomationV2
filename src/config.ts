/** Runtime configuration from environment variables (see .env.example). */
export interface Config {
  port: number;
  host: string;
  dbPath: string;
  mqttUrl: string;
  mqttUsername?: string;
  mqttPassword?: string;
  mqttClientId: string;
  /** A device with no live message for this long is shown as offline (heartbeat is every 10 s). */
  offlineAfterMs: number;
  /** A device confirmation this soon after a portal command is attributed to the portal. */
  commandMatchWindowMs: number;
  /** Sliding session idle timeout. */
  sessionTtlMs: number;
  cookieSecure: boolean;
  initialAdminPassword?: string;
  logLevel: string;
  /** Shared server-time topic the controllers listen on; '' = do not broadcast. */
  timeSyncTopic: string;
  timeSyncIntervalMs: number;
  /** IANA timezone of the server (TZ), used for schedules. */
  timeZone: string;
  /** A scheduled run up to this late is still sent (and retried); later it is recorded as missed. */
  scheduleGraceMs: number;
}

function int(name: string, def: number, min = 0): number {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new Error(`${name} must be an integer >= ${min}, got "${v}"`);
  return n;
}

export function loadConfig(env = process.env): Config {
  return {
    port: int('PORT', 8080, 1),
    host: env.HOST || '0.0.0.0',
    dbPath: env.DB_PATH || 'data/portal.db',
    mqttUrl: env.MQTT_URL || 'mqtt://localhost:1883',
    mqttUsername: env.MQTT_USERNAME || undefined,
    mqttPassword: env.MQTT_PASSWORD || undefined,
    mqttClientId: env.MQTT_CLIENT_ID || `lighting-portal-${Math.random().toString(16).slice(2, 8)}`,
    offlineAfterMs: int('OFFLINE_AFTER_S', 35, 11) * 1000,
    commandMatchWindowMs: int('COMMAND_MATCH_WINDOW_S', 15, 1) * 1000,
    sessionTtlMs: int('SESSION_TTL_MIN', 30, 1) * 60_000,
    cookieSecure: env.COOKIE_SECURE === 'true',
    initialAdminPassword: env.INITIAL_ADMIN_PASSWORD || undefined,
    logLevel: env.LOG_LEVEL || 'info',
    // Unset = the firmware default topic; set to an empty value to turn the broadcast off.
    timeSyncTopic: (env.TIME_SYNC_TOPIC ?? 'server_data/timeSync').trim(),
    timeSyncIntervalMs: int('TIME_SYNC_INTERVAL_S', 300, 10) * 1000,
    // The process timezone (TZ, as set by the installer's --tz), the same one the time broadcast uses.
    timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    scheduleGraceMs: int('SCHEDULE_GRACE_S', 300, 0) * 1000,
  };
}
