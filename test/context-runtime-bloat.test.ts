import test from 'node:test';
import assert from 'node:assert/strict';
import { fauxAssistantMessage as answer, fauxToolCall as call, type Message } from '@earendil-works/pi-ai';
import {
  boundRuntimeDelta,
  isRuntimeMessage,
  isRuntimeSnapshotMessage,
  parseRuntimeMessage,
  runtimeContextTokens,
  serializedRuntimeTokens,
} from '../src/runtime-context.js';
import { SemanticRecall } from '../src/recall.js';
import type { Embedder } from '../src/embedding.js';
import { estimatedContextTokens, foldEarlierImages, IMAGE_TOKENS, inlineBinaryBytes, inlineVisualTokens } from '../src/context.js';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { deferred, fixture, qqEvent, textMsg } from './helpers.js';

function updates(messages: Message[]) {
  return messages.flatMap(message => {
    const parsed = parseRuntimeMessage(message);
    return parsed ? [parsed] : [];
  });
}

function fromPerson(store: ReturnType<typeof fixture>['store'], actorId: number, text: string, groupId = 100) {
  return store.receive(qqEvent({
    key: crypto.randomUUID(),
    kind: 'message',
    at: Date.now(),
    text,
    groupId,
    actorId,
    payload: { message_type: 'group', sender: { nickname: `User${actorId}` }, message: [{ type: 'text', data: { text } }] },
  }, store))!;
}

function topicEmbedder(): Embedder {
  const vec = (text: string) => {
    const lower = text.toLowerCase();
    return new Float32Array([
      /guitar|chopin|nocturne|song|melody/.test(lower) ? 1 : 0.05,
      /ramen|noodle|lunch|cafe|coffee/.test(lower) ? 1 : 0.05,
      /hiking|trail|mountain|camp/.test(lower) ? 1 : 0.05,
      /puzzle|chess|board|game/.test(lower) ? 1 : 0.05,
    ]);
  };
  return { model: 'test-embed', embed: async texts => texts.map(vec) };
}

test('P0: recalled omits raw source UUIDs and duplicate matchedLine while keeping traceability and multi-line cues', async () => {
  const f = fixture();
  f.cfg.embedding = { ...f.cfg.embedding, enabled: true, baseUrl: 'https://embed.example/v1', model: 'test-embed', threshold: 0.7, searchThreshold: 0.5, limit: 4 };
  const recall = new SemanticRecall(f.cfg, f.store, topicEmbedder());
  const harness = fixture(undefined, f.store, recall);
  harness.cfg.embedding = f.cfg.embedding;
  try {
    f.store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: '900' });
    const manySources = Array.from({ length: 20 }, (_, i) => fromPerson(f.store, 7, `Guitar session note ${i}`).id);
    f.store.acknowledge(f.store.claim(50)!.batchId);

    const singleLine = f.store.writeMemory({
      kind: 'experience',
      title: 'Guitar rehearsal',
      content: 'Practiced the Chopin nocturne melody until the bridge stopped buzzing.',
      importance: 7,
      sources: manySources,
      subjects: ['qq:user:7'],
    }, false);
    const multiLine = f.store.writeMemory({
      kind: 'note',
      title: 'Evening journal',
      content: '1. Practiced the Chopin nocturne melody for thirty minutes.\n2. Bought groceries on the way home.',
      importance: 6,
      sources: manySources.slice(0, 8),
    }, false);

    recall.start();
    await recall.idle();

    fromPerson(f.store, 8, 'How is the Chopin nocturne melody going?');
    await recall.idle();

    let seenRecalled: any[] = [];
    harness.faux.setResponses([context => {
      seenRecalled = (updates(context.messages as Message[]).at(-1)?.recalled ?? []) as any[];
      return answer(call('recall', { id: singleLine.id }));
    }, context => {
      const fullResult = JSON.parse(JSON.stringify(context.messages.at(-1)));
      // Explicit recall({ id }) retains the full sources provenance array.
      assert.ok(JSON.stringify(fullResult).includes(manySources[0]!));
      return answer(call('recall', { query: 'Chopin nocturne' }));
    }, context => {
      const searchResult = JSON.parse(((context.messages.at(-1) as any).content[0]).text) as any[];
      const hit = searchResult.find(item => item.id === singleLine.id);
      assert.ok(hit);
      assert.equal(hit.sources, undefined, 'conversation recall({ query }) should omit raw source UUID arrays');
      assert.equal(hit.sourceCount, 20);
      return answer('Noted.');
    }]);
    await harness.brain.run(f.store.claim(20)!);

    const singleItem = seenRecalled.find(item => item.id === singleLine.id);
    const multiItem = seenRecalled.find(item => item.id === multiLine.id);
    assert.ok(singleItem, 'single-line memory must still be recalled');
    assert.ok(multiItem, 'multi-line memory must still be recalled');

    assert.equal(singleItem.sources, undefined, 'runtime_data.recalled must omit sources UUID array');
    assert.equal(singleItem.active, undefined);
    assert.equal(singleItem.supersedes, undefined);
    assert.equal(singleItem.truncated, undefined);
    assert.equal(singleItem.matchedLine, undefined, 'identical matchedLine must be omitted');
    assert.equal(singleItem.sourceCount, 20);
    assert.equal(singleItem.createdAt, new Date(singleLine.createdAt).toISOString().slice(0, 10));
    assert.deepEqual(singleItem.conversations, ['qq:900:group:100']);

    assert.equal(multiItem.sources, undefined);
    assert.equal(multiItem.sourceCount, 8);
    assert.equal(multiItem.matchedLine, '1. Practiced the Chopin nocturne melody for thirty minutes.');

    // Provenance tracking for ADR-0003 forgetting remains intact via thought.sources.
    assert.ok(f.store.forget(singleLine.id).includes(manySources[0]!));
  } finally {
    await recall.stop();
    f.store.close();
  }
});

test('P0: development entries omit redundant global scope/title and boundRuntimeDelta enforces serialized cycle budget while keeping primary facts and removals', async () => {
  const f = fixture();
  try {
    f.store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: '900' });
    const src7 = fromPerson(f.store, 7, 'Seed 7');
    const src8 = fromPerson(f.store, 8, 'Seed 8');
    const src9 = fromPerson(f.store, 9, 'Seed 9');
    f.store.acknowledge(f.store.claim(20)!.batchId);

    const autoTitledHabit = f.store.writeMemory({
      kind: 'habit',
      title: 'Keep group replies concise',
      content: 'Keep group replies concise when people are bantering fast.',
      importance: 7,
      scope: 'global',
      sources: [src7.id],
    }, false);
    const distinctTitlePractice = f.store.writeMemory({
      kind: 'practice',
      title: 'Friday meme chain',
      content: 'Members echo short puns back and forth on Friday evenings.',
      importance: 6,
      scope: 'conversation:qq:900:group:100',
      sources: [src7.id],
    }, false);

    // Build a synthetic delta exceeding a tight remaining budget to verify shedding priority & invariants.
    const shown = {
      myHabits: [{ id: autoTitledHabit.id, content: autoTitledHabit.content, createdAt: '2026-12-25' }],
      practices: [{ id: distinctTitlePractice.id, scope: distinctTitlePractice.scope, title: distinctTitlePractice.title, content: distinctTitlePractice.content, createdAt: '2026-12-25' }],
      impressions: [{ id: 'm:stale', scope: 'person:qq:user:7', title: 'Old', content: 'Old fact', createdAt: '2026-12-01' }],
      impressionIndex: [],
      recalled: [],
      actualActions: [],
      activeCommitmentsAndPlans: [],
      pursuits: [],
    };
    const current = {
      ...shown,
      now: '2026-12-26T10:00:00.000Z',
      impressions: [
        { id: 'm:p8-primary', scope: 'person:qq:user:8', title: 'Primary', content: 'Primary fact about user 8.', createdAt: '2026-12-25' },
        { id: 'm:p8-secondary-1', scope: 'person:qq:user:8', title: 'Secondary 1', content: 'Secondary detail one '.repeat(12), createdAt: '2026-12-25' },
        { id: 'm:p8-secondary-2', scope: 'person:qq:user:8', title: 'Secondary 2', content: 'Secondary detail two '.repeat(12), createdAt: '2026-12-25' },
      ],
      impressionIndex: Array.from({ length: 10 }, (_, i) => ({ id: `m:idx-${i}`, scope: 'person:qq:user:8', title: `Indexed topic ${i}` })),
      recalled: [
        { id: 'm:rec-1', kind: 'experience', title: 'Top recall', content: 'Top recalled story '.repeat(18), createdAt: '2026-12-20' },
        { id: 'm:rec-2', kind: 'experience', title: 'Lower recall', content: 'Lower recalled story '.repeat(18), createdAt: '2026-12-19' },
      ],
    };

    const bounded = boundRuntimeDelta({
      current,
      shown,
      holding: ids => new Set(ids.filter(id => id !== 'm:stale')),
      remainingBudget: 180,
      primaryImpressionIds: new Set(['m:p8-primary']),
    });

    assert.ok(bounded.update, 'delta must still be emitted');
    // Stale memory removal MUST always propagate even under tight budget (ADR-0017).
    assert.deepEqual((bounded.update as any).impressions.removedIds, ['m:stale']);
    // Present person's primary impression MUST survive (ADR-0026).
    assert.ok((bounded.update as any).impressions.upsert.some((item: any) => item.id === 'm:p8-primary'));
    // Lower-priority recalled / impressionIndex / secondary impressions are shed to respect budget.
    assert.ok(bounded.droppedRecalledIds.length > 0);
    assert.ok(bounded.droppedIndexIds.length > 0);
    assert.ok(bounded.droppedImpressionIds.length > 0);
    assert.ok(serializedRuntimeTokens(bounded.update) <= 180, `bounded delta must fit budget, got ${serializedRuntimeTokens(bounded.update)}`);

    // Also verify end-to-end in PiBrain that global scope & redundant title are omitted while distinct title & group scope stay.
    fromPerson(f.store, 9, 'Hello group');
    let firstSnap: any;
    f.faux.setResponses([context => {
      firstSnap = updates(context.messages as Message[]).at(-1);
      return answer('Quiet');
    }]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(firstSnap.myHabits[0].scope, undefined, 'default global scope should be omitted');
    assert.equal(firstSnap.myHabits[0].title, undefined, 'title that duplicates content prefix should be omitted');
    assert.equal(firstSnap.practices[0].scope, 'conversation:qq:900:group:100');
    assert.equal(firstSnap.practices[0].title, 'Friday meme chain');
    assert.ok(src8.id && src9.id);
  } finally {
    f.store.close();
  }
});

test('P0: background and foreground compaction strip pre-snapshot deltas and prevent duplicate upserts while keeping concurrent replies', async () => {
  const f = fixture();
  try {
    f.store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: '900' });
    f.cfg.apps.qq_main!.tools = { allow: ['send_group_msg', 'send_private_msg', 'set_group_reaction', 'get_msg'], deny: [] };
    f.cfg.apps.gallery!.enabled = false;
    f.restart();
    f.cfg.limits.outputReserveTokens = 4096;
    f.cfg.limits.contextTokens = 200_000;
    f.cfg.compaction.keepRecentTokens = 1200;
    f.cfg.compaction.summaryMaxTokens = 512;
    f.cfg.compaction.idleRatio = 0.75;
    f.cfg.compaction.retries = 0;

    const src7 = fromPerson(f.store, 7, 'Origin 7');
    const src8 = fromPerson(f.store, 8, 'Origin 8');
    f.store.acknowledge(f.store.claim(10)!.batchId);
    const imp7 = f.store.writeMemory({ kind: 'impression', title: 'User 7 trait', content: 'Collects vintage cameras.', importance: 8, scope: 'person:qq:user:7', sources: [src7.id] }, false);
    const imp8 = f.store.writeMemory({ kind: 'impression', title: 'User 8 trait', content: 'Plays acoustic guitar.', importance: 8, scope: 'person:qq:user:8', sources: [src8.id] }, false);

    // Seed enough history so compaction meaningfully shrinks context.
    fromPerson(f.store, 7, 'Long earlier chatter '.repeat(260));
    f.faux.setResponses([answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('Earlier reply '.repeat(400)) }))]);
    await f.brain.run(f.store.claim(10)!);

    fromPerson(f.store, 8, 'Second earlier chatter '.repeat(260));
    f.faux.setResponses([answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('Second reply '.repeat(400)) }))]);
    await f.brain.run(f.store.claim(10)!);

    // Position the budget just above current tokens so idleRatio (0.75) triggers background compaction while hard budget allows concurrent replies.
    const currentTokens = estimatedContextTokens(f.brain.agent.state.messages);
    f.cfg.limits.contextTokens = f.cfg.limits.outputReserveTokens + f.cfg.limits.contextSafetyTokens + Math.ceil(currentTokens / 0.85);

    // Start background compaction; while summarizing, run a concurrent thought for User 7 that produces a delta + send.
    const entered = deferred();
    const release = deferred();
    f.faux.setResponses([
      async () => { entered.resolve(); await release.promise; return answer('Summary of earlier exchanges.'); },
      answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('Concurrent reply to User 7') })),
    ]);
    const bg = f.brain.consolidate();
    await entered.promise;

    fromPerson(f.store, 7, 'Concurrent message from User 7');
    await f.brain.run(f.store.claim(10)!);

    release.resolve();
    await bg;

    assert.equal(f.store.logs(100).filter(log => log.kind === 'context_compacted').length, 1, 'background compaction must commit');
    const afterBg = f.brain.agent.state.messages as Message[];
    const bgRuntimeMsgs = afterBg.filter(isRuntimeMessage);
    assert.equal(bgRuntimeMsgs.length, 1, 'compacted context must contain exactly one trailing runtime_data snapshot and zero pre-snapshot stale deltas');
    assert.equal(isRuntimeSnapshotMessage(bgRuntimeMsgs[0]!), true);
    assert.equal(afterBg.at(-1), bgRuntimeMsgs[0], 'fresh snapshot must sit at the tail');
    assert.match(JSON.stringify(afterBg), /Concurrent message from User 7/);
    assert.match(JSON.stringify(afterBg), /Concurrent reply to User 7/);
    const snapAfterBg = parseRuntimeMessage(bgRuntimeMsgs[0]!)!;
    assert.ok((snapAfterBg.impressions as { id: string }[]).some(item => item.id === imp7.id));

    // Next turn with User 7 speaking again (even after restart!) must NOT re-upsert imp7.
    f.restart();
    fromPerson(f.store, 7, 'User 7 follows up after compaction');
    let nextRuntimeCount = 0;
    f.faux.setResponses([context => {
      nextRuntimeCount = (context.messages as Message[]).filter(isRuntimeMessage).length;
      return answer('Quiet');
    }]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(nextRuntimeCount, 1, 'must not emit duplicate upsert for User 7 already in post-compaction snapshot');

    // User 8 speaking next emits one clean post-snapshot delta containing imp8.
    fromPerson(f.store, 8, 'User 8 joins after compaction');
    let deltaFor8: any;
    f.faux.setResponses([context => {
      deltaFor8 = updates(context.messages as Message[]).at(-1);
      return answer('Quiet');
    }]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(deltaFor8.format, 'delta');
    assert.deepEqual(deltaFor8.impressions.upsert.map((item: any) => item.id), [imp8.id]);

    // Also test foreground shrink/compact path: force over hard budget with deltas already in the kept tail.
    fromPerson(f.store, 7, 'Trigger foreground compaction '.repeat(350));
    let fgRequestMessages: Message[] = [];
    f.faux.setResponses([
      answer('Foreground continuity summary.'),
      context => {
        fgRequestMessages = context.messages as Message[];
        return answer('After foreground compaction');
      },
    ]);
    // Lower contextTokens so the next turn exceeds hard budget and invokes foreground shrink -> compact.
    f.cfg.limits.contextTokens = f.cfg.limits.outputReserveTokens + f.cfg.limits.contextSafetyTokens + estimatedContextTokens(f.brain.agent.state.messages) + 100;
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.store.logs(100).filter(log => log.kind === 'context_compacted').length, 2, 'foreground compaction must commit');
    const fgRuntimeMsgs = fgRequestMessages.filter(isRuntimeMessage);
    assert.equal(fgRuntimeMsgs.length, 1, 'foreground compaction must strip all pre-snapshot deltas from kept');
    assert.equal(isRuntimeSnapshotMessage(fgRuntimeMsgs[0]!), true);

    // Sanity check runtimeContextTokens helper matches message token sum.
    assert.ok(runtimeContextTokens(f.brain.agent.state.messages) > 0);
    assert.ok(estimatedContextTokens(f.brain.agent.state.messages) > runtimeContextTokens(f.brain.agent.state.messages));
  } finally {
    f.store.close();
  }
});

test('P1: recentEvents compacts source metadata, preserves distinguishable speakers/chats, and deduplicates events already shown in observations', async () => {
  const f = fixture();
  try {
    f.store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: '900' });
    // Two different users with the SAME display name in two different groups, plus own event.
    const e1 = f.store.receive(qqEvent({
      key: 'ev-1', kind: 'message', at: Date.now() - 30_000, text: 'Hello from group 100', groupId: 100, actorId: 11,
      payload: { message_type: 'group', sender: { nickname: 'Alex' }, message: [{ type: 'text', data: { text: 'Hello from group 100' } }] },
    }, f.store))!;
    const e2 = f.store.receive(qqEvent({
      key: 'ev-2', kind: 'message', at: Date.now() - 20_000, text: 'Hello from group 200', groupId: 200, actorId: 22,
      payload: { message_type: 'group', sender: { nickname: 'Alex' }, message: [{ type: 'text', data: { text: 'Hello from group 200' } }] },
    }, f.store))!;
    f.store.acknowledge(f.store.claim(10)!.batchId);

    // Current observation event e3 arrives; e1 & e2 are historical (not in observations), e3 IS in current observation.
    const e3 = fromPerson(f.store, 7, 'Current live message');
    let snap: any;
    f.faux.setResponses([context => {
      snap = updates(context.messages as Message[]).at(-1);
      return answer('Quiet');
    }]);
    await f.brain.run(f.store.claim(10)!);

    const recent = snap.recentEvents as any[];
    assert.deepEqual(recent.map(item => item.id), [e1.id, e2.id], 'current observation event e3 must be deduplicated from recentEvents');
    assert.equal(recent[0].source, undefined, 'bulky canonical source wrapper must be stripped');
    assert.equal(recent[0].chat, 'qq:900:group:100');
    assert.equal(recent[1].chat, 'qq:900:group:200');
    assert.notEqual(recent[0].by, recent[1].by, 'same-nickname speakers must remain distinguishable by canonical actor ref');
    assert.match(recent[0].by, /Alex.*qq:user:11/);
    assert.match(recent[1].by, /Alex.*qq:user:22/);
    assert.equal(recent[0].truncated, undefined);
    assert.ok(!recent.some(item => item.id === e3.id));

    // Also verify post-compaction snapshot deduplicates recentEvents against retained observations in the tail.
    f.cfg.compaction.summaryMaxTokens = 300;
    f.cfg.compaction.keepRecentTokens = 200;
    for (let i = 0; i < 3; i++) {
      fromPerson(f.store, 7, `Fill history turn ${i} `.repeat(260));
      f.faux.setResponses([answer(`Reply ${i} `.repeat(30))]);
      await f.brain.run(f.store.claim(10)!);
    }
    let postCompactSnap: any;
    f.faux.setResponses([
      answer('Compact summary.'),
      context => {
        postCompactSnap = updates(context.messages as Message[]).at(-1);
        return answer('After compact');
      },
    ]);
    f.cfg.limits.contextTokens = f.cfg.limits.outputReserveTokens + f.cfg.limits.contextSafetyTokens + estimatedContextTokens(f.brain.agent.state.messages) - 100;
    const e4 = fromPerson(f.store, 7, 'Latest kept observation after compaction');
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.store.logs(50).filter(log => log.kind === 'context_compacted').length, 1, 'foreground compaction must commit');
    const postRecent = (postCompactSnap?.recentEvents ?? []) as any[];
    assert.ok(!postRecent.some(item => item.id === e4.id), 'post-compaction snapshot must not duplicate latest kept observation event in recentEvents');
    assert.ok(postRecent.every(item => item.source === undefined), 'post-compaction recentEvents must stay compact');
  } finally {
    f.store.close();
  }
});

test('P1: foldEarlierImages folds answered turn images and overflows during multi-image preemptions while keeping current visual input and single-preemption view', async () => {
  const mkImgObs = (idx: number, count: number, bytesEach = 100): AgentMessage => ({
    role: 'observation',
    batchId: `b:${idx}`,
    eventIds: [`e:${idx}`],
    lifeOnly: false,
    timestamp: idx,
    content: [
      { type: 'text', text: `Observation ${idx}` },
      ...Array.from({ length: count }, (_, j) => ([
        { type: 'text' as const, text: `The following is image ${j} from event e:${idx}` },
        { type: 'image' as const, data: 'A'.repeat(bytesEach), mimeType: 'image/png' },
      ])).flat(),
    ],
  });
  const sys: AgentMessage = { role: 'system', content: 'Instructions', timestamp: 0 };

  // Case 1: Single preempted observation within budget stays intact (ADR-0002).
  const singlePreempt: AgentMessage[] = [sys, mkImgObs(1, 1), { role: 'observation', batchId: 'b:2', eventIds: ['e:2'], lifeOnly: false, timestamp: 2, content: [{ type: 'text', text: 'Follow up' }] }];
  const keptSingle = foldEarlierImages(singlePreempt, { latestObservation: 2, maxVisualTokens: 4 * IMAGE_TOKENS, maxBinaryBytes: 1_000_000 });
  assert.equal(keptSingle.changed, 0, 'single preempted image within budget must remain visible');

  // Case 2: Steered observation after a completed assistant turn folds already-seen earlier images immediately.
  const steered: AgentMessage[] = [sys, mkImgObs(1, 2), answer('Noted first photo'), mkImgObs(2, 2)];
  const foldedSteered = foldEarlierImages(steered, { latestObservation: 3, maxVisualTokens: 8 * IMAGE_TOKENS, maxBinaryBytes: 1_000_000 });
  assert.equal(foldedSteered.changed, 2, 'images before the last assistant turn must fold');
  assert.equal(inlineVisualTokens(foldedSteered.messages), 2 * IMAGE_TOKENS, 'latest observation images stay intact');
  assert.match(JSON.stringify(foldedSteered.messages[1]), /view_event_image/);

  // Case 3: Repeated multi-image preemptions without any assistant reply fold oldest first once visual budget is exceeded.
  const burst: AgentMessage[] = [sys, mkImgObs(1, 4), mkImgObs(2, 4), mkImgObs(3, 4), mkImgObs(4, 4)];
  const foldedBurst = foldEarlierImages(burst, { latestObservation: 4, maxVisualTokens: 4 * IMAGE_TOKENS, maxBinaryBytes: 1_000_000 });
  assert.equal(foldedBurst.changed, 12, 'oldest 3 preempted multi-image observations must fold to keep visual tokens in budget');
  assert.equal(inlineVisualTokens(foldedBurst.messages), 4 * IMAGE_TOKENS);
  assert.ok(inlineBinaryBytes([foldedBurst.messages[4]!]) === 400, 'latest observation visual input must be preserved');

  // Case 4: End-to-end PiBrain multi-image preemption burst does not trigger unnecessary compaction or overflow.
  const f = fixture();
  try {
    f.store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: '900' });
    f.cfg.limits.maxImages = 4;
    // Establish initial working context so subsequent injected preempted observations are not reset.
    fromPerson(f.store, 7, 'Warm up turn');
    f.faux.setResponses([answer('Ready')]);
    await f.brain.run(f.store.claim(10)!);

    // Inject 4 consecutive unanswered multi-image observations (16 images = 32k tok) before a new observation arrives.
    const mkTaggedImgObs = (idx: number, tag: string, count: number): AgentMessage => ({
      role: 'observation',
      batchId: `b:tag:${idx}`,
      eventIds: [`e:tag:${idx}`],
      lifeOnly: false,
      timestamp: Date.now() + idx,
      content: [
        { type: 'text', text: `Observation ${idx}` },
        ...Array.from({ length: count }, (_, j) => ([
          { type: 'text' as const, text: `The following is image ${j} from event e:tag:${idx}` },
          { type: 'image' as const, data: tag.repeat(100), mimeType: 'image/png' },
        ])).flat(),
      ],
    });
    f.brain.agent.state.messages.push(mkTaggedImgObs(1, 'A', 4));
    f.brain.agent.state.messages.push(mkTaggedImgObs(2, 'B', 4));
    f.brain.agent.state.messages.push(mkTaggedImgObs(3, 'C', 4));
    f.brain.agent.state.messages.push(mkTaggedImgObs(4, 'D', 4));
    fromPerson(f.store, 7, 'Check the latest photo');
    let sentImages = 0;
    let sentJson = '';
    f.faux.setResponses([context => {
      sentImages = inlineVisualTokens(context.messages as AgentMessage[]) / IMAGE_TOKENS;
      sentJson = JSON.stringify(context.messages);
      return answer('Got it');
    }]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(sentImages, 4, `expected early folding to cap inline images to 4, got ${sentImages}`);
    assert.ok(!sentJson.includes('A'.repeat(100)), 'oldest stacked images must be folded');
    assert.ok(!sentJson.includes('B'.repeat(100)), 'second oldest stacked images must be folded');
    assert.ok(!sentJson.includes('C'.repeat(100)), 'third oldest stacked images must be folded');
    assert.ok(sentJson.includes('D'.repeat(100)), 'most recent preempted image observation within budget must be preserved');
    assert.ok(f.store.logs(50).some(log => log.kind === 'context_folded' && (log.data as any).early === true && (log.data as any).images === 12));
    assert.equal(f.store.logs(50).filter(log => log.kind === 'context_compacted').length, 0, 'must avoid unnecessary compaction');
  } finally {
    f.store.close();
  }
});
