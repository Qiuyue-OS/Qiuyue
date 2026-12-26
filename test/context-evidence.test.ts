import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage as answer, fauxToolCall as call } from '@earendil-works/pi-ai';
import { estimatedContextTokens } from '../src/context.js';
import { parseRuntimeMessage } from '../src/runtime-context.js';
import { Store, eventRef } from '../src/store.js';
import { ChatRecord } from '../src/record.js';
import { recordClock } from '../src/record-format.js';
import { deferred, event, fixture, qqEvent, textMsg } from './helpers.js';

const marker = 'Rehearse the Tuesday bridge';
const decide = () => answer([
  call('set_activity', { activity: marker }),
  call('schedule_activity', { kind: 'life', title: marker, at: new Date(Date.now() + 86_400_000).toISOString() }),
  call('update_pursuit', { title: marker, progress: 'Started', fictional: false }),
]);
const evidence = (store: Store, id: string) => store.writeMemory({
  kind: 'experience', title: 'Reminder', content: 'Tuesday bridge', importance: 6, sources: [id],
}, false);
function dependsOn(store: Store, root: string, expected: boolean) {
  const plan = store.forgetPlan(root);
  for (const id of ['state:activity', store.wakes()[0]!.id, store.pursuits()[0]!.id]) {
    assert.equal(plan.includes(id), expected, `dependency on ${root} for ${id}`);
  }
}
async function verifyReopen(path: string) {
  const store = new Store(path, true);
  try {
    const f = fixture(undefined, store);
    event(store, 'After reopening');
    f.faux.setResponses([context => {
      assert.ok(!JSON.stringify(context.messages).includes(marker));
      return answer('Quiet');
    }]);
    await f.brain.run(store.claim(10)!);
  } finally { store.close(); }
}

for (const mode of ['overflow', 'idle', 'foreground', 'background', 'seed'] as const) {
  test(`${mode} replacement contributes evidence to the first thought that sees it`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'presentation-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'life.sqlite');
    const store = new Store(path, true);
    const f = fixture(undefined, store);
    const finish = deferred();
    let background: Promise<void> | undefined;
    try {
      f.cfg.compaction.keepRecentTokens = 200;
      f.cfg.compaction.summaryMaxTokens = 350;
      f.cfg.limits.outputReserveTokens = 4096;
      f.cfg.limits.contextTokens = 200_000;
      const older: string[] = [];
      for (let i = 0; i < (mode === 'seed' ? 1 : 3); i++) {
        older.push(event(store, ('History ' + i + ' ').repeat(mode === 'seed' ? 1 : 480)).id);
        f.faux.setResponses([mode === 'seed'
          ? answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('Noted') }))
          : answer('Earlier ' + i)]);
        await f.brain.run(store.claim(10)!);
      }
      const source = evidence(store, older[0]!);
      if (mode === 'seed') {
        f.cfg.persona = 'Changed persona';
        f.restart();
      }
      if (mode === 'idle' || mode === 'background' || mode === 'foreground') {
        const size = estimatedContextTokens(f.brain.agent.state.messages);
        f.cfg.limits.contextTokens = f.cfg.limits.outputReserveTokens + f.cfg.limits.contextSafetyTokens
          + (mode === 'foreground' ? size - 100 : Math.ceil(size / 0.85));
        f.cfg.compaction.idleRatio = 0.75;
      }
      if (mode === 'idle') {
        f.faux.setResponses([answer('Short summary')]);
        await f.brain.consolidate();
        f.restart(); // the replacement has been saved but never shown to a deciding model
      }
      if (mode === 'background') {
        const started = deferred();
        f.faux.setResponses([
          async () => { started.resolve(); await finish.promise; return answer('Short summary'); },
          async () => { finish.resolve(); await background; return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('Concurrent reply') })); },
        ]);
        background = f.brain.consolidate();
        await started.promise;
        event(store, 'Concurrent message');
        await f.brain.run(store.claim(10)!);
        assert.ok(!store.actions()[0]!.sources.includes(older[0]!), 'a summary in flight is not evidence');
      }
      event(store, mode === 'foreground' ? 'Latest '.repeat(300) : 'Latest');
      f.faux.setResponses([
        ...(mode === 'overflow' ? [answer('', { stopReason: 'error', errorMessage: 'prompt is too long: 213462 tokens > 200000 maximum' })] : []),
        ...(['foreground', 'overflow'].includes(mode) ? [answer('Short summary')] : []),
        context => {
          const events = context.messages.flatMap(m => (parseRuntimeMessage(m)?.recentEvents ?? []) as { id: string }[]);
          assert.deepEqual(events.map(item => item.id), mode === 'seed' ? [] : mode === 'idle' || mode === 'background' ? older.slice(0, 2) : older);
          assert.ok(JSON.stringify(context.messages).includes('History 0'));
          return decide();
        }, answer('Done'),
      ]);
      await f.brain.run(store.claim(10)!);
      if (mode === 'idle' || mode === 'background') dependsOn(store, older[2]!, false);
      dependsOn(store, source.id, true);
      // A new thought still has the cached prefix. It must not acquire its dependencies again.
      f.cfg.limits.contextTokens = 200_000;
      f.restart();
      event(store, 'New independent thought');
      f.faux.setResponses([context => {
        assert.ok(JSON.stringify(context.messages).includes('History 0'));
        return answer(call('schedule_activity', { title: 'Independent plan', kind: 'life', at: new Date(Date.now() + 2 * 86_400_000).toISOString() }));
      }, answer('Done')]);
      await f.brain.run(store.claim(10)!);
      const independent = store.wakes().find(item => item.title === 'Independent plan')!;
      assert.ok(!store.forgetPlan(source.id).includes(independent.id));
      store.forget(source.id);
      assert.equal(store.settings().activity, '');
      assert.deepEqual(store.wakes().map(w => w.id), [independent.id]);
      assert.deepEqual(store.pursuits(), []);
    } finally { finish.resolve(); await background; store.close(); }
    await verifyReopen(path);
  });
}

test('a rejected first presentation cannot contribute an event dropped from the accepted retry', async () => {
  const f = fixture();
  const { store } = f;
  try {
    store.setSetting('lifeEnabled', true);
    f.cfg.compaction.keepRecentTokens = 200;
    f.cfg.compaction.summaryMaxTokens = 350;
    f.cfg.limits.outputReserveTokens = 4096;
    f.cfg.limits.contextTokens = 200_000;
    const older = [];
    for (let i = 0; i < 3; i++) {
      older.push(event(store, ('Reminder ' + i + ' ').repeat(480)));
      f.faux.setResponses([answer('Earlier ' + i)]);
      await f.brain.run(store.claim(10)!);
    }
    const hidden = evidence(store, older[0]!.id);
    f.cfg.compaction.idleRatio = 0.01;
    f.faux.setResponses([answer('First summary')]);
    await f.brain.consolidate();
    const latest = event(store, 'New question');
    f.faux.setResponses([
      context => {
        assert.match(JSON.stringify(context.messages), /Reminder 0/);
        f.cfg.memory.recentEvents = 0;
        return answer('', { stopReason: 'error', errorMessage: 'prompt is too long: 213462 tokens > 200000 maximum' });
      },
      answer('Second summary'),
      context => {
        assert.doesNotMatch(JSON.stringify(context.messages), /Reminder 0/);
        return decide();
      },
      answer('Done'),
    ]);
    await f.brain.run(store.claim(10)!);
    dependsOn(store, hidden.id, false);
    dependsOn(store, latest.id, true);
    store.forget(hidden.id);
    assert.equal(store.settings().activity, marker);
    assert.equal(store.wakes().length, 1);
    assert.equal(store.pursuits().length, 1);
  } finally { store.close(); }
});

for (const mode of ['query', 'person', 'page', 'next-page', 'self', 'receipt', 'receipts'] as const) {
  test(`a ${mode} lookup cites the returned records without reaching excluded rows`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'lookup-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'life.sqlite');
    const store = new Store(path, true);
    const f = fixture(undefined, store);
    try {
      const at = Date.now() - 60_000;
      const say = (index: number, person: number, text: string) => store.receive(qqEvent({
        key: 'msg-' + index, at: at + index * 1000, kind: 'message', actorId: person, groupId: 100, text,
        payload: { message_type: 'group', message: textMsg(text) },
      }, store), true)!;
      const other = say(1, 8, 'Bridge earlier');
      const source = say(2, 7, 'Bridge rehearsal on Tuesday #' + other.id.slice(2, 10));
      const after = say(3, 9, 'Unrelated');
      const memory = evidence(store, source.id);
      const conversation = source.source!.conversation!;
      event(store, 'Warm up the snapshot', 200);
      f.faux.setResponses([answer('Done')]);
      await f.brain.run(store.claim(10)!);
      const own = ['self', 'receipt', 'receipts'].includes(mode);
      const sent = (name: string, id: string) => {
        const item = store.beginAction(name, 'qq_main__send_group_msg', { group_id: 100, message: textMsg(name) }, [id], [], null, conversation);
        store.finishAction(item.action.id, 'success', { message_id: name });
        return item.action.id;
      };
      if (own && mode !== 'receipts') sent('Not selected', other.id);
      const action = own ? sent('Bridge rehearsal on Tuesday', memory.id) : undefined;
      const lookup = mode === 'receipt' ? call('inspect_actions', { id: action! })
        : mode === 'receipts' ? call('inspect_actions', {})
        : call('read_chat_record', {
          conversation, limit: 1,
          ...(mode === 'query' ? { query: 'Bridge' }
            : mode === 'person' ? { person: 'qq:user:7' }
            : mode === 'self' ? { person: 'self', query: 'Tuesday' }
            : { from: new Date(source.at).toISOString() }),
        });
      event(store, 'What day?', 200);
      f.faux.setResponses([
        ...(mode === 'next-page' ? [answer(call('read_chat_record', { conversation, limit: 1, from: new Date(other.at).toISOString() }))] : []),
        answer(lookup),
        context => {
          const result = context.messages.findLast(m => m.role === 'toolResult');
          assert.ok(result?.role === 'toolResult' && !result.isError);
          const body = JSON.stringify(result.content);
          assert.match(body, /Bridge rehearsal on Tuesday/);
          assert.doesNotMatch(body, /Unrelated|Bridge earlier|Not selected/);
          return decide();
        }, answer('Done'),
      ]);
      await f.brain.run(store.claim(10)!);
      dependsOn(store, memory.id, true);
      dependsOn(store, other.id, mode === 'next-page');
      dependsOn(store, after.id, false);
      store.forget(after.id);
      assert.equal(store.settings().activity, marker);
      store.forget(memory.id);
      assert.equal(store.settings().activity, '');
      assert.deepEqual(store.wakes(), []);
      assert.deepEqual(store.pursuits(), []);
    } finally { store.close(); }
    await verifyReopen(path);
  });
}

test('rest backlog cites only retained lines, even when a retained message quotes an omitted short ID', async () => {
  const f = fixture();
  const { store } = f;
  try {
    f.cfg.memory.recentEvents = 0;
    store.setSetting('lifeEnabled', true);
    f.cfg.limits.contextTokens = 40_000;
    f.cfg.limits.outputReserveTokens = 2048;
    const from = Date.now() - 3_600_000;
    const first = event(store, 'OMITTED_MARK');
    const items = [first];
    for (let i = 0; i < 49; i++) items.push(event(store, '茶'.repeat(290)));
    const last = event(store, 'VISIBLE_MARK #' + first.id.slice(2, 10));
    items.push(last);
    store.setAside(items.map(item => item.id));
    const conversation = last.source!.conversation!;
    store.receive({ key: 'rest', at: Date.now(), kind: 'rest_backlog', text: 'While you rested',
      payload: { since: from, until: Date.now(), chats: [{ conversation, from, messages: items.length, notices: 0 }] } });
    f.faux.setResponses([context => {
      assert.match(JSON.stringify(context.messages), /VISIBLE_MARK/);
      assert.doesNotMatch(JSON.stringify(context.messages), /OMITTED_MARK/);
      return decide();
    }, answer('Done')]);
    await f.brain.run(store.claim(10)!);
    dependsOn(store, last.id, true);
    dependsOn(store, first.id, false);
  } finally { store.close(); }
});

test('read_context uses the displayed archive entries, not the thought that happened to checkpoint them', async () => {
  const f = fixture();
  const { store } = f;
  try {
    store.setSetting('lifeEnabled', true);
    f.cfg.memory.recentEvents = 0;
    const src = event(store, 'Bridge rehearsal');
    const unrelated = event(store, 'Unrelated');
    const other = event(store, 'Other lookup');
    store.acknowledge(store.claim(10)!.batchId);
    const remembered = evidence(store, src.id);
    const later = evidence(store, other.id);
    // Idle compactions can archive the new frame with the previous thought's sources.
    const [id] = store.archiveContext([{
      role: 'user', timestamp: Date.now(),
      content: '<runtime_data>\n' + JSON.stringify({
        format: 'snapshot', recentEvents: [{ id: src.id, text: src.text }],
        recalled: [{ id: remembered.id, content: remembered.content }],
        activity: 'x'.repeat(9000),
        impressions: [{ id: later.id, content: other.text }],
      }) + '\n</runtime_data>',
    }], [unrelated.id]);
    const [empty] = store.archiveContext([{ role: 'user', content: 'Other lookup', timestamp: Date.now() }], [other.id]);
    event(store, 'What happened?', 200);
    f.faux.setResponses([
      answer([
        call('read_context', { id: id! }),
        call('read_context', { id: empty!, offset: 9999 }),
        call('read_event', { id: other.id, offset: 9999 }),
        call('read_chat_record', { conversation: other.source!.conversation!, query: 'absent query' }),
      ]),
      context => {
        const results = context.messages.filter(m => m.role === 'toolResult');
        assert.equal(results.length, 4);
        assert.match(JSON.stringify(results), /Bridge rehearsal/);
        assert.doesNotMatch(JSON.stringify(results), /Unrelated|Other lookup/);
        return decide();
      }, answer('Done'),
    ]);
    await f.brain.run(store.claim(10)!);
    dependsOn(store, src.id, true);
    dependsOn(store, remembered.id, true);
    dependsOn(store, unrelated.id, false);
    dependsOn(store, other.id, false);
    dependsOn(store, later.id, false);
    assert.ok(f.brain.thought.sources.has(remembered.id));
  } finally { store.close(); }
});

test('a seeded reply retains its own evidence independently of the conversation around it', async () => {
  const f = fixture();
  const { store } = f;
  try {
    store.setSetting('lifeEnabled', true);
    f.cfg.memory.recentEvents = 1;
    const first = evidence(store, event(store, 'Outside the seeded chat', 201).id);
    const second = evidence(store, event(store, 'A second source', 202).id);
    const unrelated = evidence(store, event(store, 'Not seeded', 203).id);
    const trigger = event(store, 'What did you say?');
    store.acknowledge(store.claim(10)!.batchId);
    for (const [index, memory] of [first, second, unrelated].entries()) {
      const group = index === 2 ? 300 : 100;
      const sent = store.beginAction('prior-' + index, 'qq_main__send_group_msg', {
        group_id: group, message: textMsg('Reply ' + index),
      }, [memory.id], group === 100 ? [trigger.id] : [], null, trigger.source!.conversation!.replace(/100$/, String(group)));
      store.finishAction(sent.action.id, 'success', { message_id: 500 + index });
    }
    event(store, 'New question', 400);
    f.faux.setResponses([context => {
      const seed = context.messages.filter(item => item.role === 'assistant');
      assert.equal(seed.length, 1);
      assert.match(JSON.stringify(seed), /Reply 0/);
      assert.match(JSON.stringify(seed), /Reply 1/);
      assert.doesNotMatch(JSON.stringify(seed), /Reply 2/);
      return decide();
    }, answer('Done')]);
    await f.brain.run(store.claim(10)!);
    dependsOn(store, trigger.id, true);
    dependsOn(store, first.id, true);
    dependsOn(store, second.id, true);
    dependsOn(store, unrelated.id, false);
  } finally { store.close(); }
});

test('a record formatter can hide a duplicate while keeping a captioned send and a different message', () => {
  const store = new Store(':memory:');
  try {
    const echo = event(store, 'Duplicate delivery');
    const actual = event(store, 'Visible row');
    const memory = evidence(store, event(store, 'Elsewhere', 300).id);
    const chat = actual.source!.conversation!;
    const send = store.beginAction('send', 'send', { text: 'Reply' }, [memory.id], [], null, chat);
    store.finishAction(send.action.id, 'success', {});
    const record = new ChatRecord(store, chat, {}, undefined, undefined, [{
      platform: 'qq',
      create: ctx => ({
        heading: () => 'Chat', title: () => 'Chat', legend: () => '',
        render(events, actions) {
          assert.deepEqual(events.map(event => event.id), [echo.id, actual.id]);
          return { lines: [
            `${recordClock(actual.at, ctx.timeZone)} ${eventRef(actual.id)} User: Visible row ${eventRef(echo.id)}`,
            `${recordClock(actions[0]!.createdAt, ctx.timeZone)} me: Reply`,
          ], last: actions[0]!.createdAt };
        },
      }),
    }]);
    const seen = { events: new Set<string>(), actionSources: new Set<string>() };
    record.page(0, 10, seen);
    assert.deepEqual([...seen.events], [actual.id]);
    assert.deepEqual([...seen.actionSources], [memory.id]);
  } finally { store.close(); }
});

test('reading an archived observation and delta follows the actual event and action, ignoring removed items', async () => {
  const f = fixture();
  const { store } = f;
  try {
    store.setSetting('lifeEnabled', true);
    f.cfg.memory.recentEvents = 0;
    const seen = event(store, 'Visible archive');
    const actual = evidence(store, event(store, 'Action source', 201).id);
    const dropped = evidence(store, event(store, 'Removed', 202).id);
    const unrelated = event(store, 'Unrelated to the archive', 203);
    store.acknowledge(store.claim(10)!.batchId);
    const send = store.beginAction('sent', 'send', { text: 'Reply' }, [actual.id], [], null, seen.source!.conversation!);
    store.finishAction(send.action.id, 'success', {});
    const [observation, delta] = store.archiveContext([{
      role: 'observation', batchId: 'batch', eventIds: [seen.id], lifeOnly: false, timestamp: Date.now(),
      content: [{ type: 'text', text: seen.text }],
    }, {
      role: 'user', timestamp: Date.now(),
      content: '<runtime_data>\n' + JSON.stringify({
        format: 'delta',
        actualActions: { upsert: [{ id: send.action.id, args: { text: 'Reply' } }], removedIds: [] },
        recalled: { upsert: [], removedIds: [dropped.id] },
      }) + '\n</runtime_data>',
    }], [unrelated.id]);
    event(store, 'Review it', 400);
    f.faux.setResponses([
      answer([call('read_context', { id: observation! }), call('read_context', { id: delta! })]),
      context => {
        const result = JSON.stringify(context.messages.filter(item => item.role === 'toolResult'));
        assert.match(result, /Visible archive/);
        assert.match(result, /Reply/);
        return decide();
      }, answer('Done'),
    ]);
    await f.brain.run(store.claim(10)!);
    dependsOn(store, seen.id, true);
    dependsOn(store, actual.id, true);
    dependsOn(store, unrelated.id, false);
    dependsOn(store, dropped.id, false);
  } finally { store.close(); }
});
