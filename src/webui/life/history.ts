import type { DatabaseSync } from 'node:sqlite';
import { conversationRef, formatAppToolName, personRef, type EnvironmentEvent } from '@qiuyue-os/app-sdk';
import { DrawingLibrary, galleryMediaPreviewUrl, parseDrawingEvent, type DrawingReference, type GalleryDrawing } from '../../apps/gallery/store.js';
import { readActionRow, readEventRow, readSetting } from '../../store/queries.js';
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

export interface Target { instanceId: string; accountId: string; roomId: string; senderId: string }
interface SharedDrawing { id: string; media: LifeMedia; references: (string | LifeMessage)[] }
type Row = Record<string, unknown>;
interface Item {
  message: LifeMessage;
  sequence: number;
  images?: (LifeMedia | undefined)[];
  replyTo?: string;
  drawings?: SharedDrawing[];
}

const historyLimit = 200;
const storyLimit = 24;
const entryLimit = 12;
const chronological = (a: Item, b: Item) => a.message.at - b.message.at
  || (a.message.from === b.message.from ? a.sequence - b.sequence : a.message.from === 'me' ? -1 : 1);
const imageToken = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpe?g|webp|gif)$/i;
const mediaUrl = (instance: string, file: string) =>
  `/api/apps/${encodeURIComponent(instance)}/local-chat/media/${encodeURIComponent(file)}`;

function incomingId({ source, key, payload, kind }: EnvironmentEvent, target: Target, chat: string) {
  const id = source?.messageId;
  if (kind !== 'message' || !id || source.own !== false || source.instance !== target.instanceId || source.conversation !== chat
    || source.actor !== personRef('local', target.senderId) || source.conversationType !== 'private'
    || key !== `adapter:local:${target.accountId}:msg:${id}` || payload.direction !== 'incoming'
    || payload.roomId !== target.roomId || payload.senderId !== target.senderId
    || (payload.roomType ?? 'private') !== 'private' || payload.messageId !== id) return;
  return id;
}

const incomingRows = `SELECT rowid,* FROM events
    WHERE conversation_ref=? AND actor_ref=? AND kind='message' AND json_extract(source,'$.instance')=?
      AND at<=? ORDER BY at DESC,rowid DESC LIMIT ?`;

/** The last verified incoming message can be older than the visible conversation. */
export function lastInteraction(db: DatabaseSync, target: Target, now: number) {
  const chat = conversationRef({ platform: 'local', accountId: target.accountId }, 'private', target.roomId);
  const rows = db.prepare(incomingRows).iterate(chat, personRef('local', target.senderId), target.instanceId, now, -1);
  for (const row of rows) {
    const event = readEventRow(row);
    if (incomingId(event, target, chat)) return event.at;
  }
  return null;
}

function incoming(db: DatabaseSync, target: Target, chat: string) {
  const { instanceId, senderId } = target;
  const actor = personRef('local', senderId);
  const rows = db.prepare(incomingRows).all(chat, actor, instanceId, Number.MAX_SAFE_INTEGER, historyLimit);
  const prefix = `local-upload:${instanceId}:`;
  let owners: Record<string, { messageId: string; conversation: string }> | undefined;
  function project(row: Row): Item | undefined {
    if (row.conversation_ref !== chat || row.actor_ref !== actor) return;
    const event = readEventRow(row);
    const id = incomingId(event, target, chat);
    if (!id) return;
    const { payload, at, text } = event;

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
    if (text.trim() || media.length) return { message: { id, at, from: 'me', text, media }, sequence: Number(row.rowid), images };
  }
  return { project, recent: rows.map(project).filter(item => item !== undefined) };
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

// A drawing reference can identify one specific upload, or an earlier
// drawing. Only a separate, verified send can make that drawing visible.
function drawingProvenance(
  db: DatabaseSync, visible: Map<string, Item>, projectIncoming: (row: Row) => Item | undefined,
  gallery: DrawingLibrary, chat: string, actor: string,
) {
  const byId = db.prepare('SELECT rowid,* FROM events WHERE id=?');
  const sources = new Map<string, { at: number; photo?: Item; drawingId?: string; conflict?: boolean } | undefined>();
  function source(eventId: string) {
    if (!sources.has(eventId)) {
      const row = byId.get(eventId);
      sources.set(eventId, undefined);
      if (row?.kind === 'message') {
        const photo = projectIncoming(row);
        if (photo) {
          const original = visible.get(photo.message.id) ?? photo;
          visible.set(original.message.id, original);
          sources.set(eventId, { at: original.message.at, photo: original });
        } else {
          const event = readEventRow(row);
          sources.set(eventId, { at: event.at, conflict: row.conversation_ref === chat || event.source?.conversation === chat });
        }
      } else if (row) {
        const event = readEventRow(row);
        const saved = parseDrawingEvent(event);
        if (event.payload.origin === 'self' && saved && saved.error === undefined) {
          sources.set(eventId, { at: event.at, drawingId: saved.drawingId });
        } else if (!saved && event.kind !== 'drawing' && !event.kind.endsWith(':drawing')) {
          sources.set(eventId, { at: event.at });
        }
      }
    }
    return sources.get(eventId);
  }
  // A later wake or drawing completion may be the only trigger of a send.
  // Check the work itself, including edits of unshared drawings. Private
  // gallery context can veto a share but never supplies a visible message.
  const allowed = new Map<string, boolean>();
  function permits(drawing: GalleryDrawing): boolean {
    const known = allowed.get(drawing.id);
    if (known !== undefined) return known;
    // Fail closed on cycles, missing inputs or excessive ancestry.
    if (allowed.size >= historyLimit * 2) return false;
    allowed.set(drawing.id, false);
    if (!Array.isArray(drawing.sources) || drawing.sources.some(s => s?.conversation === chat && s.person !== actor)) return false;
    const refs = drawing.references ?? [];
    if (!Array.isArray(refs) || refs.length > 5) return false;
    for (const ref of refs) {
      let parent = ref?.drawingId;
      if (typeof ref?.eventId === 'string') {
        const input = source(ref.eventId);
        if (parent || !input || input.conflict) return false;
        parent = input.drawingId;
      } else if (!parent) return false;
      if (parent) {
        const prior = gallery.get(parent);
        if (!prior || prior.id !== parent || !permits(prior)) return false;
      }
    }
    allowed.set(drawing.id, true);
    return true;
  }
  function references(refs: DrawingReference[] | undefined, at: number) {
    const links: (string | LifeMessage)[] = [];
    for (const ref of Array.isArray(refs) ? refs.slice(0, 5) : []) {
      if (typeof ref?.drawingId === 'string') {
        links.push(ref.drawingId);
      } else if (typeof ref?.eventId === 'string' && typeof ref.index === 'number' && Number.isInteger(ref.index)) {
        const original = source(ref.eventId);
        if (!original || original.at > at) continue;
        const image = original.photo?.images?.[ref.index];
        if (original.photo && image) links.push({ ...original.photo.message, media: [image] });
        if (original.drawingId && ref.index === 0) links.push(original.drawingId);
      }
    }
    return links;
  }
  return { references, permits };
}

function outgoing(db: DatabaseSync, target: Target, chat: string, projectIncoming: (row: Row) => Item | undefined) {
  const { instanceId, accountId, roomId } = target;
  const send = formatAppToolName(instanceId, 'send_message', true);
  const capability = `cap:${instanceId}:messaging.`;
  const actor = personRef('local', target.senderId);
  // Check direct triggers, not incidental context. A missing trigger must
  // not make a guest's response reappear after retention.
  const receipts = `SELECT a.rowid, a.*, EXISTS (
      SELECT 1 FROM action_triggers t LEFT JOIN events e ON e.id=t.event_id
      WHERE t.action_id=a.id AND (e.id IS NULL OR (
        e.kind='message' AND (e.conversation_ref=a.conversation OR json_extract(e.source,'$.conversation')=a.conversation)
        AND json_extract(e.source,'$.own') IS NOT 1
        AND (json_extract(e.source,'$.instance') IS NOT ? OR e.actor_ref IS NOT ? OR json_extract(e.source,'$.actor') IS NOT ?)))
    ) AS unsafe_trigger
    FROM actions a WHERE a.conversation=? AND a.status='success'`;
  const scope = [instanceId, actor, actor, chat];
  // Older read-only databases may predate operator resolution. Never trust
  // a nested receipt just because the tool returned a resolution-shaped object.
  const audit = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='action_resolutions'").get()
    ? db.prepare(`SELECT 1 FROM action_resolutions WHERE action_id=? AND id=?
        AND before_status='unknown' AND after_status='success'`) : undefined;
  const newest = `AND (json_extract(a.result,'$.message_id') IS NOT NULL OR json_extract(a.result,'$.originalResult.message_id') IS NOT NULL)
    ORDER BY a.created_at DESC,a.rowid DESC LIMIT ?`;
  // The unique source key can verify an older message outside both the
  // visible window and the App cache without fetching the rest of the room.
  const original = db.prepare(`SELECT rowid,* FROM events WHERE source_key=? AND kind='message'
    AND conversation_ref=? AND actor_ref=? AND at<=?`);
  const sent = db.prepare(`${receipts} AND json_extract(a.result,'$.message_id')=? LIMIT 1`);
  const resolved = audit && db.prepare(`${receipts} AND json_extract(a.result,'$.originalResult.message_id')=?
    AND json_extract(a.result,'$.message_id') IS NULL LIMIT 1`);
  const visible = new Map<string, Item>();
  const gallery = new DrawingLibrary(db, readSetting(db, 'galleryDirectory', ''));
  const { references, permits } = drawingProvenance(db, visible, projectIncoming, gallery, chat, actor);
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

  // All paths, including older drawing candidates and reply parents, go
  // through the same receipt and recipient checks before becoming visible.
  function project(row: Row, depth = 0): Item | undefined {
    const { kind, args, result, chatAction } = readActionRow(row);
    let receipt = result as Record<string, unknown>;
    if (receipt.redacted) return;
    if (receipt.message_id == null) {
      const resolution = receipt.resolution as Record<string, unknown> | undefined;
      if (typeof resolution?.id !== 'string' || resolution.afterStatus !== 'success'
        || !audit?.get(String(row.id), resolution.id)) return;
      receipt = receipt.originalResult as Record<string, unknown>;
    }
    const { message_id: id, at } = receipt;
    if (chatAction === false || receipt.ok !== true || receipt.redacted || receipt.conversation !== chat
      || receipt.room_id !== roomId || (receipt.room_type ?? 'private') !== 'private'
      || typeof id !== 'string' || !id || typeof at !== 'number' || !Number.isSafeInteger(at)) return;
    const sequence = Number(row.rowid);
    const known = visible.get(id);
    if (known) return known.message.from === 'resident' && known.sequence === sequence ? known : undefined;

    // Local Chat echoes reply_to without verifying its recipient. Never
    // downgrade a missing or conflicting reply target to an independent send.
    const replyTo = typeof args.reply_to === 'string' ? args.reply_to.trim() : undefined;
    let addressed = false;
    if (args.reply_to !== undefined || receipt.reply_to !== undefined) {
      if (!replyTo || replyTo !== receipt.reply_to) return;
      let parent = visible.get(replyTo);
      if (!parent) {
        const event = original.get(`adapter:local:${accountId}:msg:${replyTo}`, chat, actor, at);
        if (event) parent = projectIncoming(event);
        else if (!row.unsafe_trigger && depth < historyLimit) {
          const previous = sent.get(...scope, replyTo) ?? resolved?.get(...scope, replyTo);
          if (previous && Number(previous.rowid) < sequence) parent = project(previous, depth + 1);
        }
      }
      if (!parent || parent.message.id !== replyTo || parent.message.at > at) return;
      // Quoting the resident does not identify a recipient.
      if (parent.message.from === 'resident' && (row.unsafe_trigger || parent.sequence >= sequence)) return;
      addressed = parent.message.from === 'me';
      visible.set(replyTo, parent);
    } else if (row.unsafe_trigger) return;

    let body: unknown;
    if (kind === send || kind === capability + 'sendText') body = args.text;
    else if (kind === capability + 'sendLink') {
      const url = typeof args.url === 'string' && args.url.trim();
      const title = typeof args.title === 'string' && args.title.trim();
      body = typeof args.text === 'string' && args.text.trim() ? args.text : url && title ? title + '\n' + url : url;
    } else if (kind === capability + 'sendMedia' || kind === capability + 'sendVoice') body = args.caption;
    else if (kind.startsWith('app:') && args.instance === instanceId && chatAction) {
      const entry = cached(id, at);
      if (!entry) return;
      body = entry.text;
    } else return;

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
      // Without a verified direct recipient, suppress the entire ambiguous
      // send (including its caption), even when the file has been deleted.
      if (!addressed && (!drawing || drawing.id !== ref || !permits(drawing))) return;
      if (!drawing || drawing.id !== ref || drawing.deletedAt != null || !gallery.available(drawing)) continue;
      const image: LifeMedia = { kind: 'drawing', url };
      media.push(image);
      drawings.push({ id: ref, media: image, references: references(drawing.references, at) });
    }
    if (!text.trim() && !media.length) return;
    const item: Item = { message: { id, at, from: 'resident', text, media }, sequence, drawings, replyTo };
    visible.set(id, item);
    return item;
  }

  // Walking newest first lets us stop once the covers and their earlier
  // drawing references are accounted for, even on a large gallery.
  const needed = new Set<string>();
  let covers = 0;
  function collect(item: Item) {
    if (!item.drawings?.length) return;
    covers++;
    const linked = item.drawings.filter(drawing => covers <= storyLimit || needed.has(drawing.id));
    for (const drawing of linked) needed.delete(drawing.id);
    for (const drawing of linked) {
      for (const ref of drawing.references) if (typeof ref === 'string') needed.add(ref);
    }
  }

  const recent: Item[] = [];
  let oldest: Row | undefined;
  let candidates = 0;
  const maxCandidates = historyLimit * 2;
  for (const row of db.prepare(`${receipts} ${newest}`).iterate(...scope, maxCandidates)) {
    oldest = row;
    candidates++;
    const item = project(row);
    if (item) {
      recent.push(item);
      collect(item);
    }
    if (recent.length === historyLimit) break;
  }

  // There is no attachment index. Seek once past the chat page and
  // examine a bounded set of additional drawing receipts for the gallery.
  if (oldest && (recent.length === historyLimit || candidates === maxCandidates)
    && (covers < storyLimit || needed.size)
    && gallery.exists() && db.prepare('SELECT 1 FROM gallery_drawings LIMIT 1').get()) {
    const older = db.prepare(`${receipts} AND (a.created_at,a.rowid)<(?,?) AND instr(a.result,'drawing:')>0 ${newest}`);
    for (const row of older.iterate(...scope, Number(oldest.created_at), Number(oldest.rowid), storyLimit * entryLimit)) {
      const item = project(row);
      if (item) collect(item);
      if (covers >= storyLimit && !needed.size) break;
    }
  }
  return { recent, visible };
}

// Combine explicit references to different images in a message without
// bringing in the rest of its attachments. Only sort the linked records.
function previousEntries(messages: Map<string, Item>, links: LifeMessage[]): LifeMessage[] {
  const selected = new Map<string, Set<LifeMedia>>();
  for (const entry of links) {
    const media = selected.get(entry.id) ?? new Set<LifeMedia>();
    for (const part of entry.media) media.add(part);
    selected.set(entry.id, media);
  }
  return [...selected.keys()].map(id => messages.get(id)!).sort(chronological).slice(1 - entryLimit)
    .map(({ message }) => ({ ...message, media: message.media.filter(part => selected.get(message.id)!.has(part)) }));
}

/** Link only to earlier, independently visible messages. Gallery sources,
 * prompts, titles, notes and action triggers are never shared chat content. */
function stories(messages: Map<string, Item>): LifeStory[] {
  const items = [...messages.values()].filter(item => item.drawings?.length).sort(chronological);
  const shared = new Map<string, LifeMessage[]>();
  const result: LifeStory[] = [];
  for (const item of items) {
    const { message, replyTo, drawings } = item;
    if (!drawings?.length) continue;
    // Each drawing has its own sources even when several were sent together.
    const branches = drawings.map(drawing => {
      const links: LifeMessage[] = [];
      for (const ref of drawing.references) {
        if (typeof ref === 'string') links.push(...(shared.get(ref) ?? []));
        else links.push(ref);
      }
      return { drawing, links };
    });
    // A whole-message reply must not widen a more precise image reference.
    const reply = replyTo && messages.get(replyTo)?.message;
    const addReply = reply && !branches.some(branch => branch.links.some(link => link.id === reply.id));
    for (const { drawing, links } of branches) {
      if (addReply) links.push(reply);
      const prior = previousEntries(messages, links);
      shared.set(drawing.id, [...prior, { ...message, media: [drawing.media] }]);
    }
    const prior = previousEntries(messages, branches.flatMap(branch => branch.links));
    result.push({ id: message.id, title: [...message.text.trim()].slice(0, 60).join(''), entries: [...prior, message] });
  }
  return result.slice(-storyLimit).reverse();
}

/** The caller owns the consistent read transaction and the configured private target. */
export function readLifeHistory(db: DatabaseSync, target: Target): { messages: LifeMessage[]; stories: LifeStory[] } {
  const chat = conversationRef({ platform: 'local', accountId: target.accountId }, 'private', target.roomId);
  const received = incoming(db, target, chat);
  const sent = outgoing(db, target, chat, received.project);
  const items = [...received.recent, ...sent.recent].sort(chronological).slice(-historyLimit);
  return { messages: items.map(item => item.message), stories: stories(sent.visible) };
}
