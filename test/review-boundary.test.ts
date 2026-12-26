import test from 'node:test';
import assert from 'node:assert/strict';
import { fauxAssistantMessage as answer, fauxToolCall as call } from '@earendil-works/pi-ai';
import { LifeRuntime } from '../src/runtime.js';
import { event, fixture, textMsg } from './helpers.js';

function maintenance(revisit = true) {
  const f = fixture();
  f.cfg.memory.reflectionEveryEvents = revisit ? 1000 : 1;
  f.cfg.memory.revisitBatch = revisit ? 4 : 0;
  f.cfg.compaction.idleAfterMs = 0;
  const source = event(f.store, 'old entry');
  f.store.acknowledge(f.store.claim(1)!.batchId);
  const item = f.store.writeMemory({ kind: 'experience', title: 'Old', content: 'History '.repeat(100), importance: 6, sources: [source.id] }, false);
  f.store.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(Date.now() - 3 * 86_400_000, item.id);
  return { f, source, item, runtime: new LifeRuntime(f.cfg, f.store, f.brain, f.reviewer) };
}

for (const stop of ['limit', 'invalid', 'length', 'overflow'] as const) {
  test(`a revisit stopped by ${stop} stays due and waits before retrying`, async () => {
    const { f, item, runtime } = maintenance();
    try {
      const recall = answer(call('recall', { id: item.id }));
      if (stop === 'limit') f.cfg.limits.maxTurnsPerRun = 1;
      f.reviewFaux.setResponses(stop === 'invalid'
        ? [answer(call('recall', { ids: [] })), answer('Nothing more')]
        : stop === 'overflow' ? [recall, { ...answer(''), stopReason: 'error', errorMessage: 'prompt is too long: 213462 tokens > 200000 maximum' }]
        : stop === 'length' ? [{ ...answer('cut off'), stopReason: 'length' }] : [recall]);
      runtime.start();
      await runtime.idle();
      const calls = f.reviewFaux.state.callCount;
      assert.deepEqual(f.store.revisitDue(4, 600).map(row => row.memory.id), [item.id]);
      assert.equal(f.store.logs(100).some(l => l.kind === 'review_stopped'), true);
      assert.equal(f.store.logs(100).some(l => ['review_finished', 'revisit_finished'].includes(l.kind)), false);
      await runtime.tick(); await runtime.idle();
      assert.equal(f.reviewFaux.state.callCount, calls);
      assert.equal(f.store.setting('revisitsDone', false), false);
    } finally { await runtime.stop(); f.store.close(); }
  });
}

test('an unconsumed chat page advances neither the review cursor nor the scheduler watermark', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { f, source, runtime } = maintenance(false);
  const chat = source.source!.conversation!;
  const before = f.store.reviewMark(chat);
  try {
    f.cfg.limits.maxTurnsPerRun = 1;
    const read = answer(call('read_chat_record', { conversation: chat }));
    f.reviewFaux.setResponses([read]);
    runtime.start(); await runtime.idle();
    assert.equal(f.store.reviewMark(chat), before);
    assert.equal(f.store.setting('reflectionWatermark', 0), 0);
    await runtime.tick(); await runtime.idle();
    assert.equal(f.reviewFaux.state.callCount, 1);
    f.cfg.limits.maxTurnsPerRun = 2;
    f.reviewFaux.setResponses([read, context => {
      assert.match(JSON.stringify(context.messages.at(-1)), /old entry/);
      return answer('Done');
    }]);
    t.mock.timers.tick(600001);
    await runtime.tick(); await runtime.idle();
    assert.equal(f.reviewFaux.state.callCount, 3);
    assert.equal(f.store.setting('reflectionWatermark', 0), 1);
    assert.ok(f.store.reviewMark(chat) > source.at);
  } finally { await runtime.stop(); f.store.close(); }
});

test('a final length stop does not claim recovery, enter error backoff or repeat an unknown action', async () => {
  let attempts = 0;
  const f = fixture({ execute: async () => { attempts++; throw new Error('lost receipt'); } });
  const runtime = new LifeRuntime(f.cfg, f.store, f.brain);
  try {
    const observed = event(f.store);
    f.faux.setResponses([
      ...Array.from({ length: 14 }, (_, i) => answer(call('set_activity', { activity: 'x'.repeat(280) + i }))),
      answer([call('qq_main__send_group_msg', { group_id: 100, message: textMsg('sent') }), call('set_activity', { activity: 'final' })]),
      { ...answer('partial'), stopReason: 'length' },
    ]);
    runtime.start(); await runtime.idle();
    assert.equal(f.faux.state.callCount, 16);
    assert.equal(f.store.dailyCalls(), 16);
    assert.equal(attempts, 1);
    assert.deepEqual(f.store.actions().map(a => a.status), ['unknown']);
    assert.equal(f.store.settings().activity, 'final');
    assert.equal(f.store.event(observed.id)?.status, 'processed');
    assert.equal(f.store.logs(300).some(l => l.kind === 'context_overflow_recovered'), false);
    assert.equal(runtime.inspectTasks().retryAfter, null);
  } finally { await runtime.stop(); f.store.close(); }
});

for (const order of ['failure-first', 'failure-last', 'retry'] as const) {
  test(`only a successful read of the failed conversation clears a revisit error (${order})`, async () => {
    const { f, source, item, runtime } = maintenance();
    const other = event(f.store, 'other chat', 200);
    f.store.acknowledge(f.store.claim(1)!.batchId);
    const chat = source.source!.conversation!, otherChat = other.source!.conversation!;
    const invalid = call('read_chat_record', { conversation: chat, from: 'bad-date' });
    const valid = call('read_chat_record', { conversation: otherChat });
    try {
      f.reviewFaux.setResponses([
        answer(call('recall', { id: item.id })),
        answer(order === 'failure-last' ? [valid, invalid] : [invalid, valid]),
        ctx => {
          const reads = ctx.messages.filter(m => m.role === 'toolResult' && m.toolName === 'read_chat_record');
          assert.equal(reads.filter(m => m.role === 'toolResult' && m.isError).length, 1);
          return order === 'retry' ? answer(call('read_chat_record', { conversation: chat })) : answer('Done');
        },
        answer('Done'),
      ]);
      runtime.start(); await runtime.idle();
      assert.equal(f.store.recalls(item.id)?.deliberate, 1);
      assert.ok(f.store.reviewMark(otherChat) > other.at);
      assert.equal(f.store.reviewMark(chat) > source.at, order === 'retry');
      assert.equal(f.store.revisitDue(1, 600).length, order === 'retry' ? 0 : 1);
      assert.equal(f.store.logs(100).some(l => l.kind === 'revisit_finished'), order === 'retry');
      assert.equal(f.store.logs(100).some(l => l.kind === 'review_stopped'), order !== 'retry');
    } finally { await runtime.stop(); f.store.close(); }
  });
}

test('reading a different event cannot clear an unresolved event lookup', async () => {
  const { f, source, item, runtime } = maintenance();
  try {
    f.reviewFaux.setResponses([
      answer(call('recall', { id: item.id })),
      answer([call('read_event', { id: 'e:missing' }), call('read_event', { id: source.id })]),
      answer('Done'),
    ]);
    runtime.start(); await runtime.idle();
    assert.equal(f.store.revisitDue(1, 600).length, 1);
    assert.ok(f.store.logs(100).some(l => l.kind === 'review_stopped'));
  } finally { await runtime.stop(); f.store.close(); }
});
