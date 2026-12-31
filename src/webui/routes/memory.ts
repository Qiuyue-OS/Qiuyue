import { canonicalLinkPair } from '../../store/person-links.js';
import type { Routes } from './registry.js';
import { decoded, HttpError, isPlainObject } from './http.js';
import type { Services } from './context.js';

type MemoryContext = Pick<Services, 'current' | 'reader' | 'control'> & {
  redactions(): string[];
};

export function registerMemory(routes: Routes, ctx: MemoryContext) {
  routes.on('GET', '/api/development', () => ctx.reader().development());
  routes.on('GET', '/api/memories', ({ url }) => {
    const activeRaw = url.searchParams.get('active');
    const active = activeRaw === 'inactive' || activeRaw === 'all' ? activeRaw : 'active';
    const fictionalRaw = url.searchParams.get('fictional');
    const fictional = fictionalRaw === 'real' || fictionalRaw === 'fiction' ? fictionalRaw : 'all';
    return ctx.reader().memories({
      kind: url.searchParams.get('kind') ?? undefined,
      scope: url.searchParams.get('scope') ?? undefined,
      query: url.searchParams.get('query') ?? undefined,
      active,
      fictional,
      limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 40,
      offset: url.searchParams.has('offset') ? Number(url.searchParams.get('offset')) : 0,
    });
  });
  routes.on('GET', '/api/people', ({ url }) => {
    const { config } = ctx.current();
    return ctx.reader().people({
      query: url.searchParams.get('query') ?? undefined,
      personChars: config?.development.personChars,
      scopeChars: config?.development.scopeChars,
    });
  });
  routes.on('POST', '/api/people/link', ({ body }) => {
    const [a, b] = canonicalLinkPair(String(body.refA ?? ''), String(body.refB ?? ''));
    return ctx.control(['person', 'link', a, b]);
  });
  routes.on('POST', '/api/people/unlink', ({ body }) => {
    const [a, b] = canonicalLinkPair(String(body.refA ?? ''), String(body.refB ?? ''));
    return ctx.control(['person', 'unlink', a, b]);
  });
  routes.on('GET', '/api/people/:ref', ({ params }) => {
    const ref = decoded(params[0]!);
    if (!ref) throw new HttpError(400, 'Invalid person reference.');
    const { config } = ctx.current();
    const detail = ctx.reader().personDetail(ref, {
      personChars: config?.development.personChars,
      scopeChars: config?.development.scopeChars,
    });
    if (!detail) throw new HttpError(404, 'Person not found.');
    return detail;
  });
  routes.on('GET', '/api/memory/:id', ({ params }) => {
    const id = decoded(params[0]!);
    if (!id) throw new HttpError(400, 'Invalid memory ID.');
    return ctx.reader().memory(id, ctx.redactions()) ?? null;
  });
  routes.on('POST', '/api/memory/:id/correct', ({ params, body }) => {
    if (typeof body.content !== 'string' || !body.content.trim()) throw new HttpError(400, 'Correction content is required.');
    const id = decoded(params[0]!);
    if (!id) throw new HttpError(400, 'Invalid memory ID.');
    return ctx.control(['memory', 'correct', id, body.content]);
  });
  routes.on('POST', '/api/memory/:id/retire', ({ params }) => {
    const id = decoded(params[0]!);
    if (!id) throw new HttpError(400, 'Invalid memory ID.');
    return ctx.control(['memory', 'retire', id]);
  });
  routes.on('POST', '/api/memory/:id/forget', async ({ params, body }) => {
    const id = decoded(params[0]!);
    if (!id) throw new HttpError(400, 'Invalid memory ID.');
    const reader = ctx.reader();
    const result = await ctx.control(['memory', 'forget', id], body.yes === true, {
      operator: 'webui', planVersion: body.planVersion, deleteDrawings: body.deleteDrawings === true,
    });
    if (!isPlainObject(result)) return result;
    const conflict = result.code === 'FORGET_PLAN_CHANGED';
    if (!conflict && body.yes === true) return result;
    if (reader !== ctx.reader()) throw new HttpError(409, 'Database changed. Reopen the preview. / 数据库已更换，请重新预览。');
    const plan = conflict ? result.preview : result;
    let preview;
    if (isPlainObject(plan) && Array.isArray(plan.affectedIds)) {
      const message = 'Forgetting also removes original sources and dependent records. / 遗忘也会删除原始依据和依赖记录。';
      preview = { ...plan, message };
      try {
        const affectedItems = reader.affectedItems(plan.affectedIds, ctx.redactions());
        preview = { ...preview, affectedItems };
      } catch { /* Optional decoration must not hide the actual plan. */ }
    }
    if (conflict) throw new HttpError(409, String(result.message), { code: result.code, preview });
    return preview ?? result;
  });
}
