import type { AppCredentialPolicy, AppManifest, AppTraits } from '@qiuyue-os/app-sdk';
import type { Config } from '../../config.js';
import type { AppModelEntry } from '../app-contributions.js';

export function appModelEndpoint(raw: Record<string, any>, item: AppModelEntry): {
  enabled: boolean;
  apiKeyEnv: string;
  fallback: string;
  explicitBinding: boolean;
  baseUrl: string;
  model: string;
};
export function addsModelCredentialUse(before: Config, after: Config, name: string, appModels: AppModelEntry[]): boolean;
export function searchRerankFormat(api: string | undefined): string | undefined;

export const CREDENTIAL_ENV_RE: RegExp;

export function trimCredentialName(value: unknown): string;

export function firstCredentialName(...values: unknown[]): string;

export function appCredentialPolicy(
  manifest: AppManifest | undefined,
  id?: string,
): AppCredentialPolicy;

export function requiresCredentialToEnable(options: {
  traits?: AppTraits;
  manifest?: AppManifest;
  appId?: string;
  effectiveEssential?: boolean;
  effectiveTokenEnv?: unknown;
  policy?: AppCredentialPolicy;
}): boolean;

export function credentialTarget(
  id: string,
  manifest: AppManifest | undefined,
  tokenEnv: unknown,
  settings: Record<string, unknown>,
  providerKeys?: Readonly<Record<string, string>>,
): {
  field?: string;
  fallback: string;
  effective: string;
  legacyYoutube: boolean;
  legacySettingsOnly: boolean;
  policy: AppCredentialPolicy;
  key: string;
};
