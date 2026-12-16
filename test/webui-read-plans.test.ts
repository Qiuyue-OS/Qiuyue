import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { inspectHealth } from '../src/health.js';
import { Store } from '../src/store.js';
import { LifeReader } from '../src/webui/reader.js';
import { config } from './helpers.js';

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
    assert.equal(report.groups[0]?.model, 'last');
    assert.equal(report.totals.success, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
