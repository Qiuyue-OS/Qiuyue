import type { DatabaseSync } from 'node:sqlite';
import { conversationRef, type PlatformIdentity } from '../../src/identity.js';
import { readSetting } from '../../src/store/queries.js';
import { parse } from '../../src/store/schema.js';

type Targets = Map<string, Set<string>>;

// Old snapshots/receipts have only an instance name. Its durable account binding
// remains available offline, even when the App is no longer installed.
function accounts(db: DatabaseSync) {
  return readSetting<Record<string, PlatformIdentity>>(db, 'platformAccounts', {});
}

export function legacyHistoryCopies(db: DatabaseSync, targets: Targets, sent: (instance: string, chat: string, id: string) => boolean): string[] {
  const instances = accounts(db);
  const rows = db.prepare(`SELECT id,kind,json_extract(payload,'$.result') AS result FROM events
    WHERE (kind GLOB 'app:*:getChannelMessage' OR kind GLOB 'app:*:getChannelMessages' OR kind GLOB 'app:*:getPinnedMessages')
    AND json_type(payload,'$.messageRefs') IS NULL AND json_type(payload,'$.result') IN ('object','array')`);
  const copies: string[] = [];
  for (const row of rows.iterate()) {
    const instance = String(row.kind).split(':')[1]!;
    const account = instances[instance];
    if (account?.platform !== 'discord') continue;
    const result = parse<unknown>(row.result);
    const matches = (item: any) => {
      let channel = item?.channel_id;
      for (let message = item; message; message = message.referenced_message) {
        channel = message.channel_id ?? channel;
        if (typeof channel !== 'string' || !channel || channel.length > 256 || !message.id) continue;
        for (const type of ['channel', 'thread', 'group', 'private'] as const) {
          const chat = conversationRef(account, type, channel);
          if (targets.get(chat)?.has(String(message.id))
            || (message.author?.id === account.accountId && sent(instance, chat, String(message.id)))) return true;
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
  // Only an audited resolution wraps an original receipt. Match both formats identically.
  const rows = db.prepare(`WITH receipts AS (
      SELECT id,kind,result FROM actions
      WHERE kind GLOB '*__getUpdates' AND json_type(result)='array' AND instr(result,'"message_id"')
      UNION ALL
      SELECT a.id,a.kind,json_extract(a.result,'$.originalResult') FROM action_resolutions r JOIN actions a ON a.id=r.action_id
      WHERE a.kind GLOB '*__getUpdates' AND json_type(a.result,'$.originalResult')='array' AND instr(a.result,'"message_id"')
    )
    SELECT r.id,r.kind,body.value FROM receipts r,json_tree(r.result) body
    WHERE body.type='object' AND json_extract(body.value,'$.chat.id') IS NOT NULL`);
  const copies = new Set<string>();
  for (const row of rows.iterate()) {
    const account = instances[String(row.kind).slice(0, -'__getUpdates'.length)];
    if (account?.platform !== 'telegram' || copies.has(String(row.id))) continue;
    const body = parse<Record<string, any>>(row.value);
    const topic = body.message_thread_id ?? body.direct_messages_topic?.topic_id;
    const type = topic != null ? 'thread' : body.chat.type === 'private' ? 'private' : body.chat.type === 'channel' ? 'channel' : 'group';
    const id = topic != null ? `${body.chat.id}/${topic}` : String(body.chat.id);
    if (!id || id.length > 256) continue;
    const ids = targets.get(conversationRef(account, type, id));
    for (let message = body; ids && message; message = message.reply_to_message) {
      if (ids.has(String(message.message_id))) copies.add(String(row.id));
    }
  }
  return [...copies];
}
