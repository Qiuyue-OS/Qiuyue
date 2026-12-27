import type { DatabaseSync } from 'node:sqlite';
import { conversationRef, formatAppToolName, personRef, type EnvironmentEvent } from '@qiuyue-os/app-sdk';
import { DrawingLibrary, galleryMediaPreviewUrl, parseDrawingEvent, type DrawingReference } from '../../apps/gallery/store.js';
import { readActionRow, readEvent, readEventRow, readSetting } from '../../store/queries.js';
import { LOCAL_VOICE_REF_RE } from '../app-media.js';

export interface LifeMedia {
  kind: 'image' | 'drawing' | 'voice';
  url: string;
  title?: string;
}

export interface LifeMessage {
  id: string;
  at: number;
  from: 'me' | 'resident';
  text: string;
  media: LifeMedia[];
}

export interface LifeStory {
  id: string;
  title: string;
  entries: LifeMessage[];
}

interface Target { instanceId: string; accountId: string; roomId: string; senderId: string }
interface SharedDrawing { id: string; media: LifeMedia; references: DrawingReference[] }
interface Item {
  message: LifeMessage;
  eventId?: string;
  images?: (LifeMedia | undefined)[];
  replyTo?: string;
  drawings?: SharedDrawing[];
}

const historyLimit = 200;
const storyLimit = 24;
const entryLimit = 12;
const imageToken = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpe?g|webp|gif)$/i;
const mediaUrl = (instance: string, file: string) =>
  `/api/apps/${encodeURIComponent(instance)}/local-chat/media/${encodeURIComponent(file)}`;

function incomingId({ source, key, payload }: EnvironmentEvent, target: Target, chat: string) {
  const id = source?.messageId;
  if (!id || source.own !== false || source.instance !== target.instanceId || source.conversation !== chat
    || source.actor !== personRef('local', target.senderId) || source.conversationType !== 'private'
    || key !== `adapter:local:${target.accountId}:msg:${id}` || payload.direction !== 'incoming'
    || payload.roomId !== target.roomId || payload.senderId !== target.senderId
    || (payload.roomType ?? 'private') !== 'private' || payload.messageId !== id) return;
  return id;
}

function incoming(db: DatabaseSync, target: Target, chat: string): Item[] {
  const { instanceId, senderId } = target;
  const actor = personRef('local', senderId);
  const rows = db.prepare(`SELECT * FROM events
    WHERE conversation_ref=? AND actor_ref=? AND kind='message' AND json_extract(source,'$.instance')=?
    ORDER BY at DESC,rowid DESC LIMIT ?`).all(chat, actor, instanceId, historyLimit);
  const prefix = `local-upload:${instanceId}:`;
  let owners: Record<string, { messageId: string; conversation: string }> | undefined;
  const items: Item[] = [];
  for (const row of rows.reverse()) {
    const event = readEventRow(row);
    const id = incomingId(event, target, chat);
    if (!id) continue;
    const { id: eventId, payload, at, text } = event;

    // Preserve the original image slots. Revoking one upload must never shift
    // an explicit reference to a different photo in the same message.
    const images = (Array.isArray(payload.images) ? payload.images.slice(0, 4) : []).map((image): LifeMedia | undefined => {
      if (typeof image?.ref !== 'string' || !image.ref.startsWith(prefix)) return;
      const token = image.ref.slice(prefix.length);
      if (!imageToken.test(token)) return;
      owners ??= readSetting(db, `app:${instanceId}:uploadOwners`, {});
      const owner = owners[token];
      if (owner?.messageId === id && owner.conversation === chat) return { kind: 'image', url: mediaUrl(instanceId, token) };
    });
    const media = images.filter(image => image !== undefined);
    if (text.trim() || media.length) items.push({ message: { id, at, from: 'me', text, media }, eventId, images });
  }
  return items;
}

interface CachedSend {
  id: string;
  at: number;
  conversation: string;
  direction: string;
  senderId: string;
  text: string;
  media?: { ref?: string }[];
}

function outgoing(db: DatabaseSync, target: Target, chat: string): Item[] {
  const { instanceId, accountId, roomId } = target;
  const send = formatAppToolName(instanceId, 'send_message', true);
  const capability = `cap:${instanceId}:messaging.`;
  const actor = personRef('local', target.senderId);
  // Only direct triggers can disqualify an unaddressed send. A missing
  // trigger must not make a guest's response reappear after retention.
  const rows = db.prepare(`SELECT a.*, EXISTS (
      SELECT 1 FROM action_triggers t LEFT JOIN events e ON e.id=t.event_id
      WHERE t.action_id=a.id AND (e.id IS NULL OR (
        e.kind='message' AND e.conversation_ref=a.conversation AND json_extract(e.source,'$.own')=0
        AND json_extract(e.source,'$.instance')=? AND e.actor_ref IS NOT ?))
    ) AS unsafe_trigger
    FROM actions a WHERE a.conversation=? AND a.status='success'
    AND json_extract(a.result,'$.message_id') IS NOT NULL
    ORDER BY a.created_at DESC,a.rowid DESC LIMIT ?`).all(instanceId, actor, chat, historyLimit);
  // The unique source key can verify an older message outside both the
  // visible window and the App cache without fetching the rest of the room.
  const original = db.prepare(`SELECT * FROM events WHERE source_key=? AND kind='message'
    AND conversation_ref=? AND actor_ref=? AND at<=?`);
  const visibleSends = new Map<string, number>();
  const gallery = new DrawingLibrary(db, readSetting(db, 'galleryDirectory', ''));
  // Voice playback requires the cached send as well as its receipt. A peer
  // App's share may also store only an internal ID in its action arguments.
  let cache: Map<string, CachedSend> | undefined;
  function cached(id: string, at: number) {
    if (!cache) {
      const messages = readSetting<CachedSend[]>(db, `app:${instanceId}:messages`, []);
      cache = new Map(messages.filter(m => m.direction === 'outgoing' && m.conversation === chat
        && m.senderId === accountId).map(m => [m.id, m]));
    }
    const entry = cache.get(id);
    return entry?.at === at ? entry : undefined;
  }

  const items: Item[] = [];
  for (const row of rows.reverse()) {
    const { kind, args, result, chatAction } = readActionRow(row);
    const receipt = result as Record<string, unknown>;
    const { message_id: id, at } = receipt;
    if (chatAction === false || receipt.ok !== true || receipt.redacted || receipt.conversation !== chat
      || receipt.room_id !== roomId || (receipt.room_type ?? 'private') !== 'private'
      || typeof id !== 'string' || !id || typeof at !== 'number' || !Number.isSafeInteger(at)) continue;

    // Local Chat echoes reply_to without verifying its recipient. Never
    // downgrade a missing or conflicting reply target to an independent send.
    const replyTo = typeof args.reply_to === 'string' ? args.reply_to.trim() : undefined;
    if (args.reply_to !== undefined || receipt.reply_to !== undefined) {
      if (!replyTo || replyTo !== receipt.reply_to) continue;
      const previous = visibleSends.get(replyTo);
      if (previous === undefined) {
        const parent = original.get(`adapter:local:${accountId}:msg:${replyTo}`, chat, actor, at);
        if (!parent || incomingId(readEventRow(parent), target, chat) !== replyTo) continue;
      } else if (previous > at || row.unsafe_trigger) continue; // Quoting the resident does not identify a recipient.
    } else if (row.unsafe_trigger) continue;

    let body: unknown;
    if (kind === send || kind === capability + 'sendText') body = args.text;
    else if (kind === capability + 'sendLink') body = typeof args.text === 'string' && args.text.trim() ? args.text : args.url;
    else if (kind === capability + 'sendMedia' || kind === capability + 'sendVoice') body = args.caption;
    else if (kind.startsWith('app:') && args.instance === instanceId && chatAction) {
      const entry = cached(id, at);
      if (!entry) continue;
      body = entry.text;
    } else continue;

    const text = typeof body === 'string' ? body : '';
    const media: LifeMedia[] = [];
    const drawings: SharedDrawing[] = [];
    for (const part of Array.isArray(receipt.media) ? receipt.media.slice(0, 10) : []) {
      const ref = part?.ref;
      if (typeof ref !== 'string') continue;
      if (LOCAL_VOICE_REF_RE.test(ref) && cached(id, at)?.media?.some(item => item.ref === ref)) {
        media.push({ kind: 'voice', url: mediaUrl(instanceId, ref) });
        continue;
      }
      const url = galleryMediaPreviewUrl(ref);
      if (!url) continue;
      const drawing = gallery.get(ref);
      if (!drawing || drawing.id !== ref || drawing.deletedAt != null || !gallery.available(drawing)) continue;
      const image: LifeMedia = { kind: 'drawing', url };
      media.push(image);
      drawings.push({ id: ref, media: image, references: Array.isArray(drawing.references) ? drawing.references.slice(0, 5) : [] });
    }
    if (!text.trim() && !media.length) continue;
    visibleSends.set(id, at);
    items.push({ message: { id, at, from: 'resident', text, media }, drawings, replyTo });
  }
  return items;
}

// Combine explicit references to different images in a message without
// bringing in the rest of its attachments. Map order is chat order.
function previousEntries(messages: Map<string, LifeMessage>, links: LifeMessage[]): LifeMessage[] {
  const selected = new Map<string, Set<LifeMedia>>();
  for (const entry of links) {
    const media = selected.get(entry.id) ?? new Set<LifeMedia>();
    for (const part of entry.media) media.add(part);
    selected.set(entry.id, media);
  }
  const entries: LifeMessage[] = [];
  for (const previous of messages.values()) {
    const media = selected.get(previous.id);
    if (media) entries.push({ ...previous, media: previous.media.filter(part => media.has(part)) });
  }
  return entries.slice(1 - entryLimit);
}

/** Link only to earlier, independently visible messages. Gallery sources,
 * prompts, titles, notes and action triggers are never shared chat content. */
function stories(db: DatabaseSync, items: Item[]): LifeStory[] {
  const messages = new Map<string, LifeMessage>();
  const photos = new Map<string, Item>();
  const shared = new Map<string, LifeMessage[]>();
  const result: LifeStory[] = [];
  for (const item of items) {
    const { message, eventId, replyTo, drawings } = item;
    if (eventId) photos.set(eventId, item);
    if (drawings?.length) {
      const reply = replyTo && messages.get(replyTo);
      // Each drawing has its own sources even when several were sent together.
      const branches = drawings.map(drawing => {
        const links: LifeMessage[] = reply ? [reply] : [];
        for (const ref of drawing.references) {
          if (typeof ref?.drawingId === 'string') {
            links.push(...(shared.get(ref.drawingId) ?? []));
          } else if (typeof ref?.eventId === 'string' && typeof ref.index === 'number' && Number.isInteger(ref.index)) {
            const photo = photos.get(ref.eventId);
            const image = photo?.images?.[ref.index];
            if (photo && image) links.push({ ...photo.message, media: [image] });
            // Image zero can also name a generation event. It can identify
            // an earlier share, but the event itself is private.
            if (!photo && ref.index === 0) {
              const event = readEvent(db, ref.eventId);
              const saved = event?.payload.origin === 'self' && parseDrawingEvent(event);
              if (saved && saved.error === undefined) links.push(...(shared.get(saved.drawingId) ?? []));
            }
          }
        }
        return { drawing, prior: previousEntries(messages, links) };
      });
      for (const { drawing, prior } of branches) {
        shared.set(drawing.id, [...prior, { ...message, media: [drawing.media] }]);
      }
      const prior = previousEntries(messages, branches.flatMap(branch => branch.prior));
      result.push({ id: message.id, title: [...message.text.trim()].slice(0, 60).join(''), entries: [...prior, message] });
    }
    messages.set(message.id, message);
  }
  return result.slice(-storyLimit).reverse();
}

/** The caller owns the consistent read transaction and the configured private target. */
export function readLifeHistory(db: DatabaseSync, target: Target): { messages: LifeMessage[]; stories: LifeStory[] } {
  const chat = conversationRef({ platform: 'local', accountId: target.accountId }, 'private', target.roomId);
  const items = [...incoming(db, target, chat), ...outgoing(db, target, chat)]
    .sort((a, b) => a.message.at - b.message.at).slice(-historyLimit);
  return { messages: items.map(item => item.message), stories: stories(db, items) };
}
