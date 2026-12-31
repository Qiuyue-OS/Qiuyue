import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { workbenchCss } from '../src/webui/routes/assets.js';
import { html } from '../src/webui/public/lib.js';
import { HEALTHY, type AttentionHealth } from '../src/attention-health.js';

type OverviewFixture = {
  lang: 'zh' | 'en';
  identityName: string;
  config: { valid: boolean; hash?: string };
  daemon: { running: boolean; changed: string[] };
  desktop?: { desktop: boolean; version: string };
  service: { unit?: string; ActiveState?: string; lastError?: string } | null;
  live?: { connected: boolean; message: string };
  activity: Record<string, unknown>;
  status?: Record<string, unknown> | null;
  busy?: string[];
  context?: { continues?: boolean; reasons?: string[] } | null;
  onboarding?: Record<string, unknown>;
  job?: Record<string, unknown> | null;
  runtimeErrors?: Record<string, unknown>[];
};

type FakeEventSourceInstance = {
  url: string;
  onmessage: ((event: { data: string }) => void) | null;
  onerror: (() => void) | null;
  closed: boolean;
  close(): void;
};

function makeOverview(overrides: Partial<OverviewFixture> = {}): OverviewFixture {
  return {
    lang: 'zh',
    identityName: '秋月',
    config: { valid: true, hash: 'h1' },
    daemon: { running: true, changed: ['config', 'persona'] },
    service: { unit: 'qiuyue.service', ActiveState: 'active' },
    live: { connected: true, message: '' },
    activity: {},
    status: { ready: true, paused: false, lifeEnabled: true },
    busy: [],
    context: { continues: true },
    onboarding: {
      configValid: true,
      configExists: true,
      personaExists: true,
      modelReady: true,
      hasEnabledChat: true,
      hasEvents: true,
      localChatInstalled: true,
      localChatInstances: [{ instanceId: 'local_main', enabled: true, accountId: 'main', defaultRoom: 'main', defaultSenderName: 'Operator' }],
      localChatViews: [{ id: 'messages', title: 'Messages', titleZh: '对话记录', layout: 'list' }],
    },
    job: null,
    ...overrides,
  };
}

const conversation = {
  key: 'desk', platform: 'local', accountId: 'main', instanceId: 'local_main', chatType: 'private',
  roomId: 'main', conversationRef: 'local:main:private:main', pinned: true, readOnly: false,
  capabilities: { canSend: true, canUpload: true, canXray: true },
};

async function mountShell(
  t: TestContext,
  {
    hash = '#/overview',
    initial = makeOverview(),
    narrow = false,
    onFetch,
  }: {
    hash?: string;
    initial?: OverviewFixture;
    narrow?: boolean;
    onFetch?: (url: string, init?: RequestInit) => Response | Promise<Response>;
  } = {},
) {
  const { document, window } = parseHTML('<html><body><div id="mount"></div></body></html>');
  const root = document.getElementById('mount')!;
  const location = new URL(`http://localhost/${hash}`);
  const sources: FakeEventSourceInstance[] = [];
  class FakeEventSource implements FakeEventSourceInstance {
    url: string;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    closed = false;
    constructor(url: string) {
      this.url = url;
      sources.push(this);
    }
    close() {
      this.closed = true;
    }
  }
  // linkedom iterates a live Map. In Chromium a new listener (including
  // a confirmation's cancellation handler) only sees the next hashchange.
  const hashListeners = new Set<() => void>();
  const globals = {
    window,
    document,
    location,
    history: { replaceState(_data: unknown, _title: string, url: string) { location.hash = url; } },
    FileReader: class {
      result = 'data:image/png;base64,AA==';
      onload?: () => void;
      readAsDataURL() { this.onload?.(); }
    },
    navigator: { language: initial.lang },
    EventSource: FakeEventSource,
    matchMedia: (query: string) => ({ matches: narrow && query === '(max-width: 980px)', addEventListener() {}, removeEventListener() {} }),
    addEventListener(type: string, fn: () => void) {
      if (type === 'hashchange') hashListeners.add(fn);
      else window.addEventListener(type, fn);
    },
    removeEventListener(type: string, fn: () => void) {
      if (type === 'hashchange') hashListeners.delete(fn);
      else window.removeEventListener(type, fn);
    },
    scrollTo() {},
  };
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (onFetch) return await onFetch(url, init);
    if (url === '/api/overview') return Response.json(initial);
    if (url.startsWith('/api/chronicle/days?')) return Response.json([]);
    if (url.startsWith('/api/chronicle?')) return Response.json({
      summary: { day: '2026-05-10', timeZone: 'UTC', identityName: initial.identityName, activePursuits: [], stats: {} },
      items: [],
    });
    if (url.startsWith('/api/conversations?')) return Response.json({ revision: 'r', platforms: [], items: [conversation] });
    if (url.startsWith('/api/conversations/desk/messages?')) return Response.json({ revision: 'r', conversation, items: [] });
    if (url === '/api/apps') {
      return Response.json({
        configHash: initial.config.hash ?? 'h1',
        templates: [],
        instances: [{
          instanceId: 'local_main',
          appId: 'local-chat',
          name: 'Local Chat',
          category: 'chat',
          configured: true,
          enabled: true,
          views: [{ id: 'messages', title: 'Messages', titleZh: '对话记录', layout: 'list' }],
        }],
        diagnostics: [],
      });
    }
    if (url === '/api/secrets') return Response.json({ revision: 1, entries: [] });
    if (url === '/api/apps/packages') return Response.json({ packages: [] });
    if (url.includes('/view/')) return Response.json({ data: { items: [] } });
    if (url === '/api/persona') return Response.json({ path: 'persona.md', text: 'Hello' });
    if (url === '/api/prompt') return Response.json({ builtin: '{{persona}}' });
    if (url.startsWith('/api/history') || url === '/api/development') return Response.json([]);
    return Response.json({ items: [], entries: [] });
  });
  t.after(() => {
    render(null, root);
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const { App } = await import('../src/webui/public/main.js');
  await act(async () => {
    render(html`<${App} initial=${initial} />`, root);
    await setImmediate();
  });
  await act(() => setImmediate());
  const flush = async (operation: () => void | Promise<void>) => {
    await act(async () => {
      await operation();
      await setImmediate();
    });
    await act(() => setImmediate());
  };
  const clickElement = async (el: Element | null, label: string) => {
    assert.ok(el, `Expected element: ${label}`);
    await flush(() => { (el as HTMLButtonElement).click(); });
  };
  const clickButton = async (text: string) => {
    const button = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === text);
    await clickElement(button ?? null, `button "${text}"`);
  };
  const navigate = async (nextHash: string) => {
    await flush(() => {
      location.hash = nextHash;
      for (const fn of [...hashListeners]) fn();
    });
  };
  const refresh = async () => {
    await flush(() => {
      document.dispatchEvent(new window.Event('visibilitychange'));
    });
  };
  const emitLive = async (packet: Record<string, unknown>) => {
    const source = sources.at(-1);
    assert.ok(source, 'Expected an active EventSource instance');
    await flush(() => {
      source.onmessage?.({ data: JSON.stringify(packet) });
    });
  };
  const emitLiveError = async () => {
    const source = sources.at(-1);
    assert.ok(source, 'Expected an active EventSource instance');
    await flush(() => {
      source.onerror?.();
    });
  };
  return { document, root, location, flush, clickElement, clickButton, navigate, refresh, emitLive, emitLiveError };
}

test('the topbar portrait, name and ordinary status share one Now link across management and daily pages', async t => {
  const { root, emitLive, navigate } = await mountShell(t);
  await emitLive({ type: 'snapshot', connected: true, status: { embodimentPhase: 'resting' }, items: [] });
  for (const [hash, label] of [['#/overview', '运行中'], ['#/now', '休息中']] as const) {
    await navigate(hash);
    const identity = root.querySelector('.panel-identity')!;
    const home = identity.querySelector('a[href="#/now"]');
    assert.ok(home);
    assert.ok(home.querySelector('.resident-icon'));
    assert.equal(home.querySelector('.identity-name')?.textContent, '秋月');
    assert.equal(home.querySelector('.connection-state')?.textContent?.trim(), label);
    assert.equal(identity.querySelectorAll('a').length, 1);
  }
});

test('topbar and hero use live health, keep pause and disconnect priority, and list each cause once', async t => {
  const at = new Date().setHours(9, 5, 0, 0);
  const cases: [AttentionHealth, string, string, string][] = [
    [HEALTHY, '运行中', 'ok', '#/now'],
    [{ state: 'retrying', category: 'rejected', since: at - 100, resumesAt: at, quarantined: 0 }, '模型暂时不可用，将在 09:05 重试', 'warn', '#/models/main'],
    [{ state: 'model_unavailable', category: 'auth', since: at - 100, resumesAt: null, quarantined: 0 }, '模型不可用，需要处理', 'bad', '#/models/credentials'],
    [{ state: 'budget_exhausted', category: null, since: at - 100, resumesAt: at, quarantined: 0 }, '今日额度已用完，09:05 恢复', 'warn', '#/config/limits'],
  ];
  const initial = makeOverview({ daemon: { running: true, changed: [] } });
  const { root, emitLive, refresh } = await mountShell(t, { initial });
  const check = (label: string, tone: string, href: string, cause: string) => {
    const top = root.querySelector('.connection-state')!;
    assert.equal(top.textContent?.trim(), label);
    assert.equal(top.closest('a')?.getAttribute('href'), href);
    const home = root.querySelector('.panel-identity a[href="#/now"]')!;
    assert.ok(home.querySelector('.identity-name'));
    assert.equal(home.contains(top), href === '#/now');
    assert.equal(top.getAttribute('data-runtime-tone'), tone);
    assert.equal(root.querySelector('.service-name .runtime-label')?.textContent, label);
    assert.ok(root.querySelector(`.service-name .badge.${tone} .dot.${tone}`));
    const notices = root.querySelectorAll('.attention-item');
    assert.equal(notices.length, cause ? 1 : 0);
    if (cause) assert.equal(notices[0]!.querySelector('span')?.textContent, cause);
  };
  for (const [health, label, tone, href] of cases) {
    const cause = health.state === 'ok' ? '' : label;
    const error = { target: 'main', source: 'thought_error', category: health.category, hint: { zh: '请检查消息内容和附件大小。' } };
    initial.runtimeErrors = health.category ? [error, error] : [];
    initial.status = { ready: true, paused: false, health };
    await refresh();
    await emitLive({ type: 'snapshot', connected: true, status: { paused: false, health }, items: [] });
    check(label, tone, href, cause);
    if (cause) assert.equal(root.querySelector('.attention-list a')?.getAttribute('href'), href);
    if (health.category === 'rejected') {
      assert.match(root.querySelector('.service-copy p')!.textContent!, /检查模型设置/);
      assert.doesNotMatch(root.textContent!, /请检查消息内容/);
    }
    await emitLive({ type: 'change', change: { type: 'status', status: { paused: true, health } } });
    check('已暂停', 'warn', '#/overview', cause);
    await emitLive({ type: 'connection', connected: false });
    check('运行中', cause ? 'warn' : 'ok', '#/now', cause);
    assert.equal(root.querySelector('.live-notice')?.textContent?.trim(), '动态未连接');
  }
  // A new snapshot takes precedence over the last polled exhausted budget.
  await emitLive({ type: 'snapshot', connected: true, status: { health: { ...HEALTHY, quarantined: 3 } }, items: [] });
  check('运行中', 'ok', '#/now', '有 3 条消息已搁置');
  assert.equal(root.querySelector('.attention-list a')?.getAttribute('href'), '#/workbench/health/quarantine');
});

test('the overview keeps activity and private thought traces out of its status and tab counts', async t => {
  const { root, emitLive } = await mountShell(t);
  await emitLive({ type: 'snapshot', connected: true, status: { activity: 'Live activity marker' }, items: [
    { id: 'trace:1', type: 'system', title: 'thought_xray', at: 1, text: 'Private title' },
  ] });
  assert.ok(root.querySelector('.overview-now'));
  assert.doesNotMatch(root.textContent ?? '', /Live activity marker|Private title/);
  assert.equal(root.querySelector('.tabs .tab-count'), null);
  await emitLive({ type: 'connection', connected: false });
  assert.doesNotMatch(root.querySelector('.service-bar')!.textContent!, /Live activity marker/);
});

test('a shared provider failure and a quarantine have separate remedies alongside unrelated errors', async t => {
  const initial = makeOverview({
    daemon: { running: true, changed: [] },
    runtimeErrors: [
      { target: 'main', source: 'thought_error', category: 'rejected' },
      { target: 'review', source: 'review_stopped', category: 'not_found' },
    ],
  });
  const { root, emitLive, navigate } = await mountShell(t, { initial });
  for (const category of ['rejected', 'unknown', 'timeout']) {
    await navigate('#/overview');
    const health = { state: 'retrying', category, since: 1, resumesAt: 2, quarantined: 2 };
    await emitLive({ type: 'snapshot', connected: true, status: { health }, items: [] });
    assert.deepEqual([...root.querySelectorAll('.attention-item a')].map(a => a.getAttribute('href')),
      ['#/models/main', '#/workbench/health/quarantine', '#/models/review']);
    await navigate('#/conversations');
    await t.waitFor(() => assert.ok(root.querySelector('.local-chat-status.tone-warn')));
    const banner = root.querySelector('.local-chat-status.tone-warn')!;
    assert.equal(banner.querySelector('strong')?.textContent, root.querySelector('.connection-state')?.textContent?.trim());
    assert.match(banner.textContent!, /请检查模型设置/);
    assert.equal(banner.querySelector('a')?.getAttribute('href'), '#/models/main');
  }
});

test('diagnostics keeps receipts separate from messages that need attention', async t => {
  const base = '/api/events/quarantined';
  const initial = makeOverview();
  const makeItem = (id: string, category: string) => ({
    id, at: 100, quarantinedAt: 200, attempts: 2, category, conversation: 'local:main:group:park',
    conversationName: '周末读书会', kind: 'message', preview: '周日图书馆见',
  });
  const items = [makeItem('hidden-1', 'rejected'), makeItem('hidden-2', 'timeout'), makeItem('hidden-3', 'unknown')];
  const requests: unknown[] = [];
  let unavailable = true, unknown = true, conflict = false, fail = true;
  const { root, document, clickElement, clickButton } = await mountShell(t, {
    hash: '#/workbench/health', initial,
    onFetch: async (url, init) => {
      if (url === '/api/overview') return Response.json(initial);
      if (url === '/api/health') return Response.json({
        status: 'ok', checkedAt: 100, db: {}, memorySummary: {}, pendingEvents: {},
        unknownActions: { count: unknown ? 1 : 0 }, scopeUsage: { nearCapCount: 0, scopes: [] },
        embeddingIndex: { rejectedMemories: [], unindexedSamples: [] }, agingExperiences: { samples: [] },
      });
      if (url === base) return unavailable ? Response.json({ error: 'hidden-error' }, { status: 503 }) : Response.json({ items });
      if (url.startsWith(base + '/')) {
        requests.push([url, init?.method, JSON.parse(String(init?.body))]);
        if (fail) return Response.json({ error: 'hidden-error' }, { status: 500 });
        items.shift();
        if (conflict) return Response.json({ error: 'hidden-race' }, { status: 400 });
        return Response.json({ items });
      }
      return Response.json({ items: [] });
    },
  });
  const banner = () => root.querySelector('.alert-banner .primary')!;
  const rows = () => root.querySelectorAll('.quarantine .compact-list-item');
  assert.equal(banner().textContent, '查看消息');
  assert.ok(!root.querySelector('.receipts[open]'));
  assert.doesNotMatch(root.querySelector('.alert-banner')!.textContent!, /热备份/);
  assert.match(root.querySelector('.quarantine [role=alert]')!.textContent!, /读取搁置消息失败/);
  unavailable = false;
  unknown = false;
  await clickButton('重新检查');
  assert.equal(banner().textContent, '查看消息');
  const fold = root.querySelector<HTMLDetailsElement>('.quarantine')!;
  fold.open = false;
  await clickElement(banner(), 'show messages');
  assert.ok(fold.open);
  assert.equal(rows().length, 3);
  assert.match(fold.textContent!, /周末读书会.*周日图书馆见.*拒绝.*超时.*原因不明/s);
  assert.doesNotMatch(fold.textContent!, /hidden-|local:main/);
  await clickButton('重试');
  assert.equal(rows().length, 3);
  assert.ok(rows()[0]!.querySelector('[role=alert]'));
  assert.doesNotMatch(fold.textContent!, /hidden-error/);
  fail = false;
  await clickButton('重试');
  assert.equal(rows().length, 2);
  await clickButton('忽略');
  assert.match(document.querySelector('.confirm-choice')!.textContent!, /数字生命将看不到/);
  await clickElement(document.querySelector('.confirm-choice .ghost'), 'cancel');
  assert.equal(requests.length, 2);
  await clickButton('忽略');
  await clickElement(document.querySelector('.confirm-choice .modal-foot .danger'), 'dismiss');
  assert.equal(rows().length, 1);
  conflict = true;
  await clickButton('重试');
  assert.equal(rows().length, 0);
  assert.match(fold.textContent!, /没有已搁置的消息/);
  assert.match(document.body.textContent!, /已不在搁置列表/);
  assert.equal(banner().textContent, '重新检查');
  assert.deepEqual(requests, [
    [base + '/retry', 'POST', { id: 'hidden-1' }],
    [base + '/retry', 'POST', { id: 'hidden-1' }],
    [base + '/dismiss', 'POST', { id: 'hidden-2' }],
    [base + '/retry', 'POST', { id: 'hidden-3' }],
  ]);
});

test('topbar removes the redundant sync-button while keeping nav-trigger and restart-badge styles', () => {
  const mainSrc = readFileSync(new URL('../src/webui/public/main.js', import.meta.url), 'utf8');
  const css = workbenchCss().toString();

  assert.doesNotMatch(mainSrc, /sync-button/);
  assert.doesNotMatch(css, /\.sync-button\b/);
  assert.match(css, /button\.nav-trigger\b/);
  assert.match(css, /\.topbar-right\s+\.restart-badge\b/);
  assert.match(css, /\.topbar-right\s+\.restart-badge:hover:not\(:disabled\)/);
  assert.match(css, /\.topbar-right\s+\.restart-badge:focus-visible\b/);
});

test('topbar omits the refresh button and lets the pending-restart badge open the shared restart modal on Overview', async t => {
  const serviceCalls: Array<{ action: string; whenIdle: boolean }> = [];
  let overviewRefreshes = 0;
  const initial = makeOverview({
    lang: 'zh',
    daemon: { running: true, changed: ['config', 'persona'] },
    busy: ['thinking'],
    context: { continues: false, reasons: ['persona changed'] },
  });
  const { document, root, clickElement, clickButton } = await mountShell(t, {
    hash: '#/overview',
    initial,
    onFetch: async (url, init) => {
      if (url === '/api/service' && init?.method === 'POST') {
        serviceCalls.push(JSON.parse(String(init.body)));
        return Response.json({ unit: 'qiuyue.service', action: 'restart', state: 'waiting', startedAt: Date.now(), deadline: Date.now() + 60_000, waitingFor: ['thinking'] });
      }
      if (url === '/api/overview') {
        overviewRefreshes++;
        return Response.json({
          ...initial,
          job: { unit: 'qiuyue.service', action: 'restart', state: 'waiting', startedAt: Date.now(), deadline: Date.now() + 60_000, waitingFor: ['thinking'] },
        });
      }
      return Response.json({ items: [], entries: [] });
    },
  });

  assert.equal(root.querySelector('.topbar .sync-button'), null, 'topbar must not render a global refresh button');

  const badge = root.querySelector<HTMLButtonElement>('.topbar .restart-badge');
  assert.ok(badge, 'topbar must render a pending-restart button');
  assert.equal(badge.tagName, 'BUTTON');
  assert.equal(badge.getAttribute('type'), 'button');
  assert.match(badge.textContent ?? '', /待重启/);
  const title = badge.getAttribute('title') ?? '';
  assert.equal(badge.getAttribute('aria-label'), title);
  assert.match(title, /config\.json/);
  assert.match(title, /人格文件/);
  assert.match(title, /点击重启服务/);

  await clickElement(badge, '.restart-badge');
  const modal = document.querySelector('[role="dialog"]');
  assert.ok(modal, 'clicking 待重启 on Overview must open the restart confirmation modal');
  assert.match(modal.textContent ?? '', /重启服务/);
  assert.match(modal.textContent ?? '', /config\.json、人格文件/);
  assert.match(modal.textContent ?? '', /正在思考/);

  await clickButton('等空闲后执行');
  assert.deepEqual(serviceCalls, [{ action: 'restart', whenIdle: true }]);
  assert.equal(document.querySelector('[role="dialog"]'), null, 'modal must close after confirming restart');
  assert.ok(overviewRefreshes >= 1, 'overview must refresh after restart action');
  assert.match(root.querySelector('.toast')?.textContent ?? '', /已安排重启/);
});

test('pending-restart badge opens the restart modal from non-Overview pages and supports Interrupt now', async t => {
  const serviceCalls: Array<{ action: string; whenIdle: boolean }> = [];
  let overviewRefreshes = 0;
  const initial = makeOverview({
    lang: 'en',
    daemon: { running: true, changed: ['config', 'credentials'] },
  });
  const { document, root, location, clickElement, clickButton } = await mountShell(t, {
    hash: '#/persona',
    initial,
    onFetch: async (url, init) => {
      if (url === '/api/service' && init?.method === 'POST') {
        serviceCalls.push(JSON.parse(String(init.body)));
        return Response.json({ unit: 'qiuyue.service', action: 'restart', state: 'running', startedAt: Date.now(), deadline: Date.now() + 60_000, waitingFor: [] });
      }
      if (url === '/api/overview') {
        overviewRefreshes++;
        return Response.json({ ...initial, daemon: { running: true, changed: [] } });
      }
      if (url === '/api/persona') return Response.json({ path: 'persona.md', text: 'Hello' });
      if (url === '/api/prompt') return Response.json({ builtin: '{{persona}}' });
      if (url.startsWith('/api/history') || url === '/api/development') return Response.json([]);
      return Response.json({ items: [], entries: [] });
    },
  });

  assert.equal(root.querySelector('.topbar .sync-button'), null);
  const badge = root.querySelector<HTMLButtonElement>('.topbar .restart-badge');
  assert.ok(badge);
  assert.match(badge.getAttribute('title') ?? '', /Changed: config\.json, credentials — click to restart the service/);

  await clickElement(badge, '.restart-badge');
  assert.equal(location.hash, '#/persona', 'opening restart modal must keep the user on their current page');
  const modal = document.querySelector('[role="dialog"]');
  assert.ok(modal);
  assert.match(modal.textContent ?? '', /Restart the service/);

  await clickButton('Interrupt now');
  assert.deepEqual(serviceCalls, [{ action: 'restart', whenIdle: false }]);
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.ok(overviewRefreshes >= 1);
  assert.match(root.querySelector('.toast')?.textContent ?? '', /Restarting the service/);
});

test('pending-restart badge explains manual restart and navigates to Overview in external-service mode', async t => {
  let servicePosts = 0;
  const initial = makeOverview({
    lang: 'zh',
    daemon: { running: true, changed: ['prompt'] },
    service: null,
  });
  const { document, root, location, clickElement } = await mountShell(t, {
    hash: '#/persona',
    initial,
    onFetch: async (url, init) => {
      if (url === '/api/service' && init?.method === 'POST') servicePosts++;
      if (url === '/api/persona') return Response.json({ path: 'persona.md', text: 'Hello' });
      if (url === '/api/prompt') return Response.json({ builtin: '{{persona}}' });
      if (url.startsWith('/api/history') || url === '/api/development') return Response.json([]);
      return Response.json({ items: [], entries: [] });
    },
  });

  const badge = root.querySelector<HTMLButtonElement>('.topbar .restart-badge');
  assert.ok(badge);
  assert.match(badge.getAttribute('title') ?? '', /系统提示词文件/);
  assert.match(badge.getAttribute('title') ?? '', /外部托管进程/);

  await clickElement(badge, '.restart-badge');
  assert.equal(servicePosts, 0, 'unmanaged mode must not call POST /api/service');
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.match(root.querySelector('.toast.warn')?.textContent ?? '', /外部托管.*系统提示词文件/);
  assert.equal(location.hash, '#/overview');
});

test('topbar hides pending-restart badge when no files changed since daemon start', async t => {
  const { root } = await mountShell(t, {
    hash: '#/overview',
    initial: makeOverview({ daemon: { running: true, changed: [] } }),
  });

  assert.equal(root.querySelector('.topbar .sync-button'), null);
  assert.equal(root.querySelector('.topbar .restart-badge'), null);
});

test('desktop navigation pairs short labels with icons and keeps full names for hover and assistive technology', async t => {
  const { root } = await mountShell(t, {});
  const labels = (group: string) => [...root.querySelectorAll(`.topbar .${group}-nav a`)].map(link => {
    assert.ok(link.querySelector('svg.ui-icon[aria-hidden=true] path'));
    assert.equal(link.getAttribute('aria-label'), link.getAttribute('title'));
    return [link.textContent?.trim(), link.getAttribute('title')];
  });
  assert.deepEqual(labels('management'), [
    ['总览', '运行总览'], ['模型', '模型与凭据'], ['人格', '人格与提示词'], ['配置', '运行配置'],
    ['用量', '用量与费用'], ['诊断', '诊断与评测'], ['备份', '备份与恢复'],
  ]);
  assert.deepEqual(labels('daily'), [
    ['此刻', '此刻'], ['对话', '对话'], ['记录', '生活记录'], ['作品', '作品'], ['记忆', '记忆'],
  ]);
  assert.deepEqual([...root.querySelectorAll('.nav-divider + a')].map(link => link.getAttribute('href')), ['#/models', '#/analytics']);
});

test('the same topbar switches modes, preserves the last daily location and highlights parent entries', async t => {
  const { root, navigate, refresh } = await mountShell(t, {
    initial: makeOverview({ desktop: { desktop: false, version: '1.2.3' } }),
  });
  const mode = () => root.querySelector('.mode-switch')!.getAttribute('href');
  const active = () => root.querySelector('.topbar [aria-current]')?.getAttribute('href');
  const nav = root.querySelector('.primary-nav');
  assert.ok(nav);
  assert.equal(root.querySelector('.side, .nav-trigger'), null);
  assert.ok(root.querySelector('.topbar .primary-nav'));
  assert.equal(mode(), '#/now');
  assert.equal(active(), '#/overview');
  assert.equal(nav.querySelectorAll('.management-nav a').length, 7);
  assert.equal(nav.querySelectorAll('.daily-nav[aria-hidden=true] a').length, 5);
  assert.equal(root.querySelectorAll('.management-footer a').length, 0);
  assert.equal(root.querySelector('.management-footer')?.textContent?.trim(), 'Qiuyue OS v1.2.3');
  await navigate('#/chronicle/2026-05-10');
  assert.equal(active(), '#/chronicle');
  assert.equal(mode(), '#/overview');
  assert.ok(nav.querySelector('.management-nav[aria-hidden=true]'));
  assert.equal(root.querySelector('.management-footer'), null);
  await navigate('#/overview');
  await refresh();
  assert.equal(mode(), '#/chronicle/2026-05-10');
  assert.equal(nav.querySelector('.management-nav a[href^="#/apps"]'), null);
  for (const hash of ['#/library', '#/apps', '#/apps/catalog', '#/devices', '#/participation/local/desk']) {
    await navigate(hash);
    assert.equal(active(), '#/apps/library', hash);
    assert.equal(mode(), '#/overview', hash);
    assert.equal(root.querySelector('.management-footer'), null);
  }
  await navigate('#/overview');
  assert.equal(mode(), '#/participation/local/desk');
  assert.equal(root.querySelector('.primary-nav'), nav);
});

test('Logs & trace loads the runtime log on demand and drops it after forgetting', async t => {
  let reads = 0;
  const { root, document, location, clickButton, flush, emitLive } = await mountShell(t, {
    hash: '#/overview/logs',
    onFetch: url => {
      if (url === '/api/logs?lines=300&trace=80') return Response.json({
        text: ++reads === 1 ? 'service started' : '',
        trace: [{ id: 1, at: Date.now(), kind: 'runtime_error', data: 'example' }],
      });
      return Response.json({ items: [] });
    },
  });
  assert.equal(root.querySelector('.overview-head [aria-selected=true]')?.textContent, '日志与追踪');
  assert.equal(reads, 0);
  await clickButton('查看原始日志');
  const dialog = document.querySelector('[role=dialog][aria-label="运行日志与追踪记录"]');
  assert.ok(dialog);
  assert.equal(dialog.querySelector('pre')?.textContent, 'service started');
  assert.equal(location.hash, '#/overview/logs');
  // linkedom replays the target's handler when the click bubbles to the modal backdrop.
  await flush(() => { dialog.querySelector('[aria-label="刷新"]')!.dispatchEvent(new window.Event('click')); });
  assert.equal(reads, 2);
  assert.match(dialog.textContent!, /runtime\.log 暂无内容/);
  assert.match(dialog.textContent!, /runtime_error/);
  await emitLive({ type: 'snapshot', connected: true, items: [
    { type: 'system', id: 'trace:3', title: 'memory_forgotten', at: Date.now() },
  ] });
  assert.equal(document.querySelectorAll('[role=dialog]').length, 0);
  assert.equal(reads, 2);
});

test('topbar always shows identity name and true runtime state across overview subtabs and other pages', async t => {
  const pausedOverview = makeOverview({
    lang: 'zh',
    identityName: '秋月',
    daemon: { running: true, changed: [] },
    status: { ready: true, paused: true, lifeEnabled: true },
  });
  const { root, navigate, emitLive } = await mountShell(t, {
    hash: '#/overview',
    initial: pausedOverview,
  });

  await emitLive({ type: 'snapshot', connected: true, message: '', status: { paused: true, lifeEnabled: true }, items: [] });

  const assertConsistentPaused = (context: string) => {
    const name = root.querySelector('.topbar .identity-name');
    const status = root.querySelector('.topbar .connection-state');
    assert.equal(name?.textContent?.trim(), '秋月', `${context}: topbar must always show identity name`);
    assert.equal(name?.getAttribute('title'), '秋月');
    assert.equal(status?.textContent?.trim(), '已暂停', `${context}: topbar must show paused instead of Live updates`);
    assert.ok(status?.querySelector('.dot.warn'), `${context}: topbar dot must be warn when paused`);
    assert.equal(status?.querySelector('.dot.ok'), null, `${context}: topbar must not show green dot when paused`);
    assert.equal(root.querySelector('.topbar .live-notice'), null, `${context}: connected SSE shows no secondary notice`);
  };

  assertConsistentPaused('overview/now');
  assert.match(root.querySelector('.service-bar .service-name')?.textContent ?? '', /秋月.*已暂停/);

  await navigate('#/overview/timeline');
  assertConsistentPaused('now/timeline');
  assert.ok(root.querySelector('.now-page .autonomous-feed'));
  await navigate('#/overview/logs');
  assertConsistentPaused('overview/logs');
  await navigate('#/chronicle');
  assertConsistentPaused('chronicle');
  await navigate('#/apps');
  assertConsistentPaused('apps');

  await emitLive({ type: 'change', change: { type: 'status', status: { paused: false, lifeEnabled: true } } });
  await navigate('#/overview');
  assert.equal(root.querySelector('.topbar .identity-name')?.textContent?.trim(), '秋月');
  assert.equal(root.querySelector('.topbar .connection-state')?.textContent?.trim(), '运行中');
  assert.ok(root.querySelector('.topbar .connection-state .dot.ok'));
  assert.doesNotMatch(root.querySelector('.topbar')?.textContent ?? '', /控制面板|实时更新中/);
  assert.match(root.querySelector('.service-bar .service-name')?.textContent ?? '', /运行中 · 空闲/);
});

test('SSE disconnect and reconnect notices stay independent from paused/running state and disappear on recovery', async t => {
  const pausedOverview = makeOverview({
    lang: 'zh',
    identityName: '秋月',
    daemon: { running: true, changed: [] },
    status: { ready: true, paused: true, lifeEnabled: true },
  });
  const { root, navigate, emitLive, emitLiveError } = await mountShell(t, {
    hash: '#/overview',
    initial: pausedOverview,
  });

  await emitLive({ type: 'snapshot', connected: true, message: '', status: { paused: true }, items: [] });
  assert.equal(root.querySelector('.topbar .live-notice'), null);

  // Page SSE drop while paused: primary stays 已暂停, secondary shows 实时重连中 on topbar and Overview Hero
  await emitLiveError();
  assert.equal(root.querySelector('.topbar .connection-state')?.textContent?.trim(), '已暂停');
  assert.equal(root.querySelector('.topbar .live-notice')?.textContent?.trim(), '实时重连中');
  assert.match(root.querySelector('.topbar .live-notice')?.getAttribute('title') ?? '', /网页连接中断/);
  assert.match(root.querySelector('.service-bar .service-name')?.textContent ?? '', /已暂停.*实时重连中/);

  // Daemon mirror disconnect while paused on another page: still shows both 已暂停 and 动态未连接
  await navigate('#/chronicle');
  await emitLive({ type: 'snapshot', connected: false, message: 'daemon socket closed', status: undefined, items: [] });
  assert.equal(root.querySelector('.topbar .connection-state')?.textContent?.trim(), '已暂停');
  assert.equal(root.querySelector('.topbar .live-notice')?.textContent?.trim(), '动态未连接');
  assert.equal(root.querySelector('.topbar .live-notice')?.getAttribute('title'), 'daemon socket closed');

  // Recovery clears secondary notice immediately while keeping 已暂停
  await emitLive({ type: 'snapshot', connected: true, message: '', status: { paused: true }, items: [] });
  assert.equal(root.querySelector('.topbar .connection-state')?.textContent?.trim(), '已暂停');
  assert.equal(root.querySelector('.topbar .live-notice'), null);

  // Switch to running and drop daemon live stream: primary stays 运行中, secondary shows 动态未连接, then clears on recovery
  await emitLive({ type: 'change', change: { type: 'status', status: { paused: false } } });
  await emitLive({ type: 'connection', connected: false, message: 'live stream dropped' });
  await navigate('#/overview');
  // Polled overview still reports paused:true unless refreshed; verify with running overview below via fresh mount.
  assert.equal(root.querySelector('.topbar .live-notice')?.textContent?.trim(), '动态未连接');
});

test('SSE disconnect while running keeps Running primary state, and error/loading/stopped states keep true semantics', async t => {
  let mode: 'running' | 'error' | 'starting' | 'stopped' = 'running';
  const base = makeOverview({
    lang: 'en',
    identityName: '',
    daemon: { running: true, changed: [] },
    status: { ready: true, paused: false, lifeEnabled: true },
  });
  const { root, emitLive, emitLiveError, refresh } = await mountShell(t, {
    hash: '#/overview',
    initial: base,
    onFetch: async url => {
      if (url === '/api/overview') {
        if (mode === 'error') return Response.json({ error: 'Backend offline' }, { status: 503 });
        if (mode === 'starting') return Response.json({ ...base, status: { ready: false, paused: false } });
        if (mode === 'stopped') return Response.json({ ...base, daemon: { running: false, changed: [] }, status: null });
        return Response.json(base);
      }
      return Response.json({ items: [], entries: [] });
    },
  });

  // Fallback identity name is Qiuyue OS even on Overview (never Control panel)
  assert.equal(root.querySelector('.topbar .identity-name')?.textContent?.trim(), 'Qiuyue OS');
  await emitLive({ type: 'snapshot', connected: true, message: '', status: { paused: false }, items: [] });
  assert.equal(root.querySelector('.topbar .connection-state')?.textContent?.trim(), 'Running');
  assert.equal(root.querySelector('.topbar .live-notice'), null);

  // Running + SSE disconnected -> Running + Live feed disconnected
  await emitLive({ type: 'connection', connected: false, message: 'stream closed' });
  assert.equal(root.querySelector('.topbar .connection-state')?.textContent?.trim(), 'Running');
  assert.ok(root.querySelector('.topbar .connection-state .dot.ok'));
  assert.equal(root.querySelector('.topbar .live-notice')?.textContent?.trim(), 'Live feed disconnected');
  assert.match(root.querySelector('.service-bar .service-name')?.textContent ?? '', /Running.*Live feed disconnected/);

  // Poll error -> Status unavailable, no duplicate SSE pill, refresh-error banner visible
  mode = 'error';
  await emitLiveError();
  await refresh();
  assert.equal(root.querySelector('.topbar .connection-state')?.textContent?.trim(), 'Status unavailable');
  assert.equal(root.querySelector('.topbar .connection-state')?.closest('a')?.getAttribute('href'), '#/overview');
  assert.equal(root.querySelector('.topbar .live-notice'), null);
  assert.match(root.querySelector('.refresh-error')?.textContent ?? '', /Backend offline/);

  // Loading / starting -> Starting, no SSE pill
  mode = 'starting';
  await refresh();
  assert.equal(root.querySelector('.topbar .connection-state')?.textContent?.trim(), 'Starting');
  assert.equal(root.querySelector('.topbar .live-notice'), null);

  // Stopped -> Stopped, no SSE pill
  mode = 'stopped';
  await refresh();
  assert.equal(root.querySelector('.topbar .connection-state')?.textContent?.trim(), 'Stopped');
  assert.equal(root.querySelector('.topbar .live-notice'), null);

  // Back to running + live reconnected -> Running, no SSE pill
  mode = 'running';
  await refresh();
  await emitLive({ type: 'snapshot', connected: true, message: '', status: { paused: false }, items: [] });
  assert.equal(root.querySelector('.topbar .connection-state')?.textContent?.trim(), 'Running');
  assert.equal(root.querySelector('.topbar .live-notice'), null);
});

test('narrow layouts open both menus from the page heading, never from the top bar', async t => {
  const { root, document, navigate, emitLive, clickElement } = await mountShell(t, { narrow: true });
  await emitLive({ type: 'snapshot', connected: true, status: { ready: true }, items: [] });
  const check = (nav: Element) => {
    assert.ok(!nav.querySelector('.top-chat, [aria-label="本地对话"], [href="#/conversations/local"]'));
    assert.doesNotMatch(nav.textContent ?? '', /本地对话/);
  };
  for (const [hash, title] of [
    ['#/now', '此刻'], ['#/conversations', '对话'], ['#/chronicle', '生活记录'], ['#/overview', '运行总览'], ['#/apps/library', '应用'], ['#/apps', '应用'], ['#/apps/catalog', '应用'],
  ] as const) {
    await navigate(hash);
    assert.equal(root.querySelector('.topbar .nav-trigger, .topbar .primary-nav'), null);
    assert.equal(root.querySelectorAll('main h1').length, 1);
    const trigger = root.querySelector('main h1 .nav-trigger')!;
    assert.equal(trigger.textContent?.trim(), title);
    const menu = document.getElementById(trigger.getAttribute('aria-controls')!)!;
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    await clickElement(trigger, 'open mobile navigation');
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    assert.equal(!!menu.querySelector('.nav-links:not([aria-hidden]) [href="#/conversations"]'), hash !== '#/overview');
    assert.equal(menu.querySelector('.nav-divider'), null);
    for (const link of menu.querySelectorAll('a')) assert.equal(link.textContent?.trim(), link.getAttribute('title'));
    check(root.querySelector('.topbar')!);
  }
});

test('the Conversations fallback requires a ready Local Chat instance', async t => {
  const cases: Array<[string, Partial<OverviewFixture>]> = [
    ['stopped', { daemon: { running: false, changed: [] }, status: null }],
    ['starting', { daemon: { running: true, changed: [] }, status: { ready: false, paused: false } }],
    ['restarting', { daemon: { running: true, changed: [] }, status: { ready: true, paused: false }, job: { action: 'restart', state: 'running' } }],
    ['not installed', { daemon: { running: true, changed: [] }, status: { ready: true, paused: false }, onboarding: { configValid: true, configExists: true, personaExists: true, modelReady: true, localChatInstalled: false, localChatInstances: [] } }],
  ];
  for (const [label, overrides] of cases) {
    await t.test(label, async st => {
      const { root } = await mountShell(st, {
        hash: '#/conversations',
        initial: makeOverview(overrides),
        onFetch: () => Response.json({}, { status: 404 }),
      });
      assert.ok(root.querySelector('.conversation-rows [role=alert]'));
      assert.doesNotMatch(root.textContent ?? '', /打开本地对话/);
    });
  }
});

test('the Local Chat fallback keeps unsent text and pictures across same-page history and confirms route changes and pending delivery', async t => {
  let finish!: (res: Response) => void;
  let sent = 0;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const initial = makeOverview({ lang: 'en', daemon: { running: true, changed: [] } });
  const { document, location, flush, clickElement, clickButton, navigate, emitLive } = await mountShell(t, {
    hash: '#/conversations/local', initial,
    onFetch: async url => {
      if (url.startsWith('/api/conversations?')) return Response.json({}, { status: 404 });
      if (url === '/api/overview') return Response.json(initial);
      if (url.endsWith('/uploads')) return Response.json({ token: 'upload' });
      if (url.endsWith('/local-chat')) { sent++; return pending; }
      return Response.json({ data: { items: [] }, items: [] });
    },
  });
  await emitLive({ type: 'snapshot', connected: true, status: { ready: true, paused: false }, items: [] });
  const input = () => document.querySelector<HTMLTextAreaElement>('.local-chat-composer textarea');
  const cancel = () => clickElement(document.querySelector('.confirm-choice .modal-foot .ghost'), 'cancel');
  await clickButton('Open Local Chat');
  await t.waitFor(() => assert.ok(input()));
  await flush(() => {
    const el = input()!;
    el.value = 'unsent';
    el.dispatchEvent(new window.Event('input'));
    const file = document.querySelector('input[type=file]')!;
    Object.defineProperty(file, 'files', { value: [{ name: 'fixture.png', type: 'image/png', size: 1 }] });
    file.dispatchEvent(new window.Event('change'));
  });
  for (const path of ['#/conversations', '#/conversations/local', '#/conversations']) {
    await navigate(path);
    assert.equal(input()?.value, 'unsent');
    assert.ok(document.querySelector('.local-chat-attachments img'));
  }
  await clickElement(document.querySelector('.modal-close-btn'), 'close');
  assert.match(document.querySelector('.confirm-choice')!.textContent!, /discard all unsent drafts/i);
  await cancel();
  await flush(() => { document.querySelector('.local-chat-composer')!.dispatchEvent(new window.Event('submit')); });
  assert.equal(sent, 1);
  await navigate('#/apps');
  assert.match(document.querySelector('.confirm-choice')!.textContent!, /unconfirmed/i);
  await cancel();
  assert.equal(location.hash, '#/conversations');
  assert.equal(input()?.value, 'unsent');
  await flush(() => { finish(Response.json({})); });
  assert.match(document.querySelector('.local-chat-composer-error')!.textContent!, /unconfirmed/i);
  const chatText = document.querySelector('.local-chat-modal')!.textContent!;
  assert.equal(chatText.match(/unconfirmed/gi)?.length, 1);
  assert.doesNotMatch(chatText, /Send failed|Send a message below/i);
  assert.equal(input()?.value, 'unsent');
  assert.equal(sent, 1);
  await navigate('#/apps');
  await clickElement(document.querySelector('.confirm-choice .modal-foot .danger'), 'discard');
  assert.equal(input(), null);
  assert.equal(sent, 1);
});

for (const status of [401, 403]) {
  test('a denied overview destroys conversation drafts even if a later poll succeeds (' + status + ')', async t => {
    const initial = makeOverview();
    let denial = 0;
    const { root, location, flush, refresh } = await mountShell(t, {
      hash: '#/conversations/local', initial,
      onFetch: async path => {
        if (path === '/api/overview') return denial ? Response.json({}, { status: denial }) : Response.json(initial);
        if (path.startsWith('/api/conversations?')) return Response.json({ revision: 'r', platforms: [], items: [conversation] });
        return Response.json({ revision: 'r', conversation, items: [] });
      },
    });
    // Stay on this page even on 401 to exercise cleanup independently of the browser reload.
    Object.defineProperty(location, 'reload', { value() {} });
    const input = () => root.querySelector<HTMLTextAreaElement>('.thread-dock textarea');
    await flush(() => {
      input()!.value = 'Private draft';
      input()!.dispatchEvent(new window.Event('input'));
    });
    denial = 503;
    await refresh();
    assert.equal(input(), null);
    denial = status;
    await refresh();
    assert.equal(input(), null);
    denial = 0;
    await refresh();
    await flush(() => {});
    assert.equal(input()?.value, '');
  });
}

test('contributed shortcuts and widgets open the named view, and app actions require explicit confirmation', async t => {
  const view = { id: 'archive', title: 'Archive', layout: 'list', manageCommand: 'view' };
  const link = { id: 'recent', view: view.id, title: { en: 'Recent notes', zh: '最近笔记' } };
  const action = { id: 'sync', title: { en: 'Sync now', zh: '立即同步' }, confirm: { en: 'Sync notes?', zh: '同步笔记？' } };
  const instance = { instanceId: 'home', appId: 'notes', name: 'Notes', category: 'utility', enabled: true, state: 'running',
    views: [{ ...view, id: 'index' }, view], actionRevision: 'r1' };
  const initial = { ...makeOverview(), instanceMeta: [{ appId: 'notes', instanceId: 'home', widgets: [link] }] };
  const posts: unknown[] = [];
  const reads: string[] = [];
  const { root, document, clickElement, clickButton, navigate, refresh } = await mountShell(t, {
    initial,
    onFetch: (url, init) => {
      if (url === '/api/overview') return Response.json(initial);
      if (url === '/api/apps') return Response.json({
        daemonRunning: true, configHash: 'h1',
        templates: [{ id: 'notes', manifest: { contributes: { navigation: [link], actions: [action] } } }],
        instances: [instance, { ...instance, instanceId: 'off', enabled: false }],
      });
      if (url.startsWith('/api/apps/home/view/')) {
        reads.push(url);
        return Response.json({ instanceId: 'home', appId: 'notes', view, data: { items:
          ['<b>First</b>', 'Second', 'Third', 'Fourth'].map(title => ({ id: title, title })) } });
      }
      if (init?.method === 'POST') posts.push([url, JSON.parse(String(init.body))]);
      return Response.json({ ok: true, entries: [] });
    },
  });
  const shortcut = '#/apps/library/home:archive';
  const widget = root.querySelector('.app-widget')!;
  assert.match(widget.textContent!, /最近笔记/);
  assert.equal(widget.querySelector('b'), null);
  assert.equal(widget.querySelectorAll('.app-widget-row').length, 3);
  assert.equal(widget.querySelector('a')?.getAttribute('href'), shortcut);
  await refresh();
  assert.deepEqual(reads, ['/api/apps/home/view/archive?limit=3']);
  await navigate('#/apps/library');
  assert.equal(root.querySelectorAll('.app-library > *').length, 1);
  assert.equal(root.querySelector('.app-library a')?.getAttribute('href'), shortcut);
  await navigate(shortcut);
  await t.waitFor(() => assert.equal(reads.at(-1), '/api/apps/home/view/archive?limit=50'));
  await navigate('#/apps');
  assert.equal(root.querySelectorAll('button.app-action').length, 1);
  await clickButton('立即同步');
  assert.match(document.querySelector('.confirm-choice')!.textContent!, /home.*同步笔记/);
  await clickElement(document.querySelector('.confirm-choice .ghost'), 'cancel');
  assert.deepEqual(posts, []);
  await clickButton('立即同步');
  await clickElement(document.querySelector('.confirm-choice .modal-foot .primary'), 'run action');
  assert.deepEqual(posts, [['/api/apps/home/actions/sync', { hash: 'h1', revision: 'r1' }]]);
});

test('offline contributed settings use the shared draft and preserve unrelated settings, instances and disabled state', async t => {
  const raw = { apps: { home: { app: 'notes', enabled: false, settings: { limit: 5, untouched: true } }, other: true } };
  const source = { appId: 'notes', instanceId: 'home', manifest: {
    traits: { multiInstance: true },
    configSchema: { type: 'object', properties: {
      limit: { type: 'integer', title: 'Daily limit' }, metadata: { type: 'object' }, untouched: { type: 'boolean' },
    } },
    contributes: { settings: [{ id: 'usage', title: { en: 'Note preferences', zh: '笔记偏好' }, fields: ['limit', 'metadata'] }] },
  } };
  const checked: unknown[] = [];
  const { root, document, flush, clickButton } = await mountShell(t, {
    initial: makeOverview({ daemon: { running: false, changed: [] } }),
    hash: '#/config/app-settings',
    onFetch: (url, init) => {
      if (url === '/api/config') return Response.json({ hash: 'h1', raw, effective: raw, appSettings: [source] });
      if (url === '/api/config/check') checked.push(JSON.parse(String(init?.body)).raw);
      return Response.json({ entries: [], valid: false, error: 'test' });
    },
  });
  const id = (field: string) => 'app-settings:home:usage-' + field;
  const edit = async (field: string, value: string) => flush(() => {
    const input = document.getElementById(id(field)) as HTMLInputElement;
    input.value = value;
    input.dispatchEvent(new window.Event('input'));
  });
  await t.waitFor(() => assert.ok(document.getElementById(id('limit'))));
  assert.equal(document.getElementById(id('limit'))!.closest('section[hidden]'), null);
  assert.equal(document.getElementById(id('untouched')), null);
  await edit('metadata', '{');
  assert.ok(root.querySelector('.savebar .primary[disabled]'));
  await clickButton('放弃');
  assert.equal((document.getElementById(id('metadata')) as HTMLTextAreaElement).value, '');
  await edit('limit', '17');
  await clickButton('检查并保存…');
  assert.deepEqual(checked, [{ apps: { home: { app: 'notes', enabled: false, settings: { limit: 17, untouched: true } }, other: true } }]);
});
