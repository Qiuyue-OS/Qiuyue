// Shared credential policy & target resolution for WebUI backend and frontend.
// Modern apps declare `traits.credential` formally in `app.json`; compatibility
// with pre-declaration first-party packages is isolated in `legacyCredentialCompat`.

import { firstCredentialName, isCredentialRequired, resolveAppCredential, trimCredentialName } from '@qiuyue-os/app-sdk/credential';

export { firstCredentialName, trimCredentialName };
export const CREDENTIAL_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const LEGACY_PRE_DECLARATION_CREDENTIALS = Object.freeze({
  'web-search': Object.freeze({ aliasField: 'searchKeyEnv', providerField: 'provider', precedence: 'token-first', policy: 'optional' }),
  bilibili: Object.freeze({ aliasField: 'cookieEnv', precedence: 'settings-over-default-token' }),
  xiaohongshu: Object.freeze({ aliasField: 'tokenEnv', precedence: 'settings-over-default-token' }),
  music: Object.freeze({ aliasField: 'apiKeyEnv', precedence: 'token-first', policy: 'optional' }),
  'voice-tts': Object.freeze({ aliasField: 'apiKeyEnv', precedence: 'token-first', policy: 'optional' }),
  youtube: Object.freeze({ aliasField: 'apiKeyEnv', precedence: 'token-first', policy: 'optional' }),
  'mcp-bridge': Object.freeze({ aliasField: 'apiKeyEnv', precedence: 'settings-first', policy: 'optional' }),
});

/**
 * Single isolated compatibility boundary for pre-declaration first-party packages
 * (older installed `1.0.0`/`1.0.1` packages or manifests written before `traits.credential`).
 */
function legacyCredentialCompat(id, manifest) {
  const formal = manifest?.traits?.credential;
  const legacyYoutube = id === 'youtube' && /^1\.0\.[01]$/.test(manifest?.version ?? '');
  if (formal) {
    return { spec: formal, legacySettingsOnly: legacyYoutube, legacyOptionalSocial: false };
  }
  const account = manifest?.traits?.account;
  const legacyOptionalSocial = Boolean(
    account
    && account.tokenOptional === undefined
    && manifest?.category === 'social'
    && (id === 'bilibili' || id === 'xiaohongshu')
    && account.platform === id
    && /^1\.0\.[01]$/.test(manifest?.version ?? ''),
  );
  return {
    spec: LEGACY_PRE_DECLARATION_CREDENTIALS[id] ?? null,
    legacySettingsOnly: legacyYoutube,
    legacyOptionalSocial,
  };
}

/** Resolve enablement credential policy (`'optional' | 'essential' | 'required'`) consistently across backend and frontend. */
export function appCredentialPolicy(manifest, id = manifest?.id ?? '') {
  const { spec, legacyOptionalSocial } = legacyCredentialCompat(id, manifest);
  if (legacyOptionalSocial) return 'optional';
  return resolveAppCredential({ traits: { ...manifest?.traits, credential: spec } }).policy;
}

export function requiresCredentialToEnable({
  traits,
  manifest = undefined,
  appId = manifest?.id ?? '',
  effectiveEssential,
  effectiveTokenEnv,
  policy = undefined,
}) {
  if (!trimCredentialName(effectiveTokenEnv) && !(manifest?.traits?.credential?.policy ?? traits?.credential?.policy)) return false;
  const resolvedPolicy = policy || (manifest ? appCredentialPolicy(manifest, appId) : undefined);
  if (resolvedPolicy) return isCredentialRequired(resolvedPolicy, Boolean(effectiveEssential));
  const account = traits?.account;
  return Boolean(account && !account.tokenOptional && (effectiveEssential || account.tokenFormat !== undefined || account.required));
}

export function credentialTarget(id, manifest, tokenEnv, settings, providerKeys) {
  const { spec, legacySettingsOnly } = legacyCredentialCompat(id, manifest);
  const provider = spec?.providerField ? settings?.[spec.providerField] ?? manifest?.defaults?.[spec.providerField] : undefined;
  const override = trimCredentialName(tokenEnv);
  const { field, fallback, effective } = resolveAppCredential({
    defaults: manifest?.defaults,
    traits: {
      ...manifest?.traits,
      credential: spec && { ...spec, providerDefaultEnvs: spec.providerDefaultEnvs ?? providerKeys },
    },
  }, legacySettingsOnly ? undefined : override, settings);
  const policy = appCredentialPolicy(manifest, id);
  return {
    field,
    fallback,
    effective,
    legacyYoutube: legacySettingsOnly,
    legacySettingsOnly,
    policy,
    key: JSON.stringify([id, provider ?? '', override, fallback, effective]),
  };
}

// Drafts retain the spelling from disk. Compare and display the same formats as loadConfig.
export function searchRerankFormat(api) {
  return api === 'standard' ? 'flat' : api === 'dashscope' ? 'nested' : api;
}

const reservedModelKeys = new Set(['OPENAI_CHATGPT_OAUTH', 'DEEPSEEK_PLATFORM_OAUTH', 'QIUYUE_DSH_GRANT', 'QIUYUE_LOCAL_NO_AUTH']);

// Bindings are validated against top-level schema fields during manifest discovery.
// The same resolution drives the editor, saved provider targets and credential-use checks.
export function appModelEndpoint(raw, { instanceId, appId, manifest, model, origin }) {
  const entry = raw?.apps?.[instanceId];
  const settings = entry?.settings ?? {};
  const enabled = typeof entry === 'boolean' ? entry
    : entry == null ? manifest.defaultEnabled === true : entry.enabled !== false && (entry.app ?? instanceId) === appId;
  const urlKey = model.bindings.baseUrl.slice('settings.'.length);
  const modelKey = model.bindings.model.slice('settings.'.length);
  const { effective: apiKeyEnv, fallback, field } = credentialTarget(appId, manifest, entry?.tokenEnv, settings);
  // A package's defaults alone cannot designate a destination for a saved secret.
  const explicitBinding = enabled && !reservedModelKeys.has(apiKeyEnv) && Boolean(trimCredentialName(settings[urlKey]) && apiKeyEnv
    && (origin === 'builtin' || firstCredentialName(entry?.tokenEnv, field && settings[field])));
  return {
    enabled, apiKeyEnv, fallback, explicitBinding,
    baseUrl: settings[urlKey] ?? manifest.defaults?.[urlKey] ?? '',
    model: settings[modelKey] ?? manifest.defaults?.[modelKey] ?? '',
  };
}

// Explicit model edits are checked per role. Keeping a role can still give its
// key to a new consumer when an override is removed or another endpoint is enabled.
export function addsModelCredentialUse(before, after, name, appModels = []) {
  const uses = model => model && (model.apiKeyEnv ?? 'MODEL_API_KEY') === name;
  if (before.review?.model && !after.review?.model && uses(after.model)) return true;
  if (before.compaction?.model && !after.compaction?.model && (uses(after.model) || uses(after.review?.model))) return true;

  const endpoints = config => {
    const embedding = config.embedding;
    const rerank = embedding?.rerank;
    const search = embedding?.searchRerank;
    return {
      ...Object.fromEntries(appModels.map(item => {
        const target = appModelEndpoint(config, item);
        return [item.role, target.enabled && target.apiKeyEnv === name ? target.baseUrl : null];
      })),
      embedding: embedding?.enabled && uses(embedding) ? embedding.baseUrl : null,
      rerank: rerank?.enabled && firstCredentialName(rerank.apiKeyEnv, embedding.apiKeyEnv, 'MODEL_API_KEY') === name
        ? rerank.baseUrl ?? embedding.baseUrl : null,
      search: search?.enabled && search.apiKeyEnv === name ? JSON.stringify([searchRerankFormat(search.api) ?? 'flat', search.url]) : null,
    };
  };
  const previous = endpoints(before);
  return Object.entries(endpoints(after)).some(([role, target]) => target !== null && target !== previous[role]);
}
