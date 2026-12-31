import type { DatabaseSync } from 'node:sqlite';
import type { EnvironmentEvent } from '../domain.js';
import { parseConversationRef } from '../identity.js';
import { legacyHistoryCopies } from './legacy-messages.js';
import { readEvent, readEventRow } from './queries.js';
import { digest, json } from './schema.js';
import { legacyNativeMessage, containsQuote, stripLegacyQuotes, withoutQuotesOf } from './legacy-quotes.js';
import { stripQuotes } from './messages.js';
import type { MessageQuote } from '../app-sdk.js';

type Entry = Pick<EnvironmentEvent, 'source' | 'kind' | 'payload'>;
export function nativeMessage(event: Entry): { chat: string; id: string } | undefined {
  const source = event.source;
  if (!source?.message) return legacyNativeMessage(event);
  if (!['message', 'edit', 'snapshot'].includes(source.message.type)) return;
  return source.conversation && source.messageId ? { chat: source.conversation, id: source.messageId } : legacyNativeMessage(event);
}

const markerOf = (chat: string, id: string) => 'forgotten-message:' + digest([chat, id]);

// Outbound receipt IDs are unique only inside their account, instance and conversation.
// Persist a scoped, content-free marker even when the gateway never delivered an echo.
export type ConfirmedSends = Map<string, { chat: string; id: string }>;
export function sentMarker(account: { platform: string; accountId: string }, instance: string, chat: string, id: string) {
  return 'forgotten-send:' + digest([account.platform, account.accountId, instance, chat, id]);
}

type QuoteFilter = (id: string, author?: unknown) => boolean;
function matchesSentQuote(source: Entry['source'], id: string, author: unknown, matches: (marker: string) => boolean) {
  if (!source?.conversation || !source.instance || !(typeof author === 'string' || Number.isSafeInteger(author))
    || String(author) !== source.accountId) return false;
  return matches(sentMarker(source, source.instance, source.conversation, id));
}

function sentReference(instance: string, chat: string, id: string, matches: (key: string) => boolean) {
  const account = parseConversationRef(chat);
  return !!account && matches(sentMarker(account, instance, chat, id));
}

export function isMessageForgotten(db: DatabaseSync, chat: string, id: string, instance?: string): boolean {
  const lookup = db.prepare('SELECT 1 FROM tombstones WHERE source_key=?');
  return !!lookup.get(markerOf(chat, id)) || (!!instance && sentReference(instance, chat, id, key => !!lookup.get(key)));
}

/** The tombstone key that keeps a forgotten message, and copies of it, out of the store. */
export function forgottenMarker(event: Entry): string | undefined {
  const message = nativeMessage(event);
  return message && markerOf(message.chat, message.id);
}

function withoutReplies<T extends Entry>(event: T, remove: QuoteFilter): T | undefined {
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

/**
 * What forgetting these records reaches through the messages they are: other deliveries of the same message, which go
 * too, and replies quoting it, which stay without their copy of it (returned as their rewritten payloads).
 */
export function messageCopies(db: DatabaseSync, selected: Iterable<string>, sends: ConfirmedSends) {
  const byChat = new Map<string, Set<string>>();
  const echoes = new Set<string>();
  for (const id of selected) {
    if (!id.startsWith('e:')) continue;
    const event = readEvent(db, id), message = event && nativeMessage(event);
    if (message && event?.source && (event.source.message?.snapshotOwn ?? event.source.own) && sends.has(sentMarker(event.source, event.source.instance, message.chat, message.id))) {
      echoes.add(id);
      continue;
    }
    if (message) byChat.set(message.chat, (byChat.get(message.chat) ?? new Set()).add(message.id));
  }
  const deliveries = new Set<string>();
  const replies = new Map<string, Pick<EnvironmentEvent, 'payload' | 'source'>>();
  // Scan only the conversations involved, and in them only rows that can be the message or a reply.
  const rows = db.prepare(`SELECT * FROM events WHERE conversation_ref=? AND (json_type(source,'$.message') IS NOT NULL OR kind IN ('message','notice:message_update','notice:callback_query'))
    AND (json_extract(source,'$.messageId') IS NULL OR json_extract(source,'$.messageId') IN (SELECT value FROM json_each(?))
      OR json_array_length(source,'$.message.quotes')>0 OR instr(payload,'"reply') OR instr(payload,'"referenced_message"') OR instr(payload,'"message_reference"'))`);
  const targets = new Map([...byChat].map(([chat, ids]) => [chat, new Set(ids)]));
  for (const { chat, id } of sends.values()) {
    if (!targets.has(chat)) targets.set(chat, new Set());
    targets.get(chat)!.add(id);
  }
  for (const [chat, ids] of targets) {
    const direct = byChat.get(chat);
    for (const row of rows.iterate(chat, json([...ids]))) {
      const event = readEventRow(row), id = nativeMessage(event)?.id;
      const source = event.source;
      if (id && direct?.has(id)) { deliveries.add(event.id); continue; }
      if (id && source && (source.message?.snapshotOwn ?? source.own) && source.conversation === chat
        && (source.message || event.kind !== 'notice:callback_query')
        && sends.has(sentMarker(source, source.instance, chat, id))) {
        echoes.add(event.id);
        deliveries.add(event.id);
        continue;
      }
      const remove: QuoteFilter = (target, author) => !!direct?.has(target)
        || (source?.conversation === chat && matchesSentQuote(source, target, author, marker => sends.has(marker)));
      const kept = withoutReplies(event, remove);
      if (kept) replies.set(event.id, { payload: kept.payload, source: kept.source });
    }
  }
  if (byChat.size || sends.size) {
    const sent = (instance: string, chat: string, id: string) => sends.size > 0
      && sentReference(instance, chat, id, key => sends.has(key));
    // A snapshot is a single piece of evidence, even if it contains a whole page.
    // Remove the snapshot and its dependents, leaving unrelated original events intact.
    const snapshots = db.prepare(`SELECT id,kind,json_extract(payload,'$.messageRefs') AS refs FROM events
      WHERE kind GLOB 'app:*' AND json_type(payload,'$.messageRefs')='array'`);
    for (const row of snapshots.iterate()) {
      const refs: { conversation: string; messageId: string }[] = JSON.parse(String(row.refs));
      const instance = String(row.kind).split(':')[1]!;
      if (refs.some(ref => byChat.get(ref.conversation)?.has(ref.messageId)
        || sent(instance, ref.conversation, ref.messageId))) deliveries.add(String(row.id));
    }
    for (const id of legacyHistoryCopies(db, byChat, sent)) deliveries.add(id);
  }
  return { byChat, deliveries, replies, echoes,
    sent: (instance: string, chat: string, id: string) => sends.size > 0 && sentReference(instance, chat, id, key => sends.has(key)) };
}

export function withoutForgottenQuotes<T>(db: DatabaseSync, chat: string | undefined, value: T, request?: unknown, planned?: Set<string>) {
  if (!chat || !value || typeof value !== 'object') return;
  const forgotten = planned ? (id: string) => planned.has(id) : forgottenIn(db, chat);
  if (forgotten) return stripLegacyQuotes(chat, value, request, forgotten);
}

export { sentMessageIds } from './legacy-quotes.js';
