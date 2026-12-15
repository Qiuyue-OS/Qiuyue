import { closeSync, existsSync, openSync, rmSync, writeFileSync } from 'node:fs';

/** Serialize opening a SQLite file and taking its lease with the entire offline restore.
 * After startup the committed daemon lease takes over from this short-lived lock. */
export function lockDatabase(path: string, operation: string): () => void {
  if (path === ':memory:') return () => {};
  const lock = path + '.restore.lock';
  let fd: number;
  try {
    fd = openSync(lock, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`A database open or offline restore is already in progress (${lock}).`);
    }
    throw error;
  }
  const release = () => rmSync(lock, { force: true });
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, operation, startedAt: new Date().toISOString() }) + '\n');
    if (existsSync(path + '.identities.lock') || existsSync(path + '.apps-migrate.lock')) {
      throw new Error('An offline migration is in progress.');
    }
    return release;
  } catch (error) {
    release();
    throw error;
  } finally {
    closeSync(fd);
  }
}
