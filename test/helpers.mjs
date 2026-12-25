import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function tempFolder(t) {
  const folder = mkdtempSync(join(tmpdir(), 'pi-kit-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

/** Shell scripts that stand in for the system commands of the Pi. */
export function stubs(folder, scripts) {
  const bin = join(folder, 'stubs');
  mkdirSync(bin);
  for (const [name, body] of Object.entries(scripts)) {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return `${bin}:${process.env.PATH}`;
}

export function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** A project repo. `state` is the content that the test app serves on /health. */
export function commit(repo, state) {
  writeFileSync(join(repo, 'state'), state);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', `state ${state}`);
  return git(repo, 'rev-parse', 'HEAD');
}
