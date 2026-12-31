import { receiptReader } from '../store/receipts.js';
import type { DatabaseSync } from 'node:sqlite';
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

/** Bound to a single read snapshot and the selected instance. */
export function conversationReceipts(db: DatabaseSync, conversation: string, instance: string) {
  const confirmed = new Set<string>();
  const reader = receiptReader(db);
  // SELECT * also works against databases predating the optional chat_content columns.
  const sentContent = db.prepare("SELECT * FROM actions WHERE id=? AND coalesce(json_extract(result,'$.redacted'),0)=0");
  const latestEvent = db.prepare(`
    SELECT rowid, * FROM events
    WHERE conversation_ref=:conversation AND kind='message'
      AND coalesce(nullif(json_extract(source,'$.instance'),''),:instance)=:instance
      AND coalesce(nullif(json_extract(source,'$.messageId'),''), json_extract(payload,'$.message_id')) IN (:text, :numeric)
    ORDER BY at DESC, rowid DESC LIMIT 1
  `);
  const find = (id: string, status: 'success' | 'unknown') => reader.find(id, status, { conversation, instance })[0];
  return {
    ...reader,
    noteConfirmedSend(row: Record<string, any>) {
      for (const id of reader.ids(row)) confirmed.add(id);
    },
    isEcho(id: string) {
      if (confirmed.has(id)) return true;
      if (!find(id, 'success')) return false;
      confirmed.add(id);
      return true;
    },
    quotedMessage(id: string) {
      const event = latestEvent.get({ conversation, instance, text: id, numeric: safeIntMessageId(id) });
      const sent = find(id, 'success');
      if (event && (!sent || Number(event.at) >= Number(sent.created_at))) return { event };
      const row = sent ?? find(id, 'unknown');
      const action = row && sentContent.get(row.id!);
      if (action) return { args: action.args, chat_content: action.chat_content, needsVerification: !sent };
    },
  };
}
