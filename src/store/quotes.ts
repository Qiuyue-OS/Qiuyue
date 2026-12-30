import type { DatabaseSync } from 'node:sqlite';
import type { EnvironmentEvent } from '../domain.js';
import { parseConversationRef } from '../identity.js';
import { legacyHistoryCopies } from './legacy-messages.js';
import { readEvent, readEventRow } from './queries.js';
import { digest, json } from './schema.js';

/**
 * A reply can carry a copy of the message it quotes (Telegram reply_to_message, Discord referenced_message), so
 * forgetting a message must also reach the copies other records carry (ADR-0003). A forgotten message is marked by its
 * native ID in its conversation; the store keeps no copy of a marked message from then on: replies already held lose
 * theirs when it is forgotten, and later replies, redeliveries and action results lose theirs as they arrive.
 *
 * Forgetting must work offline, with the app that brought the message disabled or uninstalled, so the payload shapes
 * are read here rather than asked of the app. Only same-chat references are followed.
 */

type Body = Record<string, any>;
type Entry = Pick<EnvironmentEvent, 'source' | 'kind' | 'payload'>;

const bodyOf = (payload: Body): Body | undefined =>
  payload.message ?? payload.edited_message ?? payload.channel_post ?? payload.edited_channel_post
    ?? payload.business_message ?? payload.edited_business_message ?? payload.callback_query?.message ?? payload.d;

/** The platform's ID of the message an event delivers; an edit is delivered under another key but names the same message. */
export function nativeMessage(event: Entry): { chat: string; id: string } | undefined {
  if (!['message', 'notice:message_update', 'notice:callback_query'].includes(event.kind)) return;
  const chat = event.source?.conversation;
  const body = bodyOf(event.payload);
  const id = event.source?.messageId ?? event.payload.message_id ?? body?.message_id ?? body?.id;
  return chat && id != null ? { chat, id: String(id) } : undefined;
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

/** Visits the same-chat quotes a payload carries; returning true removes that quote from the payload. */
function visitQuotes(payload: Body, remove: QuoteFilter) {
  if (Array.isArray(payload.message)) {
    // QQ: a reply segment names the message without a copy of it.
    const removed = new Set<Body>();
    for (const segment of payload.message) {
      if (segment?.type === 'reply' && segment.data?.id != null && remove(String(segment.data.id))) removed.add(segment);
    }
    if (removed.size) {
      payload.message = payload.message.filter(segment => !removed.has(segment));
      delete payload.raw_message;
    }
    return;
  }
  const topic = (message: Body) => message.message_thread_id ?? message.direct_messages_topic?.topic_id;
  let body = bodyOf(payload);
  const seen = new Set<Body>();
  while (body && !seen.has(body)) {
    seen.add(body);
    const reply = body.reply_to_message;
    if (reply?.message_id != null && !body.external_reply
      && (reply.chat?.id == null || String(reply.chat.id) === String(body.chat?.id))
      && (topic(reply) == null || String(topic(reply)) === String(topic(body)))) {
      if (remove(String(reply.message_id), reply.from?.id)) { delete body.reply_to_message; delete body.quote; return; }
      body = reply;
      continue;
    }
    const snapshot = body.referenced_message, ref = body.message_reference;
    const id = snapshot?.id ?? ref?.message_id;
    if (id == null || snapshot === null || (ref?.channel_id != null && ref.channel_id !== body.channel_id)
      || (snapshot?.channel_id != null && snapshot.channel_id !== body.channel_id)
      || (snapshot?.id != null && ref?.message_id != null && snapshot.id !== ref.message_id)) return;
    if (remove(String(id), snapshot?.author?.id)) { delete body.referenced_message; delete body.message_reference; return; }
    body = snapshot;
  }
}

function containsQuote(payload: Body, remove: QuoteFilter) {
  let matched = false;
  visitQuotes(payload, (id, author) => { matched ||= remove(id, author); return false; });
  return matched;
}

function quoteIds(payload: Body): string[] {
  const ids = new Set<string>();
  visitQuotes(payload, id => { ids.add(id); return false; });
  return [...ids];
}

function withoutQuotesOf(payload: Body, ids: QuoteFilter): Body {
  const copy = structuredClone(payload);
  visitQuotes(copy, ids);
  return copy;
}

function forgottenIn(db: DatabaseSync, chat: string): ((id: string) => boolean) | undefined {
  if (!db.prepare("SELECT 1 FROM tombstones WHERE source_key GLOB 'forgotten-message:*' LIMIT 1").get()) return;
  const lookup = db.prepare('SELECT 1 FROM tombstones WHERE source_key=?');
  return id => !!lookup.get(markerOf(chat, id));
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
  if (own && (forgotten?.(own.id) || (source.own && sent?.get(sentMarker(source, source.instance, chat, own.id))))) return;
  const remove: QuoteFilter = (id, author) => !!forgotten?.(id)
    || (!!sent && matchesSentQuote(source, id, author, marker => !!sent.get(marker)));
  return containsQuote(event.payload, remove) ? { ...event, payload: withoutQuotesOf(event.payload, remove) } : event;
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
    if (message && event?.source?.own && sends.has(sentMarker(event.source, event.source.instance, message.chat, message.id))) {
      echoes.add(id);
      continue;
    }
    if (message) byChat.set(message.chat, (byChat.get(message.chat) ?? new Set()).add(message.id));
  }
  const deliveries = new Set<string>();
  const replies = new Map<string, Body>();
  // Scan only the conversations involved, and in them only rows that can be the message or a reply.
  const rows = db.prepare(`SELECT * FROM events WHERE conversation_ref=? AND kind IN ('message','notice:message_update','notice:callback_query')
    AND (json_extract(source,'$.messageId') IS NULL OR json_extract(source,'$.messageId') IN (SELECT value FROM json_each(?))
      OR instr(payload,'"reply') OR instr(payload,'"referenced_message"') OR instr(payload,'"message_reference"'))`);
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
      if (id && source?.own && source.conversation === chat && event.kind !== 'notice:callback_query'
        && sends.has(sentMarker(source, source.instance, chat, id))) {
        echoes.add(event.id);
        deliveries.add(event.id);
        continue;
      }
      const remove: QuoteFilter = (target, author) => !!direct?.has(target)
        || (source?.conversation === chat && matchesSentQuote(source, target, author, marker => sends.has(marker)));
      if (containsQuote(event.payload, remove)) replies.set(event.id, withoutQuotesOf(event.payload, remove));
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
  return { byChat, deliveries, replies, echoes };
}

/** What a Telegram reply request carries of the words it quotes. */
const QUOTE_FIELDS = ['quote', 'quote_parse_mode', 'quote_entities', 'quote_position'] as const;

/** The message in this chat a Telegram request replies to, if it names one. */
function requestTarget(request: unknown, thisChat: string | undefined): string | undefined {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return;
  const { reply_parameters: params, reply_to_message_id: legacy } = request as Body;
  if (params && typeof params === 'object' && params.message_id != null) {
    return params.chat_id == null || String(params.chat_id) === thisChat ? String(params.message_id) : undefined;
  }
  return legacy == null ? undefined : String(legacy);
}

/**
 * An action's args or result as the ledger may keep it: without the words or copy of a forgotten message it quotes,
 * keeping its own words and outcome (message ID, what it said, an unknown outcome's error). Undefined when nothing it
 * holds was forgotten. Pass the request with a result: a reply's result may carry the quoted words on their own.
 */
export function withoutForgottenQuotes<T>(db: DatabaseSync, chat: string | undefined, value: T, request?: unknown, planned?: Set<string>): T | undefined {
  if (!chat || !value || typeof value !== 'object') return;
  const forgotten = planned ? (id: string) => planned.has(id) : forgottenIn(db, chat);
  if (!forgotten) return;
  const thisChat = parseConversationRef(chat)?.id.split('/')[0];
  const requested = requestTarget(request, thisChat);
  const target = requested !== undefined && forgotten(requested) ? requested : undefined;
  let changed = false;
  const visit = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(visit);
    if (!item || typeof item !== 'object') return item;
    let body = item as Body;
    const params = body.reply_parameters;
    if (params && typeof params === 'object' && params.message_id != null && QUOTE_FIELDS.some(field => params[field] != null)
      && (params.chat_id == null || String(params.chat_id) === thisChat) && forgotten(String(params.message_id))) {
      const kept = { ...params };
      for (const field of QUOTE_FIELDS) delete kept[field];
      body = { ...body, reply_parameters: kept };
      changed = true;
    }
    if ((body.reply_to_message || body.referenced_message) && quoteIds({ d: body }).some(forgotten)) {
      body = withoutQuotesOf({ d: body }, forgotten).d;
      changed = true;
    }
    if (target !== undefined && body.quote != null && (body.reply_to_message == null || String(body.reply_to_message.message_id) === target)) {
      body = { ...body };
      delete body.quote;
      changed = true;
    }
    return body;
  };
  const out = visit(value) as T;
  return changed ? out : undefined;
}

/** The native IDs of the messages an action's result says it sent (one, or several for an album). */
export function sentMessageIds(result: unknown): string[] {
  return (Array.isArray(result) ? result : [result]).flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const id = (item as Body).message_id ?? (item as Body).id;
    return typeof id === 'string' || typeof id === 'number' ? [String(id)] : [];
  });
}
