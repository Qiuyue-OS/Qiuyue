import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { conversationRef, parseConversationRef, personRef, type ConversationType } from '../identity.js';
import { OPENING_LIFE_WAKES } from '../domain.js';
import { createConfigAppRegistry, type Config } from '../config.js';
import { DEFAULT_LOCAL_CHAT_APP_ID } from '../init.js';
import { DrawingLibrary, drawingIdPattern, type GalleryDrawing } from '../apps/gallery/store.js';
import { redactActionText } from '../store/conversations.js';
import { readConversationName, readLatestActorName, readSetting } from '../store/queries.js';
import { parse } from '../store/schema.js';
import { LOCAL_VOICE_REF_RE } from './app-media.js';
import { chatAttachments, chatImageOnly, chatSegmentContent, chatSendContent, type AppChatPresentation } from '../app-sdk.js';
import { cardPreview, chatMedia, imageScope, peerAvatar, roomAvatar, effectivePresentation } from './conversation-images.js';
import type { ConfiguredChatInstance, ConversationCapabilities, ConversationKeyTuple, SafeMediaDescriptor } from './conversation-types.js';

export type SpeakerRole = 'owner' | 'resident' | 'peer';
export type LifeFeedCategory = 'read' | 'create' | 'diary' | 'rest';

export interface ConversationSnippet {
  text: string | null;
  speakerRole: SpeakerRole;
  speakerName: string | null;
  deliveryState: 'success' | 'failed' | 'unknown' | 'pending' | null;
  hasMedia: boolean;
  imageOnly?: boolean;
}

export interface ConversationListItem {
  key: string;
  avatarUrl?: string;
  fallbackName?: string;
  conversationRef: string;
  platform: string;
  instanceId: string;
  accountId: string;
  accountAlias: string;
  accountNumber?: number;
  chatType: ConversationType;
  roomId: string;
  displayName: string | null;
  pinned: boolean;
  readOnly: boolean;
  capabilities: ConversationCapabilities;
  lastAt: number | null;
  snippet: ConversationSnippet | null;
}

interface QuotePreview {
  speakerName: string | null;
  text: string;
  imageOnly?: boolean;
  imageUrl?: string;
}

interface ConversationCard {
  title: string;
  description?: string;
  source?: string;
  url?: string;
  imageUrl?: string;
}

export interface ConversationMessageItem {
  id: string;
  avatarUrl?: string;
  at: number;
  speakerRole: SpeakerRole;
  speakerRef: string | null;
  imageOnly?: boolean;
  speakerName: string | null;
  text: string;
  replyTo: ({ id: string } & QuotePreview) | null;
  cards?: ConversationCard[];
  media: SafeMediaDescriptor[];
  delivery: {
    status: 'success' | 'failed' | 'unknown' | 'pending';
    actionId: string;
    needsVerification: boolean;
  } | null;
}

export interface LifeFeedItem {
  id: string;
  category: LifeFeedCategory;
  at: number;
  title: string;
  summary: string | null;
  sourceLabel: 'autonomous_life';
  provenance: {
    verified: true;
    triggerKinds: string[];
  };
  detail: {
    recordId: string;
    text: string;
  };
  media: {
    thumbnailUrl: string;
    available: boolean;
  } | null;
}

export class RevisionMismatchError extends Error {
  constructor(readonly revision: string, message = 'State changed. Reload from the latest page.') {
    super(message);
  }
}

export class ConversationNotFoundError extends Error {
  constructor(message = 'Conversation not found.') {
    super(message);
  }
}

const VALID_CHAT_TYPES = new Set<ConversationType>(['private', 'group', 'channel', 'thread']);
const LOCAL_IMAGE_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpe?g|webp|gif)$/i;
const MAX_PROVENANCE_DEPTH = 64;
const PLATFORM_LABELS: Readonly<Record<string, string>> = {
  local: 'Local',
  discord: 'Discord',
  telegram: 'Telegram',
};

function safeParse<T>(value: unknown, fallback: T): T {
  try { return parse<T>(value); } catch { return fallback; }
}

function sha256Short(value: string, len = 24): string {
  return createHash('sha256').update(value).digest('hex').slice(0, len);
}

/** Encode `[platform, instanceId, accountId, chatType, roomId]` as canonical URL-safe base64url JSON. */
export function encodeConversationKey(tuple: ConversationKeyTuple): string {
  return Buffer.from(JSON.stringify(tuple), 'utf8').toString('base64url');
}

/** Decode and strictly validate a base64url 5-tuple conversation key. */
export function decodeConversationKey(raw: string): ConversationKeyTuple | undefined {
  if (!raw || typeof raw !== 'string' || !/^[A-Za-z0-9_-]{8,1024}$/.test(raw)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length !== 5) return undefined;
  const [platform, instanceId, accountId, chatType, roomId] = parsed;
  if (
    typeof platform !== 'string' || !platform
    || typeof instanceId !== 'string' || !instanceId
    || typeof accountId !== 'string' || !accountId
    || typeof chatType !== 'string' || !VALID_CHAT_TYPES.has(chatType as ConversationType)
    || typeof roomId !== 'string' || !roomId
  ) return undefined;
  const tuple: ConversationKeyTuple = [platform, instanceId, accountId, chatType as ConversationType, roomId];
  // Require canonical encoding so equivalent non-canonical variants cannot bypass lookup/equality checks.
  if (encodeConversationKey(tuple) !== raw) return undefined;
  return tuple;
}

/** Redact secrets and strip query/credential URL patterns so keyed URLs never leak in conversation views. */
function scrubText(value: unknown, secrets: readonly string[], maxLen = 4000): string {
  if (typeof value !== 'string') return '';
  let text = redactActionText(value, secrets);
  // Strip credentials inside URLs or common signed query params.
  text = text.replace(/https?:\/\/[^\s"'<>)]+/gi, rawUrl => {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.username || parsed.password) {
        parsed.username = '';
        parsed.password = '';
      }
      if (parsed.search && /(?:token|key|sig|signature|auth|ex|is|hm|secret|password|credential|bot\d)/i.test(parsed.search)) {
        return `${parsed.origin}${parsed.pathname}?[redacted]`;
      }
      return rawUrl;
    } catch {
      return rawUrl;
    }
  });
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

function prefixUpperBound(prefix: string): string {
  if (!prefix) return '\uffff';
  const last = prefix.charCodeAt(prefix.length - 1);
  return prefix.slice(0, -1) + String.fromCharCode(last + 1);
}

interface SqliteDbFingerprint {
  dbId: string;
  size: string;
  mtimeNs: string;
  changeCounter: number;
  schemaVersion: number;
  maxEventRowid: number;
  maxActionRowid: number;
}

function readSqliteHeaderStats(dbPath: string): { dbId: string; size: string; mtimeNs: string; changeCounter: number } {
  if (!dbPath || dbPath === ':memory:' || !existsSync(dbPath)) {
    return { dbId: '', size: '0', mtimeNs: '0', changeCounter: 0 };
  }
  const st = statSync(dbPath, { bigint: true });
  const dbId = sha256Short(`${st.dev}:${st.ino}:${st.birthtimeNs}`, 16);
  let changeCounter = 0;
  try {
    const fd = openSync(dbPath, 'r');
    try {
      const buf = Buffer.alloc(28);
      const n = readSync(fd, buf, 0, 28, 0);
      if (n >= 28 && buf.subarray(0, 16).toString('latin1') === 'SQLite format 3\0') {
        changeCounter = buf.readUInt32BE(24);
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    changeCounter = 0;
  }
  return { dbId, size: String(st.size), mtimeNs: String(st.mtimeNs), changeCounter };
}

function readDbFingerprint(db: DatabaseSync, dbPath: string): SqliteDbFingerprint {
  const header = readSqliteHeaderStats(dbPath);
  const schemaVersion = Number(db.prepare('PRAGMA schema_version').get()?.schema_version ?? 0);
  const maxEventRowid = Number(db.prepare('SELECT coalesce(max(rowid), 0) AS m FROM events').get()?.m ?? 0);
  const maxActionRowid = Number(db.prepare('SELECT coalesce(max(rowid), 0) AS m FROM actions').get()?.m ?? 0);
  return { ...header, schemaVersion, maxEventRowid, maxActionRowid };
}

function computeRevision(
  db: DatabaseSync,
  dbPath: string,
  configHash: string | undefined,
  instances: readonly ConfiguredChatInstance[],
): { revision: string; fp: SqliteDbFingerprint; images: string } {
  const fp = readDbFingerprint(db, dbPath);
  const forgetSeq = readSetting<number>(db, 'forgetSeq', 0);
  const generation = readSetting<number>(db, 'generation', 0);
  const lastForgetTraceId = Number(
    db.prepare("SELECT coalesce(max(id), 0) AS id FROM trace WHERE kind='memory_forgotten'").get()?.id ?? 0,
  );
  const instancesSig = instances
    .map(i => [i.instanceId, i.appId, i.platform, i.accountId, JSON.stringify(i.presentation)])
    .sort((a, b) => a[0]!.localeCompare(b[0]!));
  const revision = sha256Short(JSON.stringify([
    configHash ?? '',
    fp.dbId,
    fp.schemaVersion,
    forgetSeq,
    lastForgetTraceId,
    generation,
    instancesSig,
  ]), 24);
  return { revision, fp, images: imageScope(configHash, { dbId: fp.dbId, forgetSeq, lastForgetTraceId }) };
}

interface PaginationCursor {
  v: 1;
  kind: 'conv_list' | 'conv_messages' | 'life_feed';
  revision: string;
  scope: string; // serialized filter scope, conversation key, or life-feed category
  at: number;
  id: string;
  anchorStream?: 'event' | 'action';
  anchorRowid?: number;
  dbChangeCounterAtIssue: number;
  dbSizeAtIssue: string;
  maxEventRowidAtIssue: number;
  maxActionRowidAtIssue: number;
  anchorFingerprint: string;
  prefixCountAtOrBeforeAnchor: number;
}

function encodeCursor(cursor: PaginationCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(raw: string, expectedKind: PaginationCursor['kind']): PaginationCursor | undefined {
  if (!raw || typeof raw !== 'string' || !/^[A-Za-z0-9_-]{8,4096}$/.test(raw)) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<PaginationCursor>;
    if (
      parsed.v !== 1
      || parsed.kind !== expectedKind
      || typeof parsed.revision !== 'string'
      || typeof parsed.scope !== 'string'
      || typeof parsed.at !== 'number' || !Number.isFinite(parsed.at)
      || typeof parsed.id !== 'string' || !parsed.id
      || typeof parsed.dbChangeCounterAtIssue !== 'number' || !Number.isSafeInteger(parsed.dbChangeCounterAtIssue)
      || typeof parsed.dbSizeAtIssue !== 'string'
      || typeof parsed.maxEventRowidAtIssue !== 'number' || !Number.isSafeInteger(parsed.maxEventRowidAtIssue)
      || typeof parsed.maxActionRowidAtIssue !== 'number' || !Number.isSafeInteger(parsed.maxActionRowidAtIssue)
      || typeof parsed.anchorFingerprint !== 'string'
      || typeof parsed.prefixCountAtOrBeforeAnchor !== 'number' || !Number.isSafeInteger(parsed.prefixCountAtOrBeforeAnchor)
      || (parsed.anchorStream !== undefined && parsed.anchorStream !== 'event' && parsed.anchorStream !== 'action')
      || (parsed.anchorRowid !== undefined && (typeof parsed.anchorRowid !== 'number' || !Number.isSafeInteger(parsed.anchorRowid) || parsed.anchorRowid < 1))
    ) return undefined;
    return parsed as PaginationCursor;
  } catch {
    return undefined;
  }
}

function cursorDbLooksReplaced(cursor: PaginationCursor, fp: SqliteDbFingerprint): boolean {
  // Normal live appends (in rollback or WAL mode) are strictly monotonic across changeCounter,
  // main DB file size, and high-water rowids. A rollback/in-place restore regresses at least one.
  if (fp.changeCounter < cursor.dbChangeCounterAtIssue) return true;
  if (BigInt(fp.size) < BigInt(cursor.dbSizeAtIssue)) return true;
  if (fp.maxEventRowid < cursor.maxEventRowidAtIssue) return true;
  if (fp.maxActionRowid < cursor.maxActionRowidAtIssue) return true;
  return false;
}

/** Enumerate currently configured & enabled chat App instances. */
export function listConfiguredChatInstances(config?: Config): ConfiguredChatInstance[] {
  if (!config?.apps) return [];
  let registry: ReturnType<typeof createConfigAppRegistry> | undefined;
  try { registry = createConfigAppRegistry(config.appsDirectory); } catch { registry = undefined; }
  const result: ConfiguredChatInstance[] = [];
  for (const [instanceId, inst] of Object.entries(config.apps)) {
    if (!inst || !inst.enabled) continue;
    const entry = registry?.get(inst.app);
    const isChat = entry
      ? entry.manifest.category === 'chat'
      : inst.app === DEFAULT_LOCAL_CHAT_APP_ID || ['discord', 'telegram'].includes(inst.app);
    if (!isChat) continue;
    const platform = entry?.traits.account?.platform
      ?? (inst.app === DEFAULT_LOCAL_CHAT_APP_ID ? 'local' : inst.app);
    const accountId = typeof inst.accountId === 'string' && inst.accountId.trim()
      ? inst.accountId.trim()
      : platform === 'local' ? 'local' : '';
    if (!accountId) continue;
    const isLocal = platform === 'local';
    const presentation = entry && effectivePresentation(entry.manifest);
    const rawDefaultRoom = inst.settings?.defaultRoom;
    const defaultRoom = isLocal && typeof rawDefaultRoom === 'string' && rawDefaultRoom.trim() ? rawDefaultRoom.trim() : isLocal ? 'main' : undefined;
    const rawSender = inst.settings?.defaultSenderId;
    const defaultSenderId = isLocal && typeof rawSender === 'string' && rawSender.trim() ? rawSender.trim() : isLocal ? 'owner' : undefined;
    result.push({
      instanceId,
      appId: inst.app,
      presentation,
      platform,
      accountId,
      ...(defaultRoom ? { defaultRoom } : {}),
      ...(defaultSenderId ? { defaultSenderId } : {}),
      readOnly: !isLocal,
      capabilities: isLocal
        ? { canSend: true, canUpload: true, canXray: true }
        : { canSend: false, canUpload: false, canXray: false,
          canPreviewDrawings: !!(presentation?.segments?.drawingField || presentation?.sentDrawingFields?.length) },
    });
  }
  return result.sort((a, b) => a.instanceId.localeCompare(b.instanceId));
}

function actionOperation(kind: string): string {
  const doubleUnder = kind.lastIndexOf('__');
  if (doubleUnder >= 0) return kind.slice(doubleUnder + 2);
  const dot = kind.lastIndexOf('.');
  if (dot >= 0) return kind.slice(dot + 1);
  const colon = kind.lastIndexOf(':');
  return colon >= 0 ? kind.slice(colon + 1) : kind;
}

const SEND_OP_RE = /^(?:reply|createMessage|share|send(?:.+)?(?:msg|message|media(?:group)?|text|link|photo|image|video(?:note)?|voice|audio|file|document|sticker|animation|location|venue|contact|poll|dice)?|forwardMessage|copyMessage|sendGroupMessage|sendC2CMessage|sendChannelMessage|sendDirectMessage)$/i;

function isChatSendAction(kind: string, chatAction: unknown): boolean {
  if (chatAction === 1) return true;
  if (chatAction === 0) return false;
  return SEND_OP_RE.test(actionOperation(kind));
}

function safeIntMessageId(msgId: string): number | null {
  if (!/^-?(?:0|[1-9]\d*)$/.test(msgId)) return null;
  const n = Number(msgId);
  return Number.isSafeInteger(n) && String(n) === msgId ? n : null;
}

function extractActionMessageId(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const r = result as Record<string, unknown>;
  if (r.redacted === true) return undefined;
  if (typeof r.message_id === 'string' && r.message_id) return r.message_id;
  if (typeof r.message_id === 'number' && Number.isSafeInteger(r.message_id)) return String(r.message_id);
  if (typeof r.id === 'string' && r.id) return r.id;
  if (typeof r.id === 'number' && Number.isSafeInteger(r.id)) return String(r.id);
  if (Array.isArray(r) && r[0]?.message_id != null) {
    const first = r[0].message_id;
    if (typeof first === 'string' && first) return first;
    if (typeof first === 'number' && Number.isSafeInteger(first)) return String(first);
  }
  if (r.originalResult && typeof r.originalResult === 'object') {
    const orig = r.originalResult as Record<string, unknown>;
    if (typeof orig.message_id === 'string' && orig.message_id) return orig.message_id;
    if (typeof orig.message_id === 'number' && Number.isSafeInteger(orig.message_id)) return String(orig.message_id);
    if (typeof orig.id === 'string' && orig.id) return orig.id;
    if (typeof orig.id === 'number' && Number.isSafeInteger(orig.id)) return String(orig.id);
  }
  return undefined;
}

function extractActionText(args: Record<string, unknown>, presentation?: AppChatPresentation): string {
  for (const field of ['text', 'content', 'caption', 'message']) {
    const v = args[field];
    if (typeof v === 'string' && v.trim()) return v;
  }
  const caption = presentation && chatSendContent(presentation, args).caption;
  if (caption) return caption;
  if (typeof args.url === 'string' && args.url.trim()) {
    return typeof args.title === 'string' && args.title.trim() ? `${args.title.trim()}\n${args.url.trim()}` : args.url.trim();
  }
  return '';
}

// Only project display fields. Never send a serialized card or its signed
// source image to the client, including in snippets and quoted excerpts.
function projectContent(p: AppChatPresentation | undefined, data: unknown, body: string, secrets: readonly string[],
  preview?: (i: number, target: string) => string) {
  const parts = chatSegmentContent(p, data, body);
  const text = scrubText(parts.text, secrets);
  const cards = parts.cards.map((card, index): ConversationCard => ({
    title: scrubText(card.title, secrets, 200),
    source: scrubText(card.source, secrets, 80) || undefined,
    description: scrubText(card.description, secrets, 400) || undefined,
    url: card.url && scrubText(card.url, secrets) === card.url ? card.url : undefined,
    imageUrl: card.target && preview?.(index, card.target),
  }));
  return { text, replyId: parts.replyId, cards, summary: text || cards[0]?.title || '' };
}

function projectSend(p: AppChatPresentation | undefined, args: Record<string, unknown>, secrets: readonly string[]) {
  // A send's caption already omits non-text segments, including reply markers.
  const projected = projectContent(p, args, '', secrets);
  const text = scrubText(extractActionText(args, p), secrets);
  return { ...projected, text, summary: text || projected.summary };
}

function extractReplyInfo(
  platform: string,
  payload: Record<string, any>,
  args?: Record<string, any>,
  roomId?: string,
): { id: string; sameChat: boolean } | undefined {
  if (args) {
    if (typeof args.reply_to === 'string' && args.reply_to.trim()) {
      return { id: args.reply_to.trim(), sameChat: true };
    }
    const rp = args.reply_parameters as { message_id?: unknown; chat_id?: unknown } | undefined;
    if (rp?.message_id != null) {
      const sameChat = rp.chat_id == null || !roomId || String(rp.chat_id) === roomId.split('/')[0];
      return { id: String(rp.message_id), sameChat };
    }
    if (typeof args.reply_to_message_id === 'string' || typeof args.reply_to_message_id === 'number') {
      return { id: String(args.reply_to_message_id), sameChat: true };
    }
    const mr = args.message_reference as { message_id?: unknown; channel_id?: unknown } | undefined;
    if (mr?.message_id != null) {
      const sameChat = mr.channel_id == null || !roomId || String(mr.channel_id) === roomId;
      return { id: String(mr.message_id), sameChat };
    }
  }
  if (platform === 'local' && typeof payload.replyTo === 'string' && payload.replyTo) {
    return { id: payload.replyTo, sameChat: true };
  }
  const d = payload.d;
  if (d && typeof d === 'object') {
    const refId = d.referenced_message?.id ?? d.message_reference?.message_id;
    const refChan = d.message_reference?.channel_id;
    if (refId != null) {
      const sameChat = refChan == null || !roomId || String(refChan) === roomId;
      return { id: String(refId), sameChat };
    }
  }
  const tgMsg = payload.message ?? payload.edited_message ?? payload.channel_post ?? payload.edited_channel_post;
  if (tgMsg?.reply_to_message?.message_id != null) {
    const refChat = tgMsg.reply_to_message.chat?.id;
    const sameChat = refChat == null || !roomId || String(refChat) === roomId.split('/')[0];
    return { id: String(tgMsg.reply_to_message.message_id), sameChat };
  }
  return undefined;
}

function externalAttachmentDescriptors(platform: string, payload: Record<string, any>): SafeMediaDescriptor[] {
  const media: SafeMediaDescriptor[] = [];
  if (platform === 'discord' && Array.isArray(payload.d?.attachments)) {
    for (const att of payload.d.attachments.slice(0, 10)) {
      const mime = typeof att?.content_type === 'string' ? att.content_type.split(';')[0]!.trim().toLowerCase() : null;
      const filename = typeof att?.filename === 'string' ? att.filename : null;
      const kind: SafeMediaDescriptor['kind'] = mime?.startsWith('image/') ? 'image'
        : mime?.startsWith('audio/') ? 'audio'
        : mime?.startsWith('video/') ? 'video'
        : mime === 'application/pdf' ? 'document' : 'file';
      media.push({ kind, filename, mimeType: mime, available: false, reason: 'external_media_unavailable' });
    }
  } else if (platform === 'telegram') {
    const m = payload.message ?? payload.edited_message ?? payload.channel_post ?? payload.edited_channel_post;
    if (m && typeof m === 'object') {
      if (m.photo) media.push({ kind: 'image', filename: null, mimeType: 'image/jpeg', available: false, reason: 'external_media_unavailable' });
      if (m.voice) media.push({ kind: 'voice', filename: null, mimeType: m.voice.mime_type ?? null, available: false, reason: 'external_media_unavailable' });
      if (m.audio) media.push({ kind: 'audio', filename: m.audio.file_name ?? null, mimeType: m.audio.mime_type ?? null, available: false, reason: 'external_media_unavailable' });
      if (m.video || m.video_note) media.push({ kind: 'video', filename: m.video?.file_name ?? null, mimeType: m.video?.mime_type ?? null, available: false, reason: 'external_media_unavailable' });
      if (m.document) media.push({ kind: 'document', filename: m.document.file_name ?? null, mimeType: m.document.mime_type ?? null, available: false, reason: 'external_media_unavailable' });
    }
  }
  return media;
}

function localIncomingMedia(
  db: DatabaseSync,
  instanceId: string,
  chatRef: string,
  messageId: string | undefined,
  payload: Record<string, any>,
  ownersCache: { value?: Record<string, { messageId: string; conversation: string }> },
): SafeMediaDescriptor[] {
  if (!messageId || !Array.isArray(payload.images)) return [];
  const prefix = `local-upload:${instanceId}:`;
  const result: SafeMediaDescriptor[] = [];
  for (const image of payload.images.slice(0, 4)) {
    if (typeof image?.ref !== 'string' || !image.ref.startsWith(prefix)) continue;
    const token = image.ref.slice(prefix.length);
    if (!LOCAL_IMAGE_TOKEN.test(token)) continue;
    ownersCache.value ??= readSetting(db, `app:${instanceId}:uploadOwners`, {});
    const owner = ownersCache.value[token];
    if (owner?.messageId === messageId && owner.conversation === chatRef) {
      result.push({
        kind: 'image',
        url: `/api/apps/${encodeURIComponent(instanceId)}/local-chat/media/${encodeURIComponent(token)}`,
        available: true,
      });
    }
  }
  return result;
}

function drawingPreview(gallery: DrawingLibrary, ref: unknown): SafeMediaDescriptor[] {
  if (typeof ref !== 'string' || !drawingIdPattern.test(ref)) return [];
  const drawing = gallery.get(ref);
  if (!drawing || drawing.id !== ref || drawing.deletedAt != null) return [];
  return [{
    kind: 'drawing',
    url: `/api/gallery/${encodeURIComponent(ref)}/image?thumbnail=true`,
    available: gallery.available(drawing),
  }];
}

function localOutgoingMedia(
  db: DatabaseSync,
  instanceId: string,
  chatRef: string,
  accountId: string,
  messageId: string | undefined,
  actionStatus: string,
  result: Record<string, any>,
  gallery: DrawingLibrary,
  voiceCache: { value?: Map<string, { id: string; conversation: string; direction: string; senderId: string; media?: { ref?: string }[] }> },
): SafeMediaDescriptor[] {
  if (!Array.isArray(result.media)) return [];
  const items: SafeMediaDescriptor[] = [];
  for (const part of result.media.slice(0, 10)) {
    const ref = part?.ref;
    if (typeof ref !== 'string') continue;
    if (drawingIdPattern.test(ref)) {
      items.push(...drawingPreview(gallery, ref));
      continue;
    }
    // Match outgoing voice strictly by verified success receipt + account + conversation + message ID + media ref.
    // Never compare action.created_at (pre-dispatch) against entry.at (send time) or use approximate windows.
    if (LOCAL_VOICE_REF_RE.test(ref) && actionStatus === 'success' && messageId) {
      if (!voiceCache.value) {
        const cached = readSetting<{ id: string; conversation: string; direction: string; senderId: string; media?: { ref?: string }[] }[]>(
          db, `app:${instanceId}:messages`, [],
        );
        voiceCache.value = new Map(
          cached
            .filter(m => m.direction === 'outgoing' && m.conversation === chatRef && m.senderId === accountId)
            .map(m => [m.id, m]),
        );
      }
      const entry = voiceCache.value.get(messageId);
      if (entry?.media?.some(item => item.ref === ref)) {
        items.push({
          kind: 'voice',
          url: `/api/apps/${encodeURIComponent(instanceId)}/local-chat/media/${encodeURIComponent(ref)}`,
          available: true,
        });
      }
    }
  }
  return items;
}

function belongsToInstance(sourceJson: string | null, instanceId: string): boolean {
  if (!sourceJson) return true;
  const source = safeParse<{ instance?: unknown }>(sourceJson, {});
  if (typeof source.instance === 'string' && source.instance && source.instance !== instanceId) {
    return false;
  }
  return true;
}

/** Resolve a verified peer display name for an untitled external private chat, strictly scoped to this conversation_ref + instance + non-own incoming events. */
function readScopedExternalDmPeerName(db: DatabaseSync, chatRef: string, inst: ConfiguredChatInstance): string | undefined {
  const fields = inst.presentation?.privatePeer?.nameFields ?? [];
  const candidates = [
    "CASE WHEN json_type(source,'$.actorName')='text' THEN json_extract(source,'$.actorName') END",
    ...fields.map(() => "CASE WHEN json_type(payload,?)='text' THEN json_extract(payload,?) END"),
  ];
  const row = db.prepare(`
    SELECT coalesce(${candidates.map(expr => `nullif(trim(${expr}),'')`).join(', ')}, NULL) AS name FROM events
    WHERE conversation_ref=? AND kind='message' AND coalesce(json_extract(source,'$.own'), 0)=0
      AND coalesce(nullif(json_extract(source,'$.instance'),''),?)=? AND name IS NOT NULL
    ORDER BY at DESC, rowid DESC LIMIT 1
  `).get(...fields.flatMap(path => ['$.' + path, '$.' + path]), chatRef, inst.instanceId, inst.instanceId);
  return typeof row?.name === 'string' ? row.name : undefined;
}

// A group alias may differ from a platform nickname. Only use the field
// explicitly designated by the App, within this account and instance.
function readPeerNickname(db: DatabaseSync, inst: ConfiguredChatInstance, peerRef: string, path: string): string | undefined {
  const prefix = `${inst.platform}:${encodeURIComponent(inst.accountId)}:group:`;
  const row = db.prepare(`
    SELECT json_extract(payload,?) AS nickname FROM events
    WHERE actor_ref=? AND kind='message' AND conversation_ref>=? AND conversation_ref<?
      AND json_extract(source,'$.instance')=?
      AND coalesce(json_extract(source,'$.own'), 0)=0
      AND typeof(nickname)='text' AND trim(nickname)<>''
    ORDER BY at DESC, rowid DESC LIMIT 1
  `).get('$.' + path, peerRef, prefix, prefixUpperBound(prefix), inst.instanceId);
  return typeof row?.nickname === 'string' ? row.nickname.trim() : undefined;
}

function resolveConversationNames(
  db: DatabaseSync,
  chatRef: string,
  inst: ConfiguredChatInstance,
  chatType: ConversationType,
  roomId: string,
  secrets: readonly string[],
): { displayName: string | null; peerRef?: string } {
  let rawName = readConversationName(db, chatRef)?.trim();
  let peerRef: string | undefined;
  if (inst.platform !== 'local' && chatType === 'private') {
    if (!rawName || rawName === roomId) rawName = readScopedExternalDmPeerName(db, chatRef, inst);
    const nickname = inst.presentation?.privatePeer?.groupNicknameField;
    if (nickname && roomId !== inst.accountId) {
      peerRef = personRef(inst.platform, roomId);
      if (!rawName || rawName === roomId) rawName = readPeerNickname(db, inst, peerRef, nickname);
    }
  }
  return { displayName: rawName ? scrubText(rawName, secrets, 160) : null, peerRef };
}

function avatarEvent(inst: ConfiguredChatInstance, type: ConversationType, id: string, row?: Record<string, any>) {
  const avatars = inst.presentation?.avatars;
  if (!row || !avatars || !(type === 'group' ? avatars.groupField : avatars.userField)) return;
  if (type === 'private' && (row.actor_ref !== personRef(inst.platform, id) || safeParse<{ own?: boolean }>(row.source, {})?.own)) return;
  return { id: String(row.id), rowid: Number(row.rowid), payload: safeParse(row.payload, {}) };
}

function latestAvatarEvent(db: DatabaseSync, inst: ConfiguredChatInstance, ref: string, type: ConversationType, id: string) {
  const avatars = inst.presentation?.avatars;
  if (!avatars || !(type === 'group' ? avatars.groupField : avatars.userField)) return;
  const row = db.prepare(`SELECT rowid, id, payload, source, actor_ref FROM events WHERE conversation_ref=? AND kind='message'
    AND coalesce(nullif(json_extract(source,'$.instance'),''),?)=? ORDER BY at DESC, rowid DESC LIMIT 1`).get(ref, inst.instanceId, inst.instanceId);
  return avatarEvent(inst, type, id, row);
}

function convListItemFingerprint(item: ConversationListItem): string {
  return sha256Short(JSON.stringify([item.key, item.pinned, item.chatType, item.roomId, item.accountId, item.instanceId]), 16);
}

export function listConversationsReadOnly(
  dbPath: string,
  config: Config | undefined,
  configHash: string | undefined,
  options: { platform?: string; type?: string; q?: string; limit?: number; before?: string; revision?: string; secrets?: readonly string[] },
): {
  revision: string;
  platforms: { platform: string; label: string }[];
  items: ConversationListItem[];
  nextBefore: string | null;
  hasMore: boolean;
} {
  const instances = listConfiguredChatInstances(config);
  const secrets = options.secrets ?? [];
  const limit = Math.min(Math.max(1, Math.floor(Number(options.limit) || 40)), 100);
  const platformFilter = options.platform?.trim().toLowerCase() || 'all';
  const typeFilter = options.type?.trim().toLowerCase() || 'all';
  const needle = options.q?.trim().toLowerCase() || '';
  const filterScope = JSON.stringify([platformFilter, typeFilter, needle]);

  const platformsMap = new Map<string, string>();
  for (const inst of instances) {
    if (!platformsMap.has(inst.platform)) {
      platformsMap.set(inst.platform, inst.presentation?.label ?? PLATFORM_LABELS[inst.platform] ?? inst.platform);
    }
  }
  const platforms = [...platformsMap.entries()].map(([platform, label]) => ({ platform, label }));
  // Instances are sorted by ID. Number only siblings, before filtering or paging.
  const accountNumbers = new Map<string, number>();
  for (const { platform } of platforms) {
    const accounts = instances.filter(inst => inst.platform === platform);
    if (accounts.length > 1) accounts.forEach((inst, index) => accountNumbers.set(inst.instanceId, index + 1));
  }

  if (!existsSync(dbPath)) {
    const items: ConversationListItem[] = [];
    if (!options.before) {
      for (const inst of instances) {
        if (inst.platform !== 'local' || !inst.defaultRoom) continue;
        if (platformFilter !== 'all' && platformFilter !== inst.platform) continue;
        if (typeFilter !== 'all' && typeFilter !== 'private') continue;
        const chatRef = conversationRef({ platform: inst.platform, accountId: inst.accountId }, 'private', inst.defaultRoom);
        if (needle && !['local', inst.accountId, inst.instanceId, inst.defaultRoom, 'private'].join('\n').toLowerCase().includes(needle)) continue;
        items.push({
          key: encodeConversationKey([inst.platform, inst.instanceId, inst.accountId, 'private', inst.defaultRoom]),
          conversationRef: chatRef,
          platform: inst.platform,
          instanceId: inst.instanceId,
          accountId: inst.accountId,
          accountAlias: inst.accountId,
          accountNumber: accountNumbers.get(inst.instanceId),
          chatType: 'private',
          roomId: inst.defaultRoom,
          displayName: null,
          pinned: true,
          readOnly: false,
          capabilities: inst.capabilities,
          lastAt: null,
          snippet: null,
        });
      }
    }
    const revision = sha256Short(JSON.stringify([configHash ?? '', '', 0, 0, 0, 0, instances.map(i => [i.instanceId, i.appId, i.platform, i.accountId])]), 24);
    if (options.revision && options.revision !== revision) throw new RevisionMismatchError(revision);
    if (options.before) throw new RevisionMismatchError(revision, 'Cursor is no longer valid.');
    return { revision, platforms, items: items.slice(0, limit), nextBefore: null, hasMore: items.length > limit };
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000');
    db.exec('BEGIN');
    const { revision, fp, images } = computeRevision(db, dbPath, configHash, instances);

    if (options.revision && options.revision !== revision) {
      throw new RevisionMismatchError(revision);
    }

    let cursor: PaginationCursor | undefined;
    if (options.before) {
      cursor = decodeCursor(options.before, 'conv_list');
      if (!cursor || cursor.scope !== filterScope || cursor.revision !== revision || cursorDbLooksReplaced(cursor, fp)) {
        throw new RevisionMismatchError(revision, 'Conversation list cursor invalidated. Reload from the first page.');
      }
    }

    const latestEventStmt = db.prepare(`
      SELECT rowid, id, at, text, actor_ref, source, payload FROM events
      WHERE conversation_ref=? AND kind='message'
      ORDER BY at DESC, rowid DESC LIMIT 4
    `);
    const latestActionStmt = db.prepare(`
      SELECT id, created_at, kind, status, args, result, chat_action FROM actions
      WHERE conversation=?
      ORDER BY created_at DESC, rowid DESC LIMIT 4
    `);
    const eventRoomsStmt = db.prepare(`
      SELECT DISTINCT conversation_ref AS ref FROM events
      WHERE conversation_ref>=? AND conversation_ref<? AND kind='message'
    `);
    const actionRoomsStmt = db.prepare(`
      SELECT DISTINCT conversation AS ref FROM actions
      WHERE conversation>=? AND conversation<?
    `);

    const collected: ConversationListItem[] = [];
    const seenKeys = new Set<string>();

    for (const inst of instances) {
      if (platformFilter !== 'all' && platformFilter !== inst.platform) continue;
      const prefix = `${inst.platform}:${encodeURIComponent(inst.accountId)}:`;
      const upper = prefixUpperBound(prefix);

      const refs = new Set<string>();
      for (const row of eventRoomsStmt.all(prefix, upper)) {
        if (typeof row.ref === 'string') refs.add(row.ref);
      }
      for (const row of actionRoomsStmt.all(prefix, upper)) {
        if (typeof row.ref === 'string') refs.add(row.ref);
      }
      if (inst.platform === 'local' && inst.defaultRoom) {
        refs.add(conversationRef({ platform: inst.platform, accountId: inst.accountId }, 'private', inst.defaultRoom));
      }

      for (const ref of refs) {
        const parsed = parseConversationRef(ref);
        if (!parsed || parsed.platform !== inst.platform || parsed.accountId !== inst.accountId) continue;
        const matchesType =
          typeFilter === 'all'
          || (typeFilter === 'private' && parsed.type === 'private')
          || (typeFilter === 'group' && parsed.type !== 'private')
          || typeFilter === parsed.type;
        if (!matchesType) continue;

        const key = encodeConversationKey([inst.platform, inst.instanceId, inst.accountId, parsed.type, parsed.id]);
        if (seenKeys.has(key)) continue;

        const isPinned = inst.platform === 'local' && parsed.type === 'private' && parsed.id === inst.defaultRoom;

        // Pick newest event belonging to this instance (prevents cross-instance collision on shared account).
        let latestEv: Record<string, any> | undefined;
        for (const row of latestEventStmt.all(ref)) {
          if (belongsToInstance(row.source == null ? null : String(row.source), inst.instanceId)) {
            latestEv = row;
            break;
          }
        }
        // Pick newest chat-send action.
        let latestAct: Record<string, any> | undefined;
        for (const row of latestActionStmt.all(ref)) {
          if (isChatSendAction(String(row.kind), row.chat_action)) {
            latestAct = row;
            break;
          }
        }

        if (!latestEv && !latestAct && !isPinned) continue;

        const { displayName, peerRef } = resolveConversationNames(db, ref, inst, parsed.type, parsed.id, secrets);

        let lastAt: number | null = null;
        let snippet: ConversationSnippet | null = null;
        const evAt = latestEv ? Number(latestEv.at) : -1;
        const actAt = latestAct ? Number(latestAct.created_at) : -1;

        if (latestAct && actAt >= evAt) {
          lastAt = actAt;
          const args = safeParse<Record<string, any>>(latestAct.args, {});
          const result = latestAct.result ? safeParse<Record<string, any>>(latestAct.result, {}) : {};
          const rawStatus = String(latestAct.status);
          const deliveryState: ConversationSnippet['deliveryState'] =
            rawStatus === 'success' ? 'success'
            : rawStatus === 'failed' ? 'failed'
            : rawStatus === 'pending' ? 'pending' : 'unknown';
          const text = deliveryState === 'unknown'
            ? null
            : result?.redacted ? null : projectSend(inst.presentation, args, secrets).summary.slice(0, 160) || null;
          const sentImage = inst.presentation && deliveryState === 'success' && !!extractActionMessageId(result)
            && chatSendContent(inst.presentation, args).drawings.length > 0;
          snippet = {
            text,
            imageOnly: sentImage && !text,
            speakerRole: 'resident',
            speakerName: null,
            deliveryState,
            hasMedia: (Array.isArray(result?.media) && result.media.length > 0)
              || !!sentImage,
          };
        } else if (latestEv) {
          lastAt = evAt;
          const evSource = latestEv.source ? safeParse<Record<string, any>>(latestEv.source, {}) : {};
          const evPayload = latestEv.payload ? safeParse<Record<string, any>>(latestEv.payload, {}) : {};
          const isOwn = evSource.own === true;
          const actorRef = latestEv.actor_ref ? String(latestEv.actor_ref) : null;
          const isOwner = inst.platform === 'local' && !isOwn && actorRef === `local:user:${inst.defaultSenderId ?? 'owner'}`;
          const speakerRole: SpeakerRole = isOwn ? 'resident' : isOwner ? 'owner' : 'peer';
          const rawActorName = typeof evSource.actorName === 'string' && evSource.actorName.trim()
            ? evSource.actorName.trim()
            : actorRef === peerRef ? displayName
            : actorRef ? readLatestActorName(db, actorRef) : undefined;
          const content = projectContent(inst.presentation, evPayload, String(latestEv.text ?? ''), secrets);
          const attachments = inst.presentation ? chatAttachments(inst.presentation, evPayload) : [];
          const hasMedia = (Array.isArray(evPayload.images) && evPayload.images.length > 0)
            || attachments.length > 0
            || externalAttachmentDescriptors(inst.platform, evPayload).length > 0;
          snippet = {
            imageOnly: inst.presentation && chatImageOnly(inst.presentation, content.text, attachments),
            text: content.summary.slice(0, 160) || null,
            speakerRole,
            speakerName: rawActorName ? scrubText(rawActorName, secrets, 80) : null,
            deliveryState: null,
            hasMedia,
          };
        }

        if (needle) {
          const hay = [
            displayName ?? '',
            inst.platform,
            platformsMap.get(inst.platform) ?? '',
            inst.accountId,
            inst.instanceId,
            parsed.id,
            parsed.type,
          ].join('\n').toLowerCase();
          if (!hay.includes(needle)) continue;
        }

        seenKeys.add(key);
        collected.push({
          key,
          avatarUrl: roomAvatar(images, key, inst, parsed.type, parsed.id, avatarEvent(inst, parsed.type, parsed.id, latestEv)),
          fallbackName: parsed.type === 'private' && inst.presentation?.privatePeer?.showMaskedId && parsed.id.length > 4
            ? `${platformsMap.get(inst.platform)} ••••${parsed.id.slice(-4)}` : undefined,
          conversationRef: ref,
          platform: inst.platform,
          instanceId: inst.instanceId,
          accountId: inst.accountId,
          accountAlias: inst.accountId,
          accountNumber: accountNumbers.get(inst.instanceId),
          chatType: parsed.type,
          roomId: parsed.id,
          displayName,
          pinned: isPinned,
          readOnly: inst.readOnly,
          capabilities: inst.capabilities,
          lastAt,
          snippet,
        });
      }
    }

    collected.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const tDiff = (b.lastAt ?? -1) - (a.lastAt ?? -1);
      if (tDiff !== 0) return tDiff;
      return a.key.localeCompare(b.key);
    });

    // Apply cursor slicing strictly AFTER filtering & sorting.
    // Pinned items are kept ONLY on page 1 (!cursor); never repeated on page 2+.
    let sliceStart = 0;
    const eligible = collected;
    if (cursor) {
      // For conv_list, keyset-compare against (cursor.at, cursor.id) so even if the anchor room
      // receives a new live message and jumps to the top of page 1, page 2 resumes cleanly without false-409.
      const isPinnedAnchor = cursor.anchorFingerprint.startsWith('pinned:');
      const tailItems = eligible.filter(item =>
        !item.pinned && (
          isPinnedAnchor
            ? true
            : (item.lastAt ?? -1) < cursor!.at || ((item.lastAt ?? -1) === cursor!.at && item.key.localeCompare(cursor!.id) > 0)
        ),
      );
      if (tailItems.length !== cursor.prefixCountAtOrBeforeAnchor && !isPinnedAnchor) {
        // Also allow normal upward movement ONLY if strictly fewer items remain? No — shrinking tail detects delete/restore.
        throw new RevisionMismatchError(revision, 'Conversation list changed behind cursor; reload required.');
      }
      if (isPinnedAnchor && tailItems.length < cursor.prefixCountAtOrBeforeAnchor) {
        throw new RevisionMismatchError(revision, 'Conversation list changed behind cursor; reload required.');
      }
      const nextList = tailItems;
      const pageWithExtra = nextList.slice(0, limit + 1);
      const hasMore = pageWithExtra.length > limit;
      const items = pageWithExtra.slice(0, limit);
      let nextBefore: string | null = null;
      if (hasMore && items.length > 0) {
        const last = items[items.length - 1]!;
        const restCount = nextList.length - items.length;
        nextBefore = encodeCursor({
          v: 1,
          kind: 'conv_list',
          revision,
          scope: filterScope,
          at: last.lastAt ?? -1,
          id: last.key,
          dbChangeCounterAtIssue: fp.changeCounter,
          dbSizeAtIssue: fp.size,
          maxEventRowidAtIssue: fp.maxEventRowid,
          maxActionRowidAtIssue: fp.maxActionRowid,
          anchorFingerprint: convListItemFingerprint(last),
          prefixCountAtOrBeforeAnchor: restCount,
        });
      }
      return { revision, platforms, items, nextBefore, hasMore };
    }

    const pageWithExtra = eligible.slice(sliceStart, sliceStart + limit + 1);
    const hasMore = pageWithExtra.length > limit;
    const items = pageWithExtra.slice(0, limit);

    let nextBefore: string | null = null;
    if (hasMore && items.length > 0) {
      const last = items[items.length - 1]!;
      const restCount = eligible.slice(sliceStart + items.length).filter(item => !item.pinned).length;
      nextBefore = encodeCursor({
        v: 1,
        kind: 'conv_list',
        revision,
        scope: filterScope,
        at: last.lastAt ?? -1,
        id: last.key,
        dbChangeCounterAtIssue: fp.changeCounter,
        dbSizeAtIssue: fp.size,
        maxEventRowidAtIssue: fp.maxEventRowid,
        maxActionRowidAtIssue: fp.maxActionRowid,
        anchorFingerprint: last.pinned ? `pinned:${convListItemFingerprint(last)}` : convListItemFingerprint(last),
        prefixCountAtOrBeforeAnchor: restCount,
      });
    }

    return { revision, platforms, items, nextBefore, hasMore };
  } finally {
    db.close();
  }
}

function messageItemFingerprint(item: { id: string; at: number; speakerRole: string; text: string; deliveryStatus?: string | null }): string {
  return sha256Short(JSON.stringify([item.id, item.at, item.speakerRole, item.text, item.deliveryStatus ?? null]), 16);
}

export function readConversationMessagesReadOnly(
  dbPath: string,
  config: Config | undefined,
  configHash: string | undefined,
  drawingDir: string,
  rawKey: string,
  options: { limit?: number; before?: string; revision?: string; secrets?: readonly string[] },
): {
  revision: string;
  conversation: Omit<ConversationListItem, 'lastAt' | 'snippet' | 'pinned' | 'capabilities' | 'accountAlias'>;
  items: ConversationMessageItem[];
  nextBefore: string | null;
  hasMore: boolean;
} {
  const tuple = decodeConversationKey(rawKey);
  if (!tuple) throw new ConversationNotFoundError('Invalid conversation key.');
  const [platform, instanceId, accountId, chatType, roomId] = tuple;

  const instances = listConfiguredChatInstances(config);
  const inst = instances.find(
    i => i.platform === platform && i.instanceId === instanceId && i.accountId === accountId,
  );
  if (!inst) throw new ConversationNotFoundError('Conversation instance is not configured or has been disabled.');

  const chatRef = conversationRef({ platform, accountId }, chatType, roomId);
  const secrets = options.secrets ?? [];
  const limit = Math.min(Math.max(1, Math.floor(Number(options.limit) || 40)), 100);

  if (!existsSync(dbPath)) {
    const revision = sha256Short(JSON.stringify([configHash ?? '', '', 0, 0, 0, 0, instances.map(i => [i.instanceId, i.appId, i.platform, i.accountId])]), 24);
    if (options.revision && options.revision !== revision) throw new RevisionMismatchError(revision);
    if (options.before) throw new RevisionMismatchError(revision, 'Cursor is no longer valid.');
    return {
      revision,
      conversation: { key: rawKey, conversationRef: chatRef, platform, instanceId, accountId, chatType, roomId, displayName: null, readOnly: inst.readOnly },
      items: [],
      nextBefore: null,
      hasMore: false,
    };
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000');
    db.exec('BEGIN');
    const { revision, fp, images } = computeRevision(db, dbPath, configHash, instances);

    if (options.revision && options.revision !== revision) {
      throw new RevisionMismatchError(revision);
    }

    let cursor: PaginationCursor | undefined;
    if (options.before) {
      cursor = decodeCursor(options.before, 'conv_messages');
      if (!cursor || cursor.scope !== rawKey || cursor.revision !== revision || cursorDbLooksReplaced(cursor, fp)) {
        throw new RevisionMismatchError(revision, 'Conversation cursor invalidated. Reload from the latest page.');
      }
    }

    const { displayName, peerRef } = resolveConversationNames(db, chatRef, inst, chatType, roomId, secrets);
    // Per-request, strictly scoped actor-name cache (including negative cache).
    // Created and discarded within this single read snapshot; NEVER shared across requests/sessions/forgets.
    const actorNameCache = new Map<string, string | null>();
    if (peerRef) actorNameCache.set(peerRef, displayName);
    const resolveActorName = (actorRef: string): string | undefined => {
      if (actorNameCache.has(actorRef)) return actorNameCache.get(actorRef) ?? undefined;
      const found = readLatestActorName(db, actorRef);
      actorNameCache.set(actorRef, found ?? null);
      return found;
    };

    const rawEventRole = (evSource: Record<string, any>, actorRef: string | null): SpeakerRole => {
      if (evSource.own === true) return 'resident';
      if (inst.platform === 'local' && actorRef === `local:user:${inst.defaultSenderId ?? 'owner'}`) return 'owner';
      return 'peer';
    };

    const anchorEventStmt = db.prepare(`
      SELECT rowid, id, at, text, actor_ref, source, payload FROM events
      WHERE id=? AND conversation_ref=? AND kind='message'
    `);
    const anchorActionStmt = db.prepare(`
      SELECT rowid, id, created_at, kind, status, args, result, chat_action FROM actions
      WHERE id=? AND conversation=?
    `);
    const countEventsBeforeStmt = db.prepare(`
      SELECT count(*) AS n FROM events
      WHERE conversation_ref=? AND kind='message' AND at<?
    `);
    const countEventsAtOrBeforeRowidStmt = db.prepare(`
      SELECT count(*) AS n FROM events
      WHERE conversation_ref=? AND kind='message'
        AND (at<? OR (at=? AND rowid<=?))
    `);
    const countActionsAtOrBeforeAtStmt = db.prepare(`
      SELECT count(*) AS n FROM actions
      WHERE conversation=? AND created_at<=?
    `);
    const countActionsAtOrBeforeRowidStmt = db.prepare(`
      SELECT count(*) AS n FROM actions
      WHERE conversation=?
        AND (created_at<? OR (created_at=? AND rowid<=?))
    `);
    // Total order descending: (at DESC, streamRank DESC [event=1, action=0], rowid DESC).
    // Rows strictly older than or equal to anchor (at, stream, rowid):
    const prefixCountAtOrBefore = (at: number, stream: 'event' | 'action', rowid: number) =>
      stream === 'event'
        ? Number(countEventsAtOrBeforeRowidStmt.get(chatRef, at, at, rowid)?.n ?? 0)
          + Number(countActionsAtOrBeforeAtStmt.get(chatRef, at)?.n ?? 0)
        : Number(countEventsBeforeStmt.get(chatRef, at)?.n ?? 0)
          + Number(countActionsAtOrBeforeRowidStmt.get(chatRef, at, at, rowid)?.n ?? 0);

    const deliveryStatusOf = (status: string): 'success' | 'failed' | 'unknown' | 'pending' =>
      status === 'success' ? 'success' : status === 'failed' ? 'failed' : status === 'pending' ? 'pending' : 'unknown';

    if (cursor) {
      if (!cursor.anchorStream || !cursor.anchorRowid) {
        throw new RevisionMismatchError(revision, 'Conversation cursor format upgraded; reload required.');
      }
      let anchorFp: string | undefined;
      let anchorRowid: number | undefined;
      if (cursor.anchorStream === 'action') {
        const row = anchorActionStmt.get(cursor.id, chatRef) as Record<string, any> | undefined;
        if (row && isChatSendAction(String(row.kind), row.chat_action)) {
          const args = safeParse<Record<string, any>>(row.args, {});
          const result = row.result ? safeParse<Record<string, any>>(row.result, {}) : {};
          const text = result?.redacted ? '' : projectSend(inst.presentation, args, secrets).summary;
          anchorRowid = Number(row.rowid);
          anchorFp = messageItemFingerprint({
            id: String(row.id),
            at: Number(row.created_at),
            speakerRole: 'resident',
            text,
            deliveryStatus: deliveryStatusOf(String(row.status)),
          });
        }
      } else {
        const row = anchorEventStmt.get(cursor.id, chatRef) as Record<string, any> | undefined;
        if (row && belongsToInstance(row.source == null ? null : String(row.source), inst.instanceId)) {
          const evSource = row.source ? safeParse<Record<string, any>>(row.source, {}) : {};
          const actorRef = row.actor_ref ? String(row.actor_ref) : null;
          anchorRowid = Number(row.rowid);
          anchorFp = messageItemFingerprint({
            id: String(row.id),
            at: Number(row.at),
            speakerRole: rawEventRole(evSource, actorRef),
            text: projectContent(inst.presentation, safeParse(row.payload, {}), String(row.text ?? ''), secrets).summary,
            deliveryStatus: null,
          });
        }
      }
      if (!anchorFp || anchorRowid !== cursor.anchorRowid) {
        throw new RevisionMismatchError(revision, 'Conversation anchor missing; reload required.');
      }
      if (anchorFp !== cursor.anchorFingerprint) {
        throw new RevisionMismatchError(revision, 'Conversation anchor changed; reload required.');
      }
      if (prefixCountAtOrBefore(cursor.at, cursor.anchorStream, cursor.anchorRowid) !== cursor.prefixCountAtOrBeforeAnchor) {
        throw new RevisionMismatchError(revision, 'Conversation history changed before anchor; reload required.');
      }
    }

    // Bounded keyset-paginated merge of indexed events and actions (stops as soon as `limit + 1` unique items are collected).
    const gallery = new DrawingLibrary(db, readSetting<string>(db, 'galleryDirectory') ?? drawingDir);
    const ownersCache: { value?: Record<string, { messageId: string; conversation: string }> } = {};
    const voiceCache: { value?: Map<string, { id: string; conversation: string; direction: string; senderId: string; media?: { ref?: string }[] }> } = {};

    const batchSize = Math.min(Math.max(limit + 8, 32), 128);
    const evStartStmt = db.prepare(`
      SELECT rowid, id, at, text, actor_ref, source, payload FROM events
      WHERE conversation_ref=? AND kind='message'
      ORDER BY at DESC, rowid DESC LIMIT ?
    `);
    const evNextStmt = db.prepare(`
      SELECT rowid, id, at, text, actor_ref, source, payload FROM events
      WHERE conversation_ref=? AND kind='message'
        AND (at<? OR (at=? AND rowid<?))
      ORDER BY at DESC, rowid DESC LIMIT ?
    `);
    const evBeforeAtStmt = db.prepare(`
      SELECT rowid, id, at, text, actor_ref, source, payload FROM events
      WHERE conversation_ref=? AND kind='message' AND at<?
      ORDER BY at DESC, rowid DESC LIMIT ?
    `);
    const actStartStmt = db.prepare(`
      SELECT rowid, id, created_at, kind, status, args, result, chat_action FROM actions
      WHERE conversation=?
      ORDER BY created_at DESC, rowid DESC LIMIT ?
    `);
    const actNextStmt = db.prepare(`
      SELECT rowid, id, created_at, kind, status, args, result, chat_action FROM actions
      WHERE conversation=?
        AND (created_at<? OR (created_at=? AND rowid<?))
      ORDER BY created_at DESC, rowid DESC LIMIT ?
    `);
    const actAtOrBeforeAtStmt = db.prepare(`
      SELECT rowid, id, created_at, kind, status, args, result, chat_action FROM actions
      WHERE conversation=? AND created_at<=?
      ORDER BY created_at DESC, rowid DESC LIMIT ?
    `);
    // Cross-page echo check matches all adapter receipt ID fields losslessly (string + safe integer).
    const hasSentActionStmt = db.prepare(`
      SELECT kind, chat_action, result FROM actions
      WHERE status='success' AND conversation=?
        AND (
          json_extract(result,'$.message_id')=?
          OR json_extract(result,'$.id')=?
          OR json_extract(result,'$.originalResult.message_id')=?
          OR json_extract(result,'$.originalResult.id')=?
          OR json_extract(result,'$[0].message_id')=?
          OR (? IS NOT NULL AND (
            json_extract(result,'$.message_id')=?
            OR json_extract(result,'$.id')=?
            OR json_extract(result,'$.originalResult.message_id')=?
            OR json_extract(result,'$.originalResult.id')=?
            OR json_extract(result,'$[0].message_id')=?
          ))
        )
      LIMIT 16
    `);

    type RawEntry =
      | { stream: 'event'; at: number; id: string; rowid: number; row: Record<string, any> }
      | { stream: 'action'; at: number; id: string; rowid: number; row: Record<string, any> };

    let evBuf: Record<string, any>[] = [];
    let evIdx = 0;
    let evDone = false;
    let evMark: { at: number; rowid: number } | null =
      cursor?.anchorStream === 'event' && cursor.anchorRowid
        ? { at: cursor.at, rowid: cursor.anchorRowid }
        : null;

    let actBuf: Record<string, any>[] = [];
    let actIdx = 0;
    let actDone = false;
    let actMark: { at: number; rowid: number } | null =
      cursor?.anchorStream === 'action' && cursor.anchorRowid
        ? { at: cursor.at, rowid: cursor.anchorRowid }
        : null;

    const refillEvents = () => {
      if (evDone) return;
      const rows = !evMark
        ? (cursor?.anchorStream === 'action' ? evBeforeAtStmt.all(chatRef, cursor.at, batchSize) : evStartStmt.all(chatRef, batchSize))
        : evNextStmt.all(chatRef, evMark.at, evMark.at, evMark.rowid, batchSize);
      evBuf = rows as Record<string, any>[];
      evIdx = 0;
      if (evBuf.length < batchSize) evDone = true;
      if (evBuf.length > 0) {
        const tail = evBuf[evBuf.length - 1]!;
        evMark = { at: Number(tail.at), rowid: Number(tail.rowid) };
      }
    };
    const refillActions = () => {
      if (actDone) return;
      const rows = !actMark
        ? (cursor?.anchorStream === 'event' ? actAtOrBeforeAtStmt.all(chatRef, cursor.at, batchSize) : actStartStmt.all(chatRef, batchSize))
        : actNextStmt.all(chatRef, actMark.at, actMark.at, actMark.rowid, batchSize);
      actBuf = rows as Record<string, any>[];
      actIdx = 0;
      if (actBuf.length < batchSize) actDone = true;
      if (actBuf.length > 0) {
        const tail = actBuf[actBuf.length - 1]!;
        actMark = { at: Number(tail.created_at), rowid: Number(tail.rowid) };
      }
    };

    const peekEvent = (): RawEntry | null => {
      if (evIdx >= evBuf.length) refillEvents();
      const row = evBuf[evIdx];
      return row ? { stream: 'event', at: Number(row.at), id: String(row.id), rowid: Number(row.rowid), row } : null;
    };
    const peekAction = (): RawEntry | null => {
      if (actIdx >= actBuf.length) refillActions();
      const row = actBuf[actIdx];
      return row ? { stream: 'action', at: Number(row.created_at), id: String(row.id), rowid: Number(row.rowid), row } : null;
    };

    const seenSentMessageIds = new Set<string>();
    const isEchoOfSentAction = (msgId: string): boolean => {
      if (seenSentMessageIds.has(msgId)) return true;
      const numId = safeIntMessageId(msgId);
      const rows = hasSentActionStmt.all(
        chatRef,
        msgId, msgId, msgId, msgId, msgId,
        numId, numId, numId, numId, numId, numId,
      ) as Record<string, any>[];
      const found = rows.some(row => {
        if (!isChatSendAction(String(row.kind), row.chat_action)) return false;
        const result = row.result ? safeParse<Record<string, any>>(row.result, {}) : {};
        return extractActionMessageId(result) === msgId;
      });
      if (found) seenSentMessageIds.add(msgId);
      return found;
    };

    // Total order descending matching SQLite index order: (at DESC, streamRank DESC [event=1, action=0], rowid DESC).
    const isEventNewer = (e: RawEntry, a: RawEntry): boolean => {
      if (e.at !== a.at) return e.at > a.at;
      // Same timestamp: event (rank 1) precedes action (rank 0).
      return true;
    };

    const selectedEntries: RawEntry[] = [];
    while (selectedEntries.length < limit + 1) {
      const e = peekEvent();
      const a = peekAction();
      if (!e && !a) break;

      let pick: RawEntry;
      if (e && (!a || isEventNewer(e, a))) {
        pick = e;
        evIdx++;
      } else {
        pick = a!;
        actIdx++;
      }

      if (pick.stream === 'action') {
        if (!isChatSendAction(String(pick.row.kind), pick.row.chat_action)) continue;
        if (String(pick.row.status) === 'success') {
          const result = pick.row.result ? safeParse<Record<string, any>>(pick.row.result, {}) : {};
          const msgId = extractActionMessageId(result);
          if (msgId) seenSentMessageIds.add(msgId);
        }
        selectedEntries.push(pick);
      } else {
        if (!belongsToInstance(pick.row.source == null ? null : String(pick.row.source), inst.instanceId)) continue;
        const evSource = pick.row.source ? safeParse<Record<string, any>>(pick.row.source, {}) : {};
        const evPayload = pick.row.payload ? safeParse<Record<string, any>>(pick.row.payload, {}) : {};
        const msgId = typeof evSource.messageId === 'string' && evSource.messageId
          ? evSource.messageId
          : evPayload.message_id != null ? String(evPayload.message_id) : undefined;
        if (evSource.own === true && msgId && isEchoOfSentAction(msgId)) continue;
        selectedEntries.push(pick);
      }
    }

    const hasMore = selectedEntries.length > limit;
    const pageEntries = selectedEntries.slice(0, limit);

    // Project ONLY the <= limit returned items (name cache, media, quotes).
    const presentation = inst.presentation;
    function projectEvent(row: Record<string, any>, payload: Record<string, any>) {
      const content = projectContent(presentation, payload, String(row.text ?? ''), secrets,
        presentation && ((i, target) => cardPreview(images, rawKey, presentation, Number(row.rowid), String(row.id), i, target)));
      const attachments = presentation ? chatAttachments(presentation, payload) : [];
      const imageOnly = presentation && chatImageOnly(presentation, content.text, attachments);
      const media = presentation && attachments.length
        ? chatMedia(images, rawKey, presentation, Number(row.rowid), String(row.id), attachments)
        : externalAttachmentDescriptors(platform, payload);
      const quote = imageOnly
        ? { text: '', imageOnly: true, imageUrl: media[0]?.url }
        : { text: content.summary.slice(0, 120), imageUrl: content.cards[0]?.imageUrl };
      return { ...content, imageOnly, media, quote };
    }

    const pageByMessageId = new Map<string, QuotePreview & { at: number }>();
    const recordPageMessage = (msgId: string | undefined, at: number, preview: QuotePreview) => {
      if (!msgId) return;
      const existing = pageByMessageId.get(msgId);
      // Keep the latest version when the same message ID was edited.
      if (!existing || at >= existing.at) {
        pageByMessageId.set(msgId, { at, ...preview });
      }
    };

    const pageItemsWithMeta: { item: ConversationMessageItem; fp: string; replySameChat: boolean; stream: 'event' | 'action'; rowid: number }[] = [];
    for (const entry of pageEntries) {
      if (entry.stream === 'action') {
        const row = entry.row;
        const args = safeParse<Record<string, any>>(row.args, {});
        const result = row.result ? safeParse<Record<string, any>>(row.result, {}) : {};
        const msgId = extractActionMessageId(result);
        const status = String(row.status);
        const deliveryStatus = deliveryStatusOf(status);
        const content = projectSend(presentation, result?.redacted ? {} : args, secrets);
        const { text, cards, replyId } = content;
        const media = inst.platform === 'local'
          ? localOutgoingMedia(db, inst.instanceId, chatRef, inst.accountId, msgId, status, result, gallery, voiceCache)
          : inst.presentation && status === 'success' && msgId
          ? chatSendContent(inst.presentation, args).drawings.flatMap(ref => drawingPreview(gallery, ref))
          : [];
        const replyInfo = result?.redacted ? undefined : (extractReplyInfo(platform, {}, args, roomId)
          ?? (replyId ? { id: replyId, sameChat: true } : undefined));
        recordPageMessage(msgId, entry.at, { speakerName: null, text: content.summary.slice(0, 120) });
        const item: ConversationMessageItem = {
          id: entry.id,
          at: entry.at,
          speakerRole: 'resident',
          speakerRef: null,
          speakerName: null,
          text,
          ...(cards.length ? { cards } : {}),
          replyTo: replyInfo ? { id: replyInfo.id, speakerName: null, text: '' } : null,
          media,
          delivery: {
            status: deliveryStatus,
            actionId: entry.id,
            needsVerification: deliveryStatus === 'unknown',
          },
        };
        pageItemsWithMeta.push({
          item,
          fp: messageItemFingerprint({ id: item.id, at: item.at, speakerRole: item.speakerRole, text: content.summary, deliveryStatus }),
          replySameChat: replyInfo?.sameChat ?? false,
          stream: entry.stream,
          rowid: entry.rowid,
        });
      } else {
        const row = entry.row;
        const evSource = row.source ? safeParse<Record<string, any>>(row.source, {}) : {};
        const evPayload = row.payload ? safeParse<Record<string, any>>(row.payload, {}) : {};
        const msgId = typeof evSource.messageId === 'string' && evSource.messageId
          ? evSource.messageId
          : evPayload.message_id != null ? String(evPayload.message_id) : undefined;
        const actorRef = row.actor_ref ? String(row.actor_ref) : null;
        const speakerRole = rawEventRole(evSource, actorRef);
        const rawActorName = typeof evSource.actorName === 'string' && evSource.actorName.trim()
          ? evSource.actorName.trim()
          : actorRef ? resolveActorName(actorRef) : undefined;
        const speakerName = rawActorName ? scrubText(rawActorName, secrets, 80) : null;
        const content = projectEvent(row, evPayload);
        const { text, cards, replyId, imageOnly } = content;
        const media = inst.platform === 'local'
          ? localIncomingMedia(db, inst.instanceId, chatRef, msgId, evPayload, ownersCache)
          : content.media;
        const replyInfo = extractReplyInfo(inst.platform, evPayload, undefined, roomId)
          ?? (replyId ? { id: replyId, sameChat: true } : undefined);
        recordPageMessage(msgId, entry.at, { speakerName, ...content.quote });
        const item: ConversationMessageItem = {
          id: entry.id,
          at: entry.at,
          speakerRole,
          speakerRef: actorRef,
          avatarUrl: speakerRole === 'peer' ? peerAvatar(images, rawKey, inst, chatType, actorRef,
            { rowid: entry.rowid, id: entry.id, payload: evPayload }) : undefined,
          imageOnly,
          speakerName,
          text,
          ...(cards.length ? { cards } : {}),
          replyTo: replyInfo ? { id: replyInfo.id, speakerName: null, text: '' } : null,
          media,
          delivery: null,
        };
        pageItemsWithMeta.push({
          item,
          fp: messageItemFingerprint({ id: item.id, at: item.at, speakerRole: item.speakerRole, text: content.summary, deliveryStatus: null }),
          replySameChat: replyInfo?.sameChat ?? false,
          stream: entry.stream,
          rowid: entry.rowid,
        });
      }
    }

    // On-demand scoped quote resolution ONLY for messages on the returned page.
    // Skips explicit cross-chat references (`replySameChat === false`) and keeps latest edited version.
    const lookupQuoteEventStmt = db.prepare(`
      SELECT rowid, id, at, text, actor_ref, source, payload FROM events
      WHERE conversation_ref=? AND kind='message'
        AND coalesce(nullif(json_extract(source,'$.instance'),''),?)=?
        AND (
          json_extract(source,'$.messageId')=?
          OR json_extract(payload,'$.message_id')=?
          OR (? IS NOT NULL AND json_extract(payload,'$.message_id')=?)
        )
      ORDER BY at DESC, rowid DESC LIMIT 1
    `);
    const lookupQuoteActionStmt = db.prepare(`
      SELECT created_at, kind, args, result, chat_action FROM actions
      WHERE status='success' AND conversation=?
        AND (
          json_extract(result,'$.message_id')=?
          OR json_extract(result,'$.id')=?
          OR json_extract(result,'$.originalResult.message_id')=?
          OR json_extract(result,'$.originalResult.id')=?
          OR json_extract(result,'$[0].message_id')=?
          OR (? IS NOT NULL AND (
            json_extract(result,'$.message_id')=?
            OR json_extract(result,'$.id')=?
            OR json_extract(result,'$.originalResult.message_id')=?
            OR json_extract(result,'$.originalResult.id')=?
            OR json_extract(result,'$[0].message_id')=?
          ))
        )
      ORDER BY created_at DESC, rowid DESC LIMIT 8
    `);
    const quoteCache = new Map<string, QuotePreview | null>();
    const resolveQuote = (msgId: string): QuotePreview | null => {
      if (quoteCache.has(msgId)) return quoteCache.get(msgId)!;
      let best: (QuotePreview & { at: number }) | null = pageByMessageId.get(msgId) ?? null;
      const numId = safeIntMessageId(msgId);

      for (const row of lookupQuoteEventStmt.all(chatRef, instanceId, instanceId, msgId, msgId, numId, numId) as Record<string, any>[]) {
        if (!belongsToInstance(row.source == null ? null : String(row.source), inst.instanceId)) continue;
        const at = Number(row.at);
        if (best && at <= best.at) break;
        const evSource = row.source ? safeParse<Record<string, any>>(row.source, {}) : {};
        const actorRef = row.actor_ref ? String(row.actor_ref) : null;
        const rawActorName = typeof evSource.actorName === 'string' && evSource.actorName.trim()
          ? evSource.actorName.trim()
          : actorRef ? resolveActorName(actorRef) : undefined;
        best = {
          at,
          speakerName: rawActorName ? scrubText(rawActorName, secrets, 80) : null,
          ...projectEvent(row, safeParse(row.payload, {})).quote,
        };
        break;
      }

      for (const row of lookupQuoteActionStmt.all(
        chatRef,
        msgId, msgId, msgId, msgId, msgId,
        numId, numId, numId, numId, numId, numId,
      ) as Record<string, any>[]) {
        if (!isChatSendAction(String(row.kind), row.chat_action)) continue;
        const result = row.result ? safeParse<Record<string, any>>(row.result, {}) : {};
        if (extractActionMessageId(result) !== msgId) continue;
        const at = Number(row.created_at);
        if (best && at <= best.at) break;
        if (result?.redacted) break;
        const args = safeParse<Record<string, any>>(row.args, {});
        best = {
          at,
          speakerName: null,
          text: projectSend(presentation, args, secrets).summary.slice(0, 120),
        };
        break;
      }

      const resolved = best ? { speakerName: best.speakerName, text: best.text,
        imageOnly: best.imageOnly, imageUrl: best.imageUrl } : null;
      quoteCache.set(msgId, resolved);
      return resolved;
    };

    for (const entry of pageItemsWithMeta) {
      if (entry.item.replyTo && entry.replySameChat) {
        const target = resolveQuote(entry.item.replyTo.id);
        if (target) Object.assign(entry.item.replyTo, target);
      }
    }

    let nextBefore: string | null = null;
    if (hasMore && pageItemsWithMeta.length > 0) {
      const oldest = pageItemsWithMeta[pageItemsWithMeta.length - 1]!;
      nextBefore = encodeCursor({
        v: 1,
        kind: 'conv_messages',
        revision,
        scope: rawKey,
        at: oldest.item.at,
        id: oldest.item.id,
        anchorStream: oldest.stream,
        anchorRowid: oldest.rowid,
        dbChangeCounterAtIssue: fp.changeCounter,
        dbSizeAtIssue: fp.size,
        maxEventRowidAtIssue: fp.maxEventRowid,
        maxActionRowidAtIssue: fp.maxActionRowid,
        anchorFingerprint: oldest.fp,
        prefixCountAtOrBeforeAnchor: prefixCountAtOrBefore(oldest.item.at, oldest.stream, oldest.rowid),
      });
    }

    // Return oldest-to-newest within the page for direct chronological timeline rendering.
    const items: ConversationMessageItem[] = pageItemsWithMeta.reverse().map(entry => entry.item);

    return {
      revision,
      conversation: { key: rawKey, conversationRef: chatRef, platform, instanceId, accountId, chatType, roomId, displayName,
        avatarUrl: roomAvatar(images, rawKey, inst, chatType, roomId, latestAvatarEvent(db, inst, chatRef, chatType, roomId)),
        readOnly: inst.readOnly },
      items,
      nextBefore,
      hasMore,
    };
  } finally {
    db.close();
  }
}

function isChatOrSocialEventRow(row: Record<string, any>): boolean {
  const kind = String(row.kind ?? '');
  if (kind === 'message' || kind.startsWith('notice:') || kind.startsWith('request:')) return true;
  if (row.conversation_ref != null && String(row.conversation_ref) !== '') return true;
  if (row.source) {
    const src = safeParse<Record<string, any>>(row.source, {});
    if (typeof src.conversation === 'string' && src.conversation) return true;
    if (src.own === false && typeof src.actor === 'string' && src.actor) return true;
  }
  return false;
}

function isLifeWakeEventRow(row: Record<string, any>): boolean {
  if (String(row.kind ?? '') !== 'wake') return false;
  const payload = safeParse<Record<string, any>>(row.payload, {});
  return payload.wakeKind === 'life';
}

function isDrawingEventRow(row: Record<string, any>): boolean {
  const kind = String(row.kind ?? '');
  return kind === 'drawing' || kind.endsWith(':drawing');
}

function collectDrawingIdsFromValue(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 6 || value == null) return;
  if (typeof value === 'string') {
    if (drawingIdPattern.test(value)) out.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectDrawingIdsFromValue(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.drawingId === 'string' && drawingIdPattern.test(obj.drawingId)) out.add(obj.drawingId);
    for (const key of ['data', 'result', 'drawings', 'media', 'images']) {
      if (obj[key] !== undefined) collectDrawingIdsFromValue(obj[key], out, depth + 1);
    }
  }
}

function extractEventDrawingIds(row: Record<string, any>): string[] {
  const payload = safeParse<Record<string, any>>(row.payload, {});
  const ids = new Set<string>();
  collectDrawingIdsFromValue(payload, ids);
  return [...ids];
}

function extractEventInlineSources(row: Record<string, any>): string[] {
  const payload = safeParse<Record<string, any>>(row.payload, {});
  const ids = new Set<string>();
  for (const list of [payload.sources, payload.data?.sources, payload.triggerSources]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string' && item) ids.add(item);
      else if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string' && (item as { id: string }).id) {
        ids.add((item as { id: string }).id);
      }
    }
  }
  return [...ids];
}

/**
 * Single unified, memoized provenance-chain verifier for ALL entity types in `/api/life-feed`.
 *
 * Guarantees:
 * - Never treats `wakeKind='life'` alone as an autonomous root: scheduled wake events trace back
 *   through `sources` / `payload.wakeId` / `source_key` to their `w:...` row and its originating sources.
 * - Never treats a drawing completion event alone as neutral: resolves ALL underlying `drawing:...`
 *   records, inline payload sources, and `event_derivations` recursively (so both chat-commissioned
 *   drawing chains fail closed AND purely autonomous `selfReceipt` diaries pass!).
 * - Per-request memoization has NO global gallery-size cap; only per-trace cycles and depth fail closed.
 * - Indexed primary-key / `sources` / `event_derivations` lookups only (zero full-table scans).
 */
const OPENING_LIFE_WAKE_TITLES = new Set<string>([
  OPENING_LIFE_WAKES.firstStart,
  OPENING_LIFE_WAKES.switchedOn,
]);

function createAutonomousProvenanceVerifier(db: DatabaseSync, gallery: DrawingLibrary) {
  const memo = new Map<string, boolean>();
  const eventStmt = db.prepare('SELECT id, kind, source_key, status, conversation_ref, actor_ref, source, payload FROM events WHERE id=?');
  const memoryStmt = db.prepare('SELECT id, kind, active, fictional, conversations_json, scope FROM memories WHERE id=?');
  const wakeStmt = db.prepare('SELECT id, title, kind, rest, status, watch FROM wakes WHERE id=?');
  const pursuitStmt = db.prepare('SELECT id, fictional FROM pursuits WHERE id=?');
  const sourcesStmt = db.prepare('SELECT source_id FROM sources WHERE owner_id=?');
  const rawSourceCountStmt = db.prepare('SELECT count(*) AS n FROM sources WHERE owner_id=?');
  const completionsStmt = db.prepare('SELECT id, kind, source_key, status, conversation_ref, actor_ref, source, payload FROM events WHERE source_key IN (?,?,?)');
  const hasDerivations = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='event_derivations'").get());
  const derivOriginsStmt = hasDerivations ? db.prepare('SELECT origin_id FROM event_derivations WHERE derived_id=?') : undefined;
  const rawDerivCountStmt = hasDerivations ? db.prepare('SELECT count(*) AS n FROM event_derivations WHERE derived_id=?') : undefined;

  function collectTableLinks(ownerId: string, out: Set<string>): void {
    for (const row of sourcesStmt.all(ownerId)) {
      const s = String(row.source_id);
      if (s) out.add(s);
    }
    if (derivOriginsStmt) {
      for (const row of derivOriginsStmt.all(ownerId)) {
        const s = String(row.origin_id);
        if (s) out.add(s);
      }
    }
  }

  function addInlineSourceValue(value: unknown, out: Set<string>): boolean {
    for (const entry of Array.isArray(value) ? value : [value]) {
      if (typeof entry === 'string') {
        if (!entry) return false;
        out.add(entry);
        continue;
      }
      if (!entry || typeof entry !== 'object') return false;
      const obj = entry as Record<string, unknown>;
      if (obj.conversation || obj.person || obj.actor || obj.fictional) return false;
      const ids = [obj.id, obj.eventId, obj.memoryId, obj.wakeId, obj.drawingId, obj.sourceId].filter(v => v !== undefined);
      if (ids.length === 0) return false;
      for (const ref of ids) {
        if (typeof ref !== 'string' || !ref) return false;
        out.add(ref);
      }
    }
    return true;
  }

  function collectEventParents(row: Record<string, any>, selfDrawingId?: string): Set<string> | null {
    if (isChatOrSocialEventRow(row)) return null;
    if (row.actor_ref != null && String(row.actor_ref) !== '') return null;
    const kind = String(row.kind ?? '');
    const sourceKey = String(row.source_key ?? '');
    const payload = safeParse<Record<string, any>>(row.payload, {});
    if (payload.lifeOnly === false || payload.origin === 'chat') return null;
    if (Array.isArray(payload.messageRefs) && payload.messageRefs.length > 0) return null;

    const parents = new Set<string>();
    for (const block of [payload, payload.data]) {
      if (!block || typeof block !== 'object') continue;
      if (block.conversation || block.person || block.actor || block.fictional) return null;
      if (Array.isArray(block.messageRefs) && block.messageRefs.length > 0) return null;
      for (const field of ['sources', 'triggerSources']) {
        if (block[field] !== undefined && !addInlineSourceValue(block[field], parents)) return null;
      }
      for (const field of ['wakeId', 'eventId', 'memoryId', 'sourceId']) {
        if (block[field] !== undefined && !addInlineSourceValue(block[field], parents)) return null;
      }
    }

    // Wake events: never accept `wakeKind='life'` blindly when scheduled via `w:...`.
    if (kind === 'wake') {
      if (payload.wakeKind !== 'life') return null;
      if (sourceKey.startsWith('w:')) parents.add(sourceKey);
    }

    // Drawing events: always resolve underlying drawing(s) so chat-commissioned drawings fail closed
    // AND purely autonomous drawing completion events pass (fixes P2 #2 selfReceipt diaries).
    const drawingIds = extractEventDrawingIds(row);
    if (isDrawingEventRow(row) && drawingIds.length === 0) return null;
    for (const dId of drawingIds) {
      if (dId !== selfDrawingId) parents.add(dId);
    }

    collectTableLinks(String(row.id), parents);

    // A wake event with NO parents is only accepted if it is a genuine root life wake
    // (free-time / boot / opening wake, NOT a scheduled wake whose `w:...` link is missing).
    if (parents.size === 0) {
      if (kind === 'wake' && payload.wakeKind === 'life' && !payload.wakeId && !sourceKey.startsWith('w:')) {
        return parents;
      }
      if (kind.endsWith(':reading') && payload.lifeOnly === true && sourceKey.startsWith('tool:')) {
        return parents;
      }
      return null;
    }

    return parents;
  }

  function verifyNode(id: string, depth: number, visiting: Set<string>): boolean {
    if (!id || typeof id !== 'string') return false;
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    if (depth > MAX_PROVENANCE_DEPTH || visiting.has(id)) return false;

    visiting.add(id);
    let ok = false;

    try {
      if (id.startsWith('e:')) {
        const row = eventStmt.get(id) as Record<string, any> | undefined;
        if (!row) { ok = false; }
        else {
          const parents = collectEventParents(row);
          if (!parents) { ok = false; }
          else {
            ok = true;
            for (const p of parents) {
              if (!verifyNode(p, depth + 1, visiting)) { ok = false; break; }
            }
          }
        }
      } else if (id.startsWith('drawing:')) {
        const work = gallery.get(id);
        if (!work || work.id !== id || work.deletedAt != null) { ok = false; }
        else {
          const parents = new Set<string>();
          let valid = Array.isArray(work.sources) && work.sources.length > 0;
          if (valid) {
            for (const src of work.sources) {
              if (!src || typeof src.id !== 'string' || !src.id || src.conversation || src.person) {
                valid = false;
                break;
              }
              parents.add(src.id);
            }
          }
          if (valid && work.sourceIds !== undefined) {
            if (!Array.isArray(work.sourceIds)) valid = false;
            else for (const source of work.sourceIds) {
              if (typeof source !== 'string' || !source) { valid = false; break; }
              parents.add(source);
            }
          }
          if (valid && Array.isArray(work.references)) {
            for (const ref of work.references) {
              if (ref?.drawingId) parents.add(ref.drawingId);
              if (ref?.eventId) parents.add(ref.eventId);
              if (!ref?.drawingId && !ref?.eventId) {
                valid = false;
                break;
              }
            }
          }
          if (valid) {
            // Merge completion receipt event sources without cycling back into this drawing ID.
            for (const row of completionsStmt.all(id, `app:drawing:event:${id}`, `app:gallery:event:${id}`) as Record<string, any>[]) {
              const evParents = collectEventParents(row, id);
              if (!evParents) { valid = false; break; }
              for (const p of evParents) parents.add(p);
            }
          }
          if (valid) collectTableLinks(id, parents);
          if (!valid || parents.size === 0) { ok = false; }
          else {
            ok = true;
            for (const p of parents) {
              if (!verifyNode(p, depth + 1, visiting)) { ok = false; break; }
            }
          }
        }
      } else if (id.startsWith('m:')) {
        const mem = memoryStmt.get(id) as Record<string, any> | undefined;
        if (
          !mem
          || mem.active !== 1
          || mem.fictional !== 0
          || mem.kind === 'fiction'
          || String(mem.conversations_json ?? '') !== '[]'
          || (mem.scope != null && String(mem.scope) !== 'global')
        ) {
          ok = false;
        } else {
          const parents = new Set<string>();
          collectTableLinks(id, parents);
          if (parents.size === 0) { ok = false; }
          else {
            ok = true;
            for (const p of parents) {
              if (!verifyNode(p, depth + 1, visiting)) { ok = false; break; }
            }
          }
        }
      } else if (id.startsWith('w:')) {
        const wake = wakeStmt.get(id) as Record<string, any> | undefined;
        if (!wake || wake.kind !== 'life') { ok = false; }
        else {
          const watch = wake.watch ? safeParse<Record<string, any>>(wake.watch, {}) : {};
          const hasSocialWatch =
            (Array.isArray(watch?.people) && watch.people.length > 0)
            || (Array.isArray(watch?.conversations) && watch.conversations.length > 0);
          if (hasSocialWatch) { ok = false; }
          else {
            // Check raw sources/derivation row counts BEFORE any filtering or resolution so
            // dangling, empty-string, or unparseable source rows are NEVER treated as "no sources".
            const rawSourceCount = Number(rawSourceCountStmt.get(id)?.n ?? 0)
              + (rawDerivCountStmt ? Number(rawDerivCountStmt.get(id)?.n ?? 0) : 0);
            if (rawSourceCount === 0) {
              // Option A: accept only runtime-created opening life plans (no sources, non-rest, no watch, exact constant title).
              ok = wake.rest === 0
                && wake.watch === null
                && OPENING_LIFE_WAKE_TITLES.has(String(wake.title));
            } else {
              const parents = new Set<string>();
              collectTableLinks(id, parents);
              if (parents.size === 0) { ok = false; }
              else {
                ok = true;
                for (const p of parents) {
                  if (!verifyNode(p, depth + 1, visiting)) { ok = false; break; }
                }
              }
            }
          }
        }
      } else if (id.startsWith('p:')) {
        const pursuit = pursuitStmt.get(id) as Record<string, any> | undefined;
        if (!pursuit || pursuit.fictional !== 0) { ok = false; }
        else {
          const parents = new Set<string>();
          collectTableLinks(id, parents);
          if (parents.size === 0) { ok = false; }
          else {
            ok = true;
            for (const p of parents) {
              if (!verifyNode(p, depth + 1, visiting)) { ok = false; break; }
            }
          }
        }
      } else {
        ok = false;
      }
    } finally {
      visiting.delete(id);
    }

    memo.set(id, ok);
    return ok;
  }

  return {
    verifyNode: (id: string) => verifyNode(id, 0, new Set()),
    verifyDrawing: (drawingId: string) => drawingId.startsWith('drawing:') && verifyNode(drawingId, 0, new Set()),
    verifyNote: (memoryId: string) => memoryId.startsWith('m:') && verifyNode(memoryId, 0, new Set()),
    verifyWake: (wakeId: string) => wakeId.startsWith('w:') && verifyNode(wakeId, 0, new Set()),
    verifyEvent: (eventId: string) => eventId.startsWith('e:') && verifyNode(eventId, 0, new Set()),
  };
}

function lifeItemFingerprint(item: LifeFeedItem): string {
  return sha256Short(JSON.stringify([item.id, item.category, item.at, item.title]), 16);
}

export function readAutonomousLifeFeed(
  dbPath: string,
  config: Config | undefined,
  configHash: string | undefined,
  drawingDir: string,
  options: { category?: string; limit?: number; before?: string; revision?: string; secrets?: readonly string[] },
): {
  revision: string;
  items: LifeFeedItem[];
  nextBefore: string | null;
  hasMore: boolean;
  excludedSummary: { unprovenancedLegacyExcluded: boolean };
} {
  const instances = listConfiguredChatInstances(config);
  const secrets = options.secrets ?? [];
  const rawCategory = options.category?.trim().toLowerCase() || 'all';
  const validCategories = new Set(['all', 'read', 'create', 'diary', 'rest']);
  if (!validCategories.has(rawCategory)) {
    throw new Error('Invalid category. Use all, read, create, diary, or rest.');
  }
  const limit = Math.min(Math.max(1, Math.floor(Number(options.limit) || 4)), 50);

  if (!existsSync(dbPath)) {
    const revision = sha256Short(JSON.stringify([configHash ?? '', '', 0, 0, 0, 0, instances.map(i => [i.instanceId, i.appId, i.platform, i.accountId])]), 24);
    if (options.revision && options.revision !== revision) throw new RevisionMismatchError(revision);
    if (options.before) throw new RevisionMismatchError(revision, 'Cursor is no longer valid.');
    return { revision, items: [], nextBefore: null, hasMore: false, excludedSummary: { unprovenancedLegacyExcluded: true } };
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000');
    db.exec('BEGIN');
    const { revision, fp } = computeRevision(db, dbPath, configHash, instances);

    if (options.revision && options.revision !== revision) {
      throw new RevisionMismatchError(revision);
    }

    let cursor: PaginationCursor | undefined;
    if (options.before) {
      cursor = decodeCursor(options.before, 'life_feed');
      if (!cursor || cursor.scope !== rawCategory || cursor.revision !== revision || cursorDbLooksReplaced(cursor, fp)) {
        throw new RevisionMismatchError(revision, 'Life feed cursor invalidated. Reload from the latest page.');
      }
    }

    const byId = new Map<string, LifeFeedItem>();
    const add = (item: LifeFeedItem) => {
      if (rawCategory !== 'all' && item.category !== rawCategory) return;
      if (!byId.has(item.id)) byId.set(item.id, item);
    };

    const gallery = new DrawingLibrary(db, readSetting<string>(db, 'galleryDirectory') ?? drawingDir);
    const provenance = createAutonomousProvenanceVerifier(db, gallery);

    // 1. Drawings (`create`) — unified provenance-chain check BEFORE LIMIT (no global 512 memo cap!).
    if (rawCategory === 'all' || rawCategory === 'create') {
      if (gallery.exists()) {
        for (const row of db.prepare("SELECT id FROM gallery_drawings WHERE json_extract(data,'$.deletedAt') IS NULL").iterate()) {
          const id = String(row.id);
          if (!drawingIdPattern.test(id)) continue;
          if (!provenance.verifyDrawing(id)) continue;
          const work: GalleryDrawing = gallery.get(id)!;
          add({
            id,
            category: 'create',
            at: Number(work.createdAt),
            title: scrubText(work.title || 'Untitled work', secrets, 160),
            summary: null,
            sourceLabel: 'autonomous_life',
            provenance: { verified: true, triggerKinds: ['life_wake'] },
            detail: {
              recordId: id,
              text: scrubText(work.description || work.title || '', secrets, 600),
            },
            media: {
              thumbnailUrl: `/api/gallery/${encodeURIComponent(id)}/image?thumbnail=true`,
              available: gallery.available(work),
            },
          });
        }
      }
    }

    // 2. Diaries (`diary`) — active `note` memories verified through the full provenance chain.
    if (rawCategory === 'all' || rawCategory === 'diary') {
      for (const row of db.prepare("SELECT id, title, content, created_at FROM memories WHERE kind='note' AND active=1 ORDER BY created_at DESC, rowid DESC").iterate()) {
        const id = String(row.id);
        if (!provenance.verifyNote(id)) continue;
        add({
          id,
          category: 'diary',
          at: Number(row.created_at),
          title: scrubText(String(row.title || 'Diary entry'), secrets, 160),
          summary: null,
          sourceLabel: 'autonomous_life',
          provenance: { verified: true, triggerKinds: ['life_wake'] },
          detail: {
            recordId: id,
            text: scrubText(String(row.content ?? ''), secrets, 600),
          },
          media: null,
        });
      }
    }

    // 3. Rest (`rest`) — occurred autonomous rest ONLY, verified through the full provenance chain.
    if (rawCategory === 'all' || rawCategory === 'rest') {
      for (const row of db.prepare("SELECT id, title, kind, due_at, status FROM wakes WHERE rest=1 AND kind='life' AND status='done'").iterate()) {
        const wakeId = String(row.id);
        if (!provenance.verifyWake(wakeId)) continue;
        const id = `rest:${wakeId}`;
        add({
          id,
          category: 'rest',
          at: Number(row.due_at),
          title: scrubText(String(row.title || 'Rest'), secrets, 160),
          summary: null,
          sourceLabel: 'autonomous_life',
          provenance: { verified: true, triggerKinds: ['life_wake'] },
          detail: {
            recordId: wakeId,
            text: scrubText(String(row.title || ''), secrets, 300),
          },
          media: null,
        });
      }
    }

    // 4. Online reading (`read`) — align with 87b333ab ToolRuntime.record + src/webui/life/cards.ts:217+
    // Accept ONLY:
    //   (a) First successful processed page of a tool-recorded `app:*:reading` with `payload.lifeOnly === true`
    //       (offset===0, totalChars>0, non-empty title, zero chat/conflicting provenance), OR
    //   (b) Existing explicit `triggerSources` / `event_derivations` verified through the unified provenance chain.
    if (rawCategory === 'all' || rawCategory === 'read') {
      const hasDerivations = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='event_derivations'").get());
      const derivOrigins = hasDerivations ? db.prepare('SELECT origin_id FROM event_derivations WHERE derived_id=?') : undefined;
      for (const row of db.prepare(`
        SELECT id, source_key, status, at, kind, text, conversation_ref, source, payload FROM events
        WHERE kind GLOB 'app:*:*'
          AND kind NOT IN ('app:drawing:drawing', 'app:gallery:drawing')
          AND coalesce(json_extract(payload, '$.app'), '') NOT IN ('drawing', 'gallery')
      `).iterate()) {
        const id = String(row.id);
        const kind = String(row.kind);
        const sourceKey = String(row.source_key ?? '');
        const status = String(row.status ?? '');
        const rowRec = row as Record<string, any>;
        if (isChatOrSocialEventRow(rowRec)) continue;

        const payload = safeParse<Record<string, any>>(row.payload, {});
        if (payload.lifeOnly === false) continue;
        if (payload.origin === 'chat') continue;
        if (Array.isArray(payload.messageRefs) && payload.messageRefs.length > 0) continue;

        const resultObj = payload.result && typeof payload.result === 'object' && !Array.isArray(payload.result)
          ? (payload.result as Record<string, any>)
          : undefined;
        if (resultObj) {
          if (resultObj.error !== undefined && resultObj.error !== null && resultObj.error !== '') continue;
          if (resultObj.ok === false) continue;
          if (typeof resultObj.offset === 'number' && resultObj.offset > 0) continue;
        }

        // Gather explicit origins and verify EVERY origin through the unified provenance chain.
        const origins: string[] = [];
        for (const list of [payload.triggerSources, payload.sources, payload.data?.sources]) {
          if (!Array.isArray(list)) continue;
          for (const s of list) {
            if (typeof s === 'string' && s) origins.push(s);
            else if (s && typeof s === 'object' && typeof (s as { id?: unknown }).id === 'string' && (s as { id: string }).id) {
              origins.push((s as { id: string }).id);
            }
          }
        }
        if (derivOrigins) {
          for (const d of derivOrigins.all(id)) origins.push(String(d.origin_id));
        }

        if (origins.some(originId => !provenance.verifyNode(originId))) continue;

        const isVerifiedLifeOnlyReading =
          kind.endsWith(':reading')
          && status === 'processed'
          && sourceKey.startsWith('tool:')
          && payload.lifeOnly === true
          && resultObj !== undefined
          && resultObj.offset === 0
          && typeof resultObj.totalChars === 'number'
          && Number.isFinite(resultObj.totalChars)
          && resultObj.totalChars > 0
          && typeof resultObj.title === 'string'
          && resultObj.title.trim().length > 0;

        const isVerifiedLinkedReading = origins.length > 0 && provenance.verifyEvent(id);
        if (!isVerifiedLifeOnlyReading && !isVerifiedLinkedReading) continue;

        const data = resultObj ?? payload.data ?? payload;
        const rawTitle = typeof data?.title === 'string' && data.title.trim() ? data.title.trim() : kind;
        const cleanTitle = scrubText(rawTitle, secrets, 160);
        if (!cleanTitle) continue;
        add({
          id,
          category: 'read',
          at: Number(row.at),
          title: cleanTitle,
          summary: null,
          sourceLabel: 'autonomous_life',
          provenance: { verified: true, triggerKinds: ['life_wake'] },
          detail: {
            recordId: id,
            text: scrubText(rawTitle, secrets, 400),
          },
          media: null,
        });
      }
    }

    // Complete filtering + deduplication BEFORE LIMIT / cursor slicing.
    const sorted = [...byId.values()].sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));

    let sliceStart = 0;
    if (cursor) {
      const anchorIdx = sorted.findIndex(item => item.at === cursor!.at && item.id === cursor!.id);
      if (anchorIdx < 0) throw new RevisionMismatchError(revision, 'Life feed anchor missing; reload required.');
      if (lifeItemFingerprint(sorted[anchorIdx]!) !== cursor.anchorFingerprint) {
        throw new RevisionMismatchError(revision, 'Life feed anchor changed; reload required.');
      }
      const prefixCount = sorted.length - anchorIdx;
      if (prefixCount !== cursor.prefixCountAtOrBeforeAnchor) {
        throw new RevisionMismatchError(revision, 'Life feed changed before anchor; reload required.');
      }
      sliceStart = anchorIdx + 1;
    }

    const pageWithExtra = sorted.slice(sliceStart, sliceStart + limit + 1);
    const hasMore = pageWithExtra.length > limit;
    const items = pageWithExtra.slice(0, limit);

    let nextBefore: string | null = null;
    if (hasMore && items.length > 0) {
      const oldest = items[items.length - 1]!;
      const oldestIdx = sliceStart + items.length - 1;
      nextBefore = encodeCursor({
        v: 1,
        kind: 'life_feed',
        revision,
        scope: rawCategory,
        at: oldest.at,
        id: oldest.id,
        dbChangeCounterAtIssue: fp.changeCounter,
        dbSizeAtIssue: fp.size,
        maxEventRowidAtIssue: fp.maxEventRowid,
        maxActionRowidAtIssue: fp.maxActionRowid,
        anchorFingerprint: lifeItemFingerprint(oldest),
        prefixCountAtOrBeforeAnchor: sorted.length - oldestIdx,
      });
    }

    return {
      revision,
      items,
      nextBefore,
      hasMore,
      excludedSummary: { unprovenancedLegacyExcluded: true },
    };
  } finally {
    db.close();
  }
}
