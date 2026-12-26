// Shared credential policy & target resolution for WebUI backend and frontend.
// Modern apps declare `traits.credential` formally in `app.json`; compatibility
// with pre-declaration first-party packages is isolated in `legacyCredentialCompat`.

export const CREDENTIAL_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const trimCredentialName = value => (typeof value === 'string' ? value.trim() : '');

export function firstCredentialName(...values) {
  for (const value of values) {
    const trimmed = trimCredentialName(value);
    if (trimmed) return trimmed;
  }
  return '';
}

const LEGACY_PRE_DECLARATION_CREDENTIALS = Object.freeze({
  drawing: Object.freeze({ aliasField: 'apiKeyEnv', defaultEnv: 'MODEL_API_KEY', precedence: 'token-first', policy: 'essential' }),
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
  if (spec?.policy === 'optional' || spec?.policy === 'essential' || spec?.policy === 'required') {
    return spec.policy;
  }
  const account = manifest?.traits?.account;
  if (account?.tokenOptional) return 'optional';
  if (account?.tokenFormat || (account && account.required !== false)) return 'required';
  if (legacyOptionalSocial) return 'optional';
  if (account) return 'essential';
  return 'optional';
}

export function requiresCredentialToEnable({
  traits,
  manifest = undefined,
  appId = manifest?.id ?? '',
  effectiveEssential,
  effectiveTokenEnv,
  policy = undefined,
}) {
  if (!trimCredentialName(effectiveTokenEnv)) return false;
  const resolvedPolicy = policy || (manifest ? appCredentialPolicy(manifest, appId) : undefined);
  if (resolvedPolicy) return resolvedPolicy === 'required' || (resolvedPolicy === 'essential' && Boolean(effectiveEssential));
  const account = traits?.account;
  return Boolean(account && !account.tokenOptional && (effectiveEssential || account.tokenFormat !== undefined || account.required));
}

export function credentialTarget(id, manifest, tokenEnv, settings, providerKeys) {
  const { spec, legacySettingsOnly } = legacyCredentialCompat(id, manifest);
  const field = spec?.aliasField;
  const defaults = manifest?.defaults;
  const providerField = spec?.providerField;
  const provider = providerField ? (settings?.[providerField] ?? defaults?.[providerField]) : undefined;
  const accountDefault = trimCredentialName(manifest?.traits?.account?.defaultTokenEnv);
  const override = trimCredentialName(tokenEnv);
  const setting = field ? firstCredentialName(settings?.[field], defaults?.[field]) : '';
  const providerDefault = provider !== undefined
    ? firstCredentialName(spec?.providerDefaultEnvs?.[provider], providerKeys?.[provider])
    : '';
  const fallback = firstCredentialName(setting, accountDefault, spec?.defaultEnv, providerDefault);
  const precedence = spec?.precedence ?? 'token-first';
  const settingsFirst = precedence === 'settings-first'
    || (precedence === 'settings-over-default-token' && Boolean(accountDefault) && override === accountDefault);
  const effective = legacySettingsOnly ? setting : (settingsFirst && setting) || override || fallback;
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
