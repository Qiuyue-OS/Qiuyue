import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from '../src/store.js';
import { ownDrawing, recordDrawingFile } from '../src/store/drawing-files.js';

/** Simulate a crash after the original's verified rename, before catalog registration. */
export function stageDrawingOriginal(store: Store, dir: string, id: string, png: Buffer) {
  ownDrawing(store.db, id, dir);
  const name = id.slice(8) + '.png';
  const temp = join(dir, name + '.' + crypto.randomUUID() + '.tmp');
  writeFileSync(temp, png, { flag: 'wx' });
  recordDrawingFile(store.db, id, temp, png, name);
  renameSync(temp, join(dir, name));
}
