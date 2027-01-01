import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { getLang, html, setLang } from '../../src/webui/public/lib.js';
import { LifeCompanion, wantsBackgroundUpdates } from '../../src/webui/public/chat/companion.js';

const message = (at: number, id = String(at), from = 'resident') =>
  ({ at, id, from, text: 'Do not publish this', media: [] });

function mount(t: TestContext, desktop = false) {
  const { document, window: dom } = parseHTML('<html><body><div id="private-chat"><div data-private-view><header></header></div></div></body></html>');
  const root = document.querySelector('header')!;
  const calls: [string, Record<string, unknown>][] = [];
  const chats: (string | undefined)[] = [];
  const banners: Banner[] = [];
  const existing = Object.getOwnPropertyDescriptors(globalThis);
  const previousLang = getLang();
  let small = false;
  let requests = 0;
  let focused = 0;
  class Banner {
    static permission = 'default';
    static async requestPermission() { requests++; return this.permission = 'granted'; }
    closed = false;
    onclick?: () => void;
    constructor(public title: string, public options: object) { banners.push(this); }
    close() { this.closed = true; }
  }
  const ipc = {
    async invoke(name: string, args: Record<string, unknown>) {
      calls.push([name, args]);
      if (name === 'life_companion') {
        if (typeof args.compact === 'boolean') small = args.compact;
        return small;
      }
      assert.equal(name, 'notify_private_message');
      return null;
    },
  };
  const window = Object.assign(new EventTarget(), {
    __TAURI_INTERNALS__: desktop ? ipc : undefined,
    location: { hash: '#/now' }, Notification: Banner, focus() { focused++; }, navigator: {},
  });
  const originalCreate = document.createElement.bind(document);
  t.mock.method(document, 'createElement', (tag: string) => {
    const element = originalCreate(tag);
    if (tag === 'dialog') Object.assign(element, {
      oncancel: null,
      showModal() { element.setAttribute('open', ''); },
      close() { element.removeAttribute('open'); },
    });
    return element;
  });
  Object.assign(document, { hidden: false, hasFocus: () => true });
  Object.assign(globalThis, { document, window, MutationObserver: dom.MutationObserver });
  t.after(() => {
    render(null, root);
    setLang(previousLang);
    for (const key of ['document', 'window', 'MutationObserver']) {
      if (existing[key]) Object.defineProperty(globalThis, key, existing[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const show = (props = {}) => act(async () => {
    const data = { operator: true, configured: true, revision: 'one', name: 'Secret', phase: 'thinking',
      messages: [message(10)], ...props };
    render(html`<${LifeCompanion} reading=${window.location.hash === '#/chat'} data=${data} openChat=${(id?: string) => chats.push(id)} />`, root);
    await setImmediate();
  });
  const element = (selector: string) => root.querySelector<HTMLButtonElement>(selector)!;
  const click = (selector: string) => act(async () => {
    assert.ok(element(selector), selector);
    element(selector).click();
    await setImmediate();
  });
  const enable = async () => { await click('.life-tool'); await click('[role=switch]'); };
  return { show, element, click, enable, window, dom, document, calls, chats, banners, Banner, ipc,
    requests: () => requests, focused: () => focused };
}

test('mini chat never presents main-window controls or requests native permissions', async t => {
  const { show, element, ipc, calls } = mount(t, true);
  Object.assign(ipc, { metadata: { currentWindow: { label: 'mini' } } });
  await show();
  assert.equal(element('.life-pin'), null);
  assert.equal(element('[aria-label="Desk companion and alerts"]'), null);
  assert.deepEqual(calls, []);
});

test('Mini Chat keeps the shell language when Life returns its default before setup', async t => {
  const { window, document, ipc, calls } = mount(t, true);
  Object.assign(ipc, { metadata: { currentWindow: { label: 'mini' } } });
  Object.assign(window, { __QIUYUE_MINI_LANGUAGE__: 'zh' });
  const root = document.getElementById('private-chat')!;
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { hash: '#/chat' } });
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/api/life') return Response.json({
      revision: 'before-setup', name: 'River', lang: 'en', phase: 'offline', operator: true,
      configured: false, messages: [], stories: [],
    });
    throw new TypeError('offline');
  });
  try {
    await act(async () => { await import('../../src/webui/public/chat/main.js'); await setImmediate(); });
    await act(() => setImmediate());
    assert.equal(document.documentElement.lang, 'zh-CN');
    assert.match(root.textContent!, /尚未设置本地对话/);
    assert.deepEqual(calls, []);
  } finally {
    render(null, root);
    if (previous) Object.defineProperty(globalThis, 'location', previous);
    else Reflect.deleteProperty(globalThis, 'location');
  }
});

test('only the desktop operator can change native window state, Escape and chat restore the full window', async t => {
  const { show, calls, chats, click, element, dom } = mount(t, true);
  await show({ operator: false });
  assert.equal(element('button'), null);
  assert.equal(calls.length, 0);
  await show();
  await click('.life-tool');
  await click('.life-pin');
  assert.ok(element('dialog[open]'));
  assert.equal(element('[role=status]').textContent, 'Thinking');
  assert.doesNotMatch(element('dialog').textContent!, /Do not publish/);
  setLang('zh');
  await show({ activity: 'drawing' });
  assert.equal(element('[role=status]').textContent, '正在画画');
  await show({ phase: 'paused', activity: 'drawing' });
  assert.equal(element('[role=status]').textContent, '已暂停运行');
  const cancel = new dom.Event('cancel', { cancelable: true });
  await act(async () => {
    element('dialog').dispatchEvent(cancel);
    await setImmediate();
  });
  assert.equal(cancel.defaultPrevented, true);
  assert.equal(element('dialog'), null);
  assert.deepEqual(chats, []);
  await click('.life-tool');
  await click('.life-pin');
  await click('.life-compact .life-cta');
  assert.deepEqual(chats, [undefined]);
  assert.deepEqual(calls.map(([, args]) => args.compact), [null, true, false, true, false]);
});

test('a lost resize response is read back once without repeating the command or opening chat behind a pinned window', async t => {
  const { show, element, ipc, calls, click, chats } = mount(t, true);
  const invoke = ipc.invoke;
  ipc.invoke = async (name, args) => {
    if (args.compact === false) { calls.push([name, args]); throw new Error('no restore'); }
    const actual = await invoke(name, args);
    if (args.compact === true) throw new Error('lost reply');
    return actual;
  };
  await show();
  await click('.life-tool');
  await click('.life-pin');
  await click('.life-compact .life-cta');
  assert.ok(element('dialog[open] [role=alert]'));
  assert.deepEqual(chats, []);
  assert.deepEqual(calls.map(([, args]) => args.compact), [null, true, null, false, null]);
});

test('the compact dialog releases modal focus for the reconnect screen and returns after a fresh read', async t => {
  const { show, element, click, document } = mount(t, true);
  await show();
  await click('.life-tool');
  await click('.life-pin');
  const view = document.querySelector<HTMLElement>('[data-private-view]')!;
  view.hidden = true;
  await setImmediate();
  assert.ok(element('dialog'));
  assert.equal(element('dialog[open]'), null);
  view.hidden = false;
  await setImmediate();
  assert.ok(element('dialog[open]'));
});

test('private alerts survive an unrelated config edit but stop on a change of conversation', async t => {
  const { show, enable } = mount(t, true);
  await show({ viewKey: 'room' });
  await enable();
  await show({ viewKey: 'room', revision: 'another-config' });
  assert.equal(wantsBackgroundUpdates(), true);
  await show({ viewKey: 'other', revision: 'another-config' });
  assert.equal(wantsBackgroundUpdates(), false);
});

test('desktop notifications are opt-in, private, deduplicated and never consume groups or stories', async t => {
  const { show, window, enable, click, calls, chats, document, requests } = mount(t, true);
  await show();
  await show({ messages: [message(11)] });
  assert.equal(wantsBackgroundUpdates(), false);
  await enable();
  assert.equal(wantsBackgroundUpdates(), true);
  assert.equal(requests(), 0);
  Object.assign(document, { hidden: true });
  await show({ messages: [message(11), message(12, 'self', 'me'), { ...message(13), roomType: 'group' }],
    stories: [{ entries: [message(21)] }] });
  assert.equal(calls.length, 1);
  await show({ messages: [message(13), message(14)] });
  await show({ messages: [] });
  await show({ messages: [message(11), message(13), message(14)] });
  await show({ messages: [message(14), message(14, 'tie')] });
  await show({ messages: [message(14, 'tie')] });
  assert.deepEqual(calls.slice(1), Array(2).fill(['notify_private_message', { zh: false }]));
  await click('.life-pin');
  await act(async () => {
    window.dispatchEvent(new Event('qiuyue:private-alert'));
    await setImmediate();
  });
  assert.deepEqual(chats, [undefined]);
  assert.equal(calls.at(-1)?.[1].compact, false);
  await show({ revision: 'different', messages: [message(1000)] });
  assert.equal(wantsBackgroundUpdates(), false);
  window.dispatchEvent(new Event('qiuyue:private-alert'));
  assert.deepEqual(chats, [undefined]);
});

test('browser consent never replays messages received before permission or while reading chat', async t => {
  const { show, window, click, element, document, chats, requests, banners, Banner, focused } = mount(t);
  let approve!: () => void;
  Banner.requestPermission = () => new Promise(resolve => { approve = () => resolve(Banner.permission = 'granted'); });
  await show({ operator: false });
  await click('.life-tool');
  assert.equal(element('.life-pin'), null);
  await click('.life-alert-row > span');
  assert.equal(element('[role=switch]').getAttribute('aria-label'), 'Private message alerts');
  assert.equal(element('[role=switch]').getAttribute('aria-checked'), 'false');
  assert.equal(requests(), 0);
  await click('[role=switch]');
  await show({ messages: [message(11)] });
  await act(async () => { approve(); await setImmediate(); });
  assert.equal(wantsBackgroundUpdates(), true);
  window.location.hash = '#/chat';
  await show({ messages: [message(11), message(12)] });
  Object.assign(document, { hidden: true });
  await show({ messages: [message(11), message(12)] });
  assert.equal(banners.length, 0);
  await show({ messages: [message(12), message(13, 'private:/#id')] });
  assert.equal(banners.length, 1);
  const banner = banners[0]!;
  assert.equal(banner.title, 'Qiuyue OS');
  assert.deepEqual(banner.options, { body: 'New private message', tag: 'qiuyue-life', renotify: false });
  await act(() => { banner.onclick!(); });
  assert.equal(focused(), 1);
  assert.deepEqual(chats, ['private:/#id']);
  assert.equal(banner.closed, true);
  await click('.life-tool');
  await click('[role=switch]');
  await show({ messages: [message(14)] });
  assert.equal(banners.length, 1);
  assert.equal(wantsBackgroundUpdates(), false);
});

test('blocked browser permission, another active tab and page exit keep background reads off', async t => {
  const { show, Banner, enable, click, element, window, banners, requests } = mount(t);
  Banner.permission = 'denied';
  await show();
  await enable();
  assert.ok(element('[role=alert]'));
  assert.equal(requests(), 0);
  assert.equal(wantsBackgroundUpdates(), false);
  Banner.permission = 'granted';
  Object.assign(window.navigator, { locks: { request: async (_: string, __: object, take: Function) => take(null) } });
  await click('[role=switch]');
  assert.match(element('[role=alert]').textContent!, /another tab/);
  assert.equal(wantsBackgroundUpdates(), false);
  Object.assign(window.navigator, { locks: { request: async (_: string, __: object, take: Function) => take({}) } });
  await click('[role=switch]');
  assert.equal(wantsBackgroundUpdates(), true);
  await show({ messages: [message(99)] });
  await act(() => { window.dispatchEvent(new Event('pagehide')); });
  assert.equal(wantsBackgroundUpdates(), false);
  assert.equal(banners[0]?.closed, true);
});

test('permission granted after page exit cannot re-enable alerts', async t => {
  const { show, Banner, enable, window, banners } = mount(t);
  let approve!: () => void;
  Banner.requestPermission = () => new Promise(resolve => { approve = () => resolve(Banner.permission = 'granted'); });
  await show();
  await enable();
  window.dispatchEvent(new Event('pagehide'));
  await act(async () => { approve(); await setImmediate(); });
  await show({ messages: [message(20)] });
  assert.equal(wantsBackgroundUpdates(), false);
  assert.equal(banners.length, 0);
});
