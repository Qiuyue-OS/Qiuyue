// A container sees a bridge address, not loopback. Unless the deployment says its
// port is published on the host's loopback only (local-peer.test.ts), the setup and
// DeepSeek endpoints refuse it before running anything, and every page that calls
// them has to say so.
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { scanFailure, startScan } from '../../src/webui/public/account-qr.js';
import { BotChecks, useAccountDraft } from '../../src/webui/public/bot-checks.js';
import { DeepSeekPanel, readBalance } from '../../src/webui/public/deepseek-oauth.js';
import { createDeepSeekSession, deepSeekModel } from '../../src/webui/public/deepseek-session.js';
import { EvalModelDialog } from '../../src/webui/public/eval-model.js';
import { api, html, setLang } from '../../src/webui/public/lib.js';
import { deferCleanup } from '../helpers/cleanup.js';
import { startTestWebUi } from '../helpers/webui-server.js';

const SETUP = 'Local operator access required.';
const DEEPSEEK = 'Use a local loopback address with an explicit port or SSH forwarding.';
const credentials = { configHash: 'h', secretRevision: 'r' };

/** A real server behind a Docker-style peer. Page code fetches from it; `stubs` answer for a path instead. */
async function docker(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-local-access-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'config.json');
  copyFileSync(new URL('../../config.example.json', import.meta.url), config);
  writeFileSync(join(dir, 'persona.md'), 'Test persona');
  const { server } = await startTestWebUi(t, config, 'operator');
  server.on('connection', (socket: Socket) => Object.defineProperty(socket, 'remoteAddress', { value: '172.18.0.1' }));
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const realFetch = globalThis.fetch;
  const sent: string[] = [];
  const stubs: Record<string, unknown> = {};
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit = {}) => {
    // Anything but a page request is the server contacting a provider, which a refusal must never do.
    assert.ok(path.startsWith('/'), 'dispatched upstream');
    sent.push(path.split('?')[0]!);
    if (Object.hasOwn(stubs, path)) return Response.json(stubs[path]);
    return realFetch(origin + path, {
      method: init.method, body: init.body, signal: init.signal,
      headers: { ...init.headers, Authorization: 'Bearer operator' },
    });
  });
  return { sent, stubs };
}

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
  return { root, body: document.body, window, button, click: (label: string) => act(async () => { button(label).click(); await setImmediate(); }) };
}

/** Requests cross a real socket, so wait for what the page shows. */
async function until(done: () => unknown) {
  for (let i = 0; i < 200 && !done(); i++) await act(() => delay(10));
  assert.ok(done(), 'the page did not settle: ' + globalThis.document?.body.textContent);
}

const local = (reason: string) => (error: any) => error.code === 'local_access_required'
  && error.message.startsWith('Needs a local connection') && error.message.includes(reason);

test('a refused connection is named in the error, including sensitive requests', async t => {
  await docker(t);
  mount(t);
  const request = api as (path: string, options: object) => Promise<unknown>;
  const post = (path: string, body: object = {}) => request(path, { method: 'POST', body, sensitive: true });
  for (const path of ['/api/apps/qq-bot/qr', '/api/apps/discord/diagnose', '/api/apps/telegram/test-message']) {
    await assert.rejects(post(path), local(SETUP));
  }
  for (const path of ['start', 'cancel', 'logout']) await assert.rejects(post('/api/oauth/deepseek/' + path), local(DEEPSEEK));
  await assert.rejects(api('/api/oauth/deepseek/status', { sensitive: true }), local(DEEPSEEK));
  await assert.rejects(post('/api/test/model', { model: deepSeekModel('deepseek-flash') }), local(DEEPSEEK));
  await assert.rejects(readBalance('oauth', undefined, 'r', undefined), local(DEEPSEEK));
  setLang('zh');
  await assert.rejects(post('/api/apps/qq-bot/qr'), (error: Error) => error.message.startsWith('需要本机连接')
    && error.message.includes(SETUP));
  setLang('en');
});

test('a refused QR scan says why instead of leaving its result unknown', async t => {
  const { sent } = await docker(t);
  const frames: any[] = [];
  const scan = startScan('qq-bot', { hash: 'h', secretRevision: 's' }, (view: unknown) => frames.push(view));
  await until(() => frames.length);
  scan.dispose();
  assert.equal(frames[0].state, 'failed');
  const notice = scanFailure('qq-bot', frames[0]);
  assert.match(notice, /Needs a local connection.*Local operator access required/);
  assert.doesNotMatch(notice, /unknown|app list/i);
  assert.deepEqual(sent, ['/api/apps/qq-bot/qr']);
});

test('a refused diagnosis or test message is not reported as unverified or possibly sent', async t => {
  const { sent, stubs } = await docker(t);
  const { root, window, button, click } = mount(t);
  const settings = {};
  function Draft() {
    const account = useAccountDraft();
    return html`<${BotChecks} token="123:fixture" paused=${false} draft=${{ account, settings, platform: 'telegram' }} />`;
  }
  await act(() => render(html`<${Draft} />`, root));
  await click('Diagnose');
  await until(() => button('Diagnose'));
  assert.match(root.textContent!, /Needs a local connection.*Local operator access required/);
  assert.doesNotMatch(root.textContent!, /Could not verify/);

  // The Send button needs a diagnosis, so the connection changes between the two.
  stubs['/api/apps/telegram/diagnose'] = { auth: 'valid', accountId: '123', groupPrivacy: 'off' };
  await click('Diagnose');
  await until(() => button('Send test message'));
  await act(() => {
    const field = root.querySelector('input')!;
    field.value = '-1000000000000001';
    field.dispatchEvent(new window.Event('input'));
  });
  await click('Send test message');
  await until(() => button('Send test message'));
  assert.match(root.textContent!, /Not sent\. Needs a local connection.*Local operator access required/);
  assert.doesNotMatch(root.textContent!, /unknown|before sending again/i);
  assert.equal(sent.at(-1), '/api/apps/telegram/test-message');
});

test('a refused DeepSeek check or sign-in says why and leaves nothing to confirm', async t => {
  const { sent, stubs } = await docker(t);
  const { root } = mount(t);
  const session = createDeepSeekSession({ notify() {}, onSecrets() {} });
  t.after(() => session.dispose());
  await session.check();
  assert.equal(session.view.fault, 'local');
  assert.equal(session.ready(), false);
  const panel = (oauth: boolean) => act(() => render(html`<${DeepSeekPanel} oauth=${oauth} binding=${!oauth && { apiKeyEnv: 'DEEPSEEK_API_KEY' }}
    session=${{ ...session, secretRevision: 'r', review: { blocked: false } }} />`, root));
  for (const [oauth, subject] of [[true, 'sign-in'], [false, 'balance']] as const) {
    await panel(oauth);
    assert.match(root.textContent!, new RegExp('DeepSeek ' + subject + ': Needs a local connection.*explicit port or SSH forwarding'));
    assert.doesNotMatch(root.textContent!, /Could not check/);
  }

  // Sign-in is only offered after a status read, so again the connection changes between the two.
  stubs['/api/oauth/deepseek/status'] = { status: 'ok', apiKeySet: false, attempt: null };
  for (const action of ['start', 'logout']) {
    await session.check();
    assert.equal(session.view.fault, null);
    const before = sent.length;
    await session.operate(action, credentials);
    assert.equal(session.view.fault, 'local');
    assert.equal(session.view.outcome, null);
    assert.equal(session.view.busy, false);
    assert.deepEqual(sent.slice(before), ['/api/oauth/deepseek/' + action]);
  }
});

test('the evaluation model dialog shows the refusal rather than asking to check the account', async t => {
  await docker(t);
  const { root, body } = mount(t);
  const model = { provider: 'openai', id: 'gpt-4.1', apiKeyEnv: 'MODEL_API_KEY' };
  await act(() => render(html`<${EvalModelDialog} config=${{ model }} configHash="h" profiles=${[]} role="main"
    secrets=${{ entries: [], revision: 'r' }} override=${deepSeekModel('deepseek-flash')}
    review=${{ blocked: false, reject: () => false, active: () => true, version: 0 }} onApply=${() => {}} onClose=${() => {}} />`, root));
  await until(() => body.textContent!.includes('Needs a local connection'));
  assert.ok(body.textContent!.includes(DEEPSEEK));
  assert.doesNotMatch(body.textContent!, /Check sign-in and account access/);
});

test('a loopback page is not told it needs a local connection', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-local-access-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'config.json');
  copyFileSync(new URL('../../config.example.json', import.meta.url), config);
  writeFileSync(join(dir, 'persona.md'), 'Test persona');
  const { server } = await startTestWebUi(t, config, 'operator');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  // The same request that a Docker peer is refused for reaches its handler, which rejects the empty draft.
  const response = await fetch(origin + '/api/apps/telegram/test-message', {
    method: 'POST', headers: { Authorization: 'Bearer operator', 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json() as { code?: string }).code, undefined);
});
