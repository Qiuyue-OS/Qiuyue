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
import { classifyError, providerRetryAt } from '../src/failure-policy.js';
import { Monitor, type DisplayPacket } from '../src/monitor.js';
import { LifeRuntime, inspectOfflineTasks } from '../src/runtime.js';
import { Store } from '../src/store.js';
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
    f.faux.setResponses([answer(call('qq_main__get_msg', { message_id: -42 })), refused, refused]);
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
    assert.equal(f.store.dailyCalls(), 3);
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

for (const repair of ['key', 'model']) {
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
        res.writeHead(repair === 'key' ? 401 : 404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'request refused' } }));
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
    saveKey(repair === 'key' ? 'old-key' : 'corrected');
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
      if (repair === 'key') saveKey('corrected');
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
    store.forget(origin.id);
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
