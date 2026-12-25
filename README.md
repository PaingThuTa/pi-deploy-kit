# pi-deploy-kit

Runs Node web apps on a Raspberry Pi, with a public link and one Telegram bot for each project.

Give an agent this repo, the repo of your project and the address of the Pi. Say: "Follow CLAUDE.md".

- The bot has `/status`, `/logs`, `/deploy`, `/branch`, `/rollback`, `/restart`, `/tunnel` and `/reboot`.
- A deploy that fails brings the old version back.
- A boot check sends the link. It never deploys.
- One JSON data file gets a backup each hour while the Pi is on, but only after a change. The newest 14 copies stay.

Tests: `node --test test/*.test.mjs`
