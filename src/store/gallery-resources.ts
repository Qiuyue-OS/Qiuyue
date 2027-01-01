import type { Store } from '../store.js';
import { DrawingLibrary } from '../apps/gallery/store.js';
import { ownDrawing } from './drawing-files.js';
import { drawingParents } from './drawing-provenance.js';

/** Host-side storage behind the drawing and gallery Apps (ADR-0018). No App gets a connection to the life database. */
export function galleryResources(store: Store) {
  return {
    open: (dir: string) => new DrawingLibrary(store.db, dir),
    reserve: (id: string, dir: string, events: string[]) => {
      const parents = drawingParents(store.db, events);
      ownDrawing(store.db, id, dir);
      return parents;
    },
    transaction: (work: () => void) => store.transaction(work),
    log: (kind: string, data: unknown) => store.log(kind, data),
  };
}

export type GalleryResources = ReturnType<typeof galleryResources>;

/** Standalone controllers and offline configuration inspection pass the Store itself. */
export type GallerySource = Store | GalleryResources;
export const asGalleryResources = (value: GallerySource) => 'open' in value ? value : galleryResources(value);
