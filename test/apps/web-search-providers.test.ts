import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { AppHost } from '../../src/app-host.js';
import { AppManager } from '../../src/app-manager.js';
import { AppRegistry } from '../../src/app-registry.js';
import {
  WEB_SEARCH_MANIFEST,
  createWebSearchRegistration,
} from '../../src/apps/web-search/index.js';
import { resolveAppCredential } from '../../src/app-manifest.js';
import { appCredentials } from '../../src/config.js';
import { appCredentialReferences } from '../../src/credentials.js';
import { Store } from '../../src/store.js';
import { ToolRuntime, type ThoughtContext } from '../../src/tool-runtime.js';
import { makeAppTestConfig } from '../helpers/packaged-apps.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** The credential diagnostics `validate` reports for web-search when no credential is set. */
const credentialReport = (settings: Record<string, unknown>) => appCredentials(
  makeAppTestConfig({ apps: { 'web-search': { app: 'web-search', enabled: true, settings } } }) as any,
  () => undefined,
);

function fastClock(t: TestContext) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => (now += 2000));
}

async function loadWebSearch(
  t: TestContext,
  fetcher: typeof fetch,
  settings: Record<string, unknown> = {},
  credentials: Record<string, string | undefined> = {},
  options: {
    tokenEnv?: string;
    existingStore?: Store;
    fetchUrl?: typeof import('../../src/web.js').publicFetch;
  } = {},
) {
  const store = options.existingStore ?? new Store(':memory:');
  const cfg = makeAppTestConfig({
    apps: {
      'web-search': {
        app: 'web-search',
        enabled: true,
        ...(options.tokenEnv ? { tokenEnv: options.tokenEnv } : {}),
        settings,
      },
    },
  });

  const registry = new AppRegistry({
    builtins: [createWebSearchRegistration({ fetcher, ...(options.fetchUrl ? { fetchUrl: options.fetchUrl } : {}) })],
  });
  const host = new AppHost();
  const manager = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    credential: name => credentials[name],
  });
  await manager.start();

  t.after(async () => {
    await manager.stop();
    if (!options.existingStore) store.close();
  });

  const thought: ThoughtContext = {
    generation: store.settings().generation,
    sources: new Set(),
    triggers: new Set(),
    lifeOnly: false,
  };
  const tools = host.bind(new ToolRuntime(cfg as any, store, () => thought, host))([]);
  const run = async (args: Record<string, unknown>) => {
    const tool = tools.find(item => item.name === 'search_web');
    assert.ok(tool, 'tool search_web not found');
    const res = await tool.execute('test', args);
    return JSON.parse((res.content[0] as { text: string }).text);
  };
  return { cfg, store, thought, registry, host, manager, tools, run };
}

test('built-in web-search manifest supports searxng provider with paging, categories, HTML cleaning, and optional auth', async t => {
  fastClock(t);
  const requests: { url: URL; init?: RequestInit }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push({ url, init });
    return json({
      results: [
        {
          title: '<b>Qiuyue</b> Docs',
          url: 'https://docs.example/qiuyue',
          content: 'Open &amp; clean summary',
          engines: ['duckduckgo', 'wikipedia'],
          publishedDate: '2026-11-01',
        },
        { title: 'Duplicate', url: 'https://docs.example/qiuyue', content: 'Dup' },
        { title: 'Unsafe', url: 'javascript:alert(1)', content: 'Bad' },
      ],
    });
  }) as typeof fetch;

  const h = await loadWebSearch(
    t,
    fetcher,
    { provider: 'searxng', baseUrl: 'http://127.0.0.1:8080/', language: 'zh-CN' },
    { SEARXNG_API_KEY: 'searx-secret' },
  );

  const entry = h.registry.get('web-search');
  assert.ok(entry);
  assert.equal(entry.origin, 'builtin');
  assert.equal(entry.manifest.apiVersion, 3);
  assert.equal(entry.manifest.category, 'utility');
  assert.equal(entry.manifest.defaultEnabled, false);
  assert.equal(entry.traits.multiInstance, false);
  assert.equal(entry.traits.reload, 'hot');
  assert.equal(h.host.reviewAllowed('search_web'), false, 'search_web is not exposed to memory review');

  const tool = h.tools.find(item => item.name === 'search_web')!;
  const props = (tool.parameters as any).properties;
  assert.ok(props.page && props.category && props.timeRange && props.count);

  const out = await h.run({ query: 'Qiuyue', page: 2, category: 'it', timeRange: 'week', count: 5 });
  assert.equal(out.result.provider, 'searxng');
  assert.equal(out.result.page, 2);
  assert.equal(out.result.count, 1);
  assert.deepEqual(out.result.results[0], {
    title: 'Qiuyue Docs',
    url: 'https://docs.example/qiuyue',
    description: 'Open & clean summary',
    engine: 'duckduckgo, wikipedia',
    publishedDate: '2026-11-01',
  });
  assert.equal(h.store.event(out.sourceId)?.kind, 'app:web-search:search');
  assert.ok(h.thought.sources.has(out.sourceId));
  assert.equal(requests[0]!.url.origin, 'http://127.0.0.1:8080');
  assert.equal(requests[0]!.url.pathname, '/search');
  assert.equal(requests[0]!.url.searchParams.get('format'), 'json');
  assert.equal(requests[0]!.url.searchParams.get('pageno'), '2');
  assert.equal(requests[0]!.url.searchParams.get('categories'), 'it');
  assert.equal(requests[0]!.url.searchParams.get('time_range'), 'week');
  assert.equal(requests[0]!.url.searchParams.get('language'), 'zh-CN');
  assert.equal(requests[0]!.init?.redirect, 'manual');
  assert.equal(new Headers(requests[0]!.init?.headers).get('authorization'), 'Bearer searx-secret');
  assert.ok(!JSON.stringify(out).includes('searx-secret'));

  // Self-hosted SearXNG emits no missing-credential warning when SEARXNG_API_KEY is unset.
  assert.deepEqual(credentialReport({ provider: 'searxng' }), { problems: [], warnings: [] });
});

test('built-in web-search supports tavily, bocha, brave, and deepseek metadata with provider-aware credentials', async t => {
  fastClock(t);
  const calls: { url: URL; init?: RequestInit }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    if (url.hostname === 'api.tavily.com') {
      return json({
        results: [{ title: 'Tavily hit', url: 'https://tavily.example/a', content: 'Snippet A', published_date: '2026-11-20' }],
      });
    }
    if (url.hostname === 'api.bochaai.com') {
      return json({
        data: {
          webPages: {
            value: [
              {
                name: 'Bocha hit',
                url: 'https://bocha.example/b',
                summary: 'Summary B',
                snippet: 'Short B',
                siteName: 'BochaSite',
                datePublished: '2026-11-21',
              },
            ],
          },
        },
      });
    }
    if (url.hostname === 'api.search.brave.com') {
      return json({
        web: {
          results: [
            {
              title: 'Brave hit',
              url: 'https://brave.example/c',
              description: 'Desc C',
              meta_url: { hostname: 'brave.example' },
              page_age: '2026-11-22',
            },
          ],
        },
      });
    }
    throw new Error(`Unexpected host ${url.hostname}`);
  }) as typeof fetch;

  // Tavily uses TAVILY_API_KEY by default (overridable via tokenEnv or searchKeyEnv) and exposes news topic + timeRange.
  for (const [provider, env] of Object.entries({
    tavily: 'TAVILY_API_KEY', bocha: 'BOCHA_API_KEY', brave: 'BRAVE_API_KEY',
    searxng: 'SEARXNG_API_KEY', deepseek: 'DEEPSEEK_API_KEY',
  })) {
    assert.equal(resolveAppCredential(WEB_SEARCH_MANIFEST, undefined, { provider }).effective, env);
  }

  const tavily = await loadWebSearch(t, fetcher, { provider: 'tavily' }, { TAVILY_API_KEY: 'tvly-key' });
  const tavilyProps = (tavily.tools.find(item => item.name === 'search_web')!.parameters as any).properties;
  assert.ok(tavilyProps.category && tavilyProps.timeRange && !tavilyProps.page);
  const tOut = await tavily.run({ query: 'watercolor', category: 'news', timeRange: 'month', count: 3 });
  assert.equal(tOut.result.provider, 'tavily');
  assert.equal(tOut.result.results[0].title, 'Tavily hit');
  assert.equal(tOut.result.results[0].publishedDate, '2026-11-20');
  const tReq = calls.at(-1)!;
  assert.equal(tReq.url.href, 'https://api.tavily.com/search');
  assert.equal(new Headers(tReq.init?.headers).get('authorization'), 'Bearer tvly-key');
  assert.deepEqual(JSON.parse(String(tReq.init?.body)), {
    query: 'watercolor',
    max_results: 3,
    search_depth: 'basic',
    include_answer: false,
    topic: 'news',
    time_range: 'month',
  });

  // Bocha via settings.searchKeyEnv fallback
  const bocha = await loadWebSearch(
    t,
    fetcher,
    { provider: 'bocha', searchKeyEnv: 'CUSTOM_BOCHA_KEY' },
    { CUSTOM_BOCHA_KEY: 'bocha-key' },
  );
  const bOut = await bocha.run({ query: '油画', timeRange: 'day', count: 4 });
  assert.equal(bOut.result.provider, 'bocha');
  assert.equal(bOut.result.results[0].description, 'Summary B');
  assert.equal(bOut.result.results[0].siteName, 'BochaSite');
  const bReq = calls.at(-1)!;
  assert.equal(bReq.url.href, 'https://api.bochaai.com/v1/web-search');
  assert.deepEqual(JSON.parse(String(bReq.init?.body)), { query: '油画', count: 4, summary: true, freshness: 'oneDay' });

  // Brave (en-US -> en, zh-CN -> zh-hans, zh-TW -> zh-hant)
  const brave = await loadWebSearch(t, fetcher, { provider: 'brave', language: 'en-US' }, { BRAVE_API_KEY: 'brave-key' });
  const brOut = await brave.run({ query: 'synth', timeRange: 'year', count: 2 });
  assert.equal(brOut.result.provider, 'brave');
  assert.equal(brOut.result.results[0].siteName, 'brave.example');
  const brReq = calls.at(-1)!;
  assert.equal(brReq.url.hostname, 'api.search.brave.com');
  assert.equal(brReq.url.searchParams.get('freshness'), 'py');
  assert.equal(brReq.url.searchParams.get('search_lang'), 'en');
  assert.equal(new Headers(brReq.init?.headers).get('x-subscription-token'), 'brave-key');

  const braveZhCn = await loadWebSearch(t, fetcher, { provider: 'brave', language: 'zh-CN' }, { BRAVE_API_KEY: 'brave-key' });
  await braveZhCn.run({ query: '秋月' });
  assert.equal(calls.at(-1)!.url.searchParams.get('search_lang'), 'zh-hans');

  const braveZhTw = await loadWebSearch(t, fetcher, { provider: 'brave', language: 'zh-TW' }, { BRAVE_API_KEY: 'brave-key' });
  await braveZhTw.run({ query: '秋月' });
  assert.equal(calls.at(-1)!.url.searchParams.get('search_lang'), 'zh-hant');

  // DeepSeek returns siteName and publishedDate when present and passes requested count bounded by maxResults.
  const deepseekBodies: unknown[] = [];
  const deepseek = await loadWebSearch(
    t,
    fetcher,
    { provider: 'deepseek', maxResults: 10 },
    { DEEPSEEK_API_KEY: 'ds-key' },
    {
      fetchUrl: async (_url, opts) => {
        deepseekBodies.push(JSON.parse(opts.body ?? '{}'));
        return {
          url: 'https://api.deepseek.com/v1/tools/search',
          type: 'application/json',
          data: Buffer.from(JSON.stringify({
            results: [
              {
                title: 'DeepSeek Hit',
                url: 'https://ds.example/article',
                summary: 'DeepSeek summary',
                snippet: 'Short',
                site_name: 'Example News',
                date: '2026-11-25T00:00:00+00:00',
              },
            ],
          })),
        };
      },
    },
  );
  const dsOut = await deepseek.run({ query: 'Qiuyue', count: 7 });
  assert.equal(dsOut.result.provider, 'deepseek');
  assert.deepEqual(deepseekBodies[0], { query: 'Qiuyue', count: 7, need_content: false });
  assert.deepEqual(dsOut.result.results[0], {
    title: 'DeepSeek Hit',
    url: 'https://ds.example/article',
    description: 'DeepSeek summary',
    siteName: 'Example News',
    publishedDate: '2026-11-25T00:00:00+00:00',
  });

  // Missing API key fails before hitting network & surfaces provider-specific credential warning + static reference.
  const callsBefore = calls.length;
  const unauth = await loadWebSearch(t, fetcher, { provider: 'tavily' }, {});
  await assert.rejects(unauth.run({ query: 'test' }), /TAVILY_API_KEY/);
  assert.equal(calls.length, callsBefore);
  assert.match(credentialReport({ provider: 'tavily' }).warnings[0] ?? '', /TAVILY_API_KEY/);

  const refs = appCredentialReferences({
    apps: { 'web-search': { app: 'web-search', enabled: true, settings: { provider: 'tavily' } } },
  });
  assert.ok(refs.some(ref => ref.appId === 'web-search' && ref.name === 'TAVILY_API_KEY'));
});

test('built-in web-search enforces daily budget, rate-limit cooldown, redirect refusal, invalid baseUrl, and hot-reload provider switch', async t => {
  fastClock(t);
  let status = 200;
  let calls = 0;
  const fetcher = (async () => {
    calls++;
    if (status === 302) return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } });
    if (status === 429) return json({ error: 'too many requests' }, 429);
    return json({ results: [{ title: 'Ok', url: 'https://example.com', content: 'Fine' }] });
  }) as typeof fetch;

  const h = await loadWebSearch(t, fetcher, { provider: 'searxng', baseUrl: 'http://127.0.0.1:8080', requestsPerDay: 2 });
  await h.run({ query: 'one' });
  status = 302;
  await assert.rejects(h.run({ query: 'redirect' }), /HTTP 302/);
  assert.equal(calls, 2);
  status = 200;
  await assert.rejects(h.run({ query: 'over-budget' }), /budget exhausted/);
  assert.equal(calls, 2);

  // Cooldown on HTTP 429 blocks follow-up queries.
  status = 429;
  const cool = await loadWebSearch(t, fetcher, { provider: 'searxng', baseUrl: 'http://127.0.0.1:8080', requestsPerDay: 10 });
  await assert.rejects(cool.run({ query: 'limit' }), /HTTP 429/);
  const beforeCool = calls;
  await assert.rejects(cool.run({ query: 'blocked' }), /cooling down/);
  assert.equal(calls, beforeCool);

  // Invalid SearXNG baseUrl with embedded credentials is rejected at setup.
  const store = new Store(':memory:');
  try {
    const cfg = makeAppTestConfig({
      apps: {
        'web-search': {
          app: 'web-search',
          enabled: true,
          essential: true,
          settings: { provider: 'searxng', baseUrl: 'http://user:pass@127.0.0.1:8080' },
        },
      },
    });
    const registry = new AppRegistry({ builtins: [createWebSearchRegistration()] });
    const host = new AppHost();
    const manager = new AppManager({ config: cfg, registry, host, store });
    await assert.rejects(manager.start(), /without credentials/);
    await manager.stop();
  } finally {
    store.close();
  }

  // Hot-reload switching SearXNG endpoint / provider works cleanly against a live local HTTP server.
  const hitsA: string[] = [];
  const hitsB: string[] = [];
  const startMockSearx = async (label: string, log: string[]) => {
    const server = http.createServer((req, res) => {
      log.push(`${req.headers.authorization ?? ''}|${req.url ?? ''}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        results: [{ title: `Hit ${label}`, url: `https://example.com/${label}`, content: `snippet-${label}` }],
      }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    return `http://127.0.0.1:${addr.port}`;
  };
  const urlA = await startMockSearx('A', hitsA);
  const urlB = await startMockSearx('B', hitsB);

  const reloadStore = new Store(':memory:');
  t.after(() => reloadStore.close());
  let currentSettings: Record<string, unknown> = { provider: 'searxng', baseUrl: urlA, requestGapMs: 0 };
  const baseCfg = makeAppTestConfig({
    apps: { 'web-search': { app: 'web-search', enabled: true, tokenEnv: 'SEARX_TOKEN', settings: currentSettings } },
  });
  const host = new AppHost();
  const registry = new AppRegistry({ builtins: [createWebSearchRegistration()] });
  const manager = new AppManager({
    config: baseCfg,
    registry,
    host,
    store: reloadStore,
    readConfig: () => ({
      ...baseCfg,
      apps: { 'web-search': { app: 'web-search', enabled: true, tokenEnv: 'SEARX_TOKEN', settings: currentSettings } },
    }),
    credential: name => (name === 'SEARX_TOKEN' ? 'live-token' : undefined),
  });
  await manager.start();
  t.after(() => manager.stop());

  const thought: ThoughtContext = { generation: reloadStore.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
  const execSearch = async (query: string) => {
    const tool = host.bind(new ToolRuntime(baseCfg as any, reloadStore, () => thought, host))([]).find(x => x.name === 'search_web')!;
    return JSON.parse(((await tool.execute('r1', { query })).content[0] as { text: string }).text);
  };
  assert.equal((await execSearch('first')).result.results[0].title, 'Hit A');
  assert.ok(hitsA[0]!.startsWith('Bearer live-token|'));

  currentSettings = { provider: 'searxng', baseUrl: urlB, requestGapMs: 0 };
  const reloaded = await manager.reload('web-search');
  assert.equal(reloaded.status, 'done');
  assert.deepEqual(reloaded.changed, ['web-search']);
  assert.equal((await execSearch('second')).result.results[0].title, 'Hit B');
  assert.equal(WEB_SEARCH_MANIFEST.contextVersion, '2');
});
