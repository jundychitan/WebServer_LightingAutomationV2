-- Tasmota devices (e.g. Nous D3T) next to the ESP32 Modbus relay controllers.
-- Existing rows are controllers, so the default keeps them exactly as they were.

-- 'modbus'  = ESP32 Modbus relay controller (firmware README §5)
-- 'tasmota' = Tasmota firmware, default FullTopic %prefix%/%topic%/ (https://tasmota.github.io/docs/MQTT/)
ALTER TABLE devices ADD COLUMN kind TEXT NOT NULL DEFAULT 'modbus' CHECK (kind IN ('modbus', 'tasmota'));
ALTER TABLE devices ADD COLUMN model TEXT;            -- Tasmota INFO1 "Module"
ALTER TABLE devices ADD COLUMN tele_period_s INTEGER; -- Tasmota TelePeriod, when the device reported it
-- Tasmota relay keys: 0 = the device reports "POWER" (one relay), 1 = "POWER1", "POWER2", ...
ALTER TABLE devices ADD COLUMN power_indexed INTEGER CHECK (power_indexed IN (0, 1));

-- Latest energy readings of a device (Tasmota tele/<topic>/SENSOR "ENERGY" object). Only fields the
-- device actually sent and that passed validation are stored (JSON object field -> number).
CREATE TABLE meter_readings (
  device_pk        INTEGER PRIMARY KEY REFERENCES devices(id),
  readings         TEXT    NOT NULL,   -- JSON, e.g. {"Power":12,"Voltage":231,"Total":3.185}
  total_start_time TEXT,               -- ENERGY "TotalStartTime" as reported
  device_time      TEXT,               -- SENSOR "Time" as reported
  received_at      INTEGER NOT NULL    -- portal receive time (UTC ms)
);
