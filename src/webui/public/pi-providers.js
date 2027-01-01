// Match the built-in Pi account by credential, not just by provider: Grok and
// Kimi Code can also be selected as ordinary API-key catalog providers.
export const piProviders = [
  { provider: 'github-copilot', label: 'GitHub Copilot', apiKeyEnv: 'GITHUB_COPILOT_OAUTH' },
  { provider: 'xai', label: 'Grok', apiKeyEnv: 'XAI_OAUTH' },
  { provider: 'kimi-coding', label: 'Kimi Code', apiKeyEnv: 'KIMI_CODE_OAUTH' },
];

export const piProvider = id => piProviders.find(item => item.provider === id);
export const piCredential = name => typeof name === 'string' && piProviders.find(item => item.apiKeyEnv === name.trim());
export const piModel = ({ provider, apiKeyEnv }, id) => ({ provider, id, apiKeyEnv });

export function piForModel(model) {
  const pi = piCredential(model?.apiKeyEnv);
  return pi && model.provider === pi.provider && !model.api && !model.baseUrl ? pi : null;
}
