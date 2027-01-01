import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateChatHistory } from '../src/chat-migration.js';
import { Store } from '../src/store.js';
import { conversationRef, type AppMessages } from '../src/app-sdk.js';
import { readActionMessage } from '../src/store/messages.js';
import { localChatMessages } from '../packages/local-chat/messages.js';

const account = { platform: 'sample', accountId: 'desk:a' };
const instance = 'test_main';
const conversation = conversationRef(account, 'group', 'A');
const source = { ...account, instance, conversation, conversationType: 'group' as const, own: false, addressed: false, attention: 'normal' as const };

test('one migration per snapshot and account, resuming at the last committed batch without dispatching', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-migration-'));
  const path = join(dir, 'life.sqlite');
  const snapshot = join(dir, 'before.sqlite');
  let store = new Store(path);
  try {
    store.transaction(() => {
      for (let i = 0; i < 300; i++) store.receive({ key: 'event' + i, kind: 'message', at: i, text: 'old', source,
        payload: { message_id: i, text: 'display ' + i, reply: i ? String(i - 1) : undefined } });
      store.receive({ key: 'foreign', kind: 'message', at: 1, text: 'never project', source: { ...source, instance: 'other' }, payload: {} });
      store.receive({ key: 'new', kind: 'message', at: 2, text: 'never project', source, payload: {} }, false, { body: ['already projected'] });
    });
    const send = store.beginAction('a', instance + '__post', { caption: 'note' }, [], [], null, conversation, true).action;
    store.finishAction(send.id, 'unknown', { id: 'tentative' });
    const hidden = store.beginAction('b', instance + '__post', { caption: 'redacted' }, [], [], null, conversation, true).action;
    store.finishAction(hidden.id, 'success', { redacted: true });
    store.beginAction('c', 'app:other:share', { caption: 'foreign' }, [], [], null, conversation, true);
    store.close();
    copyFileSync(path, snapshot);
    store = new Store(path);
    const seen: number[] = [];
    const stop = new AbortController();
    const projector: AppMessages = {
      event(e) {
        assert.equal(store.db.isTransaction, false);
        assert.equal(e.text, 'old');
        assert.equal(e.conversation?.id, 'A');
        seen.push(Number(e.messageId));
        if (seen.length === 256) stop.abort();
        const id = e.payload?.reply;
        return { type: 'message', quotes: id ? [{ messageId: String(id) }] : [], content: { body: [String(e.payload?.text)] } };
      },
      action(op, args) {
        assert.equal(store.db.isTransaction, false);
        assert.equal(op, 'post');
        assert.equal(args.caption, 'note');
        return { effect: 'send', quotes: [{ messageId: '1' }], content: { body: ['note'] },
          receipt() { throw new Error('receipts must not be reinterpreted'); } };
      },
    };
    await assert.rejects(migrateChatHistory(store, instance, account, projector, stop.signal), /abort/i);
    store.close();
    store = new Store(path);
    assert.deepEqual(await migrateChatHistory(store, instance, account, projector), { events: 44, actions: 0 });
    assert.deepEqual(seen, Array.from({ length: 300 }, (_, i) => i));
    assert.deepEqual(await migrateChatHistory(store, instance, account, projector), { events: 0, actions: 0 });
    assert.equal(store.db.prepare('SELECT count(*) n FROM events WHERE chat_content IS NULL').get()?.n, 1);
    const row = store.db.prepare("SELECT * FROM events WHERE source_key='event299'").get()!;
    assert.equal(JSON.parse(String(row.source)).message.quotes[0].messageId, '298');
    assert.equal(JSON.parse(String(row.source)).messageId, '299');
    assert.equal(JSON.parse(String(row.payload)).message_id, 299);
    assert.equal(row.text, 'old');
    assert.equal(store.actionById(send.id)?.status, 'unknown');
    assert.deepEqual(store.actionById(send.id)?.result, { id: 'tentative' });
    assert.deepEqual(readActionMessage(store.db, send.id)?.ids, ['tentative']);
    assert.equal(readActionMessage(store.db, send.id)?.quotes?.[0]?.messageId, '1');
    assert.equal(store.db.prepare('SELECT count(*) n FROM actions WHERE chat_content IS NOT NULL').get()?.n, 1);
    store.close();
    store = new Store(snapshot);
    assert.deepEqual(await migrateChatHistory(store, instance, account, projector), { events: 300, actions: 1 });
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a failed projection leaves the batch retryable, preserving local replies and committed metadata', async () => {
  const store = new Store(':memory:');
  try {
    for (const id of ['one','two']) store.receive({ key: id, kind: 'message', at: 1, text: id,
      source: { ...source, messageId: id }, payload: { replyTo: 'root' } });
    await assert.rejects(migrateChatHistory(store, instance, account, {
      event(event) { if (event.text === 'two') throw new Error('interrupted'); return localChatMessages.event!(event); },
    }), /interrupted/);
    assert.equal(store.db.prepare('SELECT count(chat_content) n FROM events').get()?.n, 0);
    assert.deepEqual(await migrateChatHistory(store, instance, account, localChatMessages), { events: 2, actions: 0 });
    assert.equal(store.db.prepare("SELECT json_extract(source,'$.message.quotes[0].messageId') q FROM events").get()?.q, 'root');
  } finally { store.close(); }
});

test('a retained event that names its message only in the platform body keeps that ID', async () => {
  const store = new Store(':memory:');
  try {
    const payloads = [
      { message: { message_id: 7 } }, { edited_channel_post: { message_id: 8 } },
      { callback_query: { message: { message_id: 9 } } }, { d: { id: '10' } },
    ];
    payloads.forEach((payload, i) => store.receive({ key: 'body' + i, kind: 'message', at: i, text: 'old', source, payload }));
    const seen: unknown[] = [];
    await migrateChatHistory(store, instance, account, { event(event) {
      seen.push(event.messageId);
      return { type: 'message', content: { body: [event.text] } };
    } });
    assert.deepEqual(seen, ['7', '8', '9', '10']);
    assert.deepEqual(store.db.prepare("SELECT json_extract(source,'$.messageId') id FROM events ORDER BY rowid").all().map(row => row.id), seen);
  } finally { store.close(); }
});

test('cross-App share receipts retain public summaries without replaying another App’s arguments', async () => {
  const store = new Store(':memory:');
  try {
    const action = store.beginAction('share', 'app:reader:share', { instance, private: 'hidden' }, [], [], null, conversation, true).action;
    store.finishAction(action.id, 'success', { message_id: 'm', url: 'https://example.org/view?id=private#key' });
    const counts = await migrateChatHistory(store, instance, account, { action() { return assert.fail('no callbacks'); } });
    assert.equal(counts.actions, 1);
    const stored = store.db.prepare('SELECT chat_content FROM actions WHERE id=?').get(action.id)!;
    assert.doesNotMatch(String(stored.chat_content), /private|hidden|#key/);
    assert.equal(JSON.parse(String(stored.chat_content)).cards[0].title, 'https://example.org/view');
    assert.deepEqual(readActionMessage(store.db, action.id)?.ids, ['m']);
  } finally { store.close(); }
});
