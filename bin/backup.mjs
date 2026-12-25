// Saves a checked, compressed copy of one JSON file and keeps the newest 14 copies.
// It makes no copy when nothing changed, so an idle Pi does not push out the older versions.
// The app must replace the file with a rename. Then a read always gets a complete file.
//
//   node backup.mjs <data file> <backup folder>
import { closeSync, fsyncSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

const KEEP = 14;
const [dataFile, backupDir] = process.argv.slice(2);

const raw = readFileSync(dataFile);
JSON.parse(raw); // a broken file must not become a backup

// Names hold the date, so name order is age order. Other files in the folder stay.
const copies = readdirSync(backupDir).filter((name) => /^backup-.+\.json\.gz$/.test(name)).sort();
if (copies.length && isCopyOf(join(backupDir, copies.at(-1)))) {
  console.log(`No change since ${copies.at(-1)}.`);
  process.exit(0);
}

const stamp = new Date().toISOString().replaceAll(':', '-');
const file = join(backupDir, `backup-${stamp}.json.gz`);
const fd = openSync(`${file}.tmp`, 'w', 0o600);
try {
  writeFileSync(fd, gzipSync(raw));
  fsyncSync(fd);
} finally {
  closeSync(fd);
}
if (!gunzipSync(readFileSync(`${file}.tmp`)).equals(raw)) throw new Error('The backup is not equal to the data file.');
renameSync(`${file}.tmp`, file);

for (const name of [...copies, basename(file)].slice(0, -KEEP)) unlinkSync(join(backupDir, name));
console.log(`Saved ${file} (${raw.length} bytes before compression).`);

function isCopyOf(copy) {
  try {
    return gunzipSync(readFileSync(copy)).equals(raw);
  } catch {
    return false; // An unreadable copy needs a new one.
  }
}
