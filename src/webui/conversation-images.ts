import { createHmac, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { parsePersonRef } from '../identity.js';

export interface SafeMediaDescriptor {
  kind: 'image' | 'drawing' | 'voice' | 'audio' | 'video' | 'document' | 'file';
  url?: string;
  filename?: string | null;
  mimeType?: string | null;
  available: boolean;
  reason?: string;
}

// A preview belongs to one projected room and one retained history. Keep QQ
// download keys out of the browser and avoid retaining URLs or bytes after forget.
const signingKey = randomBytes(32);
type ForgetRevision = { dbId: string; forgetSeq: number; lastForgetTraceId: number };

export function imageScope(configHash: string | undefined, history: ForgetRevision) {
  return JSON.stringify([configHash, history.dbId, history.forgetSeq, history.lastForgetTraceId]);
}

function imagePath(scope: string, key: string, ref: string, url: string, eventId?: string) {
  const tag = createHmac('sha256', signingKey).update(JSON.stringify([scope, key, ref, url, eventId])).digest('hex').slice(0, 32);
  return `/api/conversations/${key}/images/${ref}-${tag}`;
}

function avatarTarget(ref: string) {
  const match = /^(group|user)-([1-9]\d{4,15})$/.exec(ref);
  if (!match) return;
  const id = match[2];
  return match[1] === 'group' ? `https://p.qlogo.cn/gh/${id}/${id}/100` : `https://q1.qlogo.cn/g?b=qq&nk=${id}&s=100`;
}

export function roomAvatar(scope: string, key: string, platform: string, type: string, id: string) {
  // QQ Bot OpenIDs and personal QQ numbers are separate namespaces.
  if (platform !== 'qq' || (type !== 'group' && type !== 'private')) return;
  const ref = (type === 'group' ? 'group-' : 'user-') + id;
  const url = avatarTarget(ref);
  return url && imagePath(scope, key, ref, url);
}

export function peerAvatar(scope: string, key: string, actorRef: string | null) {
  const actor = actorRef && parsePersonRef(actorRef);
  if (actor && actor.platform === 'qq') return roomAvatar(scope, key, actor.platform, 'private', actor.id);
}

type QqImage = { data?: { url?: unknown; file?: unknown } };
const pictureHosts = new Set(['multimedia.nt.qq.com.cn', 'gchat.qpic.cn', 'c2cpicdw.qpic.cn', 'gxh.vip.qq.com']);

function pictureTarget(part: QqImage | undefined) {
  for (const value of [part?.data?.url, part?.data?.file]) {
    const url = typeof value === 'string' && URL.parse(value);
    if (!url || !pictureHosts.has(url.hostname) || url.port || url.username || url.password || !/^https?:$/.test(url.protocol)) continue;
    url.protocol = 'https:';
    return url.href;
  }
}

export function qqImages(payload: Record<string, unknown>): QqImage[] {
  if (!Array.isArray(payload.message)) return [];
  return payload.message.filter(part => part?.type === 'image' || part?.type === 'mface').slice(0, 10);
}

export function qqMedia(scope: string, key: string, rowid: number, eventId: string, payload: Record<string, unknown>): SafeMediaDescriptor[] {
  return qqImages(payload).map((part, index) => {
    const target = pictureTarget(part);
    return target
      ? { kind: 'image', available: true, url: imagePath(scope, key, `event-${rowid}-${index}`, target, eventId) }
      : { kind: 'image', available: false, reason: 'external_media_unavailable' };
  });
}

// Resolve again after the network read. A replaced row, a different image in
// the same message, a changed profile or a forget invalidates the old path.
export function conversationImageTarget(dbPath: string, scope: string, key: string, token: string) {
  const match = /^((?:group|user)-[1-9]\d{4,15}|event-([1-9]\d{0,15})-(\d))-[a-f0-9]{32}$/.exec(token);
  if (!match) return;
  const ref = match[1]!;
  let target = avatarTarget(ref);
  let eventId: string | undefined;
  if (match[2]) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare("SELECT id, payload FROM events WHERE rowid=? AND kind='message'").get(Number(match[2]));
      if (!row) return;
      eventId = String(row.id);
      target = pictureTarget(qqImages(JSON.parse(String(row.payload)))[Number(match[3])]);
    } finally {
      db.close();
    }
  }
  if (target && imagePath(scope, key, ref, target, eventId) === `/api/conversations/${key}/images/${token}`) return target;
}

export function checkConversationImageUrl(url: URL) {
  if (url.protocol !== 'https:' || url.port || url.username || url.password
    || !(pictureHosts.has(url.hostname) || url.hostname === 'q1.qlogo.cn' || url.hostname === 'p.qlogo.cn')) {
    throw new Error('Unsupported image source.');
  }
}
