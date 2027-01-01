import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AppHost, createAppInstance } from '../../src/app-host.js';
import { defineApp, type AppContext, type AppPublishEvent } from '../../src/app-sdk.js';
import { fauxProvider } from '@earendil-works/pi-ai';
import { buildObservationMessage } from '../../src/brain-observation.js';
import type { Observation } from '../../src/domain.js';
import { Store } from '../../src/store.js';
import { config, dropEvents } from '../helpers/runtime.js';
import { createTools } from '../../src/tools.js';

async function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'chat-recovery-'));
  const store = new Store(':memory:');
  const host = new AppHost();
  let ctx!: AppContext;
  const instance = await createAppInstance({
    instanceId: 'example_main', account: { platform: 'example', accountId: '10' },
    definition: defineApp({
      id: 'example', apiVersion: 3, traits: { multiInstance: true, account: { platform: 'example' } },
      setup(context) { ctx = context; },
    }),
    store, host, directory: dir, dataDirectory: dir, settings: {}, credential: () => undefined,
  });
  host.install([instance]);
  await host.start();
  t.after(async () => { await host.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, ctx };
}

async function render(store: Store, observation: Observation) {
  const cfg = config();
  const thought = { generation: 0, sources: new Set<string>(), triggers: new Set<string>(), lifeOnly: false };
  const result = await buildObservationMessage({
    config: cfg, store, tools: createTools(cfg, store, () => thought), model: fauxProvider().getModel(),
    contextTokens: 20_000, observation, thought, signal: new AbortController().signal,
  });
  return { text: JSON.stringify(result.content), ids: result.recordEventIds ?? [] };
}

const at = Date.now() - 60_000;
function message(group: string, id: number): AppPublishEvent {
  return { key: group + '/' + id, text: 'line-' + id, kind: 'message', messageId: String(id), actor: 'person',
    conversation: { type: 'group', id: group }, at: at + id };
}

test('one recovered chat record survives restart and includes only newly admitted messages', async t => {
  const { store, ctx } = await fixture(t);
  assert.equal(ctx.history.lastReceivedAt!(), undefined);
  ctx.publish(message('a', 2));
  assert.ok(ctx.history.lastReceivedAt!());
  store.acknowledge(store.claim(1)!.batchId);
  ctx.publishBacklog!([message('a', 3), message('a', 2), message('a', 1), message('b', 4), message('a', 3)]);
  assert.equal(store.pending(), 3);
  store.recover();
  const first = store.claim(1)!;
  assert.deepEqual(first.events.map(e => e.kind), ['recovery_backlog']);
  assert.equal(store.pending(), 0);
  store.recover();
  const again = store.claim(1)!;
  assert.equal(again.events[0]!.id, first.events[0]!.id);
  const { text, ids } = await render(store, again);
  assert.doesNotMatch(text, /While you rested/);
  assert.match(text, /line-1.*line-3.*line-4/s);
  assert.match(text, /\[message_id 3\]/);
  assert.doesNotMatch(text, /line-2/);
  assert.equal(ids.length, 3);
  store.acknowledge(again.batchId);
  ctx.publishBacklog!([message('a', 1), message('b', 4)]);
  assert.equal(store.claim(1), undefined);
});

test('recovery respects policy, direct addressing, rest holds and atomic validation', async t => {
  const { store, ctx } = await fixture(t);
  assert.throws(() => ctx.publishBacklog!([message('a', 1), { ...message('a', 2), kind: 'wake' }]));
  assert.equal(store.pending(), 0);
  ctx.publishBacklog!([message('a', 1), message('b', 2), { ...message('a', 3), addressed: true },
    { ...message('a', 4), actor: 'ignored' }]);
  store.applyPolicies({ ignoredActors: ['example:user:ignored'], conversations: { 'example:10:group:b': { mode: 'observe-only' } } });
  assert.deepEqual(store.restHeld().map(e => e.text), ['line-1']);
  const direct = store.claim(1, true, true)!;
  assert.deepEqual(direct.events.map(e => e.text), ['line-3']);
  store.acknowledge(direct.batchId);
  assert.equal(store.claim(1, true, true), undefined);
  assert.equal(store.claim(1)!.events[0]!.kind, 'recovery_backlog');
});

test('a tombstoned message drops from the recovery record and a later catch-up cannot restore it', async t => {
  const { store, ctx } = await fixture(t);
  ctx.publishBacklog!([message('a', 1), message('a', 2)]);
  const batch = store.claim(1)!;
  const first = ctx.history.messageById('example:10:group:a', '1')!;
  store.db.prepare('INSERT INTO tombstones VALUES (?)').run(store.event(first.id)!.key);
  dropEvents(store, first.id);
  const { text, ids } = await render(store, batch);
  assert.doesNotMatch(text, /line-1/);
  assert.match(text, /line-2/);
  assert.equal(ids.includes(first.id), false);
  store.acknowledge(batch.batchId);
  ctx.publishBacklog!([message('a', 1)]);
  assert.equal(store.claim(1), undefined);
  assert.equal(ctx.history.messageById('example:10:group:a', '1'), undefined);
});
