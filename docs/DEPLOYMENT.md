# Deploying the Lighting Automation Portal

The installer `deploy/install.sh` sets up the portal as a systemd service on a Debian or Ubuntu server.
Optionally it also sets up a Mosquitto broker for the relay controllers and an nginx reverse proxy.
Running it again from a newer checkout upgrades the installation in place.

## 1. Requirements

* **OS:** Ubuntu 22.04 / 24.04 or Debian 11 / 12, on x86_64 or arm64 (armv7 is accepted but untested). Tested on Ubuntu
  22.04 and 24.04. Debian uses the same packages and paths but was not tested.
* **Resources:** a small VM or single-board computer is enough: one Node.js process and an SQLite file.
* **Network during install/upgrade:** the apt mirror, `nodejs.org` (Node.js runtime), `registry.npmjs.org`
  (packages) and `github.com` (prebuilt SQLite module; if unreachable it is compiled locally).
* **Network in operation:** the portal must reach the MQTT broker. Browsers must reach the portal (port 80 with nginx,
  otherwise 8080). The controllers must reach the broker (port 1883).
* A **static IP address or DNS name** for the server, because each controller is configured with the broker address.
* The server clock should be correct (NTP; enabled by default on Ubuntu/Debian). The portal broadcasts it to the controllers.

## 2. Install

Copy the repository to the server (for example `git clone`), then run the installer as root from the checkout.

**A. All-in-one server** (portal + its own Mosquitto broker + nginx on port 80). Recommended for a new site:

```bash
git clone https://github.com/jundychitan/WebServer_LightingAutomationV2.git
```
```bash
cd WebServer_LightingAutomationV2
```
```bash
sudo ./deploy/install.sh --with-mosquitto --with-nginx --tz Asia/Manila
```

**B. A Mosquitto (or other MQTT) broker is already running**, on this server or elsewhere. Do **not** use
`--with-mosquitto`; the installer refuses it when it finds a broker, because a second listener on port 1883 would stop
the existing broker from starting. First give the portal a login on the broker (§4a), then:

```bash
sudo ./deploy/install.sh --with-nginx --mqtt-url mqtt://127.0.0.1:1883 --mqtt-user lighting-portal --mqtt-password 'secret' --tz Asia/Manila
```

Use the broker's address instead of `127.0.0.1` if it runs on another machine. Leave out `--mqtt-user` and
`--mqtt-password` if the broker allows anonymous clients. Leave out `--with-nginx` to serve the portal on port 8080 directly.

After starting, the installer checks that the portal connected to the broker. If it could not, it prints the broker's
reason (e.g. `Connection refused: Not authorized`); the installation itself is kept, so fix `portal.env` and restart.

At the end the installer prints the portal URL, the `admin` password, and (with `--with-mosquitto`) the MQTT login for
the controllers. **The admin password is shown only once**, so note it and change it on the portal's Account page.
Use `--admin-password` to choose it yourself.

All options (`sudo ./deploy/install.sh --help`):

| Option | |
|---|---|
| `--with-mosquitto` | Install Mosquitto with logins and topic ACLs (§4) and connect the portal to it. **Only on a server without an MQTT broker:** refused if Mosquitto is installed or port 1883/8883 is in use. |
| `--with-nginx` | Put nginx in front of the portal (port 80, or `--http-port`). The portal then listens on 127.0.0.1 only. See §2a if port 80 is taken. |
| `--http-port N` | Port nginx listens on for the portal (default 80) |
| `--server-name NAME` | DNS name of the portal for nginx. Needed for HTTPS, and for sharing a port with sites an existing nginx already serves. |
| `--mqtt-url`, `--mqtt-user`, `--mqtt-password` | Use an existing broker (§4a) |
| `--tz ZONE` | Timezone of the server-time broadcast and of the Tasmota schedules (e.g. `Asia/Manila`). Default: the server's timezone. |
| `--port N` | The portal's own port (default 8080): what browsers use without nginx, and nginx's internal target with it |
| `--admin-password PASS` | Password of the first `admin` user (min. 8 characters) |
| `--node PATH` | Use an existing Node.js ≥ 20.6 instead of the private runtime |
| `-y` | Don't ask for confirmation |

### 2a. Choosing ports (port 80 already in use)

The installer checks every port it needs **before changing anything**. If a port is taken, it stops and names the
program using it. It never stops, reconfigures or replaces another web server, and it only *adds* a site to an nginx
that was already installed. nginx's stock welcome site is disabled only when this installation installed nginx.

| Situation | Use |
|---|---|
| Port 80 is free | `--with-nginx`: the portal is at `http://<server>/` |
| Port 80 is taken by another web server (Apache, another app, …) | `--with-nginx --http-port 8081`: the portal is at `http://<server>:8081/` |
| Port 80 is served by an **nginx already on this server** | Either `--with-nginx --server-name portal.example.com` (shares port 80 by name; that name must resolve to this server), or `--with-nginx --http-port 8081` |
| No proxy wanted | Leave out `--with-nginx`: the portal is at `http://<server>:8080/` (or `--port N`) |

For example, with port 80 used by another website and a Mosquitto broker already running:

```bash
sudo ./deploy/install.sh --with-nginx --http-port 8081 --mqtt-url mqtt://127.0.0.1:1883 --mqtt-user lighting-portal --mqtt-password 'secret' --tz Asia/Manila
```

`--port` must also be free (8080 by default). To list what is using the ports: `sudo ss -ltnp`.
To change ports later, edit `listen` in `/etc/nginx/sites-available/lighting-portal` (then `sudo systemctl reload nginx`),
or `PORT` in `portal.env` (then also the `proxy_pass` port in the nginx site, and restart both). Re-running the installer
never overwrites the nginx site, so certbot's HTTPS changes are kept.

### What gets installed where

| Path | |
|---|---|
| `/opt/lighting-portal/app` | Application (built from the checkout). `app.prev` = previous version after an upgrade. |
| `/opt/lighting-portal/node` | Private Node.js 22 runtime. The system's Node.js (if any) is not touched. |
| `/etc/lighting-portal/portal.env` | **Configuration** (mode 640, root:lighting). See the README for all settings. |
| `/etc/lighting-portal/credentials.txt` | Broker passwords created by `--with-mosquitto` (root only) |
| `/var/lib/lighting-portal/portal.db` | **Database**: devices, users, relay history |
| `/var/lib/lighting-portal/backups/` | Daily backups (newest 14) and pre-upgrade backups (newest 5) |
| `lighting-portal.service` | The portal, running as system user `lighting`, sandboxed by systemd |
| `lighting-portal-backup.timer` | Daily backup at 02:30 (± 30 min) |
| `/usr/local/bin/lighting-portal` | Admin command (§6) |
| `/etc/mosquitto/conf.d/lighting-portal.conf`, `lighting-portal.passwd`, `lighting-portal.acl` | With `--with-mosquitto` |
| `/etc/nginx/sites-available/lighting-portal` | With `--with-nginx` |

## 3. Connect the relay controllers

On each controller's own web page (`http://<controller-ip>`, see the firmware README), open **Config**:

* **MQTT:** broker host = the server's IP or DNS name, port `1883`. With `--with-mosquitto`, use user `relay` and
  the password printed by the installer (also in `/etc/lighting-portal/credentials.txt`).
* **Device ID:** must be unique per controller (the default `relay-XXXXXX` is).
* **Device Name** becomes the **panel name** in the portal, and **Location** becomes the **diagram block**.
* **Time:** leave the server time topic at `server_data/timeSync` (it must match `TIME_SYNC_TOPIC`).

Save and reboot the controller. It appears on the portal dashboard within about 10 s.

**Tasmota devices (e.g. Nous D3T):** in **Configuration → Configure MQTT** set the same broker host and port, user
`relay` and its password, a unique **Topic**, and leave **Full Topic** at `%prefix%/%topic%/`. Then, in the Console,
`TelePeriod 60`. The device appears within a few seconds of connecting; an admin then sets its panel name and location
with **Edit…**. See the README section *Tasmota devices* for all settings.

## 4. The Mosquitto broker (`--with-mosquitto`)

* Anonymous access is off. There are two logins:
  * `portal`: everything.
  * `relay`: shared by all controllers. It may only *publish* `tele/#` and `stat/#`, and *receive* `cmnd/#` and
    `server_data/#`. A controller (or anyone holding the controller login) therefore cannot switch relays.
    Commands come only from the portal (or another login you grant `cmnd/#`).
* Retained messages persist across broker restarts (Debian/Ubuntu default `persistence true`).
* Add a login, e.g. for a monitoring tool:

  ```bash
  sudo mosquitto_passwd /etc/mosquitto/lighting-portal.passwd monitor
  ```

  then add a `user monitor` section with `topic read #` to `/etc/mosquitto/lighting-portal.acl`, and run
  `sudo systemctl restart mosquitto`.
* Plain MQTT on port 1883 is not encrypted. Keep controllers and the server on a trusted or segmented network, as
  the firmware README also advises.

## 4a. Using an existing Mosquitto broker

The controllers already connect to this broker, so **nothing changes on the controllers**: they keep their broker
address and login. The portal only needs its own login (if the broker requires logins) and permission for its topics
(if the broker uses an ACL file).

1. **Find the broker's configuration**:

   ```bash
   grep -rE '^(listener|allow_anonymous|password_file|acl_file)' /etc/mosquitto/
   ```

   * `allow_anonymous true` and no `password_file`: no login is needed. Skip steps 2 and 3.
   * `listener 1883` (all addresses) or `listener 1883 127.0.0.1`: the portal on the same server uses `mqtt://127.0.0.1:1883`.
     A listener bound to one LAN address needs that address instead.

2. **Create a login for the portal** in the broker's password file (the `password_file` path from step 1). It asks
   for the password:

   ```bash
   sudo mosquitto_passwd /etc/mosquitto/YOUR.passwd lighting-portal
   ```

3. **If there is an `acl_file`**, add this section to it. Without it, Mosquitto silently drops the portal's commands:

   ```
   # Lighting Automation Portal
   user lighting-portal
   topic read tele/#
   topic read stat/#
   topic write cmnd/#
   topic write server_data/timeSync
   topic write tele/+/+
   topic write stat/+/+
   topic write stat/+/relay/+
   ```

   | Line | Why |
   |---|---|
   | `read tele/#`, `read stat/#` | Heartbeats, LWT, relay states and events from the controllers; STATE, SENSOR, RESULT and POWER from Tasmota devices |
   | `write cmnd/#` | Switching relays (`cmnd/<id>/relay/<n>`, Tasmota `cmnd/<topic>/POWER`) and Refresh (`cmnd/<id>/state`, Tasmota `TelePeriod`/`Status`) |
   | `write server_data/timeSync` | Server time broadcast (use your `TIME_SYNC_TOPIC` if you changed it) |
   | `write tele/+/+`, `write stat/+/+`, `write stat/+/relay/+` | Clearing a deleted device's retained messages (controllers: LWT and relay states; Tasmota: LWT, STATE, SENSOR, INFO, RESULT, POWER). Without these, deleting still works, but the old retained messages stay on the broker. |

4. **Apply the changes without disconnecting anyone.** A reload re-reads the password and ACL files, and connected
   controllers and clients stay connected:

   ```bash
   sudo systemctl reload mosquitto
   ```

5. **Install the portal** with `--mqtt-url`, `--mqtt-user lighting-portal` and `--mqtt-password` (§2 B). The installer
   reports `connected to the MQTT broker` when this works.

Notes:

* **Server time:** the portal broadcasts the server time on `server_data/timeSync`. If another system already
  publishes the controllers' time on that topic, keep only one source. To turn the portal's broadcast off, set
  `TIME_SYNC_TOPIC=` (empty) in `portal.env` and restart.
* **TLS listener (port 8883):** use `--mqtt-url mqtts://<broker-name>:8883`. The broker's certificate must be trusted
  by the server. For a private CA, add `NODE_EXTRA_CA_CERTS=/path/to/ca.crt` to `portal.env`. Not tested.
* **Anyone with `cmnd/#` write access can switch relays** without going through the portal, and such changes are recorded
  as device-side (source `mqtt`). If your ACL gives other clients `readwrite #`, consider narrowing it.

## 5. HTTPS

With `--with-nginx --server-name portal.example.com` (a DNS name pointing to the server):

```bash
sudo apt-get install -y certbot python3-certbot-nginx
```
```bash
sudo certbot --nginx -d portal.example.com
```

certbot's usual check needs port 80 on this server to reach nginx. That works when nginx owns port 80, including when it
is shared with `--server-name`. If another web server owns port 80, either obtain the certificate through that server or
with certbot's DNS challenge, and add `listen 8443 ssl;` and the certificate lines to the portal's nginx site yourself.

Then set `COOKIE_SECURE=true` in `/etc/lighting-portal/portal.env`, and run `sudo systemctl restart lighting-portal`.
Upgrades never overwrite the nginx site, so certbot's changes are kept.
Without a public DNS name, use a certificate from your internal CA in the nginx site instead.

If you use another reverse proxy, it must:
* pass the original `Host` header *including the port*. The portal compares it with the browser's `Origin` and refuses mismatches (HTTP 403);
* disable response buffering for `/api/stream` (live updates).

## 6. Operation

```bash
sudo lighting-portal status          # service state and health ({"ok":true,"mqtt":true})
```
```bash
sudo lighting-portal logs            # follow the log (journalctl -u lighting-portal -f)
```
```bash
sudo lighting-portal config          # edit portal.env, then: sudo lighting-portal restart
```
```bash
sudo lighting-portal backup          # backup now (safe while running)
```
```bash
sudo lighting-portal user-add alice 'S3cure-pass' admin   # create a user, or reset a locked-out admin
```
```bash
sudo lighting-portal version
```

**Firewall.** If `ufw` is active, the installer prints the ports to open: 80 (nginx) or 8080 (portal), and 1883
(broker). Example: `sudo ufw allow 80/tcp`.

### Restore a backup

```bash
sudo systemctl stop lighting-portal
```
```bash
sudo rm -f /var/lib/lighting-portal/portal.db-wal /var/lib/lighting-portal/portal.db-shm
```
```bash
sudo install -m 640 -o lighting -g lighting /var/lib/lighting-portal/backups/portal-YYYYMMDD-HHMMSS.db /var/lib/lighting-portal/portal.db
```
```bash
sudo systemctl start lighting-portal
```

Copy backups off the server regularly (e.g. `rsync` of `/var/lib/lighting-portal/backups/`), since they are stored on the same disk.

### Upgrade

```bash
cd WebServer_LightingAutomationV2 && git pull
```
```bash
sudo ./deploy/install.sh -y
```

The new version is built while the old one keeps running. Then the service is stopped, the database is copied to
`backups/pre-upgrade-*.db`, the new version is switched in, and the service is started. Downtime is a few seconds;
database migrations run automatically at start. If the new version is not healthy within 30 s, the installer **rolls
back** automatically: previous version, plus the database as it was before the upgrade. The failed build is kept in
`/opt/lighting-portal/app.failed` for inspection. If the build itself fails, nothing is changed.
`portal.env` is kept, and options such as `--mqtt-url` are ignored on upgrade: edit the file instead.
`--update-node` also refreshes the Node.js runtime to the latest 22.x.

### Uninstall

```bash
sudo ./deploy/uninstall.sh            # removes service and app; keeps database, backups, config, broker config
```
```bash
sudo ./deploy/uninstall.sh --purge    # also deletes database, backups, config, the 'lighting' user and broker logins
```

Mosquitto and nginx packages are left installed. Re-running the installer after a plain uninstall picks up the kept
config and database.

## 7. Other Linux distributions (manual install)

1. Install Node.js ≥ 20.6, and a C++ toolchain and Python 3 (only needed if no prebuilt SQLite module exists for the platform).
2. Build in a checkout: `npm ci && npm run build && npm prune --omit=dev`, then copy `package.json`, `node_modules`,
   `dist`, `migrations` and `public` to e.g. `/opt/lighting-portal/app`.
3. Create a system user, a data directory it owns, and an env file from `.env.example` (`DB_PATH` in the data directory).
4. Use `deploy/systemd/lighting-portal.service` as the unit: replace `@NODE@`, `@PREFIX@`, `@DATA_DIR@`,
   `@CONF_DIR@` and `@USER@`.

## 8. Troubleshooting

| Symptom | Check |
|---|---|
| "port N is already in use by '…'" | Intended: pick a free port with `--http-port` (nginx) or `--port` (portal), see §2a |
| "the existing nginx already serves port 80" | Use `--server-name <portal-dns-name>` or `--http-port N` (§2a) |
| `--with-mosquitto` refused: "an MQTT broker already exists" | Intended: use the existing broker (§4a) |
| Portal connected, but switching does nothing and the switch says "no confirmation" | The broker's ACL is dropping the portal's commands: add the §4a section and `systemctl reload mosquitto` |
| "Broker disconnected" in the portal | `sudo lighting-portal logs` for MQTT errors. Check `MQTT_URL` and the login in `portal.env`. With the local broker: `systemctl status mosquitto`. |
| A controller does not appear | On the controller, Config → MQTT status. On the server: `mosquitto_sub -h localhost -u portal -P '<password>' -v -t 'tele/#'` should show its heartbeat every 10 s. |
| Controller shows "not authorized" | It needs user `relay` and the password from `credentials.txt`. |
| Relay switches are greyed out | The device or its relay board is offline (see the panel's badge). |
| Login works but actions fail with 403 | A proxy is changing the `Host` header (see §5). |
| Live updates stop behind a proxy | Disable buffering for `/api/stream`. |
| Controller clocks are wrong | Server clock/timezone (`timedatectl`), `TZ` in `portal.env`, and the controller's time topic. |
| Schedules run at the wrong hour | The timezone shown on the Schedules page is `TZ` in `portal.env` (or the system timezone). Fix it, then `sudo systemctl restart lighting-portal`. The server clock must be NTP-synced. |
