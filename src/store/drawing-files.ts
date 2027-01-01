import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, statSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { digest, json } from './schema.js';

export const drawingIdPattern = /^drawing:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
export const drawingKeys = (id: string) => [id, 'app:drawing:event:' + id, 'app:gallery:event:' + id];

type Fingerprint = { file: string; bytes: number; sha256: string };
type Ownership = {
  database: string; directory: string; root: string | null; thumbnails?: string;
  files: Record<string, Fingerprint>;
};
const databases = new WeakMap<DatabaseSync, string>();
export function databaseIdentity(db: DatabaseSync) {
  let identity = databases.get(db);
  if (!identity) {
    const file = db.location();
    const stat = file && statSync(file, { bigint: true });
    identity = stat ? digest([file, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]) : randomUUID();
    databases.set(db, identity);
  }
  return identity;
}

function identity(stat: BigIntStats) {
  return digest([String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);
}

function directoryId(path: string): string | undefined {
  const parent = dirname(path);
  if (parent !== path && !directoryId(parent)) return;
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe drawing directory.');
  return identity(stat);
}

function inspectFile(path: string, knownBytes?: Buffer) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('Unsafe drawing file.');
  const file = identity(stat);
  let bytes = knownBytes;
  if (!bytes) {
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (identity(fstatSync(fd, { bigint: true })) !== file) throw new Error('Drawing changed.');
      bytes = readFileSync(fd);
    } finally { closeSync(fd); }
  }
  const stamp: Fingerprint = { file, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  return { stamp, bytes };
}

function matchesFile(actual: Fingerprint, expected: Fingerprint) {
  return actual.file === expected.file && actual.bytes === expected.bytes && actual.sha256 === expected.sha256;
}

export function initializeDrawingOwners(db: DatabaseSync) {
  db.exec('CREATE TABLE IF NOT EXISTS drawing_owners(id TEXT PRIMARY KEY, data TEXT NOT NULL)');
}

function hasOwners(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='drawing_owners'").get();
}

function ownerOf(db: DatabaseSync, id: string): Ownership | undefined {
  if (!hasOwners(db)) return;
  const row = db.prepare('SELECT data FROM drawing_owners WHERE id=?').get(id);
  return row && JSON.parse(String(row.data));
}

function storeOwner(db: DatabaseSync, id: string, owner: Ownership) {
  db.prepare('INSERT OR REPLACE INTO drawing_owners(id,data) VALUES (?,?)').run(id, json(owner));
}

function verifiedRoot(db: DatabaseSync, owner: Ownership) {
  // Never follow an imported database's absolute path. Only restore can bind a copy to its destination.
  return owner.database === databaseIdentity(db) && !!owner.root && resolve(owner.directory) === owner.directory
    && directoryId(owner.directory) === owner.root;
}

/** Recovery must not confer ownership. Return the exact bytes checked against the
 * original pre-rename stamp, without ever calling the fresh-generation writer. */
export function verifiedDrawingOriginal(db: DatabaseSync, id: string, dir: string, extensions: string[]) {
  const uuid = drawingIdPattern.exec(id)?.[1];
  const owner = uuid && ownerOf(db, id);
  if (!owner || resolve(dir) !== owner.directory) return;
  try {
    if (!verifiedRoot(db, owner)) return;
    for (const extension of extensions) {
      const name = uuid + '.' + extension;
      const expected = owner.files[name];
      if (!expected) continue;
      const path = join(owner.directory, name);
      const stat = lstatSync(path, { bigint: true });
      if (identity(stat) !== expected.file || stat.size !== BigInt(expected.bytes)) return;
      const { stamp, bytes } = inspectFile(path);
      if (matchesFile(stamp, expected)) return { extension, bytes };
    }
  } catch { /* Unreadable, moved or substituted: nothing to recover. */ }
}

/** Bind once at dispatch, including jobs that may be interrupted before a catalog row exists. */
export function ownDrawing(db: DatabaseSync, id: string, dir: string) {
  if (!drawingIdPattern.test(id)) throw new Error('Invalid drawing ID.');
  const directory = resolve(dir);
  const previous = ownerOf(db, id);
  if (previous) {
    if (previous.directory !== directory || !verifiedRoot(db, previous)) throw new Error('Drawing location changed.');
    return;
  }
  if (!directoryId(directory)) mkdirSync(directory, { recursive: true });
  const root = directoryId(directory);
  if (!root) throw new Error('Cannot verify drawing directory.');
  initializeDrawingOwners(db);
  storeOwner(db, id, { database: databaseIdentity(db), directory, root, files: {} });
}

/** Capture an original's inode under its final name before the rename, so an interrupted catalog entry is recoverable. */
export function recordDrawingFile(db: DatabaseSync, id: string, path: string, data: Buffer, finalName?: string) {
  const owner = ownerOf(db, id);
  if (!owner || !verifiedRoot(db, owner)) throw new Error('Cannot verify drawing ownership.');
  const thumbnail = !finalName;
  const folder = thumbnail ? join(owner.directory, 'thumbnails') : owner.directory;
  if (resolve(dirname(path)) !== folder) throw new Error('Drawing path outside its original directory.');
  if (thumbnail) owner.thumbnails = directoryId(folder);
  const { stamp } = inspectFile(path, data);
  owner.files[finalName ?? 'thumbnails/' + basename(path)] = stamp;
  storeOwner(db, id, owner);
}

/** Existing bindings survive App reconfiguration, including ordinary soft-delete recovery. */
export function matchesDrawingDirectory(db: DatabaseSync, id: string, dir: string) {
  const owner = ownerOf(db, id);
  if (!owner) return true;
  return resolve(dir) === owner.directory && verifiedRoot(db, owner);
}

export function prepareThumbnail(db: DatabaseSync, id: string, dir: string) {
  const owner = ownerOf(db, id);
  if (!owner || !matchesDrawingDirectory(db, id, dir)) throw new Error('Drawing directory changed.');
  const thumbnails = join(owner.directory, 'thumbnails');
  const existing = directoryId(thumbnails);
  if (owner.thumbnails && existing !== owner.thumbnails) throw new Error('Thumbnail directory changed.');
  if (!existing) mkdirSync(thumbnails);
}

/** Called only under the restore locks after validating the destination tree and SQLite copy.
 * Never consult the source path. A matching filename in a different gallery is not evidence. */
export function rebindRestoredDrawings(db: DatabaseSync, directory: string, empty: boolean) {
  if (!hasOwners(db)) return;
  const root = directoryId(directory) ?? null;
  if (!root && !empty) return;
  const thumbnails = directoryId(join(directory, 'thumbnails'));
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of db.prepare('SELECT id,data FROM drawing_owners').all()) {
      const id = String(row.id);
      const uuid = drawingIdPattern.exec(id)?.[1];
      if (!uuid) continue;
      const old: Ownership = JSON.parse(String(row.data));
      const files: Ownership['files'] = {};
      const names = ['png', 'jpg', 'webp'].map(ext => uuid + '.' + ext);
      if (thumbnails) names.push('thumbnails/' + uuid + '.webp');
      for (const name of names) {
        const path = join(directory, name);
        if (!lstatSync(path, { throwIfNoEntry: false })) continue;
        const { stamp: actual } = inspectFile(path);
        if (old.files[name]?.sha256 === actual.sha256 && old.files[name]?.bytes === actual.bytes) files[name] = actual;
      }
      storeOwner(db, id, { database: databaseIdentity(db), directory, root, thumbnails, files });
    }
    db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run('galleryDirectory', json(directory));
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
