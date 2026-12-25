#!/usr/bin/env bash
# Sends the last log lines of a failed systemd unit to Telegram.
set -eu

UNIT="$1"
LOG=$(journalctl -b -u "$UNIT" -n 10 -o cat --no-pager | tail -c 3000)

printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$TG_BOT_TOKEN" |
  curl -sSf --config - --max-time 10 --retry 20 --retry-delay 30 --retry-all-errors -o /dev/null \
    --data-urlencode "chat_id=${TG_CHAT_ID}" --data-urlencode "text=FAILED: ${UNIT}

${LOG}"
