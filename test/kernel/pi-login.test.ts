import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCli } from '../../src/cli.js';
import { Credentials, oauthProfile, redactionSecrets } from '../../src/credentials.js';
import { classifyError } from '../../src/failure-policy.js';
import { createModelBackend, modelReadiness, validateModelConfig } from '../../src/model.js';
import { OpenAILogins, SubscriptionChanged } from '../../src/oauth-openai.js';
import { createOAuthReader, credentialReady, readOAuth, updateOAuth } from '../../src/oauth-store.js';
import { loginPi, logoutPi, PiLogins, piStatus } from '../../src/pi-login.js';
import { bindModelSession, requireIndependentKey } from '../../src/subscription.js';
import { enableVault } from '../../src/vault-management.js';
import { vaultPath } from '../../src/vault.js';
import { config } from '../helpers/runtime.js';

const grok = { provider: 'xai', id: 'grok-4.7', apiKeyEnv: 'XAI_OAUTH' };
const copilot = { provider: 'github-copilot', id: 'gemini-4-carbon', apiKeyEnv: 'GITHUB_COPILOT_OAUTH' };
const kimi = { provider: 'kimi-coding', id: 'k3', apiKeyEnv: 'KIMI_CODE_OAUTH' };
const request = { messages: [{ role: 'user' as const, content: 'ping', timestamp: 1 }] };

function profile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-pi-login-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const credentials = new Credentials({ file: join(dir, 'credentials.json') }, { XAI_OAUTH: 'not-an-account' });
  return { path, credentials, file: credentials.get.oauthFile! };
}

function device(origin: string) {
  return Response.json({ device_code: 'private-device', user_code: 'TEST-CODE', interval: 1, expires_in: 120,
    verification_uri: origin + '/device', verification_uri_complete: origin + '/device?code=TEST-CODE' });
}

function answer(responses: boolean) {
  const events = responses ? [
    { type: 'response.created', response: { id: 'resp_1', status: 'in_progress', output: [] } },
    { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [], usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } } },
  ] : [{ id: 'test', object: 'chat.completion.chunk', created: 1, choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }];
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + (responses ? '' : 'data: [DONE]\n\n'),
    { headers: { 'content-type': 'text/event-stream' } });
}

test('three Pi device flows coexist with ChatGPT; inference uses the grant, provider-specific headers and account endpoint', async t => {
  const { path, file, credentials } = profile(t);
  writeFileSync(path, JSON.stringify({ model: grok }));
  await enableVault(path, 'password', 'test-vault-passphrase');
  const openai = await new OpenAILogins().start(file, 1455);
  const host = new URL(openai.authUrl).searchParams.get('ext_agent_host_id');
  const messages: string[] = [];
  const seen: string[] = [];
  let rotations = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const auth = new Headers(init.headers).get('authorization');
    const params = new URLSearchParams(String(init.body));
    if (['/oauth2/device/code', '/login/device/code', '/api/oauth/device_authorization'].includes(url.pathname)) return device(url.origin);
    if (url.pathname === '/login/oauth/access_token') return Response.json({ access_token: 'private-github' });
    if (url.pathname === '/copilot_internal/v2/token') {
      assert.equal(auth, 'Bearer private-github');
      return Response.json({ token: 'private-copilot;proxy-ep=proxy.business.githubcopilot.com;', expires_at: Date.now() / 1000 + 3600 });
    }
    if (url.pathname === '/models') return Response.json({ data: [
      { id: copilot.id, model_picker_enabled: true }, { id: 'gemini-4-neon', model_picker_enabled: true, policy: { state: 'disabled' } },
    ] });
    if (url.pathname === '/oauth2/token' || url.pathname === '/api/oauth/token') {
      const name = url.hostname === 'auth.x.ai' ? 'grok' : 'kimi';
      if (params.get('grant_type') === 'refresh_token') {
        assert.equal(params.get('refresh_token'), 'private-refresh-grok');
        rotations++;
        return Response.json({ access_token: 'private-rotated', expires_in: 3600 });
      }
      assert.equal(params.get('device_code'), 'private-device');
      return Response.json({ access_token: `private-${name}`, refresh_token: `private-refresh-${name}`, expires_in: 3600 });
    }
    assert.equal(init.redirect, 'error');
    seen.push(`${url.href} ${auth}`);
    return answer(url.pathname.endsWith('/responses'));
  });
  const cli = (action: string) => runCli(['auth', 'xai', action, '--config', path], { log: line => messages.push(line) });
  const login = (provider: string) => loginPi(file, provider, prompt => {
    assert.equal(prompt.userCode, 'TEST-CODE');
    assert.ok(prompt.verificationUri.startsWith('https://'));
  }, AbortSignal.timeout(8000));
  await Promise.all([cli('login'), login(kimi.provider), login(copilot.provider)]);
  assert.match(messages.join(' '), /TEST-CODE/);
  await cli('status');
  assert.doesNotMatch(messages.join(' '), /private-/);
  assert.equal(readOAuth(file).extAgentHostId, host);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /private-|TEST-CODE/);
  assert.deepEqual(piStatus(file, copilot.provider).models.map(m => m.id), [copilot.id]);
  assert.equal(credentialReady(copilot.apiKeyEnv, credentials.get, 'gemini-4-neon'), false);
  const cfg = config();
  for (const model of [grok, kimi, copilot]) {
    assert.equal(credentialReady(model.apiKeyEnv, credentials.get), true);
    assert.equal(credentials.get(model.apiKeyEnv), undefined);
    assert.doesNotMatch(JSON.stringify(piStatus(file, model.provider)), /private-/);
    cfg.model = model;
    const readiness = modelReadiness(cfg, credentials.get);
    assert.deepEqual(readiness.problems, []);
    assert.equal(readiness.uses[0]?.billingMode, 'subscription');
    const backend = createModelBackend(model, credentials.get);
    const reply = await backend.stream(backend.model, request, { apiKey: 'no-paid-fallback', maxRetries: 0 }).result();
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    assert.equal(reply.usage.input, 4);
  }
  assert.deepEqual(seen, [
    'https://api.x.ai/v1/responses Bearer private-grok', 'https://api.kimi.com/coding/v1/chat/completions Bearer private-kimi',
    'https://api.business.githubcopilot.com/chat/completions Bearer private-copilot;proxy-ep=proxy.business.githubcopilot.com;',
  ]);
  const hidden = createModelBackend({ ...copilot, id: 'gemini-4-neon' }, credentials.get);
  assert.equal((await hidden.stream(hidden.model, request, { maxRetries: 0 }).result()).stopReason, 'error');
  assert.equal(seen.length, 3);
  assert.ok(redactionSecrets(cfg, credentials).includes('private-github'));
  const bound = bindModelSession(credentials.get, grok.apiKeyEnv)!;
  const backend = createModelBackend(grok, credentials.get, { piSession: bound.piSession });
  await updateOAuth(file, doc => { doc.pi!.xai!.credential!.expires = 1; });
  const replies = await Promise.all([backend.stream(backend.model, request).result(), backend.stream(backend.model, request).result()]);
  for (const reply of replies) assert.equal(reply.stopReason, 'stop', reply.errorMessage);
  assert.equal(rotations, 1);
  assert.deepEqual(seen.slice(-2), Array(2).fill('https://api.x.ai/v1/responses Bearer private-rotated'));
  assert.ok(redactionSecrets(cfg, credentials).includes('private-rotated'));
  await updateOAuth(file, doc => { doc.pi!.xai!.credential!.expires = 1; });
  const rejected = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'invalid_grant', error_description: 'private-invalid' }, { status: 400 }));
  const failure = await backend.stream(backend.model, request).result();
  assert.equal(classifyError(failure.errorMessage), 'auth');
  assert.doesNotMatch(failure.errorMessage!, /private-invalid/);
  assert.equal(rejected.mock.callCount(), 1);
  rejected.mock.restore();
  await cli('logout');
  assert.throws(bound.check, SubscriptionChanged);
  assert.throws(() => backend.stream(backend.model, request), SubscriptionChanged);
  assert.equal(piStatus(file, grok.provider).status, 'signed_out');
  assert.equal(piStatus(file, kimi.provider).status, 'signed_in');
  assert.equal(piStatus(file, copilot.provider).status, 'signed_in');
});

test('first setup binds both login paths to one host and rejects a competing device grant at publication', async t => {
  const { path, file } = profile(t);
  const owner = oauthProfile(path);
  const sibling = oauthProfile(path + '.other');
  const openai = new OpenAILogins();
  const start = await openai.start(file, 1455, '/auth/callback', {}, owner.setupId);
  const host = new URL(start.authUrl).searchParams.get('ext_agent_host_id');
  assert.throws(() => oauthProfile(path + '.other'), /configuration/);
  await assert.rejects(openai.start(file, 1455, '/auth/callback', {}, sibling.setupId), /configuration/);
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return url.pathname === '/oauth2/device/code' ? device(url.origin)
      : Response.json({ access_token: 'private-access', refresh_token: 'private-refresh', expires_in: 3600 });
  });
  const login = (setupId?: string) => loginPi(file, 'xai', () => {}, AbortSignal.timeout(8000), setupId);
  await assert.rejects(login(sibling.setupId), /Grok sign-in failed/);
  assert.equal(piStatus(file, 'xai').status, 'signed_out');
  assert.equal((await login(owner.setupId)).status, 'signed_in');
  assert.equal(readOAuth(file).extAgentHostId, host);
  assert.equal(readOAuth(file).setupId, owner.setupId);
});

test('a streaming OAuth reader follows in-place grant changes and rechecks private permissions and vault access', async t => {
  const { path, file } = profile(t);
  writeFileSync(path, JSON.stringify({ model: grok }));
  await enableVault(path, 'password', 'test-vault-passphrase');
  const publish = (generation: string) => updateOAuth(file, doc => {
    doc.extAgentHostId = 'urn:uuid:11223344-1122-3344-8899-112233445566';
    doc.pi = { xai: { generation } };
  });
  await publish('one');
  const first = readFileSync(file);
  await publish('two');
  assert.equal(readFileSync(file).length, first.length);
  const read = createOAuthReader(file);
  assert.equal(read().pi?.xai?.generation, 'two');
  writeFileSync(file, first);
  assert.equal(read().pi?.xai?.generation, 'one');
  if (process.platform !== 'win32') {
    chmodSync(file, 0o644);
    assert.throws(read, /private ChatGPT OAuth file/);
    chmodSync(file, 0o600);
  }
  assert.equal(read().pi?.xai?.generation, 'one');
  rmSync(vaultPath(file));
  assert.throws(read, /private ChatGPT OAuth file/);
});

test('expired or cancelled prompts cannot affect a replacement, and no device or grant secrets enter errors', async t => {
  const { file, path } = profile(t);
  await logoutPi(file, grok.provider);
  const { setupId } = oauthProfile(path);
  const manager = new PiLogins();
  t.after(() => manager.close());
  const remote = t.mock.method(globalThis, 'fetch', async () => device('https://auth.x.ai'));
  const older = await manager.start(file, 'xai', setupId);
  const next = await manager.start(file, 'xai', setupId);
  assert.equal(manager.cancel(file, 'xai', older.sessionId).status, 'expired');
  assert.equal(manager.status(file, 'xai', next.sessionId).status, 'pending');
  assert.equal(manager.cancel(file, 'xai', next.sessionId).status, 'cancelled');
  assert.equal(piStatus(file, 'xai').status, 'signed_out');
  remote.mock.mockImplementation(async () => Response.json({ error: 'private-device', error_description: 'private-grant' }, { status: 403 }));
  await assert.rejects(manager.start(file, 'xai', setupId), error => {
    assert.match(String(error), /Grok/);
    assert.doesNotMatch(String(error), /private/);
    return true;
  });
});

test('account credential names cannot supply keys, be redirected to custom endpoints or enable unrelated uses', t => {
  const { credentials } = profile(t);
  for (const model of [copilot, grok, kimi]) {
    const key = model.apiKeyEnv;
    assert.equal(credentialReady(key, credentials.get), false);
    assert.equal(credentials.get(key), undefined);
    assert.throws(() => credentials.set(key, 'unrelated', credentials.revision), /sign-in/);
    assert.throws(() => requireIndependentKey(key, 'embeddings'), /independent/);
    for (const override of [{ provider: 'openai' }, { baseUrl: 'https://example.invalid' }, { headers: { 'X-Test': '1' } }, { id: 'missing' }]) {
      assert.throws(() => validateModelConfig({ ...model, ...override }), /built-in/);
    }
    const backend = createModelBackend(model, credentials.get);
    assert.throws(() => backend.stream(backend.model, request, { apiKey: 'unrelated' }), /Sign in/);
  }
});
