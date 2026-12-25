#!/usr/bin/env bash
# Checks the app after a boot and sends the link to Telegram. It does not deploy.
# On a problem it exits 1. Then systemd sends the lines below to Telegram.
set -u

# Count the tries and not the time: the clock jumps when the Pi gets the network time.
HEALTH="FAILED"
for _ in $(seq 1 30); do
  if curl -sf --max-time 2 -o /dev/null "http://localhost:${PORT}${HEALTH_PATH}"; then HEALTH="OK"; break; fi
  sleep 1
done

URL=""
for _ in $(seq 1 90); do
  URL=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "/run/${NAME}-tunnel/tunnel.log" 2>/dev/null | grep -v '//api\.' | tail -n 1)
  [ -n "$URL" ] && break
  sleep 1
done

if [ "$HEALTH" = "FAILED" ] || [ -z "$URL" ]; then
  echo "PROBLEM after boot"
  echo "Health: $HEALTH"
  echo "Link: ${URL:-none, check ${NAME}-tunnel.service}"
  exit 1
fi

MSG="${NAME} is ONLINE

Link: ${URL}
Version: $(git -C "$BASE/app" log -1 --format='%h - %s')"

# The address holds the bot token, so it goes through stdin and not through the process list.
if ! printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$TG_BOT_TOKEN" |
  curl -sSf --config - --max-time 10 --retry 5 --retry-delay 5 --retry-all-errors -o /dev/null \
    --data-urlencode "chat_id=${TG_CHAT_ID}" --data-urlencode "text=${MSG}"; then
  echo "PROBLEM: the boot message was not sent. Link: ${URL}"
  exit 1
fi
