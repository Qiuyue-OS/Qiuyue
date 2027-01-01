import { setImmediate as nextTurn } from 'node:timers/promises';
import type { AppAccount, AppMessages, AppPublishEvent, MessageAction } from './app-sdk.js';
import { encodeChatContent } from './chat-content.js';
import type { EnvironmentEvent } from './domain.js';
import { parseConversationRef, parsePersonRef } from './identity.js';
import type { Store } from './store.js';
import { messageContext, messageQuotes, writeActionMessage } from './store/messages.js';
import { receiptReader } from './store/receipts.js';

interface Progress {
  events: number;
  actions: number;
  done: boolean;
}

// Events saved before App message projections name their message only in the
// platform's own body.
function nativeMessageId(source: NonNullable<EnvironmentEvent['source']>, payload: Record<string, any>) {
  if (source.message && !['message', 'edit', 'snapshot'].includes(source.message.type)) return;
  const body = payload.message ?? payload.edited_message ?? payload.channel_post ?? payload.edited_channel_post
    ?? payload.business_message ?? payload.edited_business_message ?? payload.callback_query?.message ?? payload.d;
  const id = source.messageId ?? payload.message_id ?? body?.message_id ?? body?.id;
  return id == null ? undefined : String(id);
}

// Earlier cross-App shares saved a public title or link alongside the chat
// receipt. Never pass a wrapper's private arguments to the receiving App.
function sharedPost(instance: string, args: Record<string, unknown>, result: Record<string, unknown> | null): MessageAction | undefined {
  if (!result || (result.instance ?? args.instance) !== instance) return;
  const link = typeof result.url === 'string' ? URL.parse(result.url) : null;
  const url = link?.protocol === 'https:' && !link.port && !link.username && !link.password
    ? link.origin + link.pathname : undefined;
  const title = typeof result.title === 'string' && result.title.trim() ? result.title.trim() : url;
  return { effect: 'send', content: { body: [], cards: title ? [{ title, url }] : [] } };
}

// One watermark per bound instance, kept inside the snapshot. The normal App setup
// supplies its own pure projectors. Never dispatch, replay a receipt or run an App
// from WebUI, snapshot restore or store initialization.
export async function migrateChatHistory(store: Store, instance: string, account: AppAccount, messages: AppMessages, signal?: AbortSignal) {
  const { db } = store;
  const prefix = account.platform + ':' + encodeURIComponent(account.accountId) + ':';
  const key = 'chatContent:v1:' + prefix + instance;
  const progress = store.setting<Progress>(key, { events: 0, actions: 0, done: false });
  const counts = { events: 0, actions: 0 };
  if (progress.done) return counts;
  const ledger = receiptReader(db);
  const eventRows = db.prepare(`SELECT rowid,id,source_key,conversation_ref,at,text,payload,source FROM events
    WHERE rowid>? AND kind='message' AND chat_content IS NULL AND instr(conversation_ref,?)=1
      AND json_extract(source,'$.instance')=? ORDER BY rowid LIMIT 256`);
  const actionRows = db.prepare(`SELECT rowid,id,kind,conversation,chat_action,args,result FROM actions
    WHERE rowid>? AND chat_content IS NULL AND instr(conversation,?)=1
      AND coalesce(json_extract(result,'$.redacted'),0)=0 ORDER BY rowid LIMIT 256`);
  const saveEvent = db.prepare(`UPDATE events SET chat_content=?,source=?
    WHERE id=? AND chat_content IS NULL AND source=? AND payload=? AND text=?`);
  const saveAction = db.prepare(`UPDATE actions SET chat_content=? WHERE id=? AND chat_content IS NULL AND args=? AND result IS ?`);

  for (;;) {
    signal?.throwIfAborted();
    const events = messages.event ? eventRows.all(progress.events, prefix, instance) : [];
    const actions = messages.action ? actionRows.all(progress.actions, prefix) : [];
    // Do all App work before opening a write transaction. Materialize strings
    // and copy validated fields, leaving no callbacks inside the transaction.
    const writes: (() => void)[] = [];
    for (const row of events) {
      progress.events = Number(row.rowid);
      const room = parseConversationRef(String(row.conversation_ref));
      const source = JSON.parse(String(row.source));
      if (!room || source.platform !== account.platform || source.accountId !== account.accountId
        || source.conversation !== row.conversation_ref) continue;
      const payload = JSON.parse(String(row.payload));
      const messageId = nativeMessageId(source, payload);
      const event: AppPublishEvent = {
        key: String(row.source_key), kind: 'message', at: Number(row.at), text: String(row.text), payload,
        conversation: { type: room.type, id: room.id }, conversationName: source.conversationName,
        actor: source.actor && parsePersonRef(source.actor)?.id, actorName: source.actorName,
        own: source.own, addressed: source.addressed, messageId,
      };
      const projection = messages.event!(event);
      if (!projection?.content) continue;
      const display = encodeChatContent(projection.content, 'incoming');
      if (display === null) throw new Error('Invalid historical display content for event ' + row.id);
      source.messageId ??= messageId;
      source.message ??= messageContext(projection, messageId);
      const updated = JSON.stringify(source);
      writes.push(() => {
        if (!saveEvent.run(display, updated, row.id!, row.source!, row.payload!, row.text!).changes) throw new Error('Historical event changed during migration.');
        counts.events++;
      });
    }
    for (const row of actions) {
      progress.actions = Number(row.rowid);
      // A cross-App wrapper's arguments belong to its caller. Never hand those
      // to another App, even if the action is bound to the same conversation.
      const kind = String(row.kind);
      const owner = [instance + '__', 'app:' + instance + ':', 'cap:' + instance + ':'].find(p => kind.startsWith(p));
      const share = /^(?:app|plugin):[^:]+:share$/.test(kind);
      if (!owner && !share) continue;
      const existing = ledger.metadata(String(row.id));
      if (existing && (existing.instance !== instance || existing.effect !== 'send')) continue;
      const args = JSON.parse(String(row.args));
      const projected = owner ? messages.action!(kind.slice(owner.length), args)
        : sharedPost(instance, args, JSON.parse(String(row.result)));
      if (projected?.effect !== 'send' || !projected.content) continue;
      const display = encodeChatContent(projected.content, 'outgoing');
      if (display === null) throw new Error('Invalid historical display content for action ' + row.id);
      const quotes = messageQuotes(projected.quotes);
      const ids = ledger.ids(row);
      if (!owner && !ids.length) continue;
      writes.push(() => {
        if (!saveAction.run(display, row.id!, row.args!, row.result ?? null).changes) throw new Error('Historical action changed during migration.');
        if (!existing) writeActionMessage(db, String(row.id), { instance, effect: 'send', ids, quotes });
        counts.actions++;
      });
    }
    progress.done = !events.length && !actions.length;
    store.transaction(() => {
      for (const write of writes) write();
      store.setSetting(key, progress);
    });
    if (progress.done) return counts;
    await nextTurn();
  }
}
