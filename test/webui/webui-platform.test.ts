import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { BotChecks, deliveryNotice, useAccountDraft } from '../../src/webui/public/bot-checks.js';
import { html, setLang } from '../../src/webui/public/lib.js';
import { scanFailure, ScanSavedModal, startScan } from '../../src/webui/public/account-qr.js';

const endpoint = '/api/apps/qq-bot/qr';
const versions = { hash: 'h', secretRevision: 's' };
const initial = { id: 'one', state: 'waiting', qrUrl: 'https://qr.invalid/private-link', expiresAt: Date.now() + 300_000 };
const saved = { id: 'one', state: 'saved', accountId: '12345', instanceId: 'qqbot_main', restartRequired: true };

test('QQ polls every 2s, accepts only its own snapshots, redraws changes and stops after save', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const frames: any[] = [];
  const requests: string[] = [];
  const snapshots = [initial, { ...saved, id: 'old' }, initial, { ...initial, qrUrl: initial.qrUrl + '2', expiresAt: 42 }, saved];
  const scan = startScan('qq-bot', versions, (view: unknown) => frames.push(view), async (url: string) => {
    requests.push(url);
    return snapshots.shift();
  });
  await setImmediate();
  assert.ok(!JSON.stringify(frames).includes(initial.qrUrl));
  assert.ok(frames[0].image.path.startsWith('M'));
  t.mock.timers.tick(1999);
  assert.deepEqual(requests, [endpoint]);
  for (const ms of [1, 2000, 2000, 2000, 10_000]) {
    t.mock.timers.tick(ms);
    await setImmediate();
  }
  scan.dispose();
  assert.deepEqual(requests, [endpoint, ...Array(4).fill(endpoint + '/one')]);
  assert.deepEqual(frames.map(frame => frame.state), ['waiting', 'waiting', 'waiting', 'saved']);
  assert.equal(frames[0].image, frames[1].image);
  assert.notEqual(frames[1].image.path, frames[2].image.path);
  assert.equal(frames[2].expiresAt, 42);
  assert.deepEqual(frames.at(-1), saved);
});

test('QQ cancellation respects a winning save, discarding a delayed poll even if transport ignores abort', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const requests: string[] = [];
  const frames: string[] = [];
  let release!: () => void;
  const scan = startScan('qq-bot', versions, ({ state }: any) => frames.push(state),
    async (url: string, options: any) => {
      requests.push([options.method ?? 'GET', url, JSON.stringify(options.body)].join(' ').trim());
      if (options.method === 'POST') return initial;
      if (options.method === 'DELETE') return saved;
      await new Promise<void>(resolve => { release = resolve; });
      return { id: 'one', state: 'failed', code: 'conflict' };
    });
  await setImmediate();
  t.mock.timers.tick(2000);
  scan.cancel();
  release();
  await setImmediate();
  scan.dispose();
  t.mock.timers.tick(10_000);
  assert.deepEqual(requests, [`POST ${endpoint} ${JSON.stringify(versions)}`, `GET ${endpoint}/one`, `DELETE ${endpoint}/one {}`]);
  assert.deepEqual(frames, ['waiting', 'saved']);
});

test('closing during QQ creation cancels the assigned ID once and unmount suppresses publication', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  for (const leave of [false, true]) {
    const frames: string[] = [], calls: string[] = [];
    const task = startScan('qq-bot', versions, ({ state }: any) => frames.push(state), async (url: string, options: any) => {
      calls.push(options.method + ' ' + url);
      return options.method === 'POST' ? initial : { state: 'cancelled' };
    });
    if (leave) task.dispose();
    else task.cancel();
    await setImmediate();
    t.mock.timers.tick(6000);
    task.dispose();
    assert.deepEqual(calls, ['POST ' + endpoint, 'DELETE ' + endpoint + '/one']);
    assert.deepEqual(frames, leave ? [] : ['cancelled']);
  }
});

test('QQ reports both kinds of conflict and terminal expiry without retry', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  for (const terminal of [null, { state: 'failed', code: 'conflict' }, { state: 'expired', code: 'expired' }]) {
    let calls = 0;
    const frames: any[] = [];
    const task = startScan('qq-bot', versions, (view: unknown) => frames.push(view), async () => {
      calls++;
      if (!terminal) throw Object.assign(new Error(initial.qrUrl), { status: 409 });
      return calls === 1 ? initial : { id: initial.id, ...terminal };
    });
    await setImmediate();
    t.mock.timers.tick(2000);
    await setImmediate();
    t.mock.timers.tick(10_000);
    task.dispose();
    assert.equal(calls, terminal ? 2 : 1);
    assert.equal(frames.at(-1).code, terminal?.code ?? 'conflict');
    assert.ok(!JSON.stringify(frames).includes(initial.qrUrl));
  }
});

function mount(t: TestContext) {
  const { window, document } = parseHTML('<html><body><main></main></body></html>');
  const root = document.querySelector('main')!;
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  const globals = { document, window, addEventListener() {}, removeEventListener() {} };
  Object.assign(globalThis, globals);
  setLang('en');
  t.after(() => {
    render(null, root);
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const button = (label: string) => [...document.querySelectorAll('button')].find(el => el.textContent?.trim() === label)!;
  const click = (label: string) => act(async () => { button(label).click(); await setImmediate(); });
  return { root, body: document.body, window, button, click };
}

test('QQ save survives service errors, supports manual restart, and startup alone cannot prove a connection', async t => {
  const { root, body, click } = mount(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    calls.push([path, JSON.parse(String(init.body))]);
    return calls.length === 1 ? Response.json({ error: '40023002 ' + initial.qrUrl }, { status: 500 })
      : Response.json({ started: true });
  });
  const show = (service: unknown) => act(() => {
    const overview = { service, daemon: { running: false } };
    render(html`<${ScanSavedModal} saved=${{ ...saved, appId: 'qq-bot' }} apps=${{ instances: [] }} overview=${overview} />`, root);
  });
  await show(null);
  assert.match(body.textContent!, /Restart the service manually/);
  await show({});
  await click('Start service');
  assert.match(body.textContent!, /QQ bot saved.*40023002.*allowlist/s);
  assert.ok(!body.innerHTML.includes(initial.qrUrl));
  await click('Start service');
  assert.match(body.textContent!, /QQ bot saved/);
  assert.doesNotMatch(body.textContent!, /online|40023002/);
  assert.deepEqual(calls, Array(2).fill(['/api/service', { action: 'start', whenIdle: true }]));
});

test('an edited account invalidates an in-flight test send, and a transport failure is unknown without replay', async t => {
  const { root, window, click, button } = mount(t);
  const token = '123:fixture-token';
  const settings = {};
  let sends = 0;
  let release!: () => void;
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path.endsWith('/diagnose')) return Response.json({ auth: 'valid', accountId: '123', groupPrivacy: 'off' });
    if (++sends === 1) {
      await new Promise<void>(resolve => { release = resolve; });
      return Response.json({ outcome: 'success' });
    }
    throw new TypeError('https://api.telegram.org/bot' + token);
  });
  function Draft() {
    const account = useAccountDraft();
    return html`<button onClick=${() => account.setAccountId('')}>Clear ID</button>
      <${BotChecks} token=${token} paused=${false} draft=${{ account, settings, platform: 'telegram' }} />`;
  }
  await act(() => render(html`<${Draft} />`, root));
  async function send() {
    await click('Diagnose');
    const field = root.querySelector('input')!;
    await act(() => {
      field.value = '-1000000000000001';
      field.dispatchEvent(new window.Event('input'));
    });
    assert.ok(!button('Send test message').disabled);
    await click('Send test message');
  }
  await send();
  await click('Clear ID');
  await act(async () => { release(); await setImmediate(); });
  assert.doesNotMatch(root.textContent!, /Token valid|sent/);
  await send();
  assert.match(root.textContent!, /Delivery unknown.*Check the chat/);
  assert.doesNotMatch(root.innerHTML, /fixture-token|api\.telegram\.org/);
  assert.equal(sends, 2);
});

test('setup errors use localized messages for known codes and never echo provider text', t => {
  mount(t);
  for (const lang of ['en', 'zh']) {
    setLang(lang);
    for (const [code, en, zh] of [
      ['timeout', 'expired', '过期'], ['bind_failed', 'new code', '换码'], ['conflict', 'Refresh', '刷新'],
      ['save_failed', 'save', '保存失败'], ['check_credentials', 'credentials', '核对'],
    ] as const) {
      assert.ok(scanFailure('qq-bot', { state: 'failed', code }).includes(lang === 'en' ? en : zh));
    }
    for (const [code, en, zh] of [
      ['invalid_target', 'target ID', '目标 ID'], ['paused', 'paused', '暂停'],
      ['auth_invalid', 'Invalid token', '令牌无效'], ['auth_unknown', 'verify token', '验证令牌'],
      ['account_mismatch', 'does not match', '不匹配'], ['rejected', 'permissions', '权限'],
      ['unconfirmed', 'Check the channel', '频道核实'],
    ] as const) {
      const outcome = code === 'unconfirmed' ? 'unknown' : 'failed';
      assert.ok(deliveryNotice({ outcome, code }, true).includes(lang === 'en' ? en : zh));
    }
    assert.ok(!deliveryNotice({ outcome: 'failed', code: initial.qrUrl }, false).includes(initial.qrUrl));
  }
  setLang('en');
});

test('without a live daemon the persisted pause still blocks test messages', async t => {
  const { root, window, button, click } = mount(t);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    calls.push(path);
    if (path === '/api/tasks') return Response.json({ paused: true });
    return Response.json({ auth: 'valid', accountId: '123', groupPrivacy: 'off' });
  });
  const draft = { platform: 'telegram', account: { accountId: '123', fill() {} }, settings: {} };
  await act(() => render(html`<${BotChecks} draft=${draft} token="123:fixture" />`, root));
  await click('Diagnose');
  await act(async () => {
    const field = root.querySelector('input')!;
    field.value = '-123';
    field.dispatchEvent(new window.Event('input'));
    await setImmediate();
  });
  assert.match(root.textContent!, /while paused/);
  assert.ok(button('Send test message').disabled);
  assert.deepEqual(calls, ['/api/apps/telegram/diagnose', '/api/tasks']);
});
