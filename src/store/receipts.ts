import type { DatabaseSync } from 'node:sqlite';
import { readActionMessage } from './messages.js';

/** Shared lookup for live history and offline UI. An action is a send only if its stored message projection says so. */
export function receiptReader(db: DatabaseSync) {
  const metadata = (actionId: string) => readActionMessage(db, actionId);
  function isSend(row: Record<string, any>, instance?: string) {
    const message = metadata(row.id);
    return message?.effect === 'send' && (!instance || message.instance === instance);
  }
  function find(id: string, status: 'success' | 'unknown', scope: { conversation?: string; prefix?: string; instance?: string }) {
    const scoped = scope.conversation ? 'a.conversation=:scope' : 'instr(a.conversation,:scope)=1';
    const rows = db.prepare(`SELECT a.rowid, a.id, a.created_at, a.conversation, a.kind, a.chat_action, a.result, a.args, a.source_ids
      FROM sent_message_ids i JOIN actions a ON a.id=i.action_id
      WHERE i.message_id=:id AND a.status=:status AND ${scoped}
      ORDER BY a.created_at DESC,a.rowid DESC`).all({ id, status, scope: scope.conversation ?? scope.prefix! });
    return rows.filter(row => isSend(row, scope.instance));
  }
  return { find, isSend, metadata, ids: (row: Record<string, any>) => metadata(row.id)?.ids ?? [] };
}
