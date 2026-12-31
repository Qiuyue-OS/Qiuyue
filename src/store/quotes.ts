import type { DatabaseSync } from 'node:sqlite';
import type { EnvironmentEvent } from '../domain.js';
import { parseConversationRef } from '../identity.js';
import { digest } from './schema.js';
import { legacyNativeMessage, containsQuote, stripLegacyQuotes, withoutQuotesOf } from './legacy-quotes.js';
import { stripQuotes } from './messages.js';
import type { MessageQuote } from '../app-sdk.js';

// Honor message markers already committed by older releases (ADR-0042).
type Entry = Pick<EnvironmentEvent, 'source' | 'kind' | 'payload'>;
export function nativeMessage(event: Entry): { chat: string; id: string } | undefined {
  const source = event.source;
  if (!source?.message) return legacyNativeMessage(event);
  if (!['message', 'edit', 'snapshot'].includes(source.message.type)) return;
  return source.conversation && source.messageId ? { chat: source.conversation, id: source.messageId } : legacyNativeMessage(event);
}

const markerOf = (chat: string, id: string) => 'forgotten-message:' + digest([chat, id]);

// Outbound receipt IDs are unique only inside their account, instance and conversation.
export function sentMarker(account: { platform: string; accountId: string }, instance: string, chat: string, id: string) {
  return 'forgotten-send:' + digest([account.platform, account.accountId, instance, chat, id]);
}

type QuoteFilter = (id: string, author?: unknown) => boolean;
export function matchesSentQuote(source: Entry['source'], id: string, author: unknown, matches: (marker: string) => boolean) {
  if (!source?.conversation || !source.instance || !(typeof author === 'string' || Number.isSafeInteger(author))
    || String(author) !== source.accountId) return false;
  return matches(sentMarker(source, source.instance, source.conversation, id));
}

export function sentReference(instance: string, chat: string, id: string, matches: (key: string) => boolean) {
  const account = parseConversationRef(chat);
  return !!account && matches(sentMarker(account, instance, chat, id));
}

export function isMessageForgotten(db: DatabaseSync, chat: string, id: string, instance?: string): boolean {
  const lookup = db.prepare('SELECT 1 FROM tombstones WHERE source_key=?');
  return !!lookup.get(markerOf(chat, id)) || (!!instance && sentReference(instance, chat, id, key => !!lookup.get(key)));
}

export function withoutReplies<T extends Entry>(event: T, remove: QuoteFilter): T | undefined {
  if (!event.source?.message) {
    return containsQuote(event.payload, remove) ? { ...event, payload: withoutQuotesOf(event.payload, remove) } : undefined;
  }
  const { message, accountId } = event.source;
  const stripped = stripQuotes(event.payload, message.quotes, q => remove(q.messageId, q.own === false ? undefined : accountId));
  if (!stripped) return;
  const { semanticText: _, ...rest } = message;
  return { ...event, payload: stripped.kept, source: { ...event.source, message: { ...rest, quotes: stripped.remaining } } };
}

export function stripForgotten<T>(db: DatabaseSync, chat: string | undefined, instance: string, value: T, quotes?: readonly MessageQuote[]) {
  if (!chat || !quotes?.length) return;
  return stripQuotes(value, quotes, q => isMessageForgotten(db, chat, q.messageId, q.own === false ? undefined : instance));
}

function forgottenIn(db: DatabaseSync, chat: string) {
  if (!db.prepare("SELECT 1 FROM tombstones WHERE source_key GLOB 'forgotten-message:*' LIMIT 1").get()) return;
  const lookup = db.prepare('SELECT 1 FROM tombstones WHERE source_key=?');
  return (id: string) => !!lookup.get(markerOf(chat, id));
}

/** An incoming event as the store may keep it: none for a forgotten message, and without the copy of one it quotes. */
export function admitted<T extends Entry>(db: DatabaseSync, event: T): T | undefined {
  const chat = event.source?.conversation;
  if (!chat) return event;
  const source = event.source!;
  const forgotten = forgottenIn(db, chat);
  const sent = db.prepare("SELECT 1 FROM tombstones WHERE source_key GLOB 'forgotten-send:*' LIMIT 1").get()
    ? db.prepare('SELECT 1 FROM tombstones WHERE source_key=?') : undefined;
  if (!forgotten && !sent) return event;
  const own = nativeMessage(event);
  if (own && (forgotten?.(own.id) || ((source.message?.snapshotOwn ?? source.own) && sent?.get(sentMarker(source, source.instance, chat, own.id))))) return;
  const remove: QuoteFilter = (id, author) => !!forgotten?.(id)
    || (!!sent && matchesSentQuote(source, id, author, marker => !!sent.get(marker)));
  return withoutReplies(event, remove) ?? event;
}

export function withoutForgottenQuotes<T>(db: DatabaseSync, chat: string | undefined, value: T, request?: unknown) {
  if (!chat || !value || typeof value !== 'object') return;
  const forgotten = forgottenIn(db, chat);
  if (forgotten) return stripLegacyQuotes(chat, value, request, forgotten);
}

export { sentMessageIds } from './legacy-quotes.js';
