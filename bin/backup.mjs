// Saves a checked, compressed copy of one JSON file and keeps the newest 14 copies.
// The app must replace the file with a rename. Then a read always gets a complete file.
//
//   node backup.mjs <data file> <backup folder>
import { closeSync, fsyncSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

const KEEP = 14;
const [dataFile, backupDir] = process.argv.slice(2);

const raw = readFileSync(dataFile);
JSON.parse(raw); // a broken file must not become a backup

const stamp = new Date().toISOString().replaceAll(':', '-');
const file = join(backupDir, `daily-${stamp}.json.gz`);
const fd = openSync(`${file}.tmp`, 'w', 0o600);
try {
  writeFileSync(fd, gzipSync(raw));
  fsyncSync(fd);
} finally {
  closeSync(fd);
}
if (!gunzipSync(readFileSync(`${file}.tmp`)).equals(raw)) throw new Error('The backup is not equal to the data file.');
renameSync(`${file}.tmp`, file);

// Names hold the date, so name order is age order. Other files in the folder stay.
const old = readdirSync(backupDir).filter((name) => /^daily-.+\.json\.gz$/.test(name)).sort().slice(0, -KEEP);
for (const name of old) unlinkSync(join(backupDir, name));
console.log(`Saved ${file} (${raw.length} bytes before compression).`);
