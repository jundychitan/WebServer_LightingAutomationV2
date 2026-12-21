#!/usr/bin/env bash
# Lighting Automation Portal: installer / upgrader for Debian and Ubuntu servers.
#
#   sudo ./deploy/install.sh [options]          (run from a checkout of this repository)
#
# First run installs; running it again from a newer checkout upgrades in place (config and
# database are kept, the database is backed up first, and a failed upgrade is rolled back).
# See docs/DEPLOYMENT.md.
set -Eeuo pipefail

# ---- defaults --------------------------------------------------------------------------------
PREFIX=/opt/lighting-portal
CONF_DIR=/etc/lighting-portal
DATA_DIR=/var/lib/lighting-portal
SERVICE=lighting-portal
SERVICE_USER=lighting
PORT=8080
HTTP_PORT=80
NODE_MAJOR=22
MQTT_URL=""
MQTT_USERNAME=""
MQTT_PASSWORD=""
TZ_SET=""
ADMIN_PASSWORD=""
WITH_MOSQUITTO=0
WITH_NGINX=0
SERVER_NAME="_"
NODE_BIN=""
UPDATE_NODE=0
ASSUME_YES=0
HTTPS=""

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY_DIR="$SRC_DIR/deploy"

usage() {
  cat <<EOF
Usage: sudo $0 [options]

  --port N                 HTTP port of the portal (default 8080)
  --mqtt-url URL           Broker the controllers use, e.g. mqtt://192.168.1.10:1883
  --mqtt-user USER         Broker username for the portal
  --mqtt-password PASS     Broker password for the portal
  --with-mosquitto         Install and configure a local Mosquitto broker with logins and ACLs
                           (sets the portal's MQTT settings; prints the login for the controllers).
                           Only for a server WITHOUT a broker: refused if Mosquitto is installed or
                           port 1883/8883 is in use. Use --mqtt-url for an existing broker.
  --port N                 (above) is the portal's own port: what browsers use without nginx,
                           and nginx's internal target with --with-nginx
  --with-nginx             Install nginx as reverse proxy (portal then listens on 127.0.0.1 only)
  --http-port N            Port nginx listens on for the portal (default 80). Use another port when
                           port 80 is taken by another web server.
  --server-name NAME       nginx server_name (DNS name of the portal; default: any). Lets the portal
                           share a port with sites an existing nginx already serves.
  --tz ZONE                Timezone for the server-time broadcast, e.g. Asia/Manila (default: system)
  --admin-password PASS    Password for the first 'admin' user (default: random, printed at the end)
  --node PATH              Use this Node.js (>= 20.6) instead of installing a private Node $NODE_MAJOR
  --update-node            Re-download the private Node.js runtime (latest $NODE_MAJOR.x)
  -y, --yes                Do not ask for confirmation
  -h, --help               This help

Options that set configuration apply on the first install. On an upgrade, edit
$CONF_DIR/portal.env instead (the installer keeps it).
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    --http-port) HTTP_PORT="$2"; shift 2 ;;
    --mqtt-url) MQTT_URL="$2"; shift 2 ;;
    --mqtt-user) MQTT_USERNAME="$2"; shift 2 ;;
    --mqtt-password) MQTT_PASSWORD="$2"; shift 2 ;;
    --with-mosquitto) WITH_MOSQUITTO=1; shift ;;
    --with-nginx) WITH_NGINX=1; shift ;;
    --server-name) SERVER_NAME="$2"; shift 2 ;;
    --tz) TZ_SET="$2"; shift 2 ;;
    --admin-password) ADMIN_PASSWORD="$2"; shift 2 ;;
    --node) NODE_BIN="$2"; shift 2 ;;
    --update-node) UPDATE_NODE=1; shift ;;
    -y|--yes) ASSUME_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

# ---- helpers ---------------------------------------------------------------------------------
if [[ -t 1 ]]; then B=$'\e[1m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; N=$'\e[0m'; else B='' G='' Y='' R='' N=''; fi
step() { echo "${B}==> $*${N}"; }
info() { echo "    $*"; }
warn() { echo "${Y}WARNING:${N} $*" >&2; }
die()  { echo "${R}ERROR:${N} $*" >&2; exit 1; }
trap 'die "failed at line $LINENO: $BASH_COMMAND"' ERR

# Random secret with a shell/systemd/dotenv-safe alphabet (A-Z a-z 0-9 - _).
secret() { head -c 18 /dev/urandom | base64 | tr '+/' '-_'; }

have_systemd() { [[ -d /run/systemd/system ]]; }

# Set KEY=VALUE in an env file (replacing an existing, possibly commented-out, line).
set_env() {
  local file="$1" key="$2" val="$3"
  if grep -qE "^#? ?${key}=" "$file"; then
    sed -i -E "s|^#? ?${key}=.*|${key}=${val}|" "$file"
  else
    echo "${key}=${val}" >> "$file"
  fi
}
get_env() { grep -E "^$2=" "$1" 2>/dev/null | tail -1 | cut -d= -f2- || true; }

valid_safe() { [[ "$1" =~ ^[A-Za-z0-9._:/@%+=,-]*$ ]]; }

# ---- checks ----------------------------------------------------------------------------------
[[ $EUID -eq 0 ]] || die "run as root (sudo $0)"
[[ -f "$SRC_DIR/package.json" && -f "$SRC_DIR/package-lock.json" && -d "$SRC_DIR/src" ]] \
  || die "run this script from a checkout of the portal repository (deploy/install.sh)"
command -v apt-get >/dev/null || die "this installer supports Debian/Ubuntu (apt). See docs/DEPLOYMENT.md for manual steps."
[[ "$PORT" =~ ^[0-9]+$ ]] && (( PORT >= 1 && PORT <= 65535 )) || die "--port must be 1-65535"
[[ "$HTTP_PORT" =~ ^[0-9]+$ ]] && (( HTTP_PORT >= 1 && HTTP_PORT <= 65535 )) || die "--http-port must be 1-65535"
(( WITH_NGINX )) && (( HTTP_PORT == PORT )) && die "--http-port and --port must differ (nginx forwards from one to the other)"
for v in "$MQTT_URL" "$MQTT_USERNAME" "$MQTT_PASSWORD" "$ADMIN_PASSWORD" "$TZ_SET" "$SERVER_NAME"; do
  valid_safe "$v" || die "option values may only contain letters, digits and . _ : / @ % + = , - (got '$v')"
done
[[ -n "$ADMIN_PASSWORD" && ${#ADMIN_PASSWORD} -lt 8 ]] && die "--admin-password must be at least 8 characters"
[[ -n "$TZ_SET" && ! -e "/usr/share/zoneinfo/$TZ_SET" ]] && die "unknown timezone '$TZ_SET' (see timedatectl list-timezones)"
(( WITH_MOSQUITTO )) && [[ -n "$MQTT_URL" ]] && die "use either --with-mosquitto or --mqtt-url, not both"

# --with-mosquitto adds its own listener on port 1883 and turns off anonymous access. On a server that
# already runs a broker this would stop that broker from starting (duplicate listener) or lock out its
# clients, so it is only allowed on a server without one (or on a broker this installer set up earlier).
existing_broker() {
  local why=()
  if grep -q 'ok installed' <<<"$(dpkg-query -W -f='${Status}' mosquitto 2>/dev/null || true)"; then why+=("the mosquitto package is installed"); fi
  if command -v ss >/dev/null && grep -Eq '[:.](1883|8883)$' <<<"$(ss -Hltn 2>/dev/null | awk '{print $4}' || true)"; then
    why+=("a program is listening on MQTT port 1883/8883")
  fi
  local IFS=';'; echo "${why[*]}"
}
if (( WITH_MOSQUITTO )) && [[ ! -f /etc/mosquitto/conf.d/lighting-portal.conf ]]; then
  REASON="$(existing_broker)"
  if [[ -n "$REASON" ]]; then
    die "an MQTT broker already exists on this server ($REASON).
       --with-mosquitto would add a second listener on port 1883 and break it, so it was not used.
       Connect the portal to the existing broker instead, e.g.:
         sudo $0 --mqtt-url mqtt://127.0.0.1:1883 [--mqtt-user USER --mqtt-password PASS] ...
       See \"Using an existing Mosquitto broker\" in docs/DEPLOYMENT.md (login and ACL for the portal)."
  fi
fi

# Ports: refuse before changing anything, naming the program that already uses the port.
command -v ss >/dev/null || warn "'ss' (package iproute2) is missing: ports cannot be checked before installing"
port_owner() {   # prints the process name listening on TCP port $1, or nothing
  local line
  line="$(ss -Hltnp "sport = :$1" 2>/dev/null | head -1 || true)"
  [[ -z "$line" ]] && return 0
  grep -oP 'users:\(\("\K[^"]+' <<<"$line" || echo "an unknown program"
}
NGINX_SITE=/etc/nginx/sites-enabled/lighting-portal
NGINX_PREINSTALLED=0
grep -q 'ok installed' <<<"$(dpkg-query -W -f='${Status}' nginx 2>/dev/null || true)" && NGINX_PREINSTALLED=1
if [[ ! -f /etc/lighting-portal/portal.env ]]; then   # first install (an upgrade's port is the running portal's)
  OWNER="$(port_owner "$PORT")"
  [[ -n "$OWNER" ]] && die "port $PORT is already in use by '$OWNER'. Choose a free port for the portal with --port N."
fi
if (( WITH_NGINX )) && [[ ! -e "$NGINX_SITE" ]]; then
  OWNER="$(port_owner "$HTTP_PORT")"
  if [[ -n "$OWNER" && "$OWNER" != nginx ]]; then
    die "port $HTTP_PORT is already in use by '$OWNER', so nginx cannot listen on it.
       Choose a free port with --http-port N (e.g. --http-port 8081),
       or leave out --with-nginx and open the portal directly on --port $PORT."
  fi
  if [[ "$OWNER" == nginx && "$SERVER_NAME" == "_" ]]; then
    die "the existing nginx already serves port $HTTP_PORT; the portal would compete with its sites.
       Either add the portal there as its own site with --server-name <dns-name-of-the-portal>,
       or use a free port with --http-port N (e.g. --http-port 8081)."
  fi
fi

FIRST_INSTALL=1
[[ -f "$CONF_DIR/portal.env" ]] && FIRST_INSTALL=0

if (( FIRST_INSTALL )); then
  echo "${B}Installing the Lighting Automation Portal${N}"
else
  echo "${B}Upgrading the Lighting Automation Portal${N} (config in $CONF_DIR/portal.env is kept)"
fi
info "source:  $SRC_DIR ($(git -c safe.directory="$SRC_DIR" -C "$SRC_DIR" describe --always --dirty 2>/dev/null || echo 'not a git checkout'))"
info "app:     $PREFIX   data: $DATA_DIR   config: $CONF_DIR"
(( WITH_MOSQUITTO )) && info "broker:  local Mosquitto with logins and ACLs"
(( WITH_NGINX )) && info "proxy:   nginx on port $HTTP_PORT (server_name $SERVER_NAME) -> portal on 127.0.0.1:$PORT"
if (( ! ASSUME_YES )) && [[ -t 0 ]]; then
  read -r -p "Continue? [y/N] " ans
  [[ "$ans" =~ ^[Yy] ]] || exit 1
fi

# ---- packages --------------------------------------------------------------------------------
step "Installing system packages"
export DEBIAN_FRONTEND=noninteractive
PKGS=(ca-certificates curl xz-utils tar python3 make g++)
(( WITH_MOSQUITTO )) && PKGS+=(mosquitto mosquitto-clients)
(( WITH_NGINX )) && PKGS+=(nginx)
apt-get update -qq
apt-get install -y -qq --no-install-recommends "${PKGS[@]}" >/dev/null
info "ok: ${PKGS[*]}"

# ---- Node.js ---------------------------------------------------------------------------------
step "Node.js runtime"
node_ok() { "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>20||(a===20&&b>=6)?0:1)' 2>/dev/null; }
if [[ -n "$NODE_BIN" ]]; then
  [[ -x "$NODE_BIN" ]] || die "--node $NODE_BIN is not executable"
  node_ok "$NODE_BIN" || die "--node: Node.js >= 20.6 required ($("$NODE_BIN" -v))"
  NODE_DIR="$(dirname "$NODE_BIN")"
  info "using $NODE_BIN ($("$NODE_BIN" -v))"
else
  NODE_DIR="$PREFIX/node/bin"
  if [[ -x "$NODE_DIR/node" ]] && (( ! UPDATE_NODE )) && [[ "$("$NODE_DIR/node" -v)" == v${NODE_MAJOR}.* ]]; then
    info "private Node.js $("$NODE_DIR/node" -v) already installed"
  else
    case "$(uname -m)" in
      x86_64) ARCH=x64 ;; aarch64|arm64) ARCH=arm64 ;; armv7l) ARCH=armv7l ;;
      *) die "unsupported CPU $(uname -m): install Node.js >= 20.6 yourself and pass --node PATH" ;;
    esac
    BASE="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
    TMP="$(mktemp -d)"
    curl -fsSL "$BASE/SHASUMS256.txt" -o "$TMP/SHASUMS256.txt"
    TARBALL="$(grep -oE "node-v[0-9.]+-linux-${ARCH}\.tar\.xz" "$TMP/SHASUMS256.txt" | head -1)"
    [[ -n "$TARBALL" ]] || die "no Node.js $NODE_MAJOR build for linux-$ARCH"
    info "downloading $TARBALL"
    curl -fsSL "$BASE/$TARBALL" -o "$TMP/$TARBALL"
    (cd "$TMP" && grep " $TARBALL\$" SHASUMS256.txt | sha256sum -c --quiet -) || die "Node.js checksum mismatch"
    rm -rf "$PREFIX/node.new"
    mkdir -p "$PREFIX/node.new"
    tar -xJf "$TMP/$TARBALL" -C "$PREFIX/node.new" --strip-components=1
    rm -rf "$PREFIX/node" && mv "$PREFIX/node.new" "$PREFIX/node"
    rm -rf "$TMP"
    info "installed $("$NODE_DIR/node" -v) in $PREFIX/node (private; the system Node.js is not touched)"
  fi
fi
NODE="$NODE_DIR/node"
NPM="$NODE_DIR/npm"
export PATH="$NODE_DIR:$PATH"

# ---- user and directories --------------------------------------------------------------------
step "Service user and directories"
if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --home-dir "$DATA_DIR" --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
  info "created system user $SERVICE_USER"
fi
install -d -m 0750 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_DIR" "$DATA_DIR/backups"
install -d -m 0750 -o root -g "$SERVICE_USER" "$CONF_DIR"
install -d -m 0755 "$PREFIX"

# ---- build -----------------------------------------------------------------------------------
step "Building the application"
NEW="$PREFIX/app.new"
rm -rf "$NEW"
mkdir -p "$NEW"
tar -C "$SRC_DIR" -cf - package.json package-lock.json tsconfig.json src migrations public tools README.md | tar -C "$NEW" -xf -
git -c safe.directory="$SRC_DIR" -C "$SRC_DIR" describe --always --dirty > "$NEW/VERSION" 2>/dev/null || date -u +%Y%m%d%H%M%S > "$NEW/VERSION"
(
  trap - ERR   # the parent reports the failure
  cd "$NEW"
  export npm_config_cache="$PREFIX/.npm-cache" npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
  "$NPM" ci --no-progress --loglevel=error >/dev/null
  "$NPM" run --silent build
  "$NPM" prune --omit=dev --loglevel=error >/dev/null
  # Fail now (not after the swap) if the native SQLite module does not load.
  "$NODE" -e "new (require('better-sqlite3'))(':memory:').prepare('select 1').get()"
)
chown -R root:root "$NEW"
chmod -R u=rwX,go=rX "$NEW"
info "built $(cat "$NEW/VERSION")"

# ---- configuration ---------------------------------------------------------------------------
ENV_FILE="$CONF_DIR/portal.env"
CRED_FILE="$CONF_DIR/credentials.txt"
GENERATED_ADMIN=""

if (( WITH_MOSQUITTO )); then
  step "Configuring Mosquitto"
  PASSWD=/etc/mosquitto/lighting-portal.passwd
  ACL=/etc/mosquitto/lighting-portal.acl
  if [[ ! -f "$PASSWD" ]]; then
    MQ_PORTAL_PASS="$(secret)"
    MQ_DEVICE_PASS="$(secret)"
    install -m 0600 /dev/null "$PASSWD"   # never world-readable, even while being written
    mosquitto_passwd -b "$PASSWD" portal "$MQ_PORTAL_PASS"
    mosquitto_passwd -b "$PASSWD" relay "$MQ_DEVICE_PASS"
    umask 077
    {
      echo "# Created by the Lighting Automation Portal installer on $(date -u +%FT%TZ). Keep private."
      echo "MQTT login for the portal:      portal / $MQ_PORTAL_PASS"
      echo "MQTT login for the controllers: relay / $MQ_DEVICE_PASS"
    } >> "$CRED_FILE"
    umask 022
    chmod 600 "$CRED_FILE"
    info "created broker users 'portal' and 'relay' (passwords in $CRED_FILE)"
  else
    info "keeping existing broker users in $PASSWD"
  fi
  chown root:mosquitto "$PASSWD"; chmod 640 "$PASSWD"
  install -m 0644 "$DEPLOY_DIR/mosquitto/lighting-portal.acl" "$ACL"
  install -m 0644 "$DEPLOY_DIR/mosquitto/lighting-portal.conf" /etc/mosquitto/conf.d/lighting-portal.conf
  if have_systemd; then
    systemctl enable --quiet mosquitto
    systemctl restart mosquitto
    info "mosquitto running on port 1883 (logins required)"
  else
    warn "systemd is not running: start mosquitto yourself"
  fi
fi

if (( FIRST_INSTALL )); then
  step "Writing $ENV_FILE"
  install -m 0640 -o root -g "$SERVICE_USER" "$SRC_DIR/.env.example" "$ENV_FILE"
  set_env "$ENV_FILE" PORT "$PORT"
  set_env "$ENV_FILE" HOST "$( (( WITH_NGINX )) && echo 127.0.0.1 || echo 0.0.0.0)"
  set_env "$ENV_FILE" DB_PATH "$DATA_DIR/portal.db"
  set_env "$ENV_FILE" MQTT_CLIENT_ID "lighting-portal-$(hostname -s | tr -cd 'A-Za-z0-9-')"
  if (( WITH_MOSQUITTO )); then
    set_env "$ENV_FILE" MQTT_URL "mqtt://127.0.0.1:1883"
    set_env "$ENV_FILE" MQTT_USERNAME portal
    [[ -z "${MQ_PORTAL_PASS:-}" ]] && MQ_PORTAL_PASS="$(grep -oP 'portal: +portal / \K\S+' "$CRED_FILE" 2>/dev/null | tail -1 || true)"
    [[ -n "$MQ_PORTAL_PASS" ]] || warn "portal broker password unknown: set MQTT_PASSWORD in $ENV_FILE"
    set_env "$ENV_FILE" MQTT_PASSWORD "$MQ_PORTAL_PASS"
  else
    [[ -n "$MQTT_URL" ]] && set_env "$ENV_FILE" MQTT_URL "$MQTT_URL"
    [[ -n "$MQTT_USERNAME" ]] && set_env "$ENV_FILE" MQTT_USERNAME "$MQTT_USERNAME"
    [[ -n "$MQTT_PASSWORD" ]] && set_env "$ENV_FILE" MQTT_PASSWORD "$MQTT_PASSWORD"
  fi
  [[ -n "$TZ_SET" ]] && set_env "$ENV_FILE" TZ "$TZ_SET"
  if [[ -z "$ADMIN_PASSWORD" ]]; then ADMIN_PASSWORD="$(secret)"; GENERATED_ADMIN=1; fi
  set_env "$ENV_FILE" INITIAL_ADMIN_PASSWORD "$ADMIN_PASSWORD"
  info "done; edit it and run: systemctl restart $SERVICE"
else
  info "keeping $ENV_FILE"
  for opt in "$MQTT_URL" "$MQTT_USERNAME" "$MQTT_PASSWORD" "$TZ_SET" "$ADMIN_PASSWORD"; do
    [[ -n "$opt" ]] && { warn "configuration options are ignored on upgrade; edit $ENV_FILE"; break; }
  done
fi

# Remembered for the admin command and the uninstaller.
cat > "$CONF_DIR/install.conf" <<EOF
PREFIX=$PREFIX
NODE=$NODE
DATA_DIR=$DATA_DIR
SERVICE=$SERVICE
SERVICE_USER=$SERVICE_USER
EOF

# ---- nginx -----------------------------------------------------------------------------------
if (( WITH_NGINX )) && [[ -e "$NGINX_SITE" ]]; then
  step "nginx"
  info "keeping the existing site $NGINX_SITE (it may contain certbot's HTTPS settings); edit it to change ports"
elif (( WITH_NGINX )); then
  step "Configuring nginx"
  APP_PORT="$(get_env "$ENV_FILE" PORT)"; APP_PORT="${APP_PORT:-8080}"
  if [[ "$(get_env "$ENV_FILE" HOST)" != "127.0.0.1" ]]; then
    warn "HOST in $ENV_FILE is not 127.0.0.1: the portal is also reachable directly on port $APP_PORT"
  fi
  if ! nginx -t -q 2>/dev/null; then
    nginx -t >&2 || true
    die "the existing nginx configuration already fails its test (see above); fix it first, then run the installer again."
  fi
  # Listen on IPv6 only where the host has it (nginx refuses to start otherwise).
  V6="#"; [[ -f /proc/net/if_inet6 ]] && V6=""
  sed -e "s|@PORT@|$APP_PORT|g" -e "s|@HTTP_PORT@|$HTTP_PORT|g" -e "s|@SERVER_NAME@|$SERVER_NAME|g" -e "s|@V6@|$V6|g" \
      "$DEPLOY_DIR/nginx/lighting-portal.conf" > /etc/nginx/sites-available/lighting-portal
  ln -sf /etc/nginx/sites-available/lighting-portal "$NGINX_SITE"
  # The stock "Welcome to nginx" site listens on port 80. Disable it only if this run installed nginx
  # (then it is just the welcome page, and it would block nginx from starting if port 80 is taken).
  # An nginx that was already installed is never changed apart from adding the portal's site.
  if (( ! NGINX_PREINSTALLED )) && [[ -L /etc/nginx/sites-enabled/default ]]; then
    rm -f /etc/nginx/sites-enabled/default
    info "disabled the stock nginx welcome site that came with the package"
  fi
  nginx -t -q || { rm -f "$NGINX_SITE"; die "nginx configuration test failed (the portal's site was removed again)"; }
  if have_systemd; then
    systemctl enable --quiet nginx
    if ! systemctl reload-or-restart nginx; then
      journalctl -u nginx -n 5 --no-pager -o cat >&2 || true
      rm -f "$NGINX_SITE"
      systemctl reload-or-restart nginx 2>/dev/null || true
      die "nginx could not start with the portal's site (removed again). Another site of this nginx may need a port that is taken."
    fi
  fi
  info "nginx proxies port $HTTP_PORT to the portal"
fi

# ---- swap in the new build (with database backup and rollback) -------------------------------
step "Installing the new version"
DB="$(get_env "$ENV_FILE" DB_PATH)"; DB="${DB:-$DATA_DIR/portal.db}"
if have_systemd && systemctl is-active --quiet "$SERVICE"; then
  systemctl stop "$SERVICE"
fi
PRE_BACKUP=""
if [[ -f "$DB" ]]; then
  PRE_BACKUP="$DATA_DIR/backups/pre-upgrade-$(date -u +%Y%m%d-%H%M%S).db"
  # The service is stopped: the WAL is checkpointed and the file can be copied as is.
  for f in "$DB" "$DB-wal" "$DB-shm"; do [[ -f "$f" ]] && cp -p "$f" "$PRE_BACKUP${f#"$DB"}"; done
  { ls -1t "$DATA_DIR"/backups/pre-upgrade-*.db 2>/dev/null || true; } | tail -n +6 | while read -r old; do rm -f "$old" "$old-wal" "$old-shm"; done
  info "database backed up to $PRE_BACKUP"
fi
rm -rf "$PREFIX/app.prev"
[[ -d "$PREFIX/app" ]] && mv "$PREFIX/app" "$PREFIX/app.prev"
mv "$NEW" "$PREFIX/app"
info "installed $(cat "$PREFIX/app/VERSION")"

# ---- admin command ---------------------------------------------------------------------------
install -m 0755 "$DEPLOY_DIR/lighting-portal" /usr/local/bin/lighting-portal

# ---- systemd ---------------------------------------------------------------------------------
step "systemd service"
sed -e "s|@NODE@|$NODE|g" -e "s|@PREFIX@|$PREFIX|g" -e "s|@DATA_DIR@|$DATA_DIR|g" \
    -e "s|@CONF_DIR@|$CONF_DIR|g" -e "s|@USER@|$SERVICE_USER|g" \
    "$DEPLOY_DIR/systemd/lighting-portal.service" > "/etc/systemd/system/$SERVICE.service"
sed -e "s|@NODE@|$NODE|g" -e "s|@PREFIX@|$PREFIX|g" -e "s|@DATA_DIR@|$DATA_DIR|g" \
    -e "s|@CONF_DIR@|$CONF_DIR|g" -e "s|@USER@|$SERVICE_USER|g" \
    "$DEPLOY_DIR/systemd/lighting-portal-backup.service" > "/etc/systemd/system/$SERVICE-backup.service"
install -m 0644 "$DEPLOY_DIR/systemd/lighting-portal-backup.timer" "/etc/systemd/system/$SERVICE-backup.timer"

health() {
  local port; port="$(get_env "$ENV_FILE" PORT)"; port="${port:-8080}"
  for _ in $(seq 1 30); do
    curl -fsS "http://127.0.0.1:$port/api/health" >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}

if have_systemd; then
  systemctl daemon-reload
  systemctl enable --quiet "$SERVICE" "$SERVICE-backup.timer"
  systemctl start "$SERVICE-backup.timer"
  systemctl start "$SERVICE"
  if ! health; then
    echo "${R}The new version did not become healthy.${N} Recent log:" >&2
    journalctl -u "$SERVICE" -n 30 --no-pager >&2 || true
    if [[ -d "$PREFIX/app.prev" ]]; then
      warn "rolling back to $(cat "$PREFIX/app.prev/VERSION" 2>/dev/null)"
      systemctl stop "$SERVICE" || true
      rm -rf "$PREFIX/app.failed"; mv "$PREFIX/app" "$PREFIX/app.failed"; mv "$PREFIX/app.prev" "$PREFIX/app"
      if [[ -n "$PRE_BACKUP" ]]; then
        rm -f "$DB-wal" "$DB-shm"
        for f in "$PRE_BACKUP" "$PRE_BACKUP-wal" "$PRE_BACKUP-shm"; do [[ -f "$f" ]] && cp -p "$f" "$DB${f#"$PRE_BACKUP"}"; done
        info "database restored from $PRE_BACKUP"
      fi
      systemctl start "$SERVICE"
      health && warn "previous version is running again" || warn "previous version did not start either"
    fi
    die "installation failed (failed build kept in $PREFIX/app.failed)"
  fi
  info "$SERVICE is running ($(systemctl show -p MainPID --value "$SERVICE"))"
  # The portal runs without a broker, but is useless without one: say so now rather than later.
  BROKER_OK=0
  for _ in $(seq 1 15); do
    if grep -q '"mqtt":true' <<<"$(curl -fsS "http://127.0.0.1:$(get_env "$ENV_FILE" PORT)/api/health" 2>/dev/null || true)"; then BROKER_OK=1; break; fi
    sleep 1
  done
  if (( BROKER_OK )); then
    info "connected to the MQTT broker at $(get_env "$ENV_FILE" MQTT_URL)"
  else
    warn "the portal is NOT connected to the MQTT broker at $(get_env "$ENV_FILE" MQTT_URL)."
    REASON="$(journalctl -u "$SERVICE" -n 100 --no-pager -o cat 2>/dev/null | grep '"msg":"MQTT error"' | grep -o '"err":"[^"]*"' | tail -1 | cut -d'"' -f4 || true)"
    [[ -n "$REASON" ]] && warn "broker says: $REASON"
    warn "check MQTT_URL / MQTT_USERNAME / MQTT_PASSWORD in $ENV_FILE and the broker's listener and ACL,"
    warn "then: sudo systemctl restart $SERVICE   (see docs/DEPLOYMENT.md, troubleshooting)"
  fi
else
  warn "systemd is not running (container?). Files are installed; start the portal with:"
  warn "  runuser -u $SERVICE_USER -- $NODE --env-file=$ENV_FILE $PREFIX/app/dist/src/index.js"
fi

# ---- summary ---------------------------------------------------------------------------------
IP="$(hostname -I 2>/dev/null | awk '{print $1}')"; IP="${IP:-<server-ip>}"
# An nginx site from an earlier run (possibly edited by certbot, so never overwritten here) counts too.
if [[ -e "$NGINX_SITE" ]]; then
  WITH_NGINX=1
  SERVER_NAME="$(awk '$1=="server_name"{gsub(";","",$2);print $2;exit}' "$NGINX_SITE")"
  HTTP_PORT="$(awk '$1=="listen" && $2 ~ /^[0-9]+/ {gsub(";","",$2); print $2; exit}' "$NGINX_SITE")"
  grep -q 'listen 443' "$NGINX_SITE" && { HTTPS=1; HTTP_PORT=443; }
fi
if (( WITH_NGINX )); then
  SHOWN_PORT=""
  [[ -n "$HTTP_PORT" && "$HTTP_PORT" != 80 && "$HTTP_PORT" != 443 ]] && SHOWN_PORT=":$HTTP_PORT"
  URL="http${HTTPS:+s}://${SERVER_NAME/#_/$IP}$SHOWN_PORT/"
else
  URL="http://$IP:$(get_env "$ENV_FILE" PORT)/"
fi
echo
echo "${G}${B}Lighting Automation Portal $(cat "$PREFIX/app/VERSION") is installed.${N}"
echo "  Open:        $URL"
if (( FIRST_INSTALL )); then
  if [[ -n "$GENERATED_ADMIN" ]]; then
    echo "  Log in:      admin / $ADMIN_PASSWORD   ${Y}(shown once; change it on the Account page)${N}"
  else
    echo "  Log in:      admin / (the --admin-password you gave)"
  fi
fi
if (( WITH_MOSQUITTO )); then
  DEV_PASS="$(grep -oP 'controllers: relay / \K\S+' "$CRED_FILE" 2>/dev/null | tail -1 || true)"
  DEV_PASS="${DEV_PASS:-<see $CRED_FILE>}"
  echo "  Controllers: Config -> MQTT on each device: host $IP, port 1883, user relay, password $DEV_PASS"
  echo "               (also stored in $CRED_FILE)"
fi
echo "  Config:      $ENV_FILE   (then: systemctl restart $SERVICE)"
echo "  Admin tool:  lighting-portal status | logs | backup | user-add ... | version"
echo "  Docs:        $PREFIX/app/README.md and docs/DEPLOYMENT.md in the repository"
if ! (( WITH_NGINX )); then
  echo "  ${Y}Note:${N} served over plain HTTP. For HTTPS, see docs/DEPLOYMENT.md (nginx + certbot)."
fi
if command -v ufw >/dev/null && grep -q "Status: active" <<<"$(ufw status 2>/dev/null || true)"; then
  echo "  ${Y}Firewall (ufw) is active:${N} allow the ports clients need, e.g."
  (( WITH_NGINX )) && echo "    ufw allow ${HTTP_PORT:-80}/tcp" || echo "    ufw allow $(get_env "$ENV_FILE" PORT)/tcp"
  (( WITH_MOSQUITTO )) && echo "    ufw allow 1883/tcp"
fi

# The initial admin password is only needed to create the first user (done by the running service,
# confirmed by the health check above). Remove it from the config now that it has been shown.
if have_systemd && grep -qE '^INITIAL_ADMIN_PASSWORD=.+' "$ENV_FILE"; then
  sed -i -E 's|^INITIAL_ADMIN_PASSWORD=.*|INITIAL_ADMIN_PASSWORD=|' "$ENV_FILE"
fi
