// Telegram bot that runs one project on a Raspberry Pi. It has no dependencies.
// The settings come from project.env, the secrets from .env, both through systemd.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { freemem, uptime } from 'node:os';

const { NAME, BASE, PORT, SETUP, HEALTH_PATH, TG_BOT_TOKEN, TG_CHAT_ID } = process.env;
const TG_USER_ID = process.env.TG_USER_ID || TG_CHAT_ID;
for (const [key, value] of Object.entries({ NAME, BASE, PORT, HEALTH_PATH, TG_BOT_TOKEN, TG_CHAT_ID })) {
  if (!value) {
    console.error(`Missing ${key}.`);
    process.exit(1);
  }
}

const TELEGRAM = process.env.TELEGRAM_API || 'https://api.telegram.org'; // the test uses a local server
const RUN_DIR = process.env.RUN_DIR || '/run';
const HEALTH_TRIES = Number(process.env.HEALTH_TRIES) || 20;
const APP_DIR = `${BASE}/app`;
const CONFIG_FILE = `${BASE}/project.env`;
const PREVIOUS_FILE = `${BASE}/previous-version`;
const SERVICES = { app: `${NAME}.service`, tunnel: `${NAME}-tunnel.service`, bot: `${NAME}-bot.service` };
// The name goes into git commands and the config file, so only plain names are accepted.
const BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const MAX_AGE_S = 60;
const confirms = new Map();

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const escapeHtml = (value) => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const code = (value) => `<code>${escapeHtml(value)}</code>`;

function run(bin, args, timeout = 60_000) {
  return execFileSync(bin, args, { cwd: APP_DIR, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
const git = (...args) => run('git', args);
const systemctl = (action, service) => run('sudo', ['-n', 'systemctl', action, service]);

// ---------------------------------------------------------------------------
// Telegram
// ---------------------------------------------------------------------------

async function telegram(method, body) {
  const res = await fetch(`${TELEGRAM}/bot${TG_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(40_000),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(`Telegram ${method} failed: ${data.description || res.status}`);
  return data.result;
}

function send(text, extra = {}) {
  return telegram('sendMessage', {
    chat_id: TG_CHAT_ID, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra,
  });
}

/** Asks first. `action` runs after the confirm button and returns the result message. */
async function confirm(label, detail, action) {
  const token = randomBytes(6).toString('hex');
  confirms.set(token, { label, action, expiresAt: Date.now() + MAX_AGE_S * 1000 });
  await send(`<b>Confirm: ${escapeHtml(label)}</b>\n\n${detail}\n\n<i>Expires in ${MAX_AGE_S} s</i>`, {
    reply_markup: { inline_keyboard: [[
      { text: 'Confirm', callback_data: `ok:${token}` },
      { text: 'Cancel', callback_data: `cancel:${token}` },
    ]] },
  });
}

// ---------------------------------------------------------------------------
// State of the project
// ---------------------------------------------------------------------------

async function isHealthy(tries = 1) {
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(1000);
    try {
      const res = await fetch(`http://localhost:${PORT}${HEALTH_PATH}`, { signal: AbortSignal.timeout(2500) });
      if (res.ok) return true;
    } catch {
      // The app does not answer yet.
    }
  }
  return false;
}

/** True when the app shows its git folder to the internet. */
async function showsGitFolder() {
  try {
    const res = await fetch(`http://localhost:${PORT}/.git/config`, { signal: AbortSignal.timeout(2500) });
    return res.ok && (await res.text()).includes('[core]');
  } catch {
    return false; // The health line reports an app that does not answer.
  }
}

function publicUrl() {
  try {
    const log = readFileSync(`${RUN_DIR}/${NAME}-tunnel/tunnel.log`, 'utf8');
    return (log.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/g) || []).filter((url) => !url.includes('//api.')).at(-1) || null;
  } catch {
    return null;
  }
}

const deployBranch = () => readFileSync(CONFIG_FILE, 'utf8').match(/^BRANCH="?([^"\n]+)"?$/m)[1];

function saveDeployBranch(branch) {
  const text = readFileSync(CONFIG_FILE, 'utf8').replace(/^BRANCH=.*$/m, `BRANCH=${branch}`);
  writeFileSync(`${CONFIG_FILE}.tmp`, text);
  renameSync(`${CONFIG_FILE}.tmp`, CONFIG_FILE);
}

const currentVersion = () => ({ branch: git('rev-parse', '--abbrev-ref', 'HEAD'), commit: git('rev-parse', 'HEAD') });
const describe = ({ branch, commit }) => `${code(git('log', '-1', '--format=%h %s', commit))} on ${code(branch)}`;

async function statusText() {
  const [healthy, gitIsPublic] = await Promise.all([isHealthy(), showsGitFolder()]);
  const url = publicUrl();
  const temperature = existsSync('/sys/class/thermal/thermal_zone0/temp')
    ? `${(Number(readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8')) / 1000).toFixed(1)}°C` : 'unknown';
  return [
    `<b>${escapeHtml(NAME)}: ${healthy && url && !gitIsPublic ? 'ALL OK' : 'PROBLEM'}</b>`,
    ...(gitIsPublic ? ['<b>WARNING: /.git is PUBLIC</b>'] : []),
    '',
    `Health: ${healthy ? 'OK' : '<b>FAILED</b>'}`,
    `Link: ${url || 'not ready'}`,
    `Version: ${describe(currentVersion())}`,
    `Deploy branch: ${code(deployBranch())}`,
    '',
    `Pi: ${temperature}, ${(freemem() / 2 ** 30).toFixed(1)} GB RAM free, ${run('df', ['-h', '/']).split('\n')[1].split(/\s+/)[3]} disk free, up ${Math.floor(uptime() / 3600)} h`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Deploy
// ---------------------------------------------------------------------------

/** Puts one version in the code folder, starts it, and says if it is healthy. */
async function startVersion({ branch, commit }) {
  git('checkout', '-f', '-B', branch, commit);
  if (SETUP) run('bash', ['-c', SETUP], 600_000);
  systemctl('restart', SERVICES.app);
  return isHealthy(HEALTH_TRIES);
}

/** Starts `next`. If that fails, the old version comes back and the deploy branch does not change. */
async function switchVersion(next) {
  const old = currentVersion();
  let problem = null;
  try {
    if (!await startVersion(next)) problem = 'The health check failed.';
  } catch (error) {
    problem = error.message;
  }
  if (problem) {
    const recovered = await startVersion(old);
    return `<b>FAILED. The old version is back.</b>\n\n<pre>${escapeHtml(problem.slice(0, 1500))}</pre>\nNow: ${describe(old)}\nHealth: <b>${recovered ? 'OK' : 'FAILED'}</b>`;
  }
  writeFileSync(PREVIOUS_FILE, JSON.stringify(old));
  saveDeployBranch(next.branch);
  return `<b>Done</b>\n\n${describe(old)}\nto ${describe(next)}\nHealth: <b>OK</b>`;
}

async function askDeploy(branch) {
  git('fetch', 'origin', `refs/heads/${branch}`);
  const next = { branch, commit: git('rev-parse', 'FETCH_HEAD') };
  const now = currentVersion();
  if (now.commit === next.commit && now.branch === branch) return send(`<b>Already up to date</b>\n${describe(now)}`);
  const commits = git('log', '--format=%h %s', '-n', '10', `HEAD..${next.commit}`);
  return confirm(
    `deploy ${branch}`,
    `Now: ${describe(now)}\nNext: ${describe(next)}\n<blockquote>${escapeHtml(commits.slice(0, 2000)) || 'No new commits. This goes back to an older version.'}</blockquote>`,
    () => switchVersion(next),
  );
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const COMMANDS = {
  status: ['Health, link, version and Pi', async () => send(await statusText())],
  logs: ['Last log lines: /logs app, tunnel or bot', async (which = 'app') => {
    if (!Object.hasOwn(SERVICES, which)) return send('Use <code>/logs app</code>, <code>/logs tunnel</code> or <code>/logs bot</code>.');
    const log = run('journalctl', ['-u', SERVICES[which], '-n', '40', '-o', 'short', '--no-pager']);
    return send(`<b>Log: ${which}</b>\n<pre>${escapeHtml(log.slice(-3000)) || 'empty'}</pre>`);
  }],
  deploy: ['Show new commits and deploy them', async () => askDeploy(deployBranch())],
  branch: ['List branches, or deploy one: /branch name', async (name) => {
    const names = git('ls-remote', '--heads', 'origin').split('\n').map((line) => line.split('refs/heads/')[1])
      .filter((branch) => branch && BRANCH_NAME.test(branch));
    if (names.includes(name)) return askDeploy(name);
    return send(`<b>Branches</b>\n${names.map((branch) => code(`/branch ${branch}`)).join('\n')}`);
  }],
  rollback: ['Go back to the version before the last change', async () => {
    if (!existsSync(PREVIOUS_FILE)) return send('No earlier version is saved.');
    const previous = JSON.parse(readFileSync(PREVIOUS_FILE, 'utf8'));
    return confirm('rollback', `Next: ${describe(previous)}`, () => switchVersion(previous));
  }],
  restart: ['Restart the app', async () => confirm('restart', 'Users lose their connection.', async () => {
    systemctl('restart', SERVICES.app);
    return `<b>Restarted</b>\nHealth: <b>${await isHealthy(HEALTH_TRIES) ? 'OK' : 'FAILED'}</b>`;
  })],
  tunnel: ['Restart the tunnel (new link)', async () => confirm('tunnel restart', 'The public link changes.', async () => {
    systemctl('restart', SERVICES.tunnel);
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      if (publicUrl()) return `<b>Tunnel restarted</b>\n${publicUrl()}`;
    }
    return 'No link after 30 s. See <code>/logs tunnel</code>.';
  })],
  reboot: ['Reboot the Pi (all projects)', async () => confirm('reboot', 'This stops <b>all</b> projects on the Pi for a short time.', async () => {
    await send('Rebooting.');
    run('sudo', ['-n', 'reboot']);
  })],
  help: ['Show the commands', async () => send(Object.entries(COMMANDS).map(([name, [text]]) => `/${name} - ${text}`).join('\n'))],
};

async function onMessage({ text, date }) {
  if (!text || Date.now() / 1000 - date > MAX_AGE_S) return;
  const [first, argument] = text.trim().split(/\s+/);
  const name = first.replace(/^\//, '').split('@')[0].toLowerCase();
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : COMMANDS.help;
  await command[1](argument);
}

async function onButton({ id, data, message }) {
  await telegram('answerCallbackQuery', { callback_query_id: id }).catch(() => {}); // only stops the spinner
  await telegram('editMessageReplyMarkup', {
    chat_id: TG_CHAT_ID, message_id: message.message_id, reply_markup: { inline_keyboard: [] },
  }).catch(() => {}); // each token works one time, so a button that stays does no harm
  const [answer, token] = String(data).split(':');
  const entry = confirms.get(token);
  confirms.delete(token);
  if (!entry || Date.now() > entry.expiresAt) return send('This confirmation expired. Send the command again.');
  if (answer !== 'ok') return send(`Cancelled: ${escapeHtml(entry.label)}`);
  await send(`Running: ${escapeHtml(entry.label)}`);
  const result = await entry.action();
  if (result) await send(result);
}

function isOwner(update) {
  const from = update.message || update.callback_query;
  const chat = update.message?.chat || update.callback_query?.message?.chat;
  return String(from?.from?.id) === TG_USER_ID && String(chat?.id) === TG_CHAT_ID;
}

/** The next update waits for this one, so two actions never run at the same time. */
async function handle(update) {
  if (!isOwner(update)) return;
  try {
    if (update.message) await onMessage(update.message);
    else await onButton(update.callback_query);
  } catch (error) {
    console.error(`Command failed: ${error.message}`);
    await send(`<b>Error</b>\n<pre>${escapeHtml(error.message.slice(0, 3000))}</pre>`).catch(() => {}); // it is in the log
  }
}

let offset = 0;
let failures = 0;
for (let ready = false; ;) {
  try {
    if (!ready) {
      // Skip old updates, so that an old command never runs again after a restart.
      const [last] = await telegram('getUpdates', { offset: -1, timeout: 0 });
      if (last) offset = last.update_id + 1;
      await telegram('setMyCommands', {
        commands: Object.entries(COMMANDS).map(([command, [description]]) => ({ command, description })),
      });
      ready = true;
      console.log('The bot is ready.');
    }
    const updates = await telegram('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query'] });
    failures = 0;
    for (const update of updates) {
      offset = update.update_id + 1;
      await telegram('getUpdates', { offset, timeout: 0, limit: 1 }).catch(() => {}); // a reboot must not repeat
      await handle(update);
    }
  } catch (error) {
    failures++;
    console.error(`Telegram poll failed (${failures}): ${error.message} ${error.cause?.code || ''}`);
    await sleep(Math.min(60_000, 1000 * 2 ** failures));
  }
}
