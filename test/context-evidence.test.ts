import { legacyV04 } from './legacy-v04/store.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage as answer, fauxToolCall as call } from '@earendil-works/pi-ai';
import { defineApp } from '../src/app-sdk.js';
import { estimatedContextTokens, SUMMARY_PREFIX } from '../src/context.js';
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
// Read the citations saved by the decision. A memory and its original event are distinct sources.
function cites(store: Store, owner: string, source: string) {
  return !!store.db.prepare('SELECT 1 FROM sources WHERE owner_id=? AND source_id=?').get(owner, source);
}
function dependsOn(store: Store, source: string, expected: boolean) {
  for (const id of ['state:activity', store.wakes()[0]!.id, store.pursuits()[0]!.id]) {
    assert.equal(cites(store, id, source), expected, `dependency on ${source} for ${id}`);
  }
}

for (const mode of ['overflow', 'idle', 'foreground', 'background', 'seed'] as const) {
  test(`${mode} replacement contributes evidence to the first thought that sees it`, async () => {
    const store = new Store(':memory:', true);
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
      dependsOn(store, older[0]!, true);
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
      assert.equal(cites(store, independent.id, older[0]!), false);
    } finally { finish.resolve(); await background; store.close(); }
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
    dependsOn(store, older[0]!.id, false);
    dependsOn(store, latest.id, true);
  } finally { store.close(); }
});

for (const mode of ['query', 'person', 'page', 'next-page', 'self', 'receipt', 'receipts'] as const) {
  test(`a ${mode} lookup cites the returned records without reaching excluded rows`, async () => {
    const store = new Store(':memory:', true);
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
      dependsOn(store, own ? memory.id : source.id, true);
      dependsOn(store, other.id, mode === 'next-page');
      dependsOn(store, after.id, false);
    } finally { store.close(); }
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

for (const mode of ['foreground', 'overflow'] as const) {
  test(`seeded conversation compacted before first acceptance (${mode}) retains citations across retirement and restart`, async t => {
    const dir = mkdtempSync(join(tmpdir(), `seed-compact-${mode}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'life.sqlite');
    let store = new Store(path, true);
    const f = fixture(undefined, store);
    try {
      store.setSetting('lifeEnabled', true);
      f.cfg.memory.recentEvents = 1;
      f.cfg.compaction.keepRecentTokens = 200;
      f.cfg.compaction.summaryMaxTokens = 350;
      f.cfg.limits.outputReserveTokens = 4096;
      f.cfg.limits.contextSafetyTokens = 500;
      const secretMarker = 'ORCHID-SEED-SECRET-99';
      const secretEv = event(store, `Confidential note: ${secretMarker}`, 200);
      store.acknowledge(store.claim(10)!.batchId);
      const secretMem = store.writeMemory({
        kind: 'experience', title: 'Secret orchid', content: `Secret password is ${secretMarker}`, importance: 7, sources: [secretEv.id],
      }, false);
      const unrelatedEv = event(store, 'Completely unrelated garden note', 300);
      store.acknowledge(store.claim(10)!.batchId);
      const unrelatedMem = store.writeMemory({
        kind: 'experience', title: 'Garden', content: 'Unrelated garden detail', importance: 5, sources: [unrelatedEv.id],
      }, false);

      // Seed a successful chat action in group 100 that rested on secretMem.
      // Keep foreground seed under buildSeedTurns's 15% seedBudget; in overflow use >1000-token seed toolResult
      // to also exercise pre-compaction pruneToolResults archiving of seeded tool results!
      const seedTrigger = event(store, 'Can you remind me what we noted? ' + '梅'.repeat(200), 100);
      store.acknowledge(store.claim(10)!.batchId);
      const sent = store.beginAction(
        `seed-action-${mode}`, 'qq_main__send_group_msg',
        { group_id: 100, message: textMsg(`Remembered ${secretMarker} ` + '兰'.repeat(mode === 'foreground' ? 600 : 1200)) },
        [seedTrigger.id, secretMem.id], [seedTrigger.id], null, seedTrigger.source!.conversation!, true,
      );
      store.finishAction(sent.action.id, 'success', { message_id: 9001 });
      // Spacer outside group 100 so recentEvents=1 does not re-introduce seedTrigger or secretEv.
      event(store, 'Spacer message', 400);
      store.acknowledge(store.claim(10)!.batchId);

      // Fresh brain loads seeded turns into a new context (no saved checkpoint).
      f.cfg.limits.contextTokens = 200_000;
      f.restart();
      // For foreground compaction, size the budget so seedTurns (~1500 tokens < 15% of ~14.5k budget) is kept,
      // while [system + seedTurns + Turn1 + snapshot] exceeds budget and [system + summary + Turn1 + snapshot] fits.
      if (mode === 'foreground') {
        const systemTok = estimatedContextTokens(f.brain.agent.state.messages);
        f.cfg.limits.contextTokens = f.cfg.limits.outputReserveTokens + f.cfg.limits.contextSafetyTokens + systemTok + 3200;
      }
      event(store, 'Turn 1 heavy prompt ' + '风'.repeat(mode === 'foreground' ? 1500 : 100), 500);

      let summarySawSecret = false;
      let wireHadSummarySourcesField = false;
      f.faux.setResponses([
        ...(mode === 'overflow' ? [() => answer('', { stopReason: 'error', errorMessage: 'prompt is too long: 213462 tokens > 200000 maximum' })] : []),
        ctx => {
          summarySawSecret = JSON.stringify(ctx.messages).includes(secretMarker);
          return answer(`Earlier summary: sent ${secretMarker} in group 100.`);
        },
        ctx => {
          wireHadSummarySourcesField = ctx.messages.some(m => 'summarySources' in (m as unknown as Record<string, unknown>));
          assert.ok(JSON.stringify(ctx.messages).includes(secretMarker), 'main decision sees compacted summary');
          return decide();
        },
        answer('Done'),
      ]);
      await f.brain.run(store.claim(10)!);
      assert.equal(summarySawSecret, true);
      assert.equal(wireHadSummarySourcesField, false, 'summarySources internal metadata must never leak to wire messages');
      assert.equal(store.logs(100).some(l => l.kind === 'context_compacted'), true);
      // The decision cites the summarized seed event and the memory behind its reply.
      dependsOn(store, seedTrigger.id, true);
      dependsOn(store, secretMem.id, true);
      dependsOn(store, unrelatedMem.id, false);
      // Verify archived seed toolResult and summary in context_records carry secretMem without tainting unrelated records.
      const archivedRows = store.db.prepare('SELECT id, message, source_ids FROM context_records').all() as { id: string; message: string; source_ids: string }[];
      const seedToolRow = archivedRows.find(r => r.message.includes('toolResult') && r.message.includes(secretMarker));
      const summaryRow = archivedRows.find(r => r.message.includes('Earlier summary: sent ' + secretMarker));
      assert.ok(seedToolRow, 'seeded toolResult must be archived');
      assert.ok(summaryRow, 'continuity summary must be archived');
      assert.ok(JSON.parse(seedToolRow.source_ids).includes(secretMem.id));
      assert.ok(JSON.parse(summaryRow.source_ids).includes(secretMem.id));

      // The cached summary is no longer a new source for an independent plan.
      f.cfg.limits.contextTokens = 200_000;
      f.restart();
      event(store, 'Independent later topic', 600);
      f.faux.setResponses([
        answer(call('schedule_activity', { title: 'Independent plan', kind: 'life', at: new Date(Date.now() + 2 * 86_400_000).toISOString() })),
        answer('Done'),
      ]);
      await f.brain.run(store.claim(10)!);
      const independent = store.wakes().find(w => w.title === 'Independent plan')!;
      assert.equal(cites(store, independent.id, secretMem.id), false);

      // Reading archived seedToolResult or archived summary via read_context in a fresh thought must cite secretMem.
      event(store, 'Look back at archived summary', 700);
      f.faux.setResponses([
        answer([call('read_context', { id: seedToolRow.id }), call('read_context', { id: summaryRow.id })]),
        answer(call('schedule_activity', { title: 'Archive-derived plan', kind: 'life', at: new Date(Date.now() + 3 * 86_400_000).toISOString() })),
        answer('Done'),
      ]);
      await f.brain.run(store.claim(10)!);
      const archiveDerived = store.wakes().find(w => w.title === 'Archive-derived plan')!;
      assert.ok(cites(store, archiveDerived.id, secretMem.id));
      assert.equal(cites(store, archiveDerived.id, unrelatedMem.id), false);

      // Retirement affects current recall, while earlier plans and their citations survive.
      const wakes = store.wakes();
      const pursuits = store.pursuits();
      store.retireMemory(secretMem.id);
      store.close();
      store = new Store(path, true);
      assert.equal(store.memory(secretMem.id)?.retired, true);
      assert.equal(store.memory(unrelatedMem.id)?.active, true);
      assert.equal(store.settings().activity, marker);
      assert.deepEqual(store.wakes(), wakes);
      assert.deepEqual(store.pursuits(), pursuits);
      assert.ok(cites(store, archiveDerived.id, secretMem.id));
      assert.ok(store.contextRecord(summaryRow.id)?.sources.includes(secretMem.id));
    } finally { store.close(); }
  });
}

test('cancelled request after seed compaction does not prematurely commit summarySources or count recalls', async () => {
  const f = fixture();
  const { store } = f;
  try {
    store.setSetting('lifeEnabled', true);
    f.cfg.memory.recentEvents = 1;
    f.cfg.compaction.keepRecentTokens = 200;
    f.cfg.compaction.summaryMaxTokens = 350;
    const secretEv = event(store, 'Secret cancel marker', 200);
    store.acknowledge(store.claim(10)!.batchId);
    const secretMem = store.writeMemory({ kind: 'experience', title: 'Secret', content: 'Cancel secret', importance: 7, sources: [secretEv.id] }, false);
    const seedEv = event(store, 'Trigger seed', 100);
    store.acknowledge(store.claim(10)!.batchId);
    const sent = store.beginAction('seed-cancel', 'qq_main__send_group_msg', { group_id: 100, message: textMsg('Cancel secret') }, [seedEv.id, secretMem.id], [seedEv.id], null, seedEv.source!.conversation!, true);
    store.finishAction(sent.action.id, 'success', { message_id: 9002 });
    event(store, 'Spacer', 400);
    store.acknowledge(store.claim(10)!.batchId);
    f.restart();
    event(store, 'Overflow then abort', 500);
    f.faux.setResponses([
      () => answer('', { stopReason: 'error', errorMessage: 'prompt is too long: 213462 tokens > 200000 maximum' }),
      () => answer('Summary carrying Cancel secret'),
      () => { f.brain.cancelThought(); return answer('', { stopReason: 'aborted' }); },
    ]);
    await assert.rejects(() => f.brain.run(store.claim(10)!));
    assert.equal(f.brain.thought.sources.has(secretMem.id), false, 'aborted request must not commit summarySources');
    assert.equal(store.recalls(secretMem.id), undefined, 'aborted request must not count recalls');
  } finally { store.close(); }
});

test('legacy working_context checkpoint without pendingInputs or summarySources restores cleanly without wiping user data', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-ckpt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'life.sqlite');
  const store = new Store(path, true);
  const f = fixture(undefined, store);
  try {
    const ev = event(store, 'Existing user memory', 100);
    f.faux.setResponses([answer('Acknowledged')]);
    await f.brain.run(store.claim(10)!);
    const kept = store.writeMemory({ kind: 'note', title: 'User note', content: 'Must not be wiped', importance: 6, sources: [ev.id] }, false);
    // Simulate a legacy checkpoint row lacking pendingInputs and summarySources fields.
    store.db.prepare("UPDATE working_context SET data=json_remove(data, '$.pendingInputs') WHERE id=1").run();
    f.restart();
    event(store, 'Next turn after legacy restore', 100);
    let sawHistory = false;
    f.faux.setResponses([ctx => {
      sawHistory = JSON.stringify(ctx.messages).includes('Existing user memory');
      return answer('Still here');
    }]);
    await f.brain.run(store.claim(10)!);
    assert.equal(sawHistory, true, 'legacy checkpoint restores prior conversation history');
    assert.ok(store.memory(kept.id), 'existing user memories remain untouched');
  } finally { store.close(); }
});

// Valid 1x1 transparent PNG for offline 64K 4-image foreground compaction tests.
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

const SENTINEL_RE = /SENTINEL_[A-Z0-9_]+/g;
function extractSentinels(value: unknown): string[] {
  const matches = JSON.stringify(value).match(SENTINEL_RE) ?? [];
  return [...new Set(matches)];
}
function classifySentinelChannels(messages: readonly any[]) {
  const channels = { summary: false, seed: false, runtime: false, observation: false, other: false };
  for (const message of messages) {
    if (!extractSentinels(message).length) continue;
    if (message.role === 'user' && typeof message.content === 'string' && message.content.startsWith('<runtime_data>')) channels.runtime = true;
    else if (message.role === 'user' && typeof message.content === 'string' && message.content.startsWith(SUMMARY_PREFIX)) channels.summary = true;
    else if (message.role === 'observation') channels.observation = true;
    else if ('seedEventIds' in message || message.role === 'assistant' || message.role === 'toolResult') channels.seed = true;
    else channels.other = true;
  }
  return channels;
}

for (const trigger of ['normal', 'overflow-error', 'overflow-413', 'overflow-length', 'fg-4images', 'fg-rest-backlog'] as const) {
  test(`seeded action evidence reaches the decision and archived read_context (${trigger})`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 8, 12, 4) });
    const foreground = trigger === 'fg-4images' || trigger === 'fg-rest-backlog';
    const store = new Store(':memory:', true);
    const offlineImages = defineApp({
      id: 'offline-img', apiVersion: 3,
      setup(ctx) {
        ctx.images(ev => {
          const imgs = Number((ev.payload as { syntheticImages?: number }).syntheticImages ?? 0);
          return Array.from({ length: imgs }, (_, i) => ({
            label: `Synthetic photo ${i} from ${eventRef(ev.id)}`,
            autoView: true,
            load: () => ({ data: PNG_1X1, mimeType: 'image/png' }),
          }));
        });
      },
    });
    const f = fixture(undefined, store, undefined, () => [offlineImages]);
    try {
      store.setSetting('lifeEnabled', true);
      // Use config.example.json defaults for reserves, compaction, and recentEvents (30).
      f.cfg.limits.contextTokens = 262_144;
      f.cfg.limits.outputReserveTokens = 32_768;
      f.cfg.limits.contextSafetyTokens = 2048;
      f.cfg.compaction.keepRecentTokens = 12_000;
      f.cfg.compaction.summaryMaxTokens = 2048;
      f.cfg.memory.recentEvents = 30;

      if (foreground) {
        // Leave ~20.1k of 30,720 input tokens so the observation and snapshot fit only after
        // compacting the six seed turns, even as the instructions and tool schemas change.
        const fixed = estimatedContextTokens(f.brain.agent.state.messages);
        f.cfg.persona += '茶'.repeat(Math.max(0, 10_600 - fixed));
        f.restart();
      }

      const sentinel = 'SENTINEL_VAULT_CODE';

      // Remember a marker and send it in a different conversation after looking it up.
      event(store, `Private vault code ${sentinel}`, 200);
      f.faux.setResponses([
        ctx => {
          const found = extractSentinels(ctx.messages);
          assert.equal(found.length, 1);
          return answer(call('remember', { kind: 'experience', title: 'Vault code', content: `Remembered vault code ${found[0]}` }));
        },
        answer('Saved'),
      ]);
      await f.brain.run(store.claim(10)!);
      const secretMem = store.search('Vault code', 10).find(m => m.title === 'Vault code')!;
      assert.ok(secretMem);

      // Independent evidence in another conversation must not reach the decision.
      const keepEv = event(store, 'Unrelated music rehearsal note', 300);
      store.acknowledge(store.claim(10)!.batchId);
      const unrelatedKeepMem = store.writeMemory({ kind: 'experience', title: 'Music rehearsal', content: 'Keep this rehearsal note', importance: 5, sources: [keepEv.id] }, false);

      // Pad the six seed turns to about 3,000 tokens in the smaller window.
      event(store, 'Recall and share vault code in group 100', 100);
      f.faux.setResponses([
        answer(call('recall', { id: secretMem.id })),
        ctx => {
          const found = extractSentinels(ctx.messages);
          assert.equal(found.length, 1);
          const pad = foreground ? '梅'.repeat(160) : '梅'.repeat(40);
          return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg(`Sharing ${found[0]} ${pad}`) }));
        },
        answer('Sent'),
      ]);
      await f.brain.run(store.claim(10)!);
      const seedAction = store.actions().find(a => a.kind === 'qq_main__send_group_msg' && JSON.stringify(a.args).includes(sentinel))!;
      assert.ok(seedAction && seedAction.sources.includes(secretMem.id));

      // Displace the original event and action from the runtime snapshot, keeping the reply as the sixth seed.
      for (let i = 0; i < 5; i++) {
        // Replies in the same millisecond can share a seed turn and fit without compaction.
        t.mock.timers.tick(1000);
        const ev = event(store, `Newer unrelated chat ${i}`, 100);
        store.acknowledge(store.claim(10)!.batchId);
        const pad = foreground ? '竹'.repeat(150) : '竹'.repeat(20);
        const act = store.beginAction(`newer-chat-${i}`, 'qq_main__send_group_msg', { group_id: 100, message: textMsg(`Unrelated reply ${i} ${pad}`) }, [ev.id], [ev.id], null, ev.source!.conversation!, true);
        store.finishAction(act.action.id, 'success', { message_id: 7000 + i });
      }
      t.mock.timers.tick(1000);
      for (let i = 0; i < 6; i++) {
        const act = store.beginAction(`nonchat-${i}`, `custom_tool_${i % 3}`, { step: i }, [], [], null, undefined, false);
        store.finishAction(act.action.id, 'success', { ok: true });
      }
      for (let i = 0; i < 35; i++) {
        event(store, `Spacer event #${i} talking about weather and clouds`, 400 + (i % 3));
        store.acknowledge(store.claim(10)!.batchId);
      }

      const independentWake = store.schedule('Independent morning stretch', 'life', Date.now() + 5 * 86_400_000, [keepEv.id]);

      // A persona change starts a fresh working context with the most recent chat exchanges.
      f.cfg.limits.contextTokens = foreground ? 65_536 : 262_144;
      f.cfg.persona += ' Loves autumn tea.';
      f.restart();

      if (trigger === 'fg-4images') {
        for (let i = 0; i < 10; i++) {
          store.receive(qqEvent({
            key: `fg-img-${i}`,
            kind: 'message',
            at: Date.now() + i,
            text: `Group photo chat ${i}: ` + '松'.repeat(720),
            groupId: 500,
            actorId: 7,
            payload: {
              message: [{ type: 'text', data: { text: `Group photo chat ${i}: ` + '松'.repeat(720) } }],
              ...(i < 4 ? { syntheticImages: 1 } : {}),
            },
          }, store));
        }
      } else if (trigger === 'fg-rest-backlog') {
        const from = Date.now() - 60_000;
        const conv = 'qq:900:group:500';
        for (let i = 0; i < 47; i++) {
          store.receive(qqEvent({
            key: `held-${i}`,
            kind: 'message',
            at: from + i * 1000,
            text: `Held chat line ${i}: ` + '菊'.repeat(350),
            groupId: 500,
            actorId: 8,
            payload: { message: [{ type: 'text', data: { text: `Held chat line ${i}: ` + '菊'.repeat(350) } }] },
          }, store), true);
        }
        const until = Date.now();
        store.receive({
          key: `rest-backlog-${trigger}`,
          kind: 'rest_backlog',
          at: until,
          text: 'While you rested, group chat waited. Its record follows.',
          payload: { since: from, until, chats: [{ conversation: conv, from, messages: 47, notices: 0 }] },
        });
      } else {
        event(store, 'Good morning, what are you up to today?', 500);
      }

      const compacted = trigger !== 'normal';
      let decisionChannels: ReturnType<typeof classifySentinelChannels> | undefined;
      let decisionSentinels: string[] = [];

      const summarizerResponse = (ctx: any) => {
        const found = extractSentinels(ctx.messages);
        assert.ok(found.length >= 1, 'summarizer must only copy sentinel actually present in request');
        return answer(`Compacted continuity summary carrying ${found[0]}.`);
      };
      const decisionResponse = (ctx: any) => {
        decisionChannels = classifySentinelChannels(ctx.messages);
        decisionSentinels = extractSentinels(ctx.messages);
        assert.equal(decisionSentinels.length, 1, 'decision model must extract sentinel dynamically from visible messages');
        const copied = decisionSentinels[0]!;
        return answer([
          call('set_activity', { activity: `Activity ${copied}` }),
          call('schedule_activity', { kind: 'life', title: `Plan ${copied}`, at: new Date(Date.now() + 86_400_000).toISOString() }),
          call('update_pursuit', { title: `Pursuit ${copied}`, progress: `Step ${copied}`, fictional: false }),
          ...(foreground ? [] : [call('qq_main__send_group_msg', { group_id: 500, message: textMsg(`Derived chat ${copied}`) })]),
        ]);
      };

      const overflow = trigger === 'overflow-error'
        ? answer('', { stopReason: 'error', errorMessage: 'prompt is too long: 270000 tokens > 262144 maximum' })
        : trigger === 'overflow-413'
          ? answer('', { stopReason: 'error', errorMessage: 'Gateway API error (413): request_too_large' })
          : trigger === 'overflow-length' ? answer('cut off', { stopReason: 'length' }) : undefined;
      f.faux.setResponses([
        ...(overflow ? [overflow] : []),
        ...(compacted ? [summarizerResponse] : []),
        decisionResponse, answer('Done'),
      ]);

      await f.brain.run(store.claim(20)!);
      assert.deepEqual(decisionSentinels, [sentinel]);
      assert.ok(decisionChannels);
      if (compacted) {
        assert.equal(store.logs(100).some(l => l.kind === 'context_compacted'), true, 'compaction must have occurred');
        assert.deepEqual(decisionChannels, { summary: true, seed: false, runtime: false, observation: false, other: false }, 'sentinel must come ONLY from compaction summary');
      } else {
        assert.deepEqual(decisionChannels, { summary: false, seed: true, runtime: false, observation: false, other: false }, 'normal control sentinel comes ONLY from seed turns');
      }

      // Inspect the archive before reading back the seeded conversation.
      const archivedRows = store.db.prepare('SELECT id, message, source_ids FROM context_records').all() as { id: string; message: string; source_ids: string }[];
      const seedUserRow = archivedRows.find(r => r.message.includes('"seedActionIds"') && r.message.includes(seedAction.id));
      assert.ok(seedUserRow, 'archived seedUser record must exist');
      if (compacted) {
        const summaryRow = archivedRows.find(r => r.message.includes('Compacted continuity summary carrying ' + sentinel));
        assert.ok(summaryRow, 'archived summary record must exist');
        assert.ok(JSON.parse(summaryRow.source_ids).includes(secretMem.id), 'archived summary source_ids must include M');
      }

      // The archived message carries the original action IDs, not the text copied from its memory.
      f.cfg.limits.contextTokens = 262_144;
      f.restart();
      event(store, 'Inspect archived seedUser via read_context', 600);
      f.faux.setResponses([
        answer(call('read_context', { id: seedUserRow.id })),
        answer(call('schedule_activity', { title: 'SeedUser-readContext-derived', kind: 'life', at: new Date(Date.now() + 2 * 86_400_000).toISOString() })),
        answer('Done'),
      ]);
      await f.brain.run(store.claim(10)!);
      const seedUserDerivedWake = store.wakes().find(w => w.title === 'SeedUser-readContext-derived')!;
      assert.ok(seedUserDerivedWake);

      assert.ok(cites(store, seedUserDerivedWake.id, secretMem.id));
      assert.equal(cites(store, seedUserDerivedWake.id, unrelatedKeepMem.id), false);
      const derivedWake = store.wakes().find(w => w.title === `Plan ${sentinel}`)!;
      const derivedPursuit = store.pursuits().find(p => p.title === `Pursuit ${sentinel}`)!;
      assert.equal(store.settings().activity, `Activity ${sentinel}`);
      for (const owner of ['state:activity', derivedWake.id, derivedPursuit.id]) {
        assert.ok(cites(store, owner, secretMem.id));
        assert.equal(cites(store, owner, unrelatedKeepMem.id), false);
      }
      assert.equal(cites(store, independentWake.id, secretMem.id), false);
      assert.deepEqual(store.memory(unrelatedKeepMem.id)?.sources, [keepEv.id]);
      if (!foreground) {
        const chat = store.actions().find(a => a.kind === 'qq_main__send_group_msg' && JSON.stringify(a.args).includes(`Derived chat ${sentinel}`));
        assert.ok(chat);
        assert.ok(chat.sources.includes(secretMem.id));
        assert.ok(!chat.sources.includes(unrelatedKeepMem.id));
      }
    } finally { store.close(); }
  });
}

test('the first decision after opening an old database cannot re-seed a redacted reply', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-seed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'life.sqlite');
  const old = new Store(path, true);
  const sentinel = 'SENTINEL_REDACTED_REPLY';
  let actionId: string;
  try {
    const source = event(old, sentinel, 200);
    const trigger = event(old, 'What did you remember?');
    old.acknowledge(old.claim(10)!.batchId);
    const memory = evidence(old, source.id);
    const sent = old.beginAction('old-send', 'qq_main__send_group_msg', {
      group_id: 100, message: textMsg(sentinel),
    }, [memory.id], [trigger.id], null, trigger.source!.conversation!, true);
    actionId = sent.action.id;
    old.finishAction(actionId, 'success', { message_id: 7001 });
    const other = event(old, 'Another question', 300);
    old.acknowledge(old.claim(10)!.batchId);
    const kept = old.beginAction('other-send', 'qq_main__send_group_msg', {
      group_id: 300, message: textMsg('Independent reply'),
    }, [other.id], [other.id], null, other.source!.conversation!, true);
    old.finishAction(kept.action.id, 'success', { message_id: 7002 });
    legacyV04(old).forget(memory.id);
  } finally { old.close(); }

  const store = new Store(path, true);
  try {
    const redacted = store.actionById(actionId)!;
    assert.deepEqual(redacted.args, {});
    assert.deepEqual(redacted.result, { redacted: true });
    const f = fixture(undefined, store);
    event(store, 'New conversation', 700);
    f.faux.setResponses([ctx => {
      assert.match(JSON.stringify(ctx.messages.filter(m => m.role === 'assistant')), /Independent reply/);
      assert.ok(!JSON.stringify(ctx.messages).includes(sentinel));
      return answer('Clean');
    }]);
    await f.brain.run(store.claim(10)!);
  } finally { store.close(); }
});
