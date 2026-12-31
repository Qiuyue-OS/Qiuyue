import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LifeReader } from '../src/webui/reader.js';
import { inspectHealth } from '../src/health.js';
import { Store } from '../src/store.js';
import { callControl, handleControl, requestControl, serveControl } from '../src/control.js';
import { beginAction, config, event, fixture, qqEvent } from './helpers.js';

test('inspectHealth reports healthy clean state on a fresh store', () => {
  const cfg = config();
  cfg.database = ':memory:';
  const store = new Store(':memory:');
  try {
    const report = inspectHealth(cfg, store);
    assert.equal(report.ok, true);
    assert.ok(report.database.bytes > 0);
    assert.equal(report.pendingBacklog.total, 0);
    assert.deepEqual(report.scopesNearCap, []);
    assert.equal(report.unknownActions.count, 0);
    assert.equal(report.embeddings.unindexedCount, 0);
    assert.equal(report.embeddings.rejectedCount, 0);
    assert.equal(report.agingZeroRecallMemories.count, 0);
    assert.deepEqual(report.behaviorAnomalies.dominantNonSendTools, []);
    assert.deepEqual(report.behaviorAnomalies.repeatedSilentNotes, []);
    assert.deepEqual(report.warnings, []);
  } finally { store.close(); }
});

test('health distinguishes receipts and paused queues from a stalled runtime in both interfaces', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-shared-health-'));
  const cfg = config();
  cfg.database = join(dir, 'state.sqlite');
  cfg.development.scopeChars = 100;
  cfg.embedding.enabled = false;
  const store = new Store(cfg.database);
  const reader = new LifeReader(cfg.database);
  try {
    const now = Date.now();
    const check = (ok: boolean, status: string) => {
      const cli = inspectHealth(cfg, store, { now }), web = reader.health(cfg, now);
      assert.deepEqual([cli.ok, cli.status, web.ok, web.status], [ok, status, ok, status]);
      assert.deepEqual(cli.issues, web.issues);
      assert.deepEqual(cli.unknownActions, { count: 1 });
      assert.deepEqual(web.unknownActions, cli.unknownActions);
    };
    const attempt = store.beginAction('one', 'like', {}, []);
    store.finishAction(attempt.action.id, 'unknown', { message: 'No receipt' });
    check(true, 'ok');
    const source = event(store);
    store.db.prepare('UPDATE events SET received_at=? WHERE id=?').run(now - 600_000, source.id);
    check(false, 'bad');
    store.setSetting('paused', true);
    check(true, 'ok');
    store.setSetting('paused', false);
    store.acknowledge(store.claim(1)!.batchId);
    store.writeMemory({ kind: 'habit', title: 'One', content: 'a'.repeat(92), scope: 'global', importance: 6, sources: [source.id] }, false);
    check(true, 'ok');
    store.writeMemory({ kind: 'habit', title: 'Two', content: 'more', scope: 'global', importance: 6, sources: [source.id] }, false);
    check(true, 'ok');
    assert.equal(reader.health(cfg, now).scopeUsage.criticalCount, 1);
    assert.deepEqual(inspectHealth(cfg, store, { now }).warnings, []);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a burst of new events, older experiences with no recalls and recovered errors are statistics', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-statistics-'));
  const cfg = config();
  cfg.database = join(dir, 'life.sqlite');
  cfg.embedding.enabled = false;
  const store = new Store(cfg.database);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const now = Date.now();
  store.transaction(() => {
    for (let i = 0; i < 28; i++) {
      const source = event(store);
      store.writeMemory({ kind: 'experience', title: 'Tea', content: 'Tea', importance: 2, sources: [source.id] }, false);
    }
    store.db.prepare('UPDATE memories SET created_at=?').run(now - 30 * 86_400_000);
    store.log('recall_error', { stage: 'rerank' });
  });
  const cli = inspectHealth(cfg, store, { now }), web = new LifeReader(cfg.database).health(cfg, now);
  assert.deepEqual([cli.status, web.status], ['ok', 'ok']);
  assert.deepEqual(cli.warnings, []);
  assert.equal(web.agingExperiences.agingZeroRecallCount, 28);
  assert.equal(web.pendingEvents.pending, 28);
  assert.equal(web.embeddingIndex.recentRecallErrors, 1);
});

test('health measures dispatchable work during rest and notices real queue progress', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-queue-health-'));
  const cfg = config();
  cfg.database = join(dir, 'life.sqlite');
  const store = new Store(cfg.database, true);
  const reader = new LifeReader(cfg.database);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const now = Date.now();
  const due = now + 3_600_000;
  store.schedule('Breakfast', 'life', due, [], true, { keywords: ['tea'] });
  store.syncRest(now);
  for (let i = 0; i < 25; i++) event(store, 'Small talk');
  const check = (when: number, status: string, eligible: number) => {
    const cli = inspectHealth(cfg, store, { now: when }), web = reader.health(cfg, when);
    assert.deepEqual([cli.status, web.status], [status, status]);
    assert.equal(cli.pendingBacklog.held, 25);
    assert.equal(web.pendingEvents.held, 25);
    assert.equal(web.pendingEvents.eligible, eligible);
    assert.equal(web.pendingEvents.restUntil, due);
    assert.equal(web.pendingEvents.stalled, status === 'bad');
  };
  check(now + 600_000, 'ok', 0);
  event(store, 'Tea time');
  store.receive(qqEvent({ key: 'direct', at: now, kind: 'message', actorId: 7, text: 'Hi', payload: { message_type: 'private' } }, store))!;
  check(now + 600_000, 'bad', 2);
  store.log('observation_dispatched', { mode: 'run' });
  store.db.prepare("UPDATE trace SET at=? WHERE kind='observation_dispatched'").run(now + 590_000);
  check(now + 600_000, 'ok', 2);
  check(now + 900_000, 'bad', 2);
});

test('repeated scope refusals are a local warning until a write succeeds or space is freed', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-scope-health-'));
  const path = join(dir, 'life.sqlite');
  const f = fixture(undefined, new Store(path));
  const { store, cfg } = f;
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  cfg.database = path;
  const reader = new LifeReader(path);
  const input = { kind: 'habit' as const, title: 'Tea', importance: 5, sources: [event(store).id] };
  const first = store.writeMemory({ ...input, content: 'a'.repeat(cfg.development.scopeChars - 5) }, false);
  const remember = f.tools.current().find(tool => tool.name === 'remember')!;
  const reject = () => assert.throws(() => remember.prepareArguments!({ ...input, content: 'Prepare tea' }), /above the limit/);
  const check = (status: string) => {
    const cli = inspectHealth(cfg, store), web = reader.health(cfg);
    assert.equal(cli.status, status);
    assert.equal(web.status, status);
    assert.deepEqual(cli.issues, web.issues);
  };
  reject();
  check('ok');
  reject();
  check('warn');
  assert.equal(inspectHealth(cfg, store).issues[0]?.code, 'scope_full');
  store.writeMemory({ ...input, content: 'Tea' }, false, cfg.development);
  check('ok');
  reject();
  reject();
  check('warn');
  store.retireMemory(first.id);
  check('ok');
});

test('inspectHealth flags dominant non-send tools and repeated silent notes in working context', () => {
  const cfg = config();
  cfg.database = ':memory:';
  const now = Date.parse('2026-12-23T00:00:00Z');
  const store = new Store(':memory:');
  try {
    // Dominant non-send tool: 25 non-send vs 5 sends (>40% and >=20).
    for (let i = 0; i < 25; i++) {
      const { action } = beginAction(store, `mark-${i}`, 'qq_main__mark_group_msg_as_read', { group_id: 100, message_id: i }, []);
      store.finishAction(action.id, 'success', { ok: true });
      store.db.prepare('UPDATE actions SET created_at=? WHERE id=?').run(now - 1000 * (i + 1), action.id);
    }
    for (let i = 0; i < 5; i++) {
      const { action } = beginAction(store, `send-${i}`, 'qq_main__send_group_msg', { group_id: 100, message: `hi ${i}` }, []);
      store.finishAction(action.id, 'success', { message_id: i });
      store.db.prepare('UPDATE actions SET created_at=? WHERE id=?').run(now - 1000 * (i + 1), action.id);
    }
    // Five repeated silent assistant notes in working_context.
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = `ctx:note-${i}`;
      ids.push(id);
      store.db.prepare('INSERT INTO context_records(id,at,message,source_ids) VALUES (?,?,?,?)').run(
        id, now - 1000 * i, JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: 'Testing finished; nothing needs to be sent.' }] }), '[]',
      );
    }
    store.db.prepare('INSERT OR REPLACE INTO working_context(id,identity,generation,data,updated_at) VALUES (1,?,?,?,?)').run(
      'ident', 0, JSON.stringify({ identity: 'ident', generation: 0, messageIds: ids, sources: [] }), now,
    );

    const report = inspectHealth(cfg, store, { now });
    assert.equal(report.behaviorAnomalies.dominantNonSendTools.length, 1);
    assert.equal(report.behaviorAnomalies.dominantNonSendTools[0]!.kind, 'qq_main__mark_group_msg_as_read');
    assert.equal(report.behaviorAnomalies.repeatedSilentNotes.length, 1);
    assert.equal(report.behaviorAnomalies.repeatedSilentNotes[0]!.count, 5);
    assert.ok(report.warnings.some(w => /Non-send tool qq_main__mark_group_msg_as_read/.test(w)));
    assert.ok(report.warnings.some(w => /Working context contains 5 repeated silent notes/.test(w)));
  } finally { store.close(); }
});

test('inspectHealth reports DB size, backlog, scopes >= 75% cap, unknown actions, unindexed/rejected embeddings, and 0-recall aging memories', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-health-'));
  const cfg = config();
  cfg.database = join(dir, 'life.sqlite');
  cfg.development.scopeChars = 100;
  cfg.development.entryChars = 100;
  cfg.embedding.enabled = true;
  cfg.embedding.model = 'embed-v1';
  const now = Date.parse('2026-12-01T12:00:00Z');
  const store = new Store(cfg.database);
  try {
    // 1. Pending backlog: 1 stale waking event + 1 ambient event.
    const waking = event(store, 'Stale pending message');
    store.db.prepare('UPDATE events SET received_at=? WHERE id=?').run(now - 600_000, waking.id);
    const ambient = store.receive(qqEvent({ key: 'amb-1', kind: 'notice:notify:input_status', at: now - 10_000, actorId: 7, text: 'typing', payload: {} }, store))!;
    assert.ok(ambient);

    // 2. Development scopes: habit:global at 82% (>= 75%, reported) and practice:global at 40% (< 75%, omitted).
    const src = store.receive(qqEvent({ key: 'src-1', kind: 'message', at: now - 30 * 86_400_000, groupId: 100, actorId: 7, text: 'Source', payload: { message_type: 'group', group_name: 'Music Room', message: [{ type: 'text', data: { text: 'Source' } }] } }, store), true)!;
    const habit = store.writeMemory({ kind: 'habit', scope: 'global', title: 'Short replies', content: 'a'.repeat(82), importance: 6, sources: [src.id] }, false);
    store.writeMemory({ kind: 'practice', scope: 'global', title: 'Group slang', content: 'b'.repeat(40), importance: 5, sources: [src.id] }, false);
    store.writeMemory({ kind: 'impression', scope: 'person:qq:user:7', title: 'Close friend', content: 'c'.repeat(96), importance: 7, sources: [src.id] }, false);

    // 3. Unresolved unknown action.
    const unknown = beginAction(store, 'unk-1', 'qq_main__send_group_msg', { group_id: 100, message: 'Hello?' }, [src.id]);
    store.finishAction(unknown.action.id, 'unknown', { message: 'timeout' });
    const okAct = beginAction(store, 'ok-1', 'qq_main__send_group_msg', { group_id: 100, message: 'Confirmed' }, [src.id]);
    store.finishAction(okAct.action.id, 'success', { message_id: 1 });

    // 4. Aging 0-recall memories (> 14d with 0 recalls) vs recalled aging memory vs recent memory.
    const oldZero = store.writeMemory({ kind: 'experience', title: 'Forgotten picnic', content: 'Went to the park.', importance: 5, sources: [src.id] }, false);
    const oldRecalled = store.writeMemory({ kind: 'experience', title: 'Remembered show', content: 'Live gig.', importance: 8, sources: [src.id] }, false);
    const young = store.writeMemory({ kind: 'experience', title: 'Yesterday tea', content: 'Oolong tea.', importance: 5, sources: [src.id] }, false);
    store.db.prepare('UPDATE memories SET created_at=? WHERE id IN (?,?)').run(now - 25 * 86_400_000, oldZero.id, oldRecalled.id);
    store.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(now - 2 * 86_400_000, young.id);
    store.noteRecalled('spontaneous', [{ id: oldRecalled.id, similarity: 0.9 }]);

    // 5. Embeddings: index 2 memories, leave others unindexed, and log 1 rejected memory in trace.
    store.saveMemoryVectors(habit.id, 'embed-v1', [{ line: 'Short replies', vector: new Float32Array([1, 0]) }]);
    store.saveMemoryVectors(oldRecalled.id, 'embed-v1', [{ line: 'Remembered show', vector: new Float32Array([0, 1]) }]);
    store.log('recall_error', { stage: 'memory', memoryId: oldZero.id, message: '400 content policy' });

    const report = inspectHealth(cfg, store, { now });
    assert.equal(report.ok, false);
    assert.ok(report.database.bytes > 0);
    assert.equal(report.pendingBacklog.total, 2);
    assert.equal(report.pendingBacklog.waking, 1);
    assert.equal(report.pendingBacklog.ambient, 1);
    assert.equal(report.pendingBacklog.oldestPendingAgeMs, 600_000);

    assert.equal(report.scopesNearCap.length, 2);
    assert.equal(report.scopesNearCap[0]!.scope, 'person:qq:user:7');
    assert.equal(report.scopesNearCap[0]!.percent, 96);
    assert.equal(report.scopesNearCap[1]!.scope, 'global');
    assert.equal(report.scopesNearCap[1]!.kind, 'habit');
    assert.equal(report.scopesNearCap[1]!.percent, 82);

    assert.equal(report.unknownActions.count, 1);
    assert.equal(store.listUnknownActions().items[0]!.id, unknown.action.id);

    assert.equal(report.embeddings.enabled, true);
    assert.equal(report.embeddings.indexedMemories, 2);
    assert.equal(report.embeddings.unindexedCount, report.embeddings.totalMemories - 2);
    assert.equal(report.embeddings.rejectedCount, 1);
    assert.deepEqual(report.embeddings.rejectedMemoryIds, [oldZero.id]);

    assert.equal(report.agingZeroRecallMemories.count, 1);
    assert.equal(report.agingZeroRecallMemories.items[0]!.id, oldZero.id);
    assert.equal(report.agingZeroRecallMemories.items[0]!.ageDays, 25);
    assert.ok(report.warnings.every(w => !/scopeChars|0 recalls/.test(w)));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('health exposes pending legacy cleanup without creating deletion jobs or modifying sequence numbers', () => {
  const cfg = config();
  const store = new Store(':memory:');
  try {
    assert.equal('forget' in store, false);
    assert.equal('forgetPlan' in store, false);
    assert.equal('forgetPreview' in store, false);
    assert.equal(store.setting('forgetSeq', null), null);
    assert.equal(store.setting('appsForgetCleanupSeq', null), null);
    store.setSetting('forgetSeq', 12);
    store.setSetting('appsForgetCleanupSeq', 11);
    store.setSetting('drawingForgetCleanup', [{ uuid: crypto.randomUUID(), binding: null }]);
    const health = inspectHealth(cfg, store);
    assert.ok(health.warnings.some(w => w.includes('Legacy drawing cleanup is pending')));
    assert.ok(health.warnings.some(w => w.includes('Legacy App cleanup is pending')));
    assert.equal(store.setting('appsForgetCleanupSeq'), 11);
    assert.equal(store.setting('forgetSeq'), 12);
    assert.equal(store.setting<unknown[]>('drawingForgetCleanup')!.length, 1);
  } finally { store.close(); }
});

test('health control command works through live socket and offline requestControl', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-health-ctl-'));
  const cfg = config();
  cfg.database = join(dir, 'life.sqlite');
  cfg.socket = join(dir, 'control.sock');
  const store = new Store(cfg.database);
  const server = await serveControl(cfg.socket, req => handleControl(store, req, undefined, undefined, { config: cfg }));
  try {
    const live = await callControl(cfg.socket, { args: ['health'] }) as { ok: boolean; database: { bytes: number } };
    assert.equal(live.ok, true);
    assert.ok(live.database.bytes > 0);
  } finally {
    server.closeClients();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
  try {
    const offline = await requestControl(cfg, { args: ['health'] }) as { ok: boolean; pendingBacklog: { total: number } };
    assert.equal(offline.ok, true);
    assert.equal(offline.pendingBacklog.total, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('health drops resolved, retired and forgotten embedding rejections while retaining active failures', async () => {
  const { LifeReader } = await import('../src/webui/reader.js');
  const cfg = config();
  const dir = mkdtempSync(join(tmpdir(), 'history-health-'));
  cfg.database = join(dir, 'life.sqlite');
  cfg.embedding.enabled = true;
  cfg.embedding.model = 'current';
  const store = new Store(cfg.database);
  try {
    const rejected = (title: string) => {
      const src = event(store, title);
      const m = store.writeMemory({ kind: 'habit', scope: 'global', title, content: title, importance: 5, sources: [src.id] }, false);
      store.log('recall_error', { stage: 'memory', memoryId: m.id, message: 'refused' });
      return m.id;
    };
    const id = rejected('still missing');
    store.transaction(() => { for (let n = 0; n < 201; n++) store.log('recall_error', { stage: 'rerank' }); });
    store.retireMemory(rejected('inactive'));
    store.log('recall_error', { stage: 'memory', memoryId: 'm:removed-in-legacy-db', message: 'refused' });
    store.saveMemoryVectors(rejected('recovered'), 'current', [{ line: 'recovered', vector: new Float32Array([1, 0]) }]);
    assert.deepEqual(inspectHealth(cfg, store).embeddings.rejectedMemoryIds, [id]);
    const reader = new LifeReader(cfg.database);
    const check = (status: string) => {
      const cli = inspectHealth(cfg, store), web = reader.health(cfg);
      assert.deepEqual([cli.status, web.status], [status, status]);
      assert.deepEqual(cli.issues, web.issues);
      assert.equal(web.embeddingIndex.unindexedCount, cli.embeddings.unindexedCount);
      assert.equal(web.embeddingIndex.indexedCount, cli.embeddings.indexedMemories);
    };
    check('warn');
    const index = reader.health(cfg).embeddingIndex;
    assert.deepEqual(index.rejectedMemories.map(m => m.memoryId), [id]);
    assert.equal(index.recentRecallErrors, 205);
    cfg.embedding.enabled = false;
    check('ok');
    cfg.embedding.enabled = true;
    store.saveMemoryVectors(id, 'current', [{ line: 'ok', vector: new Float32Array([1, 0]) }]);
    const fresh = store.writeMemory({ kind: 'note', title: 'New', content: 'Tea', sources: [event(store).id], importance: 3 }, false);
    check('ok');
    const retry = () => store.log('recall_error', { stage: 'memory', model: 'current', retryable: true, memoryId: fresh.id });
    retry();
    check('ok');
    retry();
    check('warn');
    store.retireMemory(fresh.id);
    check('ok');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('older v2 action ledgers keep chat receipt evidence and do not treat all conversation writes as sends', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-behavior-'));
  const cfg = config();
  cfg.database = join(dir, 'life.sqlite');
  const original = new Store(cfg.database);
  try {
    for (let i = 0; i < 20; i++) {
      for (const kind of ['custom__announce', 'custom__send_maintenance']) {
        const { action } = original.beginAction(kind + i, kind, { i }, [], [], null, 'chat:self:group:room');
        original.finishAction(action.id, 'success', kind === 'custom__announce' ? { id: i } : { ok: true });
      }
    }
    original.db.exec('ALTER TABLE actions DROP COLUMN chat_action');
  } finally { original.close(); }
  const store = new Store(cfg.database);
  try {
    assert.equal(store.actions(50).length, 40);
    assert.ok(store.actions(50).every(action => action.chatAction === undefined));
    assert.deepEqual(inspectHealth(cfg, store).behaviorAnomalies.dominantNonSendTools.map(t => t.kind), ['custom__send_maintenance']);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
