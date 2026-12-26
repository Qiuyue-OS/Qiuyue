import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { html, Toasts } from '../src/webui/public/lib.js';
import { AppViewModal } from '../src/webui/public/pages/apps.js';
import { OPENING_LIFE_WAKES } from '../src/domain.js';
import { wakeLabel } from '../src/webui/public/feed-model.js';
import { runtimeState } from '../src/webui/public/runtime-state.js';
import { Overview } from '../src/webui/public/pages/overview.js';

const instance = {
  appId: 'local-chat', instanceId: 'local_main',
  views: [{ id: 'messages', title: 'Messages', layout: 'list' }],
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
    await act(() => setImmediate());
  };
  const click = async (text: string) => {
    const button = [...root.querySelectorAll('button')].find(b => b.textContent?.trim() === text);
    assert.ok(button, `Expected button: ${text}`);
    await act(async () => { button.click(); await setImmediate(); });
  };
  return { root, show, click };
}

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

test('overview points to the fix and never offers to retry an unconfirmed action', async t => {
  const { root, show } = mount(t);
  const current = { ...overview,
    status: { actions: [{ id: 'a:7', kind: 'send', status: 'unknown', createdAt: Date.now() }] },
    context: { credentials: { problems: ['Missing example key'] } },
  };
  await show(html`<${Overview} overview=${current} live=${live} />`);
  assert.ok(root.querySelector('.attention-list a[href="#/models/credentials"]'));
  assert.ok(root.querySelector('.attention-list a[href="#/workbench/health"]'));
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

test('a chat send waits for the matching server event and stays acknowledged after eviction', async t => {
  const { root, show } = mount(t);
  const sent = { messageId: 'm-new', roomId: 'main', conversation: incoming.source };
  t.mock.method(globalThis, 'fetch', async (url: string) => url.endsWith('/local-chat')
    ? Response.json(sent)
    : Response.json({ data: { items: [] } }));
  const chat = (items: unknown[]) => show(html`<${AppViewModal} instance=${instance} overview=${overview} live=${{ ...live, items }} />`);
  const kind = () => root.querySelector('.local-chat-status')?.getAttribute('data-reply-kind');
  const old = { type: 'run', runId: 'old', eventIds: [incoming.id], at: 120, state: 'done', actionCount: 0 };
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
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: { items: [] } }));
  let closed = 0;
  await show(html`<${AppViewModal} instance=${instance} overview=${overview} live=${live} onClose=${() => { closed++; }} />`);
  const field = () => root.querySelector<HTMLTextAreaElement>('.local-chat-composer textarea')!;
  const select = async (name: string) => act(async () => {
    const room = [...root.querySelectorAll<HTMLButtonElement>('.local-chat-rooms .kind-pill')].find(b => b.textContent?.trim() === name)!;
    room.click();
    await setImmediate();
  });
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
