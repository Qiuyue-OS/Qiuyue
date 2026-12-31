import { legacyV04 } from './legacy-v04/store.js';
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
  runtimeUpdate,
} from '../src/runtime-context.js';
import { buildRuntimeSnapshot, snapshotForTail, runtimeMessage } from '../src/brain-observation.js';
import { SemanticRecall } from '../src/recall.js';
import type { Embedder } from '../src/embedding.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  contextRecordId,
  compactionSplit,
  estimatedContextTokens,
  extractPendingImages,
  foldEarlierImages,
  IMAGE_TOKENS,
  inlineBinaryBytes,
  inlineVisualTokens,
  persistableMessage,
  rehydratePendingImages,
  TokenMeter,
} from '../src/context.js';
import { Store } from '../src/store.js';
import { topics, embeddingConfig } from './embedding-helpers.js';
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
    assert.ok(legacyV04(f.store).forget(singleLine.id).includes(manySources[0]!));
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
    const keptIds = new Set(f.brain.agent.state.messages.flatMap(m => m.role === 'observation' ? m.eventIds : []));
    const moved = f.store.recent(30).filter(e => !keptIds.has(e.id)).map(e => e.id);
    assert.ok(moved.length && keptIds.size);
    assert.deepEqual((snapAfterBg.recentEvents as { id: string }[]).map(e => e.id), moved);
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
    const displaced = [e1.id, e2.id, e3.id];
    for (let i = 0; i < 3; i++) {
      displaced.push(fromPerson(f.store, 7, `Fill history turn ${i} `.repeat(260)).id);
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
    assert.deepEqual(postRecent.map(item => item.id), displaced);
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

test('P2: context_records never persists image base64 while keeping viewer pointers, live preemption/restart delivery, and legacy record compatibility', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-p2-images-'));
  const dbPath = join(dir, 'life.sqlite');
  const IMG_EVENT = 'E'.repeat(180);
  const IMG_DRAWING = 'D'.repeat(180);
  const IMG_STILL = 'S'.repeat(180);
  const drawingId = 'drawing:12345678-1234-4123-8123-123456789abc';

  // 1. persistableMessage strips image base64 across observation, toolResult, and array user messages with exact viewer pointers.
  const obsWithImages: AgentMessage = {
    role: 'observation',
    batchId: 'b:img',
    eventIds: ['e:img'],
    lifeOnly: false,
    timestamp: 10,
    content: [
      { type: 'text', text: 'The following is image 0 from event e:img' },
      { type: 'image', mimeType: 'image/png', data: IMG_EVENT },
      { type: 'text', text: `Your drawing ${drawingId}` },
      { type: 'image', mimeType: 'image/png', data: IMG_DRAWING },
      { type: 'text', text: 'Still at 0:05 of video 0 from event e:vid' },
      { type: 'image', mimeType: 'image/jpeg', data: IMG_STILL },
    ],
  };
  const persistedObs = persistableMessage(obsWithImages);
  const persistedJson = JSON.stringify(persistedObs);
  assert.ok(!persistedJson.includes(IMG_EVENT), 'event image base64 must be stripped from persistableMessage');
  assert.ok(!persistedJson.includes(IMG_DRAWING), 'drawing image base64 must be stripped from persistableMessage');
  assert.ok(!persistedJson.includes(IMG_STILL), 'video still base64 must be stripped from persistableMessage');
  assert.match(persistedJson, /view it again with view_event_image\]/);
  assert.match(persistedJson, new RegExp(`view it again with view_drawing with id ${drawingId}\\]`));
  assert.match(persistedJson, /view it again with view_event_media\]/);
  assert.equal(contextRecordId(obsWithImages), contextRecordId(persistedObs), 'record ID must stay identical between live and persisted forms');

  const toolWithImg: AgentMessage = {
    role: 'toolResult',
    toolCallId: 'c1',
    toolName: 'view_event_image',
    isError: false,
    timestamp: 11,
    content: [
      { type: 'text', text: 'The following is image 0 from event e:img' },
      { type: 'image', mimeType: 'image/png', data: IMG_EVENT },
    ],
  };
  assert.ok(!JSON.stringify(persistableMessage(toolWithImg)).includes(IMG_EVENT));

  const userWithImg: AgentMessage = {
    role: 'user',
    timestamp: 12,
    content: [
      { type: 'text', text: 'The following is image 0 from event e:img' },
      { type: 'image', mimeType: 'image/png', data: IMG_EVENT },
    ],
  };
  assert.ok(!JSON.stringify(persistableMessage(userWithImg)).includes(IMG_EVENT));

  // 2. extractPendingImages respects byte cap by preferring newest images, and rehydratePendingImages restores them cleanly.
  const twoObs: AgentMessage[] = [
    { role: 'observation', batchId: 'b:1', eventIds: ['e:1'], lifeOnly: false, timestamp: 1, content: [{ type: 'text', text: 'The following is image 0 from event e:1' }, { type: 'image', mimeType: 'image/png', data: 'X'.repeat(100) }] },
    { role: 'observation', batchId: 'b:2', eventIds: ['e:2'], lifeOnly: false, timestamp: 2, content: [{ type: 'text', text: 'The following is image 0 from event e:2' }, { type: 'image', mimeType: 'image/png', data: 'Y'.repeat(100) }] },
  ];
  const capped = extractPendingImages(twoObs, 120);
  assert.equal(capped.length, 1);
  assert.equal(capped[0]!.msg, 1, 'byte cap must prioritize newest in-flight image');
  const rehydrated = rehydratePendingImages(twoObs.map(persistableMessage), capped);
  assert.ok(!JSON.stringify(rehydrated[0]).includes('X'.repeat(100)), 'older dropped pending image remains a folded note');
  assert.ok(JSON.stringify(rehydrated[1]).includes('Y'.repeat(100)), 'newest pending image is restored');

  // 3. TokenMeter handles live images via cached digest and detects byte differences.
  const meter = new TokenMeter();
  const sys: AgentMessage = { role: 'system', content: 'Instructions', timestamp: 0 };
  const reply = answer('Looks nice');
  reply.usage = { ...reply.usage, input: 1000, cacheRead: 0, cacheWrite: 0, output: 50, totalTokens: 1050 };
  meter.observe([sys, obsWithImages], reply, 'route');
  assert.equal(meter.measure([sys, obsWithImages, reply], 'route').basis, 'usage');
  const changedImg: AgentMessage = { ...obsWithImages, content: [{ type: 'text', text: 'The following is image 0 from event e:img' }, { type: 'image', mimeType: 'image/png', data: 'Z'.repeat(180) }] };
  assert.equal(meter.measure([sys, changedImg, reply], 'route').basis, 'estimate');

  // 4. End-to-end preemption + restart on a real temp SQLite DB: zero image base64 in context_records, live image still reaches model!
  const store = new Store(dbPath);
  const f = fixture(undefined, store);
  const calling = deferred();
  const LIVE_BLOB = 'P'.repeat(240);
  try {
    fromPerson(f.store, 7, 'Warm up before image');
    f.faux.setResponses([answer('Ready')]);
    await f.brain.run(f.store.claim(10)!);

    f.brain.agent.state.messages.push({
      role: 'observation',
      batchId: 'b:live-img',
      eventIds: ['e:live-img'],
      lifeOnly: false,
      timestamp: Date.now(),
      content: [
        { type: 'text', text: 'The following is image 0 from event e:live-img' },
        { type: 'image', mimeType: 'image/png', data: LIVE_BLOB },
      ],
    });
    fromPerson(f.store, 7, 'What is in this picture?');
    f.faux.setResponses([async (_context: unknown, options?: { signal?: AbortSignal }) => {
      calling.resolve();
      await new Promise(resolve => options?.signal?.addEventListener('abort', resolve));
      return answer('unused');
    }]);
    const work = f.brain.run(f.store.claim(10)!);
    await calling.promise;
    // Preempt while in-flight (addressed mention in group triggers cancellation) so working_context saves with the unfolded image.
    f.store.receive(qqEvent({
      key: crypto.randomUUID(),
      kind: 'message',
      at: Date.now(),
      text: '[@900] Also tell me the color',
      groupId: 100,
      actorId: 7,
      addressed: true,
      payload: { message_type: 'group', sender: { nickname: 'User7' }, message: [{ type: 'at', data: { qq: '900' } }, { type: 'text', data: { text: ' Also tell me the color' } }] },
    }, f.store));
    const preempting = f.store.claim(10)!;
    assert.equal(await f.brain.steer(preempting), false);
    f.store.releaseBatch(preempting.batchId);
    await work;

    // Crucial P2 invariant: context_records MUST contain ZERO image base64 even right after mid-thought preemption!
    const crWithBlob = Number(f.store.db.prepare('SELECT count(*) AS n FROM context_records WHERE instr(message, ?) > 0').get(LIVE_BLOB)!.n);
    assert.equal(crWithBlob, 0, 'context_records must never persist image base64');
    // Restart reloads working_context and still delivers the live image to the model!
    f.restart();
    let sawLiveAfterRestart = false;
    f.faux.setResponses([context => {
      sawLiveAfterRestart = JSON.stringify(context.messages).includes(LIVE_BLOB);
      return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('It is a blue cat') }));
    }]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(sawLiveAfterRestart, true, 'live in-flight image must still reach the model after preemption + restart');

    // After the thought finishes and folds, NEITHER context_records NOR working_context retains any image base64!
    assert.equal(Number(f.store.db.prepare('SELECT count(*) AS n FROM context_records WHERE instr(message, ?) > 0').get(LIVE_BLOB)!.n), 0);
    assert.equal(Number(f.store.db.prepare('SELECT count(*) AS n FROM working_context WHERE instr(data, ?) > 0').get(LIVE_BLOB)!.n), 0);

    // 5. Legacy compatibility: a pre-upgrade context_records row containing inline image base64 still loads intact.
    const LEGACY_BLOB = 'L'.repeat(160);
    const legacyMsg: AgentMessage = {
      role: 'observation',
      batchId: 'b:legacy',
      eventIds: ['e:legacy'],
      lifeOnly: false,
      timestamp: Date.now(),
      content: [
        { type: 'text', text: 'The following is image 0 from event e:legacy' },
        { type: 'image', mimeType: 'image/png', data: LEGACY_BLOB },
      ],
    };
    const legacyId = 'ctx:legacy-inline-image-row';
    f.store.db.prepare('INSERT INTO context_records(id,at,message,source_ids) VALUES (?,?,?,?)')
      .run(legacyId, Date.now(), JSON.stringify(legacyMsg), '[]');
    const gen = f.store.settings().generation;
    f.store.db.prepare('INSERT OR REPLACE INTO working_context(id,identity,generation,data,updated_at) VALUES (1,?,?,?,?)')
      .run('legacy-ident', gen, JSON.stringify({ identity: 'legacy-ident', generation: gen, sources: [], messageIds: [legacyId] }), Date.now());
    const loadedLegacy = f.store.loadContext('legacy-ident');
    assert.ok(loadedLegacy, 'legacy checkpoint with inline base64 record must load');
    assert.ok(JSON.stringify(loadedLegacy.messages).includes(LEGACY_BLOB), 'legacy inline base64 image must remain readable');
  } finally {
    f.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2: SemanticRecall loads only active memory vectors, evicts on retire/supersede/cascade, reloads on restore, and keeps historical search working', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-p2-vectors-'));
  const dbPath = join(dir, 'life.sqlite');
  const store = new Store(dbPath);
  store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: '900' });
  const cfg = embeddingConfig();
  const src1 = fromPerson(store, 7, 'Night song practice and dumplings');
  const src2 = fromPerson(store, 8, 'Group banter about anime');

  // Create active memories including a base experience + dependent understanding + habit + lunch experience.
  const baseExp = store.writeMemory({ kind: 'experience', title: 'Song v1', content: '练夜曲的副歌又破音了，有点烦', importance: 6, sources: [src1.id] }, false);
  const dependentUnd = store.writeMemory({ kind: 'understanding', title: 'Song insight', content: '练夜曲需要放慢节奏才能稳住副歌', importance: 6, sources: [baseExp.id] }, false);
  const habit = store.writeMemory({ kind: 'habit', scope: 'global', title: 'Song habit', content: '聊到夜曲时会多聊两句', importance: 5, sources: [src1.id] }, false);
  const lunch = store.writeMemory({ kind: 'experience', title: 'Lunch', content: '地铁请大家吃小笼包，说下次还请', importance: 6, sources: [src2.id] }, false);

  const embedder1 = topics();
  let recall = new SemanticRecall(cfg, store, embedder1);
  try {
    recall.start();
    await recall.idle();
    assert.equal(recall.loadedVectorMemoryCount, 4, 'all 4 active memories loaded in RAM');
    assert.equal(Number(store.db.prepare('SELECT count(DISTINCT memory_id) AS n FROM memory_vectors').get()!.n), 4);

    // 1. Retiring a development entry evicts it from RAM immediately while keeping its vector row in SQLite.
    store.retireMemory(habit.id);
    assert.equal(recall.loadedVectorMemoryCount, 3, 'retireMemory must evict inactive vector from RAM');
    assert.equal(Number(store.db.prepare('SELECT count(*) AS n FROM memory_vectors WHERE memory_id=?').get(habit.id)!.n), 1, 'SQLite historical vector must remain intact');

    // 2. Superseding baseExp cascades active=0 onto dependentUnd; BOTH must leave RAM while replacement loads.
    const baseExpV2 = store.writeMemory({ kind: 'experience', title: 'Song v2', content: '练夜曲的副歌终于唱顺了', importance: 7, supersedes: baseExp.id, sources: [src1.id] }, false);
    await recall.idle();
    assert.equal(store.memory(baseExp.id)?.active, false);
    assert.equal(store.memory(dependentUnd.id)?.active, false, 'dependent memory must be withdrawn on supersede');
    assert.equal(recall.loadedVectorMemoryCount, 2, 'only baseExpV2 and lunch should remain resident in RAM');
    // Historical rows remain intact in SQLite (5 distinct memories total in memory_vectors).
    assert.equal(Number(store.db.prepare('SELECT count(DISTINCT memory_id) AS n FROM memory_vectors').get()!.n), 5);

    // 3. Restarting SemanticRecall loads ONLY the 2 active memories into RAM and never re-embeds inactive ones.
    await recall.stop();
    const embedder2 = topics();
    // Add an unindexed inactive historical memory directly to verify default startup does not wastefully embed inactive rows.
    const unindexedOld = store.writeMemory({ kind: 'experience', title: 'Old note', content: '曾经聊过一次新番首映', importance: 4, sources: [src2.id] }, false);
    store.db.prepare('UPDATE memories SET active=0 WHERE id=?').run(unindexedOld.id);

    recall = new SemanticRecall(cfg, store, embedder2);
    recall.start();
    await recall.idle();
    assert.equal(recall.loadedVectorMemoryCount, 2, 'startup must load ONLY active=1 vectors into RAM');
    assert.deepEqual(embedder2.calls, [], 'startup must not wastefully re-embed active cached or inactive unindexed memories');
    assert.equal(store.unindexedMemories(cfg.embedding.model, 20).length, 0, 'default unindexedMemories skips inactive');
    assert.equal(store.unindexedMemories(cfg.embedding.model, 20, false).length, 1, 'activeOnly=false still sees unindexed inactive');

    // 4. Historical deliberate search STILL finds superseded/retired vectors semantically on demand without bloating resident RAM!
    const currentOnly = await recall.search('夜曲', 8, [], false);
    assert.ok(currentOnly.some(m => m.id === baseExpV2.id));
    assert.ok(!currentOnly.some(m => m.id === baseExp.id), 'non-historical search must not return superseded version');

    const withHistory = await recall.search('夜曲', 8, [], true);
    assert.ok(withHistory.some(m => m.id === baseExp.id), 'historical=true search must still find superseded memory semantically');
    assert.ok(withHistory.some(m => m.id === dependentUnd.id), 'historical=true search must still find withdrawn dependent memory');
    assert.equal(recall.loadedVectorMemoryCount, 2, 'on-demand historical lookup must not retain inactive vectors in RAM');

    // 5. Status restoration (memory_restored trace) reloads existing vector from SQLite without re-embedding!
    const embedCallsBeforeRestore = embedder2.calls.length;
    store.db.prepare('UPDATE memories SET active=1 WHERE id=?').run(dependentUnd.id);
    store.log('memory_restored', { id: dependentUnd.id });
    await recall.idle();
    assert.equal(recall.loadedVectorMemoryCount, 3, 'memory_restored must reload vector into RAM');
    assert.equal(embedder2.calls.length, embedCallsBeforeRestore, 'restoring a memory that already has vectors in SQLite must not re-embed');
    const restoredHits = await recall.search('夜曲', 8, [], false);
    assert.ok(restoredHits.some(m => m.id === dependentUnd.id), 'restored memory must be searchable as active again');

    // 6. includeInactive: true mode (used by replay.ts) loads all vectors (active + inactive).
    await recall.stop();
    recall = new SemanticRecall(cfg, store, topics());
    recall.start({ includeInactive: true });
    await recall.idle();
    assert.equal(recall.loadedVectorMemoryCount, 6, 'includeInactive mode loads active and inactive vectors for historical replay');
  } finally {
    await recall.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const pressure of [false, true]) test(`deliberate recall remains evidence for activity, plan and pursuit after later runtime trimming (pressure=${pressure})`, async () => {
  const store = new Store(':memory:', true);
  store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: '900' });
  const cfg = embeddingConfig({ threshold: 0.7 });
  const recall = new SemanticRecall(cfg, store, topics());
  const f = fixture(undefined, store, recall);
  f.cfg.embedding = cfg.embedding;
  f.cfg.development.personChars = 40;
  f.cfg.limits.outputReserveTokens = 4096;
  f.cfg.limits.contextTokens = 60_000 + f.cfg.limits.outputReserveTokens + f.cfg.limits.contextSafetyTokens;
  try {
    // Each item has independent evidence outside the recent window. Only the first two facts fit in full.
    const fact = (title: string, importance: number) => store.writeMemory({
      kind: 'impression', title, content: title.padEnd(20, '.'), importance, scope: 'person:qq:user:7',
      sources: [fromPerson(store, 7, title).id],
    }, false);
    const primary = fact('primary', 10);
    const secondary = fact('secondary', 8);
    const listed = fact('listed', 6);
    const memory = (content: string) => store.writeMemory({
      kind: 'experience', content, title: 'Music', importance: 7, sources: [fromPerson(store, 7, content).id],
    }, false);
    const piece = memory('夜曲 rehearsal');
    const candidate = memory('夜曲 recording');
    for (let i = 0; i < 35; i++) fromPerson(store, 8, 'Older conversation');
    store.acknowledge(store.claim(50)!.batchId);
    recall.start();
    await recall.idle();
    for (let i = 0; i < (pressure ? 16 : 1); i++) {
      store.setActivity('茶'.repeat(1000) + i, []);
      fromPerson(store, 8, 'Weather ' + i);
      await recall.idle();
      f.faux.setResponses([answer('quiet ' + i)]);
      await f.brain.run(store.claim(10)!);
    }
    assert.equal(runtimeContextTokens(f.brain.agent.state.messages) > 15_000, pressure);
    const trigger = fromPerson(store, 7, '夜曲');
    await recall.idle();
    assert.ok(recall.recall([trigger]).some(hit => hit.memory.id === candidate.id));
    const read = [piece, secondary, listed];
    const marker = 'Practise the rehearsal bridge';
    f.faux.setResponses([
      answer(read.map(m => call('recall', { id: m.id }))),
      context => {
        const results = JSON.stringify(context.messages.filter(m => m.role === 'toolResult'));
        const runtime = JSON.stringify(updates(context.messages));
        for (const m of read) {
          assert.ok(results.includes(m.id));
          assert.equal(runtime.includes(m.id), !pressure);
        }
        assert.equal(runtime.includes(candidate.id), !pressure);
        assert.ok(runtime.includes(primary.id));
        return answer([
          call('set_activity', { activity: marker }),
          call('schedule_activity', { title: marker, kind: 'life', at: new Date(Date.now() + 86_400_000).toISOString() }),
          call('update_pursuit', { title: marker, progress: 'Started', fictional: false }),
        ]);
      },
      answer('done'),
    ]);
    await f.brain.run(store.claim(10)!);
    assert.equal(store.logs(500).some(log => log.kind === 'context_compacted'), false);
    const dependencies = ['state:activity', store.wakes()[0]!.id, store.pursuits()[0]!.id];
    for (const item of [...read, primary, candidate]) {
      const plan = legacyV04(store).forgetPlan(item.id);
      for (const id of dependencies) assert.equal(plan.includes(id), item !== candidate || !pressure, item.content);
    }
    legacyV04(store).forget(piece.id);
    assert.equal(store.settings().activity, '');
    assert.deepEqual(store.wakes(), []);
    assert.deepEqual(store.pursuits(), []);
    f.restart();
    fromPerson(store, 8, 'Hello');
    await recall.idle();
    f.faux.setResponses([context => {
      assert.ok(!JSON.stringify(context).includes(marker));
      return answer('done');
    }]);
    await f.brain.run(store.claim(10)!);
  } finally {
    await recall.stop();
    store.close();
  }
});

test('overflow recovery restores displaced events in order and keeps the latest observation once after restart', async () => {
  const f = fixture();
  try {
    const older: string[] = [];
    for (let i = 0; i < 3; i++) {
      older.push(fromPerson(f.store, 7, ('History ' + i + ' ').repeat(240)).id);
      f.faux.setResponses([answer('Earlier ' + i)]);
      await f.brain.run(f.store.claim(10)!);
    }
    const latest = fromPerson(f.store, 8, 'Latest at overflow');
    f.faux.setResponses([
      { ...answer(''), stopReason: 'error', errorMessage: 'prompt is too long: 213462 tokens > 200000 maximum' },
      answer('Short summary'),
      answer('Recovered'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.ok(f.store.logs(50).some(l => l.kind === 'context_overflow_recovered'));
    f.restart();
    fromPerson(f.store, 8, 'Restart check');
    f.faux.setResponses([context => {
      const data = updates(context.messages);
      assert.equal(data.length, 1);
      assert.deepEqual((data[0]!.recentEvents as { id: string }[]).map(e => e.id), older);
      assert.equal(JSON.stringify(context.messages).split(latest.text).length - 1, 1);
      return answer('Done');
    }]);
    await f.brain.run(f.store.claim(10)!);
  } finally { f.store.close(); }
});

test('rebuilding a snapshot charges the retained exchanges once, without superseded runtime deltas', () => {
  const system: AgentMessage = { role: 'system', content: 'Fixed', timestamp: 1 };
  const old: AgentMessage = { role: 'user', content: 'older'.repeat(800), timestamp: 2 };
  const latest: AgentMessage = { role: 'observation', batchId: 'b', eventIds: ['e:latest'], lifeOnly: false, timestamp: 3, content: [{ type: 'text', text: 'Current' }] };
  const obsolete = runtimeMessage({ format: 'delta', settings: { activity: 'prior'.repeat(3000) } });
  const action = answer(call('set_activity', { activity: 'reading' }, { id: 'a' }));
  const receipt: AgentMessage = { role: 'toolResult', toolCallId: 'a', toolName: 'set_activity', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 4 };
  const state = { settings: { activity: 'reading' }, recentEvents: [{ id: 'e:old' }, { id: 'e:latest' }] };
  const input = [system, old, latest, obsolete, action, receipt];
  const split = (budget: number) => compactionSplit(input, 0, budget, 100, false, {
    supersedes: isRuntimeMessage,
    snapshot: (tail, available) => runtimeMessage(runtimeUpdate(snapshotForTail(state, tail, budget, available))!),
  });
  const { removed, kept } = split(800);
  assert.deepEqual(removed, [old]);
  assert.deepEqual(kept.slice(0, -1), [latest, action, receipt]);
  assert.deepEqual(parseRuntimeMessage(kept.at(-1)!)!.recentEvents, [{ id: 'e:old' }]);
  assert.ok(estimatedContextTokens([system, ...kept]) + 100 <= 800);
  assert.throws(() => split(140), /exceed the context budget/);
});

test('snapshot and delta trimming retain the highest ranked secondary impression regardless of insertion order', () => {
  const { cfg, store } = fixture();
  try {
    const src = fromPerson(store, 7, 'external');
    const fact = (importance: number) => store.writeMemory({
      kind: 'impression', title: 'Fact', content: 'Detail ' + importance, scope: 'person:qq:user:7', importance, sources: [src.id],
    }, false);
    const primary = fact(9);
    const weak = fact(1);
    const strong = fact(8);
    const current = buildRuntimeSnapshot({
      store, config: cfg, observations: [src], memoryView: { development: [primary, weak, strong], listed: [], recalled: [] },
    });
    const impressions = current.impressions as { id: string }[];
    const desired = { ...current, impressions: impressions.filter(entry => entry.id !== weak.id) };
    const shown = { ...current, impressions: [] };
    const delta = boundRuntimeDelta({
      current, shown, holding: ids => new Set(ids),
      remainingBudget: serializedRuntimeTokens(runtimeUpdate(desired, shown)!),
    });
    const snapshot = snapshotForTail(current, [], 5 * serializedRuntimeTokens(runtimeUpdate(desired)!));
    assert.deepEqual(snapshot.impressions, desired.impressions);
    assert.deepEqual(delta.view.impressions, desired.impressions);
    assert.deepEqual(snapshotForTail(current, [], 0).impressions, [impressions[0]]);
    assert.equal(impressions.length, 3);
  } finally { store.close(); }
});

test('overflow can replace obsolete deltas inside the only observation without losing its tool exchanges', async () => {
  const f = fixture();
  try {
    const latest = fromPerson(f.store, 7, 'Only observation');
    f.faux.setResponses([
      answer(call('set_activity', { activity: 'old '.repeat(400) })),
      answer(call('set_activity', { activity: 'Current task' })),
      { ...answer(''), stopReason: 'error', errorMessage: 'prompt is too long: 213462 tokens > 200000 maximum' },
      context => {
        const states = updates(context.messages);
        assert.equal(states.length, 1);
        assert.equal(states[0]!.format, 'snapshot');
        assert.equal((states[0]!.settings as { activity: string }).activity, 'Current task');
        assert.equal(context.messages.filter(m => m.role === 'toolResult').length, 2);
        assert.match(JSON.stringify(context.messages), /Only observation/);
        return answer('Recovered');
      },
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.store.event(latest.id)?.status, 'processed');
    assert.equal(f.store.logs(100).filter(log => log.kind === 'context_overflow_recovered').length, 1);
    assert.equal(f.store.logs(100).filter(log => log.kind === 'context_summary_completed').length, 0);
  } finally { f.store.close(); }
});
