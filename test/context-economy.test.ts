import { beginAction } from './helpers.js';
import { qqEvent } from './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fauxAssistantMessage as answer, fauxText, fauxThinking, fauxToolCall as call, getCurrentSystemPrompt, getCurrentTools, toToolDeclaration, type Message } from '@earendil-works/pi-ai';
import { deferred, fixture, event, normalizeQqInbound, textMsg } from './helpers.js';
import { LifeRuntime } from '../src/runtime.js';
import { estimateTokens, textTokens, toModelMessages } from '../src/context.js';
import { digest } from '../src/store.js';
import type { ContextCheckpoint } from '../src/context.js';

function updates(messages: Message[]) {
  return messages.flatMap(message => message.role === 'user' && typeof message.content === 'string' && message.content.startsWith('<runtime_data>')
    ? [JSON.parse(message.content.slice('<runtime_data>'.length, message.content.lastIndexOf('</runtime_data>')))] : []);
}

test('action summaries stay small with hundreds of provenance IDs, while full records remain readable', async () => {
  const f = fixture();
  try {
    const sources = Array.from({ length: 200 }, () => event(f.store).id);
    const actions = Array.from({ length: 10 }, (_, index) => {
      const { action } = beginAction(f.store, `a${index}`, "qq_main__send_group_msg", { group_id: 100, message: `Reply ${index}` }, sources);
      f.store.finishAction(action.id, index === 0 ? 'unknown' : 'success', { message_id: index });
      return action.id;
    });
    f.store.acknowledge(f.store.claim(300)!.batchId);
    event(f.store, 'Continue');
    f.faux.setResponses([
      context => {
        const snapshot = updates(context.messages).at(-1);
        assert.ok(textTokens(JSON.stringify(snapshot.actualActions)) < 1500);
        for (const action of snapshot.actualActions) {
          assert.equal(action.sources, undefined); assert.equal(action.fingerprint, undefined); assert.equal(action.key, undefined);
        }
        assert.ok(snapshot.actualActions.some((action: any) => action.status === 'unknown'));
        return answer(call('inspect_actions', {}));
      },
      context => {
        const result = context.messages.at(-1)!;
        assert.ok(textTokens(JSON.stringify(result.content)) < 2000);
        assert.doesNotMatch(JSON.stringify(result.content), /"sources"|"fingerprint"/);
        return answer('Continue');
      },
    ]);
    await f.brain.run(f.store.claim(20)!);
    assert.deepEqual(f.store.actionById(actions[0]!)?.sources, sources);
  } finally { f.store.close(); }
});

test('new observations and restart append only changed runtime fields and action records', async () => {
  const f = fixture(); let prefix: Message[] = [];
  try {
    const source = event(f.store, 'First message');
    const first = beginAction(f.store, 'first', "qq_main__send_group_msg", { group_id: 100, message: 'Received' }, [source.id]).action;
    f.store.finishAction(first.id, 'success', { message_id: 1 });
    f.store.setActivity('Continue researching lunar maria', [source.id]);
    f.faux.setResponses([context => { assert.equal(updates(context.messages).at(-1).format, 'snapshot'); return answer('Remember this topic'); }]);
    await f.brain.run(f.store.claim(20)!);
    prefix = structuredClone(toModelMessages(f.brain.agent.state.messages));
    f.restart();
    event(f.store, 'Second message');
    const second = beginAction(f.store, 'second', "qq_main__send_group_msg", { group_id: 100, message: 'Second reply' }, [source.id]).action;
    f.store.finishAction(second.id, 'unknown', { reason: 'Unconfirmed' });
    f.faux.setResponses([context => {
      assert.deepEqual(context.messages.slice(0, prefix.length), prefix);
      const delta = updates(context.messages).at(-1);
      assert.equal(delta.format, 'delta'); assert.equal(delta.settings, undefined);
      assert.equal(delta.apps, undefined);
      assert.deepEqual(delta.actualActions.upsert.map((action: any) => action.id), [second.id]);
      assert.ok(textTokens(JSON.stringify(delta)) < 1000);
      return answer('Continue');
    }]);
    await f.brain.run(f.store.claim(20)!);
  } finally { f.store.close(); }
});

test('unchanged runtime does not append another snapshot even in a new run', async () => {
  const f = fixture();
  try {
    f.cfg.memory.recentEvents = 0; f.cfg.memory.recallLimit = 0;
    event(f.store); f.faux.setResponses([answer('Continue')]); await f.brain.run(f.store.claim(20)!);
    event(f.store, 'New message');
    f.faux.setResponses([context => { assert.equal(updates(context.messages).length, 1); return answer('Continue'); }]);
    await f.brain.run(f.store.claim(20)!);
  } finally { f.store.close(); }
});

test('commitment updates include additions and removals without repeating unchanged state', async () => {
  const f = fixture();
  try {
    event(f.store, 'Return tomorrow'); let wakeId = '';
    f.faux.setResponses([
      () => answer(call('schedule_activity', { title: 'Return tomorrow', kind: 'commitment', at: new Date(Date.now() + 86400000).toISOString() })),
      context => {
        const delta = updates(context.messages).at(-1);
        assert.equal(delta.format, 'delta');
        const wake = delta.activeCommitmentsAndPlans.upsert[0];
        assert.equal(wake.title, 'Return tomorrow'); wakeId = wake.id;
        return answer(call('finish_activity', { id: wake.id, status: 'cancelled' }));
      },
      context => {
        const delta = updates(context.messages).at(-1);
        assert.deepEqual(delta.activeCommitmentsAndPlans.removedIds, [wakeId]);
        assert.deepEqual(delta.activeCommitmentsAndPlans.upsert, []);
        assert.equal(delta.settings, undefined);
        return answer('Done');
      },
    ]);
    await f.brain.run(f.store.claim(20)!);
  } finally { f.store.close(); }
});

test('obsolete identity checkpoints reset conversation while retaining full action provenance', async () => {
  const f = fixture();
  try {
    const source = event(f.store, 'Conversation before restart');
    const provenance = Array.from({ length: 200 }, () => `e:${crypto.randomUUID()}`);
    const action = beginAction(f.store, 'legacy', "qq_main__send_group_msg", { group_id: 100, message: 'Original reply' }, provenance).action;
    f.store.finishAction(action.id, 'unknown', { reason: 'Unknown' });
    f.faux.setResponses([answer(call("find_tools", { names: ['qq_main__get_group_member_info'] })), answer('Remember the lunar maria topic after restart')]);
    await f.brain.run(f.store.claim(20)!);
    const messages = structuredClone(f.brain.agent.state.messages);
    const legacyInstructions = getCurrentSystemPrompt(toModelMessages(messages)).split('\nruntime_data format=')[0]!;
    const initialTools = f.tools.current().map(toToolDeclaration);
    const identity = digest({ instructions: legacyInstructions, model: f.cfg.model, selfId: f.cfg.apps.qq_main!.accountId, tools: initialTools });
    const snapshot = updates(toModelMessages(messages))[0]; delete snapshot.format;
    snapshot.actualActions = f.store.actions(10);
    for (const message of messages) {
      if (message.role === 'system' && message.content) message.content = legacyInstructions;
      if (message.role === 'user' && typeof message.content === 'string' && message.content.startsWith('<runtime_data>')) message.content = `<runtime_data>\n${JSON.stringify(snapshot)}\n</runtime_data>`;
    }
    messages.push({ role: 'user', content: `<runtime_data>\n${JSON.stringify(snapshot)}\n</runtime_data>`, timestamp: Date.now() });
    const checkpoint: ContextCheckpoint = { identity, generation: f.store.settings().generation, messages, sources: [source.id], anchor: { header: 'old', prefix: [], tokens: 999999 } };
    f.store.saveContext(checkpoint);
    f.restart(); event(f.store, 'Continue the previous topic');
    f.faux.setResponses([context => {
      assert.doesNotMatch(JSON.stringify(context.messages), /Remember the lunar maria topic after restart/);
      assert.ok(getCurrentTools(context.messages).some(tool => tool.name === "qq_main__get_group_member_info"));
      assert.doesNotMatch(JSON.stringify(updates(context.messages)), new RegExp(provenance[0]!));
      assert.equal(updates(context.messages).filter(update => update.format === 'snapshot').length, 1);
      assert.ok(!f.store.logs().some(log => log.kind === 'context_summary_completed'));
      return answer('Resume the previous topic');
    }]);
    await f.brain.run(f.store.claim(20)!);
    assert.deepEqual(f.store.actionById(action.id)?.sources, provenance);
  } finally { f.store.close(); }
});

test('heartbeats are persisted but never wake, steer, recall or trigger memory maintenance', async () => {
  const f = fixture(); f.cfg.memory.reflectionEveryEvents = 1;
  const runtime = new LifeRuntime(f.cfg, f.store, f.brain);
  try {
    runtime.start();
    for (let index = 0; index < 5; index++) {
      const input = normalizeQqInbound({ self_id: 900, post_type: 'meta_event', meta_event_type: 'heartbeat', time: 100 + index, status: { online: true } }, f.cfg.apps.qq_main!.accountId)!;
      const saved = f.store.receive(qqEvent(input, f.store))!;
      assert.equal(saved.status, 'processed'); assert.equal(f.store.event(saved.id)?.payload.status != null, true);
      await runtime.tick(); await runtime.idle();
    }
    assert.equal(f.faux.state.callCount, 0); assert.equal(f.store.pending(), 0);
    assert.equal(f.store.processedCount(), 0); assert.equal(f.store.recent(30).length, 0);
    // Simulate a heartbeat queued by the previous version, then recover it.
    f.store.db.prepare("UPDATE events SET status='processing',batch_id='legacy'").run();
    f.store.recover(); assert.equal(f.store.pending(), 0);
    event(f.store, 'An actual new message');
    f.faux.setResponses([answer('Received')]);
    await runtime.tick(); await runtime.idle();
    assert.equal(f.faux.state.callCount, 1); assert.equal(f.store.processedCount(), 1);
  } finally { await runtime.stop(); f.store.close(); }
});

test('images seen in a thought are folded when it ends, so later thoughts and restarts do not carry them', async () => {
  const f = fixture();
  try {
    event(f.store, 'First observation'); f.faux.setResponses([answer('Seen')]);
    await f.brain.run(f.store.claim(20)!);
    // Loading an image needs a public URL, so place an observed image in the working context directly.
    f.brain.agent.state.messages.push({ role: 'observation', batchId: 'b:image', eventIds: ['e:image'], lifeOnly: false, timestamp: Date.now(), content: [{ type: 'text', text: 'The following is image 0 from event e:image' }, { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }] });
    event(f.store, 'Second observation');
    f.faux.setResponses([context => { assert.match(JSON.stringify(context.messages), /aGVsbG8=/); return answer('Looked at it'); }]);
    await f.brain.run(f.store.claim(20)!);
    assert.doesNotMatch(JSON.stringify(f.brain.agent.state.messages), /aGVsbG8=/);
    assert.match(JSON.stringify(f.brain.agent.state.messages), /image 0 from event e:image.*view it again with view_event_image/);
    assert.equal((f.store.logs().find(log => log.kind === 'context_folded')?.data as { images?: number }).images, 1);
    f.restart(); event(f.store, 'After restart');
    f.faux.setResponses([context => { assert.doesNotMatch(JSON.stringify(context.messages), /aGVsbG8=/); return answer('Continue'); }]);
    await f.brain.run(f.store.claim(20)!);
  } finally { f.store.close(); }
});

test('a reply that acted keeps only its calls, and a reply that called no tool stays as her note', async () => {
  const f = fixture();
  try {
    event(f.store, 'Anyone around?');
    f.faux.setResponses([
      answer([fauxText('Let me note what I am doing.'), fauxThinking('private reasoning'), call('set_activity', { activity: 'Reading the group' })]),
      // Within its thought a reply stays as it was said.
      context => { assert.match(JSON.stringify(context.messages), /Let me note what I am doing/); return answer([fauxThinking('nothing here for me'), fauxText('Just reading along.')]); },
    ]);
    await f.brain.run(f.store.claim(20)!);
    const kept = JSON.stringify(f.brain.agent.state.messages);
    assert.doesNotMatch(kept, /Let me note what I am doing|private reasoning|nothing here for me/);
    assert.match(kept, /Reading the group.*Just reading along\./);
    const replies = () => f.brain.agent.state.messages.flatMap(message => message.role === 'assistant' ? [message.content.map(block => block.type)] : []);
    assert.deepEqual(replies(), [['toolCall'], ['text']]);
    assert.equal((f.store.logs().find(log => log.kind === 'context_folded')?.data as { replies?: number }).replies, 2);
    event(f.store, 'Quiet now'); f.faux.setResponses([answer('Nothing to add')]);
    await f.brain.run(f.store.claim(20)!);
    assert.deepEqual(replies(), [['toolCall'], ['text'], ['text']]);
    // A reply that said nothing leaves no turn.
    event(f.store, 'Quieter still'); f.faux.setResponses([answer('')]);
    await f.brain.run(f.store.claim(20)!);
    assert.deepEqual(replies(), [['toolCall'], ['text'], ['text']]);
    f.restart(); event(f.store, 'After restart');
    f.faux.setResponses([context => {
      const seen = JSON.stringify(context.messages);
      assert.doesNotMatch(seen, /Let me note|private reasoning/);
      assert.match(seen, /Anyone around\?.*Reading the group.*Just reading along\..*Quiet now.*Nothing to add.*Quieter still.*After restart/);
      return answer('Continue');
    }]);
    await f.brain.run(f.store.claim(20)!);
  } finally { f.store.close(); }
});

test('within a thought, a reply that called no tool stays as her note after the next observation', async () => {
  const f = fixture(); const calling = deferred(); const release = deferred();
  try {
    event(f.store, 'First line');
    f.faux.setResponses([
      async () => { calling.resolve(); await release.promise; return answer([fauxThinking('not for me'), fauxText('Letting that one pass.')]); },
      context => {
        const seen = JSON.stringify(context.messages);
        assert.doesNotMatch(seen, /not for me/); assert.match(seen, /First line.*Letting that one pass\..*Second line/);
        return answer(call('set_activity', { activity: 'Reading along' }));
      },
      answer('Quiet again'),
    ]);
    const work = f.brain.run(f.store.claim(10)!); await calling.promise;
    event(f.store, 'Second line'); assert.equal(await f.brain.steer(f.store.claim(10)!), true);
    release.resolve(); await work;
    assert.equal(f.faux.state.callCount, 3);
    assert.deepEqual(f.brain.agent.state.messages.flatMap(message => message.role === 'assistant' ? [message.content.map(block => block.type)] : []), [['text'], ['toolCall'], ['text']]);
  } finally { release.resolve(); f.store.close(); }
});

test('a thought that only looked things up leaves her note and none of the lookups; one that also acted keeps them', async () => {
  const f = fixture();
  try {
    const turns = () => f.brain.agent.state.messages.flatMap(message => message.role === 'assistant' ? [message.content.map(block => block.type === 'toolCall' ? block.name : block.type)] : message.role === 'toolResult' ? [[`result:${message.toolName}`]] : []);
    event(f.store, 'Unrelated chatter');
    f.faux.setResponses([
      answer([fauxText('Let me check first.'), call('inspect_actions', { offset: 0 })]),
      // The lookup's result is in view for the rest of its thought.
      context => { assert.equal(context.messages.at(-1)!.role, 'toolResult'); return answer(call('recall', { query: 'chatter' })); },
      answer('Nothing here for me.'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(turns(), [['text']]);
    assert.match(JSON.stringify(f.brain.agent.state.messages), /Nothing here for me\./);
    assert.doesNotMatch(JSON.stringify(f.brain.agent.state.messages), /Let me check first/);
    assert.equal((f.store.logs(10).find(log => log.kind === 'context_folded')?.data as { lookups?: number }).lookups, 4);
    // A no-op beside the lookups is still nothing done.
    f.store.setActivity('听歌中', []);
    event(f.store, 'More chatter');
    f.faux.setResponses([answer([call('inspect_actions', { offset: 0 }), call('set_activity', { activity: '听歌中' })]), answer('Still nothing.')]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(turns(), [['text'], ['text']]);
    // Once the thought does something, what it looked up stays beside it.
    event(f.store, 'Something for her');
    f.faux.setResponses([answer(call('inspect_actions', { offset: 0 })), answer(call('set_activity', { activity: 'Answering' })), answer('Done.')]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(turns(), [['text'], ['text'], ['inspect_actions'], ['result:inspect_actions'], ['set_activity'], ['result:set_activity'], ['text']]);
    f.restart(); event(f.store, 'After restart');
    f.faux.setResponses([context => { assert.match(JSON.stringify(context.messages), /Nothing here for me\..*Answering.*Done\./); return answer('Continue'); }]);
    await f.brain.run(f.store.claim(10)!);
  } finally { f.store.close(); }
});

test('Telegram fits beside QQ and Discord, shrinks upfront schemas, and loads a permitted rare tool on the next request', async t => {
  const f = fixture();
  t.after(() => f.store.close());
  f.cfg.apps.telegram_main!.enabled = true;
  f.cfg.apps.discord_main!.enabled = true;
  f.cfg.model = {
    provider: 'test', id: 'mixed-chat', api: 'openai-completions', baseUrl: 'https://model.example/v1',
    apiKeyEnv: 'TEST_KEY', input: ['text', 'image'], contextWindow: 128_000, maxTokens: 32_768,
  };
  f.restart();
  const telegram = (messages: Message[]) => getCurrentTools(messages)
    .map(tool => tool.name).filter(name => name.startsWith('telegram_main__')).sort();
  const rare = 'telegram_main__getChatMember', denied = 'telegram_main__deleteMessage';
  const upfrontTokens = estimateTokens(
    f.tools.declared().filter(tool => tool.name.startsWith('telegram_main__')).map(toToolDeclaration),
  );
  const requests: string[][] = [];
  event(f.store);
  f.faux.setResponses([
    context => {
      requests.push(telegram(context.messages));
      return answer(call('find_tools', { names: [rare, denied] }));
    },
    context => { requests.push(telegram(context.messages)); return answer('Ready.'); },
  ]);
  await f.brain.run(f.store.claim(20)!);
  const common = ['getChat', 'sendDocument', 'sendMessage', 'sendPhoto', 'sendSticker', 'sendVideo', 'sendVoice', 'setMessageReaction']
    .map(name => 'telegram_main__' + name);
  assert.deepEqual(requests, [common, [...common, rare].sort()]);
  assert.equal(f.store.actions().length, 0);

  f.cfg.model.deferredTools = 'never';
  f.restart();
  const allTelegram = f.tools.declared().filter(tool => tool.name.startsWith('telegram_main__'));
  const upfront = allTelegram.map(tool => tool.name);
  assert.ok(upfront.includes(rare));
  assert.ok(!upfront.includes(denied));
  assert.equal(f.tools.deferred().length, 0);
  const allTokens = estimateTokens(allTelegram.map(toToolDeclaration));
  assert.ok(upfrontTokens < allTokens * 0.15, `expected deferred Telegram upfront schema tokens (${upfrontTokens}) to be <15% of full (${allTokens})`);
});

test('asking find_tools about a tool that is already callable leaves with its thought', async () => {
  const f = fixture();
  try {
    // The kind of harmless call that gets copied as a way to end a thought; one that loads a tool stays where it declared it
    // (model-interactions: a deferred tool is asked for ... and still loaded after a restart).
    event(f.store, 'Unrelated chatter');
    f.faux.setResponses([
      answer(call('find_tools', { names: ['qq_main__get_group_member_info'] })),
      context => { assert.match(JSON.stringify(context.messages.at(-1)), /"status\\":\\"available/); return answer('Staying quiet.'); },
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.brain.agent.state.messages.some(message => message.role === 'toolResult'), false);
    assert.match(JSON.stringify(f.brain.agent.state.messages.at(-1)), /Staying quiet\./);
  } finally { f.store.close(); }
});

test('a delta repeats neither a memory already shown nor an action result already in context, and removes a memory only when it no longer holds', async () => {
  const f = fixture();
  try {
    f.store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
    const from = (actorId: number, text: string) => f.store.receive(qqEvent({ key: crypto.randomUUID(), kind: 'message', at: Date.now(), text, groupId: 100, actorId, payload: { message_type: 'group', message: [{ type: 'text', data: { text } }] } }, f.store))!;
    const seven = f.store.writeMemory({ kind: 'impression', title: 'P7', content: 'Teases a lot', importance: 5, scope: "person:qq:user:7", sources: [from(7, 'Source').id] }, false);
    const eight = f.store.writeMemory({ kind: 'impression', title: 'P8', content: 'Quiet', importance: 5, scope: "person:qq:user:8", sources: [from(8, 'Source').id] }, false);
    f.store.acknowledge(f.store.claim(20)!.batchId);
    const ids = (items: { id: string }[]) => items.map(item => item.id);
    from(7, 'Hi');
    f.faux.setResponses([context => {
      assert.deepEqual(ids(updates(context.messages).at(-1).impressions), [seven.id]);
      return answer(call("qq_main__send_group_msg", { group_id: 100, message: textMsg('Hi') }));
    }]);
    await f.brain.run(f.store.claim(20)!);
    from(8, 'Hello');
    f.faux.setResponses([context => {
      const delta = updates(context.messages).at(-1);
      assert.deepEqual(ids(delta.impressions.upsert), [eight.id]); assert.deepEqual(delta.impressions.removedIds, []);
      assert.equal(delta.actualActions, undefined); assert.equal(delta.recentEvents, undefined);
      return answer('Quiet');
    }]);
    await f.brain.run(f.store.claim(20)!);
    from(7, 'Back again');
    f.faux.setResponses([context => { assert.equal(updates(context.messages).length, 2); return answer('Quiet'); }]);
    await f.brain.run(f.store.claim(20)!);
    const revised = f.store.writeMemory({ kind: 'impression', title: 'P7', content: 'Teases, kindly', importance: 5, scope: "person:qq:user:7", sources: [from(7, 'Kidding').id], supersedes: seven.id }, false);
    f.faux.setResponses([context => {
      const delta = updates(context.messages).at(-1);
      assert.deepEqual(ids(delta.impressions.upsert), [revised.id]); assert.deepEqual(delta.impressions.removedIds, [seven.id]);
      return answer('Quiet');
    }]);
    await f.brain.run(f.store.claim(20)!);
  } finally { f.store.close(); }
});

test('unchanged set_activity and update_pursuit end the thought and fold out of working context so they cannot snowball', async () => {
  const f = fixture();
  try {
    f.cfg.life.enabled = true;
    f.cfg.life.allowFiction = true;
    f.store.setSetting('lifeEnabled', true);
    f.store.setActivity('散步消食中', []);
    const pursuit = f.store.updatePursuit({ title: '学一首新歌', progress: '练到副歌', fictional: true }, [], true);
    event(f.store, 'Unrelated chatter');
    f.faux.setResponses([
      answer(call('set_activity', { activity: '散步消食中' })),
      answer('Must not be called after unchanged set_activity'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.faux.state.callCount, 1);
    assert.equal(f.brain.agent.state.messages.some(message => message.role === 'assistant' || message.role === 'toolResult'), false);
    assert.equal((f.store.logs(10).find(log => log.kind === 'context_folded')?.data as any)?.noops, 2);

    // A genuine change stays in context and lets the thought continue.
    event(f.store, 'Time to draw');
    f.faux.setResponses([
      answer(call('set_activity', { activity: '画画中' })),
      answer('Done'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.faux.state.callCount, 3);
    assert.equal(f.store.settings().activity, '画画中');
    assert.equal(f.brain.agent.state.messages.filter(message => message.role === 'toolResult' && message.toolName === 'set_activity').length, 1);

    // Unchanged update_pursuit behaves the same way.
    event(f.store, 'More chatter');
    f.faux.setResponses([
      answer(call('update_pursuit', { id: pursuit.id, title: '学一首新歌', progress: '练到副歌', fictional: true })),
      answer('Must not be called'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.faux.state.callCount, 4);
    assert.equal(f.brain.agent.state.messages.some(message => message.role === 'toolResult' && message.toolName === 'update_pursuit'), false);
  } finally { f.store.close(); }
});

test('identical repeated calls within one thought are blocked, end the thought, fold out, and remain allowed after a new observation', async () => {
  const f = fixture();
  try {
    event(f.store, 'Check recent actions');
    f.faux.setResponses([
      // The thought does something, so what it looked up stays beside it (ADR-0024).
      answer([call('schedule_activity', { title: 'Check again', kind: 'life', at: new Date(Date.now() + 7_200_000).toISOString() }), call('inspect_actions', { offset: 0 })]),
      answer(call('inspect_actions', { offset: 0 })),
      answer('Must not be called after blocked repeat'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.faux.state.callCount, 2);
    // The first inspect_actions stays; the blocked repeat and its error result are folded out.
    const results = f.brain.agent.state.messages.filter(message => message.role === 'toolResult').filter(message => message.toolName === 'inspect_actions');
    assert.equal(results.length, 1);
    assert.equal(results[0]!.isError, false);

    // Mixed batch: only the no-op call is dropped, leaving the real call and its result paired.
    event(f.store, 'Another line');
    f.store.setActivity('听歌中', []);
    f.faux.setResponses([
      answer([call('inspect_actions', { offset: 0 }), call('set_activity', { activity: '听歌中' }), call('schedule_activity', { title: 'Tea', kind: 'life', at: new Date(Date.now() + 3_600_000).toISOString() })]),
      answer('Done'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.faux.state.callCount, 4);
    assert.equal(f.brain.agent.state.messages.filter(message => message.role === 'toolResult' && message.toolName === 'inspect_actions').length, 2);
    assert.equal(f.brain.agent.state.messages.some(message => message.role === 'toolResult' && message.toolName === 'set_activity'), false);
  } finally { f.store.close(); }
});

test('idle timestamp-only ticks emit zero superfluous runtime_data deltas across back-to-back turns while keeping accurate timestamps', async t => {
  const start = Date.parse('2026-11-12T02:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const f = fixture();
  try {
    // Keep default recentEvents=30 active to verify recentEvents + advancing clock never produce noise deltas.
    event(f.store, 'First message');
    let firstSnapshot: any;
    let secondObsText = '';
    f.faux.setResponses([context => {
      const all = updates(context.messages);
      assert.equal(all.length, 1);
      firstSnapshot = all[0];
      assert.equal(firstSnapshot.format, 'snapshot');
      assert.equal(firstSnapshot.now, new Date(start).toISOString());
      return answer('Quiet');
    }]);
    await f.brain.run(f.store.claim(20)!);

    // Advance clock by 45 minutes with no state change other than `now` and `recentEvents`.
    t.mock.timers.tick(45 * 60_000);
    event(f.store, 'Second message 45m later');
    f.faux.setResponses([context => {
      assert.equal(updates(context.messages).length, 1, 'must not emit a superfluous <runtime_data> delta when only now/recentEvents changed');
      const lastUser = context.messages.at(-1)!;
      secondObsText = JSON.stringify(lastUser.content);
      return answer('Still quiet');
    }]);
    await f.brain.run(f.store.claim(20)!);
    assert.match(secondObsText, /10:45:00.*Second message 45m later/);
  } finally { f.store.close(); }
});

test('silent replyNote deduplication drops verbatim repeats and English meta-protocol boilerplate while keeping first unique notes', async () => {
  const f = fixture();
  try {
    event(f.store, 'Line 1');
    f.faux.setResponses([answer('静静看群。')]);
    await f.brain.run(f.store.claim(10)!);

    // Same silent note (with different trailing punctuation) is dropped at the tail without mutating the first kept note.
    event(f.store, 'Line 2');
    f.faux.setResponses([answer('静静看群')]);
    await f.brain.run(f.store.claim(10)!);

    // Obvious English meta-protocol / test-harness boilerplate is dropped even on first appearance.
    event(f.store, 'Line 3');
    f.faux.setResponses([answer('Testing finished; nothing needs to be sent.')]);
    await f.brain.run(f.store.claim(10)!);

    event(f.store, 'Line 4');
    f.faux.setResponses([answer("I've marked the message as read and will stay quiet.")]);
    await f.brain.run(f.store.claim(10)!);

    // A distinct natural note stays.
    event(f.store, 'Line 5');
    f.faux.setResponses([answer('晚安，睡了。')]);
    await f.brain.run(f.store.claim(10)!);

    const silentNotes = f.brain.agent.state.messages
      .filter(message => message.role === 'assistant')
      .map(message => message.content.filter(block => block.type === 'text').map(block => block.text).join(''));
    assert.deepEqual(silentNotes, ['静静看群。', '晚安，睡了。']);
  } finally { f.store.close(); }
});

test('cross-thought snowball circuit breaker blocks a non-chat tool repeated across silent chat turns, folds it out, and unloads it at compaction', async () => {
  const f = fixture();
  f.store.setSetting('lifeEnabled', true);
  // Enable deferred tool loading on the faux test model so set_group_ban starts deferred.
  f.cfg.model = { ...f.cfg.model, api: 'openai-completions', baseUrl: 'http://127.0.0.1:1', input: ['text', 'image'], contextWindow: 128_000, maxTokens: 4096 };
  f.restart();
  try {
    assert.equal(f.tools.loading.enabled, true);
    assert.equal(f.tools.declared().some(tool => tool.name === 'qq_main__set_group_ban'), false);
    // Load a deferred non-readOnly native tool via find_tools first.
    event(f.store, 'Load rare tool');
    f.faux.setResponses([
      answer(call('find_tools', { names: ['qq_main__set_group_ban'] })),
      answer('Loaded.'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.ok(getCurrentTools(toModelMessages(f.brain.agent.state.messages)).some(tool => tool.name === 'qq_main__set_group_ban'));

    // Call the non-chat tool with different arguments in 4 consecutive silent chat thoughts (bypasses exact-arg skipRepeated).
    for (let i = 1; i <= 4; i++) {
      event(f.store, `Chatter ${i}`);
      f.faux.setResponses([
        answer(call('qq_main__set_group_ban', { group_id: 100, user_id: 7, duration: i * 10 })),
        answer(`Silent note ${i}`),
      ]);
      await f.brain.run(f.store.claim(10)!);
    }

    // Survives restart: rebuilding recentChatThoughts from checkpoint catches the 5th silent-only attempt immediately.
    f.restart();
    event(f.store, 'Chatter 5');
    f.faux.setResponses([
      answer(call('qq_main__set_group_ban', { group_id: 100, user_id: 7, duration: 555 })),
      answer('Must not run turn 2 after snowball block'),
    ]);
    const callsBefore = f.faux.state.callCount;
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.faux.state.callCount - callsBefore, 1, 'snowball block must terminate on turn 1');
    assert.ok(f.store.logs(50).some(log => log.kind === 'tool_loop_detected' && (log.data as { tool?: string }).tool === 'qq_main__set_group_ban'));
    assert.equal(f.sent.filter(item => item.kind === 'set_group_ban').length, 4, '5th call must be blocked before dispatch');
    assert.doesNotMatch(JSON.stringify(f.brain.agent.state.messages), /"duration":555/, 'blocked snowball call must fold out of context');

    // A life-only wake is exempt from the chat-silence snowball breaker.
    f.store.receive({ key: 'life-wake-1', kind: 'wake', at: Date.now(), text: 'Free time', payload: { wakeKind: 'life', freeTime: true } });
    f.faux.setResponses([
      answer(call('qq_main__set_group_ban', { group_id: 100, user_id: 7, duration: 60 })),
      answer('Life done'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.sent.filter(item => item.kind === 'set_group_ban').length, 5);

    // Compaction unloads deferred tools that are unused in kept or flagged as looping.
    f.cfg.compaction.keepRecentTokens = 200;
    f.cfg.limits.contextTokens = 24_000;
    f.cfg.limits.outputReserveTokens = 2048;
    f.cfg.compaction.idleRatio = 0.01;
    f.faux.setResponses([answer('Compact summary after snowball')]);
    await f.brain.consolidate();
    const afterTools = getCurrentTools(toModelMessages(f.brain.agent.state.messages)).map(tool => tool.name);
    assert.equal(afterTools.includes('qq_main__set_group_ban'), false, 'looping deferred tool must unload at compaction');
    assert.equal(f.tools.declared().some(tool => tool.name === 'qq_main__set_group_ban'), false, 'live ToolSet must sync after unload');
  } finally { f.store.close(); }
});

test('runtime_data.actualActions caps repetitive non-send completed tools while preserving chat sends and all unknown outcomes', async () => {
  const f = fixture();
  try {
    const src = event(f.store, 'Source');
    const unk = beginAction(f.store, 'unk-1', 'qq_main__send_group_msg', { group_id: 100, message: textMsg('Maybe sent') }, [src.id]).action;
    f.store.finishAction(unk.id, 'unknown', { message: 'timeout' });
    const sent1 = beginAction(f.store, 'send-1', 'qq_main__send_group_msg', { group_id: 100, message: textMsg('Hello') }, [src.id]).action;
    f.store.finishAction(sent1.id, 'success', { message_id: 11 });
    for (let i = 0; i < 10; i++) {
      const book = beginAction(f.store, `book-${i}`, 'qq_main__set_group_ban', { group_id: 100, user_id: 7, duration: i }, [src.id]).action;
      f.store.finishAction(book.id, 'success', { ok: true });
    }
    f.store.acknowledge(f.store.claim(10)!.batchId);
    event(f.store, 'Next');
    let snapshotActions: { id: string; kind: string; status: string }[] = [];
    f.faux.setResponses([context => {
      snapshotActions = updates(context.messages).at(-1).actualActions;
      return answer('Noted');
    }]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(snapshotActions.filter(a => a.kind === 'qq_main__set_group_ban').length, 2, 'non-send tool capped at 2 completed entries');
    assert.ok(snapshotActions.some(a => a.id === sent1.id), 'earlier chat send must remain visible');
    assert.ok(snapshotActions.some(a => a.id === unk.id && a.status === 'unknown'), 'unknown outcome must never be dropped');
  } finally { f.store.close(); }
});

test('catalog defaultDeny hides protocol-housekeeping operations under wildcard allow unless explicitly allowed', async () => {
  const { bindNativeCatalog } = await import('../src/app-native.js');
  const catalog = {
    version: '1.0',
    actions: [
      { name: 'send_msg', readOnly: false, inputSchema: { type: 'object', properties: {} } },
      { name: 'mark_as_read', readOnly: false, inputSchema: { type: 'object', properties: {} } },
    ],
    frequent: ['send_msg'],
    defaultDeny: ['mark_as_read'],
    execute: async () => ({ ok: true }),
  };
  const controller = new AbortController();
  const wildcard = bindNativeCatalog({
    instanceId: 'chat_a', appId: 'chat', multiInstance: true, catalog,
    permissions: { allow: '*', deny: [] }, isActive: () => true, lifetimeSignal: controller.signal,
  });
  assert.equal(wildcard.allowedOperation('send_msg'), true);
  assert.equal(wildcard.allowedOperation('mark_as_read'), false);

  const explicit = bindNativeCatalog({
    instanceId: 'chat_a', appId: 'chat', multiInstance: true, catalog,
    permissions: { allow: ['send_msg', 'mark_as_read'], deny: [] }, isActive: () => true, lifetimeSignal: controller.signal,
  });
  assert.equal(explicit.allowedOperation('mark_as_read'), true);
});

test('the action ledger remembers custom chat delivery independently of spelling, routing, and App reload', async () => {
  const { defineApp } = await import('../src/app-sdk.js');
  const { inspectHealth } = await import('../src/health.js');
  const chat = defineApp({
    id: 'lantern', apiVersion: 3, traits: { multiInstance: true },
    setup(ctx) {
      ctx.tool({
        name: 'announce', description: 'Speak in the room.', parameters: { type: 'object', properties: { n: { type: 'integer' } } },
        chatTarget: () => ({ instance: 'qq_main', type: 'group', id: '100' }), endsThought: true,
        execute: (args, call) => call.action('dispatch', args, async () => ({ accepted: true })),
      });
      ctx.catalog({
        version: '1', actions: [{
          name: 'send_maintenance', readOnly: false, summary: 'Run local maintenance.',
          inputSchema: { type: 'object', properties: { n: { type: 'integer' } } },
        }],
        execute: async () => ({ ok: true }),
      });
    },
  });
  const f = fixture(undefined, undefined, undefined, () => [chat]);
  f.store.setSetting('lifeEnabled', true);
  try {
    const run = async (name: string, n: number) => {
      const tool = f.tools.current().find(t => t.name === 'lantern__' + name)!;
      await tool.execute(crypto.randomUUID(), { n });
    };
    for (let n = 0; n < 21; n++) {
      await run('announce', n);
      await run('send_maintenance', n);
    }
    assert.equal(f.store.actions(50).length, 42);
    const offline = inspectHealth(f.cfg, f.store);
    assert.deepEqual(offline.behaviorAnomalies.dominantNonSendTools.map(t => t.kind), ['lantern__send_maintenance']);
    const restarted = fixture(undefined, f.store);
    event(f.store, 'After removing the custom App');
    restarted.faux.setResponses([context => {
      const actions: { kind: string }[] = updates(context.messages).at(-1).actualActions;
      assert.equal(actions.filter(a => a.kind === 'app:lantern:dispatch').length, 8);
      assert.equal(actions.filter(a => a.kind === 'lantern__send_maintenance').length, 2);
      return answer('Quiet');
    }]);
    await restarted.brain.run(f.store.claim(10)!);
  } finally { f.store.close(); }
});
