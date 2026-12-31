import type { AppCredentialPolicy, AppManifest } from './types.js';

// This module is also used in the management browser. It never reads secrets.
export const trimCredentialName = (value: unknown): string => typeof value === 'string' ? value.trim() : '';

export function firstCredentialName(...values: unknown[]): string {
  for (const value of values) {
    const name = trimCredentialName(value);
    if (name) return name;
  }
  return '';
}

export function isCredentialRequired(policy: AppCredentialPolicy, essential: boolean): boolean {
  return policy === 'required' || (policy === 'essential' && essential);
}

/** Resolve the credential *name* for an instance. Never persist a fallback as an operator override. */
export function resolveAppCredential(
  manifest: Pick<AppManifest, 'traits' | 'defaults'>,
  tokenEnv?: unknown,
  settings: Readonly<Record<string, unknown>> = {},
) {
  const spec = manifest.traits?.credential;
  const account = manifest.traits?.account;
  const field = spec?.aliasField;
  const alias = field ? firstCredentialName(settings[field], manifest.defaults?.[field]) : '';
  const provider = spec?.providerField ? settings[spec.providerField] ?? manifest.defaults?.[spec.providerField] : undefined;
  const providerKey = typeof provider === 'string' && spec?.providerDefaultEnvs && Object.hasOwn(spec.providerDefaultEnvs, provider)
    ? spec.providerDefaultEnvs[provider] : '';
  const accountDefault = trimCredentialName(account?.defaultTokenEnv);
  // Preserve the original WebUI order for manifests declaring multiple fallbacks.
  const fallback = firstCredentialName(alias, accountDefault, spec?.defaultEnv, providerKey);
  const override = trimCredentialName(tokenEnv);
  const preferAlias = spec?.precedence === 'settings-first'
    || (spec?.precedence === 'settings-over-default-token' && !!accountDefault && override === accountDefault);
  const effective = (preferAlias && alias) || override || fallback;
  const policy: AppCredentialPolicy = spec?.policy ?? (
    !account || account.tokenOptional ? 'optional' : account.tokenFormat || account.required !== false ? 'required' : 'essential'
  );
  const diagnostic = spec?.missingDiagnostic;
  const missingDiagnostic = typeof diagnostic === 'string' ? diagnostic
    : diagnostic && typeof provider === 'string' && Object.hasOwn(diagnostic, provider) ? diagnostic[provider] : undefined;
  return { field, fallback, effective, policy, missingDiagnostic };
}
