import assert from 'node:assert/strict';
import test from 'node:test';
import { fauxAssistantMessage as answer, fauxToolCall as call } from '@earendil-works/pi-ai';
import { ThoughtTimeoutError } from '../../src/attention-health.js';
import type { BrainRun } from '../../src/brain-run.js';
import { event, fixture } from '../helpers/runtime.js';

test('one brain starts clean thoughts and a review across failure, preemption and timeout', async t => {
  const { brain, cfg, faux, store } = fixture();
  t.after(() => store.close());
  cfg.limits.maxTurnsPerRun = 2;
  const runs: BrainRun[] = [];
  brain.agent.subscribe(notice => {
    if (notice.type !== 'message_start' || notice.message.role !== 'observation') return;
    const run = brain['active'];
    assert.ok(run, 'Pi must have a run for this observation');
    runs.push(run);
    assert.equal(run.thought, brain.thought);
    assert.deepEqual([...run.seen], [notice.message.batchId]);
    assert.deepEqual([...run.thought.triggers], notice.message.eventIds);
    assert.equal(run.controller.signal.aborted, false);
    assert.equal(run.requests.turns, 0);
    assert.equal(run.completed, undefined);
    assert.equal(run.lastAssistant, undefined);
    assert.deepEqual(run.pendingRequest, []);
    assert.equal(run.lookupCalls.size, 0);
    assert.equal(run.loops.noopCalls.size, 0);
    assert.equal(run.preempted, false);
    assert.equal(run.stale.size, 0);
  });

  const lookup = () => answer(call('recall', { query: 'same lookup' }));
  event(store, 'First');
  faux.setResponses([lookup(), answer('Done')]);
  await brain.run(store.claim(1)!);

  event(store, 'Interrupted by failure');
  faux.setResponses([lookup(), answer('', { stopReason: 'error', errorMessage: 'Transport failed' })]);
  await assert.rejects(brain.run(store.claim(1)!), /Transport failed/);

  event(store, 'Waiting for an answer');
  faux.setResponses([async () => {
    event(store, 'Correction');
    const correction = store.claim(1)!;
    correction.events[0]!.source!.addressed = true;
    assert.equal(await brain.steer(correction), false);
    return answer('Stale');
  }]);
  await brain.run(store.claim(1)!);
  store.releaseClaims();

  faux.setResponses([lookup(), () => {
    brain.cancelThought({ timeoutMs: 50 });
    return answer('Too late');
  }]);
  await assert.rejects(brain.run(store.claim(1)!), ThoughtTimeoutError);
  assert.equal(store.pending(), 0);

  // Exercise both entry points on the very same instance so a different reset list cannot hide behind a separate reviewer.
  const review = store.receive({ key: 'review', kind: 'memory_maintenance', at: Date.now(), text: 'Review', payload: {} }, true)!;
  faux.setResponses([lookup(), answer('Reviewed')]);
  await brain.review({ events: [review], batchId: 'review' });
  assert.equal(brain.thought.reviewing, true);
  assert.equal(brain.thought.recallBudget, undefined);

  const last = event(store, 'Last');
  faux.setResponses([lookup(), answer('Finished')]);
  await brain.run(store.claim(1)!);
  assert.equal(brain['active'], undefined);
  assert.equal(brain.thought.reviewing, undefined);
  assert.deepEqual([...brain.thought.triggers], [last.id]);
  assert.equal(new Set(runs).size, 6);
  assert.equal(new Set(runs.map(run => run.requests)).size, 6);
  assert.deepEqual(runs.map(run => run.requests.turns), [2, 2, 1, 2, 2, 2]);
  assert.deepEqual(runs.map(run => run.completed?.turns), [2, 1, undefined, 1, 2, 2]);
  assert.equal(runs[2]!.preempted, true);
  assert.ok(runs[3]!.timeoutError instanceof ThoughtTimeoutError);
  assert.equal(store.logs(200).filter(log => log.kind === 'thought_turns_kept').length, 2);
});

test('a reviewer discards the completed checkpoint and unresolved reads before the next review', async t => {
  const { reviewer, reviewFaux, store } = fixture();
  t.after(() => store.close());
  const review = (key: string) => reviewer.review({
    batchId: key,
    events: [store.receive({ key, kind: 'memory_maintenance', at: Date.now(), text: 'Review', payload: {} }, true)!],
  });
  reviewFaux.setResponses([answer(call('read_event', { id: 'missing' })), answer('Stopped')]);
  await assert.rejects(review('first'), /Unresolved review lookups: read_event/);
  reviewFaux.setResponses([() => {
    const run = reviewer['active'];
    assert.ok(run, 'a review must have its own run');
    assert.equal(run.completed, undefined);
    return answer('Done');
  }]);
  await review('second');
  assert.equal(reviewer['active'], undefined);
  assert.equal((store.logs(100).find(log => log.kind === 'review_finished')!.data as { calls: number }).calls, 1);
});
