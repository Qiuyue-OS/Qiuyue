import type { DatabaseSync } from 'node:sqlite';
import { parse } from '../store/schema.js';

function actionOperation(kind: string): string {
  const doubleUnder = kind.lastIndexOf('__');
  if (doubleUnder >= 0) return kind.slice(doubleUnder + 2);
  const dot = kind.lastIndexOf('.');
  if (dot >= 0) return kind.slice(dot + 1);
  const colon = kind.lastIndexOf(':');
  return colon >= 0 ? kind.slice(colon + 1) : kind;
}

const SEND_OP_RE = /^(?:reply|createMessage|share|send(?:.+)?(?:msg|message|media(?:group)?|text|link|photo|image|video(?:note)?|voice|audio|file|document|sticker|animation|location|venue|contact|poll|dice)?|forwardMessage|copyMessage|sendGroupMessage|sendC2CMessage|sendChannelMessage|sendDirectMessage)$/i;

export function isChatSendAction(kind: string, chatAction: unknown): boolean {
  if (chatAction === 1) return true;
  if (chatAction === 0) return false;
  return SEND_OP_RE.test(actionOperation(kind));
}

function safeIntMessageId(msgId: string): number | null {
  if (!/^-?(?:0|[1-9]\d*)$/.test(msgId)) return null;
  const n = Number(msgId);
  return Number.isSafeInteger(n) && String(n) === msgId ? n : null;
}

function messageId(id: unknown): string | undefined {
  if (typeof id === 'string' && id) return id;
  if (typeof id === 'number' && Number.isSafeInteger(id)) return String(id);
}

export function eventMessageId(source: Record<string, unknown>, payload: Record<string, unknown>) {
  const id = source.messageId;
  return messageId(id == null || id === '' ? payload.message_id : id);
}

// Check the same ordered fields in SQLite and in memory. A receipt can also
// carry unrelated IDs, so an SQL candidate must match its primary ID exactly.
const messageIdPaths = [
  ['message_id'], ['id'], [0, 'message_id'],
  ['originalResult', 'message_id'], ['originalResult', 'id'], ['originalResult', 0, 'message_id'],
] as const;
const matchesId = messageIdPaths.map(path => {
  const jsonPath = path.map(key => typeof key === 'number' ? `[${key}]` : `.${key}`).join('');
  return `json_extract(result, '$${jsonPath}') IN (:text, :numeric)`;
}).join(' OR ');

export function extractActionMessageId(result: unknown): string | undefined {
  for (const path of messageIdPaths) {
    let value = result;
    for (const key of path) {
      if (!value || typeof value !== 'object' || (typeof key === 'number' && !Array.isArray(value))) {
        value = undefined;
        break;
      }
      if ('redacted' in value && value.redacted === true) return;
      value = (value as Record<string, unknown>)[key];
    }
    const id = messageId(value);
    if (id) return id;
  }
}

/** Scoped to a single conversation in one read snapshot. */
export function conversationReceipts(db: DatabaseSync, conversation: string, instance: string) {
  const confirmed = new Set<string>();
  const latestEvent = db.prepare(`
    SELECT rowid, id, at, text, actor_ref, source, payload FROM events
    WHERE conversation_ref=:conversation AND kind='message'
      AND coalesce(nullif(json_extract(source,'$.instance'),''),:instance)=:instance
      AND coalesce(nullif(json_extract(source,'$.messageId'),''), json_extract(payload,'$.message_id')) IN (:text, :numeric)
    ORDER BY at DESC, rowid DESC LIMIT 1
  `);
  const candidates = db.prepare(`
    SELECT created_at, kind, chat_action, result, args FROM actions
    WHERE conversation=:conversation AND status=:status AND (${matchesId})
    ORDER BY created_at DESC, rowid DESC LIMIT :limit
  `);

  function find(id: string, status: 'success' | 'unknown', limit: number) {
    const bindings = { conversation, status, text: id, numeric: safeIntMessageId(id), limit };
    for (const row of candidates.iterate(bindings)) {
      if (!isChatSendAction(String(row.kind), row.chat_action)) continue;
      if (extractActionMessageId(parse(row.result)) === id) return row;
    }
  }

  return {
    noteConfirmedSend(result: unknown) {
      const id = extractActionMessageId(result);
      if (id) confirmed.add(id);
    },
    isEcho(id: string) {
      if (confirmed.has(id)) return true;
      if (!find(id, 'success', 16)) return false;
      confirmed.add(id);
      return true;
    },
    quotedMessage(id: string) {
      const event = latestEvent.get({ conversation, instance, text: id, numeric: safeIntMessageId(id) });
      const sent = find(id, 'success', 8);
      // A platform message (including an edit) or a confirmed send always
      // takes precedence over an unverified local copy.
      if (event && (!sent || Number(event.at) >= Number(sent.created_at))) return { event };
      const row = sent ?? find(id, 'unknown', 8);
      if (row) return { args: row.args, needsVerification: !sent };
    },
  };
}
