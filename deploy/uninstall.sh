#!/usr/bin/env bash
# Removes the Lighting Automation Portal service and application.
#   sudo ./deploy/uninstall.sh            keeps the database, backups and config
#   sudo ./deploy/uninstall.sh --purge    also deletes the database, backups, config, the service
#                                         user and the Mosquitto logins/config created by the installer
set -euo pipefail
PURGE=0
[[ "${1:-}" == "--purge" ]] && PURGE=1
[[ $EUID -eq 0 ]] || { echo "Run as root." >&2; exit 1; }
CONF_DIR=/etc/lighting-portal
PREFIX=/opt/lighting-portal; DATA_DIR=/var/lib/lighting-portal; SERVICE=lighting-portal; SERVICE_USER=lighting
# shellcheck source=/dev/null
[[ -f "$CONF_DIR/install.conf" ]] && . "$CONF_DIR/install.conf"

if (( PURGE )); then
  echo "This deletes ALL portal data including relay history in $DATA_DIR."
  read -r -p "Type 'delete' to continue: " ans
  [[ "$ans" == delete ]] || exit 1
fi

if [[ -d /run/systemd/system ]]; then
  systemctl disable --now "$SERVICE" "$SERVICE-backup.timer" 2>/dev/null || true
fi
rm -f "/etc/systemd/system/$SERVICE.service" "/etc/systemd/system/$SERVICE-backup.service" "/etc/systemd/system/$SERVICE-backup.timer"
[[ -d /run/systemd/system ]] && systemctl daemon-reload
rm -f /usr/local/bin/lighting-portal
rm -rf "$PREFIX"

if [[ -L /etc/nginx/sites-enabled/lighting-portal ]]; then
  rm -f /etc/nginx/sites-enabled/lighting-portal /etc/nginx/sites-available/lighting-portal
  if command -v nginx >/dev/null && nginx -t -q 2>/dev/null && [[ -d /run/systemd/system ]]; then systemctl reload nginx || true; fi
  echo "Removed the nginx site (nginx itself is left installed; re-enable its default site if you need it)."
fi

if (( PURGE )); then
  rm -rf "$DATA_DIR" "$CONF_DIR"
  id "$SERVICE_USER" >/dev/null 2>&1 && userdel "$SERVICE_USER" || true
  if [[ -f /etc/mosquitto/conf.d/lighting-portal.conf ]]; then
    rm -f /etc/mosquitto/conf.d/lighting-portal.conf /etc/mosquitto/lighting-portal.passwd /etc/mosquitto/lighting-portal.acl
    [[ -d /run/systemd/system ]] && systemctl restart mosquitto || true
    echo "Removed the Mosquitto logins/config (Mosquitto itself is left installed)."
  fi
  echo "Purged."
else
  echo "Removed. Kept: database and backups in $DATA_DIR, config in $CONF_DIR"
  echo "(and the Mosquitto broker config, which the controllers may still use)."
fi
