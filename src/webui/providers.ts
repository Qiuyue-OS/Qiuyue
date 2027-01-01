import { API, DEEPSEEK, GRANT, unavailable } from '../deepseek-store.js';
import { deepSeekCatalog } from '../deepseek-http.js';
import { CHATGPT, RESOURCE, oauthSecrets, subscription } from '../oauth-store.js';
import { piAccount } from '../pi-accounts.js';
import { subscriptionHttpError } from '../oauth-response.js';
import { bindSubscription } from '../subscription.js';
import { checkCredentialName, environmentCredential, type CredentialReader } from '../credentials.js';
import { existsSync, readFileSync } from 'node:fs';
import { writeAtomic } from './files.js';
import { normalizeContext } from '@earendil-works/pi-ai';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { Type } from 'typebox';
import { CREDENTIAL_ENV_PATTERN } from '../app-manifest.js';
import { appContributions } from './app-contributions.js';
import type { Config } from '../config.js';
import { LOCAL_NO_AUTH, localModelBaseUrl } from '../model-config.js';
import { compatKeysForApi, createModelBackend, supportedThinkingLevels, validateModelConfig, type ModelConfig } from '../model.js';
import { EmbeddingClient } from '../embedding.js';
import { ChatRerankClient } from '../recall-rerank.js';
import { createSearchReranker } from '../search-rerank.js';
import { hash } from './files.js';
import { subscriptionEstimate, type PricingConfig, type SubscriptionEstimate } from './workbench.js';
import { appModelEndpoint, firstCredentialName, trimCredentialName } from './public/credential-target.js';
import { RED_PNG_BASE64 } from '../probe.js';
import { scrubDiagnosticText } from './diagnostics.js';

export const providerApis = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai', 'google-interactions'] as const;
/**
 * A model provider the operator keeps for the page: an endpoint, its API, and where its key lives.
 * The daemon never reads these; choosing one for a model or App copies its fields into the configuration.
 */
export interface ProviderProfile { id: string; name: string; api: typeof providerApis[number]; baseUrl: string; apiKeyEnv: string; compat?: Record<string, unknown> }

export type ModelTarget = Pick<ModelConfig, 'provider' | 'apiKeyEnv' | 'api' | 'baseUrl'>;

function endpoint(baseUrl?: string) {
  return baseUrl ? new URL(baseUrl).href.replace(/\/+$/, '') : '';
}

// A built-in DeepSeek model can override only its address. Its protocol is
// still Chat Completions, just as in an explicit listing profile.
function normalizedTarget(target: ModelTarget) {
  const implicit = target.provider === 'deepseek' && target.api === undefined;
  return {
    provider: target.provider,
    api: implicit ? 'openai-completions' : target.api,
    baseUrl: endpoint(target.baseUrl ?? (implicit ? API : undefined)),
  };
}

type BindingOptions = { listingId?: string; providers?: ProviderProfile[] };

function checkProfile(profile: ProviderProfile) {
  if (typeof profile.id !== 'string' || !profile.id) throw new Error('A provider needs an ID.');
  if (typeof profile.name !== 'string' || !profile.name.trim()) throw new Error('A provider needs a name.');
  if (!providerApis.includes(profile.api)) throw new Error(`A provider's API must be one of ${providerApis.join(', ')}.`);
  let url: URL | undefined;
  try { url = new URL(profile.baseUrl); } catch { /* reported below */ }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error(`${profile.name}: the base URL must be HTTP/HTTPS without credentials, query parameters, or a fragment.`);
  checkCredentialName(profile.apiKeyEnv);
  if (piAccount(profile.apiKeyEnv)) throw new Error('Account sign-in requires a built-in model. / 账号登录只能使用内置模型。');
  if (profile.apiKeyEnv === GRANT || (profile.apiKeyEnv === DEEPSEEK
    && !((profile.api === 'anthropic-messages' && profile.baseUrl === API + '/anthropic')
      || (profile.api === 'openai-completions' && profile.baseUrl === API)))) throw new Error('Select the official DeepSeek endpoint.');
  if (profile.apiKeyEnv === LOCAL_NO_AUTH && profile.api !== 'openai-completions') throw new Error('Keyless models require openai-completions.');
  if (profile.apiKeyEnv === CHATGPT && (profile.api !== 'openai-responses' || profile.baseUrl !== RESOURCE)) throw new Error('ChatGPT requires OpenAI Responses at ' + RESOURCE);
  if (profile.compat !== undefined && (!profile.compat || typeof profile.compat !== 'object' || Array.isArray(profile.compat))) throw new Error(`${profile.name}: compat must be an object.`);
}

export class ProviderProfiles {
  constructor(private path: string, private configDir: string) {}

  /** Resolve listing roles from the saved file and static manifests, never client-supplied field mappings. */
  private *auxiliaryTargets(raw: Record<string, any>): Generator<ModelTarget> {
    if (raw.embedding?.enabled === true) {
      yield { provider: 'embedding', api: 'openai-completions', baseUrl: raw.embedding.baseUrl,
        apiKeyEnv: firstCredentialName(raw.embedding.apiKeyEnv, 'MODEL_API_KEY') };
    }
    for (const item of appContributions(raw, this.configDir).appModels) {
      if (item.model.protocol !== 'openai-compatible') continue;
      const { explicitBinding, baseUrl, apiKeyEnv } = appModelEndpoint(raw, item);
      if (explicitBinding && !piAccount(apiKeyEnv) && ![LOCAL_NO_AUTH, CHATGPT, DEEPSEEK, GRANT].includes(apiKeyEnv)) {
        yield { provider: item.role, api: 'openai-completions', baseUrl, apiKeyEnv };
      }
    }
  }

  private *savedTargets(raw: Record<string, any>, options: BindingOptions = {}): Generator<ModelTarget> {
    for (const model of [raw.model, raw.review?.model, raw.compaction?.model]) {
      if (model) yield { provider: 'openai', apiKeyEnv: 'MODEL_API_KEY', ...model };
    }
    const auxiliary = options.listingId ? [...this.auxiliaryTargets(raw)] : undefined;
    for (const profile of options.providers ?? this.list(raw, auxiliary)) yield { ...profile, provider: profile.name };
    const listing = auxiliary?.find(target => target.provider === options.listingId);
    if (listing) yield listing;
  }

  hasSavedKey(raw: Record<string, any>, key: string) {
    for (const target of this.savedTargets(raw)) if (target.apiKeyEnv === key) return true;
    return false;
  }

  /** A name is reusable only when all persisted references agree on the wire
   * destination. Keep aliases for matching, but do not equate implicit routes
   * from unrelated catalogs whose endpoint or protocol is not specified. */
  private uniqueBinding(raw: Record<string, any>, key: string, options?: BindingOptions) {
    const providers = new Set<string>();
    let first: ReturnType<typeof normalizedTarget> | undefined;
    for (const target of this.savedTargets(raw, options)) {
      if (target.apiKeyEnv !== key) continue;
      const current = normalizedTarget(target);
      first ??= current;
      if (current.baseUrl !== first.baseUrl || current.api !== first.api
        || ((!first.api || !first.baseUrl) && current.provider !== first.provider)) return;
      providers.add(current.provider);
    }
    return first && { ...first, providers };
  }

  /** Caller hints can narrow a saved destination. They never establish one. */
  walletBinding(raw: Record<string, any>, key: string, query: URLSearchParams) {
    if (piAccount(key) || [LOCAL_NO_AUTH, CHATGPT, DEEPSEEK, GRANT].includes(key)) return false;
    try {
      const saved = this.uniqueBinding(raw, key);
      return !!saved && saved.api === 'openai-completions' && (saved.baseUrl === API || saved.baseUrl === API + '/v1')
        && (!query.has('provider') || saved.providers.has(query.get('provider')!))
        && (!query.has('api') || query.get('api') === saved.api)
        && (!query.has('baseUrl') || endpoint(query.get('baseUrl')!) === saved.baseUrl);
    } catch { return false; }
  }

  /** Only persisted targets bind a credential. A model ID can change on the same endpoint. */
  hasBinding(raw: Record<string, any>, target: ModelTarget, options?: BindingOptions) {
    try {
      const saved = this.uniqueBinding(raw, target.apiKeyEnv, options);
      const selected = normalizedTarget(target);
      return !!saved && saved.providers.has(selected.provider) && saved.api === selected.api && saved.baseUrl === selected.baseUrl;
    } catch { return false; }
  }

  /** The saved list; before the first save, one drawn from the endpoints the configuration already uses. */
  list(raw: Record<string, any>, auxiliary?: ModelTarget[]): ProviderProfile[] {
    if (existsSync(this.path)) return JSON.parse(readFileSync(this.path, 'utf8')).providers;
    const seen = new Map<string, ProviderProfile>();
    const add = (name: string, api: ProviderProfile['api'], baseUrl: unknown, apiKeyEnv: unknown, compat?: Record<string, unknown>) => {
      const urlText = typeof baseUrl === 'string' ? baseUrl.trim() : '';
      const envName = trimCredentialName(apiKeyEnv);
      if (!urlText || !envName || piAccount(envName)) return;
      const key = `${new URL(urlText).href.replace(/\/+$/, '')}|${api}|${envName}`;
      // Stable until saved, so an edit made from one listing still finds its entry.
      if (!seen.has(key)) seen.set(key, { id: `seed-${hash(key).slice(0, 12)}`, name, api, baseUrl: urlText, apiKeyEnv: envName, ...(compat ? { compat } : {}) });
    };
    for (const [name, model] of [['model', raw.model], ['review.model', raw.review?.model], ['compaction.model', raw.compaction?.model]] as const) {
      try { if (model?.api) add(model.provider ?? name, model.api, model.baseUrl, firstCredentialName(model.apiKeyEnv, 'MODEL_API_KEY'), model.compat); }
      catch { /* an invalid endpoint does not hide the others */ }
    }
    for (const target of auxiliary ?? this.auxiliaryTargets(raw)) {
      try {
        if (target.baseUrl && target.api) add(new URL(target.baseUrl).host, target.api, target.baseUrl, target.apiKeyEnv);
      } catch { /* likewise */ }
    }
    return [...seen.values()];
  }
  save(providers: ProviderProfile[], checkBinding: (profile: ProviderProfile) => void) {
    if (!Array.isArray(providers)) throw new Error('Providers must be a list.');
    for (const profile of providers) {
      checkProfile(profile);
      checkBinding(profile);
    }
    if (new Set(providers.map(profile => profile.id)).size !== providers.length) throw new Error('Provider IDs must be unique.');
    writeAtomic(this.path, JSON.stringify({ providers }, null, 2) + '\n');
    return providers;
  }
}

const trimmed = (url: string) => url.replace(/\/+$/, '');
/** The model IDs an endpoint offers, from its /models listing. */
export async function remoteModels(profile: ProviderProfile, request: typeof fetch = fetch, credential: CredentialReader = environmentCredential): Promise<string[]> {
  return (await remoteModelList(profile, request, credential)).models;
}

export async function remoteModelList(profile: ProviderProfile, request: typeof fetch, credential: CredentialReader) {
  const entries = await remoteModelEntries(profile, request, credential);
  const models = entries.map(item => item.id);
  if (profile.apiKeyEnv === LOCAL_NO_AUTH) return { models: models.sort(), baseUrl: localModelBaseUrl(profile.baseUrl) };
  if (profile.apiKeyEnv !== CHATGPT) return { models: models.sort() };
  return {
    ...subscription(profile.apiKeyEnv), models,
    modelEntries: entries.map(({ id, displayName }) => ({ slug: id, display_name: displayName ?? id })),
  };
}

export interface RemoteModelEntry {
  displayName?: string;
  id: string;
  pricing?: Record<string, unknown>;
  model_info?: Record<string, unknown>;
  currency?: string;
}

/** Keep optional prices on the server. The model picker only exposes IDs. */
export async function remoteModelEntries(profile: ProviderProfile, request: typeof fetch, credential: CredentialReader, signal = AbortSignal.timeout(15_000)): Promise<RemoteModelEntry[]> {
  checkProfile(profile);
  if (profile.apiKeyEnv === DEEPSEEK) {
    const builtin = builtinModels().getModels('deepseek').map(model => model.id);
    const ids = await deepSeekCatalog(credential, request, signal, builtin);
    return ids.map(id => ({ id }));
  }
  if (profile.apiKeyEnv === CHATGPT) {
    const session = bindSubscription(credential);
    const response = await session.fetch(request)(RESOURCE + '/models', { method: 'GET', signal, redirect: 'error' });
    if (!response.ok) throw new Error((await subscriptionHttpError(response)).message);
    const body = await response.json() as { models?: { slug?: unknown; display_name?: unknown; visibility?: unknown }[] };
    await session.wait(signal);
    if (!Array.isArray(body?.models)) throw new Error('ChatGPT did not return a model list.');
    return body.models.flatMap(item => {
      if (item?.visibility !== 'list' || typeof item.slug !== 'string' || !item.slug.trim()) return [];
      return [{ id: item.slug, displayName: typeof item.display_name === 'string' && item.display_name.trim() ? item.display_name : item.slug }];
    });
  }
  const key = profile.apiKeyEnv === LOCAL_NO_AUTH ? undefined : credential(profile.apiKeyEnv);
  if (profile.api === 'google-generative-ai' || profile.api === 'google-interactions') {
    // Match the generation adapter: baseUrl already includes the API version (usually /v1beta).
    const url = new URL(`${trimmed(profile.baseUrl)}/models`);
    const headers = key ? { 'x-goog-api-key': key } : undefined;
    const models = new Map<string, RemoteModelEntry>();
    const pages = new Set<string>();
    while (true) {
      const response = await request(url.href, { headers, signal, redirect: 'error' });
      if (!response.ok) throw new Error(`The model list could not be read: HTTP ${response.status} from ${url}.`);
      const body = await response.json() as { models?: { name?: unknown; supportedGenerationMethods?: string[] }[]; nextPageToken?: string };
      if (!Array.isArray(body.models)) throw new Error(`${url} did not return a model list.`);
      for (const item of body.models) {
        if (typeof item?.name !== 'string' || !item.name) continue;
        if (item.supportedGenerationMethods && !item.supportedGenerationMethods.includes('generateContent') && !item.supportedGenerationMethods.includes('streamGenerateContent')) continue;
        const id = item.name.replace(/^models\//, '');
        if (id) models.set(id, { ...item, id });
      }
      if (!body.nextPageToken) return [...models.values()];
      if (pages.has(body.nextPageToken)) throw new Error('The model list repeated a page token.');
      pages.add(body.nextPageToken);
      url.searchParams.set('pageToken', body.nextPageToken);
    }
  }
  const anthropic = profile.api === 'anthropic-messages';
  const headers: Record<string, string> = anthropic ? { 'anthropic-version': '2023-06-01', ...(key ? { 'x-api-key': key } : {}) } : (key ? { Authorization: `Bearer ${key}` } : {});
  const base = profile.apiKeyEnv === LOCAL_NO_AUTH ? localModelBaseUrl(profile.baseUrl) : trimmed(profile.baseUrl);
  // A base URL may stop before /v1, as the main model's often does.
  const urls = base.endsWith('/v1') ? [`${base}/models`] : [`${base}/models`, `${base}/v1/models`];
  // Local servers often serve a web app (HTTP 200 HTML) on unversioned paths.
  if (!anthropic && new URL(base).pathname === '/') urls.reverse();
  let failure = '';
  for (const url of urls) {
    const response = await request(url, { headers, signal, redirect: 'error' });
    if (!response.ok) {
      failure = `HTTP ${response.status} from ${url}`;
      if (response.status !== 404) break;
      continue;
    }
    const body = await response.json().catch(error => {
      if (error instanceof SyntaxError) return null;
      throw error;
    }) as { data?: RemoteModelEntry[] } | null;
    if (!Array.isArray(body?.data)) { failure = `${url} did not return a model list.`; continue; }
    return body.data.filter(item => typeof item?.id === 'string' && item.id);
  }
  throw new Error(`The model list could not be read: ${failure}.`);
}

export const setupEnvironmentKeys = [
  'DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY',
  'OPENROUTER_API_KEY', 'MOONSHOT_API_KEY', 'DASHSCOPE_API_KEY', 'ZHIPU_API_KEY',
];

/** Auto-discovery only talks to fixed loopback addresses, without credentials or redirects. */
export async function localProbes(request: typeof fetch = fetch, environment: NodeJS.ProcessEnv = process.env) {
  const env = Object.fromEntries(setupEnvironmentKeys.map(name => [name, Boolean(environment[name]?.trim())]));
  const signal = AbortSignal.timeout(1200);
  const probes = await Promise.all([
    { id: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1' },
    { id: 'lmstudio', baseUrl: 'http://127.0.0.1:1234/v1' },
  ].map(async target => {
    try {
      const entries = await remoteModelEntries({
        ...target, name: target.id, api: 'openai-completions', apiKeyEnv: LOCAL_NO_AUTH,
      }, request, () => undefined, signal);
      const models = [...new Set(entries.map(entry => entry.id.trim()).filter(Boolean))].slice(0, 100);
      return { ...target, reachable: true, models };
    } catch {
      return { ...target, reachable: false, models: [] };
    }
  }));
  return { probes, env, keylessApiKeyEnv: LOCAL_NO_AUTH };
}

/** Explicit environment reuse during setup is limited to the catalog's original endpoint and key. */
export async function allowsSetupEnvironment(model: ModelTarget | Record<string, unknown>) {
  if (model.api || model.baseUrl || typeof model.apiKeyEnv !== 'string' || !setupEnvironmentKeys.includes(model.apiKeyEnv)
    || !environmentCredential(model.apiKeyEnv)?.trim()) return false;
  return (await catalogVisionProviders()).some(entry => entry.id === model.provider && entry.apiKeyEnv === model.apiKeyEnv);
}

export const VISION_PROBE_PNG_BASE64 = RED_PNG_BASE64;

/** Send one short request to a model configuration and report what came back. */
export async function testModel(
  config: ModelConfig,
  timeoutMs = 60_000,
  credential: CredentialReader = environmentCredential,
  options: { requireVision?: boolean; probeImage?: boolean; pricing?: PricingConfig } = {},
) {
  validateModelConfig(config);
  const { model, stream } = createModelBackend(config, credential, options);
  const started = Date.now();
  const probeTools = model.provider === 'deepseek' && model.id === 'deepseek-flash'
    && (config.apiKeyEnv === DEEPSEEK || model.baseUrl === API);
  const shouldProbeImage = probeTools || (options.probeImage ?? options.requireVision !== false);
  const userContent = shouldProbeImage
    ? [
      { type: 'text' as const, text: probeTools ? 'Call report_color with the color of the image in English.' : 'ping' },
      { type: 'image' as const, mimeType: 'image/png', data: VISION_PROBE_PNG_BASE64 },
    ]
    : 'ping';
  const context = normalizeContext({
    systemPrompt: probeTools ? 'Use the provided tool once. Do not reply with text.' : shouldProbeImage ? 'Connection test. Call probe_ok once.' : 'This is a connection test. Reply with OK.',
    tools: probeTools ? [{ name: 'report_color', description: 'Report the dominant image color.',
      parameters: Type.Object({ color: Type.String() }) }] : shouldProbeImage ? [{ name: 'probe_ok', description: 'Confirm the test.', parameters: Type.Object({}) }] : undefined,
    messages: [{ role: 'user', content: userContent, timestamp: started }],
  });
  const reasoning = config.thinkingLevel === 'off' ? undefined : config.thinkingLevel;
  let httpStatus: number | undefined;
  let retryAt: number | undefined;
  const reply = await stream(model, context, {
    maxTokens: Math.min(reasoning ? 4096 : 1024, model.maxTokens), reasoning,
    signal: AbortSignal.timeout(timeoutMs), maxRetries: 0, cacheRetention: 'none',
    onResponse: response => {
      httpStatus = response.status;
      const retry = response.headers['retry-after'];
      if (retry) retryAt = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
    },
  }).result();
  if (reply.stopReason === 'error' || reply.stopReason === 'aborted') {
    if (config.apiKeyEnv === DEEPSEEK) throw unavailable();
    const message = reply.errorMessage ?? `The model stopped: ${reply.stopReason}.`;
    throw Object.assign(new Error(message), { status: httpStatus, retryAt, name: reply.stopReason === 'aborted' ? 'AbortError' : 'Error' });
  }
  if (probeTools) {
    const call = reply.content.find(block => block.type === 'toolCall');
    if (reply.stopReason !== 'toolUse' || call?.name !== 'report_color' || String(call.arguments.color).trim().toLowerCase() !== 'red') {
      throw new Error('DeepSeek did not confirm both image input and tool calling.');
    }
  }
  const text = probeTools ? 'OK' : reply.content.filter(block => block.type === 'text').map(block => block.text).join('').trim();
  const account = piAccount(config.apiKeyEnv);
  const billingMode = subscription(config.apiKeyEnv).billingMode ?? 'api';
  const estimate: SubscriptionEstimate | undefined = billingMode === 'subscription'
    ? subscriptionEstimate(options.pricing, model.provider, model.id, reply.usage, reply.usage.cost.total) : undefined;
  const toolCall = probeTools || reply.content.some(block => block.type === 'toolCall' && block.name === 'probe_ok');
  const ms = Date.now() - started;
  return {
    billingMode, ...(account && { provider: account.provider }), ...estimate,
    ok: true, ms, latencyMs: ms, authOk: true, upstreamStatus: httpStatus ?? null,
    text: scrubDiagnosticText(text, account ? oauthSecrets(credential.oauthFile)
      : config.apiKeyEnv === LOCAL_NO_AUTH ? [] : [credential(config.apiKeyEnv) ?? '']).slice(0, 500),
    stopReason: reply.stopReason, usage: reply.usage, visionProbed: shouldProbeImage, ...(probeTools && { toolsProbed: true }),
    vision: shouldProbeImage ? 'accepted' : 'untested',
    toolCalling: !shouldProbeImage ? 'untested' : toolCall ? 'verified' : 'unconfirmed',
  };
}

export async function testEmbedding(config: Config['embedding'], credential: CredentialReader = environmentCredential) {
  const started = Date.now();
  const [vector] = await new EmbeddingClient(config, fetch, credential).embed(['连接测试']);
  return { ms: Date.now() - started, dimensions: vector!.length };
}

/** Exercise the saved protocol and response parser without reading any of the resident's memories. */
export async function testRerank(config: Config, role: 'rerank' | 'searchRerank', credential: CredentialReader) {
  const settings = config.embedding[role];
  if (!config.embedding.enabled || !settings?.enabled) throw new Error('Enable embeddings and the selected reranker first.');
  if (!credential(settings.apiKeyEnv)) throw new Error(`Missing credential ${settings.apiKeyEnv}.`);
  const started = Date.now();
  const query = 'When is rehearsal?';
  const candidates = ['Rehearsal is at 7 pm.', 'The library is closed.'].map((content, i) => ({
    memory: { id: i ? 'm:bbbbbbbb' : 'm:aaaaaaaa', title: i ? 'Library' : 'Rehearsal', content,
      kind: 'experience' as const, importance: 5, fictional: false, subjects: [], conversations: [], sources: [], active: true, createdAt: started },
    people: [], snippet: content, source: 'lexical' as const,
  }));
  if (role === 'rerank') {
    await new ChatRerankClient(config.embedding.rerank!, fetch, credential).select({ chatContext: query, suppliedPeople: [], candidates, limit: 1, timeZone: config.timeZone });
  } else {
    await createSearchReranker(config, credential)!(query, candidates, AbortSignal.timeout(settings.timeoutMs));
  }
  return { ms: Date.now() - started };
}

export interface CatalogVisionProvider {
  id: string;
  name: string;
  baseUrl?: string;
  apiKeyEnv: string;
  visionCount: number;
  defaultModel: string;
  directCn: boolean;
  featuredRank: number | null;
}

const EXCLUDED_SINGLE_KEY_PROVIDERS = new Set(['amazon-bedrock', 'github-copilot']);
const FEATURED_VISION_ORDER = [
  'google',
  'openai',
  'anthropic',
  'openrouter',
  'deepseek',
  'moonshotai-cn',
  'qwen-token-plan-cn',
  'zai-coding-cn',
  'minimax-cn',
  'opencode',
  'xai',
];
export const PREFERRED_DEFAULT_MODELS: Record<string, readonly string[]> = {
  google: ['gemini-helium', 'gemini-4-hydrogen', 'gemini-3.8-flash'],
  openai: ['gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.2-sol'],
  anthropic: ['claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-sonnet-5-5'],
  openrouter: ['deepseek/deepseek-v4.1-flash', 'google/gemini-4-hydrogen', 'anthropic/claude-sonnet-5.6'],
  deepseek: ['deepseek-flash'],
  'moonshotai-cn': ['kimi-k3.1-pro', 'kimi-k2.6'],
  moonshotai: ['kimi-k3.1-pro', 'kimi-k2.6'],
  'qwen-token-plan-cn': ['qwen4-max', 'qwen3.8-flash', 'deepseek-v4.1-flash'],
  'qwen-token-plan': ['qwen4-max', 'qwen3.8-flash', 'deepseek-v4.1-flash'],
  'qwen-token-plan-individual-cn': ['qwen4-max', 'qwen3.8-flash', 'deepseek-v4.1-flash'],
  'qwen-token-plan-individual': ['qwen4-max', 'qwen3.8-flash', 'deepseek-v4.1-flash'],
  'zai-coding-cn': ['glm-5.4', 'glm-5.3-flash'],
  zai: ['glm-5.4', 'glm-5.3-flash'],
  'minimax-cn': ['MiniMax-M4', 'MiniMax-M3.1-Flash'],
  minimax: ['MiniMax-M4', 'MiniMax-M3.1-Flash'],
  opencode: ['deepseek-v4.1-flash', 'claude-sonnet-5-6', 'gemini-4-hydrogen'],
  'opencode-go': ['deepseek-v4.1-flash', 'claude-haiku-5-5'],
  xai: ['grok-4.7', 'grok-4.6', 'grok-4.3'],
  mistral: ['mistral-5-flash', 'mistral-large-latest', 'mistral-small-latest'],
  'vercel-ai-gateway': ['deepseek/deepseek-v4.1-flash', 'google/gemini-4-hydrogen', 'anthropic/claude-sonnet-5.6'],
};

function isConcreteHttpUrl(url: unknown): url is string {
  if (typeof url !== 'string' || !url.trim() || /[{}]/.test(url)) return false;
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isDirectCnProvider(id: string, baseUrl?: string): boolean {
  if (id.endsWith('-cn') || id === 'deepseek' || id === 'kimi-coding' || id === 'xiaomi' || id === 'ant-ling') return true;
  if (!baseUrl) return false;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host.endsWith('.cn')
      || host.endsWith('.aliyuncs.com')
      || host.endsWith('.minimaxi.com')
      || host.endsWith('.deepseek.com')
      || host.endsWith('.xiaomimimo.com')
      || host.endsWith('.kimi.com');
  } catch {
    return false;
  }
}

function fallbackApiKeyEnv(providerId: string): string {
  const normalized = providerId.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return `${normalized || 'MODEL'}_API_KEY`;
}

async function discoverProviderApiKeyEnv(provider: { id: string; auth?: { apiKey?: { resolve?: (input: any) => Promise<unknown> } } }): Promise<string> {
  const asked: string[] = [];
  const resolveAuth = provider.auth?.apiKey?.resolve;
  if (typeof resolveAuth === 'function') {
    try {
      await resolveAuth({
        ctx: {
          env: async (name: string) => {
            if (typeof name === 'string') asked.push(name);
            return undefined;
          },
          fileExists: async () => false,
        },
        credential: undefined,
        signal: new AbortController().signal,
      });
    } catch {
      // Ignore provider-specific secondary checks (such as cloud ADC files).
    }
  }
  const valid = asked.filter(name => CREDENTIAL_ENV_PATTERN.test(name));
  return valid.find(name => name.endsWith('_API_KEY'))
    ?? valid[0]
    ?? fallbackApiKeyEnv(provider.id);
}

/**
 * Model IDs preferred dynamically whenever present as vision models in the
 * embedded Pi catalog, without fabricating unavailable IDs.
 */
const CATALOG_PREFERRED_WHEN_AVAILABLE: Readonly<Record<string, readonly string[]>> = {
  deepseek: ['deepseek-v4.1-flash'],
};

export function pickDefaultVisionModel(providerId: string, visionModels: readonly { id: string }[]): string {
  for (const preferred of [
    ...(CATALOG_PREFERRED_WHEN_AVAILABLE[providerId] ?? []),
    ...(PREFERRED_DEFAULT_MODELS[providerId] ?? []),
  ]) {
    if (visionModels.some(item => item.id === preferred)) return preferred;
  }
  const general = visionModels.find(item => !/deep-research|computer-use/i.test(item.id));
  return (general ?? visionModels[0])!.id;
}

let cachedVisionProviders: Promise<CatalogVisionProvider[]> | undefined;

/** Discover all turnkey API-key vision providers dynamically from the embedded `@earendil-works/pi-ai` catalog. */
export function catalogVisionProviders(): Promise<CatalogVisionProvider[]> {
  cachedVisionProviders ??= (async () => {
    const registry = builtinModels();
    const featuredIndex = new Map(FEATURED_VISION_ORDER.map((id, index) => [id, index]));
    const items: CatalogVisionProvider[] = [];
    for (const provider of registry.getProviders()) {
      if (EXCLUDED_SINGLE_KEY_PROVIDERS.has(provider.id)) continue;
      if (!provider.auth?.apiKey) continue;
      const visionModels = registry.getModels(provider.id).filter(model =>
        Array.isArray(model.input)
        && model.input.includes('image')
        && isConcreteHttpUrl(model.baseUrl || provider.baseUrl),
      );
      if (visionModels.length === 0) continue;
      const effectiveBaseUrl = isConcreteHttpUrl(provider.baseUrl)
        ? provider.baseUrl
        : visionModels[0]!.baseUrl;
      const apiKeyEnv = await discoverProviderApiKeyEnv(provider);
      items.push({
        id: provider.id,
        name: provider.name || provider.id,
        ...(effectiveBaseUrl ? { baseUrl: effectiveBaseUrl } : {}),
        apiKeyEnv,
        visionCount: visionModels.length,
        defaultModel: pickDefaultVisionModel(provider.id, visionModels),
        directCn: isDirectCnProvider(provider.id, effectiveBaseUrl),
        featuredRank: featuredIndex.get(provider.id) ?? null,
      });
    }
    return items.sort((a, b) => {
      if (a.featuredRank !== null && b.featuredRank !== null) return a.featuredRank - b.featuredRank;
      if (a.featuredRank !== null) return -1;
      if (b.featuredRank !== null) return 1;
      return a.name.localeCompare(b.name);
    });
  })();
  return cachedVisionProviders;
}

/** The models Pi already knows, for choosing one without a custom endpoint. */
export async function catalog(provider?: string) {
  const models = builtinModels();
  if (!provider) {
    return {
      providers: models.getProviders().map(item => item.id).sort(),
      visionProviders: await catalogVisionProviders(),
      compatKeysByApi: Object.fromEntries(providerApis.map(api => [api, compatKeysForApi(api)])),
    };
  }
  return {
    models: models.getModels(provider).map(model => ({
      id: model.id,
      name: model.name,
      api: model.api,
      input: model.input,
      reasoning: model.reasoning,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      supportedThinkingLevels: supportedThinkingLevels(model),
    })),
  };
}
