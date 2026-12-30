// Preload only in the managed run child. Block inside the real synchronous
// operations until the parent has requested shutdown, without changing a lock.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Server } from 'node:net';
import { DatabaseSync } from 'node:sqlite';

const point = process.env.PAUSE_AT;
const lock = 'data/life.sqlite.restore.lock';
const seen = new Set();
function visit(stage) {
  if (seen.has(stage)) return;
  seen.add(stage);
  appendFileSync('stages', stage + '\n');
  if (stage !== point) return;
  const operation = existsSync(lock) ? JSON.parse(readFileSync(lock, 'utf8')).operation : undefined;
  writeFileSync('paused', JSON.stringify({ pid: process.pid, operation }));
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 15_000;
  while (!existsSync('continue')) {
    if (Date.now() > deadline) throw new Error('Timed out at ' + stage);
    Atomics.wait(buffer, 0, 0, 10);
  }
}

const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
  if (sql.includes('PRAGMA journal_mode=WAL')) visit('open');
  const exclusive = sql.includes('BEGIN EXCLUSIVE') && this.location()?.endsWith('.lease.sqlite');
  if (exclusive) visit('before-exclusive');
  const result = exec.call(this, sql);
  if (exclusive) visit('after-exclusive');
  if (sql === 'COMMIT' && seen.has('after-exclusive')) visit('committed');
  return result;
};

const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  this.once('listening', () => visit('listening'));
  return listen.apply(this, args);
};
