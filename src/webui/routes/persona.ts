import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Config } from '../../config.js';
import { modelBudget, resolveModel } from '../../model.js';
import { redactActionText } from '../../store/conversations.js';
import type { ActivityPrompt } from '../../app-host.js';
import type { DeferredTool } from '../../prompts.js';
import { itemizeSystemPrompt, maskInlineData } from '../../prompt-itemization.js';
import { createCredentialGuard, assertNotCredentialDocument, readOperatorText } from '../../credential-guard.js';
import { decodeCardBase64 } from '../../persona-card-container.js';
import { exportPersonaPack, importPersonaCard } from '../../persona-card.js';
import { personaCardPng } from '../../persona-card-png.js';
import { decodePortrait, portraitPreview } from '../persona-avatar.js';
import { loadStarterPersonas } from '../../starter-personas.js';
import { ConflictError, hash } from '../files.js';
import { inspectConfig } from '../inspect.js';
import { BinaryMedia } from '../app-media.js';
import type { Routes } from './registry.js';
import { HttpError, isPlainObject } from './http.js';
import { type Services, identityName } from './context.js';

function contextWindow(config?: Config) {
  if (!config) return null;
  const { contextTokens, outputReserveTokens, contextSafetyTokens } = config.limits;
  try { return modelBudget(resolveModel(config.model), contextTokens, outputReserveTokens, contextSafetyTokens).window; }
  catch { return contextTokens; } // The page also works while the operator is still choosing a model.
}

type PersonaContext = Pick<Services,
  'files' | 'current' | 'reader' | 'paths' | 'callDaemon' | 'allKnownSecrets' | 'continuity'
>;

export function registerPersona(routes: Routes, ctx: PersonaContext) {
  /** What a saved persona or prompt means for the next start. */
  function after() {
    const { config, error } = ctx.current();
    return { context: config ? ctx.continuity(config) : null, error: error ?? null };
  }

  const avatarUrl = () => ctx.files.portrait() ? '/api/persona/avatar' : null;
  routes.on('GET', '/api/persona', () => ({ ...ctx.files.persona(), avatarUrl: avatarUrl() }));
  routes.on('GET', '/api/persona/avatar', () => {
    const bytes = ctx.files.portrait();
    if (!bytes) throw new HttpError(404, 'No portrait saved.');
    return new BinaryMedia(bytes, 'image/png');
  });
  routes.on('GET', '/api/persona/starters', () => loadStarterPersonas());
  routes.on('POST', '/api/persona/import-card', async ({ body }) => {
    if (!isPlainObject(body) || typeof body.filename !== 'string' || !body.filename.trim() || body.filename.length > 512
      || (body.lang !== undefined && body.lang !== 'en' && body.lang !== 'zh')
      || ['adaptForPeerChat', 'includeLorebook', 'previewVariants'].some(key => body[key] !== undefined && typeof body[key] !== 'boolean')
      || (body.dataBase64 !== undefined ? typeof body.dataBase64 !== 'string' || body.text !== undefined : typeof body.text !== 'string')) {
      throw new HttpError(400, 'Expected a filename and either text or dataBase64.');
    }
    const bytes = typeof body.dataBase64 === 'string' ? decodeCardBase64(body.dataBase64) : Buffer.from(body.text as string);
    const draft = importPersonaCard(bytes, body);
    if (draft.avatarDataUrl) {
      try { draft.avatarDataUrl = await portraitPreview(draft.avatarDataUrl); }
      catch { draft.avatarDataUrl = undefined; }
    }
    return draft;
  });
  const privateValues = (current = ctx.current()) => {
    const accounts = Object.values(current.raw.apps ?? {}).filter(isPlainObject).map(app => app.accountId);
    return [...ctx.allKnownSecrets(current), ...accounts.filter((id): id is string => typeof id === 'string' && !!id)];
  };
  const exportPack = (body: unknown) => {
    if (!isPlainObject(body) || (body.creatorNotes !== undefined && typeof body.creatorNotes !== 'string')) {
      throw new HttpError(400, 'Invalid pack metadata.');
    }
    const raw = ctx.files.raw();
    const path = ctx.files.personaPath(raw);
    const credentials = ctx.files.credentials();
    const protectedFile = createCredentialGuard([credentials.paths.file, ctx.files.configPath, ctx.paths().database,
      resolve(ctx.files.base, raw.database ?? 'data/life.sqlite')]);
    const stat = statSync(path);
    if (protectedFile(path) || !stat.isFile() || stat.size > 512_000) {
      throw new HttpError(400, 'Cannot export this persona file.');
    }
    const persona = readOperatorText(path, protectedFile);
    if (body.hash !== undefined && body.hash !== hash(persona)) throw new ConflictError('Reload the persona before exporting.');
    const pack = exportPersonaPack({
      name: identityName(undefined, raw), persona, tags: body.tags as string[] | undefined, creatorNotes: body.creatorNotes,
    });
    const content = [pack.name, pack.persona, pack.creatorNotes, ...pack.tags].join('\n');
    if ([...privateValues(), ...ctx.reader().savedAccountIds()].some(secret => content.includes(secret))) {
      throw new HttpError(400, 'Remove credentials and account IDs before exporting.');
    }
    return pack;
  };
  routes.on('POST', '/api/persona/export-pack', ({ body }) => exportPack(body));
  routes.on('POST', '/api/persona/export-card-png', ({ body }) =>
    new BinaryMedia(personaCardPng(exportPack(body)), 'image/png', 'qiuyue-card.png'));
  routes.on('PUT', '/api/persona', async ({ body }) => {
    const configHash = hash(ctx.files.configText());
    const portrait = await decodePortrait(body.avatarDataUrl);
    ctx.files.guardConfig(configHash);
    const savedHash = ctx.files.savePersona(String(body.text ?? ''), body.hash, portrait);
    return { ...after(), hash: savedHash, avatarUrl: avatarUrl() };
  });
  const cleanPrompt = (text: string) => maskInlineData(redactActionText(text, ctx.allKnownSecrets()));
  const promptSnapshot = () => ctx.files.prompt(cleanPrompt);
  routes.on('GET', '/api/prompt', promptSnapshot);
  routes.on('PUT', '/api/prompt', ({ body }) => {
    if (typeof body.policy !== 'string') throw new HttpError(400, 'Expected behavior preferences.');
    ctx.files.updatePrompt(body.hash, cleanPrompt, body.policy);
    return { ...after(), prompt: promptSnapshot() };
  });
  routes.on('DELETE', '/api/prompt', ({ body }) => {
    ctx.files.updatePrompt(body.hash, cleanPrompt);
    return { ...after(), prompt: promptSnapshot() };
  });
  routes.on('GET', '/api/context/breakdown', ({ url }) => {
    const current = ctx.current();
    return ctx.reader().contextBreakdown({
      contextBudget: contextWindow(current.config), secrets: () => ctx.allKnownSecrets(current),
      includeItems: url.searchParams.get('summary') !== '1',
    });
  });
  routes.on('POST', '/api/prompt/preview', async ({ body }) => {
    const { raw, config } = ctx.current();
    const persona = typeof body.persona === 'string' ? body.persona : config?.persona ?? ctx.files.persona().text;
    const template = typeof body.template === 'string' ? body.template : config?.systemPrompt;
    const policy = typeof body.policy === 'string' ? body.policy : config?.systemPolicy;
    assertNotCredentialDocument(persona);
    if (template !== undefined) assertNotCredentialDocument(template);
    else if (policy !== undefined) assertNotCredentialDocument(policy);
    let activities: ActivityPrompt[] = [], platformNotes: string[] = [], pluginSource: 'running' | 'builtin' | 'unavailable' = 'unavailable';
    let deferredTools: DeferredTool[] = [];
    try {
      activities = await ctx.callDaemon({ args: ['apps', 'prompts'] }) as ActivityPrompt[];
      // Older daemons can still supply the contributions they know about.
      platformNotes = await ctx.callDaemon({ args: ['apps', 'notes'] }).catch(() => []) as string[];
      deferredTools = await ctx.callDaemon({ args: ['apps', 'deferred'] }).catch(() => []) as DeferredTool[];
      pluginSource = 'running';
    } catch {
      // Never import external app code in the management process just to render a preview.
      if (config) {
        const inspected = inspectConfig(config, ctx.files.credentials().get);
        activities = inspected.activityPrompts;
        platformNotes = inspected.platformNotes;
        deferredTools = inspected.deferredTools;
        pluginSource = 'builtin';
      }
    }
    const secrets = ctx.allKnownSecrets({ raw, config });
    const clean = (value: string) => maskInlineData(redactActionText(value, secrets));
    activities = activities.map(({ plugin, activity, instructions, tools }) =>
      ({ plugin: clean(plugin), activity: clean(activity), instructions: clean(instructions), tools: tools.map(clean) }));
    platformNotes = platformNotes.map(clean);
    deferredTools = deferredTools.map(({ name, summary }) => ({ name: clean(name), summary: clean(summary) }));
    const prompt = itemizeSystemPrompt({
      persona: clean(persona), life: { allowFiction: Boolean(config?.life.allowFiction ?? raw.life?.allowFiction ?? true) },
      systemPrompt: template === undefined ? undefined : clean(template),
      systemPolicy: template === undefined && policy !== undefined ? clean(policy) : undefined,
    }, activities, deferredTools, platformNotes, contextWindow(config));
    return {
      ...prompt, chars: prompt.totalChars, tokens: prompt.totalTokens, activities, platformNotes, pluginSource, deferredTools,
      budget: { contextBudget: prompt.contextBudget, budgetShare: prompt.budgetShare },
    };
  });
  return { privateValues, avatarUrl };
}
export type PersonaHelpers = ReturnType<typeof registerPersona>;
