import { fileURLToPath } from 'node:url';
import type { AppHost } from '../app-host.js';
import type { BuiltinAppRegistration } from '../app-registry.js';
import { asGalleryResources, type GallerySource } from '../store/gallery-resources.js';
import { DRAWING_MANIFEST, createDrawingRegistration, type DrawingAppDeps } from './drawing/index.js';
import { GALLERY_MANIFEST, createGalleryRegistration, type GalleryAppDeps } from './gallery/index.js';
import { WEB_READER_MANIFEST, createWebReaderRegistration, type WebReaderAppDeps } from './web-reader/index.js';
import { WEB_SEARCH_MANIFEST, createWebSearchRegistration, type WebSearchAppDeps } from './web-search/index.js';
import { WORKSPACE_MANIFEST, createWorkspaceRegistration, type WorkspaceAppDeps } from './workspace/index.js';

export {
  DRAWING_MANIFEST, GALLERY_MANIFEST, WEB_READER_MANIFEST, WEB_SEARCH_MANIFEST, WORKSPACE_MANIFEST,
  createDrawingRegistration, createGalleryRegistration, createWebReaderRegistration, createWebSearchRegistration,
  createWorkspaceRegistration,
};

export const BUILTIN_APP_MANIFESTS = Object.freeze({
  drawing: DRAWING_MANIFEST,
  gallery: GALLERY_MANIFEST,
  'web-reader': WEB_READER_MANIFEST,
  'web-search': WEB_SEARCH_MANIFEST,
  workspace: WORKSPACE_MANIFEST,
});

export type BuiltinAppId = keyof typeof BUILTIN_APP_MANIFESTS;
export const BUILTIN_APP_IDS = Object.freeze(Object.keys(BUILTIN_APP_MANIFESTS) as BuiltinAppId[]);

function withDirectory(registration: BuiltinAppRegistration): BuiltinAppRegistration {
  const directory = fileURLToPath(new URL(`./${registration.manifest.id}/`, import.meta.url));
  return { ...registration, directory };
}

/** Offline discovery needs only manifests and directories (ADR-0020). */
export function createStaticBuiltinRegistrations(): BuiltinAppRegistration[] {
  return BUILTIN_APP_IDS.map(id => withDirectory({
    manifest: BUILTIN_APP_MANIFESTS[id],
    definition() {
      throw new Error(`Built-in app "${id}" was registered via createStaticBuiltinRegistrations() without runtime dependencies.`);
    },
  }));
}

export interface BuiltinAppRuntimeDeps {
  readonly store: GallerySource;
  readonly host?: Pick<AppHost, 'listInstances'>;
  readonly semantics?: GalleryAppDeps['semantics'];
  readonly embedding?: Pick<GalleryAppDeps, 'searchThreshold'>;
  readonly image?: Pick<DrawingAppDeps, 'painter' | 'fetch' | 'resolveEventImage'>;
  readonly baseDir?: string;
  readonly defaultGalleryDir?: GalleryAppDeps['defaultDir'];
  readonly isDrawingEnabled?: GalleryAppDeps['isDrawingEnabled'];
  readonly fetchUrl?: WebReaderAppDeps['fetchUrl'];
  readonly onDrawingReady?: DrawingAppDeps['onReady'];
  readonly onGalleryReady?: GalleryAppDeps['onReady'];
  readonly onWorkspaceReady?: WorkspaceAppDeps['onReady'];
  readonly drawing?: Partial<DrawingAppDeps>;
  readonly gallery?: Partial<GalleryAppDeps>;
  readonly webReader?: WebReaderAppDeps;
  readonly webSearch?: WebSearchAppDeps;
  readonly workspace?: WorkspaceAppDeps;
}

export function createBuiltinAppRegistrations(deps: BuiltinAppRuntimeDeps): BuiltinAppRegistration[] {
  const { host, baseDir, fetchUrl } = deps;
  const store = asGalleryResources(deps.store);
  const registrations = {
    drawing: createDrawingRegistration({
      store, baseDir, ...deps.image, onReady: deps.onDrawingReady, ...deps.drawing,
    }),
    gallery: createGalleryRegistration({
      store, baseDir, defaultDir: deps.defaultGalleryDir,
      semantics: deps.semantics, searchThreshold: deps.embedding?.searchThreshold,
      // Drawing can be switched off or replaced while the gallery stays open.
      isDrawingEnabled: deps.isDrawingEnabled ?? (host ? () => host.listInstances({ appId: 'drawing' }).length > 0 : undefined),
      onReady: deps.onGalleryReady, ...deps.gallery,
    }),
    'web-reader': createWebReaderRegistration({ fetchUrl, ...deps.webReader }),
    'web-search': createWebSearchRegistration({ fetchUrl, ...deps.webSearch }),
    workspace: createWorkspaceRegistration({ onReady: deps.onWorkspaceReady, ...deps.workspace }),
  };
  return BUILTIN_APP_IDS.map(id => withDirectory(registrations[id]));
}
