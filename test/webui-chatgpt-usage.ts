import assert from 'node:assert/strict';
import { Store } from '../src/store.js';
import type { ModelUsageReport } from '../src/webui/reader.js';

// Both calls use the same model, API, owner, purpose and configured rate.
// Only the subscription call carries a billingMode in the actual trace contract.
export const mixedPricing = { currency: 'USD', models: {
  'openai/gpt-4.1': { input: 4, cacheRead: 2, cacheWrite: 0, output: 6 },
} };

export function seedMixedUsage(database: string, now = Date.now()) {
  const store = new Store(database, true);
  try {
    const call = store.db.prepare('INSERT INTO calls(id, at, run_id) VALUES (?, ?, ?)');
    const trace = store.db.prepare('INSERT INTO trace(at, kind, data) VALUES (?, ?, ?)');
    for (const [id, at] of [['key', now - 2 * 86_400_000], ['plan', now - 60_000]] as const) {
      const item = { callId: id, provider: 'openai', model: 'gpt-4.1', api: 'openai-responses', owner: 'main', purpose: 'thought',
        ...(id === 'plan' ? { billingMode: 'subscription' } : {}) };
      call.run(id, at, 'run-' + id);
      trace.run(at - 130, 'model_request_started', JSON.stringify(item));
      trace.run(at, 'model_request_finished', JSON.stringify({ ...item, status: 'success', finishedAt: at,
        usage: { input: 900, cacheRead: 300, cacheWrite: 0, output: 300, cost: { total: 9999 } } }));
    }
  } finally { store.close(); }
}

// Assert the server projection rather than constructing parallel UI totals.
export function assertMixedUsage(data: ModelUsageReport) {
  assert.equal(data.total, 2);
  assert.equal(data.unclassified, 0);
  for (const rows of [data.groups, data.modelGroups, data.topRequests]) {
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map(row => row.billingMode ?? 'unmarked').sort(), ['subscription', 'unmarked']);
    for (const row of rows) {
      assert.deepEqual([row.owner, row.purpose, row.provider, row.model, row.api],
        ['main', 'thought', 'openai', 'gpt-4.1', 'openai-responses']);
      assert.deepEqual([row.input, row.cacheRead, row.cacheWrite, row.output], [900, 300, 0, 300]);
      if ('calls' in row) assert.equal(row.calls, 1);
      if ('totalTokens' in row) assert.equal(row.totalTokens, 1500);
      if ('estimatedCost' in row) assert.equal(row.estimatedCost, .006);
    }
  }
  assert.ok(data.groups.every(row => !('estimatedCost' in row)));
  assert.deepEqual(data.cost, { currency: 'USD', total: .012, coveredCalls: 2, unpricedCalls: 0 });
  assert.equal(data.byPurpose.length, 3);
  const thought = data.byPurpose.find(row => row.purpose === 'thought')!;
  for (const row of [data.totals, thought]) {
    assert.deepEqual([row.calls, row.measuredCalls, row.input, row.cacheRead, row.cacheWrite, row.output, row.totalTokens, row.cacheHitRate, row.estimatedCost],
      [2, 2, 1800, 600, 0, 600, 3000, .25, .012]);
    assert.ok(!('billingMode' in row));
  }
  assert.ok(data.byPurpose.filter(row => row !== thought).every(row => row.totalTokens === 0 && row.calls === 0));
  assert.equal(data.series.length, data.window === '30d' ? 30 : 7);
  assert.deepEqual(data.series.filter(row => row.calls).map(row => [row.calls, row.totalTokens, row.estimatedCost]), [[1, 1500, .006], [1, 1500, .006]]);
}
