import type { DatabaseSync } from 'node:sqlite';
import { drawingIdPattern } from '../../src/store/drawing-files.js';
import { readSetting } from '../../src/store/queries.js';
import { digest, json } from '../../src/store/schema.js';

function ownerOf(db: DatabaseSync, id: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='drawing_owners'").get()) return;
  const data = db.prepare('SELECT data FROM drawing_owners WHERE id=?').get(id)?.data;
  return data && JSON.parse(String(data));
}

export function hasDrawingFiles(db: DatabaseSync, id: string) {
  const owner = ownerOf(db, id);
  return !!owner && Object.keys(owner.files).length > 0;
}

export function ownershipVersion(db: DatabaseSync, id: string) {
  const owner = ownerOf(db, id);
  return owner ? digest([id, owner]) : null;
}

export function enqueueDrawingCleanup(db: DatabaseSync, ids: string[]) {
  if (!ids.length) return;
  const key = 'drawingForgetCleanup';
  const pending = readSetting<unknown[]>(db, key, []);
  for (const id of ids) {
    const uuid = drawingIdPattern.exec(id)?.[1];
    if (!uuid) throw new Error('Invalid drawing ID.');
    pending.push({ uuid, binding: ownershipVersion(db, id) });
  }
  db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run(key, json(pending));
}
