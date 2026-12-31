import { setTimeout as delay } from 'node:timers/promises';
import { defineApp, type AppContext, type AppDefinition, type AppManifest } from '../../app-sdk.js';
import type { BuiltinAppRegistration } from '../../app-registry.js';
import type { CredentialReader } from '../../credentials.js';
import { ui } from '../../ui-language.js';
import { publicFetch } from '../../web.js';

const environmentCredential: CredentialReader = name => process.env[name];

export const WEB_SEARCH_PROVIDERS = ['deepseek', 'searxng', 'tavily', 'bocha', 'brave'] as const;
export type WebSearchProvider = (typeof WEB_SEARCH_PROVIDERS)[number];
export type WebSearchTimeRange = 'day' | 'week' | 'month' | 'year';
export type WebSearchCategory = 'general' | 'news' | 'science' | 'it' | 'music' | 'videos' | 'images';

export const DEFAULT_WEB_SEARCH_PROVIDER: WebSearchProvider = 'deepseek';
export const DEFAULT_WEB_SEARCH_URL = 'https://api.deepseek.com/v1/tools/search';
export const DEFAULT_SEARXNG_BASE_URL = 'http://127.0.0.1:8080';
export const DEFAULT_WEB_SEARCH_MAX_RESULTS = 8;
export const DEFAULT_WEB_SEARCH_TIMEOUT_MS = 15_000;
export const DEFAULT_WEB_SEARCH_MAX_BYTES = 2_000_000;
export const DEFAULT_WEB_SEARCH_REQUEST_GAP_MS = 1000;
export const DEFAULT_WEB_SEARCH_REQUESTS_PER_DAY = 200;
export const DEFAULT_WEB_SEARCH_COOLDOWN_MS = 900_000;
export const DEFAULT_WEB_SEARCH_TOKEN_ENV = 'DEEPSEEK_API_KEY';

export const WEB_SEARCH_PROVIDER_TOKEN_ENVS: Readonly<Record<WebSearchProvider, string>> = Object.freeze({
  deepseek: 'DEEPSEEK_API_KEY',
  searxng: 'SEARXNG_API_KEY',
  tavily: 'TAVILY_API_KEY',
  bocha: 'BOCHA_API_KEY',
  brave: 'BRAVE_API_KEY',
});

const USER_AGENT = 'qiuyue-digital-life/1.0';
const PROVIDER_ENDPOINTS: Record<'tavily' | 'bocha' | 'brave', string> = {
  tavily: 'https://api.tavily.com/search',
  bocha: 'https://api.bochaai.com/v1/web-search',
  brave: 'https://api.search.brave.com/res/v1/web/search',
};

const BOCHA_FRESHNESS: Record<WebSearchTimeRange, string> = {
  day: 'oneDay',
  week: 'oneWeek',
  month: 'oneMonth',
  year: 'oneYear',
};

const BRAVE_FRESHNESS: Record<WebSearchTimeRange, string> = {
  day: 'pd',
  week: 'pw',
  month: 'pm',
  year: 'py',
};

export function isWebSearchProvider(value: unknown): value is WebSearchProvider {
  return typeof value === 'string' && (WEB_SEARCH_PROVIDERS as readonly string[]).includes(value);
}

/** Default credential env variable for the given search provider (`deepseek` -> `DEEPSEEK_API_KEY`, etc.). */
export function defaultWebSearchTokenEnv(provider?: unknown): string {
  return isWebSearchProvider(provider) ? WEB_SEARCH_PROVIDER_TOKEN_ENVS[provider] : DEFAULT_WEB_SEARCH_TOKEN_ENV;
}

/** Validate a DeepSeek search endpoint URL (HTTP/HTTPS without embedded credentials or fragment). */
export function validateWebSearchUrl(value: unknown): string {
  let url: URL | undefined;
  if (typeof value === 'string') {
    try { url = new URL(value.trim()); } catch { /* reported below */ }
  }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('web-search.settings.searchUrl must be an HTTP/HTTPS URL without embedded credentials or a fragment.');
  }
  return url.href;
}

/** Validate a self-hosted SearXNG base URL (HTTP/HTTPS without credentials, query, or fragment; loopback/LAN allowed). */
export function validateSearxngBaseUrl(value: unknown): string {
  let url: URL | undefined;
  if (typeof value === 'string' && value.trim()) {
    try { url = new URL(value.trim()); } catch { /* reported below */ }
  }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('web-search.settings.baseUrl must be an HTTP/HTTPS service URL without credentials, query, or fragment.');
  }
  return url.href.replace(/\/+$/, '');
}

/** Map BCP-47 language tags to Brave Search API search_lang codes (Brave rejects bare "zh"). */
export function braveSearchLang(language: string): string | undefined {
  const normalized = language.trim().toLowerCase().replace(/_/g, '-');
  if (!normalized) return undefined;
  if (normalized === 'zh' || /^zh-(?:cn|sg|hans)(?:-|$)/.test(normalized)) return 'zh-hans';
  if (/^zh-(?:tw|hk|mo|hant)(?:-|$)/.test(normalized)) return 'zh-hant';
  if (normalized === 'pt-br' || normalized === 'pt-pt') return normalized;
  return normalized.split('-')[0] || undefined;
}

function cleanText(value: unknown, max = 1000): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function safeResultUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let parsed: URL;
  try { parsed = new URL(value.trim()); } catch { return undefined; }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return undefined;
  return parsed.href;
}

export interface WebSearchResultItem {
  readonly title: string;
  readonly url: string;
  readonly description: string;
  readonly siteName?: string;
  readonly engine?: string;
  readonly publishedDate?: string;
}

export interface WebSearchOptions {
  readonly query: string;
  readonly count?: number;
  readonly page?: number;
  readonly category?: WebSearchCategory;
  readonly timeRange?: WebSearchTimeRange;
}

export interface WebSearchResponse {
  readonly provider: WebSearchProvider;
  readonly query: string;
  readonly page: number;
  readonly count: number;
  readonly results: WebSearchResultItem[];
  readonly note: string;
}

function normalizeHit(raw: {
  title?: unknown;
  url?: unknown;
  description?: unknown;
  siteName?: unknown;
  engine?: unknown;
  publishedDate?: unknown;
}): WebSearchResultItem | undefined {
  const url = safeResultUrl(raw.url);
  if (!url) return undefined;
  const title = cleanText(raw.title, 300) || url;
  const description = cleanText(raw.description, 1000);
  const siteName = cleanText(raw.siteName, 120) || undefined;
  const engine = cleanText(raw.engine, 80) || undefined;
  const publishedDate = cleanText(raw.publishedDate, 80) || undefined;
  return {
    title,
    url,
    description,
    ...(siteName ? { siteName } : {}),
    ...(engine ? { engine } : {}),
    ...(publishedDate ? { publishedDate } : {}),
  };
}

export const WEB_SEARCH_MANIFEST: AppManifest = {
  management: {
    nameZh: "联网搜索 (Web Search)",
    descriptionZh: "通过 DeepSeek、自建 SearXNG、Tavily、博查或 Brave 搜索公开网页，可设置请求频率和每日限额。",
    operations: {
      search_web: { en: "Search the web", zh: "搜索网页" }
    },
    fieldsZh: {
      cooldownMs: { title: "限流冷却时间（毫秒）", description: "收到 HTTP 403、412 或 429 时暂停请求。" },
      maxResults: { title: "单次最多返回条数", description: "可填 1 至 20，同时作为每次搜索的默认条数。" },
      provider: { title: "搜索服务", description: "默认使用 DeepSeek。选择自建的 SearXNG 时，需要启用 JSON API。" },
      searchUrl: { title: "DeepSeek 搜索接口 URL", description: "仅用于 DeepSeek，需填写公开的 HTTP 或 HTTPS 地址。" },
      baseUrl: { title: "SearXNG 服务地址", description: "仅用于 SearXNG，支持本机或内网地址，不跟随重定向。Tavily、博查和 Brave 固定请求官方 HTTPS 接口。" },
      language: { title: "默认语言（可选）", description: "仅用于 SearXNG 与 Brave，例如 zh-CN 或 en-US。留空表示不限定语言。" },
      searchKeyEnv: { title: "搜索凭据名称（可选回退）", description: "未设置顶层 tokenEnv 时的回退凭据名；留空按后端默认（DEEPSEEK_API_KEY / SEARXNG_API_KEY / TAVILY_API_KEY / BOCHA_API_KEY / BRAVE_API_KEY）。" },
      timeoutMs: { title: "请求超时（毫秒）", description: "" },
      requestGapMs: { title: "最小请求间隔（毫秒）", description: "" },
      requestsPerDay: { title: "每日请求上限（UTC）", description: "" },
      maxBytes: { title: "单次最大响应字节数", description: "" }
    }
  },
  id: 'web-search',
  apiVersion: 3,
  name: 'Web Search',
  version: '1.0.0',
  description:
    'Search the public web through DeepSeek, self-hosted SearXNG, Tavily, Bocha, or Brave Search with configurable result counts, recency/category filters, and rate-limit protection.',
  category: 'utility',
  contextVersion: '2',
  defaultEnabled: false,
  traits: {
    multiInstance: false,
    reload: 'hot',
    essential: false,
    credential: {
      aliasField: 'searchKeyEnv',
      providerField: 'provider',
      providerDefaultEnvs: { ...WEB_SEARCH_PROVIDER_TOKEN_ENVS },
      precedence: 'token-first',
      policy: 'optional',
      missingDiagnostic: { deepseek: 'warning', tavily: 'warning', bocha: 'warning', brave: 'warning' },
    },
  },
  defaults: {
    provider: DEFAULT_WEB_SEARCH_PROVIDER,
    searchUrl: DEFAULT_WEB_SEARCH_URL,
    baseUrl: DEFAULT_SEARXNG_BASE_URL,
    maxResults: DEFAULT_WEB_SEARCH_MAX_RESULTS,
    language: '',
    timeoutMs: DEFAULT_WEB_SEARCH_TIMEOUT_MS,
    maxBytes: DEFAULT_WEB_SEARCH_MAX_BYTES,
    requestGapMs: DEFAULT_WEB_SEARCH_REQUEST_GAP_MS,
    requestsPerDay: DEFAULT_WEB_SEARCH_REQUESTS_PER_DAY,
    cooldownMs: DEFAULT_WEB_SEARCH_COOLDOWN_MS,
  },
  configSchema: {
    type: 'object',
    additionalProperties: false,
    allOf: [
      { if: { properties: { provider: { const: 'deepseek' } } },
        then: { properties: { searchUrl: { format: 'http-url-with-query' } } } },
      { if: { required: ['provider'], properties: { provider: { const: 'searxng' } } },
        then: { properties: { baseUrl: { format: 'http-url' } } } },
    ],
    properties: {
      provider: {
        type: 'string',
        enum: [...WEB_SEARCH_PROVIDERS],
        enumLabels: {
          deepseek: { en: 'DeepSeek', zh: 'DeepSeek' },
          searxng: { en: 'SearXNG (self-hosted)', zh: 'SearXNG（自建）' },
          tavily: { en: 'Tavily', zh: 'Tavily' },
          bocha: { en: 'Bocha', zh: '博查' },
          brave: { en: 'Brave Search', zh: 'Brave 搜索' },
        },
        title: 'Search Provider',
        description: 'DeepSeek is the default. A self-hosted SearXNG instance needs the JSON API enabled.',
      },
      searchUrl: {
        type: 'string',
        minLength: 1,
        title: 'DeepSeek Search Endpoint URL',
        description: 'Used when provider is deepseek (public HTTP/HTTPS search endpoint).',
      },
      baseUrl: {
        type: 'string',
        title: 'SearXNG Base URL',
        description:
          'Used only when provider is searxng (supports loopback or LAN instances without following redirects). tavily, bocha, and brave always call their official HTTPS endpoints.',
      },
      maxResults: {
        type: 'integer',
        minimum: 1,
        maximum: 20,
        title: 'Max Results per Query',
        description: 'Default and upper bound for results returned per search (1–20).',
      },
      language: {
        type: 'string',
        maxLength: 32,
        title: 'Default Language (optional)',
        description: 'For example zh-CN or en-US (applied by searxng and brave); leave empty for unfiltered language.',
      },
      timeoutMs: {
        type: 'integer',
        minimum: 1,
        maximum: 120_000,
        title: 'Timeout (ms)',
        description: 'Maximum duration in milliseconds for a search request.',
      },
      maxBytes: {
        type: 'integer',
        minimum: 1,
        title: 'Max Response Bytes',
        description: 'Maximum response body size in bytes.',
      },
      requestGapMs: {
        type: 'integer',
        minimum: 0,
        maximum: 60_000,
        title: 'Minimum Request Gap (ms)',
        description: 'Minimum interval between outgoing search requests.',
      },
      requestsPerDay: {
        type: 'integer',
        minimum: 1,
        maximum: 5000,
        title: 'Daily Request Cap (UTC)',
        description: 'Maximum outgoing search requests per UTC day.',
      },
      cooldownMs: {
        type: 'integer',
        minimum: 1000,
        maximum: 86_400_000,
        title: 'Rate-Limit Cooldown (ms)',
        description: 'Cooldown duration after HTTP 403, 412, or 429 responses.',
      },
      searchKeyEnv: {
        type: 'string',
        pattern: '^[A-Za-z_][A-Za-z0-9_]*$',
        credential: true,
        title: 'Search API Key Env Var',
        description:
          'Optional credential environment variable fallback if instance tokenEnv is not set (defaults per provider: DEEPSEEK_API_KEY, SEARXNG_API_KEY, TAVILY_API_KEY, BOCHA_API_KEY, BRAVE_API_KEY).',
      },
    },
  },
};

export interface WebSearchConfig {
  readonly provider?: WebSearchProvider;
  readonly searchUrl: string;
  readonly baseUrl?: string;
  readonly searchKeyEnv: string;
  readonly maxResults?: number;
  readonly language?: string;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly requestGapMs?: number;
  readonly requestsPerDay?: number;
  readonly cooldownMs?: number;
  readonly enabled?: boolean;
}

class SearchLimiter {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    private storage: AppContext['storage'] | undefined,
    private settings: { requestGapMs: number; requestsPerDay: number; cooldownMs: number },
  ) {}

  coolDown() {
    this.storage?.set('blockedUntil', Date.now() + this.settings.cooldownMs);
  }

  async run<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    if (!this.storage) return fn();
    const storage = this.storage;
    const work = this.queue.catch(() => {}).then(async () => {
      signal?.throwIfAborted();
      const blocked = storage.get<number>('blockedUntil', 0) ?? 0;
      if (Date.now() < blocked) {
        throw new Error(`web-search is cooling down until ${new Date(blocked).toISOString()}.`);
      }
      const day = new Date().toISOString().slice(0, 10);
      const previous =
        storage.get<{ day: string; count: number; at: number }>('requests', { day, count: 0, at: 0 })
        ?? { day, count: 0, at: 0 };
      const used = previous.day === day ? previous.count : 0;
      if (used >= this.settings.requestsPerDay) {
        throw new Error('web-search daily search budget exhausted.');
      }
      const wait = previous.at + this.settings.requestGapMs - Date.now();
      if (wait > 0 && this.settings.requestGapMs > 0) {
        await delay(wait, undefined, signal ? { signal } : undefined);
      }
      signal?.throwIfAborted();
      storage.set('requests', { day, count: used + 1, at: Date.now() });
      return fn();
    });
    this.queue = work;
    return work;
  }
}

export class WebSearch {
  readonly provider: WebSearchProvider;
  private readonly maxResults: number;
  private readonly language: string;
  private readonly searxngBase?: string;
  private readonly limiter: SearchLimiter;

  constructor(
    private config: WebSearchConfig,
    private credential: CredentialReader = environmentCredential,
    private fetchUrl: typeof publicFetch = publicFetch,
    private fetcher: typeof fetch = fetch,
    storage?: AppContext['storage'],
  ) {
    this.provider = config.provider ?? DEFAULT_WEB_SEARCH_PROVIDER;
    this.maxResults = Math.max(1, Math.min(config.maxResults ?? 5, 20));
    this.language = (config.language ?? '').trim();
    if (this.provider === 'searxng') {
      this.searxngBase = validateSearxngBaseUrl(config.baseUrl ?? DEFAULT_SEARXNG_BASE_URL);
    }
    this.limiter = new SearchLimiter(storage, {
      requestGapMs: config.requestGapMs ?? DEFAULT_WEB_SEARCH_REQUEST_GAP_MS,
      requestsPerDay: config.requestsPerDay ?? DEFAULT_WEB_SEARCH_REQUESTS_PER_DAY,
      cooldownMs: config.cooldownMs ?? DEFAULT_WEB_SEARCH_COOLDOWN_MS,
    });
  }

  private requireKey(): string {
    const key = this.credential(this.config.searchKeyEnv)?.trim();
    if (!key) {
      throw new Error(
        `The search credential ${this.config.searchKeyEnv} is not configured for provider "${this.provider}"; known webpages can still be read directly.`,
      );
    }
    return key;
  }

  private async fetchJson(url: string, init: RequestInit, signal?: AbortSignal): Promise<any> {
    const controller = AbortSignal.any([
      AbortSignal.timeout(this.config.timeoutMs),
      ...(signal ? [signal] : []),
    ]);
    return this.limiter.run(controller, async () => {
      let response: Response;
      try {
        response = await this.fetcher(url, { ...init, signal: controller, redirect: 'manual' });
      } catch {
        controller.throwIfAborted();
        throw new Error(`web-search (${this.provider}) connection failed.`);
      }
      if ([403, 412, 429].includes(response.status)) this.limiter.coolDown();
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`web-search (${this.provider}) HTTP ${response.status}; no automatic retry.`);
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = response.body?.getReader();
      if (!reader) throw new Error(`web-search (${this.provider}) returned an empty response.`);
      try {
        while (true) {
          controller.throwIfAborted();
          const next = await reader.read();
          if (next.done) break;
          size += next.value.byteLength;
          if (size > this.config.maxBytes) {
            throw new Error(`web-search (${this.provider}) response exceeds the size limit.`);
          }
          chunks.push(next.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      controller.throwIfAborted();
      try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        throw new Error(`web-search (${this.provider}) returned invalid JSON.`);
      }
    });
  }

  private async searchDeepseek(query: string, count: number, signal?: AbortSignal): Promise<WebSearchResultItem[]> {
    if ([...query].length > 128) {
      throw new Error('The search query must contain 1 to 128 Unicode characters and must not be entirely whitespace.');
    }
    const key = this.requireKey();
    const result = await this.limiter.run(signal, async () => {
      try {
        return await this.fetchUrl(this.config.searchUrl, {
          timeoutMs: this.config.timeoutMs,
          maxBytes: this.config.maxBytes,
          signal,
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ query, count, need_content: false }),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (/^HTTP (?:403|412|429)\b/.test(message)) this.limiter.coolDown();
        throw error;
      }
    });

    const data = JSON.parse(result.data.toString('utf8'));
    if (
      !data
      || !Array.isArray(data.results)
      || data.results.some(
        (item: any) =>
          !item
          || typeof item.title !== 'string'
          || typeof item.url !== 'string'
          || typeof item.summary !== 'string'
          || typeof item.snippet !== 'string',
      )
    ) {
      throw new Error('The search interface returned an invalid results format.');
    }

    const hits: WebSearchResultItem[] = [];
    for (const item of data.results as {
      title: string;
      url: string;
      summary: string;
      snippet: string;
      site_name?: unknown;
      date?: unknown;
    }[]) {
      if (!safeResultUrl(item.url)) continue;
      const siteName = cleanText(item.site_name, 120) || undefined;
      const publishedDate = cleanText(item.date, 80) || undefined;
      hits.push({
        title: item.title,
        url: item.url.trim(),
        description: item.summary || item.snippet,
        ...(siteName ? { siteName } : {}),
        ...(publishedDate ? { publishedDate } : {}),
      });
      if (hits.length >= count) break;
    }
    return hits;
  }

  private async searchSearxng(
    options: { query: string; count: number; page: number; category?: WebSearchCategory; timeRange?: WebSearchTimeRange },
    signal?: AbortSignal,
  ): Promise<WebSearchResultItem[]> {
    const base = this.searxngBase ?? validateSearxngBaseUrl(this.config.baseUrl ?? DEFAULT_SEARXNG_BASE_URL);
    const params = new URLSearchParams({
      q: options.query,
      format: 'json',
      pageno: String(options.page),
    });
    if (options.category) params.set('categories', options.category);
    if (options.timeRange) params.set('time_range', options.timeRange);
    if (this.language) params.set('language', this.language);

    const token = this.credential(this.config.searchKeyEnv)?.trim();
    const data = await this.fetchJson(
      `${base}/search?${params.toString()}`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': USER_AGENT,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      },
      signal,
    );

    if (!data || !Array.isArray(data.results)) {
      throw new Error('SearXNG returned an invalid results format (ensure search.formats includes json in SearXNG settings).');
    }
    const seen = new Set<string>();
    const hits: WebSearchResultItem[] = [];
    for (const item of data.results) {
      if (!item || typeof item !== 'object') continue;
      const hit = normalizeHit({
        title: item.title,
        url: item.url,
        description: item.content ?? item.snippet,
        engine: Array.isArray(item.engines) && item.engines.length ? item.engines.join(', ') : item.engine,
        publishedDate: item.publishedDate ?? item.pubdate,
      });
      if (!hit || seen.has(hit.url)) continue;
      seen.add(hit.url);
      hits.push(hit);
      if (hits.length >= options.count) break;
    }
    return hits;
  }

  private async searchTavily(
    options: { query: string; count: number; category?: WebSearchCategory; timeRange?: WebSearchTimeRange },
    signal?: AbortSignal,
  ): Promise<WebSearchResultItem[]> {
    const key = this.requireKey();
    const body: Record<string, unknown> = {
      query: options.query,
      max_results: options.count,
      search_depth: 'basic',
      include_answer: false,
      ...(options.category === 'news' ? { topic: 'news' } : {}),
      ...(options.timeRange ? { time_range: options.timeRange } : {}),
    };
    const data = await this.fetchJson(
      PROVIDER_ENDPOINTS.tavily,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT,
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify(body),
      },
      signal,
    );

    if (!data || !Array.isArray(data.results)) {
      throw new Error('Tavily returned an invalid results format.');
    }
    const seen = new Set<string>();
    const hits: WebSearchResultItem[] = [];
    for (const item of data.results) {
      if (!item || typeof item !== 'object') continue;
      const hit = normalizeHit({
        title: item.title,
        url: item.url,
        description: item.content,
        publishedDate: item.published_date,
      });
      if (!hit || seen.has(hit.url)) continue;
      seen.add(hit.url);
      hits.push(hit);
      if (hits.length >= options.count) break;
    }
    return hits;
  }

  private async searchBocha(
    options: { query: string; count: number; timeRange?: WebSearchTimeRange },
    signal?: AbortSignal,
  ): Promise<WebSearchResultItem[]> {
    const key = this.requireKey();
    const body: Record<string, unknown> = {
      query: options.query,
      count: options.count,
      summary: true,
      ...(options.timeRange ? { freshness: BOCHA_FRESHNESS[options.timeRange] } : {}),
    };
    const data = await this.fetchJson(
      PROVIDER_ENDPOINTS.bocha,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT,
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify(body),
      },
      signal,
    );

    const list = data?.data?.webPages?.value ?? data?.webPages?.value;
    if (!Array.isArray(list)) {
      throw new Error('Bocha returned an invalid results format.');
    }
    const seen = new Set<string>();
    const hits: WebSearchResultItem[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const hit = normalizeHit({
        title: item.name ?? item.title,
        url: item.url,
        description: item.summary || item.snippet,
        siteName: item.siteName,
        publishedDate: item.datePublished ?? item.dateLastCrawled,
      });
      if (!hit || seen.has(hit.url)) continue;
      seen.add(hit.url);
      hits.push(hit);
      if (hits.length >= options.count) break;
    }
    return hits;
  }

  private async searchBrave(
    options: { query: string; count: number; timeRange?: WebSearchTimeRange },
    signal?: AbortSignal,
  ): Promise<WebSearchResultItem[]> {
    const key = this.requireKey();
    const params = new URLSearchParams({
      q: options.query,
      count: String(options.count),
    });
    if (options.timeRange) params.set('freshness', BRAVE_FRESHNESS[options.timeRange]);
    const searchLang = braveSearchLang(this.language);
    if (searchLang) params.set('search_lang', searchLang);

    const data = await this.fetchJson(
      `${PROVIDER_ENDPOINTS.brave}?${params.toString()}`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': USER_AGENT,
          'X-Subscription-Token': key,
        },
      },
      signal,
    );

    const list = data?.web?.results;
    if (!Array.isArray(list)) {
      throw new Error('Brave Search returned an invalid results format.');
    }
    const seen = new Set<string>();
    const hits: WebSearchResultItem[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const hit = normalizeHit({
        title: item.title,
        url: item.url,
        description: item.description,
        siteName: item.meta_url?.hostname,
        publishedDate: item.page_age ?? item.age,
      });
      if (!hit || seen.has(hit.url)) continue;
      seen.add(hit.url);
      hits.push(hit);
      if (hits.length >= options.count) break;
    }
    return hits;
  }

  /** Direct search returning normalized hits (backward-compatible string entry point). */
  async search(query: string, signal?: AbortSignal): Promise<WebSearchResultItem[]> {
    return (await this.execute({ query }, signal)).results;
  }

  /** Structured multi-provider search returning provider metadata, hits, and provenance note. */
  async execute(options: WebSearchOptions, signal?: AbortSignal): Promise<WebSearchResponse> {
    if (this.config.enabled === false) throw new Error('The web tool is disabled.');
    const rawQuery = typeof options.query === 'string' ? options.query : '';
    const trimmed = rawQuery.trim();
    const maxQueryLen = this.provider === 'deepseek' ? 128 : 256;
    if (!trimmed || [...rawQuery].length > maxQueryLen) {
      throw new Error(
        `The search query must contain 1 to ${maxQueryLen} Unicode characters and must not be entirely whitespace.`,
      );
    }
    const query = this.provider === 'deepseek' ? rawQuery : trimmed;
    const count = Math.max(1, Math.min(options.count ?? this.maxResults, this.maxResults, 20));
    const page = options.page ?? 1;
    if (!Number.isSafeInteger(page) || page < 1 || page > 10) {
      throw new Error('page must be an integer between 1 and 10.');
    }

    let results: WebSearchResultItem[];
    switch (this.provider) {
      case 'deepseek':
        results = await this.searchDeepseek(query, count, signal);
        break;
      case 'searxng':
        results = await this.searchSearxng({ ...options, query, count, page }, signal);
        break;
      case 'tavily':
        results = await this.searchTavily({ ...options, query, count }, signal);
        break;
      case 'bocha':
        results = await this.searchBocha({ ...options, query, count }, signal);
        break;
      case 'brave':
        results = await this.searchBrave({ ...options, query, count }, signal);
        break;
      default:
        throw new Error(`Unsupported search provider: ${String(this.provider)}`);
    }

    return {
      provider: this.provider,
      query: trimmed,
      page: this.provider === 'searxng' ? page : 1,
      count: results.length,
      results,
      note: 'Search results are excerpts, not full pages. Open a link with read_webpage before relying on details.',
    };
  }
}

export function webSearchCredentialWarnings(
  options: { enabled: boolean; provider?: string; tokenEnv?: string },
  credential: CredentialReader = environmentCredential,
): string[] {
  if (!options.enabled) return [];
  const provider: WebSearchProvider = isWebSearchProvider(options.provider)
    ? options.provider
    : DEFAULT_WEB_SEARCH_PROVIDER;
  // Self-hosted SearXNG authentication is optional.
  if (provider === 'searxng') return [];
  const keyEnv = options.tokenEnv || defaultWebSearchTokenEnv(provider);
  return !credential(keyEnv)?.trim()
    ? [ui(`Missing ${keyEnv}; web search is unavailable, but known webpages can still be read.`, `缺少 ${keyEnv}；联网搜索不可用，已知网页仍可阅读。`)]
    : [];
}

function searchToolParameters(provider: WebSearchProvider, maxResults: number): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    query: {
      type: 'string',
      description:
        provider === 'deepseek'
          ? 'Search query, 1 to 128 Unicode characters (supports site: and quoted phrases)'
          : 'Search query, 1 to 256 Unicode characters',
      minLength: 1,
      maxLength: provider === 'deepseek' ? 128 : 256,
    },
    count: {
      type: 'integer',
      minimum: 1,
      maximum: 20,
      description: `Maximum results to return (default and cap: ${maxResults})`,
    },
  };

  if (provider === 'searxng') {
    properties.page = {
      type: 'integer',
      minimum: 1,
      maximum: 10,
      description: 'Result page number (defaults to 1)',
    };
    properties.category = {
      type: 'string',
      enum: ['general', 'news', 'science', 'it', 'music', 'videos', 'images'],
      description: 'Optional SearXNG category filter',
    };
    properties.timeRange = {
      type: 'string',
      enum: ['day', 'week', 'month', 'year'],
      description: 'Optional recency filter',
    };
  } else if (provider === 'tavily') {
    properties.category = {
      type: 'string',
      enum: ['general', 'news'],
      description: 'Optional topic filter (use "news" for recent news coverage)',
    };
    properties.timeRange = {
      type: 'string',
      enum: ['day', 'week', 'month', 'year'],
      description: 'Optional recency filter',
    };
  } else if (provider === 'bocha' || provider === 'brave') {
    properties.timeRange = {
      type: 'string',
      enum: ['day', 'week', 'month', 'year'],
      description: 'Optional recency filter',
    };
  }

  return {
    type: 'object',
    required: ['query'],
    properties,
    additionalProperties: false,
  };
}

export interface WebSearchAppDeps {
  /** Optional HTTP fetch override for DeepSeek (defaults to SSRF-protected `publicFetch`). */
  readonly fetchUrl?: typeof publicFetch;
  /** Optional `fetch` override for SearXNG / Tavily / Bocha / Brave. */
  readonly fetcher?: typeof fetch;
  /** Optional fallback tokenEnv when `ctx.tokenEnv` is not set (e.g. standalone tests). */
  readonly tokenEnv?: string;
}

type TokenAwareContext = AppContext & { readonly tokenEnv?: string };

/** Build the unified App SDK v3 definition for the built-in `web-search` singleton App. */
export function createWebSearchApp(deps?: WebSearchAppDeps): AppDefinition {
  return defineApp({
    ...WEB_SEARCH_MANIFEST,
    setup(ctx) {
      const provider: WebSearchProvider = isWebSearchProvider(ctx.settings.provider)
        ? ctx.settings.provider
        : DEFAULT_WEB_SEARCH_PROVIDER;

      const searchUrl =
        typeof ctx.settings.searchUrl === 'string' && ctx.settings.searchUrl.trim()
          ? ctx.settings.searchUrl.trim()
          : DEFAULT_WEB_SEARCH_URL;
      const baseUrl =
        typeof ctx.settings.baseUrl === 'string' && ctx.settings.baseUrl.trim()
          ? ctx.settings.baseUrl.trim()
          : DEFAULT_SEARXNG_BASE_URL;

      if (provider === 'deepseek') validateWebSearchUrl(searchUrl);
      if (provider === 'searxng') validateSearxngBaseUrl(baseUrl);

      const maxResults =
        typeof ctx.settings.maxResults === 'number' && Number.isSafeInteger(ctx.settings.maxResults) && ctx.settings.maxResults >= 1
          ? Math.min(ctx.settings.maxResults, 20)
          : DEFAULT_WEB_SEARCH_MAX_RESULTS;
      const language = typeof ctx.settings.language === 'string' ? ctx.settings.language.trim() : '';
      const timeoutMs =
        typeof ctx.settings.timeoutMs === 'number' && Number.isSafeInteger(ctx.settings.timeoutMs) && ctx.settings.timeoutMs > 0
          ? ctx.settings.timeoutMs
          : DEFAULT_WEB_SEARCH_TIMEOUT_MS;
      const maxBytes =
        typeof ctx.settings.maxBytes === 'number' && Number.isSafeInteger(ctx.settings.maxBytes) && ctx.settings.maxBytes > 0
          ? ctx.settings.maxBytes
          : DEFAULT_WEB_SEARCH_MAX_BYTES;
      const requestGapMs =
        typeof ctx.settings.requestGapMs === 'number' && Number.isSafeInteger(ctx.settings.requestGapMs) && ctx.settings.requestGapMs >= 0
          ? ctx.settings.requestGapMs
          : DEFAULT_WEB_SEARCH_REQUEST_GAP_MS;
      const requestsPerDay =
        typeof ctx.settings.requestsPerDay === 'number' && Number.isSafeInteger(ctx.settings.requestsPerDay) && ctx.settings.requestsPerDay >= 1
          ? ctx.settings.requestsPerDay
          : DEFAULT_WEB_SEARCH_REQUESTS_PER_DAY;
      const cooldownMs =
        typeof ctx.settings.cooldownMs === 'number' && Number.isSafeInteger(ctx.settings.cooldownMs) && ctx.settings.cooldownMs >= 1000
          ? ctx.settings.cooldownMs
          : DEFAULT_WEB_SEARCH_COOLDOWN_MS;

      const tokenEnv =
        (ctx as TokenAwareContext).tokenEnv
        ?? deps?.tokenEnv
        ?? (typeof ctx.settings.searchKeyEnv === 'string' && ctx.settings.searchKeyEnv.trim() ? ctx.settings.searchKeyEnv.trim() : undefined)
        ?? defaultWebSearchTokenEnv(provider);

      const web = new WebSearch(
        {
          provider,
          searchUrl,
          baseUrl,
          searchKeyEnv: tokenEnv,
          maxResults,
          language,
          timeoutMs,
          maxBytes,
          requestGapMs,
          requestsPerDay,
          cooldownMs,
        },
        name => ctx.credential(name),
        deps?.fetchUrl ?? publicFetch,
        deps?.fetcher ?? fetch,
        ctx.storage,
      );

      ctx.tool({
        name: 'search_web',
        description:
          `Search the public web (provider: ${provider}). Results are titles, URLs, and short excerpts—not full webpages; open promising URLs with read_webpage before relying on their full content.`,
        parameters: searchToolParameters(provider, maxResults),
        readOnly: true,
        experienceKind: 'search',
        execute: async (args: WebSearchOptions, call) =>
          call.record('search', await web.execute(args, call.signal)),
      });

      ctx.activity({
        activity: 'Look things up online: news, weather, references, or whatever you are curious about',
        tools: ['search_web'],
        instructions:
          'You can follow your curiosity, check news or updates to something you follow, or find references for your own plans. Search results are excerpts, not full reading experiences—open a link with read_webpage before describing its full content.',
      });
    },
  });
}

/** Built-in registration entry for `AppRegistry`. */
export function createWebSearchRegistration(deps?: WebSearchAppDeps): BuiltinAppRegistration {
  return {
    manifest: WEB_SEARCH_MANIFEST,
    definition: () => createWebSearchApp(deps),
  };
}
