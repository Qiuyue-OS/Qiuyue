import type { DatabaseSync } from 'node:sqlite';
import { parseConversationRef } from '../identity.js';
import { readActionMessage, type ActionMessage } from './messages.js';

/** Compatibility for rows and v3 Apps predating explicit message effects. */
const sendOperation = /^(?:post|reply|createMessage|share|send(?:.+)?(?:msg|message|media(?:group)?|text|link|photo|image|video(?:note)?|voice|audio|file|document|sticker|animation|location|venue|contact|poll|dice)?|forwardMessages?|copyMessages?)$/i;
export function legacySend(kind: string, chatAction: unknown) {
  if (chatAction === 0) return false;
  const op = kind.split(/__|[.:]/).at(-1)!;
  return sendOperation.test(op) || (chatAction === 1 && !/^(get|list|upload|edit|delete|recall)|reaction/i.test(op));
}

export function legacyReceiptIds(value: unknown, chat?: string): string[] {
  const account = chat && parseConversationRef(chat);
  return (Array.isArray(value) ? value : [value]).flatMap((item: any) => {
    if (!item || item.redacted) return [];
    if (account && ((item.author?.id != null && String(item.author.id) !== account.accountId)
      || (item.channel_id != null && String(item.channel_id) !== account.id))) return [];
    const native = item.message_id ?? item.id;
    return (typeof native === 'string' && native) || Number.isSafeInteger(native) ? [String(native)] : [];
  });
}

/** Shared lookup for live history and offline UI. A candidate inside originalResult
 * only counts following a recorded resolution. An operation's own projection wins,
 * including an empty list (an upload, reaction, or unidentifiable response). */
export function receiptReader(db: DatabaseSync) {
  // The console reads without migrating, and v0.4.0 databases gain the projection tables only when the service opens them.
  const projected = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='action_messages'").get();
  const audit = db.prepare(`SELECT 1 FROM action_resolutions WHERE action_id=? AND id=? AND after_status='success'`);
  const metadata = (actionId: string) => projected ? readActionMessage(db, actionId) : undefined;
  function ids(row: Record<string, any>, message?: ActionMessage) {
    if (message) return message.ids ?? [];
    const value = row.result ? JSON.parse(String(row.result)) : null;
    const result = value?.resolution?.id && audit.get(row.id, value.resolution.id) ? value.originalResult : value;
    return legacyReceiptIds(result, row.conversation);
  }
  function isSend(row: Record<string, any>, instance?: string) {
    const msg = metadata(row.id);
    return msg ? msg.effect === 'send' && (!instance || msg.instance === instance) : legacySend(row.kind, row.chat_action);
  }
  function find(id: string, status: 'success' | 'unknown', scope: { conversation?: string; prefix?: string; instance?: string }) {
    const scoped = scope.conversation ? 'a.conversation=:scope' : 'instr(a.conversation,:scope)=1';
    const select = 'SELECT a.rowid, a.id, a.created_at, a.conversation, a.kind, a.chat_action, a.result, a.args, a.source_ids';
    const query = `${projected ? `${select} FROM sent_message_ids i JOIN actions a ON a.id=i.action_id
        WHERE i.message_id=:id AND a.status=:status AND ${scoped} UNION ALL` : ''}
      ${select} FROM actions a WHERE a.status=:status AND ${scoped}
      AND (json_extract(a.result,'$.message_id') IN (:id,:number) OR json_extract(a.result,'$.id') IN (:id,:number)
        OR json_type(a.result)='array' OR json_type(a.result,'$.originalResult') IS NOT NULL)
      ${projected ? 'AND NOT EXISTS(SELECT 1 FROM action_messages m WHERE m.action_id=a.id)' : ''}
      ORDER BY created_at DESC,rowid DESC`;
    const n = Number(id);
    const number = Number.isSafeInteger(n) && String(n) === id ? n : null;
    const rows = db.prepare(query).all({ id, number, status, scope: scope.conversation ?? scope.prefix! });
    return rows.filter(row => isSend(row, scope.instance) && ids(row, metadata(String(row.id))).includes(id));
  }
  return { find, isSend, metadata, ids: (row: Record<string, any>) => ids(row, metadata(row.id)) };
}
