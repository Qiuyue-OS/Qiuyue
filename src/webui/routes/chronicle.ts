import { errorText } from '../../domain.js';
import type { ChronicleProcess, ChronicleRead } from '../chronicle-process.js';
import type { LifeReader } from '../reader.js';
import { drawingIdPattern, validateDrawingPatch, validateDrawingQuery, type DrawingQuery } from '../../apps/gallery/store.js';
import type { Routes } from './registry.js';
import { appContributions } from '../app-contributions.js';
import { checkResourceQuery } from '../../store/resource-works.js';
import { redactActionText } from '../../store/conversations.js';
import { decoded, HttpError, send, sendBinaryMedia } from './http.js';
import { type Services, drawingDirectory } from './context.js';

function chronicleOptions(url: URL) {
  const flag = (name: string, fallback: boolean) => {
    const value = url.searchParams.get(name);
    if (value === null) return fallback;
    if (value !== 'true' && value !== 'false') throw new HttpError(400, `Invalid ${name}.`);
    return value === 'true';
  };
  return {
    day: url.searchParams.get('day') ?? undefined,
    includeSocial: flag('includeSocial', true),
    includeFiction: flag('includeFiction', true),
    anonymize: flag('anonymize', true),
    includeImages: flag('includeImages', false),
  };
}

type ChronicleContext = Pick<Services, 'reader' | 'files' | 'allKnownSecrets' | 'callDaemon'> & {
  profile(): { reader: LifeReader; chronicle: ChronicleProcess };
  token: string;
};

export function registerChronicle(routes: Routes, ctx: ChronicleContext) {
  // The operator can still browse a stopped or disabled App. Match the currently installed
  // static declaration and filter the catalog by App, instance and kind on every read.
  function collection(params: string[]) {
    const instance = decoded(params[0]!);
    const id = decoded(params[1]!);
    const link = appContributions(ctx.files.raw(), ctx.files.base).appCollections
      .find(item => item.instanceId === instance && item.id === id);
    if (!link) throw new HttpError(404, 'Collection not found.');
    return link;
  }
  routes.on('GET', '/api/collections/:instanceId/:collectionId', ({ url, params }) => {
    const link = collection(params);
    let query;
    try {
      query = checkResourceQuery({
        query: url.searchParams.get('query') ?? '',
        limit: Number(url.searchParams.get('limit') ?? 24),
        offset: Number(url.searchParams.get('offset') ?? 0),
      });
    } catch { throw new HttpError(400, 'Invalid collection query.'); }
    const page = ctx.reader().collection(drawingDirectory(ctx.files), link, query);
    const secrets = ctx.allKnownSecrets();
    return { ...page, items: page.items.map(item => ({
      ...item, title: redactActionText(item.title, secrets),
      ...(item.description && { description: redactActionText(item.description, secrets) }),
    })) };
  });
  routes.direct('GET', '/api/collections/:instanceId/:collectionId/:id/media', ({ request, response, params }) => {
    const link = collection(params);
    const media = ctx.reader().collectionMedia(drawingDirectory(ctx.files), link, decoded(params[2]!) ?? '');
    if (!media) throw new HttpError(404, 'Preview not found.');
    return sendBinaryMedia(request, response, media);
  });

  async function manageDrawing(command: string, id: string, body: any) {
    if (!drawingIdPattern.test(id) || !Number.isSafeInteger(body.revision)) throw new HttpError(400, 'A drawing ID and revision are required.');
    try { return await ctx.callDaemon({ args: ['apps', 'manage', 'gallery', command, JSON.stringify({ id, revision: body.revision, changes: body.changes })] }); }
    catch (error) {
      if (/drawing changed/i.test(errorText(error))) throw new HttpError(409, errorText(error));
      if (['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw new HttpError(409, 'Start the daemon with the gallery app to organize works. Browsing remains available.');
      throw error;
    }
  }

  routes.on('GET', '/api/gallery', ({ url }) => {
    const query: DrawingQuery = { limit: 24 };
    for (const key of ['query', 'from', 'to', 'person', 'conversation'] as const) if (url.searchParams.has(key)) query[key] = url.searchParams.get(key)!;
    for (const key of ['favorite', 'archived', 'includeArchived', 'includeDeleted', 'needsDescription'] as const) if (url.searchParams.has(key)) {
      const value = url.searchParams.get(key); if (value !== 'true' && value !== 'false') throw new HttpError(400, `Invalid ${key}.`); query[key] = value === 'true';
    }
    for (const key of ['limit', 'offset'] as const) if (url.searchParams.has(key)) query[key] = Number(url.searchParams.get(key));
    if (url.searchParams.has('tag')) query.tags = url.searchParams.getAll('tag');
    validateDrawingQuery(query);
    return ctx.reader().drawings(drawingDirectory(ctx.files), query);
  });
  routes.on('GET', '/api/gallery/:id', ({ params }) => {
    const item = ctx.reader().drawing(drawingDirectory(ctx.files), decodeURIComponent(params[0]!));
    if (!item) throw new HttpError(404, 'Drawing not found.'); return item;
  });
  routes.on('PUT', '/api/gallery/:id', ({ params, body }) => {
    validateDrawingPatch(body.changes);
    return manageDrawing('update', decodeURIComponent(params[0]!), body);
  });
  routes.on('DELETE', '/api/gallery/:id', ({ params, body }) => manageDrawing('delete', decodeURIComponent(params[0]!), body));

  const history = async (read: ChronicleRead, obsolete = () => false) => {
    const profile = ctx.profile();
    if ('options' in read && read.preview && !profile.chronicle.available) {
      return profile.reader.chroniclePreview(read.options);
    }
    const revision = profile.reader.chronicleRevision();
    const result = await profile.chronicle.run(read, obsolete);
    if (profile !== ctx.profile() || revision !== profile.reader.chronicleRevision()) {
      throw new HttpError(409, 'Chronicle changed during this read. Refresh to see current entries.');
    }
    return result;
  };
  routes.on('GET', '/api/chronicle/days', ({ url, obsolete }) => history({ limit: Number(url.searchParams.get('limit') ?? 60) }, obsolete));
  routes.on('GET', '/api/chronicle', ({ url, obsolete }) => {
    const preview = url.searchParams.get('preview') ?? 'false';
    if (preview !== 'true' && preview !== 'false') throw new HttpError(400, 'Invalid preview.');
    return history({ options: chronicleOptions(url), preview: preview === 'true' }, obsolete);
  });
  routes.on('GET', '/api/diary', ({ url }) => ctx.reader().diary({
    query: url.searchParams.get('query') ?? undefined,
    includeFiction: url.searchParams.get('includeFiction') !== 'false',
    includeHistorical: url.searchParams.get('includeHistorical') === 'true',
    limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 30,
    offset: url.searchParams.has('offset') ? Number(url.searchParams.get('offset')) : 0,
  }));

  routes.direct('GET', '/api/chronicle/export', ({ response, url }) => {
    const format = url.searchParams.get('format') ?? 'html';
    if (format !== 'html' && format !== 'markdown') throw new HttpError(400, 'Invalid chronicle format.');
    const file = ctx.reader().exportChronicle({ ...chronicleOptions(url), format, secrets: ctx.allKnownSecrets(), sessionToken: ctx.token });
    return send(response, 200, file.body, file.contentType, { 'Content-Disposition': `attachment; filename="${file.filename}"` });
  });

  routes.direct('GET', '/api/gallery/:id/image', ({ response, url, params }) => {
    const id = decodeURIComponent(params[0]!);
    if (!drawingIdPattern.test(id)) throw new HttpError(404, 'Drawing not found.');
    const thumbnail = url.searchParams.get('thumbnail');
    const picture = ctx.reader().drawingImage(drawingDirectory(ctx.files), id, thumbnail === 'only' ? 'only' : thumbnail === 'true');
    if (!picture) throw new HttpError(404, 'The image is missing or deleted.');
    const extension = picture.mimeType === 'image/jpeg' ? 'jpg' : picture.mimeType === 'image/webp' ? 'webp' : 'png';
    return send(response, 200, picture.data, picture.mimeType, url.searchParams.get('download') === 'true' ? { 'Content-Disposition': `attachment; filename="${id.slice(8)}.${extension}"` } : {});
  });
}
