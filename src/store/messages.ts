import { isDeepStrictEqual } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import type { AppAccount, MessageAction, MessageContext, MessageQuote, MessageReceipt } from '../app-sdk.js';
import { parseConversationRef } from '../identity.js';

/** Live only. The operation's App never runs during offline reads, restoration or forgetting. */
export interface MessageDispatch extends MessageAction {
  instance: string;
  account: AppAccount;
}

/** Version-independent facts stored alongside a ledger entry. No native objects or quoted text. */
export interface ActionMessage {
  instance: string;
  effect: MessageAction['effect'];
  quotes?: readonly MessageQuote[];
  resultQuotes?: readonly MessageQuote[];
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
    if (q.copies !== undefined && (!Array.isArray(q.copies) || q.copies.length > 64)) throw new Error('Invalid quote copies.');
    const copies = q.copies?.map(path => {
      if (!Array.isArray(path) || !path.length || path.length > 128 || path.some(key =>
        typeof key === 'number' ? !Number.isSafeInteger(key) || key < 0
          : typeof key !== 'string' || !key || key.length > 128 || ['constructor', '__proto__', 'prototype'].includes(key))) {
        throw new Error('Invalid quote copy path.');
      }
      return [...path];
    });
    return { messageId, ...(q.own !== undefined && { own: q.own }), ...(copies && { copies }) };
  });
}

export function messageContext(message: MessageContext, messageId: string | undefined): MessageContext {
  const { type, semanticText } = message;
  if (!['message', 'edit', 'snapshot', 'retract', 'notice'].includes(type)) throw new Error('Invalid message context.');
  if (type !== 'notice' && type !== 'message') id(messageId);
  if (semanticText !== undefined && (typeof semanticText !== 'string' || semanticText.length > 64_000)) throw new Error('Invalid semantic text.');
  if (message.snapshotOwn !== undefined && (type !== 'snapshot' || typeof message.snapshotOwn !== 'boolean')) {
    throw new Error('Invalid snapshot author.');
  }
  const quotes = messageQuotes(message.quotes);
  const attachments = message.attachments?.slice(0, 10).map(({kind, filename, mimeType}) => {
    if (!['image', 'voice', 'audio', 'video', 'document', 'file'].includes(kind)) throw new Error('Invalid attachment kind.');
    return { kind, ...(typeof filename === 'string' && { filename: filename.slice(0, 256) }),
      ...(typeof mimeType === 'string' && { mimeType: mimeType.slice(0, 128) }) };
  });
  return { type, ...(message.snapshotOwn !== undefined && { snapshotOwn: message.snapshotOwn }), ...(quotes && { quotes }), ...(attachments && { attachments }), ...(semanticText !== undefined && { semanticText }) };
}

/** Remove only declared fields of this copy. Keep array indices stable for later, independent forgets. */
export function stripQuotes<T>(value: T, quotes: readonly MessageQuote[] | undefined, remove: (q: MessageQuote) => boolean) {
  if (!quotes?.length) return;
  const dropped = new Set(quotes.filter(remove));
  if (!dropped.size) return;
  const deleted = [...dropped].flatMap(q => q.copies ?? []);
  const kept = structuredClone(value);
  const remaining: MessageQuote[] = [];
  for (const quote of quotes) {
    if (!dropped.has(quote)) {
      // Removing a parent snapshot also removes the nested references inside it.
      // They must never be promoted into a direct reply to a different message.
      const copies = quote.copies?.filter(path => !deleted.some(parent =>
        parent.length <= path.length && parent.every((key, i) => key === path[i])));
      if (!quote.copies?.length || copies?.length) remaining.push({ ...quote, copies });
      continue;
    }
    for (const path of quote.copies ?? []) {
      let node: any = kept;
      for (const [index, key] of path.entries()) {
        if (!node || typeof node !== 'object' || !Object.hasOwn(node, key)
          || Array.isArray(node) !== (typeof key === 'number')) break;
        if (index === path.length - 1) {
          if (Array.isArray(node)) node[key as number] = {};
          else delete node[key];
        } else node = node[key];
      }
    }
  }
  return { kept, remaining };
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
  return { ids: binding.effect === 'send' || binding.effect === 'edit' ? [...new Set(value?.ids?.map(id) ?? [])] : [], quotes: messageQuotes(value?.quotes) };
}

export function hasMessageTable(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='action_messages'").get();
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

/** A capability can nest or rename its provider's result. Carry over paths only
 * where the original subtree is actually present, never based on a field name. */
export function wrappedQuotes(quotes: readonly MessageQuote[] | undefined, original: unknown, wrapper: unknown) {
  if (!quotes?.length || original === wrapper || isDeepStrictEqual(original, wrapper)) return quotes;
  const roots: (string | number)[][] = [];
  function visit(node: unknown, path: (string | number)[]) {
    if (!node || typeof node !== 'object' || path.length > 32) return;
    if (node === original || isDeepStrictEqual(node, original)) {
      roots.push(path);
      return;
    }
    for (const [key, value] of Object.entries(node)) visit(value, [...path, Array.isArray(node) ? Number(key) : key]);
  }
  visit(wrapper, []);
  return quotes.map(q => {
    const copies = q.copies?.flatMap(path => {
      if (roots.length) return roots.map(root => [...root, ...path]);
      // A wrapper may keep a subset of the fields at the same location.
      const read = (value: unknown) => {
        for (const key of path) {
          if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return;
          value = (value as Record<string, unknown>)[key];
        }
        return value;
      };
      return read(original) !== undefined && isDeepStrictEqual(read(original), read(wrapper)) ? [[...path]] : [];
    });
    return { ...q, copies };
  });
}
