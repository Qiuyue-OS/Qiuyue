import { legacyV04 } from './legacy-v04/store.js';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fauxAssistantMessage as answer, fauxToolCall as call } from '@earendil-works/pi-ai';
import type { Brain } from '../src/brain.js';
import { HEALTHY, ThoughtTimeoutError } from '../src/attention-health.js';
import { callControl, handleControl } from '../src/control.js';
import { classifyError, contentRefusal, providerRetryAt } from '../src/failure-policy.js';
import { Monitor, type DisplayPacket } from '../src/monitor.js';
import { LifeRuntime, inspectOfflineTasks } from '../src/runtime.js';
import { Store, digest } from '../src/store.js';
import { stableJson } from '../src/brain-observation.js';
import { Credentials } from '../src/credentials.js';
import { ManagedDaemon } from '../src/webui/daemon.js';
import { LifeReader } from '../src/webui/reader.js';
import { WebUi } from '../src/webui/server.js';
import { diagnoseError } from '../src/webui/diagnostics.js';
import { config, deferred, event, fixture, textMsg } from './helpers.js';

const start = Date.parse('2026-03-08T06:30:00Z');
function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'attention-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function stub(run: Brain['run']): Brain {
  return {
    run, streaming: true, thought: { generation: 0, lifeOnly: false, sources: new Set(), triggers: new Set() },
    review: async () => {}, steer: async () => false, consolidate: async () => {}, abort() {}, cancelThought() {}, cancelCompaction: () => false,
  };
}
async function step(runtime: LifeRuntime) { await runtime.tick(); await runtime.idle(); }
function attempts(store: Store, id: string) {
  return store.db.prepare('SELECT failure_attempts FROM events WHERE id=?').get(id)?.failure_attempts;
}

test('input refusals exclude context overflow and distinguish the thought deadline from network timeouts', () => {
  for (const error of ['HTTP 400', '413 Request Entity Too Large', { status: 422 }, 'blocked by content filter', { code: 'content_filter' }]) {
    assert.equal(classifyError(error), 'rejected');
  }
  for (const text of ['HTTP 400 context_length_exceeded', 'HTTP 413 maximum context length', 'HTTP 422 prompt is too long']) {
    assert.equal(classifyError(text), 'unknown');
  }
  const delayed = new Error('Server requested 135s retry delay (max: 60s). 429 slow down');
  assert.equal(classifyError(delayed), 'quota_or_rate_limit');
  assert.equal(providerRetryAt(delayed, start), start + 135_000);
  assert.equal(classifyError('ETIMEDOUT'), 'network');
  const result = diagnoseError(new ThoughtTimeoutError(300), [], { target: 'main' });
  assert.equal(result.category, 'timeout');
  assert.ok(result.hint.zh);
  assert.equal(providerRetryAt({ headers: new Headers({ 'Retry-After': '60' }) }, start), start + 60_000);
  assert.equal(providerRetryAt({ headers: { 'retry-after': new Date(start + 90_000).toUTCString() } }, start), start + 90_000);
});

for (const recovery of ['credential', 'resume', 'model']) {
  test('unavailable model waits past an hour and retries once after ' + recovery, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const cfg = config();
    cfg.model.apiKeyEnv = 'SYNTHETIC_ATTENTION_KEY';
    cfg.credentialsFile = join(scratch(t), 'credentials.json');
    const key = (value: string, other = '') => writeFileSync(cfg.credentialsFile, JSON.stringify({
      version: 1, changes: [], credentials: { SYNTHETIC_ATTENTION_KEY: value, OTHER: other },
    }));
    key('secret-for-testing');
    const store = new Store(':memory:');
    let calls = 0;
    const brain = stub(async observation => {
      store.chargeCall('test', null);
      if (++calls === 1) throw new Error(recovery === 'model' ? 'HTTP 404' : 'HTTP 401');
      store.acknowledge(observation.batchId);
    });
    const runtime = new LifeRuntime(cfg, store, brain);
    const monitor = new Monitor(cfg, store);
    const packets: DisplayPacket[] = [];
    monitor.subscribe(undefined, packet => packets.push(packet));
    try {
      const message = event(store);
      runtime.start(); await runtime.idle();
      monitor.flush();
      const health = { ...HEALTHY, state: 'model_unavailable', since: start, category: recovery === 'model' ? 'not_found' : 'auth' };
      const status = handleControl(store, { args: ['status'] }, runtime) as ReturnType<Store['status']>;
      assert.deepEqual(status.health, health);
      assert.doesNotMatch(JSON.stringify(status), /secret-for-testing/);
      assert.deepEqual(runtime.inspectTasks().health, health);
      assert.deepEqual(monitor.snapshot().status.health, health);
      assert.ok(packets.some(p => p.type === 'event' && p.change.type === 'status' && p.change.status.health?.state === 'model_unavailable'));
      event(store, 'New arrival', 200);
      key('secret-for-testing', 'unrelated edit');
      for (let i = 0; i < 4; i++) { t.mock.timers.tick(1_000_000); await step(runtime); }
      assert.equal(calls, 1);
      assert.equal(store.dailyCalls(), 1);
      assert.equal(attempts(store, message.id), 0);
      assert.equal(store.logs().filter(log => log.kind === 'attention_health').length, 1);
      if (recovery === 'credential') key('replacement-key');
      if (recovery === 'model') cfg.model.id = 'fixed';
      if (recovery === 'resume') handleControl(store, { args: ['resume'] }, runtime);
      await step(runtime); await step(runtime);
      assert.equal(calls, 2);
      assert.equal(store.dailyCalls(), 2);
      assert.equal(store.event(message.id)?.status, 'processed');
      assert.deepEqual(store.status().health, HEALTHY);
      assert.equal(store.pending(), 0);
    } finally { await runtime.stop(); monitor.close(); store.close(); }
  });
}

test('503 backoff grows with jitter to 15 minutes, resets after success, and respects provider retry time', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const cfg = config(), store = new Store(':memory:');
  let calls = 0;
  const runtime = new LifeRuntime(cfg, store, stub(async observation => {
    calls++;
    if (calls <= 7 || calls === 9) throw new Error('HTTP 503');
    if (calls === 10) throw Object.assign(new Error('HTTP 429'), { retryAt: Date.now() + 1_800_000 });
    if (calls === 11) throw new Error('ECONNRESET');
    store.acknowledge(observation.batchId);
  }), undefined, () => 0.5);
  try {
    const item = event(store);
    runtime.start(); await runtime.idle();
    for (const wait of [31_500, 63_000, 126_000, 252_000, 504_000, 900_000, 900_000]) {
      const before = calls;
      assert.equal(store.attentionHealth().state, 'retrying');
      assert.equal(store.attentionHealth().resumesAt, Date.now() + wait);
      t.mock.timers.tick(wait - 1); await step(runtime); assert.equal(calls, before);
      t.mock.timers.tick(1); await step(runtime); assert.equal(calls, before + 1);
    }
    assert.deepEqual(store.attentionHealth(), HEALTHY);
    assert.equal(attempts(store, item.id), 0);
    const second = event(store, 'second'); await step(runtime);
    assert.equal(store.attentionHealth().resumesAt, Date.now() + 31_500);
    t.mock.timers.tick(31_500); await step(runtime);
    assert.equal(store.attentionHealth().resumesAt, Date.now() + 1_800_000);
    event(store, 'new'); t.mock.timers.tick(900_001); await step(runtime);
    assert.equal(calls, 10);
    runtime.control('resume'); await step(runtime);
    assert.equal(store.attentionHealth().category, 'network');
    assert.equal(attempts(store, second.id), 0);
  } finally { await runtime.stop(); store.close(); }
});

for (const group of [100, 200]) for (const restart of [false, true]) {
  test('a refused message cannot block a normal reply in group ' + group + (restart ? ' across restart' : ''), async t => {
    const db = join(scratch(t), 'life.sqlite');
    let f = fixture(undefined, new Store(db));
    let runtime = new LifeRuntime(f.cfg, f.store, f.brain);
    const bad = event(f.store, 'refused-marker');
    const good = event(f.store, 'ordinary-marker', group);
    const refusal = answer('', { stopReason: 'error', errorMessage: 'HTTP 400 content_filter' });
    try {
      f.faux.setResponses([refusal]); runtime.start(); await runtime.idle();
      assert.equal(f.store.pending(), 2);
      assert.equal(attempts(f.store, bad.id), 1);
      if (restart) {
        await runtime.stop(); f.store.close();
        f = fixture(undefined, new Store(db));
        runtime = new LifeRuntime(f.cfg, f.store, f.brain);
      }
      f.faux.setResponses([refusal, context => {
        const messages = JSON.stringify(context.messages);
        assert.match(messages, /ordinary-marker/);
        assert.doesNotMatch(messages, /refused-marker/);
        return answer(call('qq_main__send_group_msg', { group_id: group, message: textMsg('Answered') }));
      }]);
      if (restart) runtime.start();
      await runtime.idle();
      await step(runtime); await step(runtime); await step(runtime);
      assert.equal(f.store.dailyCalls(), 3);
      assert.equal(f.sent.length, 1);
      assert.equal(f.sent[0]?.args.group_id, group);
      assert.equal(f.store.event(good.id)?.status, 'processed');
      assert.equal(f.store.event(bad.id)?.status, 'quarantined');
      assert.equal(f.store.pending(), 0);
      assert.equal(f.store.processedCount(), 1);
      assert.equal(f.store.status().health.quarantined, 1);
      assert.equal(f.store.claim(10), undefined);
      assert.equal(f.store.eventForModel(bad.id), undefined);
      assert.ok(!f.store.conversationRecord(bad.source!.conversation!, 0, 10).events.some(item => item.id === bad.id));
      assert.deepEqual(inspectOfflineTasks(f.store).queue, { waking: 0, ambient: 0, processing: 0 });
      assert.equal(f.store.quarantinedEvents([]).items[0]?.attempts, 2);
    } finally { await runtime.stop(); f.store.close(); }
  });
}

test('completed turns stay perceived when a later steered observation fails', async () => {
  const reading = deferred(), release = deferred();
  const f = fixture({ execute: async () => { reading.resolve(); await release.promise; return { message_id: -42 }; } });
  const runtime = new LifeRuntime(f.cfg, f.store, f.brain);
  try {
    const first = event(f.store, 'first');
    const refused = answer('', { stopReason: 'error', errorMessage: '400: blocked' });
    f.faux.setResponses([answer(call('qq_main__get_msg', { message_id: -42 })), refused, refused, refused]);
    runtime.start(); await reading.promise;
    const later = event(f.store, 'later');
    await runtime.tick(); await new Promise(resolve => setImmediate(resolve));
    release.resolve(); await runtime.idle();
    assert.equal(f.store.event(first.id)?.status, 'processed');
    assert.equal(attempts(f.store, first.id), 0);
    assert.equal(attempts(f.store, later.id), 1);
    await step(runtime);
    assert.equal(f.store.event(later.id)?.status, 'quarantined');
    assert.equal(f.store.processedCount(), 1);
    assert.equal(f.store.dailyCalls(), 4, 'one retry without the unread lookup before isolation');
  } finally { release.resolve(); await runtime.stop(); f.store.close(); }
});

test('the daily budget publishes one transition and reopens on the next local day across DST', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const cfg = config(); cfg.timeZone = 'America/New_York'; cfg.limits.modelCallsPerDay = 1;
  const store = new Store(':memory:', false, cfg.timeZone);
  const runtime = new LifeRuntime(cfg, store, stub(async observation => {
    store.chargeCall('budget', 1);
    store.acknowledge(observation.batchId);
  }));
  try {
    event(store, 'first-private-text'); runtime.start(); await runtime.idle();
    const second = event(store, 'second-private-text');
    const midnight = Date.parse('2026-03-09T04:00:00Z');
    for (let i = 0; i < 4; i++) await step(runtime);
    assert.equal(store.pending(), 1);
    assert.deepEqual(store.status().health, { ...HEALTHY, state: 'budget_exhausted', since: start, resumesAt: midnight });
    const trace = store.logs().filter(log => log.kind === 'attention_health');
    assert.equal(trace.length, 1);
    assert.doesNotMatch(JSON.stringify(trace), /private-text/);
    t.mock.timers.tick(midnight - start - 1); await step(runtime); assert.equal(store.pending(), 1);
    t.mock.timers.tick(1); await step(runtime);
    assert.equal(store.event(second.id)?.status, 'processed');
    assert.equal(store.processedCount(), 2);
    assert.equal(store.dailyCalls(), 1);
  } finally { await runtime.stop(); store.close(); }
});

for (const repair of ['key', 'model', '400 key']) {
  test('a running daemon binds the corrected ' + repair + ' on the next real model request', async t => {
    const dir = scratch(t);
    const configPath = join(dir, 'config.json');
    const requests: { model: string; key?: string }[] = [];
    await using server = createServer(async (req, res) => {
      let body = ''; for await (const chunk of req) body += chunk;
      const { model } = JSON.parse(body);
      const key = req.headers.authorization;
      requests.push({ model, key });
      if (key !== 'Bearer corrected' || model !== 'good') {
        res.writeHead(repair === 'key' ? 401 : repair === 'model' ? 404 : 400, { 'content-type': 'application/json' });
        res.end(JSON.stringify(repair === '400 key'
          ? { message: keyRejection, status: 'INVALID_ARGUMENT' } : { error: { message: 'request refused' } }));
        return;
      }
      const chunk = {
        id: 'reply', object: 'chat.completion.chunk', created: 1, model,
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Received' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); assert.ok(address && typeof address === 'object');
    const cfg = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    cfg.model = {
      provider: 'gateway', id: repair === 'model' ? 'wrong' : 'good', apiKeyEnv: 'ATTENTION_FIXTURE_ONLY',
      api: 'openai-completions', baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
      input: ['text', 'image'], contextWindow: 131072, maxTokens: 8192, maxRetries: 0,
    };
    cfg.apps = {}; cfg.life.enabled = false; cfg.embedding.enabled = false;
    cfg.limits.tickMs = 100; cfg.limits.debounceMs = 0;
    const saveKey = (value: string) => writeFileSync(join(dir, cfg.credentialsFile), JSON.stringify({
      version: 1, credentials: { ATTENTION_FIXTURE_ONLY: value }, changes: [],
    }));
    saveKey(repair === 'model' ? 'corrected' : 'old-key');
    writeFileSync(configPath, JSON.stringify(cfg));
    writeFileSync(join(dir, cfg.personaFile), 'Synthetic profile');
    const paths = WebUi.paths(configPath);
    const store = new Store(paths.database);
    store.receive({ kind: 'fixture', key: 'test-event', text: 'hello', payload: {}, at: Date.now() });
    store.close();
    const daemon = new ManagedDaemon({
      configPath, databasePath: paths.database, socketPath: paths.socket, logPath: paths.log,
      readDaemonPid: () => undefined, execArgv: ['--import', 'tsx'],
      spawnEnv: () => ({ env: { ...process.env }, useEnvProxy: false }),
    });
    const status = () => callControl(paths.socket, { args: ['status'] }) as Promise<ReturnType<Store['status']> & { pid: number }>;
    try {
      await daemon.start();
      await t.waitFor(async () => assert.equal((await status()).health.state, 'model_unavailable'), { timeout: 8000 });
      const prior = await status();
      assert.equal(prior.modelCallsToday, 1);
      assert.doesNotMatch(JSON.stringify(prior), /old-key|corrected/);
      if (repair !== 'model') saveKey('corrected');
      else { cfg.model.id = 'good'; writeFileSync(configPath, JSON.stringify(cfg)); }
      await t.waitFor(async () => {
        const next = await status();
        assert.equal(next.pid, prior.pid);
        assert.equal(next.modelCallsToday, 2);
        assert.equal(next.health.state, 'ok');
        assert.equal(next.pendingEvents, 0);
      }, { timeout: 8000 });
      await t.waitFor(() => assert.equal(requests.length, 2));
      assert.deepEqual(requests[1], { model: 'good', key: 'Bearer corrected' });
    } finally { await daemon.close(); server.closeAllConnections(); }
    const saved = new Store(paths.database);
    try { assert.equal(saved.processedCount(), 1); assert.equal(saved.dailyCalls(), 2); }
    finally { saved.close(); }
  });
}

test('quarantine survives retention, retry resets attempts, dismiss skips perception, and forgetting removes all stored text', async t => {
  const file = join(scratch(t), 'life.sqlite');
  let store = new Store(file);
  const marker = 'private-fixture-do-not-retain';
  const bad = event(store, marker + ' api_key=example-key ' + 'x'.repeat(250));
  const refuse = () => {
    const claim = store.claim(1)!;
    store.failObservations(new Set([claim.batchId]), 'rejected', Date.now());
  };
  refuse(); refuse();
  store.close(); store = new Store(file);
  const command = (...args: string[]) => handleControl(store, { args: ['events', ...args] }) as ReturnType<Store['quarantinedEvents']>;
  try {
    store.retain(1, Date.now() + 3 * 86_400_000);
    const [item] = command('quarantined').items;
    assert.ok(item);
    assert.equal(item.id, bad.id);
    assert.equal(item.attempts, 2);
    assert.doesNotMatch(item.preview, /example-key/);
    assert.equal(item.preview.length, 200);
    assert.equal(store.restHeld().length, 0);
    assert.equal(store.reviewBacklog().length, 0);
    assert.deepEqual(command('retry', bad.id), { items: [] });
    assert.equal(attempts(store, bad.id), 0);
    assert.equal(store.pending(), 1);
    assert.throws(() => command('dismiss', bad.id));
    refuse(); assert.equal(store.pending(), 1); refuse();
    const other = event(store, 'another refusal');
    refuse(); refuse();
    assert.equal(command('dismiss', other.id).items.length, 1);
    assert.equal(store.eventForModel(other.id), undefined);
    assert.equal(store.processedCount(), 0);
    assert.equal(store.claim(10), undefined);
    const origin = store.receive({ key: 'source', kind: 'fixture', text: marker, at: Date.now(), payload: {} }, true)!;
    store.linkEventDerivations(bad.id, [origin.id]);
    legacyV04(store).forget(origin.id);
    assert.equal(store.event(bad.id), undefined);
    assert.deepEqual(command('quarantined'), { items: [] });
    assert.equal(store.status().health.quarantined, 0);
    for (const { name } of store.db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()) {
      const rows = store.db.prepare('SELECT * FROM "' + name + '"').all();
      assert.ok(!JSON.stringify(rows).includes(marker), String(name));
    }
    store.retain(1, Date.now() + 3 * 86_400_000);
    assert.equal(store.event(other.id), undefined);
  } finally { store.close(); }
});

test('opening a previous v2 database adds attempt metadata without changing any event status', t => {
  const db = join(scratch(t), 'old.sqlite');
  let store = new Store(db);
  event(store, 'done'); store.acknowledge(store.claim(1)!.batchId);
  event(store, 'in flight'); store.claim(1);
  event(store, 'pending');
  const rows = () => store.db.prepare('SELECT id,status,batch_id FROM events ORDER BY rowid').all();
  const previous = rows();
  store.db.exec('ALTER TABLE events DROP COLUMN failure_attempts; ALTER TABLE events DROP COLUMN failure_category; ALTER TABLE events DROP COLUMN quarantined_at');
  store.close();
  store = new Store(db);
  try {
    assert.deepEqual(rows(), previous);
    assert.equal(store.db.prepare('SELECT sum(failure_attempts) AS attempts FROM events').get()?.attempts, 0);
    assert.deepEqual(store.attentionHealth(), HEALTHY);
  } finally { store.close(); }
});

for (const error of [new ThoughtTimeoutError(100), new Error('unclassified')]) {
  test(error.name + ' isolates after two failures and keeps unknown action outcomes', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const store = new Store(':memory:');
    const bad = event(store);
    const action = store.beginAction('test', 'send', {}, [bad.id]).action;
    store.finishAction(action.id, 'unknown', { reason: 'unconfirmed' });
    const runtime = new LifeRuntime(config(), store, stub(async () => { throw error; }), undefined, () => 0);
    try {
      runtime.start(); await runtime.idle();
      assert.equal(store.attentionHealth().category, error instanceof ThoughtTimeoutError ? 'timeout' : 'unknown');
      t.mock.timers.tick(30_000); await step(runtime);
      assert.equal(store.event(bad.id)?.status, 'quarantined');
      assert.equal(store.actionById(action.id)?.status, 'unknown');
      assert.equal(store.attentionHealth().resumesAt, Date.now() + 60_000);
    } finally { await runtime.stop(); store.close(); }
  });
}

test('quarantined rest backlogs stay out of both chronicle day counts and the timeline', t => {
  const file = join(scratch(t), 'rest.sqlite');
  const store = new Store(file);
  try {
    const at = Date.now();
    store.receive({ key: 'backlog', kind: 'rest_backlog', text: 'hidden', at, payload: { since: at - 1000, until: at, chats: [] } });
    const reader = new LifeReader(file);
    assert.equal(reader.chronicleDays().length, 1);
    for (let i = 0; i < 2; i++) store.failObservations(new Set([store.claim(1)!.batchId]), 'rejected', at);
    assert.deepEqual(reader.chronicleDays(), []);
    assert.deepEqual(reader.chronicle().items, []);
  } finally { store.close(); }
});

const keyRejection = 'API key not valid. Please pass a valid API key.';
const noCredit = 'Your credit balance is too low to access the Anthropic API.';

test('only an explicit provider diagnostic names a content refusal', () => {
  for (const error of [
    { status: 400, code: 'content_filter', message: 'Blocked' },
    { status: 400, error: { type: 'content_policy_violation' } },
    'API error (400): {"error":{"type":"safety_block","message":"Refused"}}',
    'HTTP 400 content_filter', '400: content policy violation', '400: blocked by the safety filter', 'Provider finish_reason: content_filter',
  ]) assert.equal(contentRefusal(error), true, JSON.stringify(error));
  for (const error of [
    '400: invalid field', '400: refused user text "content_filter"', '400: "content policy"',
    '400: {"error":{"message":"Malformed input","prompt":"safety block"}}',
    '400: {"message":"content_filter","role":"user"}', '400: {"input":{"code":"content_filter"}}',
    { role: 'user', message: 'content_filter' },
    '400: {"error":{"message":"Unrecognized property: content_filter","type":"bad_request"}}',
  ]) assert.equal(contentRefusal(error), false, JSON.stringify(error));
});

test('provider account diagnostics in a 400 are distinct from quoted input and content refusals', () => {
  for (const [message, category] of [[keyRejection, 'auth'], [noCredit, 'quota_or_rate_limit']] as const) {
    const body = { message, status: 'INVALID_ARGUMENT' };
    for (const error of [new Error('400: ' + JSON.stringify(body)), 'HTTP 400 ' + message,
      { status: 400, message }, 'API error (400): ' + JSON.stringify({ error: body }), JSON.stringify({ error: { code: 400, ...body } })]) {
      assert.equal(classifyError(error), category);
    }
    for (const error of [
      'HTTP 400 content_filter: ' + message,
      '400: ' + JSON.stringify({ error: { message: 'invalid input', prompt: message } }),
      '400: ' + JSON.stringify({ error: { message, code: 'content_filter' } }),
      '400: ' + JSON.stringify({ message: 'Refused user text "' + message + '"' }),
      '400: "' + message + '"',
      '400: ' + message + ' was not allowed in the user message.',
    ]) assert.equal(classifyError(error), 'rejected');
  }
  assert.equal(classifyError('400: Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.'), 'quota_or_rate_limit');
  assert.equal(classifyError('400: Unsupported parameter max_tokens'), 'rejected');
});

for (const restart of [false, true]) {
  test('four normal messages wait through a 400 invalid key and all succeed after repair, restart=' + restart, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const dir = scratch(t), cfg = config();
    cfg.credentialsFile = join(dir, 'credentials.json');
    cfg.model.apiKeyEnv = 'SYNTHETIC_BAD_KEY';
    const save = (value: string) => writeFileSync(cfg.credentialsFile, JSON.stringify({
      version: 1, credentials: { SYNTHETIC_BAD_KEY: value }, changes: [],
    }));
    save('failed-value');
    const db = join(dir, 'life.sqlite');
    let store = new Store(db);
    let calls = 0, repaired = false;
    const answers: string[] = [];
    const brain = stub(async observation => {
      calls++;
      if (!repaired) throw new Error('400: ' + JSON.stringify({ message: keyRejection, status: 'INVALID_ARGUMENT' }));
      answers.push(...observation.events.map(item => item.text));
      store.acknowledge(observation.batchId);
    });
    let runtime = new LifeRuntime(cfg, store, brain);
    const messages = ['one', 'two', 'three', 'four'];
    try {
      runtime.start();
      for (const text of messages) {
        event(store, text); await step(runtime); await step(runtime);
        t.mock.timers.tick(5_000);
      }
      assert.equal(calls, 1);
      assert.equal(store.attentionHealth().state, 'model_unavailable');
      assert.equal(store.attentionHealth().quarantined, 0);
      assert.equal(store.pending(), 4);
      if (restart) { await runtime.stop(); store.close(); }
      save('fixed-value'); repaired = true;
      if (restart) { store = new Store(db); runtime = new LifeRuntime(cfg, store, brain); runtime.start(); }
      await step(runtime);
      assert.deepEqual(answers, messages);
      assert.equal(calls, 2);
      assert.deepEqual(store.attentionHealth(), HEALTHY);
    } finally { await runtime.stop(); store.close(); }
  });
}

function failedService(t: TestContext, error: Error = new Error('400: unsupported parameter')) {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const cfg = config(), dir = scratch(t);
  const db = join(dir, 'life.sqlite');
  cfg.credentialsFile = join(dir, 'credentials.json');
  cfg.model.apiKeyEnv = 'SYNTHETIC_SERVICE_KEY';
  cfg.limits.batchSize = 1;
  const key = (value: string, other = '') => writeFileSync(cfg.credentialsFile, JSON.stringify({
    version: 1, credentials: { SYNTHETIC_SERVICE_KEY: value, OTHER: other }, changes: [],
  }));
  key('secret-1');
  let store = new Store(db), broken = true;
  const answers: string[] = [];
  const calls: string[] = [];
  const brain = stub(async observation => {
    const text = observation.events[0]!.text;
    calls.push(text);
    if (text === 'preempted') {
      store.log('thought_preempted', { phase: 'calling' });
      store.acknowledge(observation.batchId);
      return;
    }
    if (broken || text.startsWith('bad')) throw error;
    answers.push(text);
    store.acknowledge(observation.batchId);
  });
  const makeRuntime = () => new LifeRuntime(cfg, store, brain, undefined, () => 0);
  let runtime = makeRuntime();
  runtime.start();
  t.after(async () => { await runtime.stop(); store.close(); });
  return {
    get store() { return store; }, cfg, key, answers, calls,
    repair() { broken = false; },
    async restart(change?: () => void) {
      await runtime.stop(); store.close();
      change?.();
      store = new Store(db); runtime = makeRuntime();
      runtime.start(); await runtime.idle();
    },
    resume() { runtime.control('resume'); },
    async tick() { await step(runtime); },
    async next() {
      const at = store.attentionHealth().resumesAt;
      if (at && at > Date.now()) t.mock.timers.tick(at - Date.now());
      await step(runtime);
    },
    async fail(text: string) {
      const item = event(store, text);
      await this.next(); await this.next();
      assert.equal(store.event(item.id)?.status, 'quarantined');
      return item.id;
    },
  };
}

test('two different isolated refusals throttle the queue, yet a good fourth message succeeds without intervention', async t => {
  const f = failedService(t);
  f.repair();
  const first = await f.fail('bad one');
  const second = await f.fail('bad two');
  const health = f.store.attentionHealth();
  assert.deepEqual(health, { state: 'retrying', category: 'rejected', since: start, resumesAt: start + 30_000, quarantined: 2 });
  event(f.store, 'bad three'); event(f.store, 'good');
  t.mock.timers.tick(29_999);
  await f.tick(); assert.equal(f.calls.length, 5, 'one fresh context trial at the second quarantine');
  await f.restart();
  assert.equal(f.calls.length, 5);
  assert.equal(f.store.attentionHealth().resumesAt, health.resumesAt);
  await f.next(); assert.equal(f.store.attentionHealth().resumesAt, Date.now() + 60_000);
  await f.next(); assert.equal(f.store.attentionHealth().resumesAt, Date.now() + 120_000);
  await f.next();
  assert.deepEqual(f.answers, ['good']);
  assert.equal(f.calls.length, 8);
  assert.deepEqual(f.store.attentionHealth(), { ...HEALTHY, quarantined: 3 });
  await f.restart(() => { f.cfg.model.id = 'different'; });
  f.resume(); event(f.store, 'next'); await f.next(); await f.next();
  assert.deepEqual(f.answers, ['good', 'next']);
  for (const id of [first, second]) assert.equal(f.store.event(id)?.status, 'quarantined');
});

for (const cause of ['rejected', 'unknown', 'timeout'] as const) {
  test('only the current ' + cause + ' streak returns after resume and success, even across restart', async t => {
    const f = failedService(t, cause === 'timeout' ? new ThoughtTimeoutError(100) : new Error(cause === 'unknown' ? 'broken' : 'HTTP 400'));
    const old = await f.fail('bad previous');
    f.repair();
    event(f.store, 'boundary'); await f.next();
    const first = await f.fail('bad oldest');
    const dismissed = await f.fail('bad dismissed');
    const forgotten = await f.fail('bad forgotten');
    const second = await f.fail('bad newest');
    f.store.resolveQuarantined(dismissed, 'dismiss'); legacyV04(f.store).forget(forgotten);
    assert.equal(f.store.attentionHealth().category, cause);
    await f.restart();
    event(f.store, 'preempted');
    event(f.store, 'probe');
    f.resume();
    assert.equal(f.store.attentionHealth().quarantined, 3, 'an intervention alone cannot confirm recovery');
    await f.next();
    assert.equal(f.store.attentionHealth().quarantined, 3, 'a preemption cannot confirm recovery');
    await f.next();
    assert.deepEqual(f.answers, ['boundary', 'probe']);
    assert.equal(f.store.attentionHealth().quarantined, 1);
    assert.equal(f.store.event(old)?.status, 'quarantined');
    assert.equal(f.store.event(dismissed)?.status, 'dismissed');
    assert.equal(f.store.event(forgotten), undefined);
    for (const id of [first, second]) {
      assert.equal(f.store.event(id)?.status, 'pending');
      assert.equal(attempts(f.store, id), 0);
    }
    assert.equal(f.store.pending(), 2);
    assert.equal(f.store.claim(1)?.events[0]?.id, first);
    assert.equal(f.store.claim(1)?.events[0]?.id, second);
  });
}

for (const change of ['key', 'model', 'resume']) for (const restart of [false, true]) {
  test('a general refusal recovers an otherwise empty queue after ' + change + ', restart=' + restart, async t => {
    const f = failedService(t);
    const messages = ['first', 'second', 'third', 'fourth'];
    for (const message of messages) await f.fail(message);
    assert.equal(f.store.attentionHealth().quarantined, 4);
    f.key('secret-1', 'unrelated');
    await f.tick();
    assert.equal(f.calls.length, 9);
    f.repair();
    const repair = () => {
      if (change === 'model') f.cfg.model.id = 'new-model';
      if (change === 'key') f.key('secret-2');
    };
    if (restart) {
      await f.restart(repair);
      if (change === 'resume') assert.equal(f.calls.length, 9, 'an unrelated file edit cannot release the wait');
    } else repair();
    if (change === 'resume') f.resume();
    for (let i = 0; i < 5; i++) await f.tick();
    assert.deepEqual(f.answers, messages);
    assert.equal(f.calls.length, 13);
    assert.equal(f.store.pending(), 0);
    assert.deepEqual(f.store.attentionHealth(), HEALTHY);
  });
}

test('unrelated saved credentials and a plain restart cannot confirm recovery', async t => {
  const f = failedService(t);
  await f.fail('message-1');
  await f.fail('message-2');
  const values = JSON.stringify(f.store.db.prepare('SELECT * FROM settings').all());
  for (const value of ['message-1', 'message-2', 'secret-1', digest('secret-1'), digest([stableJson(f.cfg.model), 'secret-1'])]) {
    assert.ok(!values.includes(value));
  }
  const save = (name: string, value: string) => {
    const keys = new Credentials({ file: f.cfg.credentialsFile });
    keys.set(name, value, keys.revision);
  };
  f.repair();
  await f.restart(() => save('OTHER', 'unrelated'));
  assert.equal(f.calls.length, 5);
  assert.equal(f.store.attentionHealth().state, 'retrying');
  await f.restart(() => save(f.cfg.model.apiKeyEnv, 'secret-2'));
  await f.tick(); await f.tick();
  assert.deepEqual(f.answers, ['message-1', 'message-2']);
});

test('a still-refused probe stays quarantined when a later thought succeeds', async t => {
  const f = failedService(t);
  const persistent = await f.fail('bad input');
  const interrupted = await f.fail('ordinary');
  f.repair(); f.resume();
  await f.next(); await f.next();
  assert.equal(f.store.event(persistent)?.status, 'quarantined');
  event(f.store, 'probe'); await f.next();
  assert.equal(f.store.event(persistent)?.status, 'quarantined');
  assert.equal(f.store.event(interrupted)?.status, 'pending');
  await f.next();
  assert.deepEqual(f.answers, ['probe', 'ordinary']);
});

test('an offline resume records a repair for the next successful thought', async t => {
  const f = failedService(t);
  await f.fail('first'); await f.fail('second');
  const file = String(f.store.db.prepare('PRAGMA database_list').get()?.file);
  f.repair();
  await f.restart(() => {
    const offline = new Store(file);
    try { handleControl(offline, { args: ['resume'] }); }
    finally { offline.close(); }
  });
  await f.tick();
  assert.deepEqual(f.answers, ['first', 'second']);
});
