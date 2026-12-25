#!/usr/bin/env bash
# Stops one project and removes its services. It keeps the code, the data and the backups.
#
#   ./uninstall.sh <NAME>
set -euo pipefail
UNIT_DIR="${UNIT_DIR:-/etc/systemd/system}"
NAME="${1:-}"
[[ "$NAME" =~ ^[a-z][a-z0-9-]*$ ]] || { echo "usage: ./uninstall.sh <NAME>" >&2; exit 1; }
grep -q '^# pi-deploy-kit$' "$UNIT_DIR/$NAME.service" || { echo "STOP: $NAME is not from this kit" >&2; exit 1; }

for unit in "$NAME-bot.service" "$NAME-boot.service" "$NAME-tunnel.service" "$NAME-backup.timer" "$NAME-backup.service" "$NAME-notify@.service" "$NAME.service"; do
  [ -f "$UNIT_DIR/$unit" ] || continue
  case "$unit" in *@.service) ;; *) sudo systemctl disable --now "$unit" ;; esac
  sudo rm "$UNIT_DIR/$unit"
done
sudo systemctl daemon-reload
echo "Removed the services of $NAME. The files stay in $HOME/$NAME."
