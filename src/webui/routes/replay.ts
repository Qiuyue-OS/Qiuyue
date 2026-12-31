import { type ReplayDraftStore, toReplayCases } from '../workbench.js';
import type { Routes } from './registry.js';
import { decoded, HttpError, send } from './http.js';

type ReplayContext = {
  replayDrafts(): ReplayDraftStore;
};

export function registerReplay(routes: Routes, ctx: ReplayContext) {
  routes.on('GET', '/api/replay-drafts', () => {
    const drafts = ctx.replayDrafts().list();
    return { drafts, exportCases: toReplayCases(drafts) };
  });
  routes.on('POST', '/api/replay-drafts', ({ body }) => ({ draft: ctx.replayDrafts().save(body) }));
  routes.on('PUT', '/api/replay-drafts/:id', ({ params, body }) => {
    const id = decoded(params[0]!);
    if (!id) throw new HttpError(400, 'Invalid replay draft ID.');
    return { draft: ctx.replayDrafts().save(body, id) };
  });
  routes.on('DELETE', '/api/replay-drafts/:id', ({ params }) => {
    const id = decoded(params[0]!);
    if (!id) throw new HttpError(400, 'Invalid replay draft ID.');
    if (!ctx.replayDrafts().remove(id)) throw new HttpError(404, 'Replay draft not found.');
    return { removed: true, id };
  });
  routes.direct('GET', '/api/replay-drafts/export', ({ response, url }) => {
    const exported = toReplayCases(ctx.replayDrafts().list());
    const headers: Record<string, string> = url.searchParams.get('download') === 'true'
      ? { 'Content-Disposition': 'attachment; filename="replay-cases.json"' }
      : {};
    return send(response, 200, JSON.stringify(exported, null, 2) + '\n', 'application/json; charset=utf-8', headers);
  });
}
