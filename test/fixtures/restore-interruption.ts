import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { restoreBackup } from '../../src/backup.js';

const { snapshot, config, target, file, fault } = JSON.parse(process.argv[2]!);
const rename = fs.renameSync;
const remove = fs.rmSync;
function interrupt() {
  if (fault === 'EIO') throw Object.assign(new Error('synthetic EIO'), { code: 'EIO' });
  // Tell the parent exactly where to observe us before delivering SIGKILL.
  fs.writeSync(1, 'publishing');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
fs.renameSync = (from, to) => {
  rename(from, to);
  if (to === file) interrupt();
};
fs.rmSync = (path, options) => {
  if (path === target + '-wal') {
    // Stand in for a stale companion, after the backup has closed SQLite.
    fs.writeFileSync(path, 'stale');
  }
  remove(path, options);
  if (path === file) interrupt();
};
syncBuiltinESMExports();
assert.throws(() => restoreBackup(snapshot, config), { code: 'EIO', message: 'synthetic EIO' });
// Remain alive until the parent proves that finally released the OS locks.
fs.writeSync(1, 'unwound');
process.stdin.resume();
