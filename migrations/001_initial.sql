-- Initial schema for the lighting automation portal.
-- All timestamps are Unix epoch milliseconds (UTC) as recorded by the portal server.

-- Enrolled controllers. A row is created the first time a valid status/telemetry message
-- arrives for a Device ID. Deleting a device from the portal sets deleted_at (soft delete) so
-- its relay rows and event history are kept for reporting.
CREATE TABLE devices (
  id                INTEGER PRIMARY KEY,
  device_id         TEXT    NOT NULL UNIQUE,      -- <id> in the MQTT topics
  name              TEXT,                         -- heartbeat "name" (shown as the panel name)
  location          TEXT,                         -- heartbeat "location" (diagram block)
  mac               TEXT,
  fw                TEXT,
  ip                TEXT,
  rssi              INTEGER,
  uptime_s          INTEGER,
  device_time       TEXT,                         -- heartbeat "time" (device local time string)
  modules_online    TEXT,                         -- JSON array of booleans (heartbeat "modules")
  modules_enabled   TEXT,                         -- JSON array of booleans (heartbeat "modEn")
  ap_active         INTEGER,
  lwt               TEXT CHECK (lwt IN ('Online', 'Offline')),
  lwt_at            INTEGER,
  last_seen_at      INTEGER,                      -- last LIVE (non-retained) message; NULL = none yet
  last_heartbeat_at INTEGER,
  enrolled_at       INTEGER NOT NULL,
  deleted_at        INTEGER
);

-- One row per relay channel (1..32) of a device.
CREATE TABLE relays (
  device_pk        INTEGER NOT NULL REFERENCES devices(id),
  relay_no         INTEGER NOT NULL CHECK (relay_no BETWEEN 1 AND 32),
  name             TEXT    NOT NULL DEFAULT '',
  state            INTEGER CHECK (state IN (0, 1)),   -- NULL = not known yet
  state_changed_at INTEGER,
  PRIMARY KEY (device_pk, relay_no)
);

CREATE TABLE users (
  id            INTEGER PRIMARY KEY,
  username      TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT    NOT NULL,
  role          TEXT    NOT NULL CHECK (role IN ('admin', 'user')),
  created_at    INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash   TEXT    PRIMARY KEY,              -- SHA-256 of the cookie token
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);

-- Relay commands the portal published (cmnd/<id>/relay/<n>). Used to attribute the
-- device's confirmation to the portal and to the user who asked for it.
CREATE TABLE commands (
  id               INTEGER PRIMARY KEY,
  device_pk        INTEGER NOT NULL REFERENCES devices(id),
  relay_no         INTEGER NOT NULL,
  requested_state  INTEGER NOT NULL CHECK (requested_state IN (0, 1)),
  user_id          INTEGER REFERENCES users(id) ON DELETE SET NULL,
  username         TEXT,
  sent_at          INTEGER NOT NULL,
  matched_event_id INTEGER REFERENCES relay_events(id)
);
CREATE INDEX commands_pending ON commands (device_pk, relay_no, sent_at);

-- Relay state history. One row per actual state change (plus one "baseline" row when a relay's
-- state is first learnt). Names are copied in so reports stay correct after renames/deletion.
CREATE TABLE relay_events (
  id            INTEGER PRIMARY KEY,
  device_pk     INTEGER NOT NULL REFERENCES devices(id),
  relay_no      INTEGER NOT NULL,
  state         INTEGER NOT NULL CHECK (state IN (0, 1)),
  occurred_at   INTEGER NOT NULL,                 -- portal receive time (UTC ms)
  origin        TEXT    NOT NULL CHECK (origin IN ('device', 'portal')),
  device_source TEXT,                             -- firmware source: web|mqtt|schedule|restore|modbus|button
  detected_via  TEXT    NOT NULL CHECK (detected_via IN ('event', 'stat', 'heartbeat')),
  is_baseline   INTEGER NOT NULL DEFAULT 0,
  device_time   TEXT,                             -- firmware "time" string, as reported
  user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  username      TEXT,
  relay_name    TEXT,
  device_name   TEXT,
  location      TEXT
);
CREATE INDEX relay_events_time ON relay_events (occurred_at);
CREATE INDEX relay_events_relay ON relay_events (device_pk, relay_no, occurred_at);
