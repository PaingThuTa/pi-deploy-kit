import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { commit, git, stubs, tempFolder } from './helpers.mjs';

const listen = (server) => new Promise((done) => server.listen(0, '127.0.0.1', () => done(server.address().port)));

async function startBot(t) {
  const folder = tempFolder(t);
  const repo = join(folder, 'repo');
  const base = join(folder, 'my-app');
  mkdirSync(repo);
  mkdirSync(base);
  git(repo, 'init', '-qb', 'main');
  const first = commit(repo, 'ok 1');
  git(folder, 'clone', '-q', repo, join(base, 'app'));
  writeFileSync(join(base, 'project.env'), 'NAME=my-app\nBRANCH=main\nPORT=1\n');
  mkdirSync(join(folder, 'my-app-tunnel'));
  writeFileSync(join(folder, 'my-app-tunnel/tunnel.log'), 'x https://api.trycloudflare.com https://calm-river.trycloudflare.com |');

  // The app: a version with "bad" in its state is not healthy.
  const app = createServer((req, res) => {
    const state = readFileSync(join(base, 'app/state'), 'utf8');
    res.writeHead(req.url === '/health' && !state.includes('bad') ? 200 : 500).end(state);
  });
  const appPort = await listen(app);

  // Telegram: gives the queued updates to the bot and records what it sends.
  const queue = [];
  const sent = [];
  let updateId = 0;
  const telegram = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const method = req.url.split('/').at(-1);
    const params = JSON.parse(body);
    let result = true;
    if (method === 'sendMessage') sent.push(params);
    if (method === 'getUpdates') {
      if (params.timeout) {
        for (let i = 0; i < 100 && !queue.length; i++) await new Promise((done) => setTimeout(done, 10));
        result = queue.splice(0);
      } else result = [];
    }
    res.end(JSON.stringify({ ok: true, result }));
  });
  const telegramPort = await listen(telegram);

  const calls = join(folder, 'calls');
  const bot = spawn(process.execPath, [new URL('../bin/bot.mjs', import.meta.url).pathname], {
    env: {
      PATH: stubs(folder, { sudo: `echo "$@" >> ${calls}`, journalctl: 'echo "log of $2"' }),
      NAME: 'my-app', BASE: base, PORT: String(appPort), HEALTH_PATH: '/health', HEALTH_TRIES: '1',
      SETUP: 'if grep -q broken state; then echo no install >&2; exit 1; fi',
      TG_BOT_TOKEN: 'token', TG_CHAT_ID: '42', TELEGRAM_API: `http://127.0.0.1:${telegramPort}`, RUN_DIR: folder,
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  t.after(() => {
    bot.kill();
    for (const server of [app, telegram]) { server.close(); server.closeAllConnections(); }
  });

  const nextMessage = async (count) => {
    for (let i = 0; i < 500 && sent.length < count; i++) await new Promise((done) => setTimeout(done, 20));
    assert.ok(sent.length >= count, 'the bot did not answer');
    return sent.at(-1);
  };
  const push = (update) => queue.push({ update_id: ++updateId, ...update });
  const date = () => Math.floor(Date.now() / 1000);
  return {
    repo, first, sent, calls,
    head: () => git(join(base, 'app'), 'rev-parse', 'HEAD'),
    checkedOut: () => git(join(base, 'app'), 'rev-parse', '--abbrev-ref', 'HEAD'),
    deployBranch: () => readFileSync(join(base, 'project.env'), 'utf8').match(/BRANCH=(.*)/)[1],
    async say(text, from = 42) {
      const count = sent.length + 1;
      push({ message: { text, date: date(), from: { id: from }, chat: { id: 42 } } });
      return from === 42 ? nextMessage(count) : null;
    },
    async press(message, button = 0) {
      const count = sent.length + (button ? 1 : 2); // a confirm sends "Running" first
      const { callback_data: data } = message.reply_markup.inline_keyboard[0][button];
      push({ callback_query: { id: '1', data, from: { id: 42 }, message: { message_id: 1, chat: { id: 42 } } } });
      return nextMessage(count);
    },
  };
}

test('deploy, then rollback', async (t) => {
  const bot = await startBot(t);
  assert.match((await bot.say('/deploy')).text, /Already up to date/);
  const second = commit(bot.repo, 'ok 2');
  const question = await bot.say('/deploy');
  assert.match(question.text, /state ok 2/);
  assert.equal(bot.head(), bot.first); // nothing changes before the confirmation
  assert.match((await bot.press(question)).text, /Done/);
  assert.equal(bot.head(), second);
  assert.match(readFileSync(bot.calls, 'utf8'), /systemctl restart my-app\.service/);
  assert.match((await bot.press(await bot.say('/rollback'))).text, /Done/);
  assert.equal(bot.head(), bot.first);
});

test('a failed branch change restores the version and the deploy branch', async (t) => {
  const bot = await startBot(t);
  for (const [branch, state] of [['unhealthy', 'bad'], ['no-setup', 'broken']]) {
    git(bot.repo, 'checkout', '-qb', branch);
    commit(bot.repo, state);
    assert.match((await bot.press(await bot.say(`/branch ${branch}`))).text, /old version is back[\s\S]*Health: <b>OK/);
    assert.equal(bot.head(), bot.first);
    assert.equal(bot.checkedOut(), 'main');
    assert.equal(bot.deployBranch(), 'main');
  }
});

test('a good branch change becomes the deploy branch', async (t) => {
  const bot = await startBot(t);
  git(bot.repo, 'checkout', '-qb', 'phase/2');
  const next = commit(bot.repo, 'ok 3');
  await bot.press(await bot.say('/branch phase/2'));
  assert.deepEqual([bot.head(), bot.checkedOut(), bot.deployBranch()], [next, 'phase/2', 'phase/2']);
});

test('strangers, cancel and used buttons change nothing', async (t) => {
  const bot = await startBot(t);
  commit(bot.repo, 'ok 2');
  await bot.say('/status', 7);
  const question = await bot.say('/deploy');
  assert.equal(bot.sent.length, 1); // no answer to the stranger
  assert.match((await bot.press(question, 1)).text, /Cancelled/);
  assert.match((await bot.press(question, 1)).text, /expired/);
  assert.equal(bot.head(), bot.first);
});

test('status, logs and branches', async (t) => {
  const bot = await startBot(t);
  const { text } = await bot.say('/status');
  assert.match(text, /my-app: ALL OK/);
  assert.match(text, /Link: https:\/\/calm-river\.trycloudflare\.com/);
  assert.match((await bot.say('/logs tunnel')).text, /log of my-app-tunnel\.service/);
  assert.match((await bot.say('/logs $(id)')).text, /Use/);
  assert.match((await bot.say('/branch --upload-pack=x')).text, /\/branch main/);
});
