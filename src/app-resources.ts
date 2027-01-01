import type { AppCollectionContribution, AppEvent, AppResourceCall, AppResources, EnvironmentEvent, ResolvedMedia } from './app-sdk.js';
import { ActionNotDispatchedError } from './app-sdk.js';
import type { Store } from './store.js';
import type { ToolRuntime } from './tool-runtime.js';
import type { fetchImage } from './web.js';
import { drawingParents } from './store/drawing-provenance.js';
import { listResourceWorks, resourceId, resourceMediaLimit, resourcePreviewType, resourceUses } from './store/resource-works.js';

const localName = /^[a-z][a-z0-9_-]{0,63}$/;
const boundedJson = (value: unknown) => {
  const json = JSON.stringify(value ?? null);
  if (!json || Buffer.byteLength(json) > 128 * 1024) throw new Error('Resource metadata must fit in 128 KiB of JSON.');
  return json;
};

/** Only a resolved reference goes into the ledger. The media bytes never pass through parameters stored in SQLite. */
export function linkMediaUses(store: Store, actionId: string, refs: Iterable<string>) {
  const values = [...new Set(refs)];
  if (!values.length) return;
  // A cross-App call may have logged a different, stable set of arguments before
  // its provider resolved the actual uploads. Remember them even if a link expires.
  store.transaction(() => {
    const row = store.db.prepare("SELECT media_refs FROM actions WHERE id=? AND status='pending' AND coalesce(json_extract(result,'$.redacted'),0)=0")
      .get(actionId);
    if (!row) throw new ActionNotDispatchedError('Media action is no longer available.');
    const known = new Set<string>(row.media_refs ? JSON.parse(String(row.media_refs)) : []);
    if (values.every(ref => known.has(ref))) return;
    store.db.prepare('INSERT OR IGNORE INTO sources(owner_id,source_id) SELECT ?,value FROM json_each(?)')
      .run(actionId, JSON.stringify(values));
    for (const ref of values) known.add(ref);
    store.db.prepare('UPDATE actions SET media_refs=? WHERE id=?').run(JSON.stringify([...known]), actionId);
  });
}

type Options = {
  store: Store;
  appId: string;
  instanceId: string;
  signal: AbortSignal;
  collections?: readonly AppCollectionContribution[];
  active(): void;
  staged(): void;
  writable(): void;
  history(): void;
  scoped: boolean;
  accessible(event: EnvironmentEvent): boolean;
  fetchImage: typeof fetchImage;
  subscribe(listener: (event: EnvironmentEvent) => void): void;
};

/** Keep resource provenance in the same transaction domain as event admission.
 * Pending records are immutable until completion. No path from an App or a snapshot is opened. */
export function appResources(options: Options) {
  const { store, appId, instanceId, signal } = options;
  const { db } = store;
  const kinds = new Map(options.collections?.map(collection => [collection.kind, collection.id]));
  function collection(kind: string) {
    if (!kinds.has(kind)) throw new Error('No collection declared for this resource kind.');
    return { appId, instanceId, kind };
  }
  const watches = new Map<string, string>();
  const slots = new Set<string>();
  const accepts = (event: EnvironmentEvent) => {
    const app = watches.get(event.kind);
    if (event.source || !app) return false;
    const instance = event.kind.split(':')[1]!;
    // Early singleton events had only their qualified kind and no publisher envelope.
    if (event.payload.app === undefined && event.payload.instance === undefined) return app === instance;
    return event.payload.app === app && event.payload.instance === instance;
  };
  const owns = (id: string) => resourceId.test(id) && !!db.prepare(
    'SELECT 1 FROM app_resources WHERE id=? AND app=? AND instance=?',
  ).get(id, appId, instanceId);

  const context: AppResources = {
    watch(producer, listener) {
      options.staged();
      options.history();
      const { appId: app, instanceId: instance, kind } = producer;
      if (![app, instance, kind].every(segment => typeof segment === 'string' && localName.test(segment))) {
        throw new Error('Invalid App event subscription.');
      }
      if (options.scoped && (instance !== instanceId || app !== appId)) {
        throw new Error('Permission denied: a scoped history subscription must belong to this instance.');
      }
      const key = `app:${instance}:${kind}`;
      if (watches.has(key)) throw new Error('Duplicate App event subscription.');
      watches.set(key, app);
      if (listener) options.subscribe(event => {
        if (event.kind === key && accepts(event)) listener(structuredClone(event) as AppEvent);
      });
    },
    fields(paths) {
      options.staged();
      if (!Array.isArray(paths)) throw new Error('Expected media field paths.');
      for (const path of paths) {
        if (typeof path !== 'string' || path.length > 128 || !/^[a-zA-Z0-9_-]+(?:\.(?:[a-zA-Z0-9_-]+|\*)){0,7}$/.test(path)) {
          throw new Error('Invalid media field path.');
        }
        slots.add(path);
      }
    },
    pending() {
      options.active();
      return db.prepare('SELECT id, kind, started_at, state FROM app_resources WHERE app=? AND instance=? AND event_id IS NULL ORDER BY rowid')
        .all(appId, instanceId).map(row => ({ id: String(row.id), kind: String(row.kind), startedAt: Number(row.started_at), state: JSON.parse(String(row.state)) }));
    },
    finish(id, result) {
      options.writable();
      const { text, media, work } = result;
      if (work !== undefined && (!work || typeof work.title !== 'string' || !work.title.trim() || work.title.length > 160
        || (work.description !== undefined && (typeof work.description !== 'string' || work.description.length > 2000)))) {
        throw new Error('Invalid resource work title or description.');
      }
      if (typeof text !== 'string' || text.length > 128_000) throw new Error('Invalid resource completion text.');
      const data = JSON.parse(boundedJson(result.data));
      if (media && (!(media.data instanceof Uint8Array) || !media.data.length || media.data.byteLength > resourceMediaLimit
        || typeof media.mimeType !== 'string' || !/^[a-z]+\/[a-z0-9.+-]{1,80}$/i.test(media.mimeType)
        || (media.filename !== undefined && (typeof media.filename !== 'string' || !/^[\w.-]{1,160}$/.test(media.filename) || /^\.{1,2}$/.test(media.filename))))) {
        throw new Error('Invalid resource media or file exceeds 20 MiB.');
      }
      return store.transaction(() => {
        const job = db.prepare('SELECT kind FROM app_resources WHERE id=? AND app=? AND instance=? AND event_id IS NULL').get(id, appId, instanceId);
        if (!job) return false;
        if (work) collection(String(job.kind));
        const event = store.receive({
          key: `app:${instanceId}:resource:${id}`, kind: `app:${instanceId}:${job.kind}`, at: Date.now(), text,
          payload: { origin: 'self', app: appId, instance: instanceId, resourceId: id, data },
        });
        if (!event) throw new Error('This resource completion is no longer available.');
        db.prepare('UPDATE app_resources SET state=NULL,event_id=?,media=?,mime=?,filename=? WHERE id=?')
          .run(event.id, media?.data ?? null, media?.mimeType ?? null, media?.filename ?? null, id);
        if (work) {
          // Do not read every media blob to render one page of the collection.
          const preview = media && resourcePreviewType(Buffer.from(media.data.subarray(0, 12)), media.mimeType);
          db.prepare('INSERT INTO app_resource_works(id,created_at,title,description,preview) VALUES(?,?,?,?,?)')
            .run(id, event.at, work.title.trim(), work.description?.trim() || null, preview ?? null);
        }
        return true;
      });
    },
    list(kind, query) {
      options.active();
      return listResourceWorks(db, collection(kind), query);
    },
    read(id): ResolvedMedia | undefined {
      options.active();
      if (!resourceId.test(id)) return;
      const row = db.prepare('SELECT media,mime,filename FROM app_resources WHERE id=? AND app=? AND instance=? AND media IS NOT NULL')
        .get(id, appId, instanceId);
      if (row) return { data: Buffer.from(row.media as Uint8Array), mimeType: String(row.mime), ...(row.filename ? { filename: String(row.filename) } : {}) };
    },
    uses(id) {
      options.active();
      options.history();
      if (!owns(id)) return [];
      return resourceUses(db, id);
    },
  };

  function call(runtime: ToolRuntime, check: () => void, write: () => void): AppResourceCall {
    const current = runtime.context();
    const visible = (id: string) => {
      options.history();
      const event = store.eventForModel(id);
      if (!event || !options.accessible(event)) throw new Error('The experience does not exist or has been deleted.');
      return event;
    };
    const cite = (ids: readonly string[]) => {
      if (!Array.isArray(ids)) throw new Error('Expected event IDs.');
      const explicit = ids.map(id => visible(id).id);
      for (const id of explicit) current.sources.add(id);
      return [...new Set([...current.triggers, ...explicit])];
    };
    return {
      image(input) {
        check();
        const event = visible(input.id);
        const image = runtime.resolveEventImage({ ...input, id: event.id }, options.fetchImage);
        // The caller may prepare bytes during a thought and use them in a managed background job.
        // Check the retained version on each side of the asynchronous read, including quote redactions.
        const version = JSON.stringify(event.payload);
        const guard = () => {
          signal.throwIfAborted();
          if (JSON.stringify(visible(event.id).payload) !== version) throw new Error('Referenced event has changed.');
        };
        return {
          event: structuredClone(event), url: image.url, unavailable: image.unavailable,
          async load(abort) {
            guard();
            const result = await image.load(abort ? AbortSignal.any([signal, abort]) : signal);
            guard();
            return result;
          },
        };
      },
      sources(ids = []) {
        check();
        options.history();
        const selected = cite(ids);
        return options.scoped ? selected.filter(id => {
          const event = store.eventForModel(id);
          return event && options.accessible(event);
        }) : selected;
      },
      begin(kind, input = {}) {
        write();
        if (typeof kind !== 'string' || !localName.test(kind)) throw new Error('Invalid resource kind.');
        const state = boundedJson(input.state);
        const parents = input.parents ?? [];
        if (!Array.isArray(parents) || parents.some(id => !owns(id))) throw new Error('Unavailable parent resource.');
        const origins = cite(input.eventIds ?? []);
        const inherited = db.prepare('SELECT id FROM app_resources WHERE event_id=?');
        for (const event of [...origins]) {
          const parent = inherited.get(event);
          if (parent) origins.push(String(parent.id));
        }
        const id = `resource:${crypto.randomUUID()}`;
        const refs = [...new Set([...origins, ...parents, ...drawingParents(db, origins)])];
        db.prepare('INSERT INTO app_resources(id,app,instance,kind,started_at,state,origins) VALUES (?,?,?,?,?,?,?)')
          .run(id, appId, instanceId, kind, Date.now(), state, JSON.stringify(refs));
        return id;
      },
    };
  }

  return {
    call, context, accepts, slots,
    // A catalogued, previewable resource has a stable operator URL. Only the
    // owning instance can supply it. The route rechecks ownership and bytes.
    preview(id: string) {
      if (!kinds.size || !resourceId.test(id)) return;
      const row = db.prepare(`SELECT r.kind FROM app_resources r JOIN app_resource_works w ON r.id=w.id
        WHERE r.id=? AND r.app=? AND r.instance=? AND r.event_id IS NOT NULL AND w.preview IN ('image','audio')`)
        .get(id, appId, instanceId);
      const collectionId = row && kinds.get(String(row.kind));
      if (collectionId) return `/api/collections/${instanceId}/${collectionId}/${encodeURIComponent(id)}/media`;
    },
    resolve(id: string) {
      if (!resourceId.test(id)) return;
      const asset = context.read(id);
      if (!asset && owns(id)) throw new ActionNotDispatchedError('Resource has no available media.');
      return asset;
    },
  };
}
