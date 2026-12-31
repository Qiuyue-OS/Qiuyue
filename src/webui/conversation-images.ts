import { createHmac, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readChatContent } from './chat-content.js';
import { chatAvatarTarget, type AppChatPresentation, type AppManifest, type ChatContent, type ConversationType } from '../app-sdk.js';
import { matchesNetworkPermission } from '../app-manifest.js';
import { conversationRef, parsePersonRef } from '../identity.js';
import type { ConfiguredChatInstance, ConversationKeyTuple, SafeMediaDescriptor } from './conversation-types.js';

export function effectivePresentation(manifest: AppManifest): AppChatPresentation | undefined {
  const p = manifest.chatPresentation;
  const allowed = manifest.permissions?.network;
  if (!p) return;
  return {
    ...p,
    imageHosts: allowed ? p.imageHosts?.filter(host => matchesNetworkPermission(host, allowed)) : p.imageHosts,
    linkHosts: p.linkHosts ?? p.segments?.card?.linkHosts,
    refreshCommand: p.refreshCommand ?? p.segments?.refreshCommand,
  };
}

// A preview belongs to one projected room and one retained history. Never copy
// signed download URLs into the browser or retain them in a preview cache.
const signingKey = randomBytes(32);
type ForgetRevision = { dbId: string; forgetSeq: number; lastForgetTraceId: number };

export function imageScope(configHash: string | undefined, history: ForgetRevision) {
  return JSON.stringify([configHash, history.dbId, history.forgetSeq, history.lastForgetTraceId]);
}

function imagePath(scope: string, key: string, rules: AppChatPresentation, ref: string, url: string, eventId?: string) {
  const tag = createHmac('sha256', signingKey).update(JSON.stringify([scope, key, rules, ref, url, eventId])).digest('hex').slice(0, 32);
  return `/api/conversations/${key}/images/${ref}-${tag}`;
}

type Source = { id: string; rowid: number; payload: unknown };

function avatar(scope: string, key: string, inst: ConfiguredChatInstance, type: ConversationType,
  role: 'user' | 'group', id: string, event?: Source) {
  const p = inst.presentation;
  if (!p?.avatars) return;
  const target = chatAvatarTarget(p, role, inst.accountId, id, type, event?.payload);
  if (!target) return;
  if (event && target !== chatAvatarTarget(p, role, inst.accountId, id, type)) {
    return imagePath(scope, key, p, `avatar-${role}-event-${event.rowid}`, target, event.id);
  }
  return imagePath(scope, key, p, `avatar-${role}-id-${id}`, target);
}

export function roomAvatar(scope: string, key: string, inst: ConfiguredChatInstance, type: ConversationType, id: string, event?: Source) {
  if (type === 'group') return avatar(scope, key, inst, type, 'group', id, event);
  if (type === 'private' && inst.presentation?.privatePeer) return avatar(scope, key, inst, type, 'user', id, event);
}

export function peerAvatar(scope: string, key: string, inst: ConfiguredChatInstance, type: ConversationType, actorRef: string | null, event: Source) {
  const actor = actorRef && parsePersonRef(actorRef);
  if (actor && actor.platform === inst.platform) return avatar(scope, key, inst, type, 'user', actor.id, event);
}

export function chatMedia(scope: string, key: string, p: AppChatPresentation, rowid: number, eventId: string, attachments: NonNullable<ChatContent['attachments']>): SafeMediaDescriptor[] {
  return attachments.map(({ kind, target, filename, mimeType }, index) => target
    ? { kind, available: true, url: imagePath(scope, key, p, `event-${rowid}-${index}`, target, eventId) }
    : { kind, filename, mimeType, available: false, reason: 'external_media_unavailable' });
}

export function cardPreview(scope: string, key: string, p: AppChatPresentation, rowid: number, eventId: string, index: number, target: string) {
  return imagePath(scope, key, p, `card-${rowid}-${index}`, target, eventId);
}

// Recompute from the installed manifest and retained source before and after
// downloading. An App update may revoke a host even without a config edit.
export function conversationImageTarget(dbPath: string, scope: string, key: string, tuple: ConversationKeyTuple,
  token: string, presentation: AppChatPresentation) {
  const [platform, instance, accountId, type, roomId] = tuple;
  const match = /^((?:avatar-(user|group)-(id|event)-([\w-]{1,256}))|(?:event|card)-([1-9]\d{0,15})-(\d))-[a-f0-9]{32}$/.exec(token);
  if (!match) return;
  const [, ref, role, source, id, rowid, index] = match;
  let target: string | undefined;
  let eventId: string | undefined;
  let refresh: { eventId: string; index: number } | undefined;
  if (source === 'id') {
    target = chatAvatarTarget(presentation, role === 'group' ? 'group' : 'user', accountId, id!, type);
  } else {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const chat = conversationRef({ platform, accountId }, type, roomId);
      const row = db.prepare(`SELECT * FROM events WHERE rowid=? AND kind='message' AND conversation_ref=?
        AND coalesce(nullif(json_extract(source,'$.instance'),''),?)=?`).get(Number(rowid ?? id), chat, instance, instance);
      if (!row) return;
      eventId = String(row.id);
      const payload = JSON.parse(String(row.payload));
      if (role === 'group' || role === 'user') {
        const actor = parsePersonRef(String(row.actor_ref));
        target = chatAvatarTarget(presentation, role, accountId, role === 'group' ? roomId : actor?.id ?? '', type, payload);
      } else {
        const content = readChatContent(presentation, row.chat_content, payload, String(row.text ?? ''));
        if (ref!.startsWith('card-')) target = content.cards[Number(index)]?.target;
        else {
          const attachment = content.attachments[Number(index)];
          target = attachment?.target;
          if (attachment?.refreshable && presentation.refreshCommand) refresh = { eventId, index: Number(index) };
        }
      }
    } finally {
      db.close();
    }
  }
  if (target && imagePath(scope, key, presentation, ref!, target, eventId) === `/api/conversations/${key}/images/${token}`) {
    return { target, refresh };
  }
}

export function checkConversationImageUrl(presentation: AppChatPresentation, url: URL) {
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !presentation.imageHosts?.includes(url.hostname)) {
    throw new Error('Unsupported image source.');
  }
}
