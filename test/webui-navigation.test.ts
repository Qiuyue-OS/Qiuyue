import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { api } from '../src/webui/public/lib.js';
import { groups, parseRoute } from '../src/webui/public/routes.js';

test('Now and Memory are daily pages, people stay within Memory, legacy links still resolve', () => {
  assert.deepEqual(groups.map(group => group.items.map(item => item.id)), [
    ['now', 'conversations', 'chronicle', 'gallery', 'memories', 'apps'],
    ['overview'],
    ['models', 'persona', 'config'],
    ['analytics', 'workbench', 'backups'],
  ]);
  const people = parseRoute('#/memories/people');
  assert.equal(people.entryId, 'memories');
  assert.equal(people.subtab, 'people');
  assert.deepEqual(parseRoute('#/config').sections.map(item => item.id), ['config']);
  assert.deepEqual(parseRoute('#/access'), parseRoute(''));
  assert.equal(parseRoute('#/devices').entryId, 'apps');
  assert.equal(parseRoute('#/devices').page?.group, 'daily');
  assert.equal(parseRoute('#/apps').page?.utilityHref, '#/apps/library');
  assert.deepEqual(parseRoute('#/library'), { ...parseRoute('#/apps/library'), replace: '#/apps/library' });
  assert.deepEqual(parseRoute('#/plugins/catalog'), { ...parseRoute('#/apps/catalog'), replace: '#/apps/catalog' });
  assert.deepEqual(parseRoute('#/devices').sections, []);
  assert.deepEqual(parseRoute('#/overview/timeline'), { ...parseRoute('#/now/timeline'), replace: '#/now/timeline' });
  assert.deepEqual(parseRoute('#/persona/development'), { ...parseRoute('#/memories/habits'), replace: '#/memories/habits' });
  assert.deepEqual(parseRoute('#/prompt'), parseRoute('#/persona/prompt'));
  assert.deepEqual(parseRoute('#/plugins/view:desk'), { ...parseRoute('#/apps/view:desk'), replace: '#/apps/view:desk' });
  assert.deepEqual(parseRoute('#/unknown'), parseRoute(''));
});

test('group participation is an Apps detail reachable by global and scoped links', () => {
  assert.deepEqual(parseRoute('#/apps').sections.map(item => item.id), ['apps']);
  for (const [path, platform, instance] of [
    ['#/participation', '', ''],
    ['#/participation/local', 'local', ''],
    ['#/participation/local/desk', 'local', 'desk'],
  ] as const) {
    const route = parseRoute(path);
    assert.ok(route.page);
    assert.equal(route.page.id, 'participation');
    assert.equal(route.entryId, 'apps');
    assert.equal(route.page.group, 'daily');
    assert.deepEqual(route.sections, []);
    assert.equal(route.replace, undefined);
    assert.equal(route.subtab, platform);
    assert.equal(route.detail, instance);
  }
});

test('a non-JSON 200 cannot confirm a write and a timed out request is never repeated', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response('<html>Offline</html>'));
  await assert.rejects(api('/api/control', { method: 'POST' }), /confirm|response/i);
  mock.mock.mockImplementation((_path: RequestInfo | URL, options?: RequestInit) => new Promise<Response>((_, reject) => {
    options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason));
  }));
  await assert.rejects(api('/api/control', { method: 'POST', timeout: 10 }), /confirm|check/i);
  assert.equal(mock.mock.callCount(), 2);
});

function mountShell(t: TestContext, hash = '') {
  const { document, window } = parseHTML('<html><body><div id="app"></div></body></html>');
  const root = document.getElementById('app')!;
  const redirects: string[] = [];
  const location = Object.assign(new URL('http://localhost/' + hash), {
    replace(path: string) { redirects.push(path); },
  });
  const globals = {
    window, document, location, history: { replaceState(_state: unknown, _title: string, hash: string) { location.hash = hash; } }, navigator: { language: 'en' },
    EventSource: class { close() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
  };
  const original = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  t.after(() => {
    render(null, root);
    for (const key of Object.keys(globals)) {
      if (original[key]) Object.defineProperty(globalThis, key, original[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  return { document, window, location, root, redirects };
}

test('the shell recovers from a failed boot, respects section links and ignores superseded polls', async t => {
  const { document, window, location, root } = mountShell(t, '#/persona/missing');
  let calls = 0;
  let resolveDelayed!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { resolveDelayed = resolve; });
  const ok = (identityName: string) => Response.json({
    lang: 'en', identityName, daemon: { running: false, changed: [] }, config: { valid: true }, activity: {},
  });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/overview') {
      switch (++calls) {
        case 1: case 5: return Response.json({ error: 'Service unavailable' }, { status: 503 });
        case 3: return delayed;
        default: return ok(calls === 2 ? 'Original' : 'Newest');
      }
    }
    if (url === '/api/persona') return Response.json({ path: 'persona.md', text: 'Hello' });
    if (url === '/api/prompt') return Response.json({ builtin: '{{persona}}' });
    if (url.startsWith('/api/history') || url === '/api/development') return Response.json([]);
    return Response.json({ items: [], entries: [] });
  });
  const flush = async (operation: () => void) => {
    await act(async () => { operation(); await setImmediate(); });
    await act(() => setImmediate());
  };
  const refresh = () => flush(() => document.dispatchEvent(new window.Event('visibilitychange')));
  await act(async () => { await import('../src/webui/public/main.js'); await setImmediate(); });
  await act(() => setImmediate());
  assert.match(root.textContent!, /Service unavailable/);
  const retry = root.querySelector('button');
  assert.ok(retry, 'initial API errors must provide retry');
  await flush(() => retry.click());
  const selected = () => root.querySelector('.tabs [aria-selected="true"]')?.textContent;
  assert.equal(selected(), 'Core persona', root.textContent!);
  await flush(() => root.querySelectorAll<HTMLButtonElement>('.tabs > button')[1]!.click());
  assert.equal(location.hash, '#/persona/prompt');
  // A fast Back goes to the same route the parent last rendered. Both
  // queued hashchange events can already see the restored location.
  location.hash = '#/persona/missing';
  await flush(() => window.dispatchEvent(new window.Event('hashchange')));
  assert.equal(selected(), 'Core persona', 'a pending tab click cannot outrun browser history');
  location.hash = '#/persona/prompt';
  await flush(() => window.dispatchEvent(new window.Event('hashchange')));
  assert.equal(selected(), 'Behavior');
  location.hash = '#/persona';
  await flush(() => window.dispatchEvent(new window.Event('hashchange')));
  assert.equal(selected(), 'Core persona');
  await refresh();
  await refresh();
  await flush(() => resolveDelayed(ok('Obsolete')));
  assert.match(root.textContent!, /Newest/);
  assert.doesNotMatch(root.textContent!, /Obsolete/);
  await refresh();
  assert.match(root.textContent!, /Service unavailable/);
  assert.equal(selected(), 'Core persona', 'poll failure must keep the page mounted');
  await refresh();
  assert.doesNotMatch(root.textContent!, /Service unavailable/);
});

const chatPath = '/api/apps/desk/view/messages?roomId=night+%26+day&limit=1';
const conversation = { instanceId: 'desk', appId: 'local-chat', view: { id: 'messages' }, data: { items: [] } };
const ready = {
  lang: 'en', identityName: 'Example', config: { valid: true }, daemon: { running: true, changed: [] },
  status: { ready: true }, desktop: { desktop: true }, activity: {}, counts: {},
  onboarding: {
    ready: true, configExists: true, configValid: true, modelReady: true, personaExists: true, hasEvents: true,
    hasEnabledChat: true, hasEnabledLocalChat: true, localChatInstalled: true,
    localChatInstances: [{ enabled: false, instanceId: 'unused' }, { enabled: true, instanceId: 'desk', defaultRoom: 'night & day' }],
    localChatViews: [{ id: 'messages' }],
  },
};

async function launchDesktop(t: TestContext, view: (signal: AbortSignal) => Response | Promise<Response>, starting = false) {
  const shell = mountShell(t);
  const calls: string[] = [];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    calls.push(init.method + ' ' + path);
    if (path === '/api/overview') {
      if (starting && calls.length === 1) return Response.json({ ...ready, status: { ready: false } });
      return Response.json(ready);
    }
    if (path === chatPath) return view(init.signal!);
    return Response.json({ items: [], entries: [] });
  });
  t.after(() => {
    assert.ok(calls.every(call => call.startsWith('GET ')), calls.join(', '));
    assert.equal(calls.filter(call => call.includes('/view/')).length, 1);
  });
  // Exercise a fresh module boot per launch, including the navigation listeners.
  await act(async () => { await import(`../src/webui/public/main.js?boot=${encodeURIComponent(t.name)}`); await setImmediate(); });
  await act(() => setImmediate());
  return { ...shell, calls };
}

test('desktop startup waits for a ready status then checks only the primary room before showing Now in place', async t => {
  const { calls, redirects, location, root } = await launchDesktop(t, () => Response.json(conversation), true);
  assert.deepEqual(calls, ['GET /api/overview']);
  assert.deepEqual(redirects, []);
  await act(async () => { t.mock.timers.tick(500); await setImmediate(); });
  assert.deepEqual(calls.slice(0, 3), ['GET /api/overview', 'GET /api/overview', 'GET ' + chatPath]);
  assert.deepEqual(redirects, []);
  assert.equal(location.hash, '#/now');
  assert.ok(root.querySelector('.now-page'), root.textContent!);
  assert.equal(root.querySelector('.side'), null);
  assert.equal(root.querySelector('.daily-nav [aria-current]')?.textContent, 'Now');
});

for (const [reason, view] of [
  ['unavailable', () => Response.json({ error: 'App failed to start' }, { status: 409 })],
  ['offline', () => { throw new TypeError('offline'); }],
  ['wrong instance', () => Response.json({ ...conversation, instanceId: 'unused' })],
  ['wrong App', () => Response.json({ ...conversation, appId: 'another-app' })],
  ['invalid response', () => Response.json({ ...conversation, data: {} })],
] as const) {
  test('desktop keeps the workbench after a Local Chat check fails (' + reason + ')', async t => {
    const { root, redirects } = await launchDesktop(t, view);
    assert.deepEqual(redirects, []);
    assert.ok(root.querySelector('.overview-head'), root.textContent!);
  });
}

test('a stalled Local Chat check falls back once without starting the service', async t => {
  const { root, redirects } = await launchDesktop(t, signal =>
    new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
  await act(async () => { t.mock.timers.tick(3_000); await setImmediate(); });
  assert.deepEqual(redirects, []);
  assert.ok(root.querySelector('.overview-head'), root.textContent!);
});

for (const event of ['hashchange', 'pagehide']) {
  test('a late Local Chat result cannot redirect after ' + event, async t => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    let request!: AbortSignal;
    const { location, root, window, redirects } = await launchDesktop(t, signal => {
      request = signal;
      return pending;
    });
    assert.equal(request.aborted, false);
    if (event === 'hashchange') location.hash = '#/overview';
    window.dispatchEvent(new window.Event(event));
    location.hash = '';
    assert.equal(request.aborted, true);
    await act(async () => { finish(Response.json(conversation)); await setImmediate(); });
    assert.deepEqual(redirects, []);
    assert.ok(root.querySelector('.overview-head'), root.textContent!);
  });
}
