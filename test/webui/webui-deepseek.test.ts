import { deferred } from '../helpers/runtime.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createDeepSeekSession } from '../../src/webui/public/deepseek-session.js';
import { canUseEnvironment, credentialBinding, savedModelTargets, walletTarget, sameCredentialTarget } from '../../src/webui/public/model-setup.js';
import { readBalance } from '../../src/webui/public/deepseek-oauth.js';

const base = '/api/oauth/deepseek/';
const credentials = { configHash: 'h', secretRevision: 'r' };
const authUrl = 'https://platform.deepseek.com/dsh/authorize?state=private-state';
const login = { sessionId: 'private-session', authUrl, redirectUri: 'http://localhost:4567/oauth/callback', expiresAt: Date.now() + 60_000 };
const status = (phase = 'waiting', sessionId = login.sessionId) => ({
  billingMode: 'prepaid', status: 'ok', apiKeySet: true, attempt: { sessionId, phase, expiresAt: login.expiresAt },
});

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls: { path: string; options: any }[] = [];
  const opens: unknown[] = [];
  const revisions: string[] = [];
  const state = {
    read: async () => status('succeeded', 'previous'), cancel: () => status('cancelled'), start: () => login,
    secrets: async () => ({ entries: [], revision: 'r2' }), revocation: 'confirmed', failOpener: false,
  };
  const session = createDeepSeekSession({
    notify() {}, onSecrets: (s: { revision: string }) => revisions.push(s.revision),
    open: async (url: string, options: unknown) => {
      opens.push([url, options]);
      if (state.failOpener) throw new Error(url);
    },
    request: async (path: string, options: any) => {
      calls.push({ path, options });
      if (path === base + 'start') return state.start();
      if (path === base + 'status') return state.read();
      if (path === base + 'cancel') return state.cancel();
      if (path === base + 'logout') return { status: 'signed_out', revocation: state.revocation };
      if (path === '/api/secrets') return state.secrets();
      throw new Error('Unexpected request');
    },
  } as any);
  t.after(() => {
    session.dispose();
    for (const { path, options } of calls) {
      assert.equal(options.sensitive, true, path);
      assert.equal(options.method ?? 'GET', path === base + 'status' || path === '/api/secrets' ? 'GET' : 'POST');
    }
    assert.doesNotMatch(JSON.stringify(session.view), /private-|authorize/);
  });
  const tick = async (ms = 2000) => { t.mock.timers.tick(ms); await setImmediate(); };
  const start = () => session.operate('start', credentials);
  return { session, state, calls, opens, revisions, start, tick, view: session.view };
}

test('DeepSeek opens privately once, polls locally every two seconds, and waits for the new credential revision', async t => {
  const { session, state, calls, opens, revisions, start, tick, view } = fixture(t);
  state.read = async () => status();
  await Promise.all([start(), start()]);
  assert.deepEqual(opens, [[authUrl, { privateUrl: true }]]);
  assert.deepEqual(calls[0]!.options.body, credentials);
  assert.doesNotMatch(JSON.stringify(view), /private-|authorize/);
  await tick(1999);
  assert.equal(calls.length, 1);
  await tick(1);
  state.read = async () => status('exchanging');
  await tick();
  assert.ok(view.pending && !session.ready());
  const fresh = deferred<{ entries: never[]; revision: string }>();
  state.secrets = () => fresh.promise;
  state.read = async () => status('succeeded');
  await tick();
  assert.equal(session.ready(), false);
  assert.deepEqual(calls.map(c => c.path), [base + 'start', ...Array(3).fill(base + 'status'), '/api/secrets']);
  fresh.resolve({ revision: 'r3', entries: [] });
  await tick(10_000);
  assert.deepEqual(revisions, ['r3']);
  assert.equal(view.outcome, 'succeeded');
  assert.ok(session.ready());
  assert.equal(calls.length, 5);
});

for (const phase of ['failed', 'cancelled', 'expired', 'other session', 'no attempt']) {
  test('old DeepSeek account stays ok but never confirms an attempt with ' + phase, async t => {
    const { session, state, calls, start, tick, view } = fixture(t);
    await session.check();
    assert.ok(session.ready());
    await start();
    state.read = async () => phase === 'other session' ? status('succeeded', 'different')
      : phase === 'no attempt' ? { ...status(), attempt: null! } : status(phase);
    await tick();
    assert.equal(view.status, 'ok');
    assert.equal(view.pending, false);
    assert.equal(view.outcome, phase.includes(' ') ? 'unknown' : phase);
    const stopped = calls.length;
    await tick(10_000);
    assert.equal(calls.length, stopped);
  });
}

test('cancel trusts a completed exchange over a stale poll and retries a failed secrets read without repeating the mutation', async t => {
  const { session, state, calls, start, tick, view, revisions } = fixture(t);
  await start();
  const poll = deferred<ReturnType<typeof status>>();
  state.read = () => poll.promise;
  await tick();
  state.cancel = () => status('succeeded');
  state.secrets = async () => { throw new Error(authUrl); };
  await session.operate('cancel');
  assert.deepEqual(calls.at(-2)!.options.body, { sessionId: login.sessionId });
  assert.equal(view.fault, 'secrets');
  assert.ok(!session.ready());
  poll.resolve(status('failed'));
  state.secrets = async () => ({ revision: 'latest', entries: [] });
  await session.check();
  await tick();
  assert.deepEqual(revisions, ['latest']);
  assert.ok(session.ready());
  assert.equal(view.outcome, 'succeeded');
  assert.equal(calls.filter(call => call.path === base + 'cancel').length, 1);
});

for (const revocation of ['confirmed', 'unconfirmed', 'not_needed']) {
  test('DeepSeek logout refreshes credentials with revocation ' + revocation, async t => {
    const { session, state, calls, view, revisions } = fixture(t);
    state.revocation = revocation;
    await session.check();
    await session.operate('logout', credentials);
    assert.deepEqual(calls[1]!.options.body, { secretRevision: 'r' });
    assert.equal(view.outcome, revocation === 'unconfirmed' ? revocation : 'signed_out');
    assert.equal(view.status, 'signed_out');
    assert.ok(!session.ready());
    assert.deepEqual(revisions, ['r2']);
  });
}

test('DeepSeek opener failures are redacted, disposal stops polling and foreign URLs never open', async t => {
  const { session, state, calls, opens, view, start, tick } = fixture(t);
  state.start = () => ({ ...login, authUrl: authUrl.replace('.com', '.com.example') });
  await start();
  assert.equal(opens.length, 0);
  state.start = () => login;
  state.failOpener = true;
  await start();
  assert.equal(view.outcome, 'open_failed');
  session.dispose();
  const stopped = calls.length;
  await tick();
  assert.equal(calls.length, stopped);
});

test('balance uses sensitive reads, preserves decimals and missing components, rejects wrong sources and redacts failures', async t => {
  const requests: [string, RequestInit][] = [];
  const balances = [
    { currency: 'CNY', topUp: '8.20', bonus: '0E-16', total: null },
    { currency: 'USD', topUp: null, bonus: '0.123456789123456789', total: null },
  ];
  let response = Response.json({ source: 'oauth', isAvailable: null, balances });
  t.mock.method(globalThis, 'fetch', (path: string, options: RequestInit) => {
    requests.push([path, options]);
    return response;
  });
  const signal = new AbortController().signal;
  const data = await readBalance('oauth', signal, 'rev', null);
  assert.deepEqual(data.balances, [{ ...balances[0], bonus: '0' }, { ...balances[1], topUp: '—' }]);
  response = Response.json({ source: 'apiKey', isAvailable: false, balances: [{ currency: 'CNY', topUp: '1E-19', bonus: '0', total: '1E-19' }] });
  assert.equal((await readBalance('apiKey', signal, 'rev', { provider: 'deepseek', api: 'openai-completions', apiKeyEnv: 'DEEPSEEK_API_KEY' })).unavailable, true);
  response = Response.json({ source: 'apiKey', balances });
  await assert.rejects(readBalance('oauth', signal, 'rev', null));
  response = Response.json({ error: authUrl }, { status: 502 });
  await assert.rejects(readBalance('oauth', signal, 'rev', null), { message: 'HTTP 502' });
  for (const [path, options] of requests) {
    assert.match(path, /^\/api\/deepseek\/balance\?source=(oauth|apiKey)&secretRevision=rev/);
    assert.equal(options.cache, 'no-store');
    assert.equal(options.redirect, 'error');
    assert.equal(options.mode, 'same-origin');
  }
});

test('wallet queries require the saved official route and reject a key shared with any gateway', () => {
  const direct = { provider: 'deepseek', apiKeyEnv: 'DEEPSEEK_API_KEY', id: 'deepseek-flash' };
  const entries = [{ name: direct.apiKeyEnv, set: true }];
  const gateway = { ...direct, baseUrl: 'http://127.0.0.1:7788/path/v1' };
  const official = { name: 'deepseek', api: 'openai-completions', apiKeyEnv: direct.apiKeyEnv, baseUrl: 'https://api.deepseek.com/' };
  assert.deepEqual(walletTarget(direct, savedModelTargets({ model: direct }, []), entries),
    { provider: 'deepseek', api: official.api, apiKeyEnv: direct.apiKeyEnv });
  assert.ok(walletTarget(direct, savedModelTargets({}, [official]), entries));
  assert.ok(walletTarget({ ...direct, baseUrl: 'https://api.deepseek.com/v1' },
    [{ ...direct, baseUrl: 'https://api.deepseek.com/v1/' }], entries));
  assert.ok(!walletTarget(direct, [], entries));
  assert.ok(!walletTarget(direct, [gateway], entries));
  assert.ok(!walletTarget(direct, [direct], []));
  assert.ok(!walletTarget(direct, savedModelTargets({ model: direct, review: { model: gateway } }, []), entries));
  assert.ok(!walletTarget(direct, savedModelTargets({ model: direct }, [{ ...official, baseUrl: gateway.baseUrl }]), entries));
  for (const change of [{ provider: 'other' }, { api: 'anthropic-messages' }, { baseUrl: gateway.baseUrl + '/other' }, { apiKeyEnv: 'OTHER' }]) {
    assert.ok(!sameCredentialTarget(gateway, { ...gateway, ...change }));
  }
});

test('a retained DeepSeek provider and gateway must agree on the destination of a shared key', () => {
  const direct = { provider: 'deepseek', apiKeyEnv: 'DEEPSEEK_API_KEY' };
  const entries = [{ name: direct.apiKeyEnv, set: true }];
  const profile = { name: 'deepseek', apiKeyEnv: direct.apiKeyEnv, api: 'openai-completions', baseUrl: 'https://API.DeepSeek.com:443/' };
  const alias = { ...profile, name: 'alias' };
  for (const other of [
    { ...direct, baseUrl: 'http://127.0.0.1:7788/v1' },
    { ...direct, baseUrl: 'https://api.deepseek.com/v1' },
    { ...direct, api: 'anthropic-messages', baseUrl: profile.baseUrl },
  ]) {
    const targets = savedModelTargets({ compaction: { model: other } }, [profile]);
    assert.equal(credentialBinding(targets, direct), 'conflict');
    assert.equal(credentialBinding(targets, other), 'conflict');
    assert.equal(walletTarget(direct, targets, entries), null);
    assert.ok(!canUseEnvironment({ data: { env: { DEEPSEEK_API_KEY: true } } },
      [{ id: 'deepseek', apiKeyEnv: direct.apiKeyEnv }], direct, credentialBinding(targets, direct)));
    assert.equal(credentialBinding([other], other), 'matched');
  }
  const fixed = savedModelTargets({ model: direct, review: { model: { ...direct, apiKeyEnv: 'OTHER_KEY', baseUrl: 'http://127.0.0.1:7788/v1' } } }, [profile, alias]);
  assert.ok(walletTarget(direct, fixed, entries));
  assert.equal(credentialBinding(fixed, { ...profile, provider: 'alias' }), 'matched');
  assert.equal(credentialBinding(fixed, { ...profile, provider: 'unknown' }), 'mismatch');
  assert.equal(credentialBinding([{ ...direct, provider: 'x' }, { ...direct, provider: 'y' }], direct), 'conflict');
});

test('a reloaded page observes another attempt until terminal without claiming it as its own', async t => {
  const { session, state, tick, view, calls, opens } = fixture(t);
  state.read = async () => status('waiting', 'other');
  await session.check();
  assert.ok(!session.ready());
  state.read = async () => status('succeeded', 'other');
  await tick();
  assert.ok(session.ready());
  assert.equal(view.outcome, null);
  assert.equal(opens.length, 0);
  assert.ok(calls.some(c => c.path === '/api/secrets'));
  const stopped = calls.length;
  await tick();
  assert.equal(calls.length, stopped);
});
