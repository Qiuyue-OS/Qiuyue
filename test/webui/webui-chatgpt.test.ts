import { deferred } from '../helpers/runtime.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { get as httpGet } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text as responseText } from 'node:stream/consumers';
import { deferCleanup } from '../helpers/cleanup.js';
import { startTestWebUi } from '../helpers/webui-server.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LifeReader } from '../../src/webui/reader.js';
import { assertMixedUsage, mixedPricing, seedMixedUsage } from './webui-chatgpt-usage.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { html, setLang } from '../../src/webui/public/lib.js';
import { createPlanSession, validCallback, validStart } from '../../src/webui/public/chatgpt-session.js';
import { ChatGPTPanel, Estimate, PlanStatus } from '../../src/webui/public/chatgpt.js';
import { appContributions } from '../../src/webui/app-contributions.js';
import { CHATGPT, planModel, needsIndependentKey } from '../../src/webui/public/setup-models.js';
import { AnalyticsPage } from '../../src/webui/public/pages/analytics.js';
import { ModelsPage } from '../../src/webui/public/pages/models.js';
import { OnboardingWizard } from '../../src/webui/public/onboarding-wizard.js';
import { WorkbenchPage } from '../../src/webui/public/pages/workbench.js';

const root = '/api/oauth/openai/';
const statusPath = root + 'status';
const directory = '/api/providers/models';
const modelTest = '/api/test/model';
const estimate = { billingMode: 'subscription', priceSource: 'catalog', currency: 'USD', estimatedCost: 0.00000023 };
const models = [{ slug: 'z-new', display_name: 'First choice' }, { slug: 'a-known', display_name: 'Second choice' }];
const listed = { billingMode: 'subscription', models: models.map(e => e.slug), modelEntries: models };
const signed = (id = 'a', state = 'ok', recovery?: string) => ({
  billingMode: 'subscription', accountId: id, status: state, recovery, planEnabled: state === 'ok',
  accounts: [id, id === 'a' ? 'b' : 'a'].map((accountId, index) => ({
    accountId, accountLabel: 'Same label', status: index ? 'ok' : state, active: !index, recovery: index ? undefined : recovery,
  })), quotaExceeded: false, registrationPending: false,
});
const out = { billingMode: 'subscription', status: 'signed_out', accounts: [], planEnabled: false };
function login(path = '/auth/openai/callback') {
  const redirectUri = 'http://127.0.0.1:7788' + path;
  const state = 'fixture-state';
  const query = new URLSearchParams({ state, redirect_uri: redirectUri });
  return { authUrl: 'https://auth.openai.com/api/accounts/authorize?' + query,
    redirectUri, supportsManualPaste: true, sessionId: 'fixture-session' };
}
const paste = () => login().redirectUri + '?state=fixture-state&code=fixture-code';
const sensitive = /fixture-(state|session|code|key)|accounts\/authorize|auth\/openai\/callback|unsafe-echo/;
const error = (status: number) => Object.assign(new Error('unsafe-echo'), { status });
type Handler = (path: string, body?: any) => any;
interface PlanFixtureStatus {
  status: string;
  accounts: { accountId: string; status: string }[];
  registrationPending?: boolean;
  expiresAt?: number;
  quotaExceeded?: boolean;
  retryAt?: number;
}
function fixture(t: TestContext, setup = false) {
  const pending = new Map<string, Handler>();
  const calls: string[] = [];
  const bodies = new Map<string, any>();
  const state: { status: PlanFixtureStatus; opens: number; hash?: string | null } = {
    status: signed(), opens: 0, hash: setup ? null : 'h',
  };
  const request = async (path: string, options: any) => {
    calls.push(path);
    if (options.body) bodies.set(path, options.body);
    if (pending.has(path)) return pending.get(path)!(path, options.body);
    switch (path) {
      case statusPath: return { ...structuredClone(state.status), configHash: state.hash };
      case root + 'start': return login();
      case directory: return listed;
      default: throw error(400);
    }
  };
  const session = createPlanSession({ request, notify() {}, setup, configHash: 'h', secretRevision: 's',
    open: async () => { state.opens++; return false; } } as any);
  t.after(() => session.dispose());
  const count = (path: string) => calls.filter(c => c === path).length;
  return { session, view: session.view as any, state, pending, bodies, count, calls };
}

test('only the official destination and the exact bound loopback callback are accepted', () => {
  for (const path of ['/auth/openai/callback', '/auth/callback']) {
    const data = login(path);
    assert.ok(validStart(data));
    assert.ok(validCallback(data, paste().replace('/auth/openai/callback', path)));
    for (const host of ['auth.openai.com.example', 'user@auth.openai.com', 'auth.openai.com:444']) {
      assert.ok(!validStart({ ...data, authUrl: data.authUrl.replace('auth.openai.com', host) }));
    }
    for (const unsafe of ['http:', 'javascript:', 'data:']) assert.ok(!validStart({ ...data, authUrl: data.authUrl.replace('https:', unsafe) }));
    assert.ok(!validStart({ ...data, redirectUri: data.redirectUri.replace('127.0.0.1', 'localhost') }));
  }
  for (const value of [paste() + '#fragment', paste() + '&state=x', paste() + '&code=x', paste().replace('fixture-state', 'wrong'),
    paste().replace('7788', '8888'), paste().replace('127.0.0.1', 'example.org')]) assert.ok(!validCallback(login(), value));
});

test('an old active account, changed expiry, late directory and reentry cannot confirm a new account', async t => {
  const { session, view, pending, state, count, bodies } = fixture(t);
  const old = deferred<any>();
  pending.set(directory, () => old.promise);
  await session.refresh();
  const other = fixture(t);
  await other.session.refresh();
  await Promise.all([session.operate('start', { addAccount: true }), session.operate('start', { addAccount: true }),
    other.session.operate('start', { accountId: 'b' })]);
  assert.equal(count(root + 'start') + other.count(root + 'start'), 1);
  assert.equal(state.opens, 1);
  assert.deepEqual(bodies.get(root + 'start'), { addAccount: true });
  state.status.expiresAt = Date.now() + 5000;
  await session.refresh();
  assert.equal(view.waiting, true);
  assert.equal(view.entries, null);
  pending.set(directory, () => ({ ...listed, models: [], modelEntries: [] }));
  state.status = signed('b');
  await session.refresh();
  old.resolve(listed);
  await setImmediate();
  assert.equal(view.status.accountId, 'b');
  assert.equal(view.waiting, false);
  assert.deepEqual(view.entries, []);
  assert.equal(count(directory), 2);
  assert.equal(count(modelTest), 0);
  assert.doesNotMatch(JSON.stringify(view), sensitive);
});

test('same-account restarts, cancellation, unmount and ten-minute expiry discard pending requests', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 });
  const { session, state, count, view, pending } = fixture(t);
  await session.refresh();
  await setImmediate();
  const slow = deferred<any>();
  pending.set(root + 'start', () => slow.promise);
  const first = session.operate('start', { accountId: 'a' });
  await setImmediate();
  session.cancel();
  await setImmediate();
  pending.delete(root + 'start');
  await session.operate('start', { accountId: 'a' });
  slow.resolve(login());
  await first;
  assert.equal(state.opens, 1);
  state.status.registrationPending = false;
  await session.refresh();
  assert.ok(view.waiting);
  t.mock.timers.tick(600_000);
  await setImmediate();
  assert.ok(!view.waiting && !view.canPaste);
  assert.equal(count(root + 'complete'), 0);
  assert.equal(state.opens, 1);
  const late = deferred<any>();
  pending.set(root + 'start', () => late.promise);
  const third = session.operate('start', { accountId: 'a' });
  await setImmediate();
  session.dispose();
  late.resolve(login());
  await third;
  assert.equal(state.opens, 1);
});

test('manual completion races automatic callbacks safely and never replays an ambiguous result', async t => {
  const { session, state, pending, count, bodies, view } = fixture(t);
  state.status = out;
  await session.refresh();
  await session.operate('start');
  const complete = root + 'complete';
  await session.operate('paste', { redirectUrl: 'invalid' });
  assert.equal(count(complete), 0);
  pending.set(complete, () => { state.status = signed('b'); throw error(400); });
  await Promise.all([session.operate('paste', { redirectUrl: paste() }), session.operate('paste', { redirectUrl: paste() })]);
  await setImmediate();
  assert.equal(count(complete), 1);
  assert.deepEqual(Object.keys(bodies.get(complete)).sort(), ['redirectUrl', 'sessionId']);
  assert.ok(bodies.get(complete).redirectUrl === paste() && bodies.get(complete).sessionId === login().sessionId);
  assert.equal(view.status.accountId, 'b');
  assert.doesNotMatch(JSON.stringify(view), sensitive);
  await session.operate('start', { accountId: 'a' });
  state.status = signed('a');
  await session.operate('paste', { redirectUrl: paste() });
  assert.equal(count(complete), 1);
  assert.equal(view.status.accountId, 'a');
});

test('initial setup signs out an explicit inactive ID and keeps an unconfirmed warning with active A', async t => {
  const { session, state, pending, bodies, view, count } = fixture(t, true);
  pending.set(root + 'logout', () => {
    state.status.accounts[1]!.status = 'signed_out';
    return { ...state.status, loggedOutAccountId: 'b', revocation: 'unconfirmed' };
  });
  await session.refresh();
  await session.operate('logout', { accountId: 'b' });
  assert.deepEqual(bodies.get(root + 'logout'), { accountId: 'b' });
  assert.ok(view.unconfirmed);
  assert.equal(view.status.accountId, 'a');
  await session.operate('logout', {});
  assert.equal(count(root + 'logout'), 1);
  state.status.accounts[1]!.status = 'revoking';
  await session.refresh();
  await session.operate('start', { accountId: 'b' });
  assert.equal(count(root + 'start'), 0);
  pending.set(root + 'logout', () => ({ ...state.status, loggedOutAccountId: 'b', revocation: 'not_needed' }));
  await session.operate('logout', { accountId: 'b' });
  assert.equal(count(root + 'logout'), 2);
  assert.ok(view.unconfirmed);
});

for (const recovery of ['verification_pending', 'refresh_unknown']) {
  test(recovery + ' rechecks once and only offers explicit recovery when persistent', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { session, state, pending, count, view, bodies } = fixture(t);
    state.status = signed('a', 'reauth_required', recovery);
    await session.refresh();
    assert.deepEqual(view.checking, ['a']);
    state.status = signed();
    t.mock.timers.tick(1500);
    await setImmediate();
    assert.ok(session.ready());
    assert.equal(count(directory), 1);
    state.status = signed('a', 'reauth_required', recovery);
    await session.refresh();
    t.mock.timers.tick(1500);
    await setImmediate();
    const reads = count(statusPath);
    t.mock.timers.tick(60_000);
    await setImmediate();
    assert.equal(count(statusPath), reads);
    assert.equal(view.checking.length, 0);
    assert.equal(count(root + 'start') + count(root + 'complete') + count(modelTest), 0);
    pending.set(root + 'complete', () => { throw error(400); });
    await session.operate('verify', { accountId: 'a' });
    if (recovery === 'verification_pending') {
      assert.deepEqual(bodies.get(root + 'complete'), { accountId: 'a', retryVerification: true });
      assert.equal(count(root + 'complete'), 1);
    } else assert.equal(count(root + 'complete'), 0);
    assert.doesNotMatch(JSON.stringify(view), sensitive);
  });
}

test('operator status reports the selected config revision, never its contents or setup identity', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-chatgpt-status-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const { server } = await startTestWebUi(t, path, 'operator');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  // Do not leave a pooled HTTP client running across tests with virtual clocks.
  const get = async (route: string, operator = true) => {
    const headers = operator ? { authorization: 'Bearer operator' } : {};
    const [response] = await once(httpGet(base + route, { headers, agent: false }), 'response');
    return { status: response.statusCode, cache: response.headers['cache-control'], body: await responseText(response) };
  };
  assert.equal((await get(statusPath, false)).status, 401);
  const setup = JSON.parse((await get(statusPath)).body);
  assert.equal(setup.configHash, null);
  assert.equal(setup.status, 'signed_out');
  assert.equal(setup.setupId, undefined);
  for (const text of ['{"credentialsFile":"private-path/credentials.json"}', '{ "credentialsFile": "private-path/credentials.json" }']) {
    writeFileSync(path, text);
    const { hash } = JSON.parse((await get('/api/config')).body);
    assert.match(hash, /^[a-f0-9]{64}$/);
    const response = await get(statusPath);
    assert.equal(response.status, 200);
    assert.equal(response.cache, 'no-store');
    const status = JSON.parse(response.body);
    assert.equal(status.configHash, hash);
    assert.equal(status.status, 'signed_out');
    assert.doesNotMatch(JSON.stringify(status), /private-path|credentialsFile|setupId/);
  }
  writeFileSync(path, '{"credentialsFile":"private-path"');
  const invalid = await get(statusPath);
  assert.equal(invalid.status, 400);
  assert.doesNotMatch(invalid.body, /private-path/);
  rmSync(path);
  assert.equal((await get(statusPath)).status, 400, 'a configured server must not return to first setup');
});

for (const setup of [true, false]) test(`ChatGPT polls only status and stops a stale paste (setup=${setup})`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { session, view, state, calls, count } = fixture(t, setup);
  state.status = out;
  await session.refresh();
  await session.operate('start');
  assert.equal(view.waiting, true);
  const reads = count(statusPath);
  t.mock.timers.tick(3000);
  await setImmediate();
  assert.equal(count(statusPath), reads + 1);
  state.hash = setup ? 'new-profile' : null;
  await session.operate('paste', { redirectUrl: paste() });
  assert.equal(view.fault, 409);
  assert.equal(view.waiting, false);
  assert.equal(view.status, null);
  assert.equal(count(root + 'complete'), 0);
  assert.ok(calls.every(path => path === statusPath || path === root + 'start'));
  state.hash = undefined;
  await session.refresh();
  assert.equal(view.fault, 409, 'missing revision is not proof of first setup');
});

test('stale status reads, changes of profile and management access fail closed before opening or writing', async t => {
  const { session, pending, state, view, count } = fixture(t);
  const old = deferred<any>();
  pending.set(statusPath, () => old.promise);
  const first = session.refresh();
  pending.delete(statusPath);
  state.status = signed('b', 'plan_disabled');
  await session.refresh();
  old.resolve(signed());
  await first;
  assert.equal(view.status.accountId, 'b');
  assert.equal(count(directory), 0);
  state.hash = 'elsewhere';
  await session.operate('start', { accountId: 'b', reconsent: true });
  assert.equal(view.fault, 409);
  state.hash = 'h';
  for (const code of [400, 401, 403, 503]) {
    pending.set(statusPath, () => { throw error(code); });
    await session.refresh();
    await session.operate('logout', { accountId: 'b' });
    assert.equal(view.fault, code);
    assert.equal(view.status, null);
    assert.equal(count(root + 'logout') + count(root + 'start'), 0);
  }
  pending.delete(statusPath);
  await session.refresh();
  await session.operate('start', { accountId: 'b', reconsent: true });
  assert.equal(count(root + 'start'), 1);
});

test('retryAt is milliseconds, quota and shorter rate limits only check status during the wait', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  const { session, state, count } = fixture(t);
  for (const quotaExceeded of [false, true]) {
    state.status = { ...signed(), quotaExceeded, retryAt: Date.now() + 3000 };
    await session.refresh({ force: true });
    assert.ok(!session.ready());
    t.mock.timers.tick(2900);
    await setImmediate();
    assert.equal(count(directory), 0);
    assert.equal(count(modelTest), 0);
  }
  state.status = signed();
  t.mock.timers.tick(200);
  await setImmediate();
  assert.equal(count(directory), 1);
  assert.ok(session.ready());
});

test('model timeouts, eligibility denial and 503 recheck status without key fallback or retry', async t => {
  const { session, pending, view, count, bodies } = fixture(t);
  await session.refresh();
  await setImmediate();
  for (const code of [400, 503, 400]) {
    pending.set(modelTest, () => { throw error(code); });
    await assert.rejects(session.run(modelTest, { model: planModel('a-known', [{ id: 'a-known' }], null) }, view.version),
      (e: Error) => !sensitive.test(e.message));
    assert.equal(view.status.status, 'ok');
    assert.equal(view.status.quotaExceeded, false);
    assert.equal(bodies.get(modelTest).model.apiKeyEnv, CHATGPT);
    assert.ok(!('apiKey' in bodies.get(modelTest)));
  }
  assert.equal(count(modelTest), 3);
  assert.equal(count(root + 'start') + count(root + 'complete'), 0);
});

test('subscription models discard old endpoint parameters and require independent non-chat credentials', () => {
  const existing = { provider: 'openai', apiKeyEnv: 'SAVED_KEY', samplingParams: { temperature: 1 }, baseUrl: 'https://gateway.invalid' };
  assert.deepEqual(planModel('known', [{ id: 'known' }], existing), { provider: 'openai', id: 'known', apiKeyEnv: CHATGPT });
  const custom = planModel('custom', [], existing) as any;
  assert.equal(custom.api, 'openai-responses');
  assert.equal(custom.baseUrl, 'https://api.openai.com/v1');
  assert.ok(custom.input.includes('image') && custom.contextWindow >= custom.maxTokens && !custom.samplingParams);
  const forbidden = { enabled: true, apiKeyEnv: CHATGPT };
  for (const embedding of [forbidden, { rerank: forbidden }, { searchRerank: forbidden }]) assert.ok(needsIndependentKey({ embedding }));
  const { appModels } = appContributions({ appsDirectory: 'no-external-apps' }, '.');
  assert.ok(needsIndependentKey({ apps: { drawing: { tokenEnv: CHATGPT } } }, appModels));
  assert.ok(!needsIndependentKey({ apps: { drawing: { enabled: false, tokenEnv: CHATGPT } } }, appModels));
});

function dom(t: TestContext, handler: Handler = () => undefined) {
  const { document, window } = parseHTML('<html><body><main></main></body></html>');
  const mount = document.querySelector('main')!;
  const writes: string[] = [];
  const storage = { setItem(k: string, v: string) { writes.push([k, v].join('=')); }, getItem() { return null; }, removeItem() {} };
  const calls: { path: string; method: string; body: any }[] = [];
  let opens = 0;
  const globals = { document, window, addEventListener() {}, removeEventListener() {}, localStorage: storage, sessionStorage: storage,
    fetch: async (path: string, options: RequestInit) => {
      assert.ok(path.startsWith('/api/') && !sensitive.test(path));
      const body = options.body ? JSON.parse(String(options.body)) : undefined;
      calls.push({ path, method: options.method!, body });
      const data = await handler(path, body);
      if (data instanceof Response) return data;
      if (path === statusPath) return Response.json({ configHash: 'h', ...(data ?? signed()) });
      if (data) return Response.json(data);
      if (path === '/api/catalog') return Response.json({ providers: ['openai'] });
      if (path === '/api/catalog?provider=openai') return Response.json({ models: [{ id: 'a-known', input: ['text', 'image'] }] });
      if (path === '/api/persona/starters') return Response.json({ starters: [] });
      if (path === '/api/secrets') return Response.json({ revision: 's', entries: [] });
      if (path === '/api/providers') return Response.json({ providers: [] });
      if (path === '/api/config' && !body) return Response.json({ raw: settings, effective: settings, hash: 'h' });
      if (path === '/api/models/resolve') return Response.json({ readiness: { problems: [] }, main: {}, review: {} });
      if (path === directory) return Response.json(listed);
      if (path === modelTest) return Response.json({ ...estimate, ms: 10, stopReason: 'stop', usage: { cost: { total: 999 } } });
      return Response.json({ error: 'unsafe-echo' }, { status: 400 });
    } };
  const original = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const previousOpen = window.open;
  window.open = (() => { opens++; return null; }) as any;
  setLang('en');
  t.after(() => {
    render(null, mount);
    window.open = previousOpen;
    for (const key of Object.keys(globals)) {
      if (original[key]) Object.defineProperty(globalThis, key, original[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const settings = { model: { provider: 'openai', id: 'a-known', apiKeyEnv: 'SAVED_KEY' }, embedding: { enabled: false }, uiLanguage: 'en' };
  const update = async (change: () => void) => {
    await act(async () => { change(); await setImmediate(); });
    await act(async () => { await setImmediate(); });
  };
  const click = async (text: string) => update(() => {
    const button = [...document.querySelectorAll('button')].find(item => item.textContent?.trim().startsWith(text) && !item.closest('[hidden]'));
    assert.ok(button && !button.disabled, 'Expected active button ' + text);
    button.click();
  });
  const select = (id: string, value: string) => update(() => {
    const element = document.querySelector<HTMLSelectElement>(id)!;
    assert.ok(element && !element.disabled);
    Object.defineProperty(element, 'value', { configurable: true, value });
    element.dispatchEvent(new window.Event('change'));
  });
  const show = (content: ReturnType<typeof html>) => update(() => render(content, mount));
  const source = (value: string) => update(() => {
    const button = mount.querySelector<HTMLButtonElement>(`.model-choice button[value="${value}"]`);
    assert.ok(button && !button.disabled && !button.closest('[hidden]'));
    button.click();
  });
  return { document, window, mount, click, select, source, show, update, calls, settings, writes, opens: () => opens };
}

test('manual paste is opt-in, cleared synchronously, redacted on failure and abandoned on unmount', async t => {
  const { session, state, pending, count } = fixture(t);
  state.status = out;
  const { show, mount, click, update, writes } = dom(t);
  await session.refresh();
  await session.operate('start');
  await show(html`<${ChatGPTPanel} session=${session} />`);
  assert.equal(mount.querySelector('input'), null);
  await click('Paste return');
  const input = mount.querySelector('input')!;
  const late = deferred<any>();
  pending.set(root + 'complete', () => late.promise);
  input.value = paste();
  await click('Confirm');
  assert.ok(!input.value);
  await update(() => { late.resolve(Promise.reject(error(400))); });
  assert.equal(count(root + 'complete'), 1);
  assert.ok(!sensitive.test(mount.innerHTML + writes.join()) && !sensitive.test(JSON.stringify(session.view)));
});

test('wizard isolates unsaved API keys, uses display labels in order and saves the slug with both revisions', async t => {
  const { show, settings, mount, click, select, window, calls, update, writes } = dom(t, (path, body) => {
    if (path === '/api/onboarding/model') return { config: { raw: { ...settings, model: body.model }, hash: 'next' }, secrets: { entries: [], revision: 's' } };
  });
  const overview = { lang: 'en', onboarding: { configExists: true, modelReady: false } };
  await show(html`<${OnboardingWizard} overview=${overview} />`);
  const key = mount.querySelector<HTMLInputElement>('#wizard-api-key')!;
  await update(() => { key.value = 'fixture-key'; key.dispatchEvent(new window.Event('input')); });
  await click('Sign in with ChatGPT');
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 0);
  assert.deepEqual([...mount.querySelectorAll('.plan-models option')].slice(1).map(option => option.textContent), ['First choice', 'Second choice']);
  await click('Use OpenAI API key');
  assert.ok(mount.querySelector<HTMLInputElement>('#wizard-api-key')!.value === 'fixture-key');
  await click('Sign in with ChatGPT');
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 0);
  await select('#wizard-model-id', 'a-known');
  await click('Test connection');
  assert.match(mount.textContent!, /API-equivalent estimate.*USD.*Catalog rate/);
  assert.doesNotMatch(mount.textContent!, /999/);
  await click('Save & continue');
  const model = { provider: 'openai', id: 'a-known', apiKeyEnv: CHATGPT };
  assert.ok(!sensitive.test(JSON.stringify(calls) + writes.join()));
  assert.deepEqual(calls.find(c => c.path === modelTest)?.body, { model, requireVision: true, configHash: 'h', secretRevision: 's' });
  assert.deepEqual(calls.find(c => c.path === '/api/onboarding/model')?.body, { model, hash: 'h', secretRevision: 's' });
  assert.deepEqual(calls.find(c => c.path === directory)?.body, {
    providerId: 'openai', provider: { id: 'openai-plan', name: 'OpenAI', api: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKeyEnv: CHATGPT },
    configHash: 'h', secretRevision: 's',
  });
  assert.equal(calls.filter(c => c.path === modelTest).length, 1);
});

const piDirectory = { status: 'signed_in', models: [
  { id: 'account-image', name: 'Plan Vision', input: ['text', 'image'] },
  { id: 'account-text', name: 'Plan Text', input: ['text'] },
] };

test('Copilot onboarding cancels a device code, ignores its late poll and sends only the new account model', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const base = '/api/oauth/pi/github-copilot/';
  const late = deferred<any>();
  let attempts = 0;
  const { show, mount, click, select, window, calls, update, writes, opens } = dom(t, (path, body) => {
    if (path === base + 'status') return { status: 'signed_out', models: [] };
    if (path === base + 'start') return { sessionId: `attempt-${++attempts}`, userCode: 'ABCD-1234',
      verificationUri: 'https://github.com/login/device', expiresAt: Date.now() + 60_000 };
    if (path === base + 'status?sessionId=attempt-1') return late.promise;
    if (path === base + 'status?sessionId=attempt-2') return piDirectory;
    if (path === base + 'cancel') return { status: 'cancelled', models: [] };
    if (path === modelTest) return { ...estimate, provider: 'github-copilot', vision: 'accepted' };
    if (path === '/api/onboarding/model') return { config: { raw: { model: body.model }, hash: 'next' }, secrets: { entries: [], revision: 's' } };
  });
  await show(html`<${OnboardingWizard} overview=${{ lang: 'en', onboarding: { configExists: true, modelReady: false } }} />`);
  const key = mount.querySelector<HTMLInputElement>('#wizard-api-key')!;
  await update(() => { key.value = 'fixture-key'; key.dispatchEvent(new window.Event('input')); });
  await click('Sign in with GitHub Copilot');
  assert.match(mount.textContent!, /Pi may enable models in your GitHub Copilot settings/);
  assert.equal(mount.querySelector('#wizard-api-key'), null);
  assert.ok(!calls.some(c => c.path === base + 'start'));
  await click('Get device code');
  assert.equal(mount.querySelector('.device-code')!.textContent, 'ABCD-1234');
  const link = mount.querySelector<HTMLAnchorElement>('.pi-panel a')!;
  assert.equal(link.getAttribute('href'), 'https://github.com/login/device');
  await update(() => link.click());
  assert.equal(opens(), 1);
  await update(() => t.mock.timers.tick(2000));
  await click('Cancel sign-in');
  assert.deepEqual(calls.find(c => c.path === base + 'cancel')!.body, { sessionId: 'attempt-1' });
  assert.doesNotMatch(mount.innerHTML, /ABCD-1234|attempt-1/);
  await click('Get device code');
  await update(() => late.resolve(piDirectory));
  assert.equal(mount.querySelector('#wizard-model-id'), null);
  await update(() => t.mock.timers.tick(2000));
  assert.ok(mount.querySelector('#wizard-model-id option[value="account-text"][disabled]'));
  await select('#wizard-model-id', 'account-image');
  await click('Test connection');
  assert.match(mount.querySelector('.model-check')!.textContent!, /GitHub Copilot plan/);
  await click('Save & continue');
  const model = { provider: 'github-copilot', id: 'account-image', apiKeyEnv: 'GITHUB_COPILOT_OAUTH' };
  assert.deepEqual(calls.find(c => c.path === modelTest)!.body, { model, requireVision: true, configHash: 'h', secretRevision: 's' });
  assert.deepEqual(calls.find(c => c.path === '/api/onboarding/model')!.body, { model, hash: 'h', secretRevision: 's' });
  assert.ok(!calls.some(c => c.path === directory || c.path === '/api/catalog?provider=github-copilot'));
  assert.doesNotMatch(JSON.stringify(calls) + writes.join(), /fixture-key|ABCD-1234/);
});

test('the Grok login and xAI API-key draft stay separate across tests, quota errors and sign-out', async t => {
  const base = '/api/oauth/pi/xai/';
  const model = { provider: 'xai', id: 'api-image', apiKeyEnv: 'XAI_API_KEY' };
  const { show, mount, click, source, select, calls } = dom(t, path => {
    if (path === '/api/config') return { raw: { model }, hash: 'h' };
    if (path === '/api/catalog?provider=xai') return { models: [{ id: model.id, input: ['image'] }] };
    if (path === base + 'status') return piDirectory;
    if (path === base + 'logout') return { status: 'signed_out', models: [] };
    if (path === modelTest) return Response.json({ billingMode: 'subscription', provider: 'xai', category: 'quota_or_rate_limit' }, { status: 400 });
  });
  await show(html`<${ModelsPage} />`);
  assert.equal(mount.querySelector<HTMLInputElement>('#model-models-key')!.value, model.apiKeyEnv);
  assert.ok(!calls.some(c => c.path === base + 'status'));
  await source('xai');
  assert.equal(mount.querySelector('#model-models-key'), null);
  await select('#model-models-id', 'account-image');
  await click('Send a test request');
  assert.deepEqual(calls.find(c => c.path === modelTest)!.body,
    { model: { provider: 'xai', id: 'account-image', apiKeyEnv: 'XAI_OAUTH' }, requireVision: true, configHash: 'h', secretRevision: 's' });
  assert.match(mount.querySelector('.model-issue')!.textContent!, /Grok requests/);
  assert.doesNotMatch(mount.querySelector('.model-issue')!.textContent!, /ChatGPT/);
  await click('Sign out');
  assert.equal(mount.querySelector('#model-models-id'), null);
  assert.ok(mount.querySelector<HTMLButtonElement>('.model-editor .card-head .primary')!.disabled);
  await source('endpoints');
  assert.equal(mount.querySelector<HTMLInputElement>('#model-models-key')!.value, model.apiKeyEnv);
  assert.equal(mount.querySelector<HTMLSelectElement>('#model-models-id')!.value, model.id);
});

test('a saved Kimi Code subscription offers text-only models for compaction but not review', async t => {
  const model = { provider: 'kimi-coding', id: 'account-image', apiKeyEnv: 'KIMI_CODE_OAUTH' };
  const raw = { model, review: { model }, compaction: { model } };
  const { show, mount, select, click, calls } = dom(t, path => {
    if (path === '/api/config') return { raw, hash: 'h' };
    if (path === '/api/oauth/pi/kimi-coding/status') return piDirectory;
    if (path === '/api/probe/model') return { ok: true, billingMode: 'subscription', provider: model.provider, checks: {} };
  });
  await show(html`<${ModelsPage} subtab="review" />`);
  // The saved model starts a second request after the configuration arrives.
  await act(async () => { await setImmediate(); });
  assert.ok(mount.querySelector('#review-model-models-id option[value="account-text"][disabled]'));
  await show(html`<${ModelsPage} subtab="compaction" />`);
  assert.ok(mount.querySelector('#compaction-model-models-id option[value="account-text"]:not([disabled])'));
  await select('#compaction-model-models-id', 'account-text');
  await click('Probe capabilities');
  assert.deepEqual(calls.find(c => c.path === '/api/probe/model')!.body,
    { model: { ...model, id: 'account-text' }, requireVision: false, configHash: 'h', secretRevision: 's' });
  assert.ok(!calls.some(c => c.path === '/api/catalog?provider=kimi-coding'));
});

test('Kimi Code evaluation lists only account models and never submits a gateway or key', async t => {
  const { show, mount, calls, click, select, document } = dom(t, path => {
    if (path === '/api/oauth/pi/kimi-coding/status') return piDirectory;
    if (path === '/api/eval/history') return { entries: [] };
    if (path === '/api/eval/cases?role=main') return { role: 'main', cases: [{ id: 'main-case' }] };
    if (path === '/api/eval/run') return { entry: { runId: 'one', passed: 1, total: 1, score: 1 } };
  });
  await show(html`<${WorkbenchPage} overview=${{}} live=${{}} subtab="eval" />`);
  await click('Choose model');
  await select('#eval-model-source', 'kimi-coding');
  assert.ok(document.querySelector('#eval-model-id option[value="account-text"][disabled]'));
  await select('#eval-model-id', 'account-image');
  await click('Use for evaluation');
  assert.match(mount.textContent!, /uses your Kimi Code plan/);
  await click('Run 1');
  const run = calls.find(c => c.path === '/api/eval/run')!.body;
  assert.deepEqual(run.model, { provider: 'kimi-coding', id: 'account-image', apiKeyEnv: 'KIMI_CODE_OAUTH' });
  assert.equal(run.configHash, 'h');
  assert.equal(run.secretRevision, 's');
  assert.ok(!('apiKey' in run));
  assert.ok(!calls.some(c => c.path === directory || c.path === '/api/catalog?provider=kimi-coding'));
});

test('the primary editor restores both menu levels and the gateway after a plan selection', async t => {
  const model = { provider: 'gateway', api: 'openai-responses', baseUrl: 'https://gateway.example/v1',
    id: 'vision', apiKeyEnv: 'GATEWAY_KEY', input: ['text', 'image'], contextWindow: 131072, maxTokens: 32768 };
  const { show, mount, source, select, calls } = dom(t, path => {
    if (path === '/api/config') return { raw: { model }, effective: { model }, hash: 'h' };
  });
  await show(html`<${ModelsPage} />`);
  const editor = mount.querySelector('.model-editor')!;
  const choices = (selector: string) => [...editor.querySelectorAll(selector)].map(button => button.getAttribute('value'));
  assert.deepEqual(choices('.model-choices button'), ['deepseek', 'plan', 'github-copilot', 'xai', 'kimi-coding', 'endpoints']);
  assert.deepEqual(choices('.endpoint-choices button'), ['catalog', 'local', 'custom']);
  const selected = () => choices('.model-choice button[aria-pressed=true]');
  assert.deepEqual(selected(), ['endpoints', 'custom']);
  assert.equal(editor.querySelector('.chatgpt-panel, .deepseek-panel'), null);
  assert.equal(editor.querySelector('.fields input')?.id, 'field-model.baseUrl');
  assert.ok(!calls.some(c => c.path === statusPath || c.path === directory));
  await source('plan');
  await select('#model-models-id', 'z-new');
  assert.deepEqual(selected(), ['plan']);
  assert.ok(editor.querySelector('.model-routes[hidden]'));
  await source('endpoints');
  assert.deepEqual(selected(), ['endpoints', 'custom']);
  assert.ok(!editor.querySelector('.model-routes[hidden]'));
  assert.equal(editor.querySelector<HTMLInputElement>('[id="field-model.baseUrl"]')!.value, model.baseUrl);
  assert.equal(editor.querySelector<HTMLInputElement>('#model-models-id')!.value, model.id);
  assert.equal(editor.querySelector<HTMLInputElement>('#model-models-key')!.value, model.apiKeyEnv);
  assert.equal(editor.querySelector('.chatgpt-panel'), null);
  assert.ok(!calls.some(c => c.method === 'PUT' || c.path === modelTest));
});

test('DeepSeek sign-in uses only the official account and preserves a same-name custom endpoint', async t => {
  const model = { provider: 'deepseek', api: 'openai-completions', baseUrl: 'https://gateway.example/v1',
    id: 'gateway-vision', apiKeyEnv: 'GATEWAY_KEY', input: ['text', 'image'], contextWindow: 131072, maxTokens: 32768 };
  const { show, mount, source, calls, click, opens } = dom(t, path => {
    if (path === '/api/config') return { raw: { model }, effective: { model }, hash: 'h' };
    if (path === '/api/catalog') return { providers: ['deepseek'], visionProviders: [
      { id: 'deepseek', defaultModel: 'catalog-vision', apiKeyEnv: 'DEEPSEEK_API_KEY' },
    ] };
    if (path === '/api/catalog?provider=deepseek') return { models: [{ id: 'catalog-vision', input: ['text', 'image'] }] };
    if (path === '/api/oauth/deepseek/status') return { status: 'ok', secretRevision: 's' };
    if (path.startsWith('/api/deepseek/balance')) return { source: 'oauth', balances: [] };
    if (path === modelTest) return { ok: true };
  });
  await show(html`<${ModelsPage} />`);
  assert.ok(!calls.some(c => c.path.includes('/oauth/')));
  await source('deepseek');
  assert.ok(mount.querySelector('.deepseek-account'));
  assert.equal(mount.querySelector('#model-models-provider, #model-models-key'), null);
  assert.equal(opens(), 0);
  await click('Send a test request');
  assert.deepEqual(calls.find(c => c.path === modelTest)?.body.model,
    { provider: 'deepseek', id: 'catalog-vision', apiKeyEnv: 'DEEPSEEK_PLATFORM_OAUTH' });
  await source('endpoints');
  assert.equal(mount.querySelector<HTMLInputElement>('[id="field-model.baseUrl"]')!.value, model.baseUrl);
  assert.equal(mount.querySelector<HTMLInputElement>('#model-models-key')!.value, model.apiKeyEnv);
  assert.ok(!calls.some(c => c.method === 'PUT' || c.path.endsWith('/start')));
});

test('a saved ChatGPT plan opens a blank manual endpoint or the OpenAI key route explicitly', async t => {
  const model = { provider: 'openai', id: 'a-known', apiKeyEnv: CHATGPT };
  const { show, mount, source, calls, click } = dom(t, path => {
    if (path === '/api/config') return { raw: { model }, effective: { model }, hash: 'h' };
  });
  await show(html`<${ModelsPage} />`);
  const selected = () => mount.querySelector('.endpoint-choices [aria-pressed=true]')?.getAttribute('value');
  assert.ok(mount.querySelector('.model-routes[hidden]'));
  await source('endpoints');
  assert.equal(selected(), 'custom');
  assert.equal(mount.querySelector<HTMLInputElement>('[id="field-model.baseUrl"]')!.value, '');
  assert.equal(mount.querySelector<HTMLInputElement>('#model-models-id')!.value, '');
  assert.ok(!mount.querySelector('#model-models-key')?.textContent?.includes(CHATGPT));
  await source('plan');
  await click('Use OpenAI API key');
  assert.equal(selected(), 'catalog');
  assert.equal(mount.querySelector<HTMLInputElement>('#model-models-key')!.value, 'OPENAI_API_KEY');
  assert.ok(!calls.some(c => c.method === 'PUT' || c.path === modelTest || c.path.endsWith('/start')));
});

test('selecting DeepSeek in the catalog uses its default and survives a ChatGPT preview', async t => {
  const { show, mount, click, source, select, calls } = dom(t, path => {
    if (path === '/api/setup/local-probes') return { env: { DEEPSEEK_API_KEY: true }, probes: [] };
    if (path === '/api/catalog') return { providers: ['openai', 'deepseek'], visionProviders: [
      { id: 'deepseek', defaultModel: 'catalog-vision', apiKeyEnv: 'DEEPSEEK_API_KEY' },
    ] };
    if (path === '/api/catalog?provider=deepseek') return { models: [
      { id: 'catalog-vision', name: 'Current vision model', input: ['text', 'image'] },
    ] };
    if (path === modelTest) return { ok: true, vision: 'accepted', toolCalling: 'verified', latencyMs: 31, billingMode: 'api' };
  });
  await show(html`<${ModelsPage} />`);
  await select('#model-models-provider', 'deepseek');
  assert.match(mount.querySelector('#model-models-id')!.textContent!, /Current vision model/);
  await click('Send a test request');
  assert.deepEqual(calls.find(c => c.path === modelTest)?.body, {
    model: { id: 'catalog-vision', provider: 'deepseek', apiKeyEnv: 'DEEPSEEK_API_KEY' },
    requireVision: true, useEnvironment: true, configHash: 'h', secretRevision: 's',
  });
  await source('plan');
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 0);
  assert.equal(mount.querySelectorAll('.chatgpt-panel').length, 1);
  assert.ok(mount.querySelector('.plan-models option[value="a-known"]'));
  await source('endpoints');
  assert.equal(mount.querySelector<HTMLInputElement>('#model-models-key')!.value, 'DEEPSEEK_API_KEY');
  assert.ok(!calls.some(c => c.method === 'PUT'));
});

test('model editor retains the API draft and discards test results that cross accounts, with no credential writes', async t => {
  let active = signed('a');
  const late = deferred<any>();
  const { show, mount, click, source, select, calls, update } = dom(t, path => {
    if (path === statusPath) return active;
    if (path === modelTest) return late.promise;
    if (path === '/api/probe/model') return { billingMode: 'subscription', ok: true, checks: {} };
  });
  await show(html`<${ModelsPage} />`);
  await source('plan');
  await select('#model-models-id', 'z-new');
  await click('Probe capabilities');
  assert.match(mount.textContent!, /Capability probe passed/);
  await click('Send a test request');
  active = signed('b');
  await click('Refresh status');
  await update(() => late.resolve({ ...estimate, ms: 10101 }));
  assert.doesNotMatch(mount.textContent!, /10101|Capability probe passed/);
  await source('endpoints');
  assert.equal(mount.querySelector<HTMLInputElement>('#model-models-key')?.value, 'SAVED_KEY');
  assert.ok(!calls.some(c => c.method === 'PUT' || c.path === '/api/onboarding/model'));
  assert.equal(calls.filter(c => c.path === modelTest).length, 1);
});

test('connection pricing preserves zero, unknown currency, small positives and source, never usage.cost', async t => {
  const { show, mount } = dom(t);
  const price = async (data: any) => {
    await show(html`<${Estimate} result=${{ ...data, usage: { cost: { total: 777 } } }} />`);
    assert.doesNotMatch(mount.textContent!, /777/);
    return mount.textContent!;
  };
  assert.match(await price({ ...estimate, estimatedCost: 0, priceSource: 'configured' }), /\$0\.00 USD · Configured rate/);
  assert.match(await price(estimate), /0\.00000023 USD · Catalog rate/);
  assert.match(await price({ ...estimate, estimatedCost: null, currency: 'CNY', priceSource: null }), /— CNY$/);
  assert.equal(await price({}), '');
});

test('mixed billing keeps both rows, one authoritative purpose total and both daily points', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mixed-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, 'usage.db');
  const now = Date.UTC(2026, 11, 28, 9);
  seedMixedUsage(database, now);
  const reader = new LifeReader(database);
  const usage = (window: '24h' | '7d' | '30d', pricing = mixedPricing) => reader.modelUsage(now, { pricing, window });
  const mixed = usage('7d');
  assertMixedUsage(mixed);
  assertMixedUsage(usage('30d'));
  let data: Partial<typeof mixed> = mixed;
  const { show, mount, click } = dom(t, path => path.startsWith('/api/model-usage') ? data : mixedPricing);
  await show(html`<${AnalyticsPage} />`);
  assert.match(mount.textContent!, /Combined estimates include/);
  assert.match(mount.querySelector('.stats')!.textContent!, /3\.00K.*1\.80K.*600.*600.*\$0\.012.*2 priced calls/);
  const purpose = () => mount.querySelector('.purpose-tile')!;
  assert.match(purpose().textContent!, /100% of tokens.*3\.00K.*2 calls.*25\.0%.*\$0\.012/);
  assert.match(purpose().textContent!, /Includes ChatGPT plan.*API-equivalent/);
  assert.equal(mount.querySelectorAll('.purpose-tile .plan-estimate').length, 1);
  for (const table of mount.querySelectorAll('.plan-usage')) {
    assert.equal(table.querySelectorAll('tbody tr').length, 2);
    assert.equal(table.querySelectorAll('td .plan-estimate').length, 1);
    for (const row of table.querySelectorAll('tbody tr')) assert.match(row.textContent!, /\$0\.0060/);
  }
  const titles = () => [...mount.querySelectorAll('.chart-col title')].map(node => node.textContent!);
  assert.equal(titles().filter(text => /1 call, 1,500 tokens.*\$0\.0060/.test(text)).length, 2);
  assert.doesNotMatch(mount.textContent!, /1 calls|9999/);
  data = usage('24h');
  await click('Refresh');
  assert.match(purpose().textContent!, /1\.50K/);
  assert.equal(purpose().querySelector('.row.mono span')!.textContent, '1 call');
  assert.equal(mount.querySelectorAll('.stat-sub')[1]!.textContent, '1 priced call');
  assert.doesNotMatch(mount.textContent!, /1 (priced )?calls|Combined estimates/);

  // Model rows may lack rates and per-model estimates.
  // Aggregate amounts must still come from the server.
  data = { ...mixed, modelGroups: mixed.modelGroups.map(({ estimatedCost, cacheHitRate, ...row }) => row) as typeof mixed.modelGroups, topRequests: [] };
  await click('Refresh');
  assert.equal(mount.querySelectorAll('td .plan-estimate').length, 1);
  assert.match(purpose().textContent!, /2 calls.*\$0\.012/);
  data = { ...data, modelGroups: data.modelGroups!.map(({ billingMode, ...row }) => row) };
  await click('Refresh');
  assert.doesNotMatch(mount.textContent!, /API-equivalent/);
});

test('Grok subscription usage is not attributed or linked to ChatGPT, even alongside API calls', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'grok-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, 'usage.db');
  const now = Date.UTC(2026, 11, 28, 9);
  seedMixedUsage(database, now);
  const data = new LifeReader(database).modelUsage(now, { pricing: mixedPricing, window: '7d' });
  for (const row of [...data.modelGroups, ...data.topRequests]) if (row.billingMode) row.provider = 'xai';
  const { show, mount } = dom(t, path => path.startsWith('/api/model-usage') ? data : mixedPricing);
  const overview = { status: { billingMode: 'subscription', model: 'xai/account-image' }, onboarding: { modelKeyEnv: 'XAI_OAUTH' } };
  await show(html`<${AnalyticsPage} overview=${overview} />`);
  assert.match(mount.querySelector('.plan-summary')!.textContent!, /include Grok plan usage/);
  assert.match(mount.querySelector('td .plan-estimate')!.textContent!, /Grok plan/);
  assert.doesNotMatch(mount.textContent!, /ChatGPT/);
});

test('model usage preserves missing, zero and tiny subscription estimates, including non-USD totals', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-rates-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, 'usage.db');
  const now = Date.UTC(2026, 11, 28, 9);
  seedMixedUsage(database, now);
  const reader = new LifeReader(database);
  const report = (input?: number) => reader.modelUsage(now, { window: '24h', pricing: { currency: 'CNY',
    models: input == null ? {} : { 'openai/gpt-4.1': { input, cacheRead: 0, cacheWrite: 0, output: 0 } } } });
  let data = report();
  const { show, mount, click } = dom(t, path => path.startsWith('/api/model-usage') ? data : { currency: 'CNY', models: {} });
  await show(html`<${AnalyticsPage} />`);
  for (const [input, expected] of [[undefined, '—'], [0, '¥0.00'], [.00025, '¥0.000000225']] as const) {
    data = report(input);
    await click('Refresh');
    assert.equal(mount.querySelectorAll('.stat-value')[1]!.textContent, expected);
    for (const cell of mount.querySelectorAll('.plan-usage tbody tr td:last-child')) assert.equal(cell.textContent, expected);
    assert.ok(mount.querySelector('.purpose-tile')!.textContent!.includes(expected));
    assert.doesNotMatch(mount.textContent!, /9999/);
  }
});

test('quota and temporary wait notices separate the retry time from the sentence', async t => {
  const { show, mount } = dom(t);
  for (const quotaExceeded of [true, false]) {
    const session = { view: { status: { retryAt: Date.UTC(2026, 11, 28, 9), quotaExceeded } } };
    await show(html`<${PlanStatus} session=${session} />`);
    assert.match(mount.textContent!, /(?:reached|paused)\. Try after /);
    assert.equal(Boolean(mount.querySelector('.primary')), quotaExceeded);
  }
});

test('eval history marks only subscription entries and does not replay the suite', async t => {
  const entry = { runId: 'one', modelId: 'one', billingMode: 'subscription', provider: 'openai', role: 'main', score: 1, passed: 1, total: 1, results: [] };
  const { show, mount, calls, click, update } = dom(t, path => {
    if (path === '/api/eval/history') return { entries: [entry, { ...entry, runId: 'two', billingMode: undefined }] };
    if (path === '/api/eval/cases?role=main') return { role: 'main', cases: [{ id: 'case' }] };
    if (path === '/api/eval/run') return { entry, report: entry };
    if (path === '/api/config') return { raw: { model: { provider: 'openai', apiKeyEnv: CHATGPT } }, hash: 'h' };
  });
  await show(html`<${WorkbenchPage} overview=${{}} live=${{}} subtab="eval" />`);
  const lines = mount.querySelectorAll('.eval-run-item');
  assert.match(lines[0]!.textContent!, /ChatGPT plan/);
  assert.doesNotMatch(lines[1]!.textContent!, /ChatGPT plan/);
  await update(() => {});
  await click('Run 1');
  const evals = calls.filter(c => c.path === '/api/eval/run');
  assert.equal(evals.length, 1);
  assert.equal(evals[0]!.body.secretRevision, 's');
  assert.equal(evals[0]!.body.configHash, 'h');
});

test('evaluation can use another ChatGPT model, retain it across suites and restore the role default', async t => {
  const saved = { provider: 'openai', id: 'a-known', apiKeyEnv: 'SAVED_KEY' };
  const { show, mount, calls, click, select, document, update } = dom(t, path => {
    if (path === '/api/config') return { raw: { model: saved, review: { model: { ...saved, id: 'review-model' } } }, hash: 'h' };
    if (path === '/api/eval/history') return { entries: [] };
    if (path === '/api/eval/cases?role=main') return { role: 'main', cases: [{ id: 'main-case' }] };
    if (path === '/api/eval/cases?role=review') return { role: 'review', cases: [{ id: 'review-case' }] };
    if (path === '/api/eval/run') return { entry: { runId: 'one', passed: 1, total: 1, score: 1 } };
  });
  await show(html`<${WorkbenchPage} overview=${{}} live=${{}} subtab="eval" />`);
  assert.equal(calls.some(c => c.path === directory), false);
  await click('Choose model');
  await select('#eval-model-source', 'chatgpt');
  await update(() => {});
  assert.equal(document.querySelector<HTMLSelectElement>('#eval-model-id')!.options.length, 3);
  await select('#eval-model-id', 'z-new');
  assert.equal(document.getElementById('field-model.samplingParams.temperature'), null);
  await select('#eval-thinking', 'high');
  await click('Use for evaluation');
  await click('Review cases');
  await update(() => {});
  assert.match(mount.querySelector('.eval-model')!.textContent!, /openai\/z-new.*high/);
  assert.match(mount.textContent!, /uses your ChatGPT plan/);
  await click('Run 1');
  const evals = () => calls.filter(c => c.path === '/api/eval/run');
  assert.equal(evals().length, 1);
  assert.deepEqual(evals()[0]!.body.caseIds, ['review-case']);
  assert.equal(evals()[0]!.body.role, 'review');
  assert.deepEqual(evals()[0]!.body.model, { ...planModel('z-new', []), reasoning: true, thinkingLevel: 'high' });
  assert.equal(evals()[0]!.body.secretRevision, 's');
  await click('Use default');
  assert.match(mount.querySelector('.eval-model')!.textContent!, /review-model/);
  assert.doesNotMatch(mount.textContent!, /uses your ChatGPT plan/);
  await click('Run 1');
  assert.equal(evals().length, 2);
  assert.ok(!('model' in evals()[1]!.body));
  assert.ok(!calls.some(c => c.method === 'PUT'));
});

test('an evaluation can change a saved gateway model and its options without copying the role configuration', async t => {
  const profile = { id: 'other', name: 'Gateway', api: 'openai-completions', apiKeyEnv: 'OTHER_KEY',
    baseUrl: 'https://gateway.invalid/v1', compat: { supportsDeveloperRole: false } };
  const primary = { provider: 'openai', id: 'a-known', apiKeyEnv: CHATGPT, headers: { 'X-Role': 'primary' } };
  const { show, mount, calls, click, select, document, window, update, writes } = dom(t, path => {
    if (path === '/api/config') return { raw: { model: primary }, hash: 'h' };
    if (path === '/api/providers') return { providers: [profile] };
    if (path === '/api/secrets') return { revision: 's', entries: [{ name: 'OTHER_KEY', set: true }] };
    if (path === directory) return { models: ['alternate'] };
    if (path === '/api/eval/history') return { entries: [] };
    if (path === '/api/eval/cases?role=main') return { role: 'main', cases: [{ id: 'first' }, { id: 'second' }] };
    if (path === '/api/eval/run') return { entry: { runId: 'one', passed: 1, total: 1, score: 1 } };
  });
  const input = (id: string, value: string) => update(() => {
    const field = document.getElementById(id) as HTMLInputElement;
    field.value = value;
    field.dispatchEvent(new window.Event('input'));
  });
  const apply = () => document.querySelector<HTMLButtonElement>('.modal-foot .primary')!;
  await show(html`<${WorkbenchPage} overview=${{}} live=${{}} subtab="eval" />`);
  await click('Choose cases');
  await click('Clear');
  await update(() => mount.querySelector<HTMLInputElement>('.eval-case-chip input')!.dispatchEvent(new window.Event('change')));
  await click('Choose model');
  await select('#eval-model-source', 'provider-other');
  assert.ok(apply().disabled);
  await click('List models');
  assert.ok(document.querySelector('#eval-endpoint-models option[value="alternate"]'));
  const list = calls.find(c => c.path === directory && c.body.providerId === 'Gateway')!;
  assert.equal(list.body.configHash, 'h');
  assert.equal(list.body.secretRevision, 's');
  await select('#eval-endpoint-models', 'alternate');
  await input('field-model.maxTokens', '200000');
  assert.ok(apply().disabled);
  await input('field-model.maxTokens', '8192');
  await input('field-model.samplingParams.temperature', '0.25');
  await select('#eval-thinking', 'low');
  await click('Use for evaluation');
  await click('Choose model');
  await input('eval-model-id', 'discarded');
  await click('Cancel');
  assert.doesNotMatch(mount.textContent!, /uses your ChatGPT plan/);
  await click('Run 1');
  const submitted = calls.filter(c => c.path === '/api/eval/run');
  assert.equal(submitted.length, 1);
  const { model, caseIds, secretRevision, configHash } = submitted[0]!.body;
  assert.deepEqual({ caseIds, secretRevision, configHash }, { caseIds: ['first'], secretRevision: 's', configHash: 'h' });
  assert.deepEqual(model, { provider: 'Gateway', id: 'alternate', apiKeyEnv: 'OTHER_KEY', baseUrl: profile.baseUrl,
    api: profile.api, compat: profile.compat, input: ['text', 'image'], contextWindow: 131072, maxTokens: 8192,
    samplingParams: { temperature: 0.25 }, reasoning: true, thinkingLevel: 'low' });
  assert.ok(!calls.some(c => c.method === 'PUT'));
  assert.deepEqual(writes, []);
});

test('a DeepSeek evaluation override requires a ready account and never repeats a stale submission', async t => {
  const account = deferred<any>();
  let revision = 's';
  const { show, mount, calls, click, select, document, update } = dom(t, path => {
    if (path === '/api/secrets') return { revision, entries: [] };
    if (path === '/api/oauth/deepseek/status') return revision === 's' ? account.promise : { status: 'ok', secretRevision: revision };
    if (path === '/api/catalog?provider=deepseek') return { models: [{ id: 'deepseek-flash', input: ['text', 'image'] }] };
    if (path === '/api/eval/cases?role=main') return { role: 'main', cases: [{ id: 'first' }] };
    if (path === '/api/eval/history') return { entries: [] };
    if (path === '/api/eval/run') {
      revision = 'new';
      return Response.json({ code: 'secret_revision_mismatch' }, { status: 409 });
    }
  });
  await show(html`<${WorkbenchPage} overview=${{}} live=${{}} subtab="eval" />`);
  await click('Choose model');
  await select('#eval-model-source', 'deepseek');
  await select('#eval-model-id', 'deepseek-flash');
  assert.ok(document.querySelector<HTMLButtonElement>('.modal-foot .primary')!.disabled);
  await update(() => account.resolve({ status: 'ok', secretRevision: 's' }));
  await click('Use for evaluation');
  await click('Run 1');
  await update(() => {});
  assert.ok(mount.querySelector<HTMLButtonElement>('.card-head .primary')!.disabled);
  await click('Load latest');
  const runs = calls.filter(c => c.path === '/api/eval/run');
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.body.secretRevision, 's');
  assert.deepEqual(runs[0]!.body.model, { provider: 'deepseek', id: 'deepseek-flash', apiKeyEnv: 'DEEPSEEK_PLATFORM_OAUTH' });
  assert.match(mount.querySelector('.eval-model')!.textContent!, /deepseek-flash/);
});

test('the workbench follows one subscription evaluation through progress read failures and stops polling on completion', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1000 });
  const run = deferred<any>();
  const cases = [{ id: 'first' }, { id: 'second' }];
  let polls = 0;
  const { show, mount, calls, click, update } = dom(t, path => {
    if (path === '/api/config') return { raw: { model: { apiKeyEnv: CHATGPT } }, hash: 'h' };
    if (path === '/api/eval/history') return { entries: [] };
    if (path === '/api/eval/cases?role=main') return { role: 'main', cases };
    if (path === '/api/eval/run') return run.promise;
    if (path.startsWith('/api/eval/progress/')) {
      polls++;
      if (polls === 1) return Response.json(null); // The account check can precede the POST.
      if (polls === 2) return Response.json({}, { status: 503 });
      if (polls === 4) return Response.json(null); // The report arrived at the server before the client.
      return { completed: 1, total: 2, caseId: 'second' };
    }
  });
  await show(html`<${WorkbenchPage} overview=${{}} live=${{}} subtab="eval" />`);
  await update(() => {});
  await click('Run 2');
  const progress = () => mount.querySelector('.eval-progress')?.textContent ?? '';
  assert.ok(mount.querySelector<HTMLButtonElement>('.eval-model button')!.disabled);
  assert.match(progress(), /0 \/ 2 completed · 0%/);
  await update(() => t.mock.timers.tick(1000));
  assert.match(progress(), /Reconnecting/);
  await update(() => t.mock.timers.tick(1000));
  assert.match(progress(), /1 \/ 2 completed · 50%/);
  assert.match(progress(), /Elapsed 2s/);
  assert.match(progress(), /Running second/);
  assert.equal(mount.querySelector('progress')!.getAttribute('aria-label'), 'Evaluation progress');
  await update(() => t.mock.timers.tick(1000));
  assert.match(progress(), /1 \/ 2 completed · 50%/);
  assert.match(progress(), /Waiting for report/);
  const requests = calls.filter(c => c.path === '/api/eval/run');
  assert.equal(requests.length, 1);
  const { progressId } = requests[0]!.body;
  assert.ok(progressId);
  assert.ok(calls.filter(c => c.path.startsWith('/api/eval/progress/'))
    .every(c => c.method === 'GET' && c.path === '/api/eval/progress/' + progressId));
  await update(() => run.resolve({ entry: { runId: 'one', passed: 1, total: 2, score: 0.5 } }));
  assert.equal(mount.querySelector('progress'), null);
  await update(() => t.mock.timers.tick(5000));
  assert.equal(polls, 4);
});

test('initial setup can log out an inactive account by ID without reading a sibling configuration', async t => {
  const status = signed();
  const { show, mount, click, select, calls } = dom(t, (path, body) => {
    if (path === statusPath) return { ...status, configHash: null };
    if (path === root + 'logout') {
      status.accounts[1]!.status = 'signed_out';
      return { ...status, revocation: 'unconfirmed', loggedOutAccountId: body.accountId };
    }
  });
  await show(html`<${ModelsPage} overview=${{ onboarding: { configExists: false } }} />`);
  await select('.plan-actions select', 'b');
  await click('Sign out');
  assert.deepEqual(calls.filter(c => c.path === root + 'logout').map(c => c.body), [{ accountId: 'b' }]);
  assert.match(mount.textContent!, /Remote sign-out unconfirmed/);
  assert.match(mount.textContent!, /Current · #1/);
  assert.ok(!calls.some(c => ['/api/config', '/api/overview', '/api/secrets', directory, modelTest].includes(c.path)));
});

test('inactive verification does not switch the active account and never includes a callback', async t => {
  const { session, state, count, bodies, view, pending } = fixture(t);
  Object.assign(state.status.accounts[1]!, { status: 'reauth_required', recovery: 'verification_pending' });
  await session.refresh();
  await setImmediate();
  await session.refresh();
  pending.set(root + 'complete', () => { state.status = signed('a'); return state.status; });
  await session.operate('verify', { accountId: 'b' });
  assert.deepEqual(bodies.get(root + 'complete'), { retryVerification: true, accountId: 'b' });
  assert.equal(count(root + 'start'), 0);
  assert.equal(view.status.accountId, 'a');
  assert.equal(view.status.accounts[1].status, 'ok');
});

test('only a pending revocation permits another explicit logout after the transport loses the result', async t => {
  const { session, state, count, pending, view } = fixture(t);
  await session.refresh();
  await setImmediate();
  pending.set(root + 'logout', () => { throw new TypeError('unsafe-echo'); });
  await session.operate('logout', { accountId: 'b' });
  await session.operate('logout', { accountId: 'b' });
  assert.equal(count(root + 'logout'), 1);
  assert.ok(view.unconfirmed);
  state.status.accounts[1]!.status = 'revoking';
  await session.refresh();
  await session.operate('logout', { accountId: 'b' });
  assert.equal(count(root + 'logout'), 2);
});

test('a newer same-account directory takes precedence over a late response and a revoked session blocks further tests', async t => {
  const { session, pending, view, count } = fixture(t);
  const old = deferred<any>();
  pending.set(directory, () => old.promise);
  await session.refresh();
  pending.set(directory, () => ({ ...listed, modelEntries: [] }));
  await session.refresh({ force: true });
  await setImmediate();
  old.resolve(listed);
  await setImmediate();
  assert.deepEqual(view.entries, []);
  assert.equal(count(directory), 2);
  pending.set(statusPath, () => { throw error(403); });
  await assert.rejects(session.run(modelTest, {}, view.version));
  assert.equal(view.fault, 403);
  assert.equal(count(modelTest), 0);
});

test('the operator can retry a pending registration with an empty body and reopen only the current attempt', async t => {
  const { session, state, bodies, count } = fixture(t);
  state.status.registrationPending = true;
  await session.refresh();
  await setImmediate();
  await session.operate('start');
  assert.equal(count(root + 'start'), 0, 'first-time login must not silently resume another registration');
  await session.operate('restart');
  assert.deepEqual(bodies.get(root + 'start'), {});
  await session.openBrowser();
  assert.equal(state.opens, 2);
  assert.equal(count(root + 'start'), 1);
  state.hash = 'different';
  await session.openBrowser();
  assert.equal(state.opens, 2);
  assert.equal(count(root + 'complete'), 0);
});

test('a failed desktop opener cannot expose sensitive data to a toast or a log', async t => {
  const { document, window, show, click, source, calls, writes, update } = dom(t, path => {
    if (path === statusPath) return out;
    if (path === root + 'start') return login();
  });
  const { Toasts } = await import('../../src/webui/public/lib.js');
  let opens = 0, logged = false;
  for (const method of ['error', 'warn', 'log'] as const) t.mock.method(console, method, (...args: unknown[]) => {
    if (sensitive.test(args.join())) logged = true;
  });
  const shell = window as any;
  shell.__TAURI_INTERNALS__ = { invoke: () => { opens++; throw new Error(login().authUrl); } };
  t.after(() => { delete shell.__TAURI_INTERNALS__; });
  await show(html`<div><${ModelsPage} /><${Toasts} /></div>`);
  await source('plan');
  await update(() => {});
  await click('Continue with ChatGPT');
  assert.equal(opens, 1);
  assert.equal(calls.filter(c => c.path === root + 'start').length, 1);
  assert.ok(!logged && !sensitive.test(document.body.innerHTML + writes.join()));
  assert.match(document.body.textContent!, /Could not open the browser/);
});

test('leaving the OpenAI method invalidates a late start even when another role uses a plan', async t => {
  const late = deferred<any>();
  const raw = { model: { provider: 'openai', id: 'a-known', apiKeyEnv: 'SAVED_KEY' },
    review: { model: { provider: 'openai', id: 'a-known', apiKeyEnv: CHATGPT } } };
  const { show, click, source, calls, update, opens, mount } = dom(t, path => {
    if (path === '/api/config') return { raw, effective: raw, hash: 'h' };
    if (path === statusPath) return out;
    if (path === root + 'start') return late.promise;
  });
  await show(html`<${ModelsPage} />`);
  await source('plan');
  await update(() => {});
  await click('Continue with ChatGPT');
  await source('endpoints');
  await update(() => late.resolve(login()));
  assert.equal(calls.filter(c => c.path === root + 'start').length, 1);
  assert.equal(opens(), 0);
  assert.equal(mount.querySelector<HTMLInputElement>('#model-models-key')?.value, 'SAVED_KEY');
  assert.ok(!calls.some(c => c.method === 'PUT'));
});

test('a plan draft or pending restart cannot masquerade as the running model roles', async t => {
  const { show, mount, update, select } = dom(t, path => {
    if (path === '/api/config') {
      const raw = { model: { provider: 'openai', id: 'a-known', apiKeyEnv: CHATGPT },
        review: { model: { provider: 'openai', id: 'a-known', apiKeyEnv: 'REVIEW_KEY' } } };
      return { raw, effective: raw, hash: 'h' };
    }
  });
  const state = { config: { valid: true, hash: 'h' }, daemon: { running: true, changed: [] as string[], startedAt: 100 },
    status: { ready: true, billingMode: 'subscription' } };
  const page = (overview = state, stale = false) => show(html`<${ModelsPage} overview=${overview} stale=${stale} />`);
  const label = () => mount.querySelector('.plan-roles')!.textContent!;
  await page();
  await update(() => {});
  assert.match(label(), /Using ChatGPT plan for Primary, Primary compaction/);
  assert.doesNotMatch(label(), /Review/);
  await page({ ...state, daemon: { ...state.daemon, changed: ['config'] } });
  assert.match(label(), /Pending restart/);
  assert.doesNotMatch(label(), /Using/);
  await page(state, true);
  assert.doesNotMatch(label(), /Using/);
  await page({ ...state, status: { ready: true, billingMode: '' } });
  assert.doesNotMatch(label(), /Using/);
  await page();
  await select('#model-models-id', 'z-new');
  assert.match(label(), /Selected for/);
  assert.doesNotMatch(label(), /Using/);
});

for (const when of ['before', 'during', 'waiting']) test('pending registration disappears ' + when + ' start without retargeting the current account', async t => {
  const status = { ...signed(), registrationPending: true };
  const { click, source, show, mount, calls, opens, update } = dom(t, path => {
    if (path === statusPath) return status;
    if (path === root + 'start') {
      if (when === 'during') status.registrationPending = false;
      return login();
    }
  });
  await show(html`<${ModelsPage} />`);
  await source('plan');
  await update(() => {});
  if (when === 'before') status.registrationPending = false;
  await click('Restart pending sign-in');
  if (when === 'waiting') {
    assert.equal(opens(), 1);
    status.registrationPending = false;
    await click('Open browser again');
  }
  const requests = calls.filter(c => c.path === root + 'start');
  assert.equal(requests.length, when === 'before' ? 0 : 1);
  if (requests.length) assert.deepEqual(requests[0]?.body, {});
  assert.equal(opens(), when === 'waiting' ? 1 : 0);
  assert.ok(!mount.querySelector('.plan-wait'));
  assert.equal(calls.filter(c => c.path === root + 'complete').length, 0);
  assert.doesNotMatch(mount.textContent!, /Restart pending sign-in/);
});

for (const [id, transition] of [['a', 'revoking'], ['a', 'signed_out'], ['b', 'signed_out'], ['b', 'revoking']] as const) {
  test('logout invalidates a waiting attempt and its detached controls: ' + id + ' ' + transition, async t => {
    let status = signed();
    const { click, source, select, show, mount, calls, opens, update } = dom(t, path => {
      if (path === statusPath) return status;
      if (path === root + 'start') return login();
    });
    await show(html`<${ModelsPage} />`);
    await source('plan');
    await update(() => {});
    if (id === 'b') await select('.plan-actions select', id);
    await click(id === 'a' ? 'Sign in again' : 'Switch account');
    await click('Paste return');
    const input = mount.querySelector<HTMLInputElement>('.plan-paste input')!;
    input.value = paste();
    const reopen = mount.querySelector<HTMLButtonElement>('.plan-wait .row button')!;
    const confirm = mount.querySelector<HTMLButtonElement>('.plan-paste button')!;
    assert.equal(opens(), 1);
    if (id === 'a') status = signed(id, transition);
    else status.accounts[1]!.status = transition;
    await click('Refresh status');
    assert.equal(Boolean(input.value), false);
    assert.ok(!mount.querySelector('.plan-wait'));
    if (id === 'a') status = signed(id, 'signed_out');
    else status.accounts[1]!.status = 'signed_out';
    await click('Refresh status');
    await click('Continue with ChatGPT');
    assert.equal(opens(), 2);
    await update(() => { reopen.click(); confirm.click(); });
    assert.equal(opens(), 2);
    assert.equal(calls.filter(c => c.path === root + 'complete').length, 0);
    assert.equal(calls.filter(c => c.path === root + 'start').at(-1)?.body.accountId, id);
    assert.ok(mount.querySelector('.plan-wait'));
  });
}

test('logout discovered during reopen or paste cancels the attempt, while a temporary refresh does not', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { session, state, count, view, pending } = fixture(t);
  for (const mode of ['reopen', 'paste']) {
    state.status = signed();
    await session.refresh();
    await setImmediate();
    await session.operate('start', { accountId: 'b' });
    const initialOpens = state.opens;
    state.status = signed('a', 'reauth_required', 'verification_pending');
    await session.refresh();
    assert.equal(view.waiting, true);
    state.status = signed();
    await session.refresh();
    assert.equal(view.waiting, true);
    state.status.accounts[1]!.status = 'signed_out';
    if (mode === 'reopen') await session.openBrowser();
    else await session.operate('paste', { redirectUrl: paste() });
    await setImmediate();
    assert.equal(view.waiting, false);
    assert.equal(state.opens, initialOpens);
    assert.equal(count(root + 'complete'), 0);
    const reads = count(statusPath);
    t.mock.timers.tick(610_000);
    await setImmediate();
    assert.equal(count(statusPath), reads);
  }
  state.status = signed();
  await session.refresh();
  await setImmediate();
  await session.operate('start', { accountId: 'b' });
  const opens = state.opens;
  const late = deferred<any>();
  pending.set(statusPath, () => late.promise);
  const reopening = session.openBrowser();
  pending.delete(statusPath);
  state.status.accounts[1]!.status = 'revoking';
  await session.refresh();
  late.resolve(signed());
  await reopening;
  assert.equal(state.opens, opens);
  assert.equal(view.waiting, false);
});

for (const resolution of ['Undo', 'Apply']) test('pending desktop proxy blocks plan test and save until ' + resolution, async t => {
  const { show, settings, click, mount, calls, select } = dom(t, (path, body) => {
    if (path === '/api/desktop/settings') return { proxy: { mode: 'direct' }, proxyChanged: true };
    if (path === '/api/onboarding/model') return { config: { raw: { ...settings, model: body.model }, hash: 'next' }, secrets: { entries: [], revision: 's' } };
  });
  const overview = { lang: 'en', desktop: { desktop: true, proxy: { mode: 'system' } }, onboarding: { configExists: true, modelReady: false } };
  await show(html`<${OnboardingWizard} overview=${overview} />`);
  await click('Sign in with ChatGPT');
  await select('#wizard-model-id', 'z-new');
  await select('#wizard-proxy', 'direct');
  const counts = () => [modelTest, '/api/onboarding/model', '/api/desktop/settings'].map(path => calls.filter(c => c.path === path).length);
  await click('Test connection');
  assert.deepEqual(counts(), [0, 0, 0]);
  assert.match(mount.textContent!, /Apply or undo/);
  await click('Save & continue');
  assert.ok(mount.querySelector('[data-step="2"]'));
  assert.match(mount.textContent!, /Apply or undo/);
  assert.deepEqual(counts(), [0, 0, 0]);
  await click(resolution);
  const writes = resolution === 'Apply' ? 1 : 0;
  assert.deepEqual(counts(), [0, 0, writes]);
  await click('Test connection');
  await click('Save & continue');
  assert.deepEqual(counts(), [1, 1, writes]);
  assert.ok(mount.querySelector('[data-step="3"]'));
  for (const c of calls.filter(c => c.path === modelTest || c.path === '/api/onboarding/model')) {
    assert.equal(c.body.model.id, 'z-new');
    assert.equal(c.body.model.apiKeyEnv, CHATGPT);
    assert.ok(!('apiKey' in c.body));
  }
});

for (const plan of [false, true]) for (const failed of [false, true]) {
  test(`proxy-blocked retest preserves the ${failed ? 'failed' : 'untested'} ${plan ? 'plan' : 'key'} draft`, async t => {
    let tested = 0;
    const save = '/api/onboarding/model';
    const { show, mount, select, click, calls, settings, update, window } = dom(t, (path, body) => {
      if (path === '/api/catalog?provider=openai') return { models: models.map(m => ({ id: m.slug, input: ['text', 'image'] })) };
      if (path === '/api/secrets') return { revision: 's', entries: [{ name: 'SAVED_KEY', set: true }] };
      if (path === modelTest) {
        if (++tested === 1) return Response.json({ error: 'Test failed' }, { status: 400 });
        return { ...(plan ? estimate : {}), text: 'OK' };
      }
      if (path === save) return { config: { raw: { ...settings, model: body.model }, hash: 'next' }, secrets: { entries: [], revision: 's' } };
    });
    if (plan) settings.model.apiKeyEnv = CHATGPT;
    const overview = { lang: 'en', desktop: { desktop: true, proxy: { mode: 'system' } }, onboarding: { configExists: true, modelReady: false } };
    await show(html`<${OnboardingWizard} overview=${overview} />`);
    await update(() => {});
    await select('#wizard-model-id', 'z-new');
    const key = mount.querySelector<HTMLInputElement>('#wizard-api-key');
    if (!plan) await update(() => { key!.value = 'fixture-key'; key!.dispatchEvent(new window.Event('input')); });
    const counts = () => [modelTest, save, '/api/desktop/settings'].map(path => calls.filter(c => c.path === path).length);
    if (failed) await click('Test connection');
    await select('#wizard-proxy', 'direct');
    await click('Test connection');
    assert.match(mount.querySelector('#wizard-proxy-error')!.textContent!, /Apply or undo/);
    await click('Undo');
    assert.deepEqual(counts(), [Number(failed), 0, 0]);
    assert.ok(plan ? !key : key?.value === 'fixture-key');
    if (failed) {
      await click('Save & continue');
      assert.deepEqual(counts(), [1, 0, 0]);
      assert.ok(mount.querySelector('[data-step="2"]'));
      assert.match(mount.textContent!, /last connection\/vision test failed/);
      await click('Test connection');
      assert.deepEqual(counts(), [2, 0, 0]);
    }
    await click('Save & continue');
    assert.deepEqual(counts(), [failed ? 2 : 0, 1, 0]);
    assert.ok(mount.querySelector('[data-step="3"]'));
    const saved = calls.find(c => c.path === save)!.body;
    assert.equal(saved.model.id, 'z-new');
    assert.ok(plan ? !('apiKey' in saved) : saved.apiKey === 'fixture-key');
  });
}

for (const mode of ['key', 'plan', 'account']) for (const first of ['probe', 'test']) {
  test('new target accepts exactly one click while an old ' + first + ' is pending: ' + mode, async t => {
    const old = deferred<any>(), next = deferred<any>();
    let active = signed(), requests = 0;
    const { show, mount, click, source, select, update, calls } = dom(t, path => {
      if (path === statusPath) return active;
      if (path === '/api/catalog?provider=openai') return { models: models.map(row => ({ id: row.slug, input: ['text', 'image'] })) };
      if (path === modelTest || path === '/api/probe/model') return ++requests === 1 ? old.promise : next.promise;
    });
    await show(html`<${ModelsPage} />`);
    if (mode !== 'key') {
      await source('plan');
      await update(() => {});
      await select('#model-models-id', 'a-known');
    }
    await click(first === 'test' ? 'Send a test request' : 'Probe capabilities');
    assert.equal(requests, 1);
    if (mode === 'account') {
      active = signed('b');
      await click('Refresh status');
    } else await select('#model-models-id', 'z-new');
    const send = mount.querySelector<HTMLButtonElement>('.model-editor .card-head button.primary')!;
    assert.ok(!send.disabled);
    await update(() => { send.click(); send.click(); });
    assert.equal(requests, 2);
    const sent = calls.filter(c => c.path === modelTest).at(-1)!.body;
    assert.equal(sent.model.id, mode === 'account' ? 'a-known' : 'z-new');
    assert.equal(sent.model.apiKeyEnv, mode === 'key' ? 'SAVED_KEY' : CHATGPT);
    await update(() => old.resolve({ ok: true, ms: 99112, checks: {} }));
    assert.ok(send.disabled);
    await update(() => send.click());
    assert.equal(requests, 2);
    await update(() => next.resolve({ ...mode === 'key' ? {} : estimate, text: 'Connected', ms: 11299 }));
    assert.match(mount.textContent!, /11299/);
    assert.doesNotMatch(mount.textContent!, /99112|Capability probe passed/);
    assert.equal(requests, 2);
  });
}

test('mixed usage distinguishes a missing plan rate from zero, tiny and unknown amounts per purpose', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'partial-plan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, 'usage.db');
  const now = Date.UTC(2026, 11, 28, 9);
  seedMixedUsage(database, now, 'different');
  const reader = new LifeReader(database);
  const report = (input?: number, key = true) => reader.modelUsage(now, { window: '7d', pricing: {
    currency: 'CNY', models: {
      ...(key ? mixedPricing.models : {}),
      ...(input == null ? {} : { 'openai/different': { input, output: 0, cacheRead: 0, cacheWrite: 0 } }),
    },
  } });
  let data = report();
  const { show, mount, click, calls } = dom(t, path => path.startsWith('/api/model-usage') ? data : mixedPricing);
  await show(html`<${AnalyticsPage} overview=${{ status: { billingMode: 'subscription' } }} />`);
  const summary = () => mount.querySelector('.plan-summary')!.textContent!;
  const label = () => mount.querySelector('.purpose-tile .plan-estimate')!.textContent!;
  assert.equal(data.cost?.total, .006);
  assert.equal(data.cost?.coveredCalls, 1);
  assert.equal(data.cost?.unpricedCalls, 1);
  assert.equal(data.modelGroups.find(g => g.billingMode)?.estimatedCost, null);
  assert.equal(data.byPurpose[0]!.estimatedCost, .006);
  assert.equal(mount.querySelectorAll('.stat-value')[1]!.textContent, '¥0.0060');
  assert.match(mount.querySelector('.purpose-tile')!.textContent!, /3\.00K.*2 calls.*¥0\.0060/);
  for (const text of [summary(), label()]) {
    assert.match(text, /ChatGPT plan.*excluded/i);
    assert.doesNotMatch(text, /include/i);
  }
  assert.equal(mount.querySelectorAll('td .plan-estimate').length, 2);
  for (const price of [0, .00025]) {
    data = report(price);
    await click('Refresh');
    assert.equal(data.cost?.coveredCalls, 2);
    assert.match(summary(), /Combined estimates include/);
    assert.match(label(), /Includes ChatGPT plan/);
    const expected = price === 0 ? '¥0.00' : '¥0.000000225';
    for (const row of mount.querySelectorAll('td .plan-estimate')) assert.equal(row.closest('tr')!.lastElementChild!.textContent, expected);
  }
  data = report(undefined, false);
  await click('Refresh');
  assert.equal(data.cost, null);
  assert.equal(mount.querySelectorAll('.stat-value')[1]!.textContent, '—');
  for (const text of [summary(), label()]) assert.match(text, /ChatGPT plan.*excluded/i);
  assert.ok(calls.every(call => call.method === 'GET' && (call.path.startsWith('/api/model-usage') || call.path === '/api/pricing')));
});

test('priced review usage never attributes a missing subscription rate to the main purpose', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'plan-by-purpose-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'usage.db');
  const now = Date.UTC(2026, 11, 28, 9);
  seedMixedUsage(db, now, 'missing-price', true);
  const pricing = { ...mixedPricing, currency: 'CNY' };
  const data = new LifeReader(db).modelUsage(now, { window: '7d', pricing });
  assert.deepEqual(data.cost, { total: .012, currency: 'CNY', coveredCalls: 2, unpricedCalls: 1 });
  const { show, mount } = dom(t, path => path.startsWith('/api/model-usage') ? data : pricing);
  await show(html`<${AnalyticsPage} />`);
  assert.match(mount.querySelector('.plan-summary')!.textContent!, /Combined estimates include.*Unpriced usage excluded/);
  const purposes = mount.querySelectorAll('.purpose-tile');
  assert.match(purposes[0]!.textContent!, /2 calls.*¥0\.0060.*ChatGPT plan usage excluded/);
  assert.match(purposes[1]!.textContent!, /1 call.*¥0\.0060.*ChatGPT plan · API-equivalent estimate/);
  assert.ok(!purposes[2]!.querySelector('.plan-estimate'));
});
