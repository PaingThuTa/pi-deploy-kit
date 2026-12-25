import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { commit, git, stubs, tempFolder } from './helpers.mjs';

const kit = new URL('..', import.meta.url).pathname;

function setup(t, extra = '') {
  const home = tempFolder(t);
  const repo = join(home, 'repo');
  const units = join(home, 'units');
  mkdirSync(repo);
  mkdirSync(units);
  git(repo, 'init', '-qb', 'main');
  commit(repo, 'ok');
  const config = join(home, 'input.env');
  writeFileSync(config, `NAME=my-app\nREPO=${repo}\nBRANCH=main\nPORT=8030\nSETUP="echo ran >> setup-log"\nSTART="/usr/bin/node server.mjs --x"\nHEALTH_PATH=/health\nDATA_FILE=db.json\n${extra}`);
  const calls = join(home, 'calls');
  const env = {
    HOME: home, UNIT_DIR: units, JOURNALD_DIR: join(home, 'journald'),
    PATH: stubs(home, {
      sudo: '[ "$1" = -n ] && shift; exec "$@"', ss: '[ -z "$PORT_BUSY" ] || echo LISTEN', 'systemd-analyze': '',
      systemctl: `echo "$@" >> ${calls}`, journalctl: '',
    }),
  };
  const run = (script, args, more = {}) => spawnSync(join(kit, script), args, { env: { ...env, ...more }, encoding: 'utf8' });
  const base = join(home, 'my-app');
  return { base, units, config, calls, run, install: (more) => run('install.sh', [config], more) };
}

const fillSecrets = (base) => writeFileSync(join(base, '.env'), 'TG_BOT_TOKEN=secret-token\nTG_CHAT_ID=42\n');

test('install stops for the secrets, then makes all services', (t) => {
  const { base, units, calls, install } = setup(t);
  const first = install();
  assert.equal(first.status, 1);
  assert.match(first.stderr, /fill in TG_BOT_TOKEN/);
  assert.equal(statSync(join(base, '.env')).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(units), []);

  fillSecrets(base);
  const second = install();
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(readdirSync(units).sort(), ['my-app-backup.service', 'my-app-backup.timer', 'my-app-boot.service',
    'my-app-bot.service', 'my-app-notify@.service', 'my-app-tunnel.service', 'my-app.service']);
  const all = readdirSync(units).map((name) => readFileSync(join(units, name), 'utf8')).join('');
  assert.doesNotMatch(all, /@[A-Z_]+@|secret-token/);
  assert.match(all, /ExecStart=\/usr\/bin\/node server\.mjs --x\n/);
  assert.doesNotMatch(second.stdout + second.stderr + readFileSync(calls, 'utf8'), /secret-token/);
});

test('an update keeps the deploy branch and does not restart the app', (t) => {
  const { base, calls, install } = setup(t);
  install();
  fillSecrets(base);
  install();
  const file = join(base, 'project.env');
  writeFileSync(file, readFileSync(file, 'utf8').replace('BRANCH=main', 'BRANCH=phase/2'));
  writeFileSync(calls, '');
  assert.equal(install().status, 0);
  assert.match(readFileSync(file, 'utf8'), /^BRANCH=phase\/2$/m);
  assert.doesNotMatch(readFileSync(calls, 'utf8'), /restart my-app(-tunnel)?\.service/);
  assert.equal(readFileSync(join(base, 'app/setup-log'), 'utf8'), 'ran\n');
});

test('install never touches a foreign service, a busy port or a bad name', (t) => {
  const { base, units, install, config } = setup(t);
  assert.match(install({ PORT_BUSY: '1' }).stderr, /port 8030 is in use/);
  writeFileSync(join(units, 'my-app.service'), '[Unit]\n');
  assert.match(install().stderr, /not from this kit/);
  assert.equal(readFileSync(join(units, 'my-app.service'), 'utf8'), '[Unit]\n');
  writeFileSync(config, readFileSync(config, 'utf8').replace('NAME=my-app', 'NAME=../x'));
  assert.match(install().stderr, /NAME must/);
  assert.equal(existsSync(base), false);
});

test('uninstall removes the services and keeps the files', (t) => {
  const { base, units, install, run } = setup(t);
  install();
  fillSecrets(base);
  install();
  const result = run('uninstall.sh', ['my-app']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(units), []);
  assert.ok(existsSync(join(base, 'app/state')));
});

test('backup copies changed JSON, refuses broken JSON and keeps 14 files', (t) => {
  const folder = tempFolder(t);
  const data = join(folder, 'db.json');
  const backup = () => spawnSync(process.execPath, [join(kit, 'bin/backup.mjs'), data, folder], { encoding: 'utf8' });
  const names = () => readdirSync(folder).filter((name) => name.startsWith('backup-')).sort();
  for (let day = 10; day < 25; day++) writeFileSync(join(folder, `backup-2020-01-${day}.json.gz`), 'old');
  writeFileSync(data, '{"a":');
  assert.notEqual(backup().status, 0);
  assert.equal(names().length, 15);
  writeFileSync(data, '{"a":1}');
  assert.equal(backup().status, 0);
  assert.equal(names().length, 14);
  const saved = names();
  assert.match(backup().stdout, /No change/);
  assert.deepEqual(names(), saved);
  assert.equal(gunzipSync(readFileSync(join(folder, names().at(-1)))).toString(), '{"a":1}');
});
