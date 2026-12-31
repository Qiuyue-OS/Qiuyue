/** Compatibility for receipts and pushes written before App message projections.
 * Offline deletion must still work after the originating App has been removed. */
import type { EnvironmentEvent } from '../domain.js';
import { parseConversationRef } from '../identity.js';

type Body = Record<string, any>;
type Entry = Pick<EnvironmentEvent, 'source' | 'kind' | 'payload'>;

const bodyOf = (payload: Body): Body | undefined =>
  payload.message ?? payload.edited_message ?? payload.channel_post ?? payload.edited_channel_post
    ?? payload.business_message ?? payload.edited_business_message ?? payload.callback_query?.message ?? payload.d;

/** The platform's ID of the message an event delivers; an edit is delivered under another key but names the same message. */
export function legacyNativeMessage(event: Entry): { chat: string; id: string } | undefined {
  if (!['message', 'notice:message_update', 'notice:callback_query'].includes(event.kind)) return;
  const chat = event.source?.conversation;
  const body = bodyOf(event.payload);
  const id = event.source?.messageId ?? event.payload.message_id ?? body?.message_id ?? body?.id;
  return chat && id != null ? { chat, id: String(id) } : undefined;
}

type QuoteFilter = (id: string, author?: unknown) => boolean;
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

export function containsQuote(payload: Body, remove: QuoteFilter) {
  let matched = false;
  visitQuotes(payload, (id, author) => { matched ||= remove(id, author); return false; });
  return matched;
}

function quoteIds(payload: Body): string[] {
  const ids = new Set<string>();
  visitQuotes(payload, id => { ids.add(id); return false; });
  return [...ids];
}

export function withoutQuotesOf(payload: Body, ids: QuoteFilter): Body {
  const copy = structuredClone(payload);
  visitQuotes(copy, ids);
  return copy;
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
export function stripLegacyQuotes<T>(chat: string, value: T, request: unknown, forgotten: (id: string) => boolean): T | undefined {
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
