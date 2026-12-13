import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage as answer, fauxToolCall as call } from '@earendil-works/pi-ai';
import { deferred, fixture, qqEvent, toPublishedInboundEvent } from './helpers.js';
import { embeddingConfig } from './embedding-helpers.js';
import { SemanticRecall } from '../src/recall.js';
import { Store } from '../src/store.js';
import { ChatRecord } from '../src/record.js';
import { telegramChatRecordFormatter } from '../packages/telegram/record.js';
import { discordChatRecordFormatter } from '../packages/discord/record.js';

test('forgetting a quoted message takes what rests on a reply to it, but keeps the reply', async () => {
  const f = fixture();
  const { store } = f;
  const say = (groupId: number, message_id: number, text: string, target?: number) => store.receive(qqEvent({
    key: crypto.randomUUID(), kind: 'message', groupId, actorId: 7, text, at: Date.now(),
    payload: { message_id, message: [...(target ? [{ type: 'reply', data: { id: String(target) } }] : []), { type: 'text', data: { text } }] },
  }, store))!;
  try {
    const original = say(100, -42, 'tea');
    const other = say(200, -42, 'coffee');
    store.acknowledge(store.claim(10)!.batchId);
    const reply = say(100, 11, 'yes', -42);
    f.faux.setResponses([answer(call('remember', { kind: 'experience', content: 'tea time' })), answer('Quiet')]);
    await f.brain.run(store.claim(10)!);
    const memory = store.search('tea time')[0]!;
    assert.deepEqual(memory.sources, [reply.id]);
    assert.deepEqual([...f.brain.thought.triggers], [reply.id]);
    const derived = store.writeMemory({ kind: 'note', title: 'diary', content: 'tea time', importance: 5, sources: [memory.id] }, false);
    const plan = store.forgetPlan(original.id);
    assert.deepEqual(new Set(plan), new Set([memory.id, derived.id, original.id]));
    assert.ok(store.event(original.id));
    assert.deepEqual(store.forget(original.id), plan);
    assert.equal(store.search('tea time', 8, [], true).length, 0);
    assert.equal(store.event(reply.id)?.text, 'yes');
    assert.equal(store.event(other.id)?.text, 'coffee');
    const after = store.writeMemory({ kind: 'note', title: 'later', content: 'yes', importance: 5, sources: [reply.id] }, false);
    assert.deepEqual(after.sources, [reply.id]);
  } finally { store.close(); }
});

test('forgetting a memory about a reply leaves the quoted message, and what rests on it, alone', () => {
  const store = new Store(':memory:');
  const say = (message_id: number, actorId: number, text: string, target?: number) => store.receive(qqEvent({
    key: crypto.randomUUID(), kind: 'message', groupId: 100, actorId, text, at: Date.now(),
    payload: { message_id, message: [...(target ? [{ type: 'reply', data: { id: String(target) } }] : []), { type: 'text', data: { text } }] },
  }, store))!;
  try {
    const announcement = say(1, 7, 'big news');
    const aboutIt = store.writeMemory({ kind: 'experience', title: 'news', content: 'Seven shared big news', importance: 8, sources: [announcement.id] }, false);
    const reply = say(2, 8, 'lol', 1);
    const laugh = store.writeMemory({ kind: 'experience', title: 'laugh', content: 'Eight laughed', importance: 2, sources: [reply.id] }, false);
    assert.deepEqual(new Set(store.forget(laugh.id)), new Set([laugh.id, reply.id]));
    assert.ok(store.event(announcement.id));
    assert.ok(store.memory(aboutIt.id));
  } finally { store.close(); }
});

test('forget invalidates queued and in-flight embeddings that included a quote', async () => {
  const store = new Store(':memory:');
  const hold = deferred(), calls: string[][] = [];
  const recall = new SemanticRecall(embeddingConfig(), store, {
    model: 'test',
    async embed(texts) {
      calls.push(texts);
      await hold.promise;
      return texts.map(() => Float32Array.of(1));
    },
  });
  const say = (message_id: number, text: string, reply = false) => store.receive(qqEvent({
    key: crypto.randomUUID(), kind: 'message', groupId: 100, actorId: 7, text, at: Date.now(),
    payload: { message_id, message: reply ? [{ type: 'reply', data: { id: '42' } }] : [] },
  }, store))!;
  try {
    const original = say(42, 'tea');
    recall.start();
    const active = say(43, 'one', true), queued = say(44, 'two', true);
    assert.deepEqual(calls, [['tea one']]);
    store.forget(original.id);
    hold.resolve();
    await recall.idle();
    assert.equal(calls.length, 1);
    assert.deepEqual(recall.queries([active, queued]), []);
  } finally {
    hold.resolve();
    await recall.stop();
    store.close();
  }
});

for (const platform of ['telegram', 'discord']) {
  test(`${platform}: forget clears only the quoted snapshot, across edits, replay and restart`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'qiuyue-quote-'));
    const path = join(dir, 'test.sqlite');
    let store = new Store(path);
    const tg = platform === 'telegram';
    const body = tg
      ? { message_id: 22, chat: { id: 5 }, caption: 'sky', photo: [{ file_id: 'blue_photo' }] }
      : { id: '22', channel_id: '5', content: 'sky', attachments: [{ filename: 'blue_photo' }] };
    const quoted = tg
      ? { reply_to_message: body, quote: { text: 'selected words' } }
      : { message_reference: { message_id: '22' }, referenced_message: body };
    const message = (kind = 'message', reply = false, accountId = '900', id = '5') => toPublishedInboundEvent({
      key: crypto.randomUUID(), kind, text: reply ? 'nice' : 'sky', conversation: { type: 'group', id },
      messageId: reply ? '23' : '22',
      payload: tg ? { message: reply ? { message_id: 23, chat: { id: 5 }, text: 'nice', ...quoted } : body }
        : { d: reply ? { id: '23', channel_id: '5', content: 'nice', ...quoted } : body },
    }, { platform, accountId }, 'sample');
    try {
      const original = store.receive(message())!;
      const edited = store.receive(message(tg ? 'message' : 'notice:message_update'))!;
      const reply = store.receive(message('message', true))!;
      const separateAccount = store.receive(message('message', false, '901'))!;
      const separateChat = store.receive(message('message', false, '900', '6'))!;
      const memory = store.writeMemory({ kind: 'experience', title: 'view', content: 'the sky', importance: 5, sources: [reply.id] }, false);
      assert.deepEqual(memory.sources, [reply.id]);
      const wake = store.schedule('look again', 'commitment', Date.now() + 60_000, [reply.id]);
      const action = store.beginAction('one', 'reply', { text: 'nice' }, [reply.id]).action;
      const ledger = (key: string, chat = original.source!.conversation!) => store.beginAction(key, 'reply', { text: key }, [], [], null, chat).action;
      const early = ledger('early'), late = ledger('late'), unrelated = ledger('other', separateChat.source!.conversation!);
      const result = tg ? { message_id: 30, chat: { id: 5 }, text: 'my words', ...quoted } : { id: '30', channel_id: '5', content: 'my words', ...quoted };
      const ownPart = tg ? { message_id: 30, chat: { id: 5 }, text: 'my words' } : { id: '30', channel_id: '5', content: 'my words' };
      store.finishAction(early.id, 'success', result);
      store.finishAction(unrelated.id, 'success', result);
      const quotedBefore = tg ? store.beginAction('quoting', 'reply', { text: 'earlier', reply_parameters: { message_id: 22, quote: 'selected words' } }, [], [], null, original.source!.conversation!).action : undefined;
      const preview = store.forgetPlan(original.id);
      assert.deepEqual(new Set(preview), new Set([original.id, edited.id, memory.id, wake.id]));
      assert.match(JSON.stringify(store.event(reply.id)), /blue_photo/);
      assert.deepEqual(store.forget(original.id), preview);
      assert.deepEqual(store.actionById(action.id)?.result, { redacted: true });
      store.finishAction(late.id, 'success', result);
      // An action that only quoted the forgotten message keeps its own words and outcome, without the quote.
      assert.deepEqual(store.actionById(early.id)?.result, ownPart);
      assert.deepEqual(store.actionById(early.id)?.args, { text: 'early' });
      assert.deepEqual(store.actionById(late.id)?.result, ownPart);
      assert.deepEqual(store.actionById(unrelated.id)?.result, result);
      if (tg) {
        const args = { text: 'replying', reply_parameters: { message_id: 22, quote: 'selected words', quote_position: 0 } };
        const pending = store.beginAction('next', 'reply', args, [], [], null, original.source!.conversation!).action;
        assert.deepEqual(pending.args, { text: 'replying', reply_parameters: { message_id: 22 } });
        assert.equal(pending.result, null);
        assert.equal(store.beginAction('next', 'reply', args, [], [], null, original.source!.conversation!).fresh, false);
        assert.deepEqual(store.actionById(quotedBefore!.id)?.args, { text: 'earlier', reply_parameters: { message_id: 22 } });
      }
      assert.equal(store.event(reply.id)?.text, 'nice');
      assert.doesNotMatch(JSON.stringify(store.event(reply.id)), /sky|blue_photo|selected words/);
      const record = new ChatRecord(store, reply.source!.conversation!, {}, undefined, undefined, [tg ? telegramChatRecordFormatter : discordChatRecordFormatter]);
      // An observation claimed before the forget is built from the store as it is now.
      assert.equal(store.current(original), undefined);
      const current = store.current(reply)!;
      assert.match(record.observe([current]), /nice/);
      assert.doesNotMatch(record.observe([current]), /sky|selected words/);
      store.close();
      store = new Store(path);
      assert.equal(store.receive(message()), undefined);
      assert.equal(store.receive(message('notice:message_update')), undefined);
      const later = store.receive(message('message', true))!;
      assert.equal(later.text, 'nice');
      assert.doesNotMatch(JSON.stringify(later), /sky|blue_photo|selected words/);
      assert.ok(store.event(separateAccount.id));
      assert.ok(store.event(separateChat.id));
      assert.match(JSON.stringify(store.receive(message('message', true, '901'))), /blue_photo/);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
}

for (const platform of ['telegram', 'discord']) {
  test(`${platform}: forgetting its own reply also clears the action that sent it, and the words it quoted from a forgotten message`, () => {
    const store = new Store(':memory:');
    const tg = platform === 'telegram';
    const conversation = { type: 'group' as const, id: '5' };
    const message = (id: number, text: string, own = false, quote?: number) => store.receive(toPublishedInboundEvent({
      key: crypto.randomUUID(), kind: 'message', text, conversation, messageId: String(id), own,
      payload: tg
        ? { message: { message_id: id, chat: { id: 5 }, text, ...(quote ? { reply_to_message: { message_id: quote, chat: { id: 5 }, text: 'sky' } } : {}) } }
        : { d: { id: String(id), channel_id: '5', content: text, ...(quote ? { message_reference: { message_id: String(quote) }, referenced_message: { id: String(quote), channel_id: '5', content: 'sky' } } : {}) } },
    }, { platform, accountId: '900' }, 'sample'))!;
    try {
      const original = message(22, 'sky');
      const chat = original.source!.conversation!;
      // The reply it sent, as the ledger holds it with no observation source, and as the gateway brought it back.
      const sent = store.beginAction('mine', 'reply', tg ? { text: 'my reply', reply_parameters: { message_id: 22 } } : { content: 'my reply', message_reference: { message_id: '22' } }, [], [], null, chat).action;
      store.finishAction(sent.id, 'success', tg ? { message_id: 40, chat: { id: 5 }, text: 'my reply' } : { id: '40', channel_id: '5', content: 'my reply' });
      const echo = message(40, 'my reply', true, 22);
      const other = store.beginAction('other', 'reply', tg ? { text: 'unrelated' } : { content: 'unrelated' }, [], [], null, chat).action;
      store.finishAction(other.id, 'success', tg ? { message_id: 41, chat: { id: 5 }, text: 'unrelated' } : { id: '41', channel_id: '5', content: 'unrelated' });
      const memory = store.writeMemory({ kind: 'experience', title: 'exchange', content: 'the sky and my reply', importance: 5, sources: [original.id, echo.id] }, false);
      const before = tg ? store.beginAction('before', 'reply', { text: 'earlier', reply_parameters: { message_id: 22, quote: 'sky' } }, [], [], null, chat).action : undefined;
      if (before) store.finishAction(before.id, 'success', { message_id: 45, chat: { id: 5 }, text: 'earlier', quote: { text: 'sky', position: 0 } });
      store.forget(memory.id);
      if (before) {
        assert.deepEqual(store.actionById(before.id)?.args, { text: 'earlier', reply_parameters: { message_id: 22 } });
        assert.deepEqual(store.actionById(before.id)?.result, { message_id: 45, chat: { id: 5 }, text: 'earlier' });
      }
      assert.equal(store.event(echo.id), undefined);
      assert.deepEqual(store.actionById(sent.id)?.args, {});
      assert.deepEqual(store.actionById(sent.id)?.result, { redacted: true });
      assert.equal(store.actionById(sent.id)?.status, 'success');
      assert.deepEqual(store.actionById(other.id)?.result, tg ? { message_id: 41, chat: { id: 5 }, text: 'unrelated' } : { id: '41', channel_id: '5', content: 'unrelated' });
      if (tg) {
        // A result may carry the quoted words with no snapshot of the message they came from.
        const request = { text: 'replying', reply_parameters: { message_id: 22, quote: 'sky' } };
        const later = store.beginAction('later', 'reply', request, [], [], null, chat).action;
        store.finishAction(later.id, 'success', { message_id: 50, chat: { id: 5 }, text: 'replying', quote: { text: 'sky', position: 0 } });
        assert.deepEqual(store.actionById(later.id)?.result, { message_id: 50, chat: { id: 5 }, text: 'replying' });
        assert.doesNotMatch(JSON.stringify(store.actionById(later.id)), /sky/);
      }
    } finally { store.close(); }
  });
}
