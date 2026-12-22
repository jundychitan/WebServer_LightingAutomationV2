-- Server-run schedules for Tasmota relays (Tasmota devices have no reliable clock, so the portal runs them).
-- Times are local wall-clock times in the server's timezone (TZ), see src/scheduleTime.ts.
CREATE TABLE schedules (
  id              INTEGER PRIMARY KEY,
  device_pk       INTEGER NOT NULL REFERENCES devices(id),
  relay_no        INTEGER NOT NULL CHECK (relay_no BETWEEN 1 AND 32),
  action          TEXT    NOT NULL CHECK (action IN ('ON', 'OFF')),
  minute_of_day   INTEGER NOT NULL CHECK (minute_of_day BETWEEN 0 AND 1439),
  days            INTEGER NOT NULL CHECK (days BETWEEN 1 AND 127), -- bit 0 = Monday ... bit 6 = Sunday
  label           TEXT,
  enabled         INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  -- Occurrences at or before this instant (UTC ms) never run: set on create, on enable and when the timing or
  -- target changes, so saving a schedule never fires an occurrence that is already past.
  active_since    INTEGER NOT NULL,
  created_by      TEXT,
  created_at      INTEGER NOT NULL,
  updated_by      TEXT,
  updated_at      INTEGER NOT NULL,
  -- The latest occurrence that was handled (claimed before publishing): it is never handled again,
  -- including after a restart.
  last_due_at     INTEGER,
  last_status     TEXT CHECK (last_status IN ('sending', 'sent', 'failed', 'missed')),
  last_run_at     INTEGER,
  last_error      TEXT,
  last_command_id INTEGER REFERENCES commands(id) ON DELETE SET NULL,
  -- An occurrence still being retried (device offline, broker disconnected), and why.
  retry_due_at    INTEGER,
  retry_error     TEXT
);
CREATE INDEX schedules_device ON schedules(device_pk);
