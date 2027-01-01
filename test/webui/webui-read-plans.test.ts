import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { inspectHealth } from '../../src/health.js';
import { Store } from '../../src/store.js';
import { LifeReader } from '../../src/webui/reader.js';
import { config } from '../helpers/runtime.js';

test('recent overview events merge the indexed lifecycle states and retain insertion order on ties', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-recent-events-'));
  const path = join(dir, 'life.sqlite');
  const store = new Store(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const add = store.db.prepare(`INSERT INTO events(id, source_key, kind, at, text, payload, status, source, actor_ref, conversation_ref)
    VALUES (?, ?, 'message', ?, 'text', '{}', ?, ?, 'actor', 'chat')`);
  add.run('old', 'old', 1, 'processed', '{"actorName":"Someone","conversationName":"Room"}');
  add.run('first', 'first', 10, 'processed', '{}');
  add.run('second', 'second', 10, 'pending', '{}');
  add.run('third', 'third', 10, 'processing', '{}');
  add.run('new', 'new', 11, 'processing', '{}');
  add.run('transport', 'transport', 13, 'processed', '{"attention":"transport"}');
  add.run('typing', 'typing', 12, 'pending', '{"ephemeral":true}');

  const reader = new LifeReader(path);
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  const rows = reader.recentEvents(3);
  prepare.mock.restore();
  assert.deepEqual(rows.map(row => row.id), ['new', 'first', 'second']);
  assert.ok(rows.every(row => row.actorName === 'Someone' && row.conversationName === 'Room'));
  assert.deepEqual(reader.recentEvents().map(row => row.id), ['new', 'first', 'second', 'third', 'old']);
  const plans = prepare.mock.calls.flatMap(({ arguments: [sql] }) =>
    store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => String(row.detail)));
  assert.doesNotMatch(plans.join('\n'), /^SCAN events\b|^USE TEMP B-TREE FOR ORDER BY$/m);
  assert.equal(plans.filter(line => line.includes('USING INDEX event_actor ')).length, 1);
  assert.equal(plans.filter(line => line.includes('USING INDEX event_conversation ')).length, 1);
});

test('health and cost analytics avoid scanning unrelated action, trace and vector rows', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-read-plans-'));
  const cfg = config();
  cfg.database = join(dir, 'life.sqlite');
  cfg.embedding.enabled = true;
  cfg.embedding.model = 'embed-v1';
  const store = new Store(cfg.database);
  try {
    const reader = new LifeReader(cfg.database);
    // Inspect the actual statements from both sides of GET /api/health without timing the test machine.
    const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
    reader.health(cfg);
    inspectHealth(cfg, store);
    reader.modelUsage(Date.now(), { window: '7d' });
    prepare.mock.restore();

    const plans = prepare.mock.calls.flatMap(({ arguments: [sql] }) =>
      store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => String(row.detail)));
    const details = plans.join('\n');
    assert.match(details, /SEARCH trace USING COVERING INDEX .* \(at>\?\)/);
    assert.doesNotMatch(details, /SCAN (?:trace|t|actions)(?:$| USING INDEX actions_time$)/m);
    assert.match(details, /SEARCH memory_vectors USING COVERING INDEX .* \(model=\?\)/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('usage merges model traces in insertion order even when the clock moves backwards', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-usage-order-'));
  const path = join(dir, 'life.sqlite');
  const store = new Store(path);
  try {
    const now = Date.now();
    store.db.prepare("INSERT INTO calls VALUES ('call', ?, 'run')").run(now - 3000);
    const trace = store.db.prepare('INSERT INTO trace(at, kind, data) VALUES (?, ?, ?)');
    trace.run(now - 1000, 'model_request_started', JSON.stringify({ callId: 'call', model: 'first' }));
    trace.run(now - 2000, 'model_request_finished', JSON.stringify({ callId: 'call', model: 'last', status: 'success' }));
    const report = new LifeReader(path).modelUsage(now);
    assert.equal(report.modelGroups[0]?.model, 'last');
    assert.equal(report.totals.success, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('today uses the same configured midnight as the overview, including fractional zone offsets', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-usage-today-'));
  const path = join(dir, 'life.sqlite');
  const store = new Store(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const timeZone = 'Asia/Kathmandu';
  const midnight = Date.parse('2026-12-31T00:00:00+05:45');
  const now = midnight + 3_600_000;
  for (const at of [midnight - 1, midnight, now - 1]) {
    const callId = String(at);
    store.db.prepare('INSERT INTO calls VALUES (?, ?, ?)').run(callId, at, 'run');
    store.db.prepare('INSERT INTO trace(at, kind, data) VALUES (?, ?, ?)').run(at, 'model_request_finished',
      JSON.stringify({ callId, model: 'test', status: 'success' }));
  }
  const reader = new LifeReader(path);
  const today = reader.modelUsage(now, { window: 'today', timeZone });
  assert.equal(today.since, midnight);
  assert.equal(today.total, store.dailyCalls(now, timeZone));
  assert.deepEqual(today.series.map(row => [row.label, row.calls]), [['00:00', 2], ['01:00', 0]]);
  assert.equal(reader.modelUsage(now, { window: '24h' }).total, 3);
});
