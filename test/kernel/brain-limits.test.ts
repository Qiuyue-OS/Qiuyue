import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { fauxAssistantMessage as answer, fauxToolCall as call, type FauxResponseFactory } from '@earendil-works/pi-ai';
import { ThoughtTimeoutError } from '../../src/attention-health.js';
import { contextIdentity } from '../../src/brain.js';
import { toModelMessages } from '../../src/context.js';
import { ActionNotDispatchedError } from '../../src/platform.js';
import { LifeRuntime } from '../../src/runtime.js';
import { thoughtXrayRuns } from '../../src/webui/public/reply-status.js';
import { event, fixture, chatEvent, textMsg } from '../helpers/runtime.js';

const privateMessage = (f: ReturnType<typeof fixture>) => f.store.receive(chatEvent({
  key: 'question', kind: 'message', at: Date.now(), text: 'Did you find it?', actorId: 7,
  payload: { message_type: 'private', message: textMsg('Did you find it?') },
}, f.store))!;
const send = () => call('chat_main__send_private', { user_id: 7, message: textMsg('Found it') });
const hint = /last step in this thought/gi;

for (const reply of [true, false]) {
  test(`the last request alone gets a runtime hint and the model ${reply ? 'sends' : 'continues looking up'}`, async t => {
    const f = fixture();
    const runtime = new LifeRuntime(f.cfg, f.store, f.brain);
    t.after(async () => { await runtime.stop(); f.store.close(); });
    const source = privateMessage(f);
    const seen: number[] = [];
    const decide: FauxResponseFactory = ({ messages }, _, { callCount }) => {
      const count = JSON.stringify(messages).match(hint)?.length ?? 0;
      seen.push(count);
      // Compare the actual wire request with the same prepared input before the one-call hint.
      const prefix = toModelMessages(f.brain.agent.state.messages);
      assert.equal(JSON.stringify(messages.slice(0, prefix.length)), JSON.stringify(prefix));
      if (count) {
        assert.equal(messages.length, prefix.length + 1);
        assert.match(String(messages.at(-1)?.content), /^<runtime_data>.*last step in this thought.*send.*now.*<\/runtime_data>$/is);
        if (reply) return answer(send());
      }
      return answer(call('recall', { query: 'search ' + callCount }));
    };
    f.faux.setResponses(Array(16).fill(decide));
    runtime.start(); await runtime.idle(); await runtime.tick(); await runtime.idle();
    assert.deepEqual(seen, [...Array(15).fill(0), 1]);
    assert.equal(f.store.event(source.id)?.status, 'processed');
    assert.equal(f.store.pending(), 0);
    assert.deepEqual(f.sent.map(item => item.args.message), reply ? [textMsg('Found it')] : []);
    const logs = f.store.logs(200);
    const traces = logs.filter(log => log.kind === 'thought_xray').reverse();
    const settled = traces.at(-1)?.data as { runId: string; outcome: string };
    assert.equal(settled.outcome, reply ? 'acted' : 'turn_limit');
    const cards = thoughtXrayRuns(traces.map(log => ({ type: 'system', title: log.kind, text: JSON.stringify(log.data) })));
    assert.equal(cards[0]?.runId, settled.runId);
    assert.notEqual(cards[0]?.outcome, 'silent');
    const saved = f.store.loadContext(contextIdentity(f.cfg, f.tools))!;
    assert.doesNotMatch(JSON.stringify(saved), hint);
    assert.doesNotMatch(JSON.stringify(f.brain.agent.state.messages), hint);
    assert.ok(saved.messages.some(m => m.role === 'toolResult' && m.toolName === (reply ? 'chat_main__send_private' : 'recall')));
    if (reply) assert.match(JSON.stringify(saved.messages), /Found it.*success/);
    assert.deepEqual(logs.filter(log => log.kind === 'thought_turn_limit').map(log => log.data),
      reply ? [] : [{ runId: settled.runId, owner: 'main', calls: 16, actedChat: false }]);
  });
}

test('a blocked repeat on the last call ends silently and folds the earlier lookup', async t => {
  const f = fixture(); t.after(() => f.store.close());
  f.cfg.limits.maxTurnsPerRun = 2;
  privateMessage(f);
  const lookup = () => answer(call('recall', { query: 'same search' }));
  f.faux.setResponses([lookup(), lookup()]);
  await f.brain.run(f.store.claim(1)!);
  assert.equal(f.faux.state.callCount, 2);
  const logs = f.store.logs(100);
  assert.equal((logs.find(log => log.kind === 'thought_xray')!.data as { outcome: string }).outcome, 'silent');
  assert.ok(!logs.some(log => log.kind === 'thought_turn_limit'));
  assert.doesNotMatch(JSON.stringify(f.store.loadContext(contextIdentity(f.cfg, f.tools))!.messages), /same search/);
});

for (const mixed of [true, false]) {
  test(`a final ${mixed ? 'lookup beside a send' : 'failed send'} still needs another call`, async t => {
    const f = fixture(mixed ? undefined : { execute: async () => { throw new ActionNotDispatchedError('Offline'); } });
    t.after(() => f.store.close());
    f.cfg.limits.maxTurnsPerRun = 1;
    privateMessage(f);
    f.faux.setResponses([answer(mixed ? [call('recall', { query: 'search' }), send()] : send())]);
    await f.brain.run(f.store.claim(1)!);
    assert.deepEqual(f.store.actions().map(a => a.status), [mixed ? 'success' : 'failed']);
    const logs = f.store.logs(100);
    const settled = logs.find(log => log.kind === 'thought_xray')!.data as { runId: string; outcome: string };
    assert.equal(settled.outcome, mixed ? 'acted' : 'error');
    assert.deepEqual(logs.filter(log => log.kind === 'thought_turn_limit').map(log => log.data),
      [{ runId: settled.runId, owner: 'main', calls: 1, actedChat: mixed }]);
  });
}

for (const calls of [1, 2]) {
  test(`a capped thought keeps its send when ${calls === 1 ? 'steering is queued' : 'a later lookup needs another call'}`, async t => {
    const f = fixture(); t.after(() => f.store.close());
    f.cfg.limits.maxTurnsPerRun = calls;
    privateMessage(f);
    f.faux.setResponses([
      async () => {
        event(f.store, 'Another conversation', 200);
        assert.ok(await f.brain.steer(f.store.claim(1)!));
        return answer(send());
      },
      () => answer(call('recall', { query: 'elsewhere' })),
    ]);
    await f.brain.run(f.store.claim(1)!);
    const logs = f.store.logs(100);
    const settled = logs.find(log => log.kind === 'thought_xray')!.data as { runId: string; outcome: string };
    assert.equal(settled.outcome, 'acted');
    assert.deepEqual(logs.filter(log => log.kind === 'thought_turn_limit').map(log => log.data),
      [{ runId: settled.runId, owner: 'main', calls, actedChat: true }]);
    assert.match(JSON.stringify(f.brain.agent.state.messages), /Found it.*success/);
  });
}

for (const [spare, history] of [[0, false], [5, false], [20, false], [0, true]] as const) {
  test(`with ${spare} tokens spare${history ? ' and earlier history' : ''} the last request is byte-identical to the uncapped request`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = fixture(); t.after(() => f.store.close());
    if (history) {
      event(f.store, 'Earlier observation');
      f.faux.setResponses([answer('Earlier note')]);
      await f.brain.run(f.store.claim(1)!);
    }
    const source = privateMessage(f);
    f.cfg.limits.maxTurnsPerRun = null;
    let uncapped = '';
    const capture: FauxResponseFactory = ({ messages }) => {
      uncapped = JSON.stringify(messages);
      f.brain.cancelThought();
      return answer('');
    };
    // Measure this fixture, then replay the same observation under the tighter budget.
    const measure = async () => {
      f.faux.setResponses([capture]);
      await assert.rejects(f.brain.run(f.store.claim(1)!));
      f.store.releaseClaims();
      return f.store.logs(100).find(log => log.kind === 'context_budget')!.data as { inputBudget: number; tokens: number };
    };
    const initial = await measure();
    f.cfg.limits.contextSafetyTokens += initial.inputBudget - initial.tokens - spare;
    const tight = await measure();
    assert.equal(tight.inputBudget - tight.tokens, spare);
    if (history) assert.match(uncapped, /Earlier observation.*Earlier note/);
    f.cfg.limits.maxTurnsPerRun = 1;
    f.faux.setResponses([({ messages }) => {
      assert.equal(JSON.stringify(messages), uncapped);
      return answer('Done');
    }]);
    await f.brain.run(f.store.claim(1)!);
    assert.equal(f.faux.state.callCount, history ? 4 : 3);
    assert.equal(f.store.event(source.id)?.status, 'processed');
  });
}

test('one call and unlimited calls share a byte-identical prefix and a voluntary stop stays silent', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture(); t.after(() => f.store.close());
  privateMessage(f);
  let prefix = '';
  f.cfg.limits.maxTurnsPerRun = null;
  f.faux.setResponses([({ messages }) => {
    prefix = JSON.stringify(messages);
    f.brain.cancelThought();
    return answer('');
  }]);
  await assert.rejects(f.brain.run(f.store.claim(1)!));
  assert.doesNotMatch(prefix, hint);
  f.store.releaseClaims();
  f.cfg.limits.maxTurnsPerRun = 1;
  f.faux.setResponses([({ messages }) => {
    assert.equal(JSON.stringify(messages.slice(0, -1)), prefix);
    assert.equal(JSON.stringify(messages).match(hint)?.length, 1);
    return answer('I will just listen.');
  }]);
  await f.brain.run(f.store.claim(1)!);
  const logs = f.store.logs(100);
  assert.equal((logs.find(log => log.kind === 'thought_xray')!.data as { outcome: string }).outcome, 'silent');
  assert.ok(!logs.some(log => log.kind === 'thought_turn_limit'));
});

test('a capped review records the limit without a send hint or a completed review', async t => {
  const f = fixture(); t.after(() => f.store.close());
  f.cfg.limits.maxTurnsPerRun = 1;
  const review = f.store.receive({ key: 'review', kind: 'memory_maintenance', at: Date.now(), text: 'Review', payload: {} }, true)!;
  f.reviewFaux.setResponses([({ messages }) => {
    assert.doesNotMatch(JSON.stringify(messages), hint);
    return answer(call('recall', { query: 'history' }));
  }]);
  await assert.rejects(f.reviewer.review({ batchId: 'review', events: [review] }), /complete decision/);
  const logs = f.store.logs(100);
  const { runId } = logs.find(log => log.kind === 'review_started')!.data as { runId: string };
  assert.deepEqual(logs.filter(log => log.kind === 'thought_turn_limit').map(log => log.data),
    [{ runId, owner: 'review', calls: 1, actedChat: false }]);
});

function timed(t: TestContext, f = fixture()) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.cfg.limits.runTimeoutMs = 50;
  const runtime = new LifeRuntime(f.cfg, f.store, f.brain, f.reviewer);
  t.after(async () => { await runtime.stop(); f.store.close(); });
  let cancelled: boolean | undefined;
  const expire: FauxResponseFactory = (_, options) => {
    t.mock.timers.tick(50);
    cancelled = options?.signal?.aborted === true;
    return answer('Too late');
  };
  const run = t.mock.method(f.brain, 'run');
  const review = t.mock.method(f.reviewer, 'review');
  const timeout = async (reviewing = false) => {
    runtime.start(); await runtime.idle();
    const result = (reviewing ? review : run).mock.calls[0]!.result!;
    await assert.rejects(result, error => error instanceof ThoughtTimeoutError && error.timeoutMs === 50);
    if (cancelled !== undefined) assert.ok(cancelled);
  };
  return { f, expire, timeout };
}

test('timeout after a send keeps its receipt and releases only the later observation', async t => {
  const { f, expire, timeout } = timed(t);
  const first = privateMessage(f);
  f.faux.setResponses([
    async () => {
      event(f.store, 'A later observation', 200, 'later');
      assert.ok(await f.brain.steer(f.store.claim(1)!));
      return answer(send());
    },
    expire,
  ]);
  await timeout();
  assert.equal(f.store.event(first.id)?.status, 'processed');
  assert.equal(f.store.pending(), 1);
  assert.doesNotMatch(JSON.stringify(f.brain.agent.state.messages), /A later observation|Too late/);
  f.restart();
  const next = f.store.claim(10)!;
  assert.deepEqual(next.events.map(e => e.key), ['later']);
  f.faux.setResponses([({ messages }) => {
    assert.match(JSON.stringify(messages), /Found it.*success.*A later observation/);
    return answer('All caught up');
  }]);
  await f.brain.run(next);
  assert.deepEqual(f.sent.map(item => item.args.message), [textMsg('Found it')]);
  assert.equal(f.store.pending(), 0);
});

test('timeout in the first model call rolls the whole thought back', async t => {
  const { f, expire, timeout } = timed(t);
  const source = privateMessage(f);
  f.faux.setResponses([expire]);
  await timeout();
  assert.equal(f.store.event(source.id)?.status, 'pending');
  assert.doesNotMatch(JSON.stringify(f.brain.agent.state.messages), /Did you find it|Too late/);
  assert.ok(!f.store.logs().some(log => log.kind === 'thought_turns_kept'));
});

test('timeout in an unfinished lookup does not commit its observation', async t => {
  const { f, timeout } = timed(t, fixture({ execute: async (_kind, _args, signal) => {
    t.mock.timers.tick(50);
    signal!.throwIfAborted();
  } }));
  const source = privateMessage(f);
  f.faux.setResponses([answer(call('chat_main__get_message', { message_id: -42 }))]);
  await timeout();
  assert.equal(f.store.event(source.id)?.status, 'pending');
  assert.ok(f.brain.agent.state.messages.every(m => m.role === 'system'));
});

test('timeout in a dispatched send keeps an unknown receipt and prevents a second dispatch', async t => {
  let attempts = 0;
  const { f, timeout } = timed(t, fixture({ execute: async (_kind, _args, signal) => {
    attempts++;
    t.mock.timers.tick(50);
    signal!.throwIfAborted();
    return { message_id: 2 };
  } }));
  const source = privateMessage(f);
  f.faux.setResponses([answer([send(), call('chat_main__send_private', { user_id: 7, message: textMsg('Never dispatched') })])]);
  await timeout();
  assert.equal(f.store.event(source.id)?.status, 'processed');
  assert.deepEqual(f.store.actions().map(a => a.status), ['unknown']);
  assert.match(JSON.stringify(f.brain.agent.state.messages), /Found it.*unknown/);
  assert.doesNotMatch(JSON.stringify(f.brain.agent.state.messages), /Never dispatched/);
  f.restart();
  event(f.store, 'Check the earlier send');
  f.faux.setResponses([answer(send()), answer('Check delivery first')]);
  await f.brain.run(f.store.claim(1)!);
  assert.equal(attempts, 1);
  assert.deepEqual(f.store.actions().map(a => a.status), ['unknown']);
});

test('review timeout keeps the consumed chat page and saved memory', async t => {
  const { f, expire, timeout } = timed(t);
  f.cfg.memory.reflectionEveryEvents = 1;
  const source = event(f.store, 'A discussion of birds');
  f.store.acknowledge(f.store.claim(1)!.batchId);
  const conversation = source.source!.conversation!;
  f.reviewFaux.setResponses([
    answer(call('read_chat_record', { conversation })),
    answer(call('remember', { kind: 'experience', title: 'Birds', content: 'Heard about birds', importance: 6, sources: [source.id] })),
    expire,
  ]);
  await timeout(true);
  assert.ok(f.store.reviewMark(conversation) > source.at);
  assert.equal(f.store.search('birds').length, 1);
  assert.equal(f.store.setting('reflectionWatermark', 0), 0);
});
