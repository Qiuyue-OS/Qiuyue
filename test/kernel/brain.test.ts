import { beginAction, chatEvent, deferred, event, finishSend, fixture, textMsg } from '../helpers/runtime.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fauxAssistantMessage as answer, fauxText, fauxThinking, fauxToolCall as call } from '@earendil-works/pi-ai';
import { LifeRuntime } from '../../src/runtime.js';
import { ActionNotDispatchedError } from '../../src/platform.js';
import { eventRef, type Store } from '../../src/store.js';
import { ChatRecord } from '../../src/record.js';
import { handleControl } from '../../src/control.js';
import { defineApp } from '../../src/app-sdk.js';
import { forReview } from '../../src/tools.js';

/** A private message from person 7. */
const say = (store: Store, text: string) => store.receive(chatEvent({ key: crypto.randomUUID(), kind: 'message', at: Date.now(), text, actorId: 7, payload: { message_type: 'private', message: [{ type: 'text', data: { text } }] } }, store))!;
/** A model call that is still deciding when it is cancelled. */
const deciding = (started: { resolve: () => void }, decision: string) => async (_context: unknown, options?: { signal?: AbortSignal }) => {
  started.resolve(); await new Promise(resolve => options?.signal?.addEventListener('abort', resolve));
  return answer(call("chat_main__send_private", { user_id: 7, message: textMsg(decision) }));
};

test('real Pi loop can choose silence and never forwards ordinary assistant text', async () => {
  const f = fixture();
  try {
    event(f.store, '@Qiuyue'); f.faux.setResponses([answer('I choose to stay quiet for now.')]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.sent.length, 0); assert.equal(f.store.pending(), 0); assert.equal(f.store.processedCount(), 1);
    assert.equal(f.store.dailyCalls(), 1);
  } finally { f.store.close(); }
});

test('steering enters the same Pi brain after current tools and changes next action to another group', async () => {
  const entered = deferred(); const release = deferred(); const sent: number[] = [];
  const f = fixture({ execute: async (_kind, args) => { sent.push(Number(args.group_id)); if (sent.length === 1) { entered.resolve(); await release.promise; } return { message_id: sent.length }; } });
  try {
    // A quote names a message the chat holds (ADR-0010).
    const source = f.store.receive(chatEvent({ key: 'tea', kind: 'message', at: Date.now(), text: 'Talk about tea', groupId: 100, actorId: 7, payload: { message_id: -12, message: [{ type: 'text', data: { text: 'Talk about tea' } }] } }, f.store))!;
    f.faux.setResponses([
      answer(call("chat_main__send_message", { group_id: 100, message: [{ type: 'reply', data: { id: '-12' } }, { type: 'text', data: { text: 'I like tea too' } }] })),
      context => { assert.ok(JSON.stringify(context).includes('New message from another group')); return answer(call("chat_main__send_message", { group_id: 200, message: textMsg('Heard you') })); },
      answer('Done'),
    ]);
    const work = f.brain.run(f.store.claim(10)!); await entered.promise;
    event(f.store, 'New message from another group', 200);
    assert.equal(await f.brain.steer(f.store.claim(10)!), true);
    assert.equal(f.brain.streaming, true); assert.equal(f.store.event(source.id)?.status, 'processing');
    release.resolve(); await work;
    assert.deepEqual(sent, [100, 200]); assert.equal(f.store.processedCount(), 2);
    assert.equal(f.store.actions().length, 2);
  } finally { release.resolve(); f.store.close(); }
});

test('accepted commitment and activity survive a fresh model context', async () => {
  const f = fixture();
  try {
    event(f.store, 'Let us talk tomorrow');
    f.faux.setResponses([
      answer([call('set_activity', { activity: 'Reading about the Moon' }), call('schedule_activity', { title: 'Discuss the Moon in group 100 tomorrow', kind: 'commitment', at: new Date(Date.now() + 86400000).toISOString() })]), answer('Rest'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    f.store.bumpGeneration(); // Force a fresh working context; durable state must still be provided.
    event(f.store, 'Are you there', 200);
    f.faux.setResponses([context => { const serialized = JSON.stringify(context); assert.ok(serialized.includes('Reading about the Moon')); assert.ok(serialized.includes('Discuss the Moon in group 100 tomorrow')); return answer('Stay silent'); }]);
    await f.brain.run(f.store.claim(10)!); assert.equal(f.store.wakes().length, 1);
  } finally { f.store.close(); }
});

test('uncertain transport outcome cannot be blindly resent through native tools', async () => {
  let attempts = 0;
  const f = fixture({ execute: async () => { attempts++; throw new Error('receipt lost'); } });
  try {
    event(f.store); f.faux.setResponses([
      answer(call("chat_main__send_message", { group_id: 100, message: textMsg('Hello') })),
      answer(call("chat_main__send_message", { message: textMsg('Hello'), group_id: 100 })), answer('Stop retrying'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(attempts, 1); assert.equal(f.store.actions()[0]?.status, 'unknown');
  } finally { f.store.close(); }
});

test('operator pause aborts current generation but leaves newly received events durable', async () => {
  const entered = deferred(); const release = deferred(); const f = fixture();
  const runtime = new LifeRuntime(f.cfg, f.store, f.brain);
  try {
    event(f.store); f.faux.setResponses([async () => { entered.resolve(); await release.promise; return answer(call("chat_main__nudge_member", { group_id: 100, user_id: 7 })); }]);
    runtime.start(); await entered.promise;
    runtime.control('pause'); event(f.store, 'Keep perceiving while paused', 200); release.resolve(); await runtime.idle();
    assert.equal(f.sent.length, 0); assert.equal(f.store.pending(), 2);
    f.faux.setResponses([answer('Read the backlog and stay quiet')]); runtime.control('resume'); await runtime.tick(); await runtime.idle();
    assert.equal(f.store.processedCount(), 2);
  } finally { release.resolve(); await runtime.stop(); f.store.close(); }
});

test('a thought the operator interrupts is observed again at once and is not recorded as an error', async () => {
  const entered = deferred(); const f = fixture(); const runtime = new LifeRuntime(f.cfg, f.store, f.brain);
  try {
    event(f.store); f.faux.setResponses([deciding(entered, 'unused')]);
    runtime.start(); await entered.promise;
    runtime.control('life', false); await runtime.idle();
    assert.equal(f.store.pending(), 1);
    f.faux.setResponses([answer('Seen again')]); await runtime.tick(); await runtime.idle();
    assert.equal(f.store.pending(), 0);
    const kinds = f.store.logs(100).map(log => log.kind);
    assert.ok(kinds.includes('thought_interrupted')); assert.ok(!kinds.includes('thought_error'));
  } finally { await runtime.stop(); f.store.close(); }
});

test('daily budget stops additional model calls while ingestion remains available', async () => {
  const f = fixture(); f.cfg.limits.modelCallsPerDay = 1;
  try {
    event(f.store); f.faux.setResponses([answer(call('set_activity', { activity: 'Reading a book' })), answer('Must not be called')]);
    await assert.rejects(f.brain.run(f.store.claim(10)!), /budget/);
    event(f.store, 'Message after the budget is exhausted'); assert.equal(f.store.pending(), 1);
    assert.equal(f.faux.state.callCount, 1); assert.equal(f.store.settings().activity, 'Reading a book');
  } finally { f.store.close(); }
});

test('default unlimited budgets keep scheduling and acting beyond the former caps while tracking usage', async () => {
  const f = fixture(); const runtime = new LifeRuntime(f.cfg, f.store, f.brain);
  try {
    assert.equal(f.cfg.limits.modelCallsPerDay, null); assert.equal(f.cfg.limits.actionsPerHour, null);
    for (let index = 0; index < 201; index++) f.store.chargeCall('earlier-run', f.cfg.limits.modelCallsPerDay);
    for (let index = 0; index < 31; index++) {
      const attempt = beginAction(f.store, `earlier-${index}`, "chat_main__nudge_member", { group_id: 100, user_id: index + 1 }, [], [], f.cfg.limits.actionsPerHour);
      f.store.finishAction(attempt.action.id, 'success', {});
    }
    event(f.store, 'Keep reasoning with unlimited default budgets');
    f.faux.setResponses([answer(call("chat_main__send_message", { group_id: 100, message: textMsg('Received') }))]);
    runtime.start(); await runtime.idle();
    assert.deepEqual(f.sent.map(item => item.kind), ['send_message']);
    assert.equal(f.store.processedCount(), 1); assert.equal(f.store.pending(), 0);
    assert.equal(f.store.dailyCalls(), 202); assert.equal(f.store.hourlyActions(), 32);
    assert.ok(!f.store.logs().some(log => log.kind === 'thought_error'));
  } finally { await runtime.stop(); f.store.close(); }
});

test('an explicitly configured daily budget still stops dispatch before claiming observations', async () => {
  const f = fixture(); f.cfg.limits.modelCallsPerDay = 1;
  const runtime = new LifeRuntime(f.cfg, f.store, f.brain);
  try {
    f.store.chargeCall('earlier-run', 1); event(f.store, 'Wait for tomorrow budget');
    runtime.start(); await runtime.idle();
    assert.equal(f.faux.state.callCount, 0); assert.equal(f.store.pending(), 1);
    assert.equal(f.store.dailyCalls(), 1);
  } finally { await runtime.stop(); f.store.close(); }
});

test('default maxTurnsPerRun caps runaway thoughts at 16 while explicit null remains unlimited', async () => {
  const f = fixture();
  try {
    assert.equal(f.cfg.limits.maxTurnsPerRun, 16);
    event(f.store, 'Runaway multi-step activity');
    f.faux.setResponses([
      ...Array.from({ length: 18 }, (_, index) => answer(call('set_activity', { activity: `Capped step ${index + 1}` }))),
      answer('Should not reach'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.faux.state.callCount, 16);
    assert.equal(f.store.settings().activity, 'Capped step 16');
    assert.equal(f.store.processedCount(), 1);

    f.cfg.limits.maxTurnsPerRun = null;
    event(f.store, 'Continue an unlimited activity requiring multiple steps');
    f.faux.setResponses([
      ...Array.from({ length: 17 }, (_, index) => answer(call('set_activity', { activity: `Unlimited step ${index + 1}` }))),
      answer('Activity completed'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.faux.state.callCount, 34);
    assert.equal(f.store.settings().activity, 'Unlimited step 17');
    assert.equal(f.store.processedCount(), 2);
  } finally { f.store.close(); }
});

test('explicit turn caps still end a run at the configured call count', async () => {
  const f = fixture(); f.cfg.limits.maxTurnsPerRun = 2;
  try {
    event(f.store);
    f.faux.setResponses([
      answer(call('set_activity', { activity: 'Step one' })),
      answer(call('set_activity', { activity: 'Step two' })),
      answer(call('set_activity', { activity: 'Step three must not run' })),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.faux.state.callCount, 2);
    assert.equal(f.store.settings().activity, 'Step two');
  } finally { f.store.close(); }
});

test('normal output requests allow 32K tokens while respecting a smaller model output cap', async () => {
  const f = fixture();
  try {
    assert.equal(f.cfg.limits.outputReserveTokens, 32768);
    f.brain.agent.state.model = { ...f.brain.agent.state.model!, maxTokens: 65536 };
    event(f.store);
    f.faux.setResponses([(_context, options) => { assert.equal(options?.maxTokens, 32768); return answer('Completed'); }]);
    await f.brain.run(f.store.claim(10)!);
    f.brain.agent.state.model = { ...f.brain.agent.state.model!, maxTokens: 1024 };
    event(f.store, 'When the model has a smaller output limit');
    f.faux.setResponses([(_context, options) => { assert.equal(options?.maxTokens, 1024); return answer('Completed'); }]);
    await f.brain.run(f.store.claim(10)!);
  } finally { f.store.close(); }
});

test('ordinary tool errors return to the model immediately without failing the run', async () => {
  const f = fixture(); const runtime = new LifeRuntime(f.cfg, f.store, f.brain);
  try {
    event(f.store, 'Inspect a nonexistent experience first');
    f.faux.setResponses([
      answer(call('read_event', { id: 'e:missing' })),
      context => {
        const result = context.messages.filter(message => message.role === 'toolResult').at(-1)!;
        assert.equal(result.isError, true); assert.match(JSON.stringify(result), /experience does not exist/);
        return answer('The source is missing; stop searching');
      },
    ]);
    runtime.start(); await runtime.idle();
    assert.equal(f.faux.state.callCount, 2); assert.equal(f.store.processedCount(), 1);
    assert.ok(!f.store.logs().some(log => log.kind === 'thought_error'));
  } finally { await runtime.stop(); f.store.close(); }
});

test('retiring a memory prevents an in-flight thought from saving a stale decision', async () => {
  const f = fixture(); const entered = deferred(); const release = deferred();
  try {
    const source = event(f.store, 'The meeting is on Friday');
    const note = f.store.writeMemory({ kind: 'experience', title: 'Meeting', content: source.text, importance: 5, sources: [source.id] }, false);
    f.faux.setResponses([async () => {
      entered.resolve(); await release.promise;
      return answer(call('remember', { kind: 'understanding', title: 'Plan', content: 'Keep Friday free', importance: 5, sources: [source.id] }));
    }]);
    const rejected = assert.rejects(f.brain.run(f.store.claim(10)!), /state changed/);
    await entered.promise;
    handleControl(f.store, { args: ['memory', 'retire', note.id] });
    release.resolve(); await rejected;
    assert.deepEqual(f.store.search('', 10, [], true).map(item => item.id), [note.id]);
    assert.equal(f.store.event(source.id)?.text, source.text);
  } finally { release.resolve(); f.store.close(); }
});

test('life mode can plan and wake without new group messages, then complete the initial wake', async () => {
  const f = fixture(); const runtime = new LifeRuntime(f.cfg, f.store, f.brain);
  try {
    f.store.setSetting('lifeEnabled', true);
    f.faux.setResponses([
      () => answer([
        call('set_activity', { activity: 'Organizing my reading notes about the Moon' }),
        call('schedule_activity', { title: 'Continue reading tomorrow', kind: 'life', at: new Date(Date.now() + 86400000).toISOString() }),
        call('finish_activity', { id: f.store.wakes()[0]!.id, status: 'done' }),
      ]), answer('Rest until the next activity'),
    ]);
    runtime.start(); await runtime.idle();
    assert.equal(f.store.settings().activity, 'Organizing my reading notes about the Moon');
    assert.equal(f.store.wakes().length, 1); assert.equal(f.store.wakes()[0]?.kind, 'life');
    assert.equal(f.sent.length, 0);
  } finally { await runtime.stop(); f.store.close(); }
});

test('a model completing an activity with completed records the canonical done state', async () => {
  const f = fixture();
  try {
    const wake = f.store.schedule('Finish mixing the song', 'life', Date.now() + 86400000);
    event(f.store);
    f.faux.setResponses([
      answer(call('finish_activity', { id: wake.id, status: 'completed' })),
      context => {
        const result = context.messages.findLast(message => message.role === 'toolResult');
        assert.equal(result?.role, 'toolResult');
        if (result?.role === 'toolResult') assert.equal(result.isError, false);
        return answer('Done');
      },
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.store.wakes().length, 0);
    assert.equal(f.store.pastLifePlans(0, 1)[0]?.status, 'done');
  } finally { f.store.close(); }
});

test('life wakes show when available online activities were last done, other observations do not', async () => {
  const f = fixture();
  try {
    f.store.setSetting('lifeEnabled', true);
    const feeds = f.store.receive(chatEvent({ key: 'tool:feeds', kind: 'app:chat_main:read_feed', at: Date.parse('2026-10-27T12:00:00Z'), text: '[]', payload: { result: [] } }, f.store), true)!;
    const signature = beginAction(f.store, 'signature', "chat_main__set_signature", { longNick: 'Practicing a new song' }, []);
    f.store.finishAction(signature.action.id, 'success', {});
    const status = beginAction(f.store, 'status', "chat_main__set_status", { face_id: 1, wording: 'Humming along' }, []);
    f.store.finishAction(status.action.id, 'success', {});
    // A native action leaves no event, so only the action ledger knows it was done; a failed one was not.
    const post = beginAction(f.store, 'post', 'chat_main__publish_post', { content: 'A doodle' }, []);
    f.store.finishAction(post.action.id, 'success', { tid: 'p1' });
    const like = beginAction(f.store, 'like', 'chat_main__like_post', { tid: 'p0' }, []);
    f.store.finishAction(like.action.id, 'failed', { error: 'rejected' });
    const diary = f.store.writeMemory({ kind: 'note', title: 'Today', content: 'A quiet day', importance: 3, sources: [feeds.id] }, false);
    const prompts: string[] = [];
    const observed = (messages: unknown[]) => JSON.stringify(messages.findLast(message => JSON.stringify(message).includes('New environment observations')));
    f.faux.setResponses([context => { prompts.push(observed(context.messages)); return answer('Quiet'); }, context => { prompts.push(observed(context.messages)); return answer('Rest'); }]);
    event(f.store, 'Hello'); await f.brain.run(f.store.claim(10)!);
    f.store.schedule('Free time', 'life', Date.now()); f.store.enqueueDue(); await f.brain.run(f.store.claim(10)!);
    assert.ok(!prompts[0]!.includes('Online activities'));
    assert.ok(prompts[1]!.includes('Online activities'));
    assert.ok(prompts[1]!.includes('2026-10-27T12:00:00.000Z'));
    assert.ok(prompts[1]!.includes('Practicing a new song') && prompts[1]!.includes('Humming along'));
    assert.ok(prompts[1]!.includes('Publish a post') && prompts[1]!.includes('Share a light moment or find in a quiet group chat') && !prompts[1]!.includes('Look things up or read online'));
    const online = (JSON.parse(prompts[1]!) as { content: { type: string; text?: string }[] }).content.flatMap(item => item.text?.split('\n\n') ?? []).find(text => text.startsWith('Online activities'))!;
    const lastDone = new Map((JSON.parse(online.slice(online.indexOf('\n') + 1)) as { activity: string; lastDone: string }[]).map(item => [item.activity, item.lastDone]));
    assert.equal(lastDone.get('Write a note or diary entry'), new Date(diary.createdAt).toISOString());
    assert.equal(lastDone.get('Publish a post'), new Date(post.action.createdAt).toISOString());
    assert.equal(lastDone.get("Browse shared posts"), '2026-10-27T12:00:00.000Z');
    assert.ok(!prompts[1]!.includes('Group chats right now:'));
  } finally { f.store.close(); }
});

test('an evening life wake keeps plans without random memories, diary reminders or suggested fictional incidents', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-29T13:30:00Z') }); // Thursday 21:30 in Asia/Shanghai
  const f = fixture();
  try {
    assert.equal(f.cfg.life.allowFiction, true);
    f.store.setSetting('lifeEnabled', true);
    const source = event(f.store, 'Morning');
    const past = f.store.schedule('Practiced scales on the balcony', 'life', Date.parse('2026-10-29T04:00:00Z')); f.store.finishWake(past.id, 'done');
    const note = f.store.writeMemory({ kind: 'note', title: 'The day the steamer shop closed', content: 'Walked past and it was shut', importance: 4, sources: [source.id] }, false);
    f.store.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(Date.now() - 2 * 86_400_000, note.id);
    const impression = f.store.writeMemory({ kind: 'impression', title: 'Teases me about buns', content: 'Friendly, jokes a lot', importance: 5, sources: [source.id], scope: "person:chat:user:7" }, false);
    f.store.acknowledge(f.store.claim(10)!.batchId);
    let prompt = ''; let request = '';
    f.faux.setResponses([context => { request = JSON.stringify(context); prompt = JSON.stringify(context.messages.findLast(message => JSON.stringify(message).includes('New environment observations'))); return answer('Rest'); }]);
    f.store.schedule('Free time', 'life', Date.now()); f.store.enqueueDue(); await f.brain.run(f.store.claim(10)!);
    assert.ok(prompt.includes('2026-10-29 Thursday 21:30'));
    assert.ok(prompt.includes('Practiced scales on the balcony'));
    assert.doesNotMatch(prompt, /The day the steamer shop closed|Teases me about buns|What happens to come to mind/);
    assert.ok(!f.brain.thought.sources.has(note.id) && !f.brain.thought.sources.has(impression.id));
    assert.doesNotMatch(prompt, /fictional daily life brings what you did not plan|today's diary/);
    assert.ok(request.includes('Mark fictional daily life'));
  } finally { f.store.close(); }
});

test('a free-time pursuit does not cite an impression from a previous thought', async () => {
  const { store, brain, faux } = fixture();
  try {
    store.setSetting('lifeEnabled', true);
    const tea = event(store, 'I like green tea');
    store.acknowledge(store.claim(1)!.batchId);
    const impression = store.writeMemory({
      kind: 'impression', scope: 'person:chat:user:7', title: 'Tea', content: 'Likes green tea', importance: 5, sources: [tea.id],
    }, false);
    // Present the recent events once before the wake. Seeing one for the first
    // time in a fresh snapshot would legitimately make it a source (ADR-0017).
    event(store, 'Afternoon', 200);
    faux.setResponses([answer('Quiet')]);
    await brain.run(store.claim(1)!);
    store.receive({ key: 'free-time', kind: 'wake', at: Date.now(), text: 'Free time', payload: { wakeKind: 'life', freeTime: true } });
    faux.setResponses([answer(call('update_pursuit', { title: 'Novel', progress: 'Chapter two', fictional: false })), answer('Done')]);
    await brain.run(store.claim(1)!);
    const [book] = store.pursuits();
    assert.ok(book);
    assert.ok(!store.revisionReach(tea.id).cites.some(item => item.id === book.id));
    store.retireMemory(impression.id);
    assert.equal(store.pursuits()[0]?.progress, 'Chapter two');
  } finally { store.close(); }
});

test('a life wake sees its plans of the past three days and today, one line a day, so a daily routine shows', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-29T13:30:00Z') }); // Thursday 21:30 in Asia/Shanghai
  const f = fixture();
  try {
    f.store.setSetting('lifeEnabled', true);
    const plan = (title: string, at: string, status: 'done' | 'cancelled') => f.store.finishWake(f.store.schedule(title, 'life', Date.parse(at)).id, status);
    plan('Too long ago', '2026-10-25T14:00:00Z', 'done'); // Sunday 22:00, four days back
    plan('Buns at the corner shop', '2026-10-26T01:00:00Z', 'done');
    plan('Walk the boardwalk', '2026-10-26T07:00:00Z', 'cancelled');
    plan('Buns at the corner shop', '2026-10-27T01:00:00Z', 'done');
    plan('Stayed up drawing', '2026-10-27T17:30:00Z', 'done'); // Wednesday 01:30 still belongs to Tuesday
    // Scheduled again for the same time, then done.
    plan('Get up', '2026-10-29T01:30:00Z', 'cancelled'); plan('Get up', '2026-10-29T01:30:00Z', 'cancelled'); plan('Get up', '2026-10-29T01:30:00Z', 'done');
    let prompt = '';
    f.faux.setResponses([context => { prompt = JSON.stringify(context.messages.findLast(message => JSON.stringify(message).includes('New environment observations'))); return answer('Rest'); }]);
    f.store.schedule('Free time', 'life', Date.now()); f.store.enqueueDue(); await f.brain.run(f.store.claim(10)!);
    const plans = (JSON.parse(prompt) as { content: { text?: string }[] }).content.flatMap(item => item.text?.split('\n\n') ?? []).find(text => text.startsWith('Your life plans'))!;
    assert.equal(plans, [
      'Your life plans from the past 3 days and today, by day. Vary your days rather than repeating the same few things:',
      '2026-10-26 Monday: 09:00 Buns at the corner shop; 15:00 Walk the boardwalk (cancelled)',
      '2026-10-27 Tuesday: 09:00 Buns at the corner shop; 01:30 Stayed up drawing',
      'Today, 2026-10-29 Thursday: 09:30 Get up',
    ].join('\n'));
  } finally { f.store.close(); }
});

test('the first life wake of a day sketches the day, which starts at 05:00 rather than midnight', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-29T01:00:00Z') }); // 09:00 in Asia/Shanghai
  const f = fixture();
  try {
    f.cfg.life.allowFiction = false; f.restart();
    f.store.setSetting('lifeEnabled', true);
    // Drawing until 02:00 still belongs to the day before.
    const late = f.store.schedule('Stayed up drawing', 'life', Date.parse('2026-10-28T18:00:00Z')); f.store.finishWake(late.id, 'done');
    let prompt = ''; let request = '';
    f.faux.setResponses([context => { request = JSON.stringify(context); prompt = JSON.stringify(context.messages.findLast(message => JSON.stringify(message).includes('New environment observations'))); return answer('Rest'); }]);
    f.store.schedule('Free time', 'life', Date.now()); f.store.enqueueDue(); await f.brain.run(f.store.claim(10)!);
    assert.ok(prompt.includes('Sketch the day loosely: two or three things') && prompt.includes('Stayed up drawing'));
    assert.doesNotMatch(prompt, /fictional daily life/);
    assert.ok(!request.includes('Mark fictional daily life'));
  } finally { f.store.close(); }
});

test('only the first perceived life wake after 05:00 suggests sketching the day, including free time and across restarts', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-03-08T08:59:00Z') }); // 04:59 in New York after the spring clock change
  const f = fixture();
  try {
    f.cfg.timeZone = 'America/New_York';
    f.restart();
    f.store.setSetting('lifeEnabled', true);
    const wake = async (scheduled = false) => {
      const now = Date.now();
      if (scheduled) {
        f.store.schedule('Practice', 'life', now);
        f.store.enqueueDue();
      } else {
        f.store.receive({ key: `free-time:${now}`, kind: 'wake', at: now, text: 'Free time', payload: { wakeKind: 'life', freeTime: true } });
      }
      let prompt = '';
      f.faux.setResponses([context => {
        prompt = JSON.stringify(context.messages.findLast(message => JSON.stringify(message).includes('New environment observations')));
        return answer('Rest');
      }]);
      await f.brain.run(f.store.claim(10)!);
      assert.ok(prompt.includes('Local time:'));
      return prompt.includes('first life wake today');
    };
    assert.equal(await wake(), true);
    t.mock.timers.tick(60_000);
    assert.equal(await wake(), true);
    t.mock.timers.tick(3_600_000);
    f.restart();
    assert.equal(await wake(), false);
    t.mock.timers.tick(3_600_000);
    assert.equal(await wake(true), false);
  } finally { f.store.close(); }
});

test('a free-time wake opens like any life wake, says when no pursuits are under way, and rest can be marked on the wake to get up for', async () => {
  const f = fixture(); const runtime = new LifeRuntime(f.cfg, f.store, f.brain);
  try {
    f.store.setSetting('lifeEnabled', true);
    f.store.schedule('Practice the chorus', 'life', Date.now() + 86_400_000);
    let prompt = ''; let request = '';
    const getUp = new Date(Date.now() + 8 * 3_600_000).toISOString();
    f.faux.setResponses([
      context => { request = JSON.stringify(context); prompt = JSON.stringify(context.messages.findLast(message => JSON.stringify(message).includes('New environment observations'))); return answer(call('schedule_activity', { title: 'Get up', kind: 'life', at: getUp, rest: true })); },
      answer('Sleep'),
    ]);
    runtime.start(); await runtime.idle();
    assert.ok(prompt.includes('Free time: your chats have been quiet') && prompt.includes('Online activities') && prompt.includes('You have no pursuits under way'));
    assert.ok(request.includes('set rest on the activity you will wake for') && request.includes('comes back to mind later only if you save it with remember'));
    assert.deepEqual(f.store.wakes().map(wake => [wake.title, wake.rest]), [['Get up', true], ['Practice the chorus', undefined]]);
  } finally { await runtime.stop(); f.store.close(); }
});

test('pursuits carry across days and fresh contexts, stay fictional once fictional, and need life mode to advance', async () => {
  const f = fixture();
  try {
    assert.equal(f.cfg.life.allowFiction, true);
    event(f.store, 'Hello');
    f.faux.setResponses([answer(call('update_pursuit', { title: 'Learning a hard song', progress: 'Just started', fictional: true })), answer('Rest')]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.store.pursuits().length, 0);
    f.store.setSetting('lifeEnabled', true);
    event(f.store, 'Hello again');
    f.faux.setResponses([answer(call('update_pursuit', { title: 'Learning a hard song', progress: 'The chorus high note still cracks', fictional: true })), answer('Rest')]);
    await f.brain.run(f.store.claim(10)!);
    const [pursuit] = f.store.pursuits();
    assert.equal(pursuit?.fictional, true);
    f.store.bumpGeneration(); // A fresh working context must still be given the pursuit.
    event(f.store, 'How is the song going', 200);
    f.faux.setResponses([
      context => { assert.ok(JSON.stringify(context).includes('The chorus high note still cracks')); return answer(call('update_pursuit', { id: pursuit!.id, title: 'Learning a hard song', progress: 'Finally hit the high note', fictional: false })); },
      answer(call('finish_pursuit', { id: pursuit!.id, status: 'done' })), answer('Done'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.store.pursuits().length, 0);
    const row = f.store.db.prepare('SELECT * FROM pursuits WHERE id=?').get(pursuit!.id)!;
    assert.equal(row.status, 'done'); assert.equal(row.progress, 'Finally hit the high note'); assert.equal(row.fictional, 1);
  } finally { f.store.close(); }
});

test('fictional daily life is allowed by default for update_pursuit and remember, while explicit allowFiction=false still blocks both', async () => {
  const allowed = fixture();
  try {
    assert.equal(allowed.cfg.life.allowFiction, true);
    allowed.store.setSetting('lifeEnabled', true);
    event(allowed.store, 'Quiet evening');
    let firstRequest = '';
    allowed.faux.setResponses([
      context => {
        firstRequest = JSON.stringify(context);
        return answer([
          call('update_pursuit', {
            title: '写给日常和朋友们的迷你专辑草稿',
            progress: '刚把今年的年度歌单列完存进 notes/2026年度歌单.md',
            fictional: true,
          }),
          call('remember', {
            kind: 'experience', fictional: true,
            title: '傍晚散步',
            content: '路过旧唱片店听到一段喜欢的吉他前奏',
            importance: 4,
          }),
        ]);
      },
      answer('Noted'),
    ]);
    await allowed.brain.run(allowed.store.claim(10)!);
    assert.ok(firstRequest.includes('Mark fictional daily life'));
    assert.ok(firstRequest.includes('\\"allowFiction\\":true'));
    assert.equal(allowed.store.pursuits().length, 1);
    assert.equal(allowed.store.pursuits()[0]?.title, '写给日常和朋友们的迷你专辑草稿');
    assert.equal(allowed.store.pursuits()[0]?.fictional, true);
    assert.equal(allowed.store.search('旧唱片店').filter(m => m.fictional).length, 1);
  } finally { allowed.store.close(); }

  const disabled = fixture();
  try {
    disabled.cfg.life.allowFiction = false;
    disabled.restart();
    disabled.store.setSetting('lifeEnabled', true);
    event(disabled.store, 'Quiet evening');
    let disabledRequest = '';
    let toolResultsText = '';
    disabled.faux.setResponses([
      context => {
        disabledRequest = JSON.stringify(context);
        return answer([
          call('update_pursuit', {
            title: '写给日常和朋友们的迷你专辑草稿',
            progress: '刚把今年的年度歌单列完存进 notes/2026年度歌单.md',
            fictional: true,
          }),
          call('remember', {
            kind: 'experience',
            fictional: true,
            title: '傍晚散步',
            content: '路过旧唱片店听到一段喜欢的吉他前奏',
            importance: 4,
          }),
          call('update_pursuit', {
            title: '整理真实歌单笔记',
            progress: '先列好今年实际听过的曲目',
            fictional: false,
          }),
        ]);
      },
      context => {
        toolResultsText = JSON.stringify(context.messages.filter(message => message.role === 'toolResult'));
        return answer('Understood');
      },
    ]);
    await disabled.brain.run(disabled.store.claim(10)!);
    assert.ok(!disabledRequest.includes('Mark fictional daily life'));
    assert.ok(disabledRequest.includes('\\"allowFiction\\":false'));
    assert.match(toolResultsText, /Fictional daily life is disabled; fictional pursuits cannot be kept\./);
    assert.match(toolResultsText, /Fictional daily life is disabled; fictional experiences and derived content cannot be saved\./);
    assert.equal(disabled.store.pursuits().length, 1);
    assert.equal(disabled.store.pursuits()[0]?.title, '整理真实歌单笔记');
    assert.equal(disabled.store.pursuits()[0]?.fictional, false);
    assert.equal(disabled.store.search('旧唱片店').length, 0);
  } finally { disabled.store.close(); }
});

test('remember and update_pursuit tool schemas omit fiction fields when allowFiction is false and expose them when true', async () => {
  const allowed = fixture();
  try {
    assert.equal(allowed.cfg.life.allowFiction, true);
    const rememberAllowed = allowed.tools.current().find(tool => tool.name === 'remember')!;
    const pursuitAllowed = allowed.tools.current().find(tool => tool.name === 'update_pursuit')!;
    const rememberAllowedSchema = rememberAllowed.parameters as { properties: Record<string, any> };
    const pursuitAllowedSchema = pursuitAllowed.parameters as { properties: Record<string, any>; required?: string[] };
    const allowedKinds = (rememberAllowedSchema.properties.kind.anyOf as Array<{ const: string }>).map(item => item.const);
    assert.ok(!allowedKinds.includes('fiction'));
    assert.ok('fictional' in rememberAllowedSchema.properties);
    assert.match(rememberAllowed.description, /fictional: true/);
    assert.ok('fictional' in pursuitAllowedSchema.properties);
    assert.ok(pursuitAllowedSchema.required?.includes('fictional'));
  } finally { allowed.store.close(); }

  const disabled = fixture();
  try {
    disabled.cfg.life.allowFiction = false;
    disabled.restart();
    disabled.store.setSetting('lifeEnabled', true);
    const rememberDisabled = disabled.tools.current().find(tool => tool.name === 'remember')!;
    const reviewRememberDisabled = forReview(disabled.tools).current().find(tool => tool.name === 'remember')!;
    const pursuitDisabled = disabled.tools.current().find(tool => tool.name === 'update_pursuit')!;
    for (const rememberTool of [rememberDisabled, reviewRememberDisabled]) {
      const schema = rememberTool.parameters as { properties: Record<string, any> };
      const kinds = (schema.properties.kind.anyOf as Array<{ const: string }>).map(item => item.const);
      assert.ok(!kinds.includes('fiction'));
      assert.ok(!('fictional' in schema.properties));
      assert.doesNotMatch(rememberTool.description, /\bfiction\b|\bfictional\b/i);
      assert.match(rememberTool.description, /Use note for personal diary entries and notes\./);
    }
    const pursuitSchema = pursuitDisabled.parameters as { properties: Record<string, any>; required?: string[] };
    assert.ok(!('fictional' in pursuitSchema.properties));
    assert.ok(!(pursuitSchema.required ?? []).includes('fictional'));
    assert.doesNotMatch(pursuitDisabled.description, /\bfiction\b|\bfictional\b/i);

    // Omitting fictional when allowFiction=false succeeds and records fictional=false.
    event(disabled.store, 'Quiet evening');
    disabled.faux.setResponses([
      answer(call('update_pursuit', {
        title: '整理真实歌单笔记',
        progress: '列好了本周听过的专辑',
      })),
      answer('Done'),
    ]);
    await disabled.brain.run(disabled.store.claim(10)!);
    assert.equal(disabled.store.pursuits().length, 1);
    assert.equal(disabled.store.pursuits()[0]?.title, '整理真实歌单笔记');
    assert.equal(disabled.store.pursuits()[0]?.fictional, false);
  } finally { disabled.store.close(); }
});

test('memory maintenance continues with life mode disabled and runs apart from the main brain', async () => {
  const f = fixture(); const runtime = new LifeRuntime(f.cfg, f.store, f.brain, f.reviewer);
  try {
    f.cfg.memory.reflectionEveryEvents = 1;
    const source = event(f.store, 'A group member mentioned reading an interesting book today'); f.store.acknowledge(f.store.claim(1)!.batchId);
    f.reviewFaux.setResponses([
      context => { assert.match(JSON.stringify(context), /memory_maintenance/); return answer(call('remember', { kind: 'experience', title: 'Reading discussion', content: 'Heard a group member share thoughts on reading', importance: 6, sources: [source.id] })); }, answer('Consolidation completed'),
    ]);
    runtime.start(); await runtime.idle();
    assert.equal(f.store.settings().lifeEnabled, false); assert.equal(f.store.search('reading').length, 1); assert.equal(f.sent.length, 0);
    // No thought took it up, and the review left its context behind when it ended.
    assert.equal(f.faux.state.callCount, 0); assert.equal(f.store.pending(), 0);
    assert.equal(f.reviewer.agent.state.messages.length, 1);
    assert.ok(f.store.logs().some(log => log.kind === 'review_finished'));
  } finally { await runtime.stop(); f.store.close(); }
});

test('a batch of successful messages, reactions, or pokes ends the thought; another tool or a failure keeps it going', async () => {
  const f = fixture();
  try {
    event(f.store); f.faux.setResponses([answer([call("chat_main__send_message", { group_id: 100, message: textMsg('Hi') }), call("chat_main__nudge_member", { group_id: 100, user_id: 7 })]), answer('Must not be called')]);
    await f.brain.run(f.store.claim(10)!); assert.equal(f.faux.state.callCount, 1);
    event(f.store); f.faux.setResponses([answer([call("chat_main__send_message", { group_id: 100, message: textMsg('Noted') }), call('set_activity', { activity: 'Chatting' })]), answer('Rest')]);
    await f.brain.run(f.store.claim(10)!); assert.equal(f.faux.state.callCount, 3);
    // Something remembered beside a message is part of the reply and ends the thought with it (ADR-0028).
    const said = event(f.store); f.faux.setResponses([answer([call("chat_main__send_message", { group_id: 100, message: textMsg('Got it') }), call('remember', { kind: 'experience', content: 'They said hello', sources: [said.id] })]), answer('Must not be called')]);
    await f.brain.run(f.store.claim(10)!); assert.equal(f.faux.state.callCount, 4);
  } finally { f.store.close(); }
  const failing = fixture({ execute: async () => { throw new ActionNotDispatchedError('Test chat is not connected'); } });
  try {
    event(failing.store); failing.faux.setResponses([answer(call("chat_main__send_message", { group_id: 100, message: textMsg('Hi') })), answer('Try later')]);
    await failing.brain.run(failing.store.claim(10)!); assert.equal(failing.faux.state.callCount, 2);
  } finally { failing.store.close(); }
});

test('a reply from the person being answered cancels the call deciding the reply, keeps finished turns, and starts the next thought', async () => {
  const f = fixture(); const runtime = new LifeRuntime(f.cfg, f.store, f.brain); const calling = deferred();
  try {
    say(f.store, 'What are you having for dinner?');
    f.faux.setResponses([
      answer(call('set_activity', { activity: 'Chatting about dinner' })),
      deciding(calling, 'Stale reply'),
      context => {
        const seen = JSON.stringify(context.messages);
        assert.match(seen, /Did you never eat xiaolongbao/); assert.match(seen, /Chatting about dinner/); assert.doesNotMatch(seen, /Stale reply/);
        return answer(call("chat_main__send_private", { user_id: 7, message: textMsg('Fresh reply') }));
      },
    ]);
    runtime.start(); await calling.promise;
    say(f.store, 'Did you never eat xiaolongbao?'); await runtime.tick(); await runtime.idle();
    assert.equal(f.sent.length, 0); assert.equal(f.store.pending(), 1); assert.equal(f.store.processedCount(), 1);
    assert.equal((f.store.logs().find(log => log.kind === 'thought_preempted')?.data as { phase: string }).phase, 'calling');
    await runtime.tick(); await runtime.idle();
    assert.deepEqual(f.sent.map(item => item.args.message), [textMsg('Fresh reply')]); assert.equal(f.store.processedCount(), 2);
    assert.ok(!f.store.logs().some(log => log.kind === 'thought_error'));
  } finally { await runtime.stop(); f.store.close(); }
});

test('a call that fails after the thought acted keeps what it did, and what it had not yet decided on comes again', async () => {
  const reading = deferred(); const release = deferred();
  const f = fixture({ execute: async kind => { if (kind === 'get_message') { reading.resolve(); await release.promise; } return { message_id: -42 }; } });
  try {
    const first = event(f.store, 'Do you remember what I said?');
    f.faux.setResponses([
      answer(call('chat_main__get_message', { message_id: -42 })),
      answer('', { stopReason: 'error', errorMessage: 'The interaction ended as failed.' }),
    ]);
    const work = f.brain.run(f.store.claim(10)!); await reading.promise;
    const later = event(f.store, 'Hello?'); assert.equal(await f.brain.steer(f.store.claim(10)!), true);
    release.resolve();
    await assert.rejects(work, /The interaction ended as failed/);
    // The first observation was decided on; the steered one entered only the failed call.
    assert.equal(f.store.event(first.id)?.status, 'processed'); assert.equal(f.store.event(later.id)?.status, 'processing');
    const kept = JSON.stringify(f.brain.agent.state.messages);
    assert.match(kept, /chat_main__get_message/); assert.doesNotMatch(kept, /Hello\?/);
    assert.equal((f.store.logs().find(log => log.kind === 'thought_turns_kept')?.data as { turns: number }).turns, 1);
    f.store.releaseClaims(); f.restart();
    f.faux.setResponses([context => { assert.match(JSON.stringify(context.messages), /Do you remember what I said\?.*chat_main__get_message.*Hello\?/); return answer('Read it'); }]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.store.event(later.id)?.status, 'processed');
  } finally { release.resolve(); f.store.close(); }
});

test('a thought whose first call fails rolls back whole and its observation comes again', async () => {
  const f = fixture();
  try {
    event(f.store, 'Earlier'); f.faux.setResponses([answer(call('set_activity', { activity: 'Listening' })), answer('')]);
    await f.brain.run(f.store.claim(10)!);
    const before = JSON.stringify(f.brain.agent.state.messages);
    const source = event(f.store, 'Are you there?');
    f.faux.setResponses([answer('', { stopReason: 'error', errorMessage: 'The interaction ended as failed.' })]);
    await assert.rejects(f.brain.run(f.store.claim(10)!), /The interaction ended as failed/);
    assert.equal(f.store.event(source.id)?.status, 'processing'); assert.equal(JSON.stringify(f.brain.agent.state.messages), before);
    assert.ok(!f.store.logs().some(log => log.kind === 'thought_turns_kept'));
  } finally { f.store.close(); }
});

test('a cancelled thought leaves its images in view for the next thought, which folds them when it ends', async () => {
  const f = fixture(); const calling = deferred();
  try {
    say(f.store, 'Look at this'); f.faux.setResponses([answer('Seen')]);
    await f.brain.run(f.store.claim(10)!);
    // Loading an image needs a public URL, so place an observed image in the working context directly.
    f.brain.agent.state.messages.push({ role: 'observation', batchId: 'b:image', eventIds: ['e:image'], lifeOnly: false, timestamp: Date.now(), content: [{ type: 'text', text: 'The following is image 0 from event e:image' }, { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }] });
    say(f.store, 'What do you think?'); f.faux.setResponses([deciding(calling, 'unused')]);
    const work = f.brain.run(f.store.claim(10)!); await calling.promise;
    say(f.store, 'Who am I to you?'); const preempting = f.store.claim(10)!;
    assert.equal(await f.brain.steer(preempting), false); f.store.releaseBatch(preempting.batchId); await work;
    // Replies fold at every end (ADR-0024); images wait for the thought that decides again.
    assert.ok(!f.store.logs().some(log => log.kind === 'context_folded' && (log.data as { images?: number }).images));
    f.restart();
    f.faux.setResponses([context => { assert.match(JSON.stringify(context.messages), /aGVsbG8=/); return answer(call("chat_main__send_private", { user_id: 7, message: textMsg('A cute cat') })); }]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(f.sent.map(item => item.args.message), [textMsg('A cute cat')]);
    assert.doesNotMatch(JSON.stringify(f.brain.agent.state.messages), /aGVsbG8=/);
    assert.equal((f.store.logs().find(log => log.kind === 'context_folded')?.data as { images?: number }).images, 1);
  } finally { f.store.close(); }
});

test('a cancelled thought keeps what it looked up for the thought that decides again', async () => {
  const f = fixture(); const calling = deferred();
  try {
    say(f.store, 'What was that song?');
    f.faux.setResponses([answer(call('recall', { query: 'that song' })), deciding(calling, 'unused')]);
    const work = f.brain.run(f.store.claim(10)!); await calling.promise;
    say(f.store, 'Never mind'); const preempting = f.store.claim(10)!;
    assert.equal(await f.brain.steer(preempting), false); f.store.releaseBatch(preempting.batchId); await work;
    // Only a thought that came to its own end drops lookups that led to nothing (ADR-0024).
    assert.ok(f.brain.agent.state.messages.some(message => message.role === 'toolResult' && message.toolName === 'recall'));
    assert.ok(!f.store.logs().some(log => log.kind === 'context_folded' && (log.data as { lookups?: number }).lookups));
  } finally { f.store.close(); }
});

test('in a group only a mention of or reply to the digital life cancels the call; other messages steer at the boundary', async () => {
  const f = fixture(); const groupMessage = (actorId: number, text: string, segments: unknown[]) => f.store.receive(chatEvent({ key: crypto.randomUUID(), kind: 'message', at: Date.now(), text, groupId: 100, actorId, payload: { message: segments } }, f.store))!;
  try {
    const earlier = beginAction(f.store, 'earlier-send', "chat_main__send_message", { group_id: 100, message: 'Tea is nice' }, []);
    finishSend(f.store, earlier.action, { message_id: -42 });
    for (const addressed of [[{ type: 'at', data: { id: '900' } }, { type: 'text', data: { text: ' you?' } }], [{ type: 'reply', data: { id: '-42' } }, { type: 'text', data: { text: 'Which tea?' } }]]) {
      const calling = deferred();
      event(f.store, 'Anyone like tea?', 100); f.faux.setResponses([deciding(calling, 'unused')]);
      const work = f.brain.run(f.store.claim(10)!); await calling.promise;
      groupMessage(8, 'I prefer coffee', [{ type: 'text', data: { text: 'I prefer coffee' } }]);
      assert.equal(await f.brain.steer(f.store.claim(10)!), true);
      groupMessage(8, 'addressed', addressed);
      const preempting = f.store.claim(10)!;
      assert.equal(await f.brain.steer(preempting), false); f.store.releaseBatch(preempting.batchId);
      await work; f.store.releaseClaims();
      assert.equal(f.store.pending(), 2); f.store.acknowledge(f.store.claim(10)!.batchId);
    }
    assert.equal(f.sent.length, 0); assert.equal(f.store.logs().filter(log => log.kind === 'thought_preempted').length, 2);
  } finally { f.store.close(); }
});

test('a message that arrives while tools run skips sends to that chat not yet made, and the model decides again', async () => {
  const poked = deferred(); const release = deferred(); const sent: unknown[] = [];
  const f = fixture({ execute: async (kind, args) => { sent.push(args.message ?? kind); if (kind === 'nudge') { poked.resolve(); await release.promise; } return { message_id: -42 }; } });
  try {
    say(f.store, 'Guess what I had');
    f.faux.setResponses([
      answer([call("chat_main__nudge", { user_id: 7 }), call("chat_main__send_private", { user_id: 7, message: textMsg('Stale guess') })]),
      context => { const seen = JSON.stringify(context.messages); assert.match(seen, /Not sent/); assert.match(seen, /It was hotpot/); return answer(call("chat_main__send_private", { user_id: 7, message: textMsg('Hotpot, nice') })); },
    ]);
    const work = f.brain.run(f.store.claim(10)!); await poked.promise;
    say(f.store, 'It was hotpot'); assert.equal(await f.brain.steer(f.store.claim(10)!), true);
    release.resolve(); await work;
    assert.deepEqual(sent, ['nudge', textMsg('Hotpot, nice')]);
    assert.equal((f.store.logs().find(log => log.kind === 'thought_preempted')?.data as { phase: string }).phase, 'acting');
  } finally { release.resolve(); f.store.close(); }
});

test('a message whose observation is still being prepared when the tools finish stops the call that decides without it', async () => {
  const poked = deferred(); const release = deferred(); const preparing = deferred(); const prepared = deferred(); const deciding = deferred(); const giveUp = deferred(); const sent: unknown[] = [];
  // Preparing an observation can take seconds while its images download; here an app hook stands in for the download.
  const slow = defineApp({
    id: 'slow',
    apiVersion: 3,
    setup(ctx) {
      ctx.emojiNames?.({
        known: () => ({}),
        load: async events => {
          if (events?.some(event => event.text === 'It was hotpot') && !f.store.logs().some(log => log.kind === 'thought_preempted' && (log.data as { phase: string }).phase !== 'acting')) {
            preparing.resolve();
            await prepared.promise;
          }
          return {};
        },
      });
    },
  });
  const f = fixture({ execute: async (kind, args) => { sent.push(args.message ?? kind); if (kind === 'nudge') { poked.resolve(); await release.promise; } return { message_id: -42 }; } }, undefined, undefined, () => [slow]);
  try {
    say(f.store, 'Guess what I had');
    f.faux.setResponses([
      answer([call("chat_main__nudge", { user_id: 7 }), call("chat_main__send_private", { user_id: 7, message: textMsg('Stale guess') })]),
      async (context, options) => {
        assert.doesNotMatch(JSON.stringify(context.messages), /It was hotpot/); deciding.resolve();
        await Promise.race([new Promise(resolve => options?.signal?.addEventListener('abort', resolve)), giveUp.promise]);
        return answer(call("chat_main__send_private", { user_id: 7, message: textMsg('Stale guess again') }));
      },
    ]);
    const work = f.brain.run(f.store.claim(10)!); await poked.promise;
    say(f.store, 'It was hotpot'); const arrived = f.store.claim(10)!;
    const steering = f.brain.steer(arrived); await preparing.promise;
    release.resolve(); await deciding.promise; prepared.resolve();
    assert.equal(await steering, false); f.store.releaseBatch(arrived.batchId); await work;
    f.faux.setResponses([context => { assert.match(JSON.stringify(context.messages), /It was hotpot/); return answer(call("chat_main__send_private", { user_id: 7, message: textMsg('Hotpot, nice') })); }]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(sent, ['nudge', textMsg('Hotpot, nice')]);
    // The send it made stale and the call stopped afterwards are one preemption.
    assert.deepEqual(f.store.logs().filter(log => log.kind === 'thought_preempted').map(log => (log.data as { phase: string }).phase).sort(), ['acting', 'calling']);
  } finally { release.resolve(); prepared.resolve(); giveUp.resolve(); f.store.close(); }
});

test('after maxPreemptions in a row the next decision is carried out as made', async () => {
  const f = fixture(); f.cfg.limits.maxPreemptions = 1; const cancelled = deferred(); const calling = deferred(); const release = deferred();
  try {
    say(f.store, 'One');
    f.faux.setResponses([deciding(cancelled, 'unused')]);
    const first = f.brain.run(f.store.claim(10)!); await cancelled.promise;
    say(f.store, 'Two'); const preempting = f.store.claim(10)!;
    assert.equal(await f.brain.steer(preempting), false); f.store.releaseBatch(preempting.batchId); await first;
    f.faux.setResponses([async () => { calling.resolve(); await release.promise; return answer(call("chat_main__send_private", { user_id: 7, message: textMsg('As decided') })); }, answer('Quiet')]);
    const second = f.brain.run(f.store.claim(10)!); await calling.promise;
    say(f.store, 'Three'); assert.equal(await f.brain.steer(f.store.claim(10)!), true);
    release.resolve(); await second;
    assert.deepEqual(f.sent.map(item => item.args.message), [textMsg('As decided')]);
    assert.equal(f.store.logs().filter(log => log.kind === 'thought_preempted').length, 1);
  } finally { release.resolve(); f.store.close(); }
});

test('a waking model call sees all held groups together with the message that woke her', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01T14:30:00Z') });
  const f = fixture(); f.store.bindPlatformAccount('chat_main', { platform: 'chat', accountId: String(900) }); f.store.setSetting('lifeEnabled', true);
  f.cfg.life.freeTime.enabled = false; f.cfg.limits.batchSize = 1;
  const runtime = new LifeRuntime(f.cfg, f.store, f.brain);
  let calls = 0;
  try {
    f.store.schedule('Get up', 'life', Date.now() + 8 * 3_600_000, [], true);
    runtime.start(); await runtime.idle();
    event(f.store, 'The topic before the mention'); event(f.store, 'News from the other group', 200);
    await runtime.tick(); await runtime.idle();
    assert.equal(f.store.dailyCalls(), 0);
    t.mock.timers.tick(1000);
    // A remote clock slightly ahead must not let the backlog displace the waking message.
    f.store.receive(chatEvent({ key: 'waking', kind: 'message', at: Date.now() + 1000, groupId: 100, actorId: 7, text: 'Are you asleep?', payload: { message: [{ type: 'at', data: { id: '900' } }, { type: 'text', data: { text: 'Are you asleep?' } }] } }, f.store));
    f.faux.setResponses([context => {
      calls++;
      const observed = JSON.stringify(context.messages.findLast(message => JSON.stringify(message).includes('New environment observations')));
      assert.match(observed, /Are you asleep\?/);
      assert.match(observed, /Chat record of chat:900:group:100/); assert.match(observed, /The topic before the mention/);
      assert.match(observed, /Chat record of chat:900:group:200/); assert.match(observed, /News from the other group/);
      return answer('I heard you');
    }]);
    await runtime.tick(); await runtime.idle();
    assert.equal(calls, 1); assert.equal(f.store.pending(), 0);
  } finally { await runtime.stop(); f.store.close(); }
});

test('when a rest ends, the group chat it held comes in one observation as a chat record, without its earliest lines beyond the budget', async () => {
  const f = fixture();
  try {
    const from = Date.now() - 3_600_000;
    const night = Array.from({ length: 40 }, (_, index) => f.store.receive(chatEvent({ key: crypto.randomUUID(), kind: 'message', at: from + index * 60_000, text: `Night ${index}`, groupId: 100, actorId: 7, payload: { message_type: 'group', sender: { nickname: 'Owl' }, message: [{ type: 'text', data: { text: `Night ${index}` } }] } }, f.store))!);
    f.store.setAside(night.map(item => item.id));
    const until = Date.now();
    f.store.receive(chatEvent({ key: 'rest:1', kind: 'rest_backlog', at: until, text: 'While you rested, group chat waited. Its record follows.', payload: { since: from, until, chats: [{ conversation: "chat:900:group:100", from, messages: 40, notices: 0 }] } }, f.store));
    f.faux.setResponses([context => {
      const text = JSON.stringify(context.messages);
      assert.match(text, /Chat record of chat:900:group:100, from .* through .*/);
      assert.match(text, /Owl chat:user:7: Night 0\b/); assert.match(text, /Owl chat:user:7: Night 39\b/);
      assert.equal(text.match(/"kind":"message"/g), null);
      return answer('Good morning');
    }]);
    await f.brain.run(f.store.claim(20)!);
    const record = new ChatRecord(f.store, "chat:900:group:100").span(from, until, 60);
    assert.ok(record.omitted > 0);
    assert.doesNotMatch(record.text, /Night 0\b/); assert.match(record.text, /Night 39\b/);
  } finally { f.store.close(); }
});

test('a thought cites what it had in view, not what earlier thoughts in the same working context saw', async () => {
  const f = fixture();
  try {
    f.cfg.memory.recentEvents = 0; // Recent events are in view of every thought; leave only what each one observed.
    const first = event(f.store, 'First message');
    f.faux.setResponses([answer(call('chat_main__send_message', { group_id: 100, message: textMsg('One') }))]);
    await f.brain.run(f.store.claim(10)!);
    const second = event(f.store, 'Second message');
    f.faux.setResponses([
      context => { assert.ok(JSON.stringify(context).includes('First message')); return answer([call('schedule_activity', { title: 'Follow up', kind: 'commitment', at: new Date(Date.now() + 86_400_000).toISOString() }), call('chat_main__send_message', { group_id: 100, message: textMsg('Two') })]); },
      answer('Rest'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    const sources = (message: string) => f.store.actions().find(action => JSON.stringify(action.args.message) === JSON.stringify(textMsg(message)))!.sources;
    assert.deepEqual(sources('One'), [first.id]); assert.deepEqual(sources('Two'), [second.id]);
    const plan = f.store.wakes()[0]!;
    const cites = (id: string) => f.store.revisionReach(id).cites.some(item => item.id === plan.id);
    assert.equal(cites(first.id), false);
    assert.equal(cites(second.id), true);
  } finally { f.store.close(); }
});

test('pausing, resuming, and the life switch keep the working context; a change to what it holds still starts a fresh one', async () => {
  const f = fixture(); const runtime = new LifeRuntime(f.cfg, f.store, f.brain);
  try {
    // What stays of a thought that did nothing is what she noted (ADR-0024), so a note marks this working context.
    event(f.store, 'Do you know this tune?'); f.faux.setResponses([answer('Humming it quietly to herself')]);
    await f.brain.run(f.store.claim(10)!);
    runtime.control('pause'); runtime.control('resume'); runtime.control('life', true); runtime.control('life', false);
    event(f.store, 'Still there?');
    f.faux.setResponses([context => { assert.match(JSON.stringify(context.messages), /Humming it quietly to herself/); return answer('Yes'); }]);
    await f.brain.run(f.store.claim(10)!);
    // A restart after a pause continues it as well.
    runtime.control('pause'); f.restart(); handleControl(f.store, { args: ['resume'] });
    event(f.store, 'And after a restart?');
    f.faux.setResponses([context => { assert.match(JSON.stringify(context.messages), /Humming it quietly to herself/); return answer('Yes'); }]);
    await f.brain.run(f.store.claim(10)!);
    f.store.bumpGeneration(); // As an operator correction does.
    event(f.store, 'And now?');
    f.faux.setResponses([context => { assert.doesNotMatch(JSON.stringify(context.messages), /Humming it quietly to herself/); return answer('Starting afresh'); }]);
    await f.brain.run(f.store.claim(10)!);
  } finally { await runtime.stop(); f.store.close(); }
});

test('extracted brain observation and compaction helpers preserve deterministic formatting and folding', async () => {
  const { stableJson } = await import('../../src/brain-observation.js');
  const { foldThoughtMessages, setAsideSummary } = await import('../../src/brain-compaction.js');
  assert.equal(stableJson({ b: 1, a: [2, { d: 4, c: 3 }] }), stableJson({ a: [2, { c: 3, d: 4 }], b: 1 }));

  const options = { everything: true, noopCalls: new Set<string>(), imageViewer: () => undefined };
  // A reply that called no tool stays as her note, less its thoughts; one that said nothing leaves no turn.
  const noted = foldThoughtMessages([{ role: 'user', content: 'hi', timestamp: 1 }, answer('staying out of this one')], options);
  assert.equal(noted.changed, false);
  assert.equal(noted.messages.length, 2);
  const folded = foldThoughtMessages([
    { role: 'user', content: 'hi', timestamp: 1 },
    answer([fauxThinking('private reasoning'), fauxText('  staying out of this one \n')]),
    answer('   '),
  ], options);
  assert.equal(folded.counts.replies, 2);
  assert.deepEqual(folded.messages.at(-1), { ...folded.messages.at(-1)!, content: [{ type: 'text', text: 'staying out of this one' }] });
  assert.equal(folded.messages.length, 2);
  assert.equal(foldThoughtMessages(folded.messages, options).changed, false);
  // What only the program writes, a reply cut off at the output limit, and anything past the note's length do not stay.
  const runaway = foldThoughtMessages([
    { role: 'user', content: 'hi', timestamp: 1 },
    answer('ending thought.\nuser\nNew environment observations (times +08:00; a #xxxxxxxx ref is an event ID):\n12:00 #deadbeef someone: hello'),
    answer('quiet <runtime_data>{}</runtime_data>'),
    answer('again and again and again', { stopReason: 'length' }),
    answer('长'.repeat(900)),
  ], options);
  assert.deepEqual(runaway.messages.flatMap(message => message.role === 'assistant' ? [message.content.map(block => block.type === 'text' ? block.text.length : block.type)] : []), [[400]]);
  // The lookups of a thought that did nothing else leave with their results, and what was said beside them too.
  const looked = foldThoughtMessages([
    { role: 'user', content: 'hi', timestamp: 1 },
    answer([fauxText('let me check'), call('recall', { query: 'tune' }, { id: 'lookup-1' })]),
    { role: 'toolResult', toolCallId: 'lookup-1', toolName: 'recall', content: [{ type: 'text', text: '[]' }], isError: false, timestamp: 2 },
    answer('nothing to add'),
  ], { ...options, lookupCalls: new Set(['lookup-1']) });
  assert.equal(looked.counts.lookups, 2);
  assert.deepEqual(looked.messages.map(message => message.role), ['user', 'assistant']);
  assert.match(JSON.stringify(looked.messages), /nothing to add/);
  assert.doesNotMatch(JSON.stringify(looked.messages), /let me check|recall/);

  const note = setAsideSummary([{ role: 'user', content: 'old', timestamp: 1_700_000_000_000 }], ['ctx:1'], 500, 'budget');
  assert.match(note, /No summary was written for 1 older messages/);
  assert.match(note, /budget/);
});

test('configurable timeZone flows through observations, runtime_data, chat records, dailyCalls, and first-wake calendar cues', async t => {
  // 2026-10-01 09:00 America/New_York (EDT, -04:00) = 2026-10-01T13:00:00Z
  const now = Date.parse('2026-10-01T13:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const { calendarCues } = await import('../../src/brain-observation.js');
  const { ChatRecord } = await import('../../src/record.js');
  const f = fixture();
  try {
    f.cfg.timeZone = 'America/New_York';
    f.restart();
    f.store.setSetting('lifeEnabled', true);
    f.store.bindPlatformAccount('chat_main', { platform: 'chat', accountId: '900' });
    // Upcoming commitment within 48h appears; one 72h away does not.
    f.store.schedule('Send demo track to Xiaoyu', 'commitment', now + 24 * 3_600_000);
    f.store.schedule('Far future concert', 'commitment', now + 72 * 3_600_000);
    f.store.schedule('Morning life wake', 'life', now);
    f.store.enqueueDue(now);

    let obsText = '';
    let runtimeTimeZone = '';
    f.faux.setResponses([context => {
      const obsMsg = context.messages.findLast(m => JSON.stringify(m).includes('New environment observations'));
      obsText = JSON.stringify(obsMsg ?? '');
      const rd = context.messages.find(m => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('<runtime_data>'));
      if (rd && typeof rd.content === 'string') {
        runtimeTimeZone = JSON.parse(rd.content.slice('<runtime_data>'.length, rd.content.lastIndexOf('</runtime_data>'))).timeZone;
      }
      return answer('Plan noted');
    }]);
    await f.brain.run(f.store.claim(10)!);

    assert.equal(runtimeTimeZone, 'America/New_York');
    assert.ok(obsText.includes('times -04:00'));
    assert.ok(obsText.includes('Local time: 2026-10-01 Thursday 09:00 (America/New_York).'));
    assert.ok(obsText.includes('Calendar context (for awareness only): 2026-10-01 (Thursday; National Day).'));
    assert.ok(obsText.includes('Send demo track to Xiaoyu'));
    assert.ok(!obsText.includes('Far future concert'));

    // Verify pure-English lunar markers (Spring Festival 2026-02-17, Mid-Autumn 2026-09-25) and calendarMarkers modes.
    assert.deepEqual(calendarCues(Date.parse('2026-02-17T04:00:00Z'), 'Asia/Shanghai').markers, ['Spring Festival']);
    assert.deepEqual(calendarCues(Date.parse('2026-09-25T04:00:00Z'), 'Asia/Shanghai').markers, ['Mid-Autumn Festival']);
    assert.deepEqual(calendarCues(Date.parse('2026-10-01T13:00:00Z'), 'America/New_York', 'international').markers, []);
    assert.deepEqual(calendarCues(Date.parse('2026-10-01T13:00:00Z'), 'America/New_York', 'none').markers, []);
    assert.deepEqual(calendarCues(Date.parse('2026-01-15T00:00:00Z'), 'Asia/Singapore'), { date: '2026-01-15', weekday: 'Thursday', markers: [] });

    // ChatRecord formats timestamps in the configured timezone.
    event(f.store, 'Morning check-in');
    const page = new ChatRecord(f.store, 'chat:900:group:100', {}, undefined, undefined, [], 'America/New_York').page(now - 60_000, 10).text;
    assert.match(page, /from 2026-10-01T08:59:00\.000-04:00:/);
    assert.match(page, /Times are -04:00 \(America\/New_York\)\./);

    // dailyCalls respects timezone calendar day boundary (2026-10-01T03:59Z is still Sep 30 in NY, 04:00Z is Oct 1 in NY).
    const nyMidnight = Date.parse('2026-10-01T04:00:00Z');
    f.store.db.prepare('INSERT INTO calls VALUES (?,?,?)').run('call:ny-prev', nyMidnight - 1000, 'r1');
    assert.equal(f.store.dailyCalls(now, 'America/New_York'), 1, 'only the Oct 1 NY call counts for Oct 1 NY');
    assert.equal(f.store.dailyCalls(now, 'Asia/Shanghai'), 2, 'both calls fall on Oct 1 in Asia/Shanghai');
  } finally { f.store.close(); }
});

test('observe-only conversation policy blocks outgoing social actions cleanly while allowing reads and normal groups', async () => {
  const f = fixture();
  try {
    f.cfg.policies = { conversations: { 'chat:900:group:200': { mode: 'observe-only' } }, ignoredActors: [] };
    f.restart();
    f.store.bindPlatformAccount('chat_main', { platform: 'chat', accountId: '900' });
    event(f.store, 'Please post in group 200', 100);
    let errorResultText = '';
    f.faux.setResponses([
      answer(call('chat_main__send_message', { group_id: 200, message: textMsg('Should be blocked') })),
      context => {
        const last = context.messages.at(-1)!;
        errorResultText = JSON.stringify(last);
        return answer(call('chat_main__send_message', { group_id: 100, message: textMsg('Allowed in group 100') }));
      },
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.match(errorResultText, /Blocked by operator conversation policy.*chat:900:group:200.*observe-only/);
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0]!.args.group_id, 100);
    assert.equal(f.store.actions(10).filter(a => a.conversation === 'chat:900:group:200').length, 0);
  } finally { f.store.close(); }
});

test('schedule_activity supports watch on rest wakes and rejects watch without rest or during review', async () => {
  const f = fixture();
  try {
    f.store.setSetting('lifeEnabled', true);
    event(f.store, 'Going to nap');
    const due = new Date(Date.now() + 7_200_000).toISOString();
    let badResult = '';
    f.faux.setResponses([
      answer(call('schedule_activity', { title: 'No rest watch', kind: 'life', at: due, watch: { keywords: ['concert'] } })),
      context => {
        badResult = JSON.stringify(context.messages.at(-1));
        return answer(call('schedule_activity', { title: 'Nap', kind: 'life', at: due, rest: true, watch: { people: ['chat:user:7'], keywords: ['concert'] } }));
      },
      answer('Resting'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.match(badResult, /watch may only be set when rest is true/);
    const wakes = f.store.wakes();
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0]!.rest, true);
    assert.deepEqual(wakes[0]!.watch, { people: ['chat:user:7'], keywords: ['concert'] });
  } finally { f.store.close(); }
});

test('retiring an impression leaves an existing commitment and its evidence intact', async () => {
  const f = fixture();
  try {
    const src = event(f.store, 'My favorite city is Lisbon.');
    const imp = f.store.writeMemory({
      kind: 'impression', title: 'Favorite city', content: 'Lisbon', importance: 9,
      scope: 'person:chat:user:7', sources: [src.id],
    }, false);
    for (let i = 0; i < f.cfg.memory.recentEvents + 5; i++) event(f.store, 'filler ' + i);
    f.store.acknowledge(f.store.claim(100)!.batchId);
    event(f.store, 'Please remind me about my favorite city tomorrow');
    f.faux.setResponses([ctx => {
      const text = JSON.stringify(ctx);
      assert.ok(text.includes(imp.id) && !text.includes(src.id));
      const city = text.match(/Lisbon/)?.[0];
      assert.ok(city);
      return answer(call('schedule_activity', {
        kind: 'commitment', at: new Date(Date.now() + 86400000).toISOString(), title: 'remind about ' + city,
      }));
    }, answer('Done')]);
    await f.brain.run(f.store.claim(100)!);
    const [plan] = f.store.wakes();
    assert.equal(plan?.title, 'remind about Lisbon');
    assert.ok(f.store.revisionReach(imp.id).cites.some(item => item.id === plan.id));
    handleControl(f.store, { args: ['memory', 'retire', imp.id] });
    assert.equal(f.store.memory(imp.id)?.retired, true);
    assert.ok(f.store.event(src.id));
    assert.deepEqual(f.store.wakes(), [plan]);
  } finally { f.store.close(); }
});

test('recalling a message currently in view preempts an in-flight call so the model sees the recall before replying', async () => {
  const f = fixture();
  const calling = deferred();
  const giveUp = deferred();
  try {
    f.store.receive(chatEvent({
      key: 'msg-to-recall', kind: 'message', at: Date.now(), groupId: 100, actorId: 7, text: 'Oops wrong chat',
      payload: { message_type: 'group', message_id: 7777, message: [{ type: 'text', data: { text: 'Oops wrong chat' } }] },
    }, f.store));
    f.faux.setResponses([
      async (_context, options) => {
        calling.resolve();
        await Promise.race([new Promise(resolve => options?.signal?.addEventListener('abort', resolve)), giveUp.promise]);
        return answer(call('chat_main__send_message', { group_id: 100, message: textMsg('Replying to recalled msg') }));
      },
    ]);
    const first = f.brain.run(f.store.claim(10)!);
    await calling.promise;

    // Recall of the observed message_id 7777 preempts the in-flight LLM call.
    f.store.receive(chatEvent({
      key: 'recall-7777', kind: 'notice:retract', at: Date.now(), groupId: 100, actorId: 7, text: 'recalled 7777',
      payload: { group_id: 100, user_id: 7, operator_id: 7, message_id: 7777 },
    }, f.store));
    const recallBatch = f.store.claim(10)!;
    assert.equal(await f.brain.steer(recallBatch), false, 'recall of observed message must preempt');
    f.store.releaseBatch(recallBatch.batchId);
    await first;
    assert.equal(f.sent.length, 0, 'preempted reply to recalled message must not be sent');
    assert.equal(f.store.logs().filter(log => log.kind === 'thought_preempted').length, 1);

    // Next thought sees the recall notice cleanly.
    f.faux.setResponses([context => {
      assert.match(JSON.stringify(context.messages), /recalled/);
      return answer('Saw the recall, staying silent.');
    }]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.sent.length, 0);
  } finally { giveUp.resolve(); f.store.close(); }
});

test('a recall in a second group stops the first reply to a message steered into the current thought', async () => {
  const f = fixture();
  try {
    event(f.store, 'First group', 100);
    f.faux.setResponses([
      async () => {
        f.store.receive(chatEvent({
          key: 'second-group', kind: 'message', at: Date.now(), groupId: 200, actorId: 7, text: 'Wrong group',
          payload: { message_type: 'group', message_id: 42, message: [{ type: 'at', data: { id: '900' } }, ...textMsg('Wrong group')] },
        }, f.store));
        assert.equal(await f.brain.steer(f.store.claim(10)!), true);
        return answer('Nothing to add here.');
      },
      async context => {
        assert.match(JSON.stringify(context.messages), /Wrong group/);
        f.store.receive(chatEvent({
          key: 'recall-42', kind: 'notice:retract', at: Date.now(), groupId: 200, actorId: 7, text: 'recalled 42',
          payload: { group_id: 200, user_id: 7, operator_id: 7, message_id: 42 },
        }, f.store));
        const recall = f.store.claim(10)!;
        if (!await f.brain.steer(recall)) f.store.releaseBatch(recall.batchId);
        return answer(call('chat_main__send_message', { group_id: 200, message: textMsg('Reply to the withdrawn message') }));
      },
      answer('Saw the recall.'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.store.claim(10)?.events.map(item => item.key), ['recall-42']);
  } finally { f.store.close(); }
});

test('stripInvalidToolCalls drops unnamed tool calls and paired results while preserving valid calls and text', async () => {
  const { stripInvalidToolCalls } = await import('../../src/context.js');
  const clean = [
    { role: 'user' as const, content: 'hi', timestamp: 1 },
    answer(call('recall', { query: 'tea' }, { id: 'c-ok' })),
    { role: 'toolResult' as const, toolCallId: 'c-ok', toolName: 'recall', content: [{ type: 'text' as const, text: '[]' }], isError: false, timestamp: 2 },
  ];
  const unchanged = stripInvalidToolCalls(clean);
  assert.equal(unchanged.changed, 0);
  assert.equal(unchanged.messages, clean);

  // Pure unnamed tool call (with or without thinking) and its error result vanish completely.
  const onlyBad = stripInvalidToolCalls([
    { role: 'user', content: 'hi', timestamp: 1 },
    answer([fauxThinking('hmm'), call('', {}, { id: 'c-bad' })]),
    { role: 'toolResult', toolCallId: 'c-bad', toolName: '', content: [{ type: 'text', text: 'Tool  not found' }], isError: true, timestamp: 2 },
  ]);
  assert.equal(onlyBad.changed, 2);
  assert.equal(onlyBad.messages.length, 1);

  // Mixed valid + unnamed tool calls keep the valid call and its result, dropping only the invalid pair.
  const mixed = stripInvalidToolCalls([
    { role: 'user', content: 'hi', timestamp: 1 },
    answer([call('chat_main__send_message', { group_id: 100, message: textMsg('ok') }, { id: 'c-ok' }), call('   ', {}, { id: 'c-bad' })]),
    { role: 'toolResult', toolCallId: 'c-ok', toolName: 'chat_main__send_message', content: [{ type: 'text', text: '{"message_id":1}' }], isError: false, timestamp: 2 },
    { role: 'toolResult', toolCallId: 'c-bad', toolName: '   ', content: [{ type: 'text', text: 'Tool     not found' }], isError: true, timestamp: 3 },
  ]);
  assert.equal(mixed.changed, 2);
  assert.equal(mixed.messages.length, 3);
  assert.equal(mixed.messages[1]?.role, 'assistant');
  assert.deepEqual(
    mixed.messages[1]?.role === 'assistant' ? mixed.messages[1].content.map(b => b.type === 'toolCall' ? b.name : b.type) : [],
    ['chat_main__send_message'],
  );
  assert.equal(mixed.messages[2]?.role === 'toolResult' ? mixed.messages[2].toolName : '', 'chat_main__send_message');

  // Visible text beside an unnamed tool call stays as a normal stop reply.
  const textWithBad = stripInvalidToolCalls([
    { role: 'user', content: 'hi', timestamp: 1 },
    answer([fauxText('staying quiet'), call('', {}, { id: 'c-bad' })]),
    { role: 'toolResult', toolCallId: 'c-bad', toolName: '', content: [{ type: 'text', text: 'Tool  not found' }], isError: true, timestamp: 2 },
  ]);
  assert.equal(textWithBad.changed, 2);
  assert.equal(textWithBad.messages.length, 2);
  assert.equal(textWithBad.messages[1]?.role === 'assistant' ? textWithBad.messages[1].stopReason : '', 'stop');
});

test('an unnamed tool call from a provider glitch is stripped before the retry turn and never poisons working context', async () => {
  const f = fixture();
  try {
    event(f.store, 'Hello group', 100);
    f.faux.setResponses([
      answer(call('', {}, { id: 'call_empty_1' })),
      context => {
        const serialized = JSON.stringify(context.messages);
        assert.doesNotMatch(serialized, /call_empty_1|"name":""|"toolName":""/);
        return answer(call('chat_main__send_message', { group_id: 100, message: textMsg('Recovered cleanly') }));
      },
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(f.sent.map(item => item.args.message), [textMsg('Recovered cleanly')]);
    assert.doesNotMatch(JSON.stringify(f.brain.agent.state.messages), /call_empty_1|"name":""|"toolName":""/);
    assert.ok(f.store.logs().some(log => log.kind === 'invalid_tool_calls_stripped' && (log.data as { phase?: string }).phase === 'request'));
    const settled = f.store.logs().findLast(log => log.kind === 'thought_xray' && (log.data as { stage?: string }).stage === 'settled');
    assert.ok(!((settled?.data as { actionKinds?: string[] })?.actionKinds ?? []).includes(''));
  } finally { f.store.close(); }
});

test('an unnamed call on the last turn needs a visible reply to count as completed', async t => {
  const f = fixture();
  t.after(() => f.store.close());
  f.cfg.limits.maxTurnsPerRun = 1;
  const source = event(f.store, 'Can you see this?');
  const malformed = call(' ', {}, { id: 'blank_call' });
  f.faux.setResponses([answer([fauxText('  '), malformed]), answer([fauxText('I see it.'), malformed])]);
  await assert.rejects(f.brain.run(f.store.claim(1)!), /malformed tool calls/);
  assert.equal(f.store.dailyCalls(), 1);
  f.store.releaseClaims();
  await f.brain.run(f.store.claim(1)!);
  assert.equal(f.store.dailyCalls(), 2);
  assert.equal(f.store.event(source.id)?.status, 'processed');
  assert.doesNotMatch(JSON.stringify(f.brain.agent.state.messages), /blank_call/);
});

test('repeated unnamed tool calls fail the thought cleanly without looping or persisting poisoned context', async () => {
  const f = fixture();
  try {
    event(f.store, 'Earlier', 100);
    f.faux.setResponses([answer('Earlier note')]);
    await f.brain.run(f.store.claim(10)!);
    const before = JSON.stringify(f.brain.agent.state.messages);

    const incoming = event(f.store, 'Are you there?', 100);
    f.faux.setResponses([
      answer(call('', {}, { id: 'call_empty_a' })),
      answer(call('', {}, { id: 'call_empty_b' })),
      answer('Must not run a third turn'),
    ]);
    const callsBefore = f.faux.state.callCount;
    await assert.rejects(f.brain.run(f.store.claim(10)!), /malformed tool calls without a tool name/);
    assert.equal(f.faux.state.callCount - callsBefore, 2);
    assert.equal(f.store.event(incoming.id)?.status, 'processing');
    assert.equal(JSON.stringify(f.brain.agent.state.messages), before);
    assert.ok(!f.store.logs().some(log => log.kind === 'thought_turns_kept'));
  } finally { f.store.close(); }
});

test('keepCompleted strips unnamed tool calls while keeping real actions from a mixed turn when the next turn fails', async () => {
  const f = fixture();
  try {
    event(f.store, 'Send something', 100);
    f.faux.setResponses([
      answer([
        call('chat_main__send_message', { group_id: 100, message: textMsg('Real message') }, { id: 'call_real' }),
        call('', {}, { id: 'call_glitch' }),
      ]),
      answer('', { stopReason: 'error', errorMessage: 'Upstream 502' }),
    ]);
    await assert.rejects(f.brain.run(f.store.claim(10)!), /Upstream 502/);
    assert.equal(f.sent.length, 1);
    assert.ok(f.store.logs().some(log => log.kind === 'thought_turns_kept'));
    const kept = JSON.stringify(f.brain.agent.state.messages);
    assert.match(kept, /chat_main__send_message/);
    assert.doesNotMatch(kept, /call_glitch|"name":""|"toolName":""/);

    // Subsequent thought after restart replays cleanly without any empty tool name.
    f.store.releaseClaims();
    f.restart();
    event(f.store, 'Next turn', 100);
    f.faux.setResponses([context => {
      const serialized = JSON.stringify(context.messages);
      assert.match(serialized, /chat_main__send_message/);
      assert.doesNotMatch(serialized, /call_glitch|"name":""|"toolName":""/);
      return answer('All good');
    }]);
    await f.brain.run(f.store.claim(10)!);
  } finally { f.store.close(); }
});

test('restarting from a checkpoint poisoned with an unnamed tool call sanitizes and persists clean working context', async () => {
  const { contextIdentity } = await import('../../src/brain.js');
  const f = fixture();
  try {
    event(f.store, 'Before poison', 100);
    f.faux.setResponses([answer('Seen')]);
    await f.brain.run(f.store.claim(10)!);

    // Inject the exact poison shape produced by Gemini/LiteLLM emitting name: "" into persisted working_context.
    const identity = contextIdentity(f.cfg, f.tools);
    const saved = f.store.loadContext(identity)!;
    assert.ok(saved);
    saved.messages.push(
      answer(call('', {}, { id: 'call_poison_persisted' })),
      { role: 'toolResult', toolCallId: 'call_poison_persisted', toolName: '', content: [{ type: 'text', text: 'Tool  not found' }], isError: true, timestamp: Date.now() },
    );
    f.store.saveContext(saved);

    f.restart();
    event(f.store, 'After restart', 100);
    f.faux.setResponses([context => {
      const serialized = JSON.stringify(context.messages);
      assert.doesNotMatch(serialized, /call_poison_persisted|"name":""|"toolName":""/);
      assert.match(serialized, /After restart/);
      return answer(call('chat_main__send_message', { group_id: 100, message: textMsg('Back online') }));
    }]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(f.sent.map(item => item.args.message), [textMsg('Back online')]);
    assert.ok(f.store.logs().some(log => log.kind === 'invalid_tool_calls_stripped' && (log.data as { phase?: string }).phase === 'restore'));
    const reloaded = f.store.loadContext(identity)!;
    assert.doesNotMatch(JSON.stringify(reloaded.messages), /call_poison_persisted|"name":""|"toolName":""/);
  } finally { f.store.close(); }
});

test('selective parallel execution overlaps pure read-only batches while keeping write and mixed batches strictly sequential', async () => {
  const { defineApp } = await import('../../src/app-sdk.js');
  const order: string[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  const gate1 = deferred();
  const gate2 = deferred();
  const mixedGate = deferred();

  const probeApp = defineApp({
    id: 'parallel-probe',
    apiVersion: 3,
    setup(ctx) {
      ctx.tool({
        name: 'probe_read',
        description: 'Pure read-only parallel probe.',
        parameters: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
        readOnly: true,
        executionMode: 'parallel',
        async execute(args: { tag: string }) {
          order.push(`start:${args.tag}`);
          inFlight++;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          if (args.tag === 'p1') {
            await gate1.promise;
          } else if (args.tag === 'p2') {
            gate1.resolve();
            await gate2.promise;
          } else if (args.tag === 'mixed-read') {
            await mixedGate.promise;
          }
          inFlight--;
          order.push(`end:${args.tag}`);
          return { tag: args.tag };
        },
      });
      // Non-readOnly tool attempting executionMode: 'parallel' MUST be forced sequential by AppHost.
      ctx.tool({
        name: 'probe_write',
        description: 'Write probe that must remain sequential.',
        parameters: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
        readOnly: false,
        executionMode: 'parallel',
        async execute(args: { tag: string }) {
          order.push(`start:${args.tag}`);
          return { tag: args.tag };
        },
      });
    },
  });

  const f = fixture(undefined, undefined, undefined, () => [probeApp]);
  try {
    const toolsByName = new Map(f.tools.current().map(tool => [tool.name, tool]));
    assert.equal(toolsByName.get('recall')?.executionMode, 'parallel');
    assert.equal(toolsByName.get('read_event')?.executionMode, 'parallel');
    assert.equal(toolsByName.get('read_context')?.executionMode, 'parallel');
    assert.equal(toolsByName.get('inspect_actions')?.executionMode, 'parallel');
    assert.equal(toolsByName.get('probe_read')?.executionMode, 'parallel');
    assert.equal(toolsByName.get('probe_write')?.executionMode, 'sequential');
    assert.equal(toolsByName.get('remember')?.executionMode, 'sequential');
    assert.equal(toolsByName.get('read_chat_record')?.executionMode, 'sequential');
    assert.equal(toolsByName.get('chat_main__send_message')?.executionMode, 'sequential');

    // 1. Pure read-only batch runs in parallel (p2 starts before p1 completes, unlocking p1) and preserves call result order.
    event(f.store, 'Check two sources in parallel');
    const results: string[] = [];
    f.faux.setResponses([
      answer([
        call('probe_read', { tag: 'p1' }, { id: 'call_p1' }),
        call('probe_read', { tag: 'p2' }, { id: 'call_p2' }),
      ]),
      context => {
        for (const msg of context.messages.slice(-2)) {
          if (msg.role === 'toolResult') results.push(msg.toolCallId);
        }
        return answer('Read both');
      },
    ]);
    gate2.resolve();
    await f.brain.run(f.store.claim(10)!);
    assert.equal(maxConcurrent, 2, 'pure read-only batch should overlap both calls concurrently');
    assert.deepEqual(results, ['call_p1', 'call_p2']);

    // 2. Mixed batch (parallel read + sequential write) runs strictly sequentially.
    order.length = 0;
    inFlight = 0;
    maxConcurrent = 0;
    event(f.store, 'Read then write');
    f.faux.setResponses([
      answer([
        call('probe_read', { tag: 'mixed-read' }, { id: 'call_mr' }),
        call('probe_write', { tag: 'mixed-write' }, { id: 'call_mw' }),
      ]),
      answer('Done'),
    ]);
    const mixedRun = f.brain.run(f.store.claim(10)!);
    // Give the event loop a tick; mixed-write MUST NOT start while mixed-read is still awaiting mixedGate.
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.deepEqual(order, ['start:mixed-read']);
    mixedGate.resolve();
    await mixedRun;
    assert.deepEqual(order, ['start:mixed-read', 'end:mixed-read', 'start:mixed-write']);
    assert.equal(maxConcurrent, 1);
  } finally { f.store.close(); }
});
