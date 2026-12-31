import { legacyV04 } from './legacy-v04/store.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createModels, fauxAssistantMessage as answer, fauxToolCall as call, type Message } from '@earendil-works/pi-ai';
import { PiBrain } from '../src/brain.js';
import { estimatedContextTokens } from '../src/context.js';
import { createTools } from '../src/tools.js';
import { Store } from '../src/store.js';
import { event, fixture, qqEvent } from './helpers.js';

// The large lookup fits on its own. Steering pushes it over the input budget,
// whereas the 4k control still fits. Size the room against this run's actual prompt.
async function steerUnderPressure(f: ReturnType<typeof fixture>, messages: Message[], brain = f.brain) {
  const { limits } = f.cfg;
  limits.contextTokens = estimatedContextTokens(messages) + limits.outputReserveTokens + limits.contextSafetyTokens + 14_000;
  for (let i = 0; i < 4; i++) event(f.store, i + '字'.repeat(1950));
  assert.ok(await brain.steer(f.store.claim(10)!));
}

function pressure(t: TestContext, bodies: string[]) {
  const f = fixture(), store = f.store;
  t.after(() => store.close());
  Object.assign(f.cfg.limits, { contextTokens: 32768, outputReserveTokens: 4096, contextSafetyTokens: 1000 });
  f.cfg.memory.recentEvents = 1;
  const ids = bodies.map((content, i) => store.writeMemory({
    kind: 'note', title: 'Old ' + i, content, importance: 5, sources: [event(store, 'independent ' + i).id],
  }, false).id);
  store.acknowledge(store.claim(20)!.batchId);
  event(store, 'filler'); store.acknowledge(store.claim(1)!.batchId);
  event(store, 'first');
  const steer = async ({ messages }: { messages: Message[] }) => {
    await steerUnderPressure(f, messages);
    return answer(call('recall', { ids }, { id: 'lookup' }));
  };
  return { f, store, ids, steer };
}

function lookup(messages: Message[]) {
  const result = messages.find(m => m.role === 'toolResult' && m.toolCallId === 'lookup');
  assert.ok(result?.role === 'toolResult' && !result.isError && result.content[0]?.type === 'text');
  return result.content[0].text;
}

for (const size of [4000, 11800]) test(`a steered recall of ${size} characters cites the text used by an activity across forget and restart`, async t => {
  const marker = 'synthetic-orchid';
  const { f, store, ids, steer } = pressure(t, [marker + '茶'.repeat(size)]);
  const id = ids[0]!;
  f.faux.setResponses([
    steer,
    ctx => {
      const text = lookup(ctx.messages);
      assert.ok(text.includes(marker));
      assert.equal(text.includes('[Old tool result pruned;'), size === 11800);
      assert.equal(store.recalls(id), undefined);
      return answer(call('set_activity', { activity: 'derived from ' + marker }));
    },
    answer('done'),
  ]);
  await f.brain.run(store.claim(1)!);
  assert.equal(store.settings().activity, 'derived from ' + marker);
  assert.ok(f.brain.thought.sources.has(id));
  assert.equal(store.recalls(id)?.deliberate, 1);
  assert.ok(legacyV04(store).forget(id).includes('state:activity'));
  f.restart();
  event(store, 'unrelated');
  f.faux.setResponses([ctx => { assert.ok(!JSON.stringify(ctx.messages).includes(marker)); return answer('done'); }]);
  await f.brain.run(store.claim(1)!);
  assert.equal(store.settings().activity, '');
});

test('a pruned batch cites both displayed ends but never the hidden middle, even when archived', async t => {
  const { f, store, ids, steer } = pressure(t, ['first-marker' + '琴'.repeat(3900), 'hidden-marker' + '雨'.repeat(3900), '茶'.repeat(3900) + 'last-marker']);
  const visible = [ids[0]!, ids[2]!];
  f.faux.setResponses([
    steer,
    ctx => {
      const text = lookup(ctx.messages);
      assert.match(text, /Old tool result pruned/);
      assert.match(text, /first-marker/);
      assert.match(text, /last-marker/);
      assert.doesNotMatch(text, /hidden-marker/);
      return answer(call('set_activity', { activity: 'based on preview' }));
    },
    answer('done'),
  ]);
  await f.brain.run(store.claim(1)!);
  assert.deepEqual(ids.map(id => store.recalls(id)?.deliberate ?? 0), [1, 0, 1]);
  const preview = store.visibleHistory().messages.find(m => m.message.role === 'toolResult' && m.message.toolCallId === 'lookup' && JSON.stringify(m.message.content).includes('Old tool result pruned'));
  assert.ok(preview);
  assert.deepEqual(store.contextRecord(preview.id)?.sources, visible);
  event(store, 'read the saved preview');
  f.faux.setResponses([answer(call('read_context', { id: preview.id })), ctx => {
    assert.match(JSON.stringify(ctx.messages.at(-1)), /first-marker/);
    return answer(call('set_activity', { activity: 'based on archived preview' }));
  }, answer('done')]);
  await f.brain.run(store.claim(1)!);
  assert.deepEqual(ids.filter(id => legacyV04(store).forgetPlan(id).includes('state:activity')), visible);
  legacyV04(store).forget(ids[1]!);
  assert.equal(store.settings().activity, 'based on archived preview');
  legacyV04(store).forget(ids[2]!);
  assert.equal(store.settings().activity, '');
});

test('overflow retries retain the pending preview and never count the rejected request or the summary', async t => {
  const { f, store, ids, steer } = pressure(t, ['overflow-marker' + '茶'.repeat(11_800)]);
  const id = ids[0]!;
  f.faux.setResponses([
    steer,
    ctx => {
      assert.match(lookup(ctx.messages), /overflow-marker/);
      return answer('', { stopReason: 'error', errorMessage: 'prompt is too long: 213462 tokens > 200000 maximum' });
    },
    ctx => {
      assert.equal(store.recalls(id), undefined);
      assert.ok(!JSON.stringify(ctx.messages).includes('overflow-marker'), 'pending material must stay out of the summary');
      return answer('Earlier messages');
    },
    ctx => {
      assert.match(lookup(ctx.messages), /overflow-marker/);
      assert.equal(store.recalls(id), undefined);
      return answer(call('set_activity', { activity: 'using the retried preview' }));
    },
    answer('done'),
  ]);
  await f.brain.run(store.claim(1)!);
  assert.ok(store.logs(100).some(log => log.kind === 'context_overflow_recovered'));
  assert.equal(store.recalls(id)?.deliberate, 1);
  assert.ok(legacyV04(store).forgetPlan(id).includes('state:activity'));
});

test('a preview interrupted by message withdrawal is credited only after reopening and accepting it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'preview-restart-'));
  let store: Store | undefined;
  let reopened: Store | undefined;
  t.after(() => {
    try {
      if (reopened?.db.isOpen) reopened.close();
      if (store?.db.isOpen) store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const path = join(dir, 'test.sqlite');
  store = new Store(path, true);
  const f = fixture(undefined, store);
  Object.assign(f.cfg.limits, { contextTokens: 32768, outputReserveTokens: 4096, contextSafetyTokens: 1000 });
  f.cfg.memory.recentEvents = 1;
  const { id } = store.writeMemory({ kind: 'note', title: 'Earlier', content: 'restart-marker' + '茶'.repeat(11800),
    importance: 5, sources: [event(store, 'old').id] }, false);
  try {
    store.acknowledge(store.claim(1)!.batchId);
    event(store, 'filler'); store.acknowledge(store.claim(1)!.batchId);
    store.receive(qqEvent({ key: 'message', kind: 'message', at: Date.now(), groupId: 100, actorId: 7,
      text: 'first', payload: { message_type: 'group', message_id: 7777 } }, store));
    f.faux.setResponses([
      async ctx => {
        await steerUnderPressure(f, ctx.messages);
        return answer(call('recall', { id }, { id: 'lookup' }));
      },
      async ctx => {
        assert.match(lookup(ctx.messages), /Old tool result pruned/);
        store!.receive(qqEvent({ key: 'withdraw', kind: 'notice:group_recall:', at: Date.now(), groupId: 100, actorId: 7,
          text: 'withdrawn', payload: { group_id: 100, user_id: 7, operator_id: 7, message_id: 7777 } }, store!));
        const withdrawal = store!.claim(1)!;
        assert.equal(await f.brain.steer(withdrawal), false);
        store!.releaseBatch(withdrawal.batchId);
        return answer('discarded response');
      },
    ]);
    await f.brain.run(store.claim(1)!);
    assert.equal(store.recalls(id), undefined);
    assert.ok(!f.brain.thought.sources.has(id));
    assert.equal(store.pending(), 1);
  } finally { store.close(); }
  reopened = new Store(path, true);
  const next = fixture(undefined, reopened);
  next.faux.setResponses([ctx => {
    assert.match(lookup(ctx.messages), /restart-marker/);
    assert.equal(reopened!.recalls(id), undefined);
    return answer(call('set_activity', { activity: 'after reopening' }));
  }, answer('done')]);
  await next.brain.run(reopened.claim(10)!);
  assert.equal(reopened.recalls(id)?.deliberate, 1);
  assert.ok(legacyV04(reopened).forgetPlan(id).includes('state:activity'));
  next.restart();
  event(reopened, 'unrelated decision');
  next.faux.setResponses([answer(call('set_activity', { activity: 'unrelated' })), answer('done')]);
  await next.brain.run(reopened.claim(1)!);
  assert.equal(reopened.recalls(id)?.deliberate, 1);
  assert.ok(!legacyV04(reopened).forgetPlan(id).includes('state:activity'));
});

for (const finishReading of [false, true]) test(`a revisit needs the full entry after a preview (finish=${finishReading})`, async t => {
  const f = fixture(), store = f.store;
  t.after(() => store.close());
  Object.assign(f.cfg.limits, { contextTokens: 27000, outputReserveTokens: 4096, contextSafetyTokens: 1000 });
  f.cfg.memory.recentEvents = 1;
  const { id } = store.writeMemory({ kind: 'experience', title: 'Old', content: 'review-marker' + '琴'.repeat(11800),
    importance: 4, sources: [event(store, 'first').id] }, false);
  store.acknowledge(store.claim(1)!.batchId);
  const review = store.receive({ kind: 'memory_maintenance', key: 'review', at: Date.now(), text: 'review', payload: { revisit: [id] } }, true)!;
  f.reviewFaux.setResponses([
    async ctx => {
      await steerUnderPressure(f, ctx.messages, f.reviewer);
      return answer(call('recall', { id }, { id: 'lookup' }));
    },
    ctx => {
      const preview = lookup(ctx.messages);
      assert.match(preview, /review-marker/);
      assert.match(preview, /Old tool result pruned/);
      if (!finishReading) return answer('stop early');
      f.cfg.limits.contextTokens = 64000;
      return answer(call('recall', { ids: [id] }, { id: 'whole' }));
    },
    ctx => {
      const whole = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'whole');
      assert.ok(whole?.role === 'toolResult' && whole.content[0]?.type === 'text');
      assert.equal(JSON.parse(whole.content[0].text)[0].content, store.memory(id)!.content);
      return answer('read');
    },
  ]);
  const run = f.reviewer.review({ batchId: 'review', events: [review] });
  if (finishReading) await run;
  else await assert.rejects(run, /unread memories/);
  assert.equal(store.recalls(id)?.deliberate, 1);
  assert.equal(store.logs(100).some(log => log.kind === 'review_finished'), finishReading);
});

test('a model handoff that must flatten calls links an unread page without copying uncredited excerpts', async t => {
  const { f, store, ids } = pressure(t, ['handoff-marker' + '茶'.repeat(8000)]);
  const id = ids[0]!;
  f.cfg.limits.maxTurnsPerRun = 1;
  f.faux.setResponses([answer([call('recall', { id }), call('set_activity', { activity: 'before reading' })])]);
  await f.brain.run(store.claim(1)!);
  assert.equal(store.recalls(id), undefined);
  const models = createModels(), original = f.faux.getModel();
  models.setProvider(f.faux.provider);
  let brain: PiBrain;
  const tools = createTools(f.cfg, store, () => brain.thought, undefined, f.plugins);
  brain = new PiBrain(f.cfg, store, tools, {
    model: { ...original, api: 'google-generative-ai', id: 'gemini-3-test', reasoning: true },
    stream: (_model, ctx, opts) => models.streamSimple(original, ctx, { ...opts, cacheRetention: 'none' }),
  });
  f.cfg.limits.maxTurnsPerRun = 4;
  event(store, 'after switching models');
  f.faux.setResponses([
    ctx => {
      const text = JSON.stringify(ctx.messages);
      assert.ok(!text.includes('handoff-marker'));
      const record = text.match(/read_context (ctx:[a-f0-9]{64})/);
      assert.ok(record);
      return answer(call('read_context', { id: record[1]! }));
    },
    ctx => {
      assert.match(JSON.stringify(ctx.messages.at(-1)), /handoff-marker/);
      return answer(call('set_activity', { activity: 'read after handoff' }));
    },
    answer('done'),
  ]);
  await brain.run(store.claim(1)!);
  assert.ok(legacyV04(store).forgetPlan(id).includes('state:activity'));
});

for (const order of ['small-first', 'huge-first'] as const) {
  test(`overflow retry shortens ALL parallel pending recalls before compactionSplit (${order}), preserves exact counts, sources, and read_context originals`, async t => {
    const f = fixture();
    const { store } = f;
    t.after(() => store.close());
    f.cfg.limits.contextTokens = 36_000;
    f.cfg.limits.outputReserveTokens = 2048;
    f.cfg.limits.contextSafetyTokens = 500;
    f.cfg.compaction.keepRecentTokens = 200;
    f.cfg.compaction.summaryMaxTokens = 300;
    f.cfg.memory.recentEvents = 1;
    f.restart();

    const makeMem = (title: string, content: string, group: number) =>
      store.writeMemory({ kind: 'note', title, content, importance: 5, sources: [event(store, `src-${title}`, group).id] }, false);
    const m1 = makeMem('Small', 'M1-START ' + '茶'.repeat(1200) + ' M1-END', 201);
    const m2a = makeMem('HugeHead', 'M2A-HEAD ' + '琴'.repeat(2500) + ' M2A-END', 202);
    const m2mid = makeMem('HugeMid', 'M2MID-HIDDEN ' + '雨'.repeat(2500) + ' M2MID-END', 203);
    const m2b = makeMem('HugeTail', 'M2B-START ' + '风'.repeat(2500) + ' M2B-TAIL', 204);
    store.acknowledge(store.claim(20)!.batchId);
    // Warm up one older exchange so compaction has history to summarize.
    event(store, 'Warmup ' + '山'.repeat(800), 300);
    f.faux.setResponses([answer('Warmup done')]);
    await f.brain.run(store.claim(10)!);

    event(store, 'Recall both in parallel', 100);
    const callSmall = call('recall', { id: m1.id }, { id: 'r_small' });
    const callHugeBatch = call('recall', { ids: [m2a.id, m2mid.id, m2b.id] }, { id: 'r_huge' });
    let summarySawAnyRecall = false;
    let smallPreviewText = '';
    let hugePreviewText = '';
    let ctxSmall = '';
    let ctxHuge = '';

    f.faux.setResponses([
      answer(order === 'small-first' ? [callSmall, callHugeBatch] : [callHugeBatch, callSmall]),
      () => {
        // Tighten budget right before overflow retry so unshortened r_huge alone would blow compactionSplit room!
        f.cfg.limits.contextTokens = 16_000;
        return answer('', { stopReason: 'error', errorMessage: 'prompt is too long: 25000 tokens > 16000 maximum' });
      },
      ctx => {
        const serialized = JSON.stringify(ctx.messages);
        summarySawAnyRecall = serialized.includes('M1-START') || serialized.includes('M2A-HEAD') || serialized.includes('M2MID-HIDDEN');
        return answer('Summary of warmup.');
      },
      ctx => {
        const rSmall = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'r_small');
        const rHuge = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'r_huge');
        smallPreviewText = rSmall?.role === 'toolResult' && rSmall.content[0]?.type === 'text' ? rSmall.content[0].text : '';
        hugePreviewText = rHuge?.role === 'toolResult' && rHuge.content[0]?.type === 'text' ? rHuge.content[0].text : '';
        // Rejected first attempt must not have counted anything yet.
        assert.equal(store.recalls(m1.id), undefined);
        assert.equal(store.recalls(m2a.id), undefined);
        assert.equal(store.recalls(m2mid.id), undefined);
        assert.equal(store.recalls(m2b.id), undefined);
        ctxSmall = smallPreviewText.match(/ctx:[0-9a-f]+/)?.[0] ?? '';
        ctxHuge = hugePreviewText.match(/ctx:[0-9a-f]+/)?.[0] ?? '';
        return answer(call('set_activity', { activity: 'Used shortened parallel recalls' }));
      },
      answer('Done'),
    ]);
    await f.brain.run(store.claim(10)!);

    assert.equal(store.logs(100).some(l => l.kind === 'context_overflow_recovered'), true, 'must recover regardless of call order');
    assert.equal(summarySawAnyRecall, false, 'pending parallel recalls must stay out of summary');
    assert.match(smallPreviewText, /"preview":true/);
    assert.match(hugePreviewText, /"preview":true/);
    assert.ok(hugePreviewText.includes('M2A-HEAD') && hugePreviewText.includes('M2B-TAIL') && !hugePreviewText.includes('M2MID-HIDDEN'));
    // Exact counts & attribution: visible ends counted & cited; hidden middle NEVER counted or cited!
    assert.equal(store.recalls(m1.id)?.deliberate, 1);
    assert.equal(store.recalls(m2a.id)?.deliberate, 1);
    assert.equal(store.recalls(m2mid.id), undefined);
    assert.equal(store.recalls(m2b.id)?.deliberate, 1);
    assert.equal(legacyV04(store).forgetPlan(m1.id).includes('state:activity'), true);
    assert.equal(legacyV04(store).forgetPlan(m2a.id).includes('state:activity'), true);
    assert.equal(legacyV04(store).forgetPlan(m2b.id).includes('state:activity'), true);
    assert.equal(legacyV04(store).forgetPlan(m2mid.id).includes('state:activity'), false);
    // Both original full records are readable via read_context!
    assert.ok(ctxSmall && ctxHuge);
    f.cfg.limits.contextTokens = 64_000;
    event(store, 'Read back both originals', 100);
    let readSmallOk = false, readHugeOk = false;
    f.faux.setResponses([
      answer([call('read_context', { id: ctxSmall }, { id: 'rc_s' }), call('read_context', { id: ctxHuge }, { id: 'rc_h' })]),
      ctx => {
        const s = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'rc_s');
        const h = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'rc_h');
        readSmallOk = Boolean(s?.role === 'toolResult' && !s.isError && JSON.stringify(s.content).includes('M1-END'));
        readHugeOk = Boolean(h?.role === 'toolResult' && !h.isError && JSON.stringify(h.content).includes('M2A-HEAD'));
        return answer('Read originals');
      },
    ]);
    await f.brain.run(store.claim(10)!);
    assert.equal(readSmallOk, true);
    assert.equal(readHugeOk, true);
  });
}

test('overflow retry with parallel huge recalls and zero prior history recovers by shortening previews without requiring a summary', async t => {
  const f = fixture();
  const { store } = f;
  t.after(() => store.close());
  f.cfg.limits.contextTokens = 26_000;
  f.cfg.limits.outputReserveTokens = 2048;
  f.cfg.limits.contextSafetyTokens = 500;
  f.cfg.memory.recentEvents = 0;
  f.restart();
  const m1 = store.writeMemory({ kind: 'note', title: 'First', content: 'NOHIST1-' + '茶'.repeat(3000), importance: 5, sources: [event(store, 'o1', 201).id] }, false);
  const m2 = store.writeMemory({ kind: 'note', title: 'Second', content: 'NOHIST2-' + '琴'.repeat(3000), importance: 5, sources: [event(store, 'o2', 202).id] }, false);
  store.acknowledge(store.claim(20)!.batchId);

  event(store, 'Fresh session parallel recall', 100);
  let bothPreview = false;
  f.faux.setResponses([
    answer([call('recall', { id: m1.id }, { id: 'p1' }), call('recall', { id: m2.id }, { id: 'p2' })]),
    answer('', { stopReason: 'error', errorMessage: 'prompt is too long: 30000 tokens > 26000 maximum' }),
    ctx => {
      const r1 = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'p1');
      const r2 = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'p2');
      const t1 = r1?.role === 'toolResult' && r1.content[0]?.type === 'text' ? r1.content[0].text : '';
      const t2 = r2?.role === 'toolResult' && r2.content[0]?.type === 'text' ? r2.content[0].text : '';
      bothPreview = t1.includes('"preview":true') && t2.includes('"preview":true');
      return answer('Recovered without summary');
    },
  ]);
  await f.brain.run(store.claim(10)!);
  assert.equal(bothPreview, true);
  assert.equal(store.logs(100).some(l => l.kind === 'context_overflow_recovered'), true);
  assert.equal(store.recalls(m1.id)?.deliberate, 1);
  assert.equal(store.recalls(m2.id)?.deliberate, 1);
});
