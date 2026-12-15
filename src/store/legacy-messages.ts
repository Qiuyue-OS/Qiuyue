import type { DatabaseSync } from 'node:sqlite';
import { conversationRef, type PlatformIdentity } from '../identity.js';
import { readSetting } from './queries.js';
import { parse } from './schema.js';

type Targets = Map<string, Set<string>>;

// Old snapshots/receipts have only an instance name. Its durable account binding
// remains available offline, even when the App is no longer installed.
function accounts(db: DatabaseSync) {
  return readSetting<Record<string, PlatformIdentity>>(db, 'platformAccounts', {});
}

export function legacyHistoryCopies(db: DatabaseSync, targets: Targets): string[] {
  const instances = accounts(db);
  const rows = db.prepare(`SELECT id,kind,json_extract(payload,'$.result') AS result FROM events
    WHERE (kind GLOB 'app:*:getChannelMessage' OR kind GLOB 'app:*:getChannelMessages' OR kind GLOB 'app:*:getPinnedMessages')
    AND json_type(payload,'$.messageRefs') IS NULL AND json_type(payload,'$.result') IN ('object','array')`);
  const copies: string[] = [];
  for (const row of rows.iterate()) {
    const account = instances[String(row.kind).split(':')[1]!];
    if (account?.platform !== 'discord') continue;
    const result = parse<unknown>(row.result);
    const matches = (item: any) => {
      let channel = item?.channel_id;
      for (let message = item; message; message = message.referenced_message) {
        channel = message.channel_id ?? channel;
        if (typeof channel !== 'string' || !channel || channel.length > 256 || !message.id) continue;
        for (const type of ['channel', 'thread', 'group', 'private'] as const) {
          if (targets.get(conversationRef(account, type, channel))?.has(String(message.id))) return true;
        }
      }
      return false;
    };
    if ((Array.isArray(result) ? result : [result]).some(matches)) copies.push(String(row.id));
  }
  return copies;
}

export function legacyUpdateReceipts(db: DatabaseSync, targets: Targets): string[] {
  if (!targets.size) return [];
  const instances = accounts(db);
  const rows = db.prepare("SELECT id,kind,result FROM actions WHERE kind GLOB '*__getUpdates' AND json_type(result)='array' AND instr(result,'\"message_id\"')");
  const copies: string[] = [];
  for (const row of rows.iterate()) {
    const account = instances[String(row.kind).slice(0, -'__getUpdates'.length)];
    if (account?.platform !== 'telegram') continue;
    const matches = (update: any) => {
      const body = update?.message ?? update?.edited_message ?? update?.channel_post ?? update?.edited_channel_post
        ?? update?.business_message ?? update?.edited_business_message ?? update?.callback_query?.message;
      if (body?.chat?.id == null) return false;
      const topic = body.message_thread_id ?? body.direct_messages_topic?.topic_id;
      const type = topic != null ? 'thread' : body.chat.type === 'private' ? 'private' : body.chat.type === 'channel' ? 'channel' : 'group';
      const id = topic != null ? `${body.chat.id}/${topic}` : String(body.chat.id);
      if (!id || id.length > 256) return false;
      const ids = targets.get(conversationRef(account, type, id));
      for (let message = body; ids && message; message = message.reply_to_message) {
        if (ids.has(String(message.message_id))) return true;
      }
      return false;
    };
    if (parse<unknown[]>(row.result).some(matches)) copies.push(String(row.id));
  }
  return copies;
}
