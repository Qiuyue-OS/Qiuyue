import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { readSetting } from './queries.js';
import { digest, json } from './schema.js';

export const drawingIdPattern = /^drawing:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
export const drawingKeys = (id: string) => [id, 'app:drawing:event:' + id, 'app:gallery:event:' + id];
export const drawingForgotten = (db: DatabaseSync, id: string) =>
  Boolean(db.prepare('SELECT 1 FROM tombstones WHERE source_key=?').get(id));

const queueKey = 'drawingForgetCleanup';
type Fingerprint = { file: string; bytes: number; sha256: string };
type Ownership = {
  database: string; directory: string; root: string | null; thumbnails?: string;
  files: Record<string, Fingerprint>;
};
type Entry = { uuid: string; binding: string | null };
const databases = new WeakMap<DatabaseSync, string>();
const writers = new WeakMap<DatabaseSync, string>();
const profiles = new WeakMap<DatabaseSync, { directory: string; identity: string }>();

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

// Only a configured writer can authorize file access. A path from a restored database cannot.
export function registerDrawingWriter(db: DatabaseSync, directory: string) {
  writers.set(db, resolve(directory));
}

export function bindForgetProfile(db: DatabaseSync, directory: string, identity: string) {
  profiles.set(db, { directory: resolve(directory), identity });
}

function directoryOf(db: DatabaseSync) {
  return profiles.get(db)?.directory ?? writers.get(db);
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
  } catch { /* Unreadable, moved or substituted. Keep the original proof for cleanup. */ }
}

export function hasDrawingFiles(db: DatabaseSync, id: string) {
  const owner = ownerOf(db, id);
  return !!owner && Object.keys(owner.files).length > 0;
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

/** Capture the inode before rename as well as its final name, so an interrupted rename is recoverable. */
export function recordDrawingFile(db: DatabaseSync, id: string, path: string, data: Buffer, finalName?: string) {
  const owner = ownerOf(db, id);
  if (!owner || !verifiedRoot(db, owner)) throw new Error('Cannot verify drawing ownership.');
  const thumbnail = !finalName;
  const folder = thumbnail ? join(owner.directory, 'thumbnails') : owner.directory;
  if (resolve(dirname(path)) !== folder) throw new Error('Drawing path outside its original directory.');
  if (thumbnail) owner.thumbnails = directoryId(folder);
  const name = basename(path);
  const { stamp } = inspectFile(path, data);
  owner.files[thumbnail ? 'thumbnails/' + name : name] = stamp;
  if (finalName) owner.files[finalName] = stamp;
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

export function forgetScope(db: DatabaseSync) {
  return [databaseIdentity(db), profiles.get(db), directoryOf(db)];
}

export function drawingCleanupPending(db: DatabaseSync) {
  return !!db.prepare('SELECT 1 FROM settings WHERE key=?').get(queueKey);
}

export function ownershipVersion(db: DatabaseSync, id: string) {
  const owner = ownerOf(db, id);
  return owner ? digest([id, owner]) : null;
}

function isTemporary(name: string, uuid: string) {
  return name.startsWith(uuid + '.') &&
    /^(png|jpg|webp)\.[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.tmp$/.test(name.slice(uuid.length + 1));
}

function temporaryNames(dir: string, uuid: string) {
  // readdir must succeed. Glob treats an unreadable directory as an empty result.
  return readdirSync(dir).filter(name => isTemporary(name, uuid));
}

/** Legacy entries with no proof remain blocked. Never infer ownership from the current gallery. */
export function enqueueDrawingCleanup(db: DatabaseSync, ids: string[]) {
  if (!ids.length) return;
  const pending = readSetting<Entry[]>(db, queueKey, []);
  for (const id of ids) {
    const uuid = drawingIdPattern.exec(id)?.[1];
    if (!uuid) throw new Error('Invalid drawing ID.');
    const owner = ownerOf(db, id);
    if (owner) {
      // Old temporary names may predate per-file tracking. Only adopt at confirmation in a proven root.
      try {
        if (verifiedRoot(db, owner)) {
          for (const name of temporaryNames(owner.directory, uuid)) {
            owner.files[name] ??= inspectFile(join(owner.directory, name)).stamp;
          }
        }
      } catch { /* The committed queue must survive inaccessible directories. */ }
      storeOwner(db, id, owner);
    }
    pending.push({ uuid, binding: ownershipVersion(db, id) });
  }
  db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run(queueKey, json(pending));
}

function removeDrawing(db: DatabaseSync, owner: Ownership, uuid: string) {
  // A verified empty snapshot may have jobs, but no destination gallery directory yet.
  // Never adopt a directory created later at that path.
  if (owner.root === null) return owner.database === databaseIdentity(db) && directoryId(owner.directory) === undefined;
  if (!verifiedRoot(db, owner)) return false;
  const dir = owner.directory;
  const thumbnails = directoryId(join(dir, 'thumbnails'));
  if (owner.thumbnails && owner.thumbnails !== thumbnails) return false;
  const targets = [...temporaryNames(dir, uuid), ...['png', 'jpg', 'webp'].map(ext => uuid + '.' + ext)];
  if (thumbnails) targets.push('thumbnails/' + uuid + '.webp');
  const approved: string[] = [];
  for (const name of targets) {
    const path = join(dir, name);
    if (!lstatSync(path, { throwIfNoEntry: false })) continue;
    const expected = owner.files[name];
    if (!expected || (name.startsWith('thumbnails/') && !owner.thumbnails)) return false;
    if (!matchesFile(inspectFile(path).stamp, expected)) return false;
    approved.push(name);
  }
  // Check every sibling first. Recheck the binding immediately before each unlink.
  for (const name of approved) {
    if (!verifiedRoot(db, owner) || (owner.thumbnails && owner.thumbnails !== directoryId(join(dir, 'thumbnails')))) return false;
    const path = join(dir, name);
    if (identity(lstatSync(path, { bigint: true })) !== owner.files[name]!.file) return false;
    unlinkSync(path);
  }
  return !temporaryNames(dir, uuid).length && targets.every(name => !lstatSync(join(dir, name), { throwIfNoEntry: false }));
}

/** File deletion always follows the forget commit. A failed acknowledgement is safe to repeat. */
export function retryDrawingCleanup(db: DatabaseSync) {
  if (db.isTransaction) throw new Error('Drawing cleanup requires a committed transaction.');
  try {
    const queue = readSetting<Entry[]>(db, queueKey);
    if (!queue) return;
    const done: string[] = [];
    const remaining = queue.filter(entry => {
      const id = 'drawing:' + entry.uuid;
      if (!drawingIdPattern.test(id) || !entry.binding || !drawingForgotten(db, id)) return true;
      const owner = ownerOf(db, id);
      if (!owner || entry.binding !== digest([id, owner])) return true;
      try { if (!removeDrawing(db, owner, entry.uuid)) return true; }
      catch { return true; }
      done.push(id);
      return false;
    });
    if (!done.length) return;
    db.exec('BEGIN IMMEDIATE');
    const result = remaining.length
      ? db.prepare('UPDATE settings SET value=? WHERE key=? AND value=?').run(json(remaining), queueKey, json(queue))
      : db.prepare('DELETE FROM settings WHERE key=? AND value=?').run(queueKey, json(queue));
    if (result.changes) db.prepare('DELETE FROM drawing_owners WHERE id IN (SELECT value FROM json_each(?))').run(json(done));
    db.exec('COMMIT');
  } catch {
    if (db.isTransaction) db.exec('ROLLBACK');
  }
}

/** Called only under the restore locks after validating the destination tree and SQLite copy.
 * Never consult the source path. A matching filename in a different gallery is not evidence. */
export function rebindRestoredDrawings(db: DatabaseSync, directory: string, empty: boolean) {
  if (!hasOwners(db)) return;
  const root = directoryId(directory) ?? null;
  if (!root && !empty) return;
  const thumbnails = directoryId(join(directory, 'thumbnails'));
  const temporaries = new Map<string, string[]>();
  for (const name of root ? readdirSync(directory) : []) {
    const uuid = name.slice(0, 36);
    if (drawingIdPattern.test('drawing:' + uuid) && isTemporary(name, uuid)) {
      if (!temporaries.has(uuid)) temporaries.set(uuid, []);
      temporaries.get(uuid)!.push(name);
    }
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of db.prepare('SELECT id,data FROM drawing_owners').all()) {
      const id = String(row.id);
      const uuid = drawingIdPattern.exec(id)?.[1];
      if (!uuid) continue;
      const old: Ownership = JSON.parse(String(row.data));
      const files: Ownership['files'] = {};
      const names = [...(temporaries.get(uuid) ?? []), ...['png', 'jpg', 'webp'].map(ext => uuid + '.' + ext)];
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
