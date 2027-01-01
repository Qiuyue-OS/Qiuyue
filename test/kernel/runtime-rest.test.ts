import assert from 'node:assert/strict';
import test from 'node:test';
import type { Brain } from '../../src/brain.js';
import type { Observation } from '../../src/domain.js';
import { requireConversationRef } from '../../src/identity.js';
import { Monitor } from '../../src/monitor.js';
import { LifeRuntime } from '../../src/runtime.js';
import { Store } from '../../src/store.js';
import { config } from '../helpers/runtime.js';

const group = 'chat:900:group:100';
const thread = 'discord:900:thread:100';
const channel = 'discord:900:channel:100';
const minute = 60_000;

function fixture(t: test.TestContext, act?: (store: Store, observation: Observation) => void) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-31T18:00:00Z') });
  const cfg = config();
  cfg.life.freeTime = { enabled: true, quietMinMs: minute, quietMaxMs: minute, gapMs: minute, perDay: 8 };
  const store = new Store(':memory:', true);
  const alarm = store.schedule('Get up', 'life', Date.now() + 8 * 3_600_000, [], true);
  const runs: string[][] = [];
  const brain: Brain = {
    streaming: true, thought: { generation: 0, sources: new Set(), triggers: new Set(), lifeOnly: false },
    run: async observation => {
      runs.push(observation.events.map(e => e.kind === 'message' ? e.text : e.kind));
      act?.(store, observation);
      store.acknowledge(observation.batchId);
    },
    steer: async () => false, review: async () => {}, consolidate: async () => {},
    abort: () => {}, cancelCompaction: () => false, cancelThought: () => {},
  };
  const runtime = new LifeRuntime(cfg, store, brain);
  t.after(async () => { await runtime.stop(); store.close(); });
  runtime.start();
  const step = async (ms = 0) => {
    t.mock.timers.tick(ms);
    await runtime.tick(); await runtime.idle();
    assert.deepEqual(store.logs().filter(log => log.kind === 'thought_error' || log.kind === 'runtime_error'), []);
  };
  function message(conversation: string, text: string, addressed = false, actor = '7') {
    const { platform, accountId, type } = requireConversationRef(conversation);
    return store.receive({
      key: crypto.randomUUID(), at: Date.now(), kind: 'message', text, payload: {},
      source: { platform, accountId, instance: platform, conversation, conversationType: type,
        actor: `${platform}:user:${actor}`, own: false, addressed, attention: 'normal' },
    })!;
  }
  return { cfg, store, alarm, runtime, runs, step, message };
}

test('while temporarily awake, follow-ups use normal group debounce and leave other chats for the next wake', async t => {
  const { cfg, store, runs, step, message } = fixture(t);
  cfg.limits.groupDebounceMs = 8000;
  cfg.limits.groupMaxDelayMs = 20_000;
  message(thread, 'Still awake?', true);
  await step();
  const held = [group, channel, 'discord:901:thread:100'].map(chat => message(chat, 'Elsewhere'));
  message(thread, 'Tomorrow');
  await step(1000);
  message(thread, 'at three?', false, '8');
  await step(7999);
  assert.deepEqual(runs, [['Still awake?']]);
  await step(1);
  assert.deepEqual(runs[1], ['Tomorrow', 'at three?']);
  assert.ok(held.every(e => store.event(e.id)?.status === 'pending'));

  message(channel, 'Please check', true);
  await step();
  assert.deepEqual(runs[2], ['Please check', 'rest_backlog']);
  assert.ok(held.every(e => store.event(e.id)?.status === 'processed'));
  message(channel, 'Current channel');
  message(thread, 'Original thread');
  await step(8000);
  assert.deepEqual(runs[3], ['Current channel', 'Original thread']);
});

test('an urgent recall in an awake chat leaves unrelated rest records alone', async t => {
  const { cfg, store, runs, step, message } = fixture(t);
  cfg.limits.groupDebounceMs = 8000;
  message(group, 'Hi', true);
  await step();
  const held = message(thread, 'Elsewhere');
  const original = message(group, 'Mistake');
  store.receive({ key: 'recall', kind: 'notice:retract', at: Date.now(),
    text: 'Recalled', payload: {}, source: { ...original.source!, message: { type: 'retract' } } });
  await step();
  assert.deepEqual(runs[1], ['Mistake', 'notice:retract']);
  assert.equal(store.event(held.id)?.status, 'pending');
});

test('a reply to a last-minute follow-up renews attention even after a slow decision', async t => {
  const { cfg, message, step, runs } = fixture(t, (db, { events }) => {
    if (events[0]?.text !== 'Tomorrow?') return;
    const ids = [events[0].id];
    const { action } = db.beginAction('answer', 'send', { text: 'What time?' }, ids, ids, null, group, true);
    db.finishAction(action.id, 'success', { message_id: 1 });
  });
  cfg.limits.groupDebounceMs = 8000;
  message(group, 'Hi', true);
  await step();
  await step(5 * minute - 1000);
  message(group, 'Tomorrow?');
  await step(8000);
  message(group, 'At three');
  await step(8000);
  assert.deepEqual(runs, [['Hi'], ['Tomorrow?'], ['At three']]);
});

test('a follow-up that arrived before sleep survives a debounce that ends after sleep', async t => {
  const { cfg, store, runs, step, message } = fixture(t);
  cfg.limits.groupDebounceMs = 8000;
  cfg.limits.groupMaxDelayMs = 20_000;
  message(group, 'Still up?', true);
  await step();
  await step(5 * minute - 1000);
  message(group, 'Before sleep');
  await step(1000);
  const later = message(group, 'After sleep');
  await step(7000);
  assert.deepEqual(runs, [['Still up?'], ['Before sleep']]);
  assert.equal(store.event(later.id)?.status, 'pending');
  message(group, 'Wake again', true);
  await step();
  assert.deepEqual(runs[2], ['Wake again', 'rest_backlog']);
  assert.equal(store.event(later.id)?.status, 'processed');
  message(group, 'Follow-up');
  await step(8000);
  assert.deepEqual(runs[3], ['Follow-up']);
});

test('only successful chat participation renews its own five minutes, timed from delivery', async t => {
  const { store, alarm, runs, step, message } = fixture(t);
  message(group, 'Hi', true);
  message(thread, 'Question', true);
  await step();
  await step(4 * minute);
  const reply = store.beginAction('answer', 'send', { text: 'Go ahead' }, [], [], null, thread, true);
  await step(10_000);
  store.finishAction(reply.action.id, 'success', { message_id: 1 });
  for (const status of ['failed', 'unknown'] as const) {
    const { action } = store.beginAction(status, 'send', { text: status }, [], [], null, group, true);
    store.finishAction(action.id, status, {});
  }
  const admin = store.beginAction('admin', 'admin', {}, [], [], null, group, false);
  store.finishAction(admin.action.id, 'success', {});
  message(group, 'Still here');
  await step();
  assert.deepEqual(runs, [['Hi', 'Question'], ['Still here']]);
  await step(50_000);
  message(group, 'Too late');
  message(thread, 'Still listening');
  await step();
  assert.deepEqual(runs[2], ['Still listening']);
  await step(4 * minute + 9999);
  message(thread, 'Last second');
  await step();
  assert.deepEqual(runs[3], ['Last second']);
  await step(1);
  message(thread, 'Time is up');
  await step(minute);
  assert.equal(runs.length, 4);
  assert.equal(store.pending(), 2);
  assert.deepEqual(store.wakes(), [alarm]);
});

for (const order of ['before', 'after']) {
  test(`resuming rest ${order} saying goodnight closes all temporary chats and preserves the alarm`, async t => {
    const { store, alarm, runs, step, message } = fixture(t, (db, observation) => {
      if (!observation.events.some(e => e.text === 'Goodnight')) return;
      if (order === 'before') db.resumeRest();
      const { action } = db.beginAction('night', 'send', { text: 'Sleep well' }, [], [], null, group, true);
      db.finishAction(action.id, 'success', { message_id: 2 });
      if (order === 'after') db.resumeRest();
    });
    message(thread, 'Are you there?', true);
    message(group, 'Goodnight', true);
    await step();
    message(group, 'Later');
    message(thread, 'Later too');
    await step(10_000);
    assert.equal(runs.length, 1);
    assert.equal(store.pending(), 2);
    assert.deepEqual(store.wakes(), [alarm]);
    message(group, 'One more thing', true);
    await step();
    assert.deepEqual(runs[1], ['One more thing', 'rest_backlog']);
    message(group, 'I forgot to ask');
    await step();
    assert.deepEqual(runs[2], ['I forgot to ask']);
  });
}

test('temporary attention still respects conversation policies and ignored actors', async t => {
  const { cfg, store, runs, step, message } = fixture(t);
  cfg.policies = { conversations: { [group]: { mode: 'addressed-only' }, [channel]: { mode: 'observe-only' } },
    ignoredActors: ['discord:user:8'] };
  message(group, 'Mention', true);
  message(channel, 'Observe', true);
  message(thread, 'Reply', true);
  await step();
  message(group, 'Ordinary follow-up');
  message(thread, 'Ignored', false, '8');
  message(thread, 'Allowed');
  await step();
  assert.deepEqual(runs, [['Mention', 'Reply'], ['Allowed']]);
  assert.equal(store.pending(), 0);
});

test('the operator sees the temporary chat while the scheduled rest remains pending', async t => {
  const { cfg, store, runtime, message, step } = fixture(t);
  const monitor = new Monitor(cfg, store);
  try {
    message(group, 'Still up?', true);
    await step();
    assert.equal(runtime.inspectTasks().rest.temporarilyAwake, true);
    assert.deepEqual(monitor.snapshot().status.temporaryRestChats, [{ conversation: group, until: Date.now() + 5 * minute }]);
    await step(5 * minute);
    assert.equal(monitor.snapshot().status.temporaryRestChats, undefined);
    assert.equal(runtime.inspectTasks().rest.resting, true);
    assert.ok(!runtime.inspectTasks().rest.temporarilyAwake);
  } finally { monitor.close(); }
});
