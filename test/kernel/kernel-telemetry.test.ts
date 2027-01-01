import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage as answer, fauxText, fauxThinking, fauxToolCall as call, toToolDeclaration, type Message } from '@earendil-works/pi-ai';
import type { Brain } from '../../src/brain.js';
import { estimateTokens, textTokens } from '../../src/context.js';
import {
  LifeRuntime,
  type KernelAppJobSummary,
  type KernelTaskSnapshot,
} from '../../src/runtime.js';
import {
  inspectHealth,
  type HealthAppInstanceSummary,
  type HealthReport,
} from '../../src/health.js';
import {
  callControl,
  controlCommands,
  handleControl,
  requestControl,
  serveControl,
} from '../../src/control.js';
import {
  Monitor,
  type DisplayItem,
  type DisplayPacket,
  type EmbodimentPhase,
} from '../../src/monitor.js';
import { DisplayModel, Timeline } from '../../src/tui.js';
import { Store } from '../../src/store.js';
import { feedItems as browserFeedItems, presentItem as browserPresentItem } from '../../src/webui/public/feed-model.js';
import { beginAction, config, deferred, event, fixture, qqEvent, textMsg } from '../helpers/runtime.js';

const flush = () => new Promise(resolve => setImmediate(resolve));
const thought = () => ({ generation: 0, sources: new Set<string>(), triggers: new Set<string>(), lifeOnly: false });

const feedItems = browserFeedItems as (records: unknown[], options?: Record<string, unknown>) => any[];
const presentItem = browserPresentItem as (item: unknown, options?: Record<string, unknown>) => any;

function embodimentItems(packets: readonly DisplayPacket[]): DisplayItem[] {
  return packets.flatMap(packet => (
    packet.type === 'event'
      && packet.change.type === 'item'
      && packet.change.item.kind === 'embodiment'
      ? [packet.change.item]
      : []
  ));
}

test('LifeRuntime.inspectTasks reports idle, resting, queue counts, maintenance, retry backoff, active thought, review/revisit, compaction, and appJobs', async t => {
  const baseNow = Date.parse('2026-12-10T06:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: baseNow });
  const cfg = config();
  cfg.life.freeTime.enabled = false;
  cfg.compaction.idleAfterMs = 1000;
  cfg.memory.reflectionEveryEvents = 1;
  cfg.memory.revisitBatch = 0;

  const store = new Store(':memory:', true);
  const thoughtGate = deferred();
  const reviewGate = deferred();
  const compactionGate = deferred();
  let streaming = true;

  const brain: Brain = {
    get streaming() { return streaming; },
    thought: thought(),
    run: async observation => {
      await thoughtGate.promise;
      store.acknowledge(observation.batchId);
    },
    review: async () => {},
    steer: async () => false,
    consolidate: async () => { await compactionGate.promise; },
    cancelCompaction: () => false,
    cancelThought: () => {},
    abort: () => {},
  };
  const reviewer: Brain = {
    ...brain,
    review: async () => { await reviewGate.promise; },
  };
  const runtime = new LifeRuntime(cfg, store, brain, reviewer);
  const sampleJobs: KernelAppJobSummary[] = [
    {
      instanceId: 'bilibili',
      appId: 'bilibili',
      kind: 'every',
      label: 'feed-poll',
      running: true,
      runs: 12,
      failures: 1,
      lastStartedAt: baseNow - 5000,
      lastFinishedAt: baseNow - 60_000,
      lastError: 'timeout',
    },
  ];

  try {
    // Before start: running is false, all tasks idle.
    const preStart = runtime.inspectTasks(sampleJobs);
    assert.equal(preStart.running, false);
    assert.equal(preStart.thought.active, false);
    assert.equal(preStart.thought.startedAt, null);
    assert.equal(preStart.thought.streaming, false);
    assert.equal(preStart.review.active, false);
    assert.equal(preStart.review.kind, null);
    assert.equal(preStart.compaction.active, false);
    assert.equal(preStart.maintenance, false);
    assert.equal(preStart.retryAfter, null);
    assert.deepEqual(preStart.queue, { waking: 0, ambient: 0, processing: 0 });
    assert.equal(preStart.appJobs.length, 1);
    assert.equal(preStart.appJobs[0]!.instanceId, 'bilibili');

    // Schedule rest wake and start runtime.
    const restWake = store.schedule('Morning wake', 'life', Date.now() + 4 * 3_600_000, [], true);
    runtime.start();
    await flush();

    // Resting state & nextWake reported accurately, plus background compaction triggered after idle.
    const restingSnap = runtime.inspectTasks();
    assert.equal(restingSnap.running, true);
    assert.equal(restingSnap.rest.resting, true);
    assert.equal(restingSnap.rest.restingSince, baseNow);
    assert.deepEqual(restingSnap.rest.nextWake, {
      id: restWake.id,
      title: 'Morning wake',
      kind: 'life',
      dueAt: restWake.dueAt,
      rest: true,
    });
    assert.equal(restingSnap.compaction.active, true);
    assert.equal(restingSnap.compaction.startedAt, baseNow);

    // Queue counts distinguish waking, ambient, and processing events.
    event(store, 'Held group message during rest');
    store.receive(qqEvent({
      key: 'amb-typing',
      kind: 'notice:notify:input_status',
      at: Date.now(),
      actorId: 7,
      text: 'typing',
      payload: {},
    }, store));
    const queuedSnap = runtime.inspectTasks();
    assert.deepEqual(queuedSnap.queue, { waking: 1, ambient: 1, processing: 0 });

    // Wake a primary thought (private message wakes during rest) and trigger parallel memory review.
    const seed = event(store, 'Processed message for reflection watermark', 200);
    store.db.prepare("UPDATE events SET status='processed' WHERE id=?").run(seed.id);
    store.setSetting('processedTotal', 3);
    store.setSetting('substantiveProcessedTotal', 3);
    store.receive(qqEvent({
      key: 'dm-wake',
      kind: 'message',
      at: Date.now(),
      actorId: 7,
      text: 'Hey, are you awake?',
      payload: { message_type: 'private', message: [{ type: 'text', data: { text: 'Hey, are you awake?' } }] },
    }, store));

    t.mock.timers.tick(500);
    await runtime.tick();

    const activeSnap = runtime.inspectTasks(sampleJobs);
    assert.equal(activeSnap.thought.active, true);
    assert.equal(activeSnap.thought.startedAt, baseNow + 500);
    assert.equal(activeSnap.thought.streaming, true);
    assert.equal(activeSnap.review.active, true);
    assert.equal(activeSnap.review.kind, 'review');
    assert.equal(activeSnap.review.startedAt, baseNow + 500);
    assert.equal(activeSnap.compaction.active, true);
    assert.ok(activeSnap.queue.processing >= 1);

    // Non-streaming brain reflects streaming: false while still active.
    streaming = false;
    assert.equal(runtime.inspectTasks().thought.streaming, false);
    streaming = true;

    // Entering maintenance mode is reflected while draining tasks.
    const maintainDone = deferred();
    const maintainPromise = runtime.maintain(new AbortController().signal, async () => {
      assert.equal(runtime.inspectTasks().maintenance, true);
      await maintainDone.promise;
    });
    assert.equal(runtime.inspectTasks().maintenance, true);

    thoughtGate.resolve();
    reviewGate.resolve();
    compactionGate.resolve();
    await flush();
    maintainDone.resolve();
    await maintainPromise;
    await runtime.idle();

    const settledSnap = runtime.inspectTasks();
    assert.equal(settledSnap.maintenance, false);
    assert.equal(settledSnap.thought.active, false);
    assert.equal(settledSnap.thought.startedAt, null);
    assert.equal(settledSnap.thought.streaming, false);
    assert.equal(settledSnap.review.active, false);
    assert.equal(settledSnap.review.kind, null);
    assert.equal(settledSnap.review.startedAt, null);
    assert.equal(settledSnap.compaction.active, false);
    assert.equal(settledSnap.compaction.startedAt, null);
  } finally {
    thoughtGate.resolve();
    reviewGate.resolve();
    compactionGate.resolve();
    await runtime.stop();
    store.close();
  }
});

test('LifeRuntime.inspectTasks reports revisit kind and retryAfter backoff window', async t => {
  const baseNow = Date.parse('2026-12-10T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: baseNow });
  const cfg = config();
  cfg.life.freeTime.enabled = false;
  cfg.compaction.idleAfterMs = 0;
  cfg.memory.reflectionEveryEvents = 9999;
  cfg.memory.revisitBatch = 1;
  cfg.memory.experienceChars = 10;

  const store = new Store(':memory:');
  const revisitGate = deferred();
  let failThought = true;
  const brain: Brain = {
    streaming: true,
    thought: thought(),
    run: async observation => {
      if (failThought) {
        failThought = false;
        throw new Error('transient model error');
      }
      store.acknowledge(observation.batchId);
    },
    review: async () => {},
    steer: async () => false,
    consolidate: async () => {},
    cancelCompaction: () => false,
    cancelThought: () => {},
    abort: () => {},
  };
  const reviewer: Brain = {
    ...brain,
    review: async () => { await revisitGate.promise; },
  };
  const runtime = new LifeRuntime(cfg, store, brain, reviewer, () => 0);
  try {
    // Write an older oversized memory eligible for revisit.
    const src = store.receive(qqEvent({
      key: 'old-msg',
      kind: 'message',
      at: baseNow - 3 * 86_400_000,
      groupId: 100,
      actorId: 7,
      text: 'Earlier chat',
      payload: { message_type: 'group', message: [{ type: 'text', data: { text: 'Earlier chat' } }] },
    }, store), true)!;
    const mem = store.writeMemory({
      kind: 'experience',
      title: 'Old memory',
      content: 'This memory is long enough to be revisited cleanly.',
      importance: 5,
      sources: [src.id],
    }, false);
    store.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(baseNow - 2 * 86_400_000, mem.id);

    runtime.start();
    await flush();

    const revisitSnap = runtime.inspectTasks();
    assert.equal(revisitSnap.review.active, true);
    assert.equal(revisitSnap.review.kind, 'revisit');
    assert.equal(revisitSnap.review.startedAt, baseNow);

    revisitGate.resolve();
    await runtime.idle();

    // Trigger a failing thought to check retryAfter reporting.
    event(store, 'Trigger transient failure');
    await runtime.tick();
    await runtime.idle();
    const backoffSnap = runtime.inspectTasks();
    assert.equal(backoffSnap.retryAfter, baseNow + 30_000);

    // Once backoff expires, retryAfter returns null.
    t.mock.timers.tick(30_000);
    assert.equal(runtime.inspectTasks().retryAfter, null);
  } finally {
    revisitGate.resolve();
    await runtime.stop();
    store.close();
  }
});

test('LifeRuntime.cancelTask cleanly aborts thought, review, or compaction independently without daemon failure or unknown-action loss', async () => {
  const cfg = config();
  cfg.life.freeTime.enabled = false;
  cfg.compaction.idleAfterMs = 0;
  cfg.memory.reflectionEveryEvents = 1;
  cfg.memory.revisitBatch = 0;

  const store = new Store(':memory:');
  let brainAborts = 0;
  let thoughtCancels = 0;
  let reviewAborts = 0;
  let compactionCancels = 0;
  let compactionRunning = false;

  let rejectThought!: (error: Error) => void;
  let rejectReview!: (error: Error) => void;
  let rejectCompaction!: (error: Error) => void;

  const brain: Brain = {
    streaming: true,
    thought: thought(),
    run: () => new Promise<void>((_resolve, reject) => { rejectThought = reject; }),
    review: async () => {},
    steer: async () => false,
    consolidate: () => new Promise<void>((_resolve, reject) => {
      compactionRunning = true;
      rejectCompaction = error => { compactionRunning = false; reject(error); };
    }),
    cancelCompaction: () => {
      if (!compactionRunning) return false;
      compactionCancels++;
      rejectCompaction(new Error('Aborted compaction'));
      return true;
    },
    cancelThought: () => { thoughtCancels++; rejectThought?.(new Error('Aborted thought')); },
    abort: () => {
      brainAborts++;
      if (compactionRunning) rejectCompaction(new Error('Aborted compaction'));
      rejectThought?.(new Error('Aborted thought'));
    },
  };
  const reviewer: Brain = {
    streaming: true,
    thought: thought(),
    run: async () => {},
    review: () => new Promise<void>((_resolve, reject) => { rejectReview = reject; }),
    steer: async () => false,
    consolidate: async () => {},
    cancelCompaction: () => false,
    cancelThought: () => { reviewAborts++; rejectReview?.(new Error('Aborted review')); },
    abort: () => { reviewAborts++; rejectReview?.(new Error('Aborted review')); },
  };

  const runtime = new LifeRuntime(cfg, store, brain, reviewer);
  try {
    // Idle cancellations return cancelled: false.
    assert.deepEqual(runtime.cancelTask('thought'), { target: 'thought', cancelled: false });
    assert.deepEqual(runtime.cancelTask('review'), { target: 'review', cancelled: false });
    assert.deepEqual(runtime.cancelTask('compaction'), { target: 'compaction', cancelled: false });

    // Start background compaction while idle, then cancel only compaction.
    runtime.start();
    await flush();
    assert.equal(runtime.inspectTasks().compaction.active, true);
    assert.deepEqual(runtime.cancelTask('compaction'), { target: 'compaction', cancelled: true });
    await flush();
    assert.equal(compactionCancels, 1);
    assert.equal(thoughtCancels, 0);
    assert.equal(brainAborts, 0);
    assert.equal(reviewAborts, 0);
    assert.equal(runtime.inspectTasks().compaction.active, false);
    assert.ok(store.logs().some(log => log.kind === 'consolidation_stopped'));

    // Start both a thought (with an unknown action per ADR-0008) and a parallel memory review.
    store.setSetting('processedTotal', 3);
    store.setSetting('substantiveProcessedTotal', 3);
    const incoming = event(store, 'Active message');
    const action = beginAction(store, 'act-in-flight', 'qq_main__send_group_msg', { group_id: 100, message: 'hi' }, [incoming.id]);
    store.finishAction(action.action.id, 'unknown', { reason: 'timeout' });
    await runtime.tick();

    assert.equal(runtime.inspectTasks().thought.active, true);
    assert.equal(runtime.inspectTasks().review.active, true);

    // Cancel ONLY thought -> review keeps running, no thought_error, no retryAfter, unknown action preserved.
    assert.deepEqual(runtime.cancelTask('thought'), { target: 'thought', cancelled: true });
    await flush();
    assert.equal(thoughtCancels, 1);
    assert.equal(brainAborts, 0);
    assert.equal(reviewAborts, 0);
    assert.equal(runtime.inspectTasks().thought.active, false);
    assert.equal(runtime.inspectTasks().review.active, true);
    assert.equal(runtime.inspectTasks().retryAfter, null);
    assert.ok(store.logs().some(log => log.kind === 'thought_interrupted'));
    assert.ok(!store.logs().some(log => log.kind === 'thought_error'));
    assert.equal(store.actionById(action.action.id)?.status, 'unknown');
    assert.equal(store.event(incoming.id)?.status, 'pending');

    // Now cancel ONLY review.
    assert.deepEqual(runtime.cancelTask('review'), { target: 'review', cancelled: true });
    await flush();
    assert.equal(reviewAborts, 1);
    assert.equal(runtime.inspectTasks().review.active, false);
    assert.ok(store.logs().some(log => log.kind === 'review_stopped'));
  } finally {
    await runtime.stop();
    store.close();
  }
});

test('LifeRuntime.cancelTask cancels active compaction and concurrent thought independently on PiBrain', async () => {
  const isSummary = (messages: Message[]) =>
    messages.at(-1)?.role === 'user'
    && typeof messages.at(-1)?.content === 'string'
    && (messages.at(-1)!.content as string).startsWith('Internal working context consolidation:');

  const makeIdleBrain = async () => {
    const f = fixture();
    f.cfg.life.freeTime.enabled = false;
    f.cfg.compaction.idleAfterMs = 0;
    f.cfg.limits.debounceMs = 0;
    f.cfg.limits.maxDelayMs = 0;
    f.cfg.apps.qq_main!.tools = { allow: ['send_group_msg', 'send_private_msg', 'set_group_reaction', 'group_poke', 'get_msg', 'get_group_member_info'], deny: [] };
    f.cfg.apps.gallery!.enabled = false;
    f.restart();
    f.cfg.limits.outputReserveTokens = 4096;
    const fixed = textTokens(f.brain.agent.state.systemPrompt) + estimateTokens(f.tools.current().map(toToolDeclaration));
    f.cfg.limits.contextTokens = f.cfg.limits.outputReserveTokens + f.cfg.limits.contextSafetyTokens + Math.ceil((fixed + 700) / 0.7);
    f.cfg.compaction.keepRecentTokens = 200;
    f.cfg.compaction.summaryMaxTokens = 512;
    f.cfg.compaction.retries = 0;

    event(f.store, 'Initial long message');
    f.faux.setResponses([answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg(`${'old working fact '.repeat(600)}Judgment anchor.`) }))]);
    await f.brain.run(f.store.claim(20)!);
    event(f.store, 'Second short message', 200);
    f.faux.setResponses([answer('Short reply')]);
    await f.brain.run(f.store.claim(20)!);
    f.cfg.limits.contextTokens += 600;
    f.cfg.compaction.idleRatio = 0.75;
    return f;
  };

  // Case 1: cancelTask('compaction') stops only active compaction; concurrent thought finishes cleanly.
  const f1 = await makeIdleBrain();
  const rt1 = new LifeRuntime(f1.cfg, f1.store, f1.brain);
  const compEntered1 = deferred();
  const compRelease1 = deferred();
  const thoughtEntered1 = deferred();
  const thoughtRelease1 = deferred();
  let compAborted1 = false;
  let thoughtAborted1 = false;
  try {
    assert.equal(f1.brain.cancelCompaction(), false);
    f1.faux.setResponses([
      async (context, options) => {
        assert.ok(isSummary(context.messages));
        options?.signal?.addEventListener('abort', () => { compAborted1 = true; compRelease1.resolve(); }, { once: true });
        compEntered1.resolve();
        await compRelease1.promise;
        return answer('Cancelled compaction summary');
      },
      async (context, options) => {
        assert.ok(!isSummary(context.messages));
        options?.signal?.addEventListener('abort', () => { thoughtAborted1 = true; thoughtRelease1.resolve(); }, { once: true });
        thoughtEntered1.resolve();
        await thoughtRelease1.promise;
        return answer('Thought survives compaction cancel');
      },
    ]);
    rt1.start();
    await compEntered1.promise;
    const msg1 = event(f1.store, 'Concurrent thought while compacting');
    await rt1.tick();
    await thoughtEntered1.promise;

    assert.equal(rt1.inspectTasks().compaction.active, true);
    assert.equal(rt1.inspectTasks().thought.active, true);
    assert.deepEqual(rt1.cancelTask('compaction'), { target: 'compaction', cancelled: true });
    // Duplicate cancellation returns false and does not clobber task_cancelled status.
    assert.deepEqual(rt1.cancelTask('compaction'), { target: 'compaction', cancelled: false });
    await flush();
    assert.equal(compAborted1, true);
    assert.equal(thoughtAborted1, false);
    assert.equal(rt1.inspectTasks().thought.active, true);

    thoughtRelease1.resolve();
    await rt1.idle();
    assert.equal(rt1.inspectTasks().compaction.active, false);
    assert.equal(rt1.inspectTasks().thought.active, false);
    assert.equal(f1.store.event(msg1.id)?.status, 'processed');
    assert.ok(f1.store.logs(100).some(log => log.kind === 'consolidation_stopped' && (log.data as any).reason === 'task_cancelled'));
    assert.ok(!f1.store.logs(100).some(log => log.kind === 'thought_interrupted'));
  } finally {
    compRelease1.resolve();
    thoughtRelease1.resolve();
    await rt1.stop();
    f1.store.close();
  }

  // Case 2: cancelTask('thought') stops only active thought; concurrent compaction finishes cleanly.
  const f2 = await makeIdleBrain();
  const rt2 = new LifeRuntime(f2.cfg, f2.store, f2.brain);
  const compEntered2 = deferred();
  const compRelease2 = deferred();
  const thoughtEntered2 = deferred();
  const thoughtRelease2 = deferred();
  let compAborted2 = false;
  let thoughtAborted2 = false;
  try {
    f2.faux.setResponses([
      async (context, options) => {
        assert.ok(isSummary(context.messages));
        options?.signal?.addEventListener('abort', () => { compAborted2 = true; compRelease2.resolve(); }, { once: true });
        compEntered2.resolve();
        await compRelease2.promise;
        return answer('Compaction survives thought cancel');
      },
      async (context, options) => {
        assert.ok(!isSummary(context.messages));
        options?.signal?.addEventListener('abort', () => { thoughtAborted2 = true; thoughtRelease2.resolve(); }, { once: true });
        thoughtEntered2.resolve();
        await thoughtRelease2.promise;
        return answer('Cancelled thought');
      },
    ]);
    rt2.start();
    await compEntered2.promise;
    const msg2 = event(f2.store, 'Thought to cancel while compacting');
    await rt2.tick();
    await thoughtEntered2.promise;

    assert.deepEqual(rt2.cancelTask('thought'), { target: 'thought', cancelled: true });
    thoughtRelease2.resolve();
    for (let i = 0; i < 20 && rt2.inspectTasks().thought.active; i++) await flush();
    assert.equal(thoughtAborted2, true);
    assert.equal(compAborted2, false);
    assert.equal(rt2.inspectTasks().thought.active, false);
    assert.equal(rt2.inspectTasks().compaction.active, true);
    assert.equal(f2.store.event(msg2.id)?.status, 'pending');

    compRelease2.resolve();
    await rt2.idle();
    assert.equal(rt2.inspectTasks().compaction.active, false);
    assert.ok(f2.store.logs(100).some(log => log.kind === 'thought_interrupted' && (log.data as any).reason === 'task_cancelled'));
    assert.ok(!f2.store.logs(100).some(log => log.kind === 'consolidation_stopped'));
    assert.match(JSON.stringify(f2.brain.agent.state.messages), /Compaction survives thought cancel/);
  } finally {
    compRelease2.resolve();
    thoughtRelease2.resolve();
    await rt2.stop();
    f2.store.close();
  }
});

test('inspectHealth includes optional app instance health, emits warnings, and marks ok:false when an essential app fails', () => {
  const cfg = config();
  cfg.database = ':memory:';
  const store = new Store(':memory:');
  try {
    // Backward compatibility: no options.apps -> report.apps is undefined.
    const legacy = inspectHealth(cfg, store);
    assert.equal(legacy.ok, true);
    assert.equal(legacy.apps, undefined);

    // Non-essential failed app, restartRequired app, and job failures produce warnings while keeping ok: true.
    const nonEssentialApps: HealthAppInstanceSummary[] = [
      { instanceId: 'gallery', appId: 'gallery', state: 'running', reload: 'hot', restartRequired: false, essential: false, failures: 0, error: null },
      { instanceId: 'bilibili', appId: 'bilibili', state: 'failed', reload: 'hot', restartRequired: false, essential: false, failures: 3, error: 'HTTP 412' },
      { instanceId: 'discord_main', appId: 'discord', state: 'running', reload: 'restart', restartRequired: true, essential: true, failures: 0, error: null },
      { instanceId: 'music', appId: 'music', state: 'disabled', reload: 'hot', restartRequired: false, essential: false },
    ];
    const warnReport = inspectHealth(cfg, store, { apps: nonEssentialApps });
    assert.equal(warnReport.ok, true);
    assert.ok(warnReport.apps);
    assert.equal(warnReport.apps.total, 4);
    assert.equal(warnReport.apps.running, 2);
    assert.equal(warnReport.apps.failed, 1);
    assert.equal(warnReport.apps.restartRequired, 1);
    assert.equal(warnReport.apps.items.length, 4);
    assert.ok(warnReport.warnings.some(msg => msg.includes('bilibili') && msg.includes('failed') && msg.includes('HTTP 412')));
    assert.ok(warnReport.warnings.some(msg => msg.includes('discord_main') && msg.includes('restart')));
    assert.ok(warnReport.warnings.some(msg => msg.includes('bilibili') && msg.includes('3 background job failure')));

    // Essential failed app marks report.ok === false.
    const essentialFailure: HealthAppInstanceSummary[] = [
      { instanceId: 'discord_main', appId: 'discord', state: 'failed', reload: 'restart', restartRequired: false, essential: true, error: 'Invalid token' },
    ];
    const failedReport = inspectHealth(cfg, store, { apps: essentialFailure });
    assert.equal(failedReport.ok, false);
    assert.equal(failedReport.apps?.failed, 1);
    assert.ok(failedReport.warnings.some(msg => msg.includes('[essential]') && msg.includes('Invalid token')));
  } finally {
    store.close();
  }
});

test('ControlServer handles tasks, tasks list, tasks cancel, and health with appJobs/appHealth callbacks (online and offline)', async () => {
  assert.ok(controlCommands.includes('tasks'));

  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-kernel-ctl-'));
  const cfg = config();
  cfg.database = join(dir, 'life.sqlite');
  cfg.socket = join(dir, 'control.sock');
  cfg.compaction.idleAfterMs = 60_000;

  const store = new Store(cfg.database);
  let rejectThought!: (error: Error) => void;
  let aborts = 0;
  const brain: Brain = {
    streaming: true,
    thought: thought(),
    run: () => new Promise<void>((_resolve, reject) => {
      rejectThought = reject;
    }),
    review: async () => {},
    steer: async () => false,
    consolidate: async () => {},
    cancelCompaction: () => false,
    cancelThought: () => { aborts++; rejectThought?.(new Error('Cancelled via control')); },
    abort: () => { aborts++; rejectThought?.(new Error('Cancelled via control')); },
  };
  const runtime = new LifeRuntime(cfg, store, brain);

  const jobs: KernelAppJobSummary[] = [
    { instanceId: 'xhs', appId: 'xiaohongshu', kind: 'every', label: 'home-feed', running: false, runs: 4, failures: 0 },
  ];
  const appHealthList: HealthAppInstanceSummary[] = [
    { instanceId: 'tg_main', appId: 'telegram', state: 'failed', reload: 'restart', restartRequired: false, essential: true, error: '401 Unauthorized' },
  ];

  const server = await serveControl(
    cfg.socket,
    request => handleControl(store, request, runtime, undefined, {
      config: cfg,
      appJobs: () => jobs,
      appHealth: () => appHealthList,
    }),
  );

  try {
    event(store, 'Run a thought');
    runtime.start();
    await flush();

    // `tasks` and `tasks list` over control socket merge appJobs.
    const liveTasks = await callControl(cfg.socket, { args: ['tasks'] }) as KernelTaskSnapshot;
    const listedTasks = await callControl(cfg.socket, { args: ['tasks', 'list'] }) as KernelTaskSnapshot;
    assert.equal(liveTasks.running, true);
    assert.equal(liveTasks.thought.active, true);
    assert.deepEqual(liveTasks.appJobs, jobs);
    assert.deepEqual(listedTasks.appJobs, jobs);

    // `tasks cancel thought` aborts active thought cleanly over control socket.
    const cancelled = await callControl(cfg.socket, { args: ['tasks', 'cancel', 'thought'] }) as { target: string; cancelled: boolean };
    assert.deepEqual(cancelled, { target: 'thought', cancelled: true });
    await runtime.idle();
    assert.equal(aborts, 1);

    // Invalid tasks subcommands/targets throw usage errors.
    await assert.rejects(() => callControl(cfg.socket, { args: ['tasks', 'cancel', 'unknown'] }), /Usage: tasks cancel/);
    await assert.rejects(() => callControl(cfg.socket, { args: ['tasks', 'bogus'] }), /Usage: tasks/);

    // `health` passes appHealth into inspectHealth.
    const health = await callControl(cfg.socket, { args: ['health'] }) as HealthReport;
    assert.equal(health.ok, false);
    assert.equal(health.apps?.total, 1);
    assert.equal(health.apps?.failed, 1);
    assert.ok(health.warnings.some(msg => msg.includes('tg_main') && msg.includes('401 Unauthorized')));
  } finally {
    await runtime.stop();
    server.closeClients();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }

  // Offline `requestControl`: `tasks` returns minimal offline snapshot; `tasks cancel` requires running daemon.
  try {
    const offlineTasks = await requestControl(cfg, { args: ['tasks'] }) as KernelTaskSnapshot;
    assert.equal(offlineTasks.running, false);
    assert.equal(offlineTasks.thought.active, false);
    assert.equal(offlineTasks.review.active, false);
    assert.equal(offlineTasks.compaction.active, false);
    assert.deepEqual(offlineTasks.appJobs, []);

    await assert.rejects(
      () => requestControl(cfg, { args: ['tasks', 'cancel', 'thought'] }),
      /requires a running daemon/i,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Monitor emits deduplicated embodiment phase transitions, sanitizes activity, and stays compatible with TUI & WebUI', t => {
  const baseNow = Date.parse('2026-12-10T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: baseNow });
  const cfg = config();
  const store = new Store(':memory:', true);
  const monitor = new Monitor(cfg, store, 2000, name => name === cfg.model.apiKeyEnv ? 'top-secret-key' : undefined);
  const packets: DisplayPacket[] = [];
  const tuiModel = new DisplayModel();
  monitor.subscribe(undefined, packet => {
    packets.push(packet);
    tuiModel.apply(packet);
  });

  try {
    // Initial state is idle, with no spurious embodiment item emitted on startup.
    assert.equal(monitor.currentEmbodiment().phase, 'idle');
    assert.equal(monitor.currentEmbodiment().lifeEnabled, true);
    assert.equal(embodimentItems(packets).length, 0);

    // Thought start -> thinking; repeated streaming chunks do NOT spam embodiment items.
    event(store, 'Hello!');
    monitor.startRun('run-1', store.claim(10)!);
    monitor.requestStarted();
    const partial = answer([fauxThinking('hidden'), fauxText('Hi')]);
    monitor.agentEvent({ type: 'message_update', message: partial, assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'a', partial } });
    monitor.agentEvent({ type: 'message_update', message: partial, assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Hi', partial } });
    assert.equal(monitor.currentEmbodiment().phase, 'thinking');
    assert.deepEqual(embodimentItems(packets).map(item => item.embodiment?.phase), ['thinking']);

    // Tool execution -> acting; updates and overlapping tools stay deduplicated; tool end -> thinking; endRun -> idle.
    monitor.agentEvent({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'recall', args: {} });
    monitor.agentEvent({ type: 'tool_execution_update', toolCallId: 't1', toolName: 'recall', args: {}, partialResult: { content: [] } });
    monitor.agentEvent({ type: 'tool_execution_start', toolCallId: 't2', toolName: 'read_event', args: {} });
    assert.equal(monitor.currentEmbodiment().phase, 'acting');
    monitor.agentEvent({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'recall', isError: false, result: { content: [] } });
    assert.equal(monitor.currentEmbodiment().phase, 'acting');
    monitor.agentEvent({ type: 'tool_execution_end', toolCallId: 't2', toolName: 'read_event', isError: false, result: { content: [] } });
    assert.equal(monitor.currentEmbodiment().phase, 'thinking');
    monitor.endRun();
    assert.equal(monitor.currentEmbodiment().phase, 'idle');

    // Memory review trace -> reviewing -> idle.
    store.log('review_started', { runId: 'rev-1' });
    monitor.flush();
    assert.equal(monitor.currentEmbodiment().phase, 'reviewing');
    store.log('review_finished', { runId: 'rev-1', calls: 1 });
    monitor.flush();
    assert.equal(monitor.currentEmbodiment().phase, 'idle');

    // Resting wake -> resting.
    store.schedule('Nap', 'life', Date.now() + 3_600_000, [], true);
    store.setSetting('restingSince', Date.now());
    monitor.flush();
    assert.equal(monitor.currentEmbodiment().phase, 'resting');
    assert.equal(monitor.currentEmbodiment().resting, true);

    // Pause overrides resting -> paused; duplicate pause is deduplicated; resume returns to resting.
    store.setSetting('paused', true);
    monitor.flush();
    store.setSetting('paused', true);
    monitor.flush();
    assert.equal(monitor.currentEmbodiment().phase, 'paused');
    assert.equal(monitor.currentEmbodiment().paused, true);
    store.setSetting('paused', false);
    monitor.flush();
    assert.equal(monitor.currentEmbodiment().phase, 'resting');

    // Explicit embodimentState method deduplicates identical updates and redacts secrets / VT codes.
    const custom = monitor.embodimentState({ phase: 'thinking', activity: 'Drawing \x1b[31mtop-secret-key' });
    assert.equal(custom.phase, 'thinking');
    assert.equal(custom.activity, 'Drawing <REDACTED>');
    assert.equal(monitor.currentEmbodiment().activity, 'Drawing <REDACTED>');
    const beforeDup = embodimentItems(packets).length;
    monitor.embodimentState({ phase: 'thinking', activity: 'Drawing \x1b[31mtop-secret-key' });
    assert.equal(embodimentItems(packets).length, beforeDup);

    // Verify exact phase sequence emitted with zero duplicates.
    const phases: EmbodimentPhase[] = embodimentItems(packets).map(item => item.embodiment!.phase);
    assert.deepEqual(phases, [
      'thinking',
      'acting',
      'thinking',
      'idle',
      'reviewing',
      'idle',
      'resting',
      'paused',
      'resting',
      'thinking',
    ]);

    // Verify payload shape on emitted display items.
    const latest = embodimentItems(packets).at(-1)!;
    assert.equal(latest.kind, 'embodiment');
    assert.equal(latest.type, 'system');
    assert.equal(latest.quiet, true);
    assert.equal(latest.eventData?.phase, 'thinking');
    assert.equal(latest.eventData?.activity, 'Drawing <REDACTED>');
    assert.ok(!JSON.stringify(latest).includes('top-secret-key'));

    // TUI Timeline renders safely with embodiment items folded into quiet system records.
    const timeline = new Timeline(tuiModel);
    const rendered = timeline.render(80);
    assert.ok(rendered.length > 0);
    tuiModel.filter = 'errors';
    assert.ok(!tuiModel.visible().some(item => item.kind === 'embodiment'));
    tuiModel.filter = '';

    // WebUI feed-model treats embodiment items as quiet minor system updates (safe and non-spammy).
    const presented = presentItem(latest);
    assert.equal(presented.category, 'system');
    assert.equal(presented.level, 'minor');
    assert.equal(presented.quiet, true);
    assert.equal(feedItems([latest], { quiet: false }).length, 0);
    assert.equal(feedItems([latest], { compact: true }).length, 0);
    assert.equal(feedItems([latest], { quiet: true }).length, 1);
  } finally {
    monitor.close();
    store.close();
  }
});
