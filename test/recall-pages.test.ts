import { legacyV04 } from './legacy-v04/store.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fauxAssistantMessage as answer, fauxToolCall as call, type Message } from '@earendil-works/pi-ai';
import { event, fixture } from './helpers.js';
import { LifeRuntime } from '../src/runtime.js';

function memories(count: number, chars = 10) {
  const f = fixture();
  const ids = Array.from({ length: count }, (_, i) => {
    const src = event(f.store, 'Independent event ' + i);
    return f.store.writeMemory({ kind: 'note', title: 'Old ' + i, content: '茶'.repeat(chars), importance: 4, sources: [src.id] }, false).id;
  });
  f.store.acknowledge(f.store.claim(count)!.batchId);
  return { f, ids };
}

function results(messages: Message[]) {
  return messages.filter(m => m.role === 'toolResult').map(m => {
    const text = (m.content[0] as { text: string }).text;
    return { id: m.toolCallId, error: m.isError, value: m.isError ? text : JSON.parse(text) };
  });
}

test('recall applies the 16-ID limit after combining selectors and counts only the accepted lookup', async () => {
  const { f, ids } = memories(17);
  try {
    event(f.store);
    f.faux.setResponses([
      answer(call('recall', { id: ids[0]!, ids: ids.slice(1) })),
      ctx => {
        const bad = results(ctx.messages).at(-1)!;
        assert.ok(bad.error);
        assert.match(bad.value, /16/);
        return answer(call('recall', { id: ids[1]!, ids: ids.slice(0, 16), scope: 'global', query: 'unused' }));
      },
      ctx => {
        const hit = results(ctx.messages).at(-1)!;
        assert.deepEqual(hit.value.map((m: { id: string }) => m.id), [ids[1], ids[0], ...ids.slice(2, 16)]);
        return answer('Done');
      },
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(ids.map(id => f.store.recalls(id)?.deliberate ?? 0), [...Array(16).fill(1), 0]);
    assert.ok(!f.brain.thought.sources.has(ids[16]!));
  } finally { f.store.close(); }
});

for (const end of ['capped', 'rejected', 'cancelled'] as const) {
  test(`a ${end} decision cannot claim unseen recall results`, async () => {
    const { f, ids } = memories(2);
    try {
      event(f.store);
      if (end === 'capped') f.cfg.limits.maxTurnsPerRun = 1;
      f.faux.setResponses([
        answer(call('recall', { ids })),
        () => {
          if (end === 'cancelled') f.brain.cancelThought();
          return { ...answer(''), stopReason: 'error', errorMessage: 'provider unavailable' };
        },
      ]);
      const run = f.brain.run(f.store.claim(1)!);
      if (end === 'capped') await run;
      else await assert.rejects(run);
      for (const id of ids) {
        assert.equal(f.store.recalls(id), undefined);
        assert.ok(!f.brain.thought.sources.has(id));
      }
    } finally { f.store.close(); }
  });
}

test('a partial or absent recall cannot settle a whole revisit', async () => {
  for (const read of [false, true]) {
    const f = fixture();
    const runtime = new LifeRuntime(f.cfg, f.store, f.brain, f.reviewer);
    try {
      f.cfg.compaction.idleAfterMs = 0;
      const ids = [0, 1].map(i => {
        const m = f.store.writeMemory({ kind: 'experience', title: 'Long ' + i, content: '琴'.repeat(800), importance: 5, sources: [event(f.store).id] }, false);
        f.store.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(Date.now() - 3 * 86_400_000, m.id);
        return m.id;
      });
      f.store.acknowledge(f.store.claim(10)!.batchId);
      f.reviewFaux.setResponses([...(read ? [answer(call('recall', { id: ids[0]! }))] : []), answer('No further changes')]);
      runtime.start(); await runtime.idle();
      assert.equal(f.store.revisitDue(10, 600).length, 2);
      assert.ok(f.store.logs(100).some(l => l.kind === 'review_stopped'));
      assert.equal(f.store.recalls(ids[1]!), undefined);
    } finally { await runtime.stop(); f.store.close(); }
  }
});

test('a new thought reading an archived batch cites only the part in its 8000-character slice', async () => {
  const { f, ids } = memories(2, 9000);
  try {
    event(f.store);
    f.faux.setResponses([answer(call('recall', { ids }, { id: 'archive' })), answer('Done')]);
    await f.brain.run(f.store.claim(1)!);
    const row = f.store.visibleHistory().messages.find(m => m.message.role === 'toolResult' && m.message.toolCallId === 'archive')!;
    assert.deepEqual(f.store.contextRecord(row.id)?.sources, ids, 'the accepted page carries its own IDs');
    event(f.store, 'Read the opening');
    f.faux.setResponses([answer(call('read_context', { id: row.id })), ctx => {
      const text = results(ctx.messages).at(-1)!.value.text;
      assert.equal(text.length, 8000);
      assert.ok(text.includes(ids[0]!) && !text.includes(ids[1]!));
      return answer(call('set_activity', { activity: 'derived from first' }));
    }, answer('Done')]);
    await f.brain.run(f.store.claim(1)!);
    assert.ok(legacyV04(f.store).forgetPlan(ids[0]!).includes('state:activity'));
    assert.ok(!legacyV04(f.store).forgetPlan(ids[1]!).includes('state:activity'));
  } finally { f.store.close(); }
});

for (const [window, count, size, groups] of [[32768, 4, 6500, 1], [128000, 16, 11500, 2]] as const) {
  test(`recall shares the ${window} window across ${groups} call(s), lists every remaining ID and cites only presented memories`, async () => {
    const { f, ids } = memories(count, size);
    try {
      // No independent link through the original events in the runtime snapshot.
      f.cfg.memory.recentEvents = 1;
      event(f.store, "filler"); f.store.acknowledge(f.store.claim(1)!.batchId);
      if (window === 32768) Object.assign(f.cfg.limits, { contextTokens: window, outputReserveTokens: 4096, contextSafetyTokens: 1000 });
      const expected = Array.from({ length: groups }, (_, i) => ids.slice(i * count / groups, (i + 1) * count / groups));
      const presented = new Set<string>();
      event(f.store);
      f.faux.setResponses([
        answer(expected.map(group => call('recall', { ids: group }))),
        ctx => {
          const pages = results(ctx.messages);
          assert.equal(pages.length, groups);
          for (const [index, page] of pages.entries()) {
            assert.ok(!page.error);
            const shown = page.value.memories.map((m: { id: string }) => m.id);
            assert.ok(shown.length > 0 && page.value.remainingIds.length > 0);
            assert.deepEqual([...shown, ...page.value.remainingIds], expected[index]);
            for (const id of shown) presented.add(id);
          }
          return answer(call('set_activity', { activity: 'based on the displayed pages' }));
        },
        answer('Done'),
      ]);
      await f.brain.run(f.store.claim(10)!);
      for (const id of ids) {
        assert.equal(f.store.recalls(id)?.deliberate ?? 0, presented.has(id) ? 1 : 0);
        assert.equal(legacyV04(f.store).forgetPlan(id).includes('state:activity'), presented.has(id));
      }
    } finally { f.store.close(); }
  });
}

test('a single long body can be continued without breaking a code point or counting a second recall', async () => {
  const { f, ids } = memories(1);
  try {
    const body = '琴🌙'.repeat(5200);
    const id = f.store.writeMemory({ kind: 'note', title: 'Long entry', content: body, importance: 5, sources: ids }, false).id;
    Object.assign(f.cfg.limits, { contextTokens: 24000, outputReserveTokens: 4096, contextSafetyTokens: 1000 });
    event(f.store);
    let text = '';
    f.faux.setResponses([answer(call('recall', { id })), ...Array.from({ length: 10 }, () => (ctx: { messages: Message[] }) => {
      const page = JSON.parse((ctx.messages.findLast(m => m.role === 'toolResult')!.content[0] as { text: string }).text);
      const item = page.memories[0];
      assert.equal(item.offset, [...text].length);
      assert.ok(item.content.length && item.content.isWellFormed());
      text += item.content;
      return item.nextOffset == null ? answer('Complete') : answer(call('recall', { id, offset: item.nextOffset }));
    })]);
    await f.brain.run(f.store.claim(1)!);
    assert.equal(text, body);
    assert.equal(f.store.recalls(id)?.deliberate, 1);
  } finally { f.store.close(); }
});

test('a 17-item revisit can recover from validation and finish in two groups, even at the natural last turn', async () => {
  const f = fixture();
  const runtime = new LifeRuntime(f.cfg, f.store, f.brain, f.reviewer);
  try {
    f.cfg.memory.revisitBatch = 17;
    f.cfg.memory.reflectionEveryEvents = 1000;
    f.cfg.compaction.idleAfterMs = 0;
    f.cfg.limits.maxTurnsPerRun = 4;
    const ids = Array.from({ length: 17 }, (_, i) => {
      const src = event(f.store, 'Old source ' + i);
      const m = f.store.writeMemory({ kind: 'experience', title: 'Old ' + i, content: '琴'.repeat(700), importance: 5, sources: [src.id] }, false);
      f.store.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(Date.now() - 3 * 86_400_000 + i, m.id);
      return m.id;
    });
    f.store.acknowledge(f.store.claim(20)!.batchId);
    let prompt = '';
    f.reviewFaux.setResponses([
      ctx => { prompt = JSON.stringify(ctx.messages.at(-2)); return answer(call('recall', { ids })); },
      ctx => {
        assert.match(results(ctx.messages).at(-1)!.value, /16/);
        return answer(call('recall', { ids: ids.slice(0, 16) }));
      },
      ctx => {
        assert.equal(results(ctx.messages).at(-1)!.value.length, 16);
        return answer(call('recall', { id: ids[16]! }));
      },
      answer('All read'),
    ]);
    runtime.start(); await runtime.idle();
    assert.match(prompt, /at most 16/);
    assert.match(prompt, /remainingIds/);
    assert.ok(ids.every(id => prompt.includes(id)));
    assert.equal(f.store.revisitDue(17, 600).length, 0);
    assert.ok(ids.every(id => f.store.recalls(id)?.deliberate === 1));
    assert.equal(f.store.logs(200).filter(l => l.kind === 'revisit_finished').length, 1);
  } finally { await runtime.stop(); f.store.close(); }
});

test('unseen results retained beside a completed write are credited on first presentation after restart', async () => {
  const { f, ids } = memories(1);
  try {
    f.cfg.memory.recentEvents = 1;
    event(f.store, 'filler'); f.store.acknowledge(f.store.claim(1)!.batchId);
    event(f.store);
    f.faux.setResponses([
      answer([call('recall', { ids }), call('set_activity', { activity: 'before reading' })]),
      { ...answer(''), stopReason: 'error', errorMessage: 'service unavailable' },
    ]);
    await assert.rejects(f.brain.run(f.store.claim(1)!), /service unavailable/);
    assert.equal(f.store.recalls(ids[0]!), undefined);
    const row = f.store.visibleHistory().messages.find(m => m.message.role === 'toolResult' && m.message.toolName === 'recall')!;
    assert.ok(!f.store.contextRecord(row.id)?.sources.includes(ids[0]!));
    assert.ok(!legacyV04(f.store).forgetPlan(ids[0]!).includes('state:activity'));
    f.restart();
    event(f.store, 'resume');
    f.faux.setResponses([ctx => {
      assert.equal(results(ctx.messages).find(r => Array.isArray(r.value))?.value[0].id, ids[0]);
      return answer(call('set_activity', { activity: 'now read' }));
    }, answer('complete')]);
    await f.brain.run(f.store.claim(1)!);
    assert.equal(f.store.recalls(ids[0]!)?.deliberate, 1);
    assert.deepEqual(f.store.contextRecord(row.id)?.sources, ids);
    assert.ok(legacyV04(f.store).forgetPlan(ids[0]!).includes('state:activity'));
  } finally { f.store.close(); }
});
