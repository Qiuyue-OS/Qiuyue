import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { publishNewFile } from '../platform-io.js';

export const RESTORE_GUARD_SUFFIX = '.restore.guard.sqlite';
export const RESTORE_LOCK_SUFFIX = '.restore.lock';

export class RestoreUnavailable extends Error {
  constructor(cause?: unknown) {
    super('Offline restore is already in progress or was interrupted. Verify the profile and safety backup before restarting. / 正在恢复或恢复已中断，请先核对资料和安全备份。', { cause });
  }
}

function present(file: string) {
  return lstatSync(file, { throwIfNoEntry: false });
}

export function assertNoOfflineOperation(path: string) {
  for (const suffix of [RESTORE_LOCK_SUFFIX, '.identities.lock', '.apps-migrate.lock']) {
    if (present(path + suffix)) throw new Error(`Another offline operation is already in progress (${path + suffix}).`);
  }
}

// A short startup lock can disappear between lstat and read. Unknown or
// truncated records are never proof that an interrupted restore is safe.
function checkRestoreMarker(path: string) {
  const file = path + RESTORE_LOCK_SUFFIX;
  const stat = present(file);
  if (!stat) return;
  if (!stat.isFile()) throw new RestoreUnavailable();
  try {
    const { operation } = JSON.parse(readFileSync(file, 'utf8'));
    if (operation === 'open' || operation === 'acquire lease') return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new RestoreUnavailable();
}

/** A permanent, empty rollback-mode SQLite file. BEGIN alone is deferred:
 * force a schema read to hold SHARED until the caller disposes the connection.
 * No transaction writes pages. Never unlink or replace this inode. */
export function databaseGuard(path: string, mode: 'read' | 'preview' | 'restore' = 'read') {
  if (path === ':memory:') return;
  let guard: DatabaseSync | undefined;
  try {
    // Readers and Store may also be given a symlink to a real profile.
    if (mode === 'read' && present(path)?.isSymbolicLink()) path = realpathSync(path);
    const file = path + RESTORE_GUARD_SUFFIX;
    const stat = present(file);
    if (!stat && mode === 'preview' && !present(path)) return;
    if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0)) throw new RestoreUnavailable();
    if (['-wal', '-shm', '-journal'].some(suffix => present(file + suffix))) throw new RestoreUnavailable();
    if (!stat) {
      if (mode === 'read') checkRestoreMarker(path);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    guard = new DatabaseSync(file, { readOnly: !!stat && mode !== 'restore' });
    guard.exec(mode === 'restore' ? 'BEGIN EXCLUSIVE' : 'BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1');
    if (mode === 'read') checkRestoreMarker(path);
    return guard;
  } catch (error) {
    guard?.close();
    throw new RestoreUnavailable(error);
  }
}

/** Serialize opening a SQLite file and taking its lease with the entire offline restore.
 * After startup the committed daemon lease takes over from this short-lived lock. */
export function lockDatabase(path: string, operation: 'open' | 'acquire lease'): () => void {
  if (path === ':memory:') return () => {};
  const lock = path + RESTORE_LOCK_SUFFIX;
  // Publish the complete operation atomically. A concurrent reader must
  // never mistake our own open/lease record for a truncated restore record.
  const temp = lock + '.' + crypto.randomUUID() + '.tmp';
  writeFileSync(temp, JSON.stringify({ pid: process.pid, operation, startedAt: new Date().toISOString() }) + '\n',
    { flag: 'wx', mode: 0o600 });
  try {
    publishNewFile(temp, lock, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`A database open or offline restore is already in progress (${lock}).`);
    }
    throw error;
  } finally { rmSync(temp); }
  const release = () => rmSync(lock);
  try {
    if (present(path + '.identities.lock') || present(path + '.apps-migrate.lock')) {
      throw new Error('An offline migration is in progress.');
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

/** Upgrade our existing wx records in place, so even older binaries and
 * migration tools keep seeing a lock throughout publication and after death. */
export function lockRestore(databases: string[]) {
  const releases = new DisposableStack();
  const markers: { path: string; fd: number; assertOwner: () => void }[] = [];
  let publishing = false;
  try {
    for (const db of databases) {
      const path = db + RESTORE_LOCK_SUFFIX;
      const fd = openSync(path, 'wx', 0o600);
      const assertOwner = () => {
        const owner = fstatSync(fd, { bigint: true });
        const current = lstatSync(path, { bigint: true });
        if (current.dev !== owner.dev || current.ino !== owner.ino || current.nlink !== 1n) throw new RestoreUnavailable();
      };
      releases.defer(() => {
        try { if (!publishing) assertOwner(); }
        finally { closeSync(fd); }
        if (!publishing) rmSync(path);
      });
      markers.push({ path, fd, assertOwner });
      writeFileSync(fd, JSON.stringify({ operation: 'restore', phase: 'preflight', pid: process.pid }) + '\n');
      if (present(db + '.identities.lock') || present(db + '.apps-migrate.lock')) {
        throw new Error('An offline migration is in progress.');
      }
    }
  } catch (error) {
    releases.dispose();
    throw error;
  }
  return {
    begin(safetyBackupDir: string | undefined) {
      const record = Buffer.from(JSON.stringify({
        operation: 'restore', phase: 'publishing', restoreId: crypto.randomUUID(),
        pid: process.pid, startedAt: new Date().toISOString(), databases, safetyBackupDir: safetyBackupDir ?? null,
      }) + '\n');
      for (const { path, fd, assertOwner } of markers) {
        assertOwner();
        if (writeSync(fd, record, 0, record.length, 0) !== record.length) throw new Error('Incomplete restore marker.');
        fsyncSync(fd);
        if (process.platform !== 'win32') {
          const dir = openSync(dirname(path), 'r');
          try { fsyncSync(dir); } finally { closeSync(dir); }
        }
      }
      publishing = true;
    },
    verified() { publishing = false; },
    [Symbol.dispose]() { releases.dispose(); },
  };
}
