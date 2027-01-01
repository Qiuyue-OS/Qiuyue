import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { api, html, setLang, time, Toasts } from '../../src/webui/public/lib.js';
import { AppViewModal } from '../../src/webui/public/pages/apps.js';
import { OPENING_LIFE_WAKES } from '../../src/domain.js';
import { wakeLabel } from '../../src/webui/public/feed-model.js';
import { runtimeState } from '../../src/webui/public/runtime-state.js';
import { Overview } from '../../src/webui/public/pages/overview.js';

const instance = {
  appId: 'local-chat', instanceId: 'local_main',
  views: [{ id: 'messages', title: 'Messages', layout: 'list' }],
  composer: { binding: 'desk-binding', platform: 'local', view: 'messages', groups: true, imageUploads: true, xray: true,
    defaultRoom: 'main', defaultSenderId: 'owner', defaultSenderName: '' },
};
const incoming = {
  id: 'e:1', type: 'environment', eventKind: 'message', source: 'local:default:private:main',
  state: 'processed', at: 100, text: 'hello',
};
const live = { connected: true, status: {}, items: [incoming] };
const overview = {
  configPath: "/profiles/Pat's test/$profile.json",
  config: { valid: true, hash: 'current-version' },
  daemon: { running: true, changed: [] }, activity: {}, status: {}, counts: {},
  onboarding: { configValid: true, configExists: true, personaExists: true, modelReady: true },
};

test('service controls distinguish a starting process, a disconnected feed and stale status', () => {
  const starting = { ...overview, status: { ready: false } };
  assert.equal(runtimeState(starting, live).ready, false);
  assert.equal(runtimeState(starting, live).label, 'Starting');
  assert.equal(runtimeState(starting, { ...live, connected: false }).liveNotice, null);

  const disconnected = { ...live, connected: false };
  const reconnecting = { ...live, connected: false, state: 'reconnecting', message: 'Page connection lost; reconnecting' };
  const connecting = { ...live, connected: false, state: 'connecting' };
  assert.equal(runtimeState(overview, disconnected).ready, false);
  assert.equal(runtimeState(overview, disconnected).label, 'Starting');
  assert.equal(runtimeState(overview, disconnected).liveNotice, null);
  assert.equal(runtimeState(overview, reconnecting).liveNotice?.label, 'Reconnecting');

  const online = { ...overview, status: { ready: true, paused: false } };
  const onlineDisconnected = runtimeState(online, disconnected);
  assert.equal(onlineDisconnected.ready, true, 'a verified command socket still works');
  assert.equal(onlineDisconnected.label, 'Running');
  assert.equal(onlineDisconnected.tone, 'ok');
  assert.equal(onlineDisconnected.detail, 'Running');
  assert.equal(onlineDisconnected.liveDisconnected, true);
  assert.equal(onlineDisconnected.liveNotice?.label, 'Live feed disconnected');

  assert.equal(runtimeState({ ...online, live: { connected: true, message: '' } }, connecting).liveNotice, null);
  assert.equal(runtimeState({ ...online, live: { connected: false, message: 'waiting for daemon' } }, connecting).liveNotice?.label, 'Live feed disconnected');

  const staleState = runtimeState(online, disconnected, true);
  assert.equal(staleState.ready, false);
  assert.equal(staleState.label, 'Status unavailable');
  assert.equal(staleState.liveNotice, null);

  const restarting = runtimeState({ ...online, job: { action: 'restart', state: 'running' } }, disconnected);
  assert.equal(restarting.ready, false);
  assert.equal(restarting.label, 'Restarting');
  assert.equal(restarting.liveNotice, null);

  const stopped = runtimeState({ ...online, daemon: { running: false, changed: [] } }, disconnected);
  assert.equal(stopped.ready, false);
  assert.equal(stopped.label, 'Stopped');
  assert.equal(stopped.liveNotice, null);

  assert.equal(runtimeState(online, { ...live, status: { paused: true } }).label, 'Paused');
  assert.equal(runtimeState(online, { ...live, status: { paused: true } }).liveNotice, null);

  const pausedOnline = { ...overview, status: { ready: true, paused: true } };
  const pausedDisconnected = runtimeState(pausedOnline, disconnected);
  assert.equal(pausedDisconnected.ready, true);
  assert.equal(pausedDisconnected.label, 'Paused');
  assert.equal(pausedDisconnected.tone, 'warn');
  assert.equal(pausedDisconnected.liveDisconnected, true);
  assert.equal(pausedDisconnected.liveNotice?.label, 'Live feed disconnected');
  assert.equal(runtimeState(pausedOnline, reconnecting).liveNotice?.label, 'Reconnecting');
});

test('opening instructions have display labels, while resident plans keep their wording', () => {
  for (const title of Object.values(OPENING_LIFE_WAKES)) assert.notEqual(wakeLabel(title), title);
  assert.equal(wakeLabel('Read an essay'), 'Read an essay');
});

function mount(t: TestContext) {
  const { window, document } = parseHTML('<html><body><main></main></body></html>');
  const mountNode = document.querySelector('main')!;
  const root = document.body;
  const globals = { document, window, addEventListener() {}, removeEventListener() {} };
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.assign(globalThis, globals);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => {
    render(null, mountNode);
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const show = async (page: ReturnType<typeof html>) => {
    await act(() => { render(html`<div>${page}<${Toasts} /></div>`, mountNode); });
    // Keep the first module load inside act so it flushes the view's effects.
    if (root.querySelector('.app-dialog-loader')) await act(async () => { await import('../../src/webui/public/pages/apps/view.js'); await setImmediate(); });
    await act(() => setImmediate());
  };
  const click = async (text: string) => {
    const button = [...root.querySelectorAll('button')].find(b => b.textContent?.trim() === text);
    assert.ok(button, `Expected button: ${text}`);
    await act(async () => { button.click(); await setImmediate(); });
  };
  return { root, show, click };
}

test('only management 401 reloads, upstream diagnostics and revision conflicts survive api()', async t => {
  let reloads = 0;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { reload: () => { reloads++; } } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'location', original);
    else Reflect.deleteProperty(globalThis, 'location');
  });
  const issue = { errorCategory: 'auth', category: 'auth', target: 'model', hint: { en: 'Key rejected', zh: '检查密钥' },
    billingMode: 'api', retryAt: null, quotaExceeded: false, safeDetail: 'safe', rawDetail: 'safe' };
  let status = 400, upstreamStatus = 401;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ...issue, upstreamStatus, status: 401, error: 'failed' }, { status }));
  for (upstreamStatus of [401, 403]) {
    await assert.rejects(api('/api/test/model'), { ...issue, upstreamStatus, status });
  }
  status = 409;
  await assert.rejects(api('/api/test/model'), { status });
  assert.equal(reloads, 0);
  status = 401;
  await assert.rejects(api('/api/test/model'), { status });
  assert.equal(reloads, 1);
});

test('overview separates today and projected costs, including zero, unpriced calls and unlimited calls', async t => {
  const { root, show } = mount(t);
  const budget = { currency: 'USD', modelCallsToday: 7, modelCallsPerDayLimit: 10, remainingCalls: 3,
    apiCostToday: 0, subscriptionEquivalentToday: 2, unpricedCallsToday: 1,
    projectedMonthlyCost: 12, projectedMonthlySubscriptionEquivalent: null };
  await show(html`<${Overview} overview=${{ ...overview, budget }} live=${live} />`);
  assert.match(root.querySelector('.overview-metrics strong')!.textContent!, /7.*3 left/);
  const cols = [...root.querySelectorAll('.today-costs > span')];
  assert.match(cols[0]!.textContent!, /API estimate today.*\$0.00.*\$12.00/);
  assert.match(cols[1]!.textContent!, /Subscriptions · API equivalent today.*\$2.00/);
  assert.ok(!cols[1]!.querySelector('small'));
  assert.match(root.querySelector('.today-costs')!.textContent!, /1 unpriced/);
  assert.deepEqual([...root.querySelectorAll('.overview-metrics a, .today-costs a')].map(a => a.getAttribute('href')), [
    '#/analytics/trends/today', '#/overview/logs/actions', '#/workbench/health/tasks', '#/persona/prompt/context', '#/analytics/pricing/today',
  ]);
  assert.equal(root.querySelector('.service-meta a, .overview-tools a'), null);
  await show(html`<${Overview} overview=${{ ...overview, budget: { ...budget,
    modelCallsPerDayLimit: null, remainingCalls: null, apiCostToday: null } }} live=${live} />`);
  assert.match(root.querySelector('.overview-metrics')!.textContent!, /Unlimited/);
  assert.equal(root.querySelector('.today-costs strong')!.textContent, '—');
});

test('each runtime issue has one repair path, keeps details closed and clears after recovery', async t => {
  const { root, show } = mount(t);
  const failed = { ...live, status: { lastRun: { id: 'last', state: 'error', at: 100, summary: 'secret-action-id' } },
    items: [{ id: 'trace:123', type: 'system', title: 'thought_error', at: 95, state: 'error', text: 'secret-action-id' }] };
  for (const [category, path] of Object.entries({
    auth: 'models/credentials', quota_or_rate_limit: 'analytics', not_found: 'models/main',
    network: 'config/desktop', server_error: 'overview/logs', unknown: 'models/main',
  })) {
    const issue = { category, at: 95, source: 'thought_error', target: 'main', hint: { en: 'Repair me' }, safeDetail: 'detail for troubleshooting' };
    const state = { ...overview, desktop: { desktop: true }, runtimeErrors: [issue, issue] };
    await show(html`<${Overview} overview=${state} live=${failed} />`);
    assert.equal(root.querySelectorAll('.model-issue').length, 1);
    assert.ok(root.querySelector('.model-issue a[href="#/' + path + '"]'));
    assert.doesNotMatch(root.textContent!, /detail for troubleshooting|secret-action-id/);
    const details = root.querySelector<HTMLDetailsElement>('details.tech-details')!;
    await act(() => { details.open = true; details.dispatchEvent(new window.Event('toggle')); });
    assert.match(root.textContent!, /detail for troubleshooting/);
    const recovered = { ...live, status: { lastRun: { id: 'next', state: 'done', at: 110 } } };
    await show(html`<${Overview} overview=${state} live=${recovered} />`);
    assert.equal(root.querySelector('.model-issue'), null);
  }
});

test('overview shows each timed-out step, when it happened and the fallback before opening details', async t => {
  const { root, show } = mount(t);
  const at = new Date(2026, 11, 31, 21, 54, 39).getTime();
  const failure = { category: 'network', source: 'recall_error', target: 'recall', requestTimedOut: true,
    at, safeDetail: 'The operation was aborted due to timeout' };
  const automatic = { ...failure, stage: 'rerank', latencyMs: 3529,
    hint: { zh: '自动记忆重排超时，本轮已回退到向量召回。' } };
  const search = { ...failure, stage: 'search_rerank', hint: { zh: '记忆搜索重排超时，本次搜索已保留原排序。' } };
  const state = { ...overview, desktop: { desktop: true }, runtimeErrors: [automatic, automatic, search] };
  setLang('zh');
  try {
    await show(html`<${Overview} overview=${state} live=${live} />`);
    const steps = root.querySelectorAll('.attention-item .model-issue');
    assert.equal(steps.length, 2);
    assert.equal(root.querySelectorAll('.attention-item.bad').length, 0);
    assert.match(steps[0]!.textContent!, /自动记忆重排超时.*向量召回/);
    assert.ok(steps[0]!.textContent!.includes(time(at)));
    assert.match(steps[0]!.textContent!, /3529 毫秒/);
    assert.match(steps[1]!.textContent!, /记忆搜索重排超时.*原排序/);
    assert.doesNotMatch(steps[1]!.textContent!, /毫秒/);
    assert.doesNotMatch(root.textContent!, /检查代理|aborted due to timeout/);
    assert.ok(steps[0]!.querySelector('a[href="#/overview/logs"]'));
    const details = steps[0]!.querySelector('details')!;
    await act(() => { details.open = true; details.dispatchEvent(new window.Event('toggle')); });
    assert.match(steps[0]!.textContent!, /aborted due to timeout/);
  } finally { setLang('en'); }
});

test('an active model wait keeps the timeout explanation and an unrelated runtime error', async t => {
  const { root, show } = mount(t);
  const at = Date.now();
  const health = { state: 'retrying', category: 'network', since: at, resumesAt: at + 30_000, quarantined: 0 };
  const state = { ...overview, runtimeErrors: [
    { source: 'thought_error', target: 'main', category: 'network', at, requestTimedOut: true,
      hint: { en: 'Main model request timed out.' }, safeDetail: 'TimeoutError' },
    { source: 'runtime_error', target: 'runtime', category: 'network', at,
      hint: { en: 'Runtime operation failed.' }, safeDetail: 'fetch failed' },
  ] };
  await show(html`<${Overview} overview=${state} live=${{ ...live, status: { health } }} />`);
  const notices = root.querySelectorAll('.attention-item');
  assert.equal(notices.length, 2);
  assert.match(notices[0]!.textContent!, /Main model request timed out/);
  assert.match(notices[0]!.textContent!, /retrying at/);
  assert.match(notices[1]!.textContent!, /Runtime operation failed/);
  assert.ok(notices[1]!.querySelector('a[href="#/overview/logs"]'));
});

test('quick tools copy only the bundle, offer manual fallback and post one default backup', async t => {
  const { root, show, click } = mount(t);
  const calls: string[] = [];
  const bundle = { version: 'test', enabledAppIds: ['gallery'] };
  let denied = false, copied = '';
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: {
    async writeText(value: string) { if (denied) throw Error(); copied = value; },
  } } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else Reflect.deleteProperty(globalThis, 'navigator');
  });
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === '/api/life-feed?category=all&limit=4') return Response.json({ items: [], revision: 'r' });
    calls.push(init.method + ' ' + path + (init.body ?? ''));
    if (calls.length === 1 || calls.length === 5) return Response.json({ error: 'unavailable' }, { status: 503 });
    return Response.json(path === '/api/backup' ? { manifest: { createdAt: new Date().toISOString() } } : bundle);
  });
  await show(html`<${Overview} overview=${overview} live=${live} />`);
  assert.equal(calls.length, 0);
  const feedback = () => root.querySelector('.overview-tools [role=status]')!.textContent;
  await click('Copy redacted diagnostics');
  assert.match(feedback()!, /Try again/);
  await click('Copy redacted diagnostics');
  assert.equal(copied, JSON.stringify(bundle, null, 2));
  assert.match(feedback()!, /copied/);
  denied = true;
  await click('Copy redacted diagnostics');
  assert.equal(root.querySelector<HTMLTextAreaElement>('.overview-tools textarea[readonly]')!.value, copied);
  await click('Backup now');
  assert.match(feedback()!, /Backup created/);
  assert.equal(root.querySelector('.overview-tools a'), null);
  assert.deepEqual(calls, [...Array(3).fill('GET /api/diagnostics/bundle'), 'POST /api/backup{}']);
  await click('Backup now');
  assert.doesNotMatch(feedback()!, /Backup created/);
  assert.ok(root.querySelector('.overview-tools a[href="#/backups"]'));
  assert.equal(calls.length, 5, 'an unconfirmed backup must not be retried');
});

test('first-run commands target the active configuration and quote shell metacharacters', async t => {
  const { root, show } = mount(t);
  const empty = { ...overview, daemon: { running: false, changed: [] }, onboarding: { configExists: false } };
  await show(html`<${Overview} overview=${empty} live=${live} />`);
  const commands = [...root.querySelectorAll('.onboarding-cmd code')].map(node => node.textContent);
  const path = "'/profiles/Pat'\\''s test/$profile.json'";
  assert.deepEqual(commands, [`npm run dev -- init --config ${path}`, `npm run dev -- run --config ${path}`]);
});

test('a deferred first run shows a next step without a catalog error or a second step count', async t => {
  const { root, show, click } = mount(t);
  const incomplete = { ...overview,
    daemon: { running: false, changed: [] },
    desktop: { desktop: true },
    onboarding: { ...overview.onboarding, modelConfigured: false, modelReady: false, hasEnabledChat: true,
      modelProblem: 'The specified model is not in the Pi model catalog' },
  };
  let resumed = 0;
  await show(html`<${Overview} overview=${incomplete} live=${live} onSetup=${() => resumed++} />`);
  const message = root.querySelector('.onboarding-card')?.textContent ?? '';
  assert.doesNotMatch(message, /Pi model catalog|2 \/ 4/);
  await click('Hide');
  await click('Show setup');
  await click('Continue setup');
  assert.equal(resumed, 1);
});

test('a local chat HTTP success without an instance does not confirm installation', async t => {
  const { root, show, click } = mount(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  await show(html`<${Overview} overview=${overview} live=${live} />`);
  await click('Install & enable');
  assert.match(root.querySelector('.onboarding-card [role="alert"]')?.textContent ?? '', /confirm/);
  assert.equal(root.querySelector('.toast'), null);
});

test('overview surfaces missing credentials and leaves old receipts in diagnostics', async t => {
  const { root, show } = mount(t);
  const current = { ...overview,
    status: { actions: [{ id: 'a:7', kind: 'send', status: 'unknown', createdAt: Date.now() }] },
    context: { credentials: { problems: ['Missing example key'] } },
  };
  await show(html`<${Overview} overview=${current} live=${live} />`);
  assert.ok(root.querySelector('.attention-list a[href="#/models/credentials"]'));
  assert.equal(root.querySelector('.attention-list a[href="#/workbench/health"]'), null);
  assert.ok(!root.querySelector('.attention-list button'));
});

test('setup sends the displayed version and reports a failed reload even on HTTP 200', async t => {
  const { root, show, click } = mount(t);
  const requests: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push([url, JSON.parse(String(init.body))]);
    return Response.json({ instanceId: 'local_main', daemonRunning: true, reload: { status: 'failed', error: 'could not load package' } });
  });
  await show(html`<${Overview} overview=${overview} live=${live} />`);
  await click('Install & enable');
  assert.deepEqual(requests, [['/api/onboarding/local-chat', { hash: overview.config.hash }]]);
  assert.equal(root.querySelector('.toast.error')?.textContent, 'could not load package');
  assert.equal(root.querySelector('.toast.ok'), null);
});

test('local chat shows the restart requirement when hot reload cannot activate the instance', async t => {
  const { root, show, click } = mount(t);
  t.mock.method(globalThis, 'fetch', async (url: string) => url === '/api/apps/reload'
    ? Response.json({ status: 'restart_required', reason: 'Restart to activate' })
    : Response.json({ error: 'Unavailable' }, { status: 409 }));
  await show(html`<${AppViewModal} instance=${instance} overview=${overview} live=${live} />`);
  await click('Hot-reload');
  assert.equal(root.querySelector('.toast.info')?.textContent, 'Restart to activate');
  assert.equal(root.querySelector('.toast.ok'), null);
});

test('unrelated live status updates do not cancel a pending refresh of the chat history', async t => {
  const { root, show } = mount(t);
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    data: { items: ++reads === 1 ? [] : [{ id: 'reply', title: 'New reply', meta: 'outgoing · room:main' }] },
  }));
  const chat = (stream: unknown) => show(html`<${AppViewModal} instance=${instance} overview=${overview} live=${stream} />`);
  await chat(live);
  const replied = { ...live, items: [incoming, {
    id: 'a:1', type: 'action', source: incoming.source, actionKind: 'local_main__send_message', state: 'success', at: 120,
  }] };
  await chat(replied);
  t.mock.timers.tick(100);
  await chat({ ...replied, status: { pendingEvents: 0 } });
  await act(async () => { t.mock.timers.tick(300); await setImmediate(); });
  assert.equal(root.querySelector('.app-view-item-title')?.textContent, 'New reply');
  assert.equal(reads, 2);
});

test('local chat shows turn limits from the live run or a retained X-Ray without inferring a choice', async t => {
  const { root, show } = mount(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: { items: [] } }));
  const run = { type: 'run', runId: 'r', state: 'done', at: 120, actionCount: 0, eventIds: [incoming.id] };
  const traces = ['prepared', 'settled'].map(stage => ({
    type: 'system', title: 'thought_xray', text: JSON.stringify({ runId: 'r', stage, observationEventIds: [incoming.id], outcome: 'turn_limit' }),
  }));
  for (const items of [[{ ...run, outcome: 'turn_limit' }], traces, [run, ...traces]]) {
    await show(html`<${AppViewModal} instance=${instance} overview=${overview} live=${{ ...live, items: [incoming, ...items] }} />`);
    const status = root.querySelector('.local-chat-status')!;
    assert.equal(status.getAttribute('data-reply-kind'), 'turn_limit');
    assert.match(status.textContent!, /Turn limit reached/);
    assert.doesNotMatch(status.textContent!, /Chose/);
    assert.ok(status.querySelector('a[href="#/config/limits"]'));
  }
});

test('a chat send waits for the matching server event and stays acknowledged after eviction', async t => {
  const { root, show } = mount(t);
  const sent = { messageId: 'm-new', roomId: 'main', conversation: incoming.source };
  t.mock.method(globalThis, 'fetch', async (url: string) => url.endsWith('/composer')
    ? Response.json(sent)
    : Response.json({ data: { items: [] } }));
  const chat = (items: unknown[]) => show(html`<${AppViewModal} instance=${instance} overview=${overview} live=${{ ...live, items }} />`);
  const kind = () => root.querySelector('.local-chat-status')?.getAttribute('data-reply-kind');
  const old = { type: 'run', runId: 'old', eventIds: [incoming.id], at: 120, state: 'done', outcome: 'silent', actionCount: 0 };
  await chat([incoming, old]);
  assert.equal(kind(), 'silent');
  const field = root.querySelector<HTMLTextAreaElement>('.local-chat-composer textarea')!;
  const Event = field.ownerDocument.defaultView!.Event;
  await act(() => {
    field.value = 'hello again';
    field.dispatchEvent(new Event('input'));
  });
  await act(async () => {
    root.querySelector('form.local-chat-composer')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await setImmediate();
  });
  assert.equal(kind(), 'received');
  const message = { ...incoming, at: 200, id: 'e:2', messageId: sent.messageId };
  await chat([message, { ...old, at: 250, runId: 'new', eventIds: [message.id] }]);
  assert.equal(kind(), 'silent');
  await chat([]);
  assert.equal(kind(), 'idle');
});
test('switching Local Chat rooms restores only the draft for that room, and closing can be cancelled', async t => {
  const { root, show } = mount(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: { items: [], rooms: ['main', 'lounge'] } }));
  let closed = 0;
  await show(html`<${AppViewModal} instance=${instance} overview=${overview} live=${live} onClose=${() => { closed++; }} />`);
  const field = () => root.querySelector<HTMLTextAreaElement>('.local-chat-composer textarea')!;
  const select = async (name: string) => {
    await act(async () => {
      const room = [...root.querySelectorAll<HTMLButtonElement>('.local-chat-rooms .kind-pill')].find(b => b.textContent?.trim() === name)!;
      room.click();
      await setImmediate();
    });
    // The room list comes with each room's read.
    await act(() => setImmediate());
  };
  const type = async (value: string) => act(() => {
    field().value = value;
    field().dispatchEvent(new window.Event('input'));
  });
  await type('Draft for main');
  await select('lounge');
  assert.equal(field().value, '');
  await type('Draft for lounge');
  await select('main');
  assert.equal(field().value, 'Draft for main');
  await select('lounge');
  assert.equal(field().value, 'Draft for lounge');
  assert.equal(root.querySelector('.local-chat-modal .modal-foot'), null);
  await act(() => root.querySelector<HTMLButtonElement>('.local-chat-modal .modal-close-btn')!.click());
  assert.equal(closed, 0);
  await act(() => document.querySelector<HTMLButtonElement>('.confirm-choice .modal-foot .ghost')!.click());
  assert.equal(closed, 0);
  assert.equal(field().value, 'Draft for lounge');
});
