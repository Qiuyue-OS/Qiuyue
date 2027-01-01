import { maskInlineData } from '../../prompt-itemization.js';
import { redactActionText } from '../../store/conversations.js';
import { isDeepStrictEqual } from 'node:util';
import { DEEPSEEK, signIn } from '../../deepseek-store.js';
import { credentialReady } from '../../oauth-store.js';
import { Credentials } from '../../credentials.js';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { appContributions } from '../app-contributions.js';
import { sameConfigPath } from '../../platform-io.js';
import { residentDisplayName, type Config } from '../../config.js';
import { modelUse } from '../../model.js';
import { LOCAL_NO_AUTH } from '../../model-config.js';
import { DEFAULT_TIME_ZONE } from '../../record-format.js';
import { errorText } from '../../domain.js';
import { ConflictError, hash, historyKinds, type HistoryKind } from '../files.js';
import { allowsSetupEnvironment } from '../providers.js';
import { addsModelCredentialUse } from '../public/credential-target.js';
import { LifeReader } from '../reader.js';
import type { Routes } from './registry.js';
import { HttpError } from './http.js';
import { type Services, identityName } from './context.js';
import { accountSource } from '../../subscription.js';
import { bindingConflict, requirePiModel, requireRevision } from './model-bindings.js';

function checkPaidRoles(previous: Config | undefined, candidate: Config, credentials: Credentials, revision: unknown) {
  const roles = (c: Config) => (['main', 'review'] as const).flatMap(owner => {
    const use = modelUse(c, owner);
    return [{ model: use.thinking, source: use.thinkingSource }, { model: use.compaction, source: use.compactionSource }];
  });
  const old = previous && roles(previous);
  // Several roles can inherit one model. Validate each newly selected account only once per snapshot.
  const checked = new Set<Config['model']>();
  for (const [i, role] of roles(candidate).entries()) {
    const name = role.model.apiKeyEnv;
    if (checked.has(role.model) || name === LOCAL_NO_AUTH || (!accountSource(name) && !credentials.get(name))) continue;
    if (previous?.credentialsFile === candidate.credentialsFile && isDeepStrictEqual(role, old?.[i])) continue;
    requireRevision(credentials, revision);
    if (name === DEEPSEEK && !credentialReady(name, credentials.get)) throw signIn();
    requirePiModel(credentials, role.model);
    checked.add(role.model);
  }
}

type ConfigContext = Pick<Services,
  'files' | 'current' | 'paths' | 'reader' | 'providers' | 'continuity' | 'switchProfile' | 'allKnownSecrets'
> & {
  clearPendingLogins(): void;
};

export function registerConfig(routes: Routes, ctx: ConfigContext) {
  /** A newly saved role is used on the next daemon start, even if the draft was never tested. */
  async function checkModelBindings(candidate: Config) {
    const { raw, config } = ctx.current();
    const credentials = new Credentials({ file: candidate.credentialsFile });
    const previous = [config?.model, config?.review?.model, config?.compaction.model];
    for (const [index, model] of [candidate.model, candidate.review?.model, candidate.compaction.model].entries()) {
      if (!model || model.apiKeyEnv === LOCAL_NO_AUTH || accountSource(model.apiKeyEnv) || !credentials.get(model.apiKeyEnv)) continue;
      if (ctx.providers().hasBinding(raw, model)) continue;
      // Retaining an existing conflict is safe only when the key gets no new use.
      // Removing the conflict may also restore inheritance from an unchanged role.
      if (config?.credentialsFile === candidate.credentialsFile && isDeepStrictEqual(model, previous[index])) {
        const { appModels } = appContributions(candidate, dirname(ctx.files.configPath));
        if (!addsModelCredentialUse(config, candidate, model.apiKeyEnv, appModels) || ctx.providers().hasBinding(candidate, model)) continue;
      }
      if (ctx.providers().hasSavedKey(raw, model.apiKeyEnv) || !await allowsSetupEnvironment(model)) throw new ConflictError(bindingConflict);
    }
  }

  function kind(value: string): HistoryKind {
    if (!(historyKinds as string[]).includes(value)) throw new HttpError(404, 'Unknown history.');
    return value as HistoryKind;
  }

  routes.on('GET', '/api/config', () => {
    const text = ctx.files.configText();
    let raw: Record<string, any> | null = null;
    try { raw = ctx.files.raw(text); } catch { /* the raw editor shows the text to repair */ }
    const { config, error } = raw ? ctx.current() : { config: undefined, error: 'The configuration is not valid JSON.' };
    const { persona: _persona, systemPrompt: _prompt, systemPolicy: _policy, ...effective } = config ?? ({} as Partial<Config>);
    return {
      text,
      hash: hash(text),
      raw,
      effective: config ? effective : null,
      ...appContributions(raw ?? {}, dirname(ctx.files.configPath)),
      systemTimeZone: DEFAULT_TIME_ZONE,
      identityName: identityName(config, raw ?? undefined),
      error: error ?? null,
    };
  });
  routes.on('POST', '/api/config/check', async ({ body }) => {
    try {
      const config = ctx.files.check(body.raw);
      await checkModelBindings(config);
      return { valid: true, context: ctx.continuity(config) };
    } catch (error) { return { valid: false, error: errorText(error) }; }
  });
  routes.on('PUT', '/api/config', async ({ body }) => {
    // Validate the proposed credential path and context before publishing a
    // new file. Otherwise an unreadable key file makes the response fail
    // after the bad path has already replaced the operator's configuration.
    ctx.files.guardConfig(body.hash);
    const candidate = ctx.files.check(body.raw);
    // A signed-out role must not prevent unrelated repairs or switching back to a key.
    const previous = ctx.current().config;
    const checkSelection = () => {
      const creds = new Credentials({ file: candidate.credentialsFile });
      checkPaidRoles(previous, candidate, creds, body.secretRevision);
    };
    checkSelection();
    const baseHash = body.hash ?? hash(existsSync(ctx.files.configPath) ? ctx.files.configText() : '');
    await checkModelBindings(candidate);
    const { config, context } = await ctx.switchProfile(candidate, () => {
      checkSelection();
      const reader = sameConfigPath(candidate.database, ctx.paths().database) ? ctx.reader() : new LifeReader(candidate.database);
      const context = ctx.continuity(candidate, reader);
      const config = ctx.files.saveConfig(body.raw, baseHash);
      if (previous?.credentialsFile !== config.credentialsFile) ctx.clearPendingLogins();
      return { config, context };
    });
    // Return the same safe settings as GET, with the hash of this write.
    // A second GET could race the next edit or read another session's file.
    const { persona: _persona, systemPrompt: _prompt, systemPolicy: _policy, ...effective } = config;
    return { hash: hash(ctx.files.configText()), identityName: residentDisplayName(config), context, effective,
      ...appContributions(body.raw, dirname(ctx.files.configPath)) };
  });
  routes.on('GET', '/api/history/:kind', ({ params }) => ctx.files.history(kind(params[0]!)));
  routes.on('GET', '/api/history/:kind/:id', ({ params }) => {
    const key = kind(params[0]!);
    const text = ctx.files.version(key, params[1]!);
    return { text: key === 'policy' || key === 'prompt' ? maskInlineData(redactActionText(text, ctx.allKnownSecrets())) : text };
  });
}
