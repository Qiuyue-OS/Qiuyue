import type { Store } from '../store.js';
import { DrawingLibrary } from '../apps/gallery/store.js';
import { drawingForgotten, ownDrawing, registerDrawingWriter } from './drawing-files.js';
import { drawingParents } from './drawing-provenance.js';

/** Host-side compatibility storage for ADR-0018. Keep legacy files, pending jobs and
 * completion events in their original locations so paused and restored profiles
 * remain readable. No App gets a connection to the life database. */
export function galleryResources(store: Store) {
  return {
    open: (dir: string) => new DrawingLibrary(store.db, dir),
    writer: (dir: string) => registerDrawingWriter(store.db, dir),
    forgotten: (id: string) => drawingForgotten(store.db, id),
    reserve: (id: string, dir: string, events: string[]) => {
      const parents = drawingParents(store.db, events);
      ownDrawing(store.db, id, dir);
      return parents;
    },
    subscribeForgotten(listener: () => void) {
      return store.subscribe(notice => {
        if (notice.kind === 'trace' && notice.name === 'memory_forgotten') listener();
      });
    },
    transaction: (work: () => void) => store.transaction(work),
    legacyJobs: <T>() => store.setting<Record<string, T>>('drawingsUnderWay', {}),
    replaceLegacyJobs: (value: object) => store.setSetting('drawingsUnderWay', value),
    remnants: () => store.setting<Record<string, string[]>>('drawingRecoveryRemnants', {}),
    replaceRemnants: (value: Record<string, string[]>) => store.setSetting('drawingRecoveryRemnants', value),
    legacyReceipt: (key: string, text: string, data: object) =>
      store.receive({ key, kind: 'drawing', at: Date.now(), text, payload: { origin: 'self', ...data } }),
    log: (kind: string, data: unknown) => store.log(kind, data),
  };
}

export type GalleryResources = ReturnType<typeof galleryResources>;

/** The direct Store form is retained for standalone controllers and historical fixtures. */
export type GallerySource = Store | GalleryResources;
export const asGalleryResources = (value: GallerySource) => 'open' in value ? value : galleryResources(value);
