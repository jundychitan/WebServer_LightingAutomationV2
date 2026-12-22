import pino from 'pino';
import { loadConfig } from './config.js';
import { openDb, migrate } from './db/index.js';
import { AuthService } from './auth.js';
import { Bus } from './bus.js';
import { CommandService } from './commands.js';
import { DeviceStore } from './devices.js';
import { HistoryStore } from './history.js';
import { Ingestor } from './ingest.js';
import { MqttService } from './mqttService.js';
import { TimeBroadcaster } from './timeSync.js';
import { TasmotaQueries } from './tasmotaQueries.js';
import { Scheduler, ScheduleStore } from './schedules.js';
import { buildApp, startConnectivityWatcher } from './http/app.js';
import { ConnectionLog } from './connectionLog.js';

const cfg = loadConfig();
const log = pino({ level: cfg.logLevel });

const db = openDb(cfg.dbPath);
const applied = migrate(db);
if (applied.length) log.info({ applied }, 'database migrations applied');

const bus = new Bus();
const devices = new DeviceStore(db, cfg.offlineAfterMs);
const history = new HistoryStore(db);
const auth = new AuthService(db, cfg.sessionTtlMs, log);
// Assigned right after the MQTT service exists (they reference each other).
let timeSync: TimeBroadcaster | null = null;
let tasmota: TasmotaQueries | null = null;
const connectionLog = new ConnectionLog(db, history, bus, log, cfg.offlineAfterMs);
const ingest = new Ingestor(db, devices, history, bus, log, {
  commandMatchWindowMs: cfg.commandMatchWindowMs,
  onTasmotaSeen: (deviceId) => tasmota?.seen(deviceId),
});
const mqtt = new MqttService(
  { url: cfg.mqttUrl, username: cfg.mqttUsername, password: cfg.mqttPassword, clientId: cfg.mqttClientId },
  (topic, payload, retained) => {
    ingest.handle(topic, payload, retained);
    timeSync?.onMessage(topic, payload, retained);
  },
  log,
  (connected) => {
    connectionLog.brokerStatus(connected);
    bus.emit({ type: 'mqtt', connected });
    if (connected) {
      timeSync?.onBrokerConnected();
      tasmota?.onBrokerConnected();
    }
  },
);
tasmota = new TasmotaQueries(mqtt, devices, log);
timeSync = new TimeBroadcaster(mqtt, cfg.timeSyncTopic, cfg.timeSyncIntervalMs, log);
const commands = new CommandService(db, devices, mqtt, bus, log);
if (process.env.TZ && cfg.timeZone !== process.env.TZ.replace(/^:/, '')) {
  log.warn({ TZ: process.env.TZ, using: cfg.timeZone }, 'TZ is not a known timezone; schedules use the zone shown');
}
const schedules = new ScheduleStore(db, devices, bus, log, { timeZone: cfg.timeZone, graceMs: cfg.scheduleGraceMs });
const scheduler = new Scheduler(schedules, commands, log);

const generated = await auth.bootstrap(cfg.initialAdminPassword);
if (generated) {
  log.warn(`No users existed: created user "admin" with password "${generated}". Log in and change it (Account).`);
}

const app = await buildApp({
  auth, devices, history, commands, schedules, bus, logger: log, timeZone: cfg.timeZone, cookieSecure: cfg.cookieSecure,
  mqttConnected: () => mqtt.isConnected(),
});
timeSync.start();
mqtt.start();
scheduler.start();
connectionLog.start();
const stopWatcher = startConnectivityWatcher(devices, bus);
const purge = setInterval(() => auth.purgeExpiredSessions(), 60 * 60_000);

await app.listen({ port: cfg.port, host: cfg.host });

async function shutdown(signal: string) {
  log.info({ signal }, 'shutting down');
  stopWatcher();
  timeSync?.stop();
  tasmota?.stop();
  scheduler.stop();
  connectionLog.stop();
  clearInterval(purge);
  await app.close();
  await mqtt.stop();
  db.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
