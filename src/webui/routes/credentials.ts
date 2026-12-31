import { setupEnvironmentKeys } from '../providers.js';
import { CHATGPT } from '../../oauth-store.js';
import { readHeader } from '../../vault.js';
import { CredentialConflictError, appCredentialReferences, coreCredentialFields, explicitAppCredentialNames } from '../../credentials.js';
import { dirname, resolve } from 'node:path';
import { createConfigAppRegistry } from '../../config.js';
import { modelUse } from '../../model.js';
import { LOCAL_NO_AUTH } from '../../model-config.js';
import { CREDENTIAL_ENV_PATTERN } from '../../app-manifest.js';
import type { AppRegistryEntry } from '../../app-registry.js';
import type { Routes } from './registry.js';
import { HttpError } from './http.js';
import type { Current, Services } from './context.js';

export function declaredFallbackCredentialNames(entries: readonly AppRegistryEntry[]): string[] {
  const names = new Set<string>();
  for (const entry of entries) {
    const credTrait = entry.manifest.traits?.credential;
    if (credTrait?.defaultEnv && CREDENTIAL_ENV_PATTERN.test(credTrait.defaultEnv)) {
      names.add(credTrait.defaultEnv);
    }
    for (const envName of Object.values(credTrait?.providerDefaultEnvs ?? {})) {
      if (CREDENTIAL_ENV_PATTERN.test(envName)) names.add(envName);
    }
  }
  return [...names];
}

type CredentialsContext = Pick<Services, 'files' | 'current' | 'providers' | 'managementTokenEnvNames' | 'invalidate'> & {
  desktop: boolean;
  token: string;
};

export function registerCredentials(routes: Routes, ctx: CredentialsContext) {
  const seenSecrets = new Set<string>();
  function credentialUsage({ raw, config } = ctx.current(), options: { forDisplay?: boolean } = {}) {
    const forDisplay = options.forDisplay === true;
    const usedBy = new Map<string, string[]>();
    const use = (name: unknown, by: string) => { if (typeof name === 'string' && name) usedBy.set(name, [...usedBy.get(name) ?? [], by]); };
    const embeddingEnabled = config ? config.embedding.enabled : raw.embedding?.enabled === true;
    const rerankEnabled = embeddingEnabled && (config ? Boolean(config.embedding.rerank?.enabled) : raw.embedding?.rerank?.enabled === true);
    const searchRerankEnabled = embeddingEnabled && (config ? Boolean(config.embedding.searchRerank?.enabled) : raw.embedding?.searchRerank?.enabled === true);
    for (const [section, field] of coreCredentialFields) {
      if (forDisplay && section === 'embedding' && !embeddingEnabled) continue;
      if (forDisplay && section === 'webui' && ctx.desktop) continue;
      use((config as any)?.[section]?.[field] ?? raw[section]?.[field], section);
    }
    if (!forDisplay || rerankEnabled) {
      use(config?.embedding?.rerank?.apiKeyEnv ?? raw.embedding?.rerank?.apiKeyEnv, 'embedding.rerank');
    }
    if (!forDisplay || searchRerankEnabled) {
      use(config?.embedding?.searchRerank?.apiKeyEnv ?? raw.embedding?.searchRerank?.apiKeyEnv, 'embedding.searchRerank');
    }
    if (config) {
      for (const owner of ['main', 'review'] as const) {
        const assigned = modelUse(config, owner);
        use(assigned.thinking.apiKeyEnv, owner === 'main' ? 'model' : 'review.model');
        use(assigned.compaction.apiKeyEnv, `compaction:${owner}`);
      }
    } else {
      use(raw.review?.model?.apiKeyEnv, 'review.model');
      use(raw.compaction?.model?.apiKeyEnv, 'compaction.model');
    }
    const appsDirectory = config?.appsDirectory ?? resolve(dirname(ctx.files.configPath), typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
    const appsMap = config?.apps ?? (raw.apps && typeof raw.apps === 'object' && !Array.isArray(raw.apps) ? raw.apps : {});
    const registry = createConfigAppRegistry(appsDirectory);
    const refsByName = new Map<string, { appId: string; instanceId?: string; origin: 'builtin' | 'external' | 'unknown'; source: string; field?: string }[]>();
    for (const ref of appCredentialReferences({ appsDirectory, apps: appsMap }, registry, { enabledOnly: forDisplay })) {
      use(ref.name, `app:${ref.instanceId ?? ref.appId}`);
      const list = refsByName.get(ref.name) ?? [];
      list.push({
        appId: ref.appId,
        ...(ref.instanceId !== undefined ? { instanceId: ref.instanceId } : {}),
        origin: registry.get(ref.appId)?.origin ?? 'unknown',
        source: ref.source,
        ...(ref.field !== undefined ? { field: ref.field } : {}),
      });
      refsByName.set(ref.name, list);
    }
    try { for (const profile of ctx.providers().list(raw)) use(profile.apiKeyEnv, `provider:${profile.name}`); } catch { /* unreadable providers add no names */ }
    return { usedBy, refsByName, fallbackNames: declaredFallbackCredentialNames(registry.list()) };
  }
  /** Keep raw redaction values separate from the masked credential metadata returned to the browser. */
  function rememberSecrets(values: Iterable<string>) {
    for (const value of values) seenSecrets.add(value);
    if (ctx.token) seenSecrets.add(ctx.token);
    return [...seenSecrets].sort((a, b) => b.length - a.length);
  }
  function allKnownSecrets(current = ctx.current(), credentials = ctx.files.credentials(), usage = credentialUsage(current, { forDisplay: false })) {
    const names = new Set<string>([
      ...ctx.managementTokenEnvNames(current.raw),
      ...setupEnvironmentKeys,
      ...usage.fallbackNames,
      ...usage.usedBy.keys(),
    ]);
    for (const name of explicitAppCredentialNames(current.raw.apps)) names.add(name);
    return rememberSecrets(credentials.valuesForRedaction(names));
  }
  function secrets() {
    const current = ctx.current();
    const allUsage = credentialUsage(current, { forDisplay: false });
    const { usedBy, refsByName } = credentialUsage(current, { forDisplay: true });
    const credentials = ctx.files.credentials();
    allKnownSecrets(current, credentials, allUsage);
    const hidden = ctx.desktop
      ? new Set(ctx.managementTokenEnvNames(current.raw).filter(name => !usedBy.has(name)))
      : new Set<string>();
    const displayNames = new Set<string>(usedBy.keys());
    const setCandidates = new Set<string>([
      ...allUsage.usedBy.keys(),
      ...allUsage.fallbackNames,
    ]);
    // Retain configured non-empty secrets (including env-only keys on disabled features) so operators can still inspect them.
    for (const name of setCandidates) {
      if (hidden.has(name)) continue;
      if (credentials.get(name)) displayNames.add(name);
    }
    return {
      file: credentials.paths.file,
      vaultProvider: readHeader(credentials.paths.file)?.provider,
      revision: credentials.revision,
      entries: credentials.list([...displayNames]).filter(item => (item.name !== CHATGPT && item.name !== LOCAL_NO_AUTH || item.source === 'file') && !hidden.has(item.name)).map(item => ({
        ...item,
        usedBy: [...new Set(usedBy.get(item.name) ?? [])],
        appRefs: refsByName.get(item.name) ?? [],
      })),
    };
  }

  routes.on('GET', '/api/secrets', () => secrets());
  routes.on('PUT', '/api/secrets', ({ body }) => {
    if (typeof body.name !== 'string' || (body.value !== null && typeof body.value !== 'string')) throw new HttpError(400, 'A name and a value, or null to remove it, are required.');
    if (typeof body.revision !== 'string') throw new HttpError(400, 'Reload the credential list before saving.');
    const current = ctx.current();
    const credentials = ctx.files.credentials();
    allKnownSecrets(current, credentials);
    credentials.set(body.name, body.value === null || body.value === '' ? null : body.value, body.revision);
    if (body.value) seenSecrets.add(body.value);
    ctx.invalidate();
    return secrets();
  });
  routes.on('DELETE', '/api/secrets', ({ body }) => {
    if (typeof body.name !== 'string' || !body.name) throw new HttpError(400, 'A credential name is required.');
    if (typeof body.revision !== 'string') throw new HttpError(400, 'Reload the credential list before saving.');
    const current = ctx.current();
    const allUsage = credentialUsage(current, { forDisplay: false });
    const { usedBy } = credentialUsage(current, { forDisplay: true });
    const credentials = ctx.files.credentials();
    allKnownSecrets(current, credentials, allUsage);
    if (body.revision !== credentials.revision) {
      throw new CredentialConflictError('Credentials changed since this page loaded. Reload before saving.');
    }
    const existing = credentials.list([body.name]).find(item => item.name === body.name);
    if (existing?.source === 'environment') {
      throw new HttpError(400, `${body.name} is managed by the external environment; change it there and restart.`);
    }
    const activeUsers = [...new Set(usedBy.get(body.name) ?? [])];
    if (existing?.set && activeUsers.length > 0) {
      throw new HttpError(400, `Disable ${body.name} before removing it, or remove its references first.`);
    }
    credentials.remove(body.name, body.revision);
    ctx.invalidate();
    return secrets();
  });

  return {
    allKnownSecrets, rememberSecrets, secrets,
    knownValues: () => [...seenSecrets, ctx.token],
    credentialUsed: (current: Current, name: string) => credentialUsage(current).usedBy.has(name),
  };
}
