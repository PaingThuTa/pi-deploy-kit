#!/usr/bin/env bash
# Installs or updates one project on the Pi. Run it on the Pi as the normal user, not with sudo:
#
#   ./install.sh <project.env>
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
UNIT_DIR="${UNIT_DIR:-/etc/systemd/system}"
JOURNALD_DIR="${JOURNALD_DIR:-/etc/systemd/journald.conf.d}"

stop() { echo "STOP: $1" >&2; exit 1; }

[ "$(id -u)" -ne 0 ] || stop "do not use sudo"
[ -f "${1:-}" ] || stop "usage: ./install.sh <project.env>"
NAME= REPO= BRANCH= PORT= SETUP= START= HEALTH_PATH= DATA_FILE=
source "$1"
[[ "$NAME" =~ ^[a-z][a-z0-9-]*$ ]] || stop "NAME must have only lowercase letters, digits and dashes"
[[ "$PORT" =~ ^[0-9]+$ ]] || stop "PORT must be a number"
[[ "$BRANCH" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ ]] || stop "BRANCH is not valid"
[[ "$HEALTH_PATH" == /* ]] || stop "HEALTH_PATH must start with /"
[[ "$START" == /* ]] || stop "START must use a full path"
[[ "$START$HOME" != *[\|\&\\]* ]] || stop "START must not have | & or \\"
[[ "$DATA_FILE" =~ ^[A-Za-z0-9._-]*$ ]] || stop "DATA_FILE must be a file name without a folder"
[ -n "$REPO" ] || stop "REPO is empty"
for tool in node git curl; do command -v "$tool" >/dev/null || stop "$tool is not installed"; done
[ -x /usr/bin/cloudflared ] || [ "$UNIT_DIR" != /etc/systemd/system ] || stop "/usr/bin/cloudflared is not installed"
sudo -n true || stop "the bot needs sudo without a password"

# Never replace a service that this kit did not make.
UNIT="$UNIT_DIR/$NAME.service"
if [ -f "$UNIT" ]; then
  grep -q '^# pi-deploy-kit$' "$UNIT" || stop "$UNIT exists and is not from this kit"
elif ss -Hltn "sport = :$PORT" | grep -q .; then
  stop "port $PORT is in use"
fi

BASE="$HOME/$NAME"
if [ -e "$BASE" ] && [ ! -f "$BASE/project.env" ]; then stop "$BASE exists and is not from this kit"; fi
mkdir -p "$BASE/bin" "$BASE/data" "$BASE/backups"
chmod 700 "$BASE" "$BASE/data" "$BASE/backups"
# The bot changes BRANCH in the installed file, so an update keeps that value.
[ ! -f "$BASE/project.env" ] || BRANCH=$(sed -nE 's/^BRANCH="?([^"]+)"?$/\1/p' "$BASE/project.env")
sed -E "s|^BRANCH=.*|BRANCH=$BRANCH|" "$1" > "$BASE/project.env"
install -m 755 bin/* "$BASE/bin/"

if [ ! -f "$BASE/.env" ]; then
  install -m 600 secrets.env.example "$BASE/.env"
fi
for key in TG_BOT_TOKEN TG_CHAT_ID; do
  grep -qE "^$key=.+" "$BASE/.env" || stop "fill in $key in $BASE/.env, then run this again"
done

if [ ! -d "$BASE/app/.git" ]; then
  git clone --branch "$BRANCH" "$REPO" "$BASE/app"
fi
# Until the service exists, the setup runs again. So a failed first run can repeat.
[ -f "$UNIT" ] || (cd "$BASE/app" && bash -c "$SETUP")

for file in units/*.service units/*.timer; do
  part=$(basename "$file")
  case "$part" in
    app.service) target="$NAME.service" ;;
    backup.*) [ -n "$DATA_FILE" ] || continue; target="$NAME-$part" ;;
    *) target="$NAME-$part" ;;
  esac
  sed -e "s|@NAME@|$NAME|g; s|@USER@|$(id -un)|g; s|@BASE@|$BASE|g; s|@PORT@|$PORT|g" \
    -e "s|@START@|$START|g; s|@DATA_FILE@|$DATA_FILE|g" "$file" | sudo tee "$UNIT_DIR/$target" >/dev/null
done
sudo systemctl daemon-reload
sudo systemd-analyze verify "$NAME.service" "$NAME-tunnel.service" "$NAME-bot.service" "$NAME-boot.service"

if [ ! -f "$JOURNALD_DIR/90-persistent.conf" ]; then
  sudo mkdir -p "$JOURNALD_DIR"
  sudo install -m 644 units/journald.conf "$JOURNALD_DIR/90-persistent.conf"
  sudo systemctl restart systemd-journald
  sudo journalctl --flush
fi

# Only the bot restarts on an update. The app and the tunnel keep their users and the link.
sudo systemctl enable --now "$NAME.service" "$NAME-tunnel.service"
sudo systemctl enable "$NAME-bot.service" "$NAME-boot.service"
sudo systemctl restart "$NAME-bot.service"
[ -z "$DATA_FILE" ] || sudo systemctl enable --now "$NAME-backup.timer"
echo "Installed $NAME. Now run: sudo systemctl start $NAME-boot.service"
