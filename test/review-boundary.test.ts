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

function extractContextId(context: { messages: readonly any[] }): string {
  for (let i = context.messages.length - 1; i >= 0; i--) {
    const msg = context.messages[i];
    if (msg?.role !== 'toolResult' || msg.toolName !== 'recall') continue;
    const text = msg.content?.[0]?.text ?? '';
    const match = /ctx:[0-9a-f]+/.exec(text);
    if (match) return match[0];
  }
  throw new Error('Expected a recall preview citing a ctx: record ID');
}

function longRevisitSetup(contentLen: number) {
  const f = fixture();
  f.cfg.memory.reflectionEveryEvents = 1000;
  f.cfg.memory.revisitBatch = 4;
  f.cfg.compaction.idleAfterMs = 0;
  f.cfg.limits.contextTokens = 24_000;
  f.cfg.limits.outputReserveTokens = 1000;
  f.cfg.limits.contextSafetyTokens = 500;
  const source = event(f.store, 'long revisit entry');
  f.store.acknowledge(f.store.claim(1)!.batchId);
  const item = f.store.writeMemory({
    kind: 'experience',
    title: 'Long revisit experience',
    content: 'HEAD-'.padEnd(200, 'a') + 'M'.repeat(contentLen) + '-TAIL'.padStart(200, 'z'),
    importance: 6,
    sources: [source.id],
  }, false);
  f.store.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(Date.now() - 3 * 86_400_000, item.id);
  return { f, source, item, runtime: new LifeRuntime(f.cfg, f.store, f.brain, f.reviewer) };
}

test('F-06: revisit advances when read_context reads the full archived recall after an overflow preview', async () => {
  const { f, item, runtime } = longRevisitSetup(1200);
  try {
    let ctxId = '';
    f.reviewFaux.setResponses([
      answer(call('recall', { id: item.id })),
      { ...answer(''), stopReason: 'error', errorMessage: 'prompt is too long: 25000 tokens > 24000 maximum' },
      ctx => {
        ctxId = extractContextId(ctx);
        return answer(call('read_context', { id: ctxId }));
      },
      ctx => {
        const res = ctx.messages.findLast((m: any) => m.role === 'toolResult' && m.toolName === 'read_context');
        const payload = JSON.parse((res as any).content[0].text);
        assert.equal(payload.id, ctxId);
        assert.equal(payload.nextOffset, null);
        return answer('Done');
      },
    ]);
    runtime.start(); await runtime.idle();
    assert.deepEqual(f.store.revisitDue(4, 600), []);
    assert.equal(f.store.logs(100).some(l => l.kind === 'revisit_finished'), true);
    assert.equal(f.store.logs(100).some(l => l.kind === 'review_stopped'), false);
    assert.equal(f.store.recalls(item.id)?.deliberate, 1);
  } finally { await runtime.stop(); f.store.close(); }
});

test('F-06: partial read_context fragment does not complete revisit, while reading all chunks does without double counting', async () => {
  // 9200-char note makes JSON.stringify(record.message) > 8000 chars (requires 2 read_context chunks).
  const first = longRevisitSetup(9000);
  try {
    first.f.reviewFaux.setResponses([
      answer(call('recall', { id: first.item.id })),
      { ...answer(''), stopReason: 'error', errorMessage: 'prompt is too long: 25000 tokens > 24000 maximum' },
      ctx => answer(call('read_context', { id: extractContextId(ctx) })),
      ctx => {
        const res = ctx.messages.findLast((m: any) => m.role === 'toolResult' && m.toolName === 'read_context');
        const payload = JSON.parse((res as any).content[0].text);
        assert.equal(typeof payload.nextOffset, 'number');
        return answer('Stopping after only the first fragment');
      },
    ]);
    first.runtime.start(); await first.runtime.idle();
    assert.deepEqual(first.f.store.revisitDue(4, 600).map(r => r.memory.id), [first.item.id]);
    assert.equal(first.f.store.logs(100).some(l => l.kind === 'review_stopped'), true);
    assert.equal(first.f.store.logs(100).some(l => l.kind === 'revisit_finished'), false);
  } finally { await first.runtime.stop(); first.f.store.close(); }

  const second = longRevisitSetup(9000);
  try {
    let ctxId = '';
    second.f.reviewFaux.setResponses([
      answer(call('recall', { id: second.item.id })),
      { ...answer(''), stopReason: 'error', errorMessage: 'prompt is too long: 25000 tokens > 24000 maximum' },
      ctx => {
        ctxId = extractContextId(ctx);
        return answer(call('read_context', { id: ctxId }));
      },
      ctx => {
        const res = ctx.messages.findLast((m: any) => m.role === 'toolResult' && m.toolName === 'read_context');
        const payload = JSON.parse((res as any).content[0].text);
        assert.equal(typeof payload.nextOffset, 'number');
        return answer(call('read_context', { id: ctxId, offset: payload.nextOffset }));
      },
      ctx => {
        const res = ctx.messages.findLast((m: any) => m.role === 'toolResult' && m.toolName === 'read_context');
        const payload = JSON.parse((res as any).content[0].text);
        assert.equal(payload.nextOffset, null);
        return answer('Done after reading all chunks');
      },
    ]);
    second.runtime.start(); await second.runtime.idle();
    assert.deepEqual(second.f.store.revisitDue(4, 600), []);
    assert.equal(second.f.store.logs(100).some(l => l.kind === 'revisit_finished'), true);
    assert.equal(second.f.store.logs(100).some(l => l.kind === 'review_stopped'), false);
    assert.equal(second.f.store.recalls(second.item.id)?.deliberate, 1);
  } finally { await second.runtime.stop(); second.f.store.close(); }
});

test('F-06: read_context on an archived preview or a different memory cannot mark the revisit target complete', async () => {
  const { f, source, item, runtime } = longRevisitSetup(1200);
  const other = f.store.writeMemory({
    kind: 'note',
    title: 'Other memory',
    content: 'Unrelated content '.repeat(80),
    importance: 5,
    sources: [source.id],
  }, false);
  // Pre-archive a recall result for `other` and a preview-only recall record for `item`.
  const [otherRecordId] = f.store.archiveContext([{
    role: 'toolResult',
    toolCallId: 'pre-other',
    toolName: 'recall',
    content: [{ type: 'text', text: JSON.stringify([{ id: other.id, kind: other.kind, title: other.title, content: other.content }]) }],
    isError: false,
    timestamp: Date.now() - 1000,
  }], [other.id]);
  const [previewRecordId] = f.store.archiveContext([{
    role: 'toolResult',
    toolCallId: 'pre-preview',
    toolName: 'recall',
    content: [{ type: 'text', text: JSON.stringify({ memories: [{ id: item.id, content: 'short excerpt', preview: true }], note: '[preview]' }) }],
    isError: false,
    timestamp: Date.now() - 1000,
  }], [item.id]);
  try {
    f.reviewFaux.setResponses([
      answer(call('recall', { id: item.id })),
      { ...answer(''), stopReason: 'error', errorMessage: 'prompt is too long: 25000 tokens > 24000 maximum' },
      answer([call('read_context', { id: otherRecordId! }), call('read_context', { id: previewRecordId! })]),
      answer('Done'),
    ]);
    runtime.start(); await runtime.idle();
    assert.deepEqual(f.store.revisitDue(4, 600).map(r => r.memory.id), [item.id]);
    assert.equal(f.store.logs(100).some(l => l.kind === 'review_stopped'), true);
    assert.equal(f.store.logs(100).some(l => l.kind === 'revisit_finished'), false);
  } finally { await runtime.stop(); f.store.close(); }
});

for (const failureMode of ['error', 'length', 'limit'] as const) {
  test(`F-06: failed or unpresented read_context (${failureMode}) does not mark revisit complete`, async () => {
    const { f, item, runtime } = longRevisitSetup(1200);
    try {
      if (failureMode === 'limit') f.cfg.limits.maxTurnsPerRun = 3;
      f.reviewFaux.setResponses(
        failureMode === 'error'
          ? [
              answer(call('recall', { id: item.id })),
              { ...answer(''), stopReason: 'error', errorMessage: 'prompt is too long: 25000 tokens > 24000 maximum' },
              answer(call('read_context', { id: 'ctx:nonexistent0000' })),
              answer('Done'),
            ]
          : failureMode === 'length'
            ? [
                answer(call('recall', { id: item.id })),
                { ...answer(''), stopReason: 'error', errorMessage: 'prompt is too long: 25000 tokens > 24000 maximum' },
                ctx => answer(call('read_context', { id: extractContextId(ctx) })),
                { ...answer('truncated'), stopReason: 'length' },
              ]
            : [
                answer(call('recall', { id: item.id })),
                { ...answer(''), stopReason: 'error', errorMessage: 'prompt is too long: 25000 tokens > 24000 maximum' },
                ctx => answer(call('read_context', { id: extractContextId(ctx) })),
              ],
      );
      runtime.start(); await runtime.idle();
      assert.deepEqual(f.store.revisitDue(4, 600).map(r => r.memory.id), [item.id]);
      assert.equal(f.store.logs(100).some(l => l.kind === 'review_stopped'), true);
      assert.equal(f.store.logs(100).some(l => l.kind === 'revisit_finished'), false);
    } finally { await runtime.stop(); f.store.close(); }
  });
}
