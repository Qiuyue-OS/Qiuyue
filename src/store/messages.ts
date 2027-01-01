import type { DatabaseSync } from 'node:sqlite';
import type { AppAccount, MessageAction, MessageContext, MessageQuote, MessageReceipt } from '../app-sdk.js';
import { parseConversationRef } from '../identity.js';

/** Live only. The operation's App never runs during offline reads, restoration or recovery. */
export interface MessageDispatch extends MessageAction {
  instance: string;
  account: AppAccount;
}

/** Version-independent facts stored alongside a ledger entry. No native objects or quoted text. */
export interface ActionMessage {
  instance: string;
  effect: MessageAction['effect'];
  quotes?: readonly MessageQuote[];
  ids?: string[];
  targetId?: string;
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 256 || /[\x00-\x1f]/.test(value)) {
    throw new Error('Expected a non-empty native message ID of at most 256 characters.');
  }
  return value;
}

export function messageQuotes(quotes: readonly MessageQuote[] | undefined): MessageQuote[] | undefined {
  if (quotes === undefined) return;
  if (!Array.isArray(quotes) || quotes.length > 1024) throw new Error('Invalid message quotes.');
  return quotes.map((q: MessageQuote) => {
    const messageId = id(q.messageId);
    if (q.own !== undefined && typeof q.own !== 'boolean') throw new Error('Invalid quote ownership.');
    return { messageId, ...(q.own !== undefined && { own: q.own }) };
  });
}

export function messageContext(message: MessageContext, messageId: string | undefined): MessageContext {
  const { type, semanticText } = message;
  if (!['message', 'edit', 'snapshot', 'retract', 'notice'].includes(type)) throw new Error('Invalid message context.');
  if (type !== 'notice' && type !== 'message') id(messageId);
  if (semanticText !== undefined && (typeof semanticText !== 'string' || semanticText.length > 64_000)) throw new Error('Invalid semantic text.');
  const quotes = messageQuotes(message.quotes);
  const attachments = message.attachments?.slice(0, 10).map(({kind, filename, mimeType}) => {
    if (!['image', 'voice', 'audio', 'video', 'document', 'file'].includes(kind)) throw new Error('Invalid attachment kind.');
    return { kind, ...(typeof filename === 'string' && { filename: filename.slice(0, 256) }),
      ...(typeof mimeType === 'string' && { mimeType: mimeType.slice(0, 128) }) };
  });
  return { type, ...(quotes && { quotes }), ...(attachments && { attachments }), ...(semanticText !== undefined && { semanticText }) };
}

export function bindMessage(binding: MessageDispatch | undefined, chat?: string): ActionMessage | undefined {
  if (!binding) return;
  const scope = chat && parseConversationRef(chat);
  if (scope && (scope.platform !== binding.account.platform || scope.accountId !== binding.account.accountId)) {
    throw new Error('Message target does not belong to this App account.');
  }
  if (!['send', 'edit', 'reaction', 'retract', 'other'].includes(binding.effect)) throw new Error('Invalid message effect.');
  return { instance: binding.instance, effect: binding.effect, quotes: messageQuotes(binding.quotes),
    ...(binding.effect === 'edit' && binding.targetId !== undefined && { targetId: id(binding.targetId) }) };
}

/** Receipt projection cannot undo an external send, or turn an unknown outcome into success. */
export function projectReceipt(binding: MessageDispatch, result: unknown): MessageReceipt {
  const value = binding.receipt?.(structuredClone(result));
  if (value?.ids !== undefined && (!Array.isArray(value.ids) || value.ids.length > 1024)) throw new Error('Invalid receipt IDs.');
  return { ids: binding.effect === 'send' || binding.effect === 'edit' ? [...new Set(value?.ids?.map(id) ?? [])] : [] };
}

export function readActionMessage(db: DatabaseSync, actionId: string): ActionMessage | undefined {
  const row = db.prepare('SELECT data FROM action_messages WHERE action_id=?').get(actionId);
  return row ? JSON.parse(String(row.data)) : undefined;
}

export function writeActionMessage(db: DatabaseSync, actionId: string, data: ActionMessage) {
  db.prepare('INSERT OR REPLACE INTO action_messages(action_id,data) VALUES (?,?)').run(actionId, JSON.stringify(data));
  db.prepare('DELETE FROM sent_message_ids WHERE action_id=?').run(actionId);
  if (data.effect !== 'send') return;
  for (const messageId of data.ids ?? []) {
    db.prepare('INSERT INTO sent_message_ids(action_id,message_id) VALUES (?,?)').run(actionId, messageId);
  }
}
