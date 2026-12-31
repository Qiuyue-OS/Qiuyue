import { legacyV04 } from './legacy-v04/store.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AppHost, createAppInstance } from '../src/app-host.js';
import { type AppContext, type AppMessages, type ChatRecordFormatter, conversationRef, defineApp } from '../src/app-sdk.js';
import { BrainRun } from '../src/brain-run.js';
import { ChatRecord } from '../src/record.js';
import { SemanticRecall } from '../src/recall.js';
import { Store } from '../src/store.js';
import { ToolRuntime } from '../src/tool-runtime.js';
import { conversationReceipts } from '../src/webui/conversation-receipts.js';
import { config } from './helpers.js';
import { telegramMessages } from '../packages/telegram/messages.js';
import { discordMessages } from '../packages/discord/messages.js';
import { qqBotMessages } from '../packages/qq-bot/messages.js';

const account = { platform: 'sample', accountId: 'self' };
const room = { type: 'group' as const, id: 'abc' };
const other = { ...room, id: 'def' };
const chat = conversationRef(account, room.type, room.id);

async function fixture(path = ':memory:', messages?: AppMessages, learnRoom = false) {
  let known = !learnRoom;
  const store = new Store(path);
  const host = new AppHost();
  let ctx!: AppContext;
  const instance = await createAppInstance({
    store, host, settings: {}, instanceId: 'sample_main', directory: '.', dataDirectory: '.', credential: () => undefined, account,
    definition: defineApp({
      id: 'sample', apiVersion: 3, category: 'chat', traits: { multiInstance: true, account: { platform: account.platform } },
      provides: ['sample.publish'],
      setup(context) {
        ctx = context;
        if (messages) ctx.messages!(messages);
        ctx.catalog({
          version: '1',
          actions: [{ name: 'publish', readOnly: false, inputSchema: { type: 'object', properties: { title: { type: 'string' }, quote: { type: 'string' } } } }],
          conversation: () => known ? room : { possibleTypes: ['group'] },
          execute: async (_op, args) => {
            known = true;
            return { accepted: [args.title + '-a', args.title + '-b'], ...(args.quote ? { text: args.title, copy: args.quote } : {}) };
          },
        });
        ctx.capability!('sample.publish', {
          chatTarget: () => ({ instance: ctx.instanceId, ...room, id: known ? room.id : '@alias' }),
          async execute(args, call) {
            const receipt = await call.dispatch('publish', args);
            return args.quote ? { receipt } : { id: 'wrapper-id' };
          },
        });
      },
    }),
  });
  host.install([instance]);
  await host.start();
  const thought = { generation: store.settings().generation, triggers: new Set<string>(), sources: new Set<string>(), lifeOnly: false };
  const runtime = new ToolRuntime(config(), store, () => thought, host);
  return { store, host, ctx, runtime, thought, async close() { await host.stop(); store.close(); } };
}

test('a third-party message projector works across recovery, recall, offline forgetting and replay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-messages-'));
  const path = join(dir, 'life.db');
  const messages: AppMessages = {
    event(event) {
      const parts = event.payload?.parts;
      const parent = Array.isArray(parts) && parts[0]?.key;
      return { type: 'message', content: { body: [event.text] },
        quotes: parent ? [{ messageId: parent, copies: [['parts', 0]] }] : [] };
    },
  };
  const long = '123456789012345678';
  const source = { kind: 'message', conversation: room, messageId: long, actor: 'a', key: 'root', text: 'paper moon', at: 1000 };
  const payload = { parts: [{ type: 'ref', key: long, copy: source.text }, { type: 'text', body: 'reply' }] };
  const reply = { ...source, messageId: 'm/2', key: 'r', text: 'reply', payload, actor: 'b', at: 2000 };
  try {
    const f = await fixture(path, messages);
    let root: string, id: string;
    try {
      f.ctx.publish(source);
      assert.equal(f.ctx.history.latestMessageId!(room), long);
      assert.equal(f.ctx.history.latestConversationMessage(room), long);
      root = f.ctx.history.messageById(room, long)!.id;
      const embedded: string[] = [];
      const recall = new SemanticRecall(config(), f.store, { model: 'mock', async embed(lines) {
        embedded.push(...lines);
        return lines.map(() => Float32Array.of(1));
      } });
      recall.start();
      try {
        f.ctx.publishBacklog!([reply]);
        await recall.idle();
        assert.ok(embedded.includes('paper moon reply'));
      } finally { await recall.stop(); }
      assert.equal(f.ctx.history.latestConversationMessage(room), 'm/2');
      id = f.ctx.history.messageById(room, 'm/2')!.id;
      assert.equal(f.store.event(id)?.source?.recovered, true);
      f.store.writeMemory({ kind: 'note', title: 'A reminder', content: source.text, importance: 5, sources: [id] }, false);
    } finally { await f.close(); }
    const offline = new Store(path);
    try {
      assert.ok(legacyV04(offline).forget(root).length > 1);
      assert.doesNotMatch(JSON.stringify(offline.event(id)), /paper moon/);
      assert.equal(offline.event(id)?.text, 'reply');
    } finally { offline.close(); }
    const reopened = await fixture(path, messages);
    try {
      reopened.ctx.publish({ ...reply, key: 'another-delivery' });
      assert.doesNotMatch(JSON.stringify(reopened.ctx.history.messageById(room, 'm/2')), /paper moon/);
      reopened.ctx.publish({ ...reply, key: 'separate', conversation: other });
      assert.match(JSON.stringify(reopened.ctx.history.messageById(other, 'm/2')), /paper moon/);
    } finally { await reopened.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const projection: AppMessages = {
  action(op, args) {
    return {
      effect: op === 'star' ? 'reaction' : 'send',
      quotes: args.quote ? [{ messageId: 'original', copies: [['quote']] }] : [],
      receipt: result => ({
        ids: (result as any)?.accepted,
        quotes: (result as any)?.copy ? [{ messageId: 'original', copies: [['copy']] }] : [],
      }),
    };
  },
};

test('arbitrary send names, albums, native calls and renamed cross-App actions use the same scoped evidence', async () => {
  const f = await fixture(':memory:', projection);
  try {
    const { ctx, store, host, runtime, thought } = f;
    ctx.publish({ key: 'root', kind: 'message', messageId: 'original', text: 'source', conversation: room });
    const source = ctx.history.messageById(room, 'original')!;
    thought.sources.add(source.id);
    const tool = host.bind(runtime)([]).find(item => item.name === 'sample_main__publish')!;
    await tool.execute('direct', { title: 'direct' });
    const shared = await host.executeCapability(ctx.instanceId, 'sample.publish', { title: 'peer' }, runtime,
      ctx.signal, { callerInstanceId: 'reader', callerAppId: 'reader', actionKind: 'app:reader:promote' });
    assert.equal(shared.outcome.status, 'success');
    assert.deepEqual(shared.outcome.result, { id: 'wrapper-id' });
    const receipts = conversationReceipts(store.db, chat, ctx.instanceId);
    for (const id of ['direct-a', 'direct-b', 'peer-a', 'peer-b']) {
      assert.equal(ctx.history.hasSentMessage(id, room), true, id);
      assert.equal(ctx.history.hasSentMessage(id, other), false);
      assert.equal(receipts.isEcho(id), true);
      assert.equal(receipts.quotedMessage(id)?.needsVerification, false);
      assert.deepEqual(store.sentMessageSources(id, account, chat), [source.id]);
    }
    assert.equal(ctx.history.hasSentMessage('wrapper-id', room), false);
    await ctx.recordAction('star', {}, async () => ({ accepted: ['reaction-id'] }), { conversation: chat });
    assert.equal(ctx.history.hasSentMessage('reaction-id', room), false);
    ctx.publish({ key: 'echo', kind: 'message', messageId: 'peer-b', text: 'echo', conversation: room, own: true });
    legacyV04(store).forget(source.id);
    assert.equal(ctx.history.messageById(room, 'peer-b'), undefined);
    assert.equal(ctx.history.hasSentMessage('direct-a', room), false);
    assert.equal(store.isMessageForgotten(chat, 'peer-b', ctx.instanceId), true);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM sent_message_ids').get()!.n, 0);
  } finally { await f.close(); }
});

test('forgetting scrubs only the declared quote copies from arguments and native results', async () => {
  const f = await fixture(':memory:', projection);
  try {
    const { ctx, store } = f;
    ctx.publish({ key: 'original', kind: 'message', messageId: 'original', text: 'private copy', conversation: room });
    const send = () => ctx.recordAction('announce', { quote: 'private copy', body: 'keep' },
      async () => ({ accepted: ['x'], copy: { body: 'private copy' } }), { conversation: chat });
    const exposed = await send();
    legacyV04(store).forget(ctx.history.messageById(room, 'original')!.id);
    for (const id of [exposed.outcome.id, (await send()).outcome.id]) {
      assert.deepEqual(store.actionById(id)?.args, { body: 'keep' });
      assert.deepEqual(store.actionById(id)?.result, { accepted: ['x'] });
    }
    assert.equal(ctx.history.hasSentMessage('x', room), true);
    assert.throws(() => ctx.publish({ kind: 'message', conversation: room, key: 'invalid', text: 'x',
      message: { type: 'message', quotes: [{ messageId: 'x', copies: [['__proto__', 'other']] }] } }), /copy path/);
  } finally { await f.close(); }
});

test('Apps identify native edits, quotes and retractions without exposing transport fields to the scheduler', async () => {
  const event = { kind: 'message', key: 'a', text: 'text', messageId: '7', conversation: room };
  const tg = telegramMessages('self', ['sendMessage']);
  const payload = { edited_message: { chat: { id: 5 }, reply_to_message: { chat: { id: 5 }, message_id: 6 } } };
  assert.equal(tg.event!({ ...event, payload })?.type, 'edit');
  assert.equal(tg.event!({ ...event, payload })?.quotes?.[0]?.messageId, '6');
  assert.deepEqual(tg.action!('sendMessage', {})?.receipt?.([{ message_id: 41 }, { message_id: 42 }]).ids, ['41','42']);
  assert.deepEqual(qqBotMessages(() => ['123']).action!('sendC2CMessage', {})?.receipt?.({ id: 'C2C/opaque' }).ids, ['C2C/opaque']);
  const f = await fixture(':memory:', discordMessages(account.accountId));
  try {
    f.ctx.publish(event);
    const original = f.store.event(f.ctx.history.messageById(room, '7')!.id)!;
    const run = new BrainRun({ store: f.store, config: config(), owner: 'main' } as ConstructorParameters<typeof BrainRun>[0], 0,
      { batchId: 'b', events: [original] }, 'thought');
    f.ctx.publish({ ...event, key: 'gone', kind: 'notice:message_delete' });
    const removed = f.store.claim(5)!.events.find(e => e.kind === 'notice:message_delete')!;
    assert.equal(run.isRecallOfObserved(removed), true);
    assert.equal(run.isRecallOfObserved({ ...removed, source: { ...removed.source!, messageId: 'else' } }), false);
  } finally { await f.close(); }
});

test('a merged record line cites each visible event once, never a foreign ID supplied by the formatter', async () => {
  const f = await fixture();
  try {
    for (const key of ['a','b']) f.ctx.publish({ key, kind: 'message', messageId: key, text: key, conversation: room });
    const formatter: ChatRecordFormatter = { platform: account.platform, create: () => ({
      heading: () => '', title: () => '', legend: () => '', render: events => ({
        lines: ['a + b'], sources: [[...events.map(e => e.id), 'e:foreign']], last: events.at(-1)?.at,
      }),
    }) };
    const evidence = { events: new Set<string>(), actionSources: new Set<string>() };
    new ChatRecord(f.store, chat, {}, undefined, undefined, [formatter]).page(0, 10, evidence);
    assert.deepEqual(evidence.events, new Set(['a','b'].map(key => f.ctx.history.messageById(room, key)!.id)));
  } finally { await f.close(); }
});

test('edits and snapshots of a sent message follow its confirmation without counting as new sends', async () => {
  const f = await fixture(':memory:', telegramMessages(account.accountId, ['sendMessage']));
  const { ctx, store, thought } = f;
  try {
    ctx.publish({ key: 'source', kind: 'message', messageId: '5', text: 'a question', conversation: room });
    const original = ctx.history.messageById(room, '5')!;
    const action = store.beginAction('send', 'sample_main__sendMessage', {}, [original.id], [], null, chat, true);
    store.finishAction(action.action.id, 'success', { message_id: 33 }, chat,
      { ...telegramMessages(account.accountId, ['sendMessage']).action!('sendMessage', {})!, account, instance: ctx.instanceId });
    const edited = await ctx.recordAction('editMessageText', { message_id: 33, text: 'edited' }, async () => true, { conversation: chat });
    const callback = { kind: 'notice:callback_query', key: 'callback', conversation: room, text: 'edited',
      messageId: '33', actor: 'other', payload: { callback_query: { message: { message_id: 33, from: { id: account.accountId }, text: 'edited' } } } };
    ctx.publish(callback);
    const retained = store.claim(10)!.events.find(e => e.kind === callback.kind)!;
    assert.ok(retained);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM sent_message_ids WHERE action_id=?').get(edited.outcome.id)!.n, 0);
    legacyV04(store).forget(original.id);
    assert.equal(store.event(retained.id), undefined);
    assert.deepEqual(store.actionById(edited.outcome.id)?.result, { redacted: true });
    ctx.publish({ ...callback, key: 'replay' });
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM events WHERE kind=?').get(callback.kind)!.n, 0);
  } finally { await f.close(); }
});

test('the actual peer dispatch resolves an alias and keeps nested copies distinct from identical reply text', async () => {
  const f = await fixture(':memory:', projection, true);
  try {
    const { ctx, store, host, runtime } = f;
    ctx.publish({ key: 'root', kind: 'message', messageId: 'original', text: 'OK', conversation: room });
    const sent = await host.executeCapability(ctx.instanceId, 'sample.publish', { title: 'OK', quote: 'OK' }, runtime,
      ctx.signal, { callerInstanceId: 'reader', callerAppId: 'reader' });
    assert.equal(sent.outcome.status, 'success');
    assert.equal(store.actionById(sent.outcome.id)?.conversation, chat);
    assert.equal(ctx.history.hasSentMessage('OK-a', room), true);
    legacyV04(store).forget(ctx.history.messageById(room, 'original')!.id);
    assert.deepEqual(store.actionById(sent.outcome.id)?.args, { title: 'OK' });
    assert.deepEqual(store.actionById(sent.outcome.id)?.result, { receipt: { accepted: ['OK-a','OK-b'], text: 'OK' } });
  } finally { await f.close(); }
});

test('forgetting a parent quote also removes its nested relationship without reassigning the reply', async () => {
  const f = await fixture(':memory:', discordMessages(account.accountId));
  try {
    const { ctx, store } = f;
    const first = { id: 'id+1==', channel_id: room.id, content: 'first' };
    const parent = { id: 'm/2', channel_id: room.id, content: 'parent', referenced_message: first };
    const child = { id: 'child', channel_id: room.id, content: 'child', referenced_message: parent };
    for (const d of [first, parent, child]) ctx.publish({ kind: 'message', key: d.id, messageId: d.id, conversation: room, text: d.content, payload: { d } });
    assert.equal(ctx.history.messageById(room, child.id)?.source?.message?.quotes?.length, 2);
    legacyV04(store).forget(ctx.history.messageById(room, parent.id)!.id);
    assert.deepEqual(ctx.history.messageById(room, child.id)?.source?.message?.quotes, []);
    assert.equal(ctx.history.messageById(room, first.id)?.text, 'first');
    assert.doesNotMatch(JSON.stringify(ctx.history.messageById(room, child.id)), /first|parent/);
  } finally { await f.close(); }
});

test('a projected ID cannot turn an unknown outcome into a send or permit a repeat', async () => {
  const f = await fixture();
  try {
    const { store, ctx } = f;
    const action = store.beginAction('attempt', 'sample_main__publish', {}, [], [], null, chat, true).action;
    const meta = { ...projection.action!('publish', {})!, account, instance: ctx.instanceId };
    store.finishAction(action.id, 'unknown', { accepted: ['unverified'] }, chat, meta);
    assert.equal(ctx.history.hasSentMessage('unverified', room), false);
    assert.equal(conversationReceipts(store.db, chat, ctx.instanceId).isEcho('unverified'), false);
    assert.equal(store.beginAction('another', action.kind, {}, [], [], null, chat, true).fresh, false);
    store.resolveUnknownAction({ actionId: action.id, status: 'success', reasonCode: 'confirmed_remote_effect', operator: 'cli', evidence: 'Verified externally' });
    assert.equal(ctx.history.hasSentMessage('unverified', room), true);
    assert.equal(conversationReceipts(store.db, chat, ctx.instanceId).isEcho('unverified'), true);
  } finally { await f.close(); }
});

test('App message content stays separate from the model, receipts and delivery evidence', async () => {
  const secret = 'https://images.example.org/1?sig=private';
  const f = await fixture(':memory:', {
    event: () => ({ type: 'message', content: { body: ['literal [image]'], attachments: [{ kind: 'image', target: secret }] } }),
    action: () => ({ effect: 'send', content: { body: ['outgoing display'] }, receipt: () => ({ ids: ['sent'] }) }),
  });
  try {
    const { ctx, store } = f;
    ctx.publishBacklog!([{ key: 'm', at: 1000, kind: 'message', messageId: '1', text: 'for the model', conversation: room }]);
    const event = ctx.history.messageById(room, '1')!;
    assert.equal(event.text, 'for the model');
    assert.doesNotMatch(JSON.stringify(event), /private|literal/);
    const eventContent = () => store.db.prepare('SELECT chat_content FROM events WHERE id=?').get(event.id)!.chat_content;
    assert.equal(JSON.parse(String(eventContent())).attachments[0].target, secret);
    ctx.publish({ key: 'm', kind: 'message', messageId: '1', text: 'duplicate', conversation: room,
      message: { type: 'message', content: { body: ['replacement'] } } });
    assert.equal(JSON.parse(String(eventContent())).body[0], 'literal [image]');
    const send = await ctx.recordAction('publish', { title: 'original' }, async () => ({ ok: true }), { conversation: chat });
    const action = store.actionById(send.outcome.id)!;
    const actionContent = () => store.db.prepare('SELECT chat_content FROM actions WHERE id=?').get(action.id)!.chat_content;
    assert.equal(JSON.parse(String(actionContent())).body[0], 'outgoing display');
    assert.doesNotMatch(JSON.stringify(action), /outgoing display/);
    assert.equal(ctx.history.hasSentMessage('sent', room), true);
    store.db.prepare('UPDATE events SET payload=? WHERE id=?').run(JSON.stringify({ scrubbed: true }), event.id);
    store.db.prepare('UPDATE actions SET result=? WHERE id=?').run(JSON.stringify({ redacted: true }), action.id);
    assert.equal(eventContent(), null);
    assert.equal(actionContent(), null);
  } finally { await f.close(); }
});

test('official QQ Bot supplies typed attachments, embeds and sends directly from the App', () => {
  const app = qqBotMessages(() => ['123']);
  const event = app.event!({ key: 'sample', conversation: room, kind: 'message', text: 'transport summary',
    payload: { d: { content: '<@!123> [image: literal]', message_reference: { message_id: 'parent' },
      embeds: [{ title: 'Park' }], attachments: [{ content_type: 'image/png', url: 'gchat.qpic.cn/pic', filename: 'pic' }] } } });
  assert.deepEqual(event?.content?.body, ['[image: literal]']);
  assert.equal(event?.content?.cards?.[0]?.title, 'Park');
  assert.equal(event?.content?.attachments?.[0]?.target, 'https://gchat.qpic.cn/pic');
  assert.equal(event?.quotes?.[0]?.messageId, 'parent');
  const send = app.action!('sendGroupMessage', { markdown: { content: 'note' }, media_ref: 'drawing:abc' });
  assert.deepEqual(send?.content, { body: ['note'], drawings: ['drawing:abc'] });
});
