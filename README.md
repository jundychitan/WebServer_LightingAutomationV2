# Lighting Automation Portal

A web portal to monitor and switch the lighting relays of the **ESP32 Modbus relay controllers**
([`modbus_relayV2`](https://github.com/jundychitan/modbus_relayV2), firmware README §5 "MQTT API").
It talks to the controllers only over MQTT, exactly as that firmware documents it. It also supports
**Tasmota** switches with energy monitoring, such as the **Nous D3T** DIN-rail meter switch
(see [Tasmota devices](#tasmota-devices-nous-d3t)).

* **Auto-enrollment:** a controller appears the first time the portal receives a valid status or telemetry message from it. It stays listed while it is offline.
* **Single-line diagram:** one block per physical **location**, a panel per controller (**panel name**), and every relay with its name and state. Relays can be switched ON/OFF.
* **Relay pages:** a panel with more than 8 relays lists them in pages (‹ 1 2 3 4 ›, "Relays 9–16 of 32"). **Per page**
  (8, 16, 32 or All) is chosen per panel and remembered in that browser. While a search is active, the pages cover only
  the matching relays, and changing the search goes back to page 1, so a match is never hidden on another page.
* **Find a relay (drill-down):** pick a **Location**, then a **Device** (the list only shows panels in that location; picking a device first also selects its location), then type a **Relay** name or number (suggestions list the relays in scope). **Match** sets how the relay text is compared:
  * **Whole word** (default): each word you type must be a complete word of the relay name, or the relay number. `3` finds "Circuit 3" and relay 3, not "Circuit 13"; `lobby` finds "Lobby Lights", not "Lobbyist".
  * **Any part of word**: each word may be part of a word or of the relay number. `lob` finds "Lobby Lights"; `3` also finds relays 13, 23 and 30–32.

  Several words must all match (`lobby lights`), in any order and any case. Press `/` to jump to the relay box, Enter to focus the first matching switch, Esc to clear the relay text, and **Clear** to reset the location, device and relay. The filter is remembered for the browser tab.
* **Server clock:** the top bar shows the server's time and timezone (e.g. *Tue 19:45:12 Asia/Manila*) on every page.
  It is the clock schedules run on, shown in the server's timezone even if the browser is elsewhere, and corrected for
  any difference between the browser's clock and the server's (hover it to see that difference).
* **Theme:** choose **Auto** (follow the device's light/dark setting), **Light** or **Dark** from the Theme menu in the top bar or on the sign-in page. The choice is saved in that browser on that device, so it stays after logging out or restarting; other devices keep their own setting.
* **Device web UI:** each panel has a **Device web UI ↗** link to the controller's own configuration pages at `http://<ip>/`, using the IP address from its last heartbeat. The link is hidden while the device reports no IP. It opens from a browser that can reach the controller's network, and the controller asks for its own login.
* **History:** every relay state change, with device, relay, state, time and origin (portal vs device), and every time a device **goes offline or comes back online** (with the reason and how long it was offline). It uses the same **Location → Device → Relay** finder and **Match** setting as the dashboard, plus **Show** (all events, relay changes, or online/offline), origin, date range and initial-state filters. The menus list what has been recorded, including deleted devices and earlier names and locations; Location is the one recorded with each event. Results update as you type, and paging and **Export CSV** cover exactly the filtered events.
* **Energy readings** of Tasmota devices (power, voltage, current, power factor, energy today/yesterday/total…) on
  their panel, behind an **Energy** button, with units, only for the values the device reports. Old readings are marked stale, never shown as current.
* **Schedules for Tasmota relays**, run by the server (Tasmota devices have no reliable clock): switch a relay ON or
  OFF at a time on chosen weekdays, with the last result of each schedule (see [Schedules](#schedules-tasmota)).
* **Device deletion** for controllers that were removed. History is kept.
* **Login** with two roles (Admin / User).
* **Server time broadcast** on the controllers' shared time topic, so their clocks (and schedules) stay correct.

## Deploying on a server

On Debian/Ubuntu, one command installs the portal as a hardened systemd service with daily backups. It can also
set up a Mosquitto broker with logins and ACLs, and nginx:

```bash
sudo ./deploy/install.sh --with-mosquitto --with-nginx --tz Asia/Manila
```

If a Mosquitto broker is already running, connect to it instead of using `--with-mosquitto`:
`sudo ./deploy/install.sh --with-nginx --mqtt-url mqtt://127.0.0.1:1883 --mqtt-user lighting-portal --mqtt-password '…'`
(the portal's broker login and ACL are described in the guide).

If port 80 is already used by another web server, add `--http-port 8081` (or any free port). The installer checks
the ports first, and never changes an existing web server or broker.

See **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)** for options, connecting the controllers, HTTPS, backups, upgrades
(with automatic rollback) and uninstalling.

## Quick start (development)

Requirements: Node.js 20+ and an MQTT broker (e.g. Mosquitto) that the controllers use.

```bash
npm install
```
```bash
cp .env.example .env    # set MQTT_URL, INITIAL_ADMIN_PASSWORD, ...
```
```bash
npm run build && npm start
```

Open `http://<server>:8080` and log in as `admin`, with `INITIAL_ADMIN_PASSWORD`. If that was empty, a random password
is printed once in the log. Change it on the **Account** page.

Development (auto-reload): `npm run dev`. Database migrations run automatically on start (`npm run migrate` runs them alone).

### Try it without hardware

```bash
npm run broker   # throwaway MQTT broker on :1883 (development only)
```
```bash
MQTT_URL=mqtt://localhost:1883 INITIAL_ADMIN_PASSWORD=admin12345 npm run dev
```
```bash
npm run sim -- --id relay-a1b2c3 --name "DB-1 Lighting" --location "Level 1" --boards 1,1,0,0
```

`tools/sim-device.ts` behaves like the firmware on MQTT: LWT, retained `stat/<id>/relay/<n>`, `stat/<id>/event`,
10 s heartbeat, and it obeys `cmnd/<id>/relay/<n>` and `cmnd/<id>/state`.

A simulated Tasmota meter switch (documented Tasmota messages only; `--relays 2` reports `POWER1`/`POWER2`):

```bash
npm run sim:tasmota -- --topic tasmota_D3T001 --tele 30 --load 60
```

## Configuration

All settings are environment variables. See [`.env.example`](.env.example).

| Variable | Default | Meaning |
|---|---|---|
| `PORT`, `HOST` | `8080`, `0.0.0.0` | HTTP listener |
| `DB_PATH` | `data/portal.db` | SQLite database file |
| `MQTT_URL` | `mqtt://localhost:1883` | Broker (`mqtts://` for TLS) |
| `MQTT_USERNAME`, `MQTT_PASSWORD` | – | Broker credentials |
| `MQTT_CLIENT_ID` | random | Must be unique on the broker |
| `OFFLINE_AFTER_S` | `35` | Device shown offline after this long without a live message |
| `COMMAND_MATCH_WINDOW_S` | `15` | A confirmation this soon after a portal command is credited to the portal |
| `SESSION_TTL_MIN` | `30` | Sliding login idle timeout |
| `COOKIE_SECURE` | `false` | Set `true` when served over HTTPS |
| `INITIAL_ADMIN_PASSWORD` | – | Password of the first `admin` user (only used when there are no users) |
| `TIME_SYNC_TOPIC` | `server_data/timeSync` | Server time broadcast topic. Set it empty to turn the broadcast off. |
| `TIME_SYNC_INTERVAL_S` | `300` | Broadcast interval (minimum 10) |
| `TZ` | system | Server timezone (IANA name, e.g. `Asia/Manila`): the offset in the time broadcast, and the time of day of every schedule |
| `SCHEDULE_GRACE_S` | `300` | A scheduled run up to this late is still sent (and retried while the device is offline or the broker is disconnected); later it is recorded as missed or failed |

Locked out? `npm run user:add -- <username> <password> admin` (development) or `sudo lighting-portal user-add <username> <password> admin` (installed server) creates a user, or resets an existing user's password and role.

## How the MQTT protocol is used

Only the topics documented in the firmware README are used. `<id>` is the controller's Device ID.

| Topic | Portal use |
|---|---|
| `tele/<id>/heartbeat` (every 10 s) | Enrolls the device. Updates the panel name (`name`), location (`location`), IP, RSSI, fw, relay names (`names[]`), installed boards (`modEn[]`), board status (`modules[]`) and relay states (`relays` bitmask). |
| `tele/<id>/LWT` `Online`/`Offline` | Connectivity |
| `stat/<id>/relay/<n>` `ON`/`OFF` (retained) | Relay state |
| `stat/<id>/event` | Relay change with the firmware `source` (`web`, `mqtt`, `schedule`, `restore`, `modbus`, `button`) |
| → `cmnd/<id>/relay/<n>` `ON`/`OFF` | Switching from the dashboard (QoS 1, not retained) |
| → `cmnd/<id>/state` | *Refresh* button: the device republishes its relay states |
| → `server_data/timeSync` `{"time":"2026-12-20T16:31:18+08:00"}` | Server time broadcast (see below) |

**Not used:** `cmnd/<id>/relay/all`, `cmnd/<id>/time` and `stat/<id>/time`.

### Server time broadcast

The portal publishes the server's local time, with its UTC offset, on the shared time topic (firmware README §6).
It does this when it connects to the broker, every `TIME_SYNC_INTERVAL_S` seconds, and about 2 s after any controller
comes online (a live LWT `Online`), so a rebooted controller gets its clock set quickly. The message is **not
retained**: a retained copy would hand an old time to every controller that reconnects. Each controller applies the time
only when its clock is off by more than 5 s, and must have the same topic in Config → Time (the default matches).
The server's clock should be NTP-synced, and `TZ` should be set if the host does not run in local time.

### Mapping to the diagram

* **Diagram block = `location`** from the heartbeat. Devices without a location go into "Unassigned location".
* **Panel name = `name`** from the heartbeat (Config → Device Name on the controller). If that is blank, the Device ID is used.
* **Relays shown** = those on boards enabled in the controller's Config (`modEn`). A board the device reports as not responding (`modules[]`) is flagged, and its relays can't be switched.

### Connectivity

A device is **Online** when its LWT is not `Offline` and a *live* message arrived within `OFFLINE_AFTER_S`.
Retained messages replayed by the broker never count as a sign of life. While offline, a panel has a dashed outline
and a square "Offline" badge with the reason. Its relays show their last known state and cannot be switched.

### Relay switching

The dashboard publishes `cmnd/<id>/relay/<n>`. The relay is **not** shown as switched until the device confirms
(the firmware confirms only after the relay board acknowledged the Modbus write). The switch shows "…" while
waiting, and a warning appears if no confirmation arrives within 10 s. Commands are refused (with a message) when the device
or its relay board is offline, or the portal is not connected to the broker.

## Tasmota devices (Nous D3T)

The portal supports devices running **Tasmota** firmware with MQTT enabled, such as the Nous D3T ("Nous DIN Smart
Switch 25A DIN Relay (D3T)": ESP32, Tasmota pre-installed, a BL0942 energy-monitoring chip and a bistable relay,
according to its [Tasmota template](https://templates.blakadder.com/nous_D3T.html)). Everything below comes from the
Tasmota documentation ([MQTT](https://tasmota.github.io/docs/MQTT/), [Commands](https://tasmota.github.io/docs/Commands/),
[Power monitoring](https://tasmota.github.io/docs/Power-Monitoring-Calibration/)); `src/tasmota.ts` lists the sources
for each message. No D3T was available for testing: the portal was tested against the documented payloads and a
simulator (`tools/sim-tasmota.ts`).

### Device settings

Set these on the device's own web page (**Configuration → Configure MQTT**) or its **Console**:

| Setting | Value | Why |
|---|---|---|
| MQTT **Host / Port** | The broker the portal uses, `1883` | |
| MQTT **User / Password** | With `--with-mosquitto`: user `relay` and its password (`/etc/lighting-portal/credentials.txt`) | The `relay` login may publish `tele/#`, `stat/#` and receive `cmnd/#`, which is what Tasmota needs |
| **Topic** | Unique per device. The default `tasmota_XXXXXX` (last 6 MAC digits) is fine | It is the device's ID in the portal. Letters, digits, `_` and `-` only |
| **Full Topic** | `%prefix%/%topic%/` (the default) | The portal only understands the default layout `tele/<topic>/…`, `stat/<topic>/…`, `cmnd/<topic>/…` |
| `StateText1`/`StateText2` | `OFF`/`ON` (the defaults) | Other texts are not guessed at; such relay states are ignored |
| `SetOption4` | `0` (the default) | Command replies on `stat/<topic>/RESULT` (the portal also reads `stat/<topic>/POWER`) |
| `TelePeriod` | `60` recommended (default `300`, range 10–3600) | How often the device sends STATE and SENSOR. The portal marks the device offline, and its readings stale, after 2.5 periods without one |
| `PowerRetain` | `0` (the default) | A retained power state would be replayed as old news; the portal asks the device for its state instead |
| `PowerDelta` | optional, e.g. `110` (=10 W) | Sends readings immediately when the power changes by that much, between TelePeriods |

Example in the Console: `Backlog TelePeriod 60; SetOption4 0; PowerRetain 0`.

Do not set `TelePeriod 0`: the device then sends no readings, and the portal can only rely on its LWT for
online/offline (readings are shown as stale).

### What the portal does with it

| Topic | Portal use |
|---|---|
| `tele/<topic>/LWT` `Online`/`Offline` | Connectivity (same topic as the controllers; an LWT alone does not enroll a device) |
| `tele/<topic>/STATE` | Enrolls it as a Tasmota device. Relay states (`POWER`, or `POWER1`…`POWER32`), uptime, Wi-Fi signal (`Wifi.Signal`, dBm) |
| `tele/<topic>/SENSOR` | Energy readings from `ENERGY` (only fields that are numbers in a plausible range; others are logged and ignored) |
| `stat/<topic>/RESULT`, `stat/<topic>/POWER[n]` | Relay state changes, and the `TelePeriod` reply |
| `tele/<topic>/INFO1`, `INFO2`, `stat/<topic>/STATUS2`, `STATUS5` | Module, firmware version, IP and MAC address |
| → `cmnd/<topic>/POWER` (or `POWER<n>`) `ON`/`OFF` | Switching from the dashboard. A device that reports `POWER` gets `POWER`; one that reports `POWER1`… gets `POWER<n>` |
| → `cmnd/<topic>/TelePeriod` (empty), `cmnd/<topic>/Status` `5` and `2` | Sent when the device is first seen, comes online, when the portal connects to the broker, and by *Refresh*. The empty `TelePeriod` makes the device send STATE and SENSOR at once and reports its period |

* **Relays shown** are the ones the device reports. Whether the D3T's two-pin bistable relay appears as one channel
  (`POWER`) or two depends on its template and `SetOption152`; the portal shows whatever the device reports.
* **Panel name, location and relay names:** Tasmota reports none of these, so an **admin** sets them with **Edit…**
  on the panel. Until then the panel is named after its Topic, sits in "Unassigned location", and its relays are
  "Relay 1", "Relay 2"… (clearing a name goes back to that). Relay names are used on the dashboard, in search,
  on the Schedules page and for History events recorded from then on; earlier History events keep the name they had.
  The names are stored in the portal only, not on the device, and device messages never overwrite them.
* **Energy readings** are hidden until you press **Energy** on the panel (**Hide energy** closes them again). The button
  appears once the device has sent readings. The choice is kept while the page is open, and resets to hidden on reload.
  The readings shown (only those present in the latest SENSOR message): Active power (W), Voltage (V),
  Current (A), Power factor, Apparent power (VA), Reactive power (var), Energy today / yesterday / total (kWh), and
  Energy since last report (Wh). Hovering *Energy total* shows when counting started (`TotalStartTime`).
  Only the latest readings are kept (no meter history). Readings in a **retained** SENSOR message are not
  stored, because they could be arbitrarily old.
* **Stale readings:** when no SENSOR arrives within 2.5 TelePeriods, or the device is offline, the readings are dimmed
  and labelled "Stale: last reading … ago". A malformed SENSOR message never replaces good readings.
* **Device web UI** links to `http://<ip>/` from INFO2/Status 5.
* **History** records Tasmota relay changes like the controllers'. A change made from the portal is credited to the
  user; one made at the device (button, its own web page, its timers or rules) is a device action. Tasmota does not
  report the source, so the detail reads "source not reported".
* **Deleting** an offline Tasmota device clears its retained `LWT`, `STATE`, `SENSOR`, `INFO1-3`, `RESULT`, `POWER[n]`
  and `STATUS2/5` messages.
* Not shown: the D3T's temperature sensor (its Tasmota message key is not documented for this device), frequency,
  and any other sensors.

## Schedules (Tasmota)

Tasmota devices cannot be trusted to keep time, so their schedules run on the server. When a schedule is due, the
server sends exactly the command the dashboard switch sends: `cmnd/<topic>/POWER` (or `POWER<n>`) `ON`/`OFF`,
QoS 1, not retained. Nothing is stored on the device (no Tasmota `Timer` commands are used). The relay controllers
keep running their own firmware schedules and cannot be scheduled here.

* **Schedules** page: every user can see the schedules, their next run and the last result. **Admins** create, edit,
  enable/disable and delete them. Each Tasmota panel on the dashboard has a **Schedules** link to its schedules.
* A schedule is: device, relay, action (ON or OFF), time of day (HH:MM), days of the week (at least one), an optional
  label, and enabled/disabled. To switch on in the evening and off in the morning, make two schedules.
* **Timezone:** times are the server's wall-clock time, in the timezone of the portal process (`TZ`, set by the
  installer's `--tz`), the same one the controllers' time broadcast uses. The Schedules page shows it (e.g.
  *Asia/Manila (UTC+08:00)*) and shows every time in it, whatever the browser's timezone. It is not changed in the
  UI: change `TZ` in `portal.env` and restart. Schedules keep their wall-clock time when `TZ` changes.
  Daylight saving: a time skipped by a spring-forward runs right after the change (02:30 → 03:30); a time repeated by
  a fall-back runs once, the first time.
* **Saving** a schedule (new, re-enabled, or with a changed time, days, action or relay) never runs an occurrence that is
  already past: it first runs at its next occurrence. Changing only the label keeps it as it was.

### When a run is due

| Situation | What happens | Last result shown |
|---|---|---|
| Device online, broker connected | The command is published at the due time (within about a second) | **Sent** once the broker accepted it (QoS 1); **Done** once the device confirms the relay changed. If the relay already was in that state, the device has nothing to confirm: *Sent; the device reports ON*. |
| Device offline, or portal disconnected from the broker | Retried every second for up to `SCHEDULE_GRACE_S` (5 min) | *Waiting to send … retrying until 18:05*, then **Sent** (with "sent N min late"), or **Failed** when the time is up |
| Device deleted, or no longer reports that relay | Not sent | **Failed** at once. The schedule is kept, and runs again if the device comes back. |
| The server was not running at the due time | Up to `SCHEDULE_GRACE_S` late: sent at startup. Later: **not sent** | **Missed**, for the latest missed occurrence only (earlier ones while it was down are not listed) |

* **No duplicates:** each occurrence is claimed in the database right before its command is published, and is never
  handled twice, including after a restart, a second scheduler tick or the server clock stepping back. If the server
  stops in the very moment of publishing, that run is shown as **Failed** (*may or may not have been delivered*) and
  is not repeated: switching lights twice is worse than once too few, and the next occurrence runs normally.
* **Missed runs are not caught up** after a longer outage: a relay can be left in the wrong state until its next
  scheduled run or a manual switch. The **Missed** result shows which schedules were affected.
* A scheduled change appears in **History** as a *Portal* action by "Schedule #<id> (label)", once the device confirms it.
* **Logs.** Every scheduled-run line names the schedule and the device: `scheduleId`, `label`, `deviceId` (the Tasmota
  topic, e.g. `tasmota_D3T001`), `devicePk` (the portal's internal number), `relay`, `relayName`, `action`, and the
  due time as `dueAt` (UTC) and `dueLocal` (server time with its offset, e.g. `2026-12-22T18:00:00+08:00`).

  | Message | Level | When | Extra fields |
  |---|---|---|---|
  | `scheduled command sent` | info | The broker accepted the command | `commandId`, `lateMs` |
  | `scheduled command not sent yet; retrying` | warn | Device offline or broker disconnected at the due time. Logged once per run (again only if the reason changes), not on every retry | `reason` (`device_offline`, `mqtt_disconnected`, `publish_failed`), `error`, `retryUntil` |
  | `scheduled command failed` | warn | Gave up after `SCHEDULE_GRACE_S` of retries (`afterRetries: true`), or could not be sent at all, e.g. a deleted device (`afterRetries: false`) | `error`, `reason` |
  | `scheduled run missed` | warn | The server was not running at the due time (more than `SCHEDULE_GRACE_S` ago) | `error` |

  Example, device offline at 18:00 and still offline at 18:05:

  ```
  {"level":40,"scheduleId":2,"label":"Night","deviceId":"tasmota_D3T001","devicePk":1,"relay":1,"relayName":"Corridor","action":"OFF","dueAt":"2026-12-22T10:00:00.000Z","dueLocal":"2026-12-22T18:00:00+08:00","reason":"device_offline","error":"The device is offline; the command would not be delivered","retryUntil":"2026-12-22T18:05:00+08:00","msg":"scheduled command not sent yet; retrying"}
  {"level":40,"scheduleId":2,"label":"Night","deviceId":"tasmota_D3T001","devicePk":1,"relay":1,"relayName":"Corridor","action":"OFF","dueAt":"2026-12-22T10:00:00.000Z","dueLocal":"2026-12-22T18:00:00+08:00","error":"Not sent: The device is offline; the command would not be delivered (gave up 5 min after the scheduled time)","afterRetries":true,"msg":"scheduled command failed"}
  ```

  Changes to schedules are logged as `schedule created`, `schedule changed` and `schedule deleted`, with the same
  schedule and device fields and the `user`.

## Event history

Table `relay_events`, one row per **actual** state change:

| Column | |
|---|---|
| `device_pk`, `relay_no` | Affected device and relay. `device_name`, `location` and `relay_name` are also copied in, so reports stay correct after renames or deletion. |
| `state` | Resulting state (1 = ON) |
| `occurred_at` | When the portal received it (UTC, epoch ms). `device_time` keeps the firmware's local-time string as reported. The firmware sends no timezone, and may send `not set`. |
| `origin` | `portal` = confirmed command sent from this web UI (with `user_id`/`username`). `device` = anything else. |
| `device_source` | Firmware source, when reported |
| `detected_via` | `event`, `stat` or `heartbeat`: which message revealed the change |
| `is_baseline` | 1 = first known state of a relay at enrollment, not a change. Hidden in History unless "Include initial states" is ticked. |

**Origin.** Commands from the portal reach the device over MQTT, so the firmware reports them as source `mqtt`.
The portal logs each command it sends (`commands` table). A change with source `mqtt` (or no source yet) that matches
a portal command for the same relay and state within `COMMAND_MATCH_WINDOW_S` is recorded as `portal`, and the
command is linked to it. Everything else is `device`: schedules, the device's own web page (`web`), the button,
power-up restore, changes found at the relay board (`modbus`), and MQTT commands from other clients.

**No duplicates.** The firmware sends `stat/<id>/relay/<n>`, then `stat/<id>/event`, for each change. It republishes retained
states on reconnect, and the heartbeat repeats the state every 10 s. A row is written only when the state differs from
the last known state. If the `event` message arrives up to 10 s after the change was first seen via `stat` or the heartbeat,
it adds its source to that row instead of creating a second one. QoS 1 redeliveries are ignored.

**Missed messages.** The firmware may drop an event under load, and the portal may be down. The heartbeat's `relays`
mask is the device's confirmed state, so a missed change is still recorded (`detected_via = heartbeat`, no source).
Its timestamp is when the portal noticed it.

### Online / offline

Table `connection_events`: one row each time a device's status, as the dashboard shows it (see
[Connectivity](#connectivity)), changes.

| Entry | When | Recorded time | Detail |
|---|---|---|---|
| **Offline**, reason `lwt` | The broker published the device's Last Will `Offline` (its connection dropped) | When the LWT arrived | Last message from the device |
| **Offline**, reason `timeout` | No live message within the device's window: `OFFLINE_AFTER_S` for controllers, 2.5 × TelePeriod for Tasmota | When the window ran out (last message + window) | Last message from the device |
| **Online** | A live message arrived again | That message | How long it was offline |

* The first status of a device (newly enrolled, or already known when this feature was installed) is taken silently.
* The last recorded status is kept on the device row (`conn_status`), so a server restart neither repeats nor loses a
  change. A change that started *and* ended while the server was down is not seen.
* **The portal's own outage is not blamed on devices.** While the portal is disconnected from the broker, and for one
  window after it reconnects, no device is marked offline by timeout. (A Last Will still counts at once.)
* A Tasmota device with `TelePeriod 0` has no window: only its Last Will marks it offline.
* Deleted devices are not watched; a re-enrolled device starts afresh.
* History shows these entries with state **Online**/**Offline** and origin **Connection**. They have no relay, so they
  are hidden while a relay or origin filter is set. **Show** picks all events, relay changes only, or online/offline only.
* Server log: `device went offline` (warn: `deviceId`, `reason`, `at`, `lastSeenAt`) and `device back online` (info:
  `deviceId`, `at`, `offlineS`).

Reports: **History → Export CSV** downloads all events matching the filters (UTC times), or call
`GET /api/history.csv?location=&device=&q=&match=word|part&origin=portal|device&type=relay|connection&from=&to=&baseline=1`
(ISO dates or epoch ms). Online/offline rows have `state` `ONLINE`/`OFFLINE`, empty relay and origin columns, and the
columns `event_type` (`relay`, `online`, `offline`), `offline_reason`, `last_seen_utc` and `offline_seconds`
(added at the end, so existing spreadsheets keep their column positions).

## Deleting a device

Admins can delete a device on its panel (**Delete…**), but only while it is **offline**. An online device would be re-enrolled by
its next heartbeat. Deleting:

* hides the device and its relays from the dashboard (soft delete: `devices.deleted_at` is set);
* **keeps** the device row, its relay rows and every `relay_events` row. History and CSV still include them, marked "deleted";
* clears the device's retained `tele/<id>/LWT` and `stat/<id>/relay/1..32` on the broker (empty retained messages).

If the same Device ID later sends a *live* message, it is re-enrolled into the same record, so its history stays
attached. Stale retained messages alone do not bring a deleted device back. History is never purged by the portal.

## Users and roles

| | Admin | User |
|---|---|---|
| View dashboard and history, export CSV | ✔ | ✔ |
| Switch relays, request refresh | ✔ | ✔ |
| Delete devices | ✔ | ✖ |
| Manage users (add, role, reset password, delete) | ✔ | ✖ |
| Change own password | ✔ | ✔ |

Passwords are hashed with scrypt. Sessions use a random token in an `HttpOnly; SameSite=Strict` cookie, stored hashed
in the database, with a sliding idle timeout. After 5 failed logins, that username is blocked for 30 s.
Cross-origin state-changing requests are refused. The last admin cannot be deleted or demoted.
A password change or reset logs that user out everywhere.
Portal users are separate from the controllers' own web-UI users.

**Deploy behind HTTPS** (a reverse proxy such as nginx or Caddy) and set `COOKIE_SECURE=true`. The SSE endpoint `/api/stream`
needs proxy buffering off (nginx: `proxy_buffering off;`). Restrict the broker with credentials and ACLs. Anyone who
can publish `cmnd/#` on the broker can switch relays without going through the portal.

## HTTP API

All endpoints except `/api/login` and `/api/health` need a session cookie. Errors are `{error, message}` JSON.

| Method & path | |
|---|---|
| `POST /api/login` `{username,password}` / `POST /api/logout` / `GET /api/me` | Session |
| `GET /api/devices`, `GET /api/devices/:id` | Devices with `kind` (`modbus`/`tasmota`), connectivity, relays and, for Tasmota, `meter` `{readings, totalStartTime, deviceTime, receivedAt, stale}` |
| `POST /api/devices/:id/relays/:n` `{state:"ON"\|"OFF"}` | Switch. `202` = sent; the change arrives via the stream when confirmed. |
| `POST /api/devices/:id/refresh` | Publish `cmnd/<id>/state` (Tasmota: the TelePeriod and Status queries) |
| `GET /api/schedules` | Schedules with `nextRunAt`, `last` `{dueAt, at, status: sent\|failed\|missed\|sending, error, confirmed}`, `retry`; and `clock` `{timeZone, utcOffset, now, graceS}` |
| `POST /api/schedules` `{devicePk, relayNo, action:"ON"\|"OFF", time:"HH:MM", days:["mon",…,"sun"], label?, enabled?}` | Admin. Tasmota devices only. `PATCH /api/schedules/:id` takes any of these fields; `DELETE /api/schedules/:id` |
| `PATCH /api/devices/:id` `{name?, location?, relays?: [{relayNo, name}]}` | Admin. Tasmota devices only (controllers report their own). Empty string clears. |
| `DELETE /api/devices/:id` | Admin. Offline devices only. |
| `GET /api/history`, `GET /api/history.csv` | Query: `location` (as recorded) or `unassigned=1`, `device`, `q` (relay name/number text) with `match=word\|part` (default `word`), `relay` (number), `origin`, `type` (`relay` or `connection`), `from`, `to`, `baseline`, `limit`, `before` (the previous page's `nextBefore`) |
| `GET /api/history/options` | Devices, locations and relay names found in the history (for the filter menus) |
| `GET /api/stream` | Server-Sent Events: `device`, `device-removed`, `relay-event`, `mqtt` |
| `POST /api/account/password` `{current,next}` | Own password |
| `GET/POST /api/users`, `PATCH /api/users/:id` `{role}`, `POST /api/users/:id/password`, `DELETE /api/users/:id` | Admin |
| `GET /api/clock` | `{now, timeZone, utcOffset}`: server time for the top-bar clock |
| `GET /api/health` | `{ok, mqtt}` |

## Project layout

| Path | |
|---|---|
| `src/protocol.ts` | Topic and payload parsing (firmware MQTT API) |
| `src/schedules.ts`, `src/scheduleTime.ts` | Server-run schedules (store, runner) and timezone/DST arithmetic |
| `src/tasmota.ts`, `src/tasmotaQueries.ts` | Tasmota topics and payloads (with sources), and the queries sent to new Tasmota devices |
| `public/meter.js` (`src/meter.ts`) | Energy reading labels, units, validation and formatting, shared by server and browser |
| `src/ingest.ts` | Enrollment, state tracking, de-duplication, origin attribution |
| `src/commands.ts` | Relay commands, refresh, device deletion |
| `src/devices.ts`, `src/history.ts` | Queries, DTOs, CSV |
| `src/auth.ts` | Users, password hashing, sessions |
| `src/mqttService.ts` | Broker connection |
| `src/timeSync.ts` | Server time broadcast |
| `src/connectionLog.ts` | Records devices going offline / back online in the history |
| `src/http/app.ts` | Fastify routes, security headers, SSE |
| `migrations/*.sql` | Schema, applied in order and tracked in `schema_migrations` |
| `public/` | Browser UI: plain HTML/CSS/JS, no CDN, works on an isolated LAN |
| `tools/` | Controller and Tasmota simulators, development broker |
| `deploy/` | Server installer, uninstaller, admin command, systemd/nginx/Mosquitto templates |
| `docs/DEPLOYMENT.md` | Deployment guide |
| `test/` | Unit, API and end-to-end (in-process broker + simulated device) tests |

```bash
npm test          # vitest
```
```bash
npm run typecheck
```

## Known limitations

* Event times are when the portal received the message. A change detected only from a heartbeat or a retained message
  (e.g. after portal downtime) is timestamped when the portal noticed it.
* If two people (or a portal user and another MQTT client) send the same command to the same relay within the
  match window, the device confirms only one change, and it is credited to the most recent portal command.
* Controller relay names come from the controllers and are read-only in the portal (edit them in the controller's
  Config). Tasmota relay names are set in the portal (**Edit…**).
* Tasmota: only the default Full Topic `%prefix%/%topic%/` and the default `ON`/`OFF` state texts are supported; no
  meter history; the temperature sensor and frequency are not shown. A Tasmota device that is already connected when
  the portal starts is found at its next STATE/SENSOR message (up to one TelePeriod), or at once if it reconnects.
  Any Tasmota device on the same broker is enrolled, not only D3Ts (delete the ones you don't want; they come back
  if they keep reporting, so give them another broker or an ACL that denies them).
* A controller and a Tasmota device must not use the same ID/Topic.
* No *All ON/OFF* in the portal. Schedules are for Tasmota devices only (the controllers have their own).
* Schedules: one fixed time per schedule (no sunrise/sunset, no dates or holidays, no "every N minutes"); missed runs
  are not caught up after an outage longer than `SCHEDULE_GRACE_S`; only the latest result of each schedule is kept
  (the relay changes themselves are in History). The timezone is set on the server (`TZ`), not in the UI.
* The time broadcast reflects the server clock. If the server clock is wrong, the controllers' clocks will be too.
