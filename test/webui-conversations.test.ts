import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { deferred } from './helpers.js';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { html } from '../src/webui/public/lib.js';
import { ConversationsPage } from '../src/webui/public/pages/conversations.js';
import { NowPage } from '../src/webui/public/pages/now.js';
import { Overview } from '../src/webui/public/pages/overview.js';

const live = { connected: true, status: {}, items: [] };
const overview = {
  config: { valid: true, hash: 'cfg' }, daemon: { running: true, changed: [] }, identityName: 'Fixture',
  forgetRevision: { dbId: 'db', forgetSeq: 0, lastForgetTraceId: 0 },
  status: { ready: true, paused: false }, activity: {}, counts: {},
  onboarding: { localChatInstalled: true, localChatInstances: [
    { instanceId: 'home', accountId: 'owner', enabled: true, defaultRoom: 'main' },
  ], configExists: true, personaExists: true, configValid: true, modelReady: true, hasEnabledChat: true, hasEvents: true },
};
const room = {
  key: 'opaque/a + b', conversationRef: 'local:owner:private:main', platform: 'local', accountId: 'owner',
  instanceId: 'home', roomId: 'main', chatType: 'private', pinned: true, readOnly: false,
  capabilities: { canSend: true, canUpload: true, canXray: true },
};
const other = {
  ...room, key: 'other', platform: 'other', instanceId: 'private_slot', conversationRef: 'other:owner:private:main',
  displayName: 'Other app', pinned: false, readOnly: true,
};
const list = { revision: 'r', platforms: [{ platform: 'local', label: 'Local' }, { platform: 'other', label: 'Other app' }], items: [room, other] };
const message = { id: 'same', at: 1000, speakerRole: 'resident', text: 'First' };
const history = { revision: 'r', conversation: room, items: [message], hasMore: true, nextBefore: 'older/page' };
const messagesPath = '/api/conversations/opaque%2Fa%20%2B%20b/messages?limit=40&revision=r';

function mount(t: TestContext, fetch: (path: string, init: RequestInit) => Response | Promise<Response>) {
  const { window, document } = parseHTML('<html><body><main></main></body></html>');
  const root = document.querySelector('main')!;
  const globals = { window, document, addEventListener() {}, removeEventListener() {} };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  t.mock.method(globalThis, 'fetch', fetch);
  t.after(() => {
    render(null, root);
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const show = async (node: ReturnType<typeof html>) => {
    await act(() => render(node, root));
    await act(() => setImmediate());
    await act(() => setImmediate());
  };
  const chat = (state = overview, snapshot: unknown = live, stale = false) =>
    show(html`<${ConversationsPage} overview=${state} live=${snapshot} stale=${stale} />`);
  const click = async (selector: string) => {
    const element = root.querySelector<HTMLElement>(selector);
    assert.ok(element, selector);
    await act(async () => { element.click(); await setImmediate(); });
    await act(() => setImmediate());
  };
  const type = (value: string) => act(() => {
    const input = root.querySelector<HTMLTextAreaElement>('.thread-dock textarea')!;
    input.value = value;
    input.dispatchEvent(new window.Event('input'));
  });
  return { root, show, chat, click, window, type };
}

test('conversation, X-Ray and feed distinguish the turn limit from explicit silence and model waits', async t => {
  const { chat, root, click, show } = mount(t, path => Response.json(path.startsWith('/api/conversations?') ? list : history));
  const incoming = { id: 'e:1', type: 'environment', eventKind: 'message', at: 1100, source: room.conversationRef, state: 'processed' };
  const snapshot = (outcome: string) => ({ ...live, items: [
    incoming,
    { id: 'run:a', runId: 'a', at: 1200, type: 'run', eventIds: [incoming.id], state: 'done', actionCount: 0, outcome },
    { id: 'trace:1', type: 'system', at: 1300, title: 'thought_xray', text: JSON.stringify({ runId: 'a', stage: 'settled', outcome }) },
  ] });
  await chat(overview, snapshot('turn_limit'));
  await click('.local-chat-xray-toggle');
  const check = (selector: string) => {
    const node = root.querySelector(selector)!;
    assert.match(node.textContent!, /Turn limit reached without a reply/);
    assert.doesNotMatch(node.textContent!, /Chose|silence/i);
    assert.ok(node.querySelector('a[href="#/config/limits"]'));
  };
  check('.local-chat-status');
  check('.thought-xray-card');
  await chat(overview, snapshot('silent'));
  assert.match(root.querySelector('.local-chat-status')!.textContent!, /Chose not to reply/);
  assert.match(root.querySelector('.thought-xray-card')!.textContent!, /Chose silence/);
  await chat(overview, { ...live, status: { health: { state: 'budget_exhausted', since: 10, resumesAt: 20, category: null, quarantined: 0 } } });
  assert.match(root.querySelector('.local-chat-status.tone-warn')!.textContent!, /Daily limit reached/);
  await show(html`<${Overview} overview=${overview} live=${snapshot('turn_limit')} subtab="logs" />`);
  check('.reply-status-strip');
  check('.feed-mark.warn');
});

test('private chat labels show the peer and only distinguish accounts on a multi-account platform', async t => {
  const qq = {
    ...other, key: 'qq', platform: 'qq', instanceId: 'qq_main', accountId: '12345', accountAlias: '12345',
    conversationRef: 'qq:12345:private:123456789', roomId: '123456789', displayName: '小满',
  };
  const unnamed = { ...qq, key: 'unknown', roomId: '123459876', fallbackName: 'QQ ••••9876', conversationRef: 'qq:12345:private:123459876', displayName: null };
  const platforms = [...list.platforms, { platform: 'qq', label: 'QQ' }];
  const items = [room, qq, unnamed, { ...other, accountNumber: 2 }];
  const { chat, root, click } = mount(t, path => Response.json(path.startsWith('/api/conversations?')
    ? { ...list, platforms, items } : { ...history, conversation: path.includes('/qq/') ? qq : room }));
  await chat();
  const rows = root.querySelectorAll('.conversation-row');
  assert.equal(rows[1]!.querySelector('strong')?.textContent, '小满');
  assert.equal(rows[1]!.querySelector('small')?.textContent, 'QQ · Private');
  assert.equal(rows[2]!.querySelector('strong')?.textContent, 'QQ ••••9876');
  assert.equal(rows[3]!.querySelector('small')?.textContent, 'Other app · Account 2 · Private');
  await click('.conversation-row:nth-child(2)');
  assert.equal(root.querySelector('.thread-head h2')?.textContent, '小满');
  assert.equal(root.querySelector('.thread-head small')?.textContent, 'QQ · Private');
});

for (const changed of [false, true]) {
  test('refreshing an expired history cursor ' + (changed ? 'clears drafts on a changed binding' : 'keeps the draft for the same room'), async t => {
    let revision = list.revision;
    const { chat, root, type, click } = mount(t, path => {
      if (path.includes('before=')) {
        if (changed) revision = 'replacement';
        return Response.json({ code: 'revision_mismatch' }, { status: 409 });
      }
      return Response.json({ ...(path.startsWith('/api/conversations?') ? list : history), revision });
    });
    await chat();
    await type('Still writing');
    await click('.thread-more');
    await act(() => setImmediate()); // Refresh the thread after the directory reload.
    assert.equal(root.querySelector<HTMLTextAreaElement>('.thread-dock textarea')?.value, changed ? '' : 'Still writing');
  });
}

test('a transient poll failure retires the previous reads and composer until both new reads confirm the draft target', async t => {
  const stale = deferred<Response>(), directory = deferred<Response>(), thread = deferred<Response>();
  let loading = false;
  const writes: string[] = [];
  const { chat, root, window, type, click } = mount(t, (path, init) => {
    if (init.method === 'POST') writes.push(path);
    if (path.includes('before=')) return stale.promise;
    if (path.startsWith('/api/conversations?')) return loading ? directory.promise : Response.json(list);
    return loading ? thread.promise : Response.json(history);
  });
  await chat();
  await type('Waiting');
  const old = root.querySelector('form.local-chat-composer')!;
  await click('.thread-more');
  await chat(overview, live, true);
  assert.equal(root.querySelector('.thread-stream, .conversation-row, .thread-dock'), null);
  loading = true;
  await chat();
  await act(async () => {
    stale.resolve(Response.json({ ...history, items: [{ ...message, text: 'Old response' }] }));
    old.dispatchEvent(new window.Event('submit', { cancelable: true }));
    await setImmediate();
  });
  assert.equal(root.querySelector('.thread-dock'), null);
  await act(async () => { directory.resolve(Response.json(list)); await setImmediate(); });
  assert.ok(root.querySelector('.conversation-row'));
  assert.equal(root.querySelector('.thread-dock'), null);
  await act(async () => { thread.resolve(Response.json(history)); await setImmediate(); });
  assert.equal(root.querySelector<HTMLTextAreaElement>('.thread-dock textarea')?.value, 'Waiting');
  assert.doesNotMatch(root.textContent!, /Old response/);
  assert.deepEqual(writes, []);
});

for (const cause of ['database', 'forget', 'config', 'live forget', 'directory revision', 'account', 'room', 'instance', 'revocation']) {
  test('a draft cannot cross ' + cause + ' while the overview is stale', async t => {
    const target = { ...room };
    let revision = 'r';
    const { root, chat, type } = mount(t, path => Response.json(path.startsWith('/api/conversations?')
      ? { ...list, items: [target], revision } : { ...history, conversation: target, revision }));
    await chat();
    await type('Prior binding');
    const next = structuredClone(overview);
    const instance = next.onboarding.localChatInstances[0]!;
    await chat(overview, live, true);
    if (cause === 'database') next.forgetRevision.dbId = 'replaced';
    if (cause === 'forget') next.forgetRevision.forgetSeq++;
    if (cause === 'config') next.config.hash = 'new';
    if (cause === 'live forget') await chat(overview, { ...live, items: [
      { type: 'system', title: 'memory_forgotten', id: 'trace:71' },
    ] }, true);
    if (cause === 'directory revision') revision = 'restored';
    if (cause === 'account') instance.accountId = target.accountId = 'new';
    if (cause === 'room') instance.defaultRoom = target.roomId = 'new';
    if (cause === 'instance') instance.instanceId = target.instanceId = 'new';
    if (cause === 'revocation') {
      target.readOnly = true;
      await chat();
      assert.equal(root.querySelector('.thread-dock'), null);
      target.readOnly = false;
    }
    // Even a reused opaque key must never route drafts across bindings.
    target.conversationRef = 'local:' + target.accountId + ':private:' + target.roomId;
    await chat(next);
    assert.equal(root.querySelector<HTMLTextAreaElement>('.thread-dock textarea')?.value, '');
    assert.doesNotMatch(root.textContent!, /Prior binding/);
  });
}

test('a late matching receipt clears only the dispatched draft even if the poll recovers first', async t => {
  const receipt = deferred<Response>();
  const writes: string[] = [];
  const { chat, root, window, type } = mount(t, (path, init) => {
    if (init.method === 'POST') { writes.push(path); return receipt.promise; }
    return Response.json(path.startsWith('/api/conversations?') ? list : history);
  });
  await chat();
  await type('Send once');
  await act(async () => {
    root.querySelector('.local-chat-composer')!.dispatchEvent(new window.Event('submit', { cancelable: true }));
    await setImmediate();
  });
  await chat(overview, live, true);
  await chat();
  assert.equal(root.querySelector('.thread-dock'), null);
  await act(async () => {
    receipt.resolve(Response.json({ ok: true, messageId: 'm1', conversation: room.conversationRef,
      roomType: 'private', roomId: room.roomId }));
    await setImmediate();
  });
  assert.equal(root.querySelector<HTMLTextAreaElement>('textarea')?.value, '');
  assert.deepEqual(writes, ['/api/apps/home/local-chat']);
});

test('conversation keys stay opaque, a mismatched response cannot open a composer or expose history, and a new app is read-only', async t => {
  const paths: string[] = [];
  const { chat, root, click } = mount(t, (url, init) => {
    assert.equal(init.method, 'GET');
    paths.push(url);
    if (url.startsWith('/api/conversations?')) return Response.json(list);
    if (url === messagesPath) return Response.json({ ...history, conversation: { ...room, accountId: 'different' } });
    return Response.json({ ...history, conversation: other, items: [
      { ...message, text: 'Remote only', delivery: { status: 'success', needsVerification: true, actionId: 'a-hidden' } },
    ] });
  });
  await chat();
  assert.deepEqual(paths, ['/api/conversations?platform=all&type=all&limit=40', messagesPath]);
  assert.ok(root.querySelector('[role=alert]'), root.textContent!);
  assert.doesNotMatch(root.textContent!, /First|opaque|private_slot/);
  assert.equal(root.querySelector('.local-chat-composer'), null);
  await click('.conversation-row:nth-child(2)');
  assert.match(root.textContent!, /Remote only.*Needs verification.*Check receipts.*Read only/s);
  assert.doesNotMatch(root.textContent!, /Receipt recorded|a-hidden|Delivered|Technical details/);
  assert.equal(root.querySelector('.local-chat-composer, .local-chat-xray-toggle'), null);
});

for (const cause of ['forget', 'database', 'config', 'live']) {
  test('late history and cursors are discarded across ' + cause, async t => {
    let replaced = false;
    const gate = deferred<Response>();
    const paths: string[] = [];
    const { chat, root, click } = mount(t, path => {
      paths.push(path);
      if (path.startsWith('/api/conversations?')) return Response.json(list);
      if (path.includes('before=')) return gate.promise;
      return Response.json(replaced ? { ...history, items: [{ ...message, text: 'New scope' }], hasMore: false } : history);
    });
    await chat();
    assert.match(root.textContent!, /First/);
    await click('.thread-more');
    assert.equal(paths.at(-1), messagesPath + '&before=older%2Fpage');
    replaced = true;
    const next = structuredClone(overview);
    if (cause === 'forget') next.forgetRevision.forgetSeq++;
    if (cause === 'database') next.forgetRevision.dbId = 'replacement';
    if (cause === 'config') next.config.hash = 'config-2';
    await chat(next, cause === 'live' ? { ...live, items: [{ id: 'trace:7', type: 'system', title: 'memory_forgotten' }] } : live);
    await act(async () => {
      gate.resolve(Response.json({ ...history, items: [{ ...message, id: 'late', text: 'Stale result' }], hasMore: false }));
      await setImmediate();
    });
    assert.match(root.textContent!, /New scope/);
    assert.doesNotMatch(root.textContent!, /First|Stale result|Earlier messages/);
    assert.equal(paths.filter(path => path.includes('before=')).length, 1);
  });
}

test('a new group uses the selected local account and opens only its returned key, even with matching names', async t => {
  const second = { instanceId: 'studio', accountId: 'work', enabled: true, defaultRoom: 'main' };
  const group = { ...room, ...second, key: 'new-key', roomId: 'club', displayName: 'Book club', pinned: false,
    chatType: 'group', conversationRef: 'local:work:group:club' };
  const writes: unknown[] = [];
  let created = false;
  const { chat, root, window, click } = mount(t, (path, options) => {
    if (options.method === 'POST') {
      writes.push([path, JSON.parse(String(options.body))]);
      created = true;
      return Response.json({ key: group.key });
    }
    if (path.startsWith('/api/conversations?')) return Response.json(created
      ? { ...list, items: [room, { ...other, displayName: group.displayName }, group] } : list);
    if (path.startsWith('/api/conversations/new-key/messages')) return Response.json({ revision: 'r', conversation: group, items: [] });
    return Response.json(history);
  });
  const setup = { ...overview.onboarding, localChatInstances: [...overview.onboarding.localChatInstances, second] };
  await chat({ ...overview, onboarding: setup });
  await click('.new-group-toggle');
  const form = root.querySelector('form.new-local-group')!;
  await act(() => {
    const account = form.querySelector('select')!;
    account.options[1]!.selected = true;
    account.dispatchEvent(new window.Event('change'));
    const title = form.querySelector('input')!;
    title.value = '  Book club  ';
    title.dispatchEvent(new window.Event('input'));
  });
  await act(async () => {
    for (let i = 0; i < 2; i++) form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    await setImmediate();
  });
  await act(() => setImmediate());
  assert.deepEqual(writes, [['/api/apps/studio/local-chat/groups', { accountId: 'work', title: 'Book club' }]]);
  assert.equal(root.querySelector('.thread-head h2')?.textContent, group.displayName);
  await act(() => setImmediate());
  assert.ok(root.querySelector('.thread-dock .local-chat-speakers'));
  assert.equal(root.querySelector('.local-chat-modal, .new-local-group'), null);
});

test('the legacy Local Chat fallback is offered only when the directory API is absent', async t => {
  let available = false;
  const { chat, root, click } = mount(t, path => !available || !path.startsWith('/api/conversations?')
    ? Response.json({ error: 'do not disclose' }, { status: 404 }) : Response.json(list));
  await chat();
  assert.match(root.textContent!, /Open Local Chat/);
  available = true;
  await click('.read-notice button');
  assert.doesNotMatch(root.textContent!, /Open Local Chat|do not disclose/);
  assert.equal(root.querySelector('.conversation-row, .thread-dock'), null);
});

test('Now orders plans by profile date, preserves tied commitments and hides outdated private state', async t => {
  const { root, show, click } = mount(t, () => Response.json({ revision: 'r', items: [] }));
  const midnight = Date.parse('2027-01-01T00:00:00+08:00');
  t.mock.timers.enable({ apis: ['Date'], now: midnight - 120000 });
  const status = {
    ...overview.status, lifeEnabled: true, activity: 'Earlier activity',
    wakes: [
      { id: 'rest', dueAt: midnight + 90000, title: 'Listen later', kind: 'life', rest: true, status: 'pending' },
      { id: 'dropped', dueAt: midnight - 30000, title: 'Removed', kind: 'life', status: 'cancelled' },
      { id: '1', dueAt: midnight, title: 'First promise', kind: 'commitment', status: 'pending' },
      { id: '2', dueAt: midnight, title: 'Second promise', kind: 'commitment', status: 'pending' },
      { id: '3', dueAt: midnight - 180000, title: 'Early plan', kind: 'life', status: 'queued' },
    ],
    pursuits: Array.from({ length: 4 }, (_, i) => ({
      id: i, title: 'Project ' + i, updatedAt: midnight - 600000, progress: 'Progress ' + i, fictional: i === 0,
    })),
  };
  const profile = { ...overview, timeZone: 'Asia/Shanghai', status, onboarding: { ...overview.onboarding, localChatInstalled: false } };
  const snapshot = { ...live, status: { activity: 'Current activity' } };
  const display = (extra: object = {}) => show(html`<${NowPage} overview=${profile} live=${snapshot} ...${extra} />`);
  await display();
  assert.match(root.textContent!, /Current activity/);
  assert.doesNotMatch(root.textContent!, /Earlier activity|Removed|Progress 3/);
  assert.deepEqual([...root.querySelectorAll('.now-plan time')].map(node => node.textContent), ['23:57', '00:00', '00:00', '00:01']);
  assert.match(root.querySelector('.now-upcoming')!.textContent!, /Queued.*Early plan.*Tomorrow.*2027-01-01.*First promise.*Second promise.*Rest/s);
  assert.ok(root.querySelector('.now-activity .now-pursuits ~ .tabs'));
  assert.match(root.querySelector('.now-project summary')!.textContent!, /Project 0.*Fiction/s);
  assert.ok(root.querySelector('.now-project a[href="#/chronicle/2026-12-31"]'));
  await click('.now-pursuits .now-more');
  assert.match(root.textContent!, /Progress 3/);
  await display({ stale: true });
  assert.doesNotMatch(root.textContent!, /Current activity|Early plan|promise|Project/);
  await display({ live: { ...snapshot, items: [{ type: 'system', id: 'trace:7', title: 'memory_forgotten' }] } });
  assert.doesNotMatch(root.textContent!, /Current activity|Early plan|promise|Project/);
  await display({ accessLost: true });
  assert.equal(root.querySelector('.now-page'), null);
  await show(html`<${Overview} overview=${profile} live=${snapshot} />`);
  assert.doesNotMatch(root.textContent!, /Current activity|Earlier activity|Early plan|promise|Project|All activity/);
  assert.ok(root.querySelector('#live-life'));
  assert.ok(root.querySelector('.overview-tools'));
});

test('only the verified life projection can populate either feed, including on errors and when chat dominates the live buffer', async t => {
  const paths: string[] = [];
  const item = { category: 'read', at: 900, id: 'record-1', title: 'Autonomous reading', provenance: { verified: true } };
  const { root, show, click } = mount(t, path => {
    paths.push(path);
    if (path.includes('before=')) return Response.json({ revision: 'r', items: [{ ...item, id: 'older', title: 'Earlier reading' }] });
    if (path.includes('category=create')) return Response.json({ revision: 'r', items: [
      { ...item, title: 'Commissioned drawing', category: 'create', provenance: { verified: false } },
    ] });
    if (path.includes('category=diary')) return Response.json({ error: 'private text' }, { status: 503 });
    return Response.json({ revision: 'r', items: [item], hasMore: true, nextBefore: 'cursor' });
  });
  const snapshot = { ...live, items: Array.from({ length: 300 }, (_, index) => ({
    id: 'e:' + index, type: 'environment', eventKind: 'message', at: index, text: 'Incoming chat',
  })) };
  await show(html`<${Overview} overview=${overview} live=${snapshot} />`);
  assert.deepEqual(paths, [], 'management does not read the life feed');
  assert.doesNotMatch(root.textContent!, /Autonomous reading|Incoming chat/);
  const profile = { ...overview, onboarding: { ...overview.onboarding, localChatInstalled: false } };
  const display = (tab: string) => show(html`<${NowPage} overview=${profile} live=${snapshot} subtab=${tab} />`);
  await display('recent');
  assert.match(root.textContent!, /Autonomous reading/);
  assert.equal(root.querySelector('.now-pursuits'), null);
  assert.doesNotMatch(root.textContent!, /Incoming chat|Recent actions/);
  await display('timeline');
  await click('.autonomous-feed button.ghost');
  assert.match(root.textContent!, /Autonomous reading.*Earlier reading/s);
  await click('.feed-filters button:nth-child(3)');
  assert.ok(root.querySelector('.read-notice[role=alert]'));
  await click('.feed-filters button:nth-child(4)');
  assert.doesNotMatch(root.textContent!, /Incoming chat|private text|Commissioned drawing|Earlier reading/);
  assert.deepEqual(paths, [
    '/api/life-feed?category=all&limit=4', '/api/life-feed?category=all&limit=30',
    '/api/life-feed?category=all&limit=30&before=cursor&revision=r',
    '/api/life-feed?category=create&limit=30', '/api/life-feed?category=diary&limit=30',
  ]);
});

for (const result of ['revoked', 'unconfirmed', 'wrong target']) {
  test('Local Chat verifies the selected room before sending and does not retry ' + result, async t => {
    const writes: string[] = [];
    let submitting = false;
    const { chat, root, window } = mount(t, (path, options) => {
      if (options.method === 'POST') {
        writes.push(path);
        return result === 'unconfirmed' ? Response.json({ ok: true }) : Response.json({
          ok: true, messageId: 'm-1', roomType: 'private', roomId: 'elsewhere', conversation: 'local:owner:private:elsewhere',
        });
      }
      if (path.startsWith('/api/conversations?')) return Response.json(list);
      if (submitting && result === 'revoked') return Response.json({}, { status: 403 });
      return Response.json(history);
    });
    await chat();
    const textarea = root.querySelector<HTMLTextAreaElement>('.thread-dock textarea')!;
    await act(() => {
      textarea.value = 'Draft';
      textarea.dispatchEvent(new window.Event('input'));
    });
    submitting = true;
    const form = root.querySelector('form.local-chat-composer')!;
    await act(async () => {
      for (let n = 0; n < 2; n++) form.dispatchEvent(new window.Event('submit', { cancelable: true }));
      await setImmediate();
    });
    if (result === 'revoked') {
      assert.deepEqual(writes, []);
      assert.equal(root.querySelector('.conversation-row, .thread-dock, .thread-stream'), null);
    } else {
      assert.deepEqual(writes, ['/api/apps/home/local-chat']);
      assert.equal(textarea.value, 'Draft');
      assert.match(root.textContent!, /Delivery is unconfirmed/);
    }
  });
}

test('private chats group one speaker until a day boundary or ten-minute gap, without folding receipt risks', async t => {
  const midnight = new Date(2026, 9, 20).getTime();
  const offsets = [-1000, 1000, 2000, 602000, 604000];
  const states = ['success', 'pending', 'failed', 'partial', 'unknown'];
  const items = offsets.map((n, i) => ({ ...message, at: midnight + n, id: 'id-' + i, delivery: { status: states[i] } }));
  const { chat, root } = mount(t, path => Response.json(path.startsWith('/api/conversations?') ? list : { ...history, items }));
  await chat();
  assert.equal(root.querySelectorAll('.thread-stamp').length, 3);
  assert.equal(root.querySelectorAll('.conversation-message.joined').length, 2);
  assert.equal(root.querySelectorAll('.conversation-message .conversation-face').length, 3);
  assert.equal(root.querySelectorAll('.message-author, .message-record time').length, 0);
  assert.equal(root.querySelectorAll('.message-record a').length, 2);
  assert.match(root.textContent!, /Sending….*Send failed.*Needs verification/s);
  for (const node of root.querySelectorAll('.conversation-message')) assert.match(node.getAttribute('aria-label')!, /Fixture.*2026/);
});

test('a peer with the resident name cannot change sides or inherit the resident identity', async t => {
  const remote = { ...other, readOnly: true };
  const items = ['peer', 'resident', 'peer', 'peer'].map((speakerRole, i) => ({
    ...message, at: 1000 + i, id: 'm-' + i, speakerRole, speakerName: 'Fixture', speakerRef: speakerRole === 'peer' ? 'other:user:42' : null,
  }));
  const { chat, root } = mount(t, path => Response.json(path.startsWith('/api/conversations?')
    ? { ...list, items: [remote] } : { ...history, conversation: remote, items }));
  await chat();
  const nodes = [...root.querySelectorAll('.conversation-message')];
  assert.deepEqual(nodes.map(node => node.classList.contains('mine')), [false, true, false, false]);
  assert.equal(root.querySelectorAll('.message-author').length, 4);
  assert.equal(nodes[1]!.querySelector('.message-author')?.textContent, 'Fixture');
  assert.equal(root.querySelector('.local-chat-composer'), null);
});

test('an unverified quoted send labels the local excerpt without marking the reply itself', async t => {
  const items = [
    { ...message, id: 'reply', speakerRole: 'peer', replyTo: { id: '88', text: 'Dinner tonight?', needsVerification: true } },
    { ...message, id: 'confirmed', replyTo: { id: '90', text: 'Seven works.' } },
  ];
  const { root, chat } = mount(t, path => Response.json(path.startsWith('/api/conversations?') ? list : { ...history, items }));
  await chat();
  const quotes = root.querySelectorAll('.message-quote');
  assert.equal(quotes.length, 2);
  assert.match(quotes[0]!.textContent!, /Dinner tonight\?/);
  assert.match(quotes[0]!.textContent!, /Delivery unconfirmed/);
  assert.doesNotMatch(quotes[1]!.textContent!, /Delivery unconfirmed/);
  assert.equal(root.querySelector('.message-record .verify'), null);
});

test('quotes, uploads, drawings and voice stay with the selected projection and close across a forget', async t => {
  const uuid = '12345678-1234-1234-1234-123456789abc';
  const incoming = '/api/apps/home/local-chat/media/' + uuid + '.png';
  const drawing = '/api/gallery/drawing%3A' + uuid + '/image?thumbnail=true';
  const voice = '/api/apps/home/local-chat/media/voice%3A' + uuid;
  const local = [
    { ...message, speakerRole: 'owner', media: [
      { kind: 'image', available: true, url: incoming },
      { kind: 'image', available: true, url: incoming.replace('home', 'other') },
      { kind: 'image', available: true, url: incoming + '?token=private-value' },
    ] },
    { ...message, id: 'out', delivery: { status: 'success' }, replyTo: { id: 'r', text: 'Earlier words', speakerName: 'Pat' },
      media: [{ kind: 'voice', available: true, url: voice }, { kind: 'drawing', available: true, url: drawing }] },
    { ...message, id: 'pending', delivery: { status: 'unknown' }, media: [{ kind: 'drawing', available: true, url: drawing }] },
  ];
  let forgotten = false;
  const { chat, root, click, window } = mount(t, path => {
    if (path.startsWith('/api/conversations?')) return Response.json(list);
    const remote = path.includes('/other/');
    return Response.json({ ...history, conversation: remote ? other : room, items: forgotten ? [] : remote
      ? [{ ...local[1], replyTo: { id: 'r', text: '' }, media: [
        ...local[1]!.media, { kind: 'image', available: true, url: 'https://example.invalid/secret' },
      ] }] : local });
  });
  await chat();
  assert.deepEqual([...root.querySelectorAll('.local-chat-media img')].map(el => el.getAttribute('src')), [incoming, drawing]);
  assert.equal(root.querySelector('audio')?.getAttribute('src'), voice);
  assert.doesNotMatch(root.innerHTML, /private-value|apps\/other\//);
  assert.match(root.textContent!, /PatEarlier words/);
  await click('.conversation-row:nth-child(2)');
  assert.equal(root.querySelector('audio, .local-chat-media img'), null);
  assert.doesNotMatch(root.innerHTML, /example.invalid|Earlier words/);
  assert.match(root.textContent!, /Quoted message unavailable/);
  await click('.conversation-row:first-child');
  await click('.local-chat-image');
  assert.ok(window.document.querySelector('.feed-lightbox img'));
  forgotten = true;
  await chat({ ...overview, forgetRevision: { ...overview.forgetRevision, forgetSeq: 1 } });
  assert.equal(window.document.querySelector('.feed-lightbox, audio, .local-chat-image, .message-quote'), null);
});

test('appending in an already paged room retains the reading window, order and unsent draft', async t => {
  let added = false;
  const { chat, root, click, window } = mount(t, path => {
    if (path.startsWith('/api/conversations?')) return Response.json(list);
    if (path.includes('before=')) return Response.json({ ...history, hasMore: false, nextBefore: null, items: [
      { ...message, id: 'previous', text: 'Earlier', at: 999 },
    ] });
    return Response.json({ ...history, items: added ? [message, { ...message, id: 'new', text: 'Later', at: 1001 }] : [message] });
  });
  await chat();
  const textarea = root.querySelector<HTMLTextAreaElement>('.thread-dock textarea')!;
  await act(() => { textarea.value = 'Not yet sent'; textarea.dispatchEvent(new window.Event('input')); });
  await click('.thread-more');
  added = true;
  await chat({ ...overview });
  assert.deepEqual([...root.querySelectorAll('.conversation-bubble')].map(el => el.textContent), ['Earlier', 'First', 'Later']);
  assert.equal(root.querySelector('.thread-more'), null);
  assert.equal(root.querySelector<HTMLTextAreaElement>('.thread-dock textarea')?.value, 'Not yet sent');
});

test('the conversation inspector drops its open memory on disconnect and never reopens it from a stale ID', async t => {
  const { chat, root, click, window } = mount(t, path => {
    if (path.startsWith('/api/conversations?')) return Response.json(list);
    if (path.startsWith('/api/memory/')) return Response.json({ sources: [],
      memory: { id: 'm1', kind: 'note', title: 'Private detail', content: 'Details' } });
    if (path.startsWith('/api/context/')) return Response.json({ available: false });
    return Response.json(history);
  });
  const trace = { type: 'system', title: 'thought_xray', id: 'trace:1',
    text: JSON.stringify({ stage: 'prepared', runId: 'r1', recalled: [{ id: 'm1', title: 'Private title' }] }) };
  await chat(overview, { ...live, items: [trace] });
  assert.equal(root.querySelector('#thought-xray'), null);
  const draft = root.querySelector<HTMLTextAreaElement>('.local-chat-composer textarea')!;
  await act(() => { draft.value = 'Unsent'; draft.dispatchEvent(new window.Event('input')); });
  await click('.local-chat-xray-toggle');
  await click('.thought-xray-recall button');
  assert.match(window.document.body.textContent!, /Private detail/);
  await chat(overview, { connected: false, items: [] });
  assert.doesNotMatch(window.document.body.textContent!, /Private title|Private detail/);
  await chat();
  assert.doesNotMatch(window.document.body.textContent!, /Private title|Private detail/);
  assert.equal(root.querySelector<HTMLTextAreaElement>('.local-chat-composer textarea')?.value, 'Unsent');
});

test('QQ group and private portraits, previews and fallbacks stay with the selected room', async t => {
  const qqRoom = (key: string, chatType: string, roomId: string) => ({
    ...other, key, platform: 'qq', accountId: '12345', instanceId: 'qq_main', chatType, roomId,
    conversationRef: 'qq:12345:' + chatType + ':' + roomId,
    avatarUrl: '/api/conversations/' + key + '/images/' + (chatType === 'group' ? 'avatar-group-id-' : 'avatar-user-id-') + roomId + '-' + 'a'.repeat(32),
  });
  const group = qqRoom('groupkey', 'group', '23456');
  const dm = qqRoom('privatekey', 'private', '34567');
  const peer = '/api/conversations/groupkey/images/avatar-user-id-34567-' + 'a'.repeat(32);
  const photo = '/api/conversations/groupkey/images/event-7-0-' + 'b'.repeat(32);
  const { chat, root, click, window } = mount(t, path => {
    if (path.startsWith('/api/conversations?')) return Response.json({ ...list, items: [group, dm] });
    const conversation = path.includes('groupkey') ? group : dm;
    return Response.json({ ...history, conversation, items: [{
      ...message, speakerRole: 'peer', speakerName: 'Lin', speakerRef: 'qq:user:34567',
      avatarUrl: conversation === group ? peer : dm.avatarUrl, text: '[image]', imageOnly: true,
      cards: conversation === group ? [
        { title: 'From the archive', imageUrl: photo.replace('event-', 'card-'), url: 'https://share.example.org/thread' },
        { title: 'Plain card', imageUrl: 'https://example.invalid/cover', url: 'javascript:alert(1)' },
      ] : [],
      replyTo: conversation === group ? { id: '-123', imageOnly: true, imageUrl: photo.replace('groupkey', 'otherkey') } : null,
      media: [photo, photo.replace('groupkey', 'otherkey'), 'https://example.invalid/image', photo + '?token=private']
        .map(url => ({ kind: 'image', url, available: true })),
    }] });
  });
  await chat();
  const sources = (selector: string) => [...root.querySelectorAll(selector)].map(el => el.getAttribute('src'));
  assert.deepEqual(sources('.conversation-row img'), [group.avatarUrl, dm.avatarUrl]);
  assert.deepEqual(sources('.thread-head img, .conversation-message .conversation-face img'), [group.avatarUrl, peer]);
  assert.deepEqual(sources('.local-chat-media img'), [photo]);
  assert.deepEqual(sources('.message-thumbnail'), [photo.replace('event-', 'card-')]);
  assert.equal(root.querySelectorAll('button.message-card').length, 1);
  assert.match(root.querySelector('.message-quote')!.textContent!, /\[Image\]/);
  await act(() => { root.querySelector('.message-thumbnail')!.dispatchEvent(new window.Event('error')); });
  assert.equal(root.querySelector('.message-thumbnail'), null);
  assert.match(root.querySelector('.message-card')!.textContent!, /From the archive/);
  assert.equal(root.querySelectorAll('.conversation-bubble').length, 0);
  assert.doesNotMatch(root.innerHTML, /example.invalid|otherkey|token=private/);
  await act(() => { root.querySelector('.conversation-message .conversation-face img')!.dispatchEvent(new window.Event('error')); });
  assert.equal(root.querySelector('.conversation-message .conversation-face')?.textContent?.trim(), 'L');
  await click('.local-chat-image');
  assert.equal(window.document.querySelector('.feed-lightbox img')?.getAttribute('src'), photo);
  await click('.conversation-row:nth-child(2)');
  assert.deepEqual(sources('.thread-head img, .conversation-message .conversation-face img'), [dm.avatarUrl, dm.avatarUrl]);
  assert.equal(root.querySelector('.message-quote, .message-card'), null);
  assert.equal(window.document.querySelector('.local-chat-media img, .feed-lightbox'), null);
});

test('a declared composer can send to its own account without Local Chat or optional capabilities', async t => {
  const target = { ...other, readOnly: false, pinned: true, capabilities: { canSend: true, canUpload: false, canXray: false } };
  const composer = { appId: 'letters', accountId: 'owner', instanceId: target.instanceId,
    platform: 'other', binding: 'checked-binding', view: 'mail', defaultRoom: 'main', defaultSenderName: 'Robin',
    groups: false, xray: false, imageUploads: false };
  const onboarding = { ...overview.onboarding, localChatInstalled: false, localChatInstances: [], composers: [composer] };
  const photo = '/api/conversations/other/images/event-7-0-' + 'a'.repeat(32);
  const media = [photo, photo.replace('/other/', '/wrong/')].map(url => ({ kind: 'image', url, available: true }));
  const writes: unknown[] = [];
  const { chat, root, window, type } = mount(t, (path, init) => {
    if (init.method === 'POST') {
      writes.push([path, JSON.parse(String(init.body))]);
      return Response.json({ ok: true, messageId: 'test', conversation: target.conversationRef, roomType: 'private', roomId: 'main' });
    }
    return Response.json(path.startsWith('/api/conversations?')
      ? { ...list, items: [target] } : { ...history, conversation: target, items: [{ ...message, media }] });
  });
  await chat({ ...overview, onboarding });
  assert.ok(root.querySelector('.thread-dock'));
  assert.deepEqual([...root.querySelectorAll('.local-chat-media img')].map(img => img.getAttribute('src')), [photo]);
  assert.ok(!root.querySelector('.local-chat-xray-toggle, .local-chat-attach-btn, .new-group-toggle'));
  await type('Hello');
  await act(async () => {
    root.querySelector('.local-chat-composer')!.dispatchEvent(new window.Event('submit', { cancelable: true }));
    await setImmediate();
  });
  assert.deepEqual(writes, [['/api/apps/private_slot/composer', {
    binding: 'checked-binding', roomId: 'main', roomType: 'private', text: 'Hello', senderName: 'Robin',
  }]]);
  assert.equal(root.querySelector<HTMLTextAreaElement>('textarea')?.value, '');
});

test('a composer owner can use a name that coincides with a sample speaker', async t => {
  const target = { ...other, readOnly: false, chatType: 'group', conversationRef: 'other:owner:group:main' };
  const composer = { appId: 'letters', accountId: 'owner', instanceId: target.instanceId,
    platform: 'other', binding: 'checked-binding', view: 'mail', defaultRoom: 'main', defaultSenderId: 'alice',
    groups: true, xray: false, imageUploads: false };
  const onboarding = { ...overview.onboarding, localChatInstalled: false, localChatInstances: [], composers: [composer] };
  const ids: string[] = [];
  const { chat, click, root, window, type } = mount(t, (path, init) => {
    if (init.method === 'POST') {
      ids.push(JSON.parse(String(init.body)).senderId);
      return Response.json({ ok: true, messageId: 'test', conversation: target.conversationRef, roomType: 'group', roomId: 'main' });
    }
    return Response.json(path.startsWith('/api/conversations?')
      ? { ...list, items: [target] } : { ...history, conversation: target });
  });
  await chat({ ...overview, onboarding });
  await click('.local-chat-speakers button:nth-child(3)');
  await type('From me');
  await act(async () => {
    root.querySelector('.local-chat-composer')!.dispatchEvent(new window.Event('submit', { cancelable: true }));
    await setImmediate();
  });
  assert.deepEqual(ids, ['alice']);
});
