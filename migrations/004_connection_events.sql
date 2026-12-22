-- Device online/offline history. One row each time a device's status (as the dashboard shows it)
-- changes. Names are copied in, as in relay_events, so reports stay correct after renames/deletion.
CREATE TABLE connection_events (
  id            INTEGER PRIMARY KEY,
  device_pk     INTEGER NOT NULL REFERENCES devices(id),
  status        TEXT    NOT NULL CHECK (status IN ('online', 'offline')),
  -- offline: 'lwt' = the broker published the device's Last Will (connection lost);
  --          'timeout' = no message within the device's reporting window. online: NULL.
  reason        TEXT    CHECK (reason IN ('lwt', 'timeout')),
  occurred_at   INTEGER NOT NULL,   -- UTC ms: LWT receive time, timeout expiry, or first live message
  recorded_at   INTEGER NOT NULL,   -- when the portal wrote the row
  last_seen_at  INTEGER,            -- offline: the device's last live message
  offline_ms    INTEGER,            -- online: how long it had been offline
  device_name   TEXT,
  location      TEXT
);
CREATE INDEX connection_events_time ON connection_events (occurred_at);
CREATE INDEX connection_events_device ON connection_events (device_pk, occurred_at);

-- Last status recorded for each device (NULL = not known yet: the first status is taken silently).
ALTER TABLE devices ADD COLUMN conn_status TEXT CHECK (conn_status IN ('online', 'offline'));
ALTER TABLE devices ADD COLUMN conn_changed_at INTEGER;
