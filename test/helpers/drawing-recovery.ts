import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DrawingsRuntimeHooks } from '../../src/apps/drawing/index.js';
import type { Store } from '../../src/store.js';
import { ownDrawing, recordDrawingFile } from '../../src/store/drawing-files.js';

/** What the host gives the drawing App's controller, backed directly by the Store. */
export function drawingHooks(store: Store): DrawingsRuntimeHooks {
  return {
    storage: {
      get: (key, fallback) => store.setting('app:drawing:' + key, fallback),
      set: (key, value) => store.setSetting('app:drawing:' + key, value),
    },
    publish: event => {
      store.receive({ key: 'app:drawing:event:' + event.key, kind: 'app:drawing:' + event.kind, at: event.at!, text: event.text,
        payload: { origin: event.origin, app: 'drawing', instance: 'drawing', data: event.data } });
    },
    background: work => { void work(new AbortController().signal); },
    lifetimeSignal: new AbortController().signal,
  };
}

/** Simulate a crash after the original's verified rename, before catalog registration. */
export function stageDrawingOriginal(store: Store, dir: string, id: string, png: Buffer) {
  ownDrawing(store.db, id, dir);
  const name = id.slice(8) + '.png';
  const temp = join(dir, name + '.' + crypto.randomUUID() + '.tmp');
  writeFileSync(temp, png, { flag: 'wx' });
  recordDrawingFile(store.db, id, temp, png, name);
  renameSync(temp, join(dir, name));
}
