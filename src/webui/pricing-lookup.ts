import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import type { CredentialReader } from '../credentials.js';
import { remoteModelEntries, type ProviderProfile, type RemoteModelEntry } from './providers.js';
import { checkRate, type PricingModelRate } from './workbench.js';

type Quote = Pick<PricingModelRate, 'input' | 'output'> & Partial<Pick<PricingModelRate, 'cacheRead' | 'cacheWrite'>>;
type LookupResult =
  | { key: string; source: 'provider' | 'openrouter'; modelId: string; rate: Quote }
  | { key: string; error: 'not_found' | 'ambiguous' | 'unavailable' };

const openRouter: ProviderProfile = {
  id: 'openrouter', name: 'OpenRouter', api: 'openai-completions',
  baseUrl: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY',
};

// Both OpenRouter pricing and LiteLLM model_info quote USD per token.
// Missing cache prices are distinct from an explicit zero.
function quote(entry: RemoteModelEntry): Quote | undefined {
  const { pricing, model_info: info } = entry;
  const fields = pricing ?? info;
  if (!fields || (fields.currency ?? entry.currency ?? 'USD') !== 'USD') return;
  const perMillion = (field: string, value: unknown) => {
    if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value))) {
      throw new Error('Invalid price.');
    }
    return checkRate(entry.id, field, Number(value) * 1_000_000);
  };
  const read = pricing ? pricing.input_cache_read : fields.cache_read_input_token_cost;
  const write = pricing ? pricing.input_cache_write : fields.cache_creation_input_token_cost;
  try {
    return {
      input: perMillion('input', pricing ? pricing.prompt : fields.input_cost_per_token),
      output: perMillion('output', pricing ? pricing.completion : fields.output_cost_per_token),
      ...(read != null ? { cacheRead: perMillion('cacheRead', read) } : {}),
      ...(write != null ? { cacheWrite: perMillion('cacheWrite', write) } : {}),
    };
  } catch { return undefined; }
}

// Anthropic uses e.g. claude-opus-5-5, claude-fable-5-1, or claude-3-5-sonnet where OpenRouter uses dots.
// Restrict minor versions to 1-2 digits so 8-digit release dates (e.g. claude-sonnet-4-20250514) stay distinct;
// keep other suffixes (including dates, :free and :batch) significant.
function publicId(id: string) {
  return id.toLowerCase().replace(/\b(claude-(?:[a-z]+-\d+|\d+))-(\d{1,2})(?=$|[-:])/, '$1.$2');
}

function publicQuote(key: string, model: string, entries: RemoteModelEntry[]): LookupResult {
  const full = publicId(key);
  const id = publicId(model);
  let matches = entries.filter(item => publicId(item.id) === full);
  if (!matches.length) {
    matches = entries.filter(item => publicId(item.id) === id || (!id.includes('/') && publicId(item.id).endsWith('/' + id)));
  }
  if (matches.length > 1) return { key, error: 'ambiguous' };
  const match = matches[0];
  const rate = match && quote(match);
  return match && rate
    ? { key, source: 'openrouter', modelId: match.id, rate }
    : { key, error: 'not_found' };
}

/** A lookup is a preview. Only PUT /api/pricing updates estimates. */
export async function lookupPricing(
  keys: unknown, raw: Record<string, any>, profiles: ProviderProfile[], credential: CredentialReader, request: typeof fetch = fetch,
) {
  if (!Array.isArray(keys) || !keys.length || keys.length > 100 ||
      keys.some(key => typeof key !== 'string' || !key.trim() || key.length > 200 || key.endsWith('/'))) {
    throw new Error('Provide 1–100 model names or provider/model identifiers of up to 200 characters.');
  }

  // Two models can share a provider name but use different APIs, keys or endpoints.
  const configured = [raw.model, raw.review?.model, raw.compaction?.model].filter(model => model?.baseUrl);
  const listings = new Map<string, Promise<RemoteModelEntry[] | undefined>>();
  const list = (profile: ProviderProfile) => {
    const endpoint = JSON.stringify([profile.api, profile.baseUrl, profile.apiKeyEnv]);
    if (!listings.has(endpoint)) {
      listings.set(endpoint, remoteModelEntries(profile, request, credential, AbortSignal.timeout(8_000)).catch(() => undefined));
    }
    return listings.get(endpoint)!;
  };
  let catalog: Promise<RemoteModelEntry[] | undefined> | undefined;
  const results = await Promise.all([...new Set<string>(keys.map(key => key.trim()))].map(async (key): Promise<LookupResult> => {
    const slash = key.indexOf('/');
    const provider = key.slice(0, Math.max(0, slash));
    const model = key.slice(slash + 1);
    const exact = configured.find(item => (item.provider ?? 'openai') === provider && item.id === model);
    const named = profiles.filter(profile => profile.name === provider);
    // A built-in model can override just the endpoint and inherit its API from Pi.
    const profile = exact
      ? {
        id: provider, name: provider, api: exact.api ?? builtinModels().getModel(provider, model)?.api,
        baseUrl: exact.baseUrl, apiKeyEnv: exact.apiKeyEnv ?? 'MODEL_API_KEY',
      }
      : named.length === 1 ? named[0] : undefined;
    if (profile) {
      const entries = await list(profile);
      const matches = entries?.filter(item => item.id === model);
      const rate = matches?.length === 1 && quote(matches[0]!);
      if (rate) return { key, source: 'provider', modelId: model, rate };
    }

    // Download the public catalog once, without sending a credential or any local names.
    catalog ??= remoteModelEntries(openRouter, request, () => undefined, AbortSignal.timeout(8_000)).catch(() => undefined);
    const entries = await catalog;
    return entries ? publicQuote(key, model, entries) : { key, error: 'unavailable' };
  }));
  return { currency: 'USD', results };
}
