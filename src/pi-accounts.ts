import type { OAuthCredential } from '@earendil-works/pi-ai';

// These names select an account, never a value in credentials.json or the environment.
const accounts = [
  { provider: 'github-copilot', label: 'GitHub Copilot', apiKeyEnv: 'GITHUB_COPILOT_OAUTH' },
  { provider: 'xai', label: 'Grok', apiKeyEnv: 'XAI_OAUTH' },
  { provider: 'kimi-coding', label: 'Kimi Code', apiKeyEnv: 'KIMI_CODE_OAUTH' },
] as const;

export type PiAccount = typeof accounts[number];
export const piAccount = (name: unknown) => accounts.find(account => account.apiKeyEnv === name);
export const piProvider = (id: unknown) => accounts.find(account => account.provider === id);

export type PiGrants = Partial<Record<PiAccount['provider'], { generation: string; credential?: OAuthCredential }>>;

export function validatePiGrants(grants: PiGrants) {
  if (!grants || typeof grants !== 'object' || Array.isArray(grants)) throw new Error();
  for (const [id, entry] of Object.entries(grants)) {
    if (!piProvider(id) || !entry || typeof entry.generation !== 'string' || !entry.generation) throw new Error();
    const grant = entry.credential;
    if (grant === undefined) continue; // A logout also invalidates in-flight sign-ins from other processes.
    if (grant?.type !== 'oauth' || !Number.isFinite(grant.expires) || grant.enterpriseUrl !== undefined
      || [grant.access, grant.refresh].some(value => typeof value !== 'string' || !value || /[\s\0]/.test(value))
      || (id === 'github-copilot' && (!Array.isArray(grant.availableModelIds)
        || grant.availableModelIds.some(value => typeof value !== 'string')))) throw new Error();
  }
}
