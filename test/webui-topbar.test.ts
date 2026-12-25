import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { html } from '../src/webui/public/lib.js';

type OverviewFixture = {
  lang: 'zh' | 'en';
  identityName: string;
  config: { valid: boolean; hash?: string };
  daemon: { running: boolean; changed: string[] };
  service: { unit?: string; ActiveState?: string } | null;
  activity: Record<string, unknown>;
  status?: Record<string, unknown>;
  busy?: string[];
  context?: { continues?: boolean; reasons?: string[] } | null;
  onboarding?: Record<string, unknown>;
  job?: Record<string, unknown> | null;
};

function makeOverview(overrides: Partial<OverviewFixture> = {}): OverviewFixture {
  return {
    lang: 'zh',
    identityName: '秋月',
    config: { valid: true, hash: 'h1' },
    daemon: { running: true, changed: ['config', 'persona'] },
    service: { unit: 'qiuyue.service', ActiveState: 'active' },
    activity: {},
    status: { ready: true, paused: false, lifeEnabled: true },
    busy: [],
    context: { continues: true },
    onboarding: { configValid: true, configExists: true, personaExists: true, modelReady: true, hasEnabledChat: true, hasEvents: true },
    job: null,
    ...overrides,
  };
}

async function mountShell(
  t: TestContext,
  {
    hash = '#/overview',
    initial = makeOverview(),
    onFetch,
  }: {
    hash?: string;
    initial?: OverviewFixture;
    onFetch?: (url: string, init?: RequestInit) => Response | Promise<Response>;
  } = {},
) {
  const { document, window } = parseHTML('<html><body><div id="mount"></div></body></html>');
  const root = document.getElementById('mount')!;
  const location = new URL(`http://localhost/${hash}`);
  const globals = {
    window,
    document,
    location,
    navigator: { language: initial.lang },
    EventSource: class { close() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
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
  const clickElement = async (el: Element | null, label: string) => {
    assert.ok(el, `Expected element: ${label}`);
    await act(async () => {
      (el as HTMLButtonElement).click();
      await setImmediate();
    });
    await act(() => setImmediate());
  };
  const clickButton = async (text: string) => {
    const button = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === text);
    await clickElement(button ?? null, `button "${text}"`);
  };
  return { document, root, location, clickElement, clickButton };
}

test('topbar removes the redundant sync-button while keeping nav-trigger and restart-badge styles', () => {
  const mainSrc = readFileSync(new URL('../src/webui/public/main.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../src/webui/public/style.css', import.meta.url), 'utf8');

  assert.doesNotMatch(mainSrc, /sync-button/);
  assert.doesNotMatch(css, /\.sync-button\b/);
  assert.match(css, /\.panel-identity\s+\.nav-trigger\b/);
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
