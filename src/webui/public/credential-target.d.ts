import type { AppManifest } from '@qiuyue-os/app-sdk';

export function credentialTarget(
  id: string,
  manifest: AppManifest | undefined,
  tokenEnv: unknown,
  settings: Record<string, unknown>,
  providerKeys?: Readonly<Record<string, string>>,
): { field?: string; fallback: string; effective: string; legacyYoutube: boolean; key: string };
