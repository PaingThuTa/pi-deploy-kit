# Set up a project on a Raspberry Pi

This guide is for an agent. Do the steps in order. Stop at the first step that fails.

## Rules

- Never ask for the bot token in the chat. Never read or print `.env` or `app.env` on the Pi.
- Show the user the filled `project.env` and the commands. Change the Pi only after a yes.
- Other projects can run on the same Pi. Do not stop, change or restart them.
- Do not reboot the Pi without a separate yes. A reboot stops all projects.

## 1. Ask the user

- The SSH address of the Pi, the project repo and the branch.
- A new Telegram bot for this project. The user makes it with `@BotFather`. Two projects cannot share one bot.
- Is the app safe to show to the internet? The tunnel link is public, and anyone with the link can open it.

## 2. Check the Pi (read-only)

```sh
node --version; git --version; cloudflared --version; sudo -n true && echo "sudo ok"
ss -ltn; ls ~ /etc/systemd/system; free -h; df -h /; vcgencmd get_throttled
git ls-remote <REPO>
```

- `node`, `git` and `cloudflared` must be in `/usr/bin`. If one is missing, show the official install steps and ask.
- `git ls-remote` must work without a password. For a private repo, use a read-only deploy key.

## 3. Check the project

- `START` runs it without a build tool or a watcher. If it needs a build, put the build in `SETUP`.
- It listens on `PORT` from the environment.
- `HEALTH_PATH` answers with status 200. If no such path exists, propose a small change in the project.
- It writes its data to `DATA_DIR` from the environment, and not to the code folder.
- For `DATA_FILE`, it must replace the JSON file with a rename. The kit has no backup for a database. Tell the user.
- It must not serve `.git`, its source code or its data.
- If it listens on all addresses, devices on the home network can open it without the tunnel. Prefer `127.0.0.1`.

## 4. Fill the settings

Copy `project.env.example` to `<NAME>.env` and fill it. It must hold no secrets. Show it to the user.

## 5. Install (CHANGE)

On the computer:

```sh
scp -r pi-deploy-kit <user>@<pi>:
```

On the Pi:

```sh
cd ~/pi-deploy-kit && ./install.sh <NAME>.env
```

The first run stops and asks for the secrets. The user types them on the Pi with `nano ~/<NAME>/.env`:

- `TG_BOT_TOKEN` comes from `@BotFather`.
- `TG_CHAT_ID` and `TG_USER_ID` are the user's Telegram number. In a private chat they are the same.
- The user must send `/start` to the bot first, or it cannot write to them.

Secrets of the app go in `~/<NAME>/app.env`, with mode `600`. Then run `install.sh` again.

## 6. Test

```sh
sudo systemctl start <NAME>-boot
sudo systemctl start <NAME>-notify@boot
sudo systemctl start <NAME>-backup      # only with DATA_FILE, after the app wrote its file
systemctl --no-pager status '<NAME>*' | grep -E 'service -|Active'
```

- [ ] Telegram has the ONLINE message with a link, and one FAILED message from the test.
- [ ] The link opens on a phone without Wi-Fi.
- [ ] `/status` says ALL OK. `/logs`, `/logs tunnel` and `/logs bot` show lines.
- [ ] The newest file in `~/<NAME>/backups` opens with `gunzip -c`.
- [ ] Other projects on the Pi still run.

Tell the user which checks passed, which failed and which did not run.

## Restore a backup (CHANGE, stops the app)

```sh
cd ~/<NAME>; umask 077
gunzip -c backups/backup-<date>.json.gz > data/restore.tmp
node -e 'JSON.parse(require("fs").readFileSync("data/restore.tmp"))' && echo READY
```

Continue only after `READY`:

```sh
sudo systemctl stop <NAME>
cp -p data/<DATA_FILE> backups/before-restore-$(date +%Y%m%d-%H%M%S).json
mv data/restore.tmp data/<DATA_FILE>
sudo systemctl start <NAME>
```

## Remove a project (CHANGE)

`./uninstall.sh <NAME>` removes the services. It keeps the code, the data and the backups.
The log setting stays, because all projects use it: `/etc/systemd/journald.conf.d/90-persistent.conf`.

## Update the kit

Copy the new kit and run `./install.sh <NAME>.env` again. It restarts only the bot.
A change of `START`, `PORT` or the app service needs `/restart`. A change of the tunnel needs `/tunnel`.

## Good to know

- The free tunnel link changes at each tunnel restart and each reboot.
- The Pi has no clock without power. Use `journalctl -o short-monotonic` to measure time after a boot.
- `MemoryMax=` has no effect while `/proc/cmdline` has `cgroup_disable=memory`.
- Backups are on the SD card of the Pi. If the card fails, they are lost.
- The bot has only general commands. Add a project command to `COMMANDS` in `~/<NAME>/bin/bot.mjs`, and keep a copy in the
  project repo. An update of the kit replaces this file.
