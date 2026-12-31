import type { DatabaseSync } from 'node:sqlite';
import type { EnvironmentEvent } from '../../src/domain.js';
import { readEvent, readEventRow } from '../../src/store/queries.js';
import { digest, json } from '../../src/store/schema.js';
import { matchesSentQuote, nativeMessage, sentMarker, sentReference, withoutReplies } from '../../src/store/quotes.js';
import { legacyHistoryCopies } from './legacy-messages.js';

export { sentMarker, sentMessageIds } from '../../src/store/quotes.js';

type QuoteFilter = (id: string, author?: unknown) => boolean;
export type ConfirmedSends = Map<string, { chat: string; id: string }>;

export function forgottenMarker(event: EnvironmentEvent) {
  const message = nativeMessage(event);
  return message && 'forgotten-message:' + digest([message.chat, message.id]);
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
