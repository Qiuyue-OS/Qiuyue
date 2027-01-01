import type { CredentialReader } from './credentials.js';

// Callers reject account names with requireIndependentKey first. Importing credentials at runtime would load the drawing App here.
export const environmentCredential: CredentialReader = name => process.env[name];

export function requestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function jsonPost(body: unknown, key: string | undefined, signal: AbortSignal): RequestInit {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;
  return { method: 'POST', headers, body: JSON.stringify(body), signal };
}
