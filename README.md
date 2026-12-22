# Lighting Automation Portal

A web portal to monitor and switch the lighting relays of the **ESP32 Modbus relay controllers**
([`modbus_relayV2`](https://github.com/jundychitan/modbus_relayV2), firmware README §5 "MQTT API").
It talks to the controllers only over MQTT, exactly as that firmware documents it.

* **Auto-enrollment:** a controller appears the first time the portal receives a valid status or telemetry message from it. It stays listed while it is offline.
* **Single-line diagram:** one block per physical **location**, a panel per controller (**panel name**), and every relay with its name and state. Relays can be switched ON/OFF.
* **Find a relay (drill-down):** pick a **Location**, then a **Device** (the list only shows panels in that location; picking a device first also selects its location), then type a **Relay** name or number (suggestions list the relays in scope). **Match** sets how the relay text is compared:
  * **Whole word** (default): each word you type must be a complete word of the relay name, or the relay number. `3` finds "Circuit 3" and relay 3, not "Circuit 13"; `lobby` finds "Lobby Lights", not "Lobbyist".
  * **Any part of word**: each word may be part of a word or of the relay number. `lob` finds "Lobby Lights"; `3` also finds relays 13, 23 and 30–32.

  Several words must all match (`lobby lights`), in any order and any case. Press `/` to jump to the relay box, Enter to focus the first matching switch, Esc to clear the relay text, and **Clear** to reset the location, device and relay. The filter is remembered for the browser tab.
* **Theme:** choose **Auto** (follow the device's light/dark setting), **Light** or **Dark** from the Theme menu in the top bar or on the sign-in page. The choice is saved in that browser on that device, so it stays after logging out or restarting; other devices keep their own setting.
* **Device web UI:** each panel has a **Device web UI ↗** link to the controller's own configuration pages at `http://<ip>/`, using the IP address from its last heartbeat. The link is hidden while the device reports no IP. It opens from a browser that can reach the controller's network, and the controller asks for its own login.
* **History:** every relay state change, with device, relay, state, time and origin (portal vs device). It uses the same **Location → Device → Relay** finder and **Match** setting as the dashboard, plus origin, date range and initial-state filters. The menus list what has been recorded, including deleted devices and earlier names and locations; Location is the one recorded with each event. Results update as you type, and paging and **Export CSV** cover exactly the filtered events.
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
| `TZ` | system | Server timezone, used for the offset in the time broadcast |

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

Reports: **History → Export CSV** downloads all events matching the filters (UTC times), or call
`GET /api/history.csv?location=&device=&q=&match=word|part&origin=portal|device&from=&to=&baseline=1` (ISO dates or epoch ms).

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
| `GET /api/devices`, `GET /api/devices/:id` | Devices with connectivity and relays |
| `POST /api/devices/:id/relays/:n` `{state:"ON"\|"OFF"}` | Switch. `202` = sent; the change arrives via the stream when confirmed. |
| `POST /api/devices/:id/refresh` | Publish `cmnd/<id>/state` |
| `DELETE /api/devices/:id` | Admin. Offline devices only. |
| `GET /api/history`, `GET /api/history.csv` | Query: `location` (as recorded) or `unassigned=1`, `device`, `q` (relay name/number text) with `match=word\|part` (default `word`), `relay` (number), `origin`, `from`, `to`, `baseline`, `limit`, `before` |
| `GET /api/history/options` | Devices, locations and relay names found in the history (for the filter menus) |
| `GET /api/stream` | Server-Sent Events: `device`, `device-removed`, `relay-event`, `mqtt` |
| `POST /api/account/password` `{current,next}` | Own password |
| `GET/POST /api/users`, `PATCH /api/users/:id` `{role}`, `POST /api/users/:id/password`, `DELETE /api/users/:id` | Admin |
| `GET /api/health` | `{ok, mqtt}` |

## Project layout

| Path | |
|---|---|
| `src/protocol.ts` | Topic and payload parsing (firmware MQTT API) |
| `src/ingest.ts` | Enrollment, state tracking, de-duplication, origin attribution |
| `src/commands.ts` | Relay commands, refresh, device deletion |
| `src/devices.ts`, `src/history.ts` | Queries, DTOs, CSV |
| `src/auth.ts` | Users, password hashing, sessions |
| `src/mqttService.ts` | Broker connection |
| `src/timeSync.ts` | Server time broadcast |
| `src/http/app.ts` | Fastify routes, security headers, SSE |
| `migrations/*.sql` | Schema, applied in order and tracked in `schema_migrations` |
| `public/` | Browser UI: plain HTML/CSS/JS, no CDN, works on an isolated LAN |
| `tools/` | Device simulator, development broker |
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
* Relay names come from the controllers and are read-only in the portal (edit them in the controller's Config).
* No *All ON/OFF* or scheduling in the portal (the firmware has its own schedules).
* The time broadcast reflects the server clock. If the server clock is wrong, the controllers' clocks will be too.
