import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ActionNotDispatchedError,
  DEFAULT_TIME_ZONE,
  RECORD_QUOTE_LIMIT,
  actionOperation,
  clipRecordText,
  conversationRef,
  defineApp,
  displayImageUrl,
  displayTextParts,
  eventRef,
  formatChatRecordLegend,
  parseConversationRef,
  parsePersonRef,
  permitsOperation,
  personRef,
  recordClock,
  recordDay,
  requireConversationRef,
  validateAppCatalog,
  type Action,
  type AppActionDisplayProjection,
  type AppCatalogFile,
  type AppContext,
  type AppDeclarativeViewData,
  type AppDeclarativeViewItem,
  type AppDefinition,
  type AppDisplayMessagePart,
  type AppDisplayProjector,
  type AppEvent,
  type AppEventDisplayProjection,
  type AppEventImage,
  type AppManifest,
  type ChatRecordContext,
  type ChatRecordFormatter,
  type ChatRecordPage,
  type ChatRecordSession,
  type DisplayImageUrlResolver,
  type DisplayProjector,
  type EnvironmentEvent,
  type UserChatTarget,
} from '../../src/app-sdk.js';
import manifestJson from './app.json' with { type: 'json' };
import catalogJson from './catalog.json' with { type: 'json' };

export const LOCAL_CHAT_API_VERSION = 'local-chat-v1';
export const LOCAL_CHAT_MANIFEST: AppManifest = manifestJson as AppManifest;
export const LOCAL_CHAT_FREQUENT_OPERATIONS = ['send_message', 'list_messages'];
export const LOCAL_CHAT_STALE_ACTIONS = ['send_message'];
export const LOCAL_CHAT_ENDS_THOUGHT_ACTIONS = ['send_message'];

export const MAX_MESSAGE_TEXT_LENGTH = 4000;
export const DEFAULT_LOCAL_ROOM = 'main';
export const DEFAULT_SENDER_ID = 'owner';
export const DEFAULT_SENDER_NAME = 'User';
export const DEFAULT_MAX_HISTORY = 200;

const ROOM_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const SENDER_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const DRAWING_REF_PATTERN = /^drawing:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const VOICE_REF_PATTERN = /^voice:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const UUID_FILENAME_PATTERN = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.[a-z0-9]{1,8}$/i;

export interface LocalChatSettings {
  readonly defaultRoom: string;
  readonly identityName?: string;
  readonly defaultSenderId: string;
  readonly defaultSenderName: string;
  readonly maxHistory: number;
}

export interface LocalChatMediaItem {
  readonly ref?: string;
  readonly filename?: string;
  readonly mimeType?: string;
  readonly bytes?: number;
  readonly resolved: boolean;
  /** Browser-safe same-origin route. Added only to the management view. */
  readonly url?: string;
}

type RoomType = 'private' | 'group';
interface RoomMeta {
  roomType: RoomType;
  createdAt: number;
  accountId?: string;
  title?: string;
  empty?: boolean;
}

export interface LocalChatMessage {
  readonly id: string;
  readonly roomId: string;
  /** Pre-group history has neither field and is read as a private room. */
  readonly roomType?: RoomType;
  readonly addressed?: boolean;
  readonly conversation?: string;
  readonly direction: 'incoming' | 'outgoing';
  readonly senderId: string;
  readonly senderName: string;
  readonly text: string;
  readonly at: number;
  readonly replyTo?: string;
  readonly media?: readonly LocalChatMediaItem[];
  readonly trackedInHistory?: boolean;
}

export interface LocalChatManageSendResult {
  readonly ok: true;
  readonly messageId: string;
  readonly roomId: string;
  readonly roomType: RoomType;
  readonly addressed: boolean;
  readonly conversation: string;
}

interface LocalChatViewItem extends AppDeclarativeViewItem {
  roomId: string;
  roomType: RoomType;
  direction: LocalChatMessage['direction'];
  text: string;
  addressed: boolean;
  media?: readonly LocalChatMediaItem[];
}

export interface LocalChatViewResult extends AppDeclarativeViewData {
  readonly roomId: string;
  readonly rooms: string[];
  readonly roomDetails: Array<{ roomId: string; roomType: RoomType; messageCount: number; lastAt?: number }>;
  items: LocalChatViewItem[];
}

interface EncodedMediaPayload {
  readonly ref?: string;
  readonly filename?: string;
  readonly mimeType: string;
  readonly bytes?: number;
  readonly path?: string;
}

export function loadLocalChatStaticCatalog(): AppCatalogFile {
  return validateAppCatalog(catalogJson, 'packages/local-chat/catalog.json');
}

function resolveSettings(raw: Readonly<Record<string, unknown>>): LocalChatSettings {
  const defaultRoom =
    typeof raw.defaultRoom === 'string' && ROOM_ID_PATTERN.test(raw.defaultRoom.trim())
      ? raw.defaultRoom.trim()
      : DEFAULT_LOCAL_ROOM;
  const defaultSenderId =
    typeof raw.defaultSenderId === 'string' && SENDER_ID_PATTERN.test(raw.defaultSenderId.trim())
      ? raw.defaultSenderId.trim()
      : DEFAULT_SENDER_ID;
  const defaultSenderName =
    typeof raw.defaultSenderName === 'string' && raw.defaultSenderName.trim() && raw.defaultSenderName.trim().length <= 64
      ? raw.defaultSenderName.trim()
      : DEFAULT_SENDER_NAME;
  const maxHistory =
    typeof raw.maxHistory === 'number' && Number.isSafeInteger(raw.maxHistory) && raw.maxHistory >= 1 && raw.maxHistory <= 5000
      ? raw.maxHistory
      : DEFAULT_MAX_HISTORY;
  const identityName = typeof raw.identityName === 'string' ? raw.identityName.trim() : '';
  return { defaultRoom, defaultSenderId, defaultSenderName, maxHistory, ...(identityName ? { identityName } : {}) };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseOptionalInt(value: unknown, label: string, min: number, max: number): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  let parsed: number;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    parsed = Number(value.trim());
  } else {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`);
  }
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

function inferMediaRef(filename: string | undefined, mimeType: string | undefined): string | undefined {
  if (!filename || !mimeType) return undefined;
  const match = UUID_FILENAME_PATTERN.exec(filename);
  if (!match?.[1]) return undefined;
  const lowerMime = mimeType.toLowerCase();
  if (lowerMime.startsWith('image/')) return `drawing:${match[1]}`;
  if (lowerMime.startsWith('audio/')) return `voice:${match[1]}`;
  return undefined;
}

function normalizeMediaItems(raw: unknown): LocalChatMediaItem[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new ActionNotDispatchedError('media must be an array of media references.');
  }
  if (raw.length > 10) {
    throw new ActionNotDispatchedError('At most 10 media items may be sent in one message.');
  }
  const items: LocalChatMediaItem[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (!trimmed) {
        throw new ActionNotDispatchedError('media entries must be non-empty strings or resolved media descriptors.');
      }
      if (trimmed.startsWith('base64://')) {
        const approxBytes = Math.max(0, Math.floor(((trimmed.length - 'base64://'.length) * 3) / 4));
        items.push({ mimeType: 'application/octet-stream', bytes: approxBytes, resolved: true });
        continue;
      }
      items.push({ ref: trimmed.slice(0, 500), resolved: false });
      continue;
    }
    if (isPlainObject(entry) && typeof entry.mimeType === 'string' && entry.mimeType.trim()) {
      const mimeType = entry.mimeType.trim();
      const filename = typeof entry.filename === 'string' && entry.filename.trim() ? entry.filename.trim() : undefined;
      const explicitRef = typeof entry.ref === 'string' && entry.ref.trim() ? entry.ref.trim().slice(0, 200) : undefined;
      const inferredRef = explicitRef ?? inferMediaRef(filename, mimeType);
      const bytes = typeof entry.bytes === 'number' && Number.isSafeInteger(entry.bytes) && entry.bytes >= 0 ? entry.bytes : undefined;
      items.push({
        ...(inferredRef ? { ref: inferredRef } : {}),
        ...(filename ? { filename } : {}),
        mimeType,
        ...(bytes !== undefined ? { bytes } : {}),
        resolved: true,
      });
      continue;
    }
    throw new ActionNotDispatchedError('Invalid media item in send_message.');
  }
  return items;
}

const UPLOAD_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpe?g|webp|gif)$/i;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const STAGING_TTL = 10 * 60_000;

function uploadTokens(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 4 || new Set(value).size !== value.length
    || value.some(item => typeof item !== 'string' || !UPLOAD_TOKEN.test(item))) {
    throw new Error('uploadTokens must contain at most four distinct image tokens.');
  }
  return value;
}

function imageMatches(bytes: Buffer, extension: string) {
  switch (extension) {
    case 'png': return bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    case 'jpg':
    case 'jpeg': return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case 'gif': return /^GIF8[79]a/.test(bytes.toString('latin1', 0, 6));
    case 'webp': return bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP';
    default: return false;
  }
}

function uploadDirectory(root: string, folder: '.staging' | 'uploads', create = false) {
  if (!lstatSync(dirname(root)).isDirectory() || !lstatSync(root).isDirectory()) throw new Error('Unsafe app directory.');
  const dir = join(realpathSync(root), folder);
  if (create && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() || realpathSync(dir) !== dir) throw new Error('Unsafe upload directory.');
  return dir;
}

function sweepExpiredDrafts(root: string) {
  if (!lstatSync(join(root, '.staging'), { throwIfNoEntry: false })?.isDirectory()) return;
  const staging = uploadDirectory(root, '.staging');
  const cutoff = Date.now() - STAGING_TTL;
  for (const name of readdirSync(staging)) {
    const file = join(staging, name);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    // The WebUI may have already removed the same expired draft.
    if (stat?.isFile() && stat.mtimeMs < cutoff) rmSync(file, { force: true });
  }
}

/** Both the token and the file are untrusted, including after a backup or manual move. */
function readUpload(directory: string, token: string, staged = false) {
  const extension = UPLOAD_TOKEN.exec(token)?.[1]?.toLowerCase();
  if (!extension) throw new Error('Invalid image token.');
  const file = join(directory, token);
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) throw new Error('Image token not found or expired.');
  if (!stat.isFile() || stat.nlink !== 1n || realpathSync(file) !== file) throw new Error('Unsafe image file.');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== stat.dev || opened.ino !== stat.ino
      || opened.size !== stat.size || opened.mtimeNs !== stat.mtimeNs || opened.ctimeNs !== stat.ctimeNs
      || opened.size < 0n || opened.size > BigInt(MAX_IMAGE_BYTES)
      || (staged && BigInt(Date.now()) - opened.mtimeMs > BigInt(STAGING_TTL))) throw new Error('Invalid or expired image.');
    const data = Buffer.alloc(Number(opened.size));
    for (let offset = 0; offset < data.length;) {
      const count = readSync(fd, data, offset, data.length - offset, offset);
      if (!count) throw new Error('Invalid image signature.');
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs
      || after.nlink !== 1n || !imageMatches(data, extension)) throw new Error('Invalid image signature.');
    return { data, mimeType: 'image/' + (extension === 'jpg' ? 'jpeg' : extension) };
  } finally {
    closeSync(fd);
  }
}

interface UploadOwner { conversation: string; messageId: string }

function localUploads(ctx: AppContext) {
  const prefix = 'local-upload:' + ctx.instanceId + ':';
  const tokenOf = (ref: unknown) => {
    if (typeof ref !== 'string' || !ref.startsWith(prefix)) return;
    const token = ref.slice(prefix.length);
    return UPLOAD_TOKEN.test(token) ? token : undefined;
  };
  const mediaUrl = (file: string) => '/api/apps/' + encodeURIComponent(ctx.instanceId) + '/local-chat/media/' + encodeURIComponent(file);
  const preview = (ref: string) => {
    const token = tokenOf(ref);
    return token ? mediaUrl(token) : undefined;
  };
  ctx.mediaPreviewUrl?.(preview);
  ctx.images(event => {
    if (event.kind !== 'message' || !Array.isArray(event.payload.images)) return [];
    return event.payload.images.slice(0, 4).flatMap((image, index): AppEventImage[] => {
      const token = tokenOf(image?.ref);
      if (!token) return [];
      return [{
        label: 'Image ' + index + ' from event ' + event.id,
        dedupKey: prefix + token,
        load(signal) {
          signal.throwIfAborted();
          try {
            if (ctx.history && !ctx.history.event(event.id)) return;
            return readUpload(uploadDirectory(ctx.dataDirectory, 'uploads'), token);
          } catch { return undefined; }
        },
      }];
    });
  });

  // This index outlives the bounded chat list. An evicted message can still be
  // read with view_event_image while its original Environment Event exists.
  const readOwners = () => ctx.storage.get<Record<string, UploadOwner>>('uploadOwners', {}) ?? {};
  const purge = () => {
    if (!ctx.history?.messageById) return { removed: 0 };
    const owners = readOwners();
    let changed = false;
    // Revoke previews even if the uploads directory is missing or inaccessible.
    for (const [token, owner] of Object.entries(owners)) {
      const images = ctx.history.messageById(owner.conversation, owner.messageId)?.payload.images;
      if (Array.isArray(images) && images.some(image => image?.ref === prefix + token)) continue;
      delete owners[token];
      changed = true;
    }
    if (changed) ctx.storage.set('uploadOwners', owners);

    // Scan on every retry so failed deletions remain discoverable without an owner.
    if (!lstatSync(join(ctx.dataDirectory, 'uploads'), { throwIfNoEntry: false })) return { removed: 0 };
    const directory = uploadDirectory(ctx.dataDirectory, 'uploads');
    let removed = 0;
    let firstError: unknown;
    for (const token of readdirSync(directory)) {
      if (!UPLOAD_TOKEN.test(token) || Object.hasOwn(owners, token)) continue;
      const file = join(directory, token);
      try {
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (!stat?.isFile() && !stat?.isSymbolicLink()) continue;
        unlinkSync(file);
        removed++;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') firstError ??= error;
      }
    }
    if (firstError !== undefined) throw firstError;
    return { removed };
  };
  const publish = (tokens: string[], owner: UploadOwner, send: (images: LocalChatMediaItem[]) => void) => {
    if (!tokens.length) { send([]); return []; }
    const staging = uploadDirectory(ctx.dataDirectory, '.staging');
    const uploads = uploadDirectory(ctx.dataDirectory, 'uploads', true);
    const owners = readOwners();
    const images = tokens.map(token => {
      if (owners[token] || lstatSync(join(uploads, token), { throwIfNoEntry: false })) throw new Error('Already claimed image token.');
      const { data, mimeType } = readUpload(staging, token, true);
      return { ref: prefix + token, filename: token, bytes: data.byteLength, mimeType, resolved: true };
    });
    const moved: string[] = [];
    try {
      for (const token of tokens) {
        renameSync(join(staging, token), join(uploads, token));
        moved.push(token);
        owners[token] = owner;
      }
      // Persist ownership first. A crash before publication leaves a reclaimable orphan.
      ctx.storage.set('uploadOwners', owners);
      send(images);
      return images;
    } catch (error) {
      if (!ctx.history?.messageById(owner.conversation, owner.messageId)) {
        for (const token of moved) {
          renameSync(join(uploads, token), join(staging, token));
          delete owners[token];
        }
        ctx.storage.set('uploadOwners', owners);
      }
      throw error;
    }
  };
  const forView = (item: LocalChatMediaItem): LocalChatMediaItem => {
    const ref = item.ref ?? '';
    const url = DRAWING_REF_PATTERN.test(ref) ? displayImageUrl(ref)
      : VOICE_REF_PATTERN.test(ref) ? mediaUrl(ref) : preview(ref);
    return url ? { ...item, url } : item;
  };
  return { purge, publish, forView };
}

function formatMediaBadge(item: LocalChatMediaItem): string {
  const mime = item.mimeType?.toLowerCase() ?? '';
  const ref = item.ref ?? '';
  let kind = 'media';
  if (mime.startsWith('image/') || DRAWING_REF_PATTERN.test(ref)) kind = 'image';
  else if (mime.startsWith('audio/') || VOICE_REF_PATTERN.test(ref)) kind = 'voice';
  else if (mime.startsWith('video/')) kind = 'video';
  else if (mime) kind = 'file';
  const label = item.filename ?? (ref || kind);
  return `[${kind}: ${label}]`;
}

// ============================================================================
// Display projection (WebUI activity feed & TUI)
// ============================================================================

function mediaArgToDisplayPart(item: unknown, imageUrl: DisplayImageUrlResolver): AppDisplayMessagePart {
  if (typeof item === 'string') {
    const trimmed = item.trim();
    if (DRAWING_REF_PATTERN.test(trimmed)) {
      return { kind: 'image', text: trimmed, url: imageUrl(trimmed) };
    }
    if (VOICE_REF_PATTERN.test(trimmed)) {
      return { kind: 'record', text: trimmed };
    }
    const url = imageUrl(trimmed);
    return { kind: url ? 'image' : 'attachment', text: trimmed.slice(0, 200), ...(url ? { url } : {}) };
  }
  if (isPlainObject(item)) {
    const mime = typeof item.mimeType === 'string' ? item.mimeType.toLowerCase() : '';
    const filename = typeof item.filename === 'string' ? item.filename : undefined;
    const ref = typeof item.ref === 'string' ? item.ref : inferMediaRef(filename, mime);
    const url = ref ? imageUrl(ref) : undefined;
    if (mime.startsWith('image/')) return { kind: 'image', text: filename ?? ref ?? 'image', ...(url ? { url } : {}) };
    if (mime.startsWith('audio/')) return { kind: 'record', text: filename ?? ref ?? 'voice' };
    if (mime.startsWith('video/')) return { kind: 'video', text: filename ?? ref ?? 'video' };
    return { kind: 'file', text: filename ?? ref ?? 'file' };
  }
  return { kind: 'attachment', text: 'media' };
}

function projectLocalChatEvent(event: AppEvent, imageUrl: DisplayImageUrlResolver): AppEventDisplayProjection | undefined {
  if (event.source?.platform !== 'local') return undefined;
  const payload = isPlainObject(event.payload) ? event.payload : undefined;
  const sender = event.source.actorName ?? event.source.actor;
  const sourceName = event.source.conversationName ?? (typeof payload?.roomId === 'string' ? payload.roomId : undefined);
  if (event.kind === 'message') {
    const parts: AppDisplayMessagePart[] = [];
    if (typeof payload?.replyTo === 'string' && payload.replyTo) {
      parts.push({ kind: 'reply', text: payload.replyTo.slice(0, 120) });
    }
    parts.push(...displayTextParts(event.text));
    if (Array.isArray(payload?.images)) {
      for (const image of payload.images.slice(0, 4)) parts.push(mediaArgToDisplayPart(image, imageUrl));
    }
    return {
      sender,
      sourceName,
      message: { direction: event.source.own ? 'outgoing' : 'incoming', parts },
    };
  }
  return { sender, sourceName };
}

function projectLocalChatActionParts(
  operation: string,
  args: Record<string, unknown>,
  imageUrl: DisplayImageUrlResolver = displayImageUrl,
  conversation?: string,
): AppActionDisplayProjection | undefined {
  const roomId = typeof args.room_id === 'string' && args.room_id ? args.room_id : undefined;
  const source = conversation ?? roomId;
  if (operation === 'send_message') {
    const parts: AppDisplayMessagePart[] = [];
    if (typeof args.reply_to === 'string' && args.reply_to) {
      parts.push({ kind: 'reply', text: args.reply_to.slice(0, 120) });
    }
    if (typeof args.text === 'string' && args.text) {
      parts.push({ kind: 'text', text: args.text.slice(0, 8000) });
    }
    if (Array.isArray(args.media)) {
      for (const item of args.media.slice(0, 10)) {
        parts.push(mediaArgToDisplayPart(item, imageUrl));
      }
    }
    return {
      ...(source ? { source } : {}),
      ...(parts.length ? { message: { direction: 'outgoing', parts } } : {}),
    };
  }
  return source ? { source } : undefined;
}

/** High-level SDK v3 Local Chat display projector (operation-oriented). */
export const localChatDisplay: AppDisplayProjector = {
  platform: 'local',
  event: projectLocalChatEvent,
  action: (operation, args, _result, imageUrl) => projectLocalChatActionParts(operation, args, imageUrl),
};

/** Platform-level display projector for offline/historical Local Chat records. */
export const localChatDisplayProjector: DisplayProjector = {
  platform: 'local',
  projectEvent: projectLocalChatEvent,
  projectAction(action, imageUrl) {
    if (!action.conversation?.startsWith('local:')) return undefined;
    const operation = actionOperation(action);
    return projectLocalChatActionParts(operation, action.args, imageUrl, action.conversation);
  },
};

/** Instance-scoped SDK v3 display projector preserving canonical `action.conversation`. */
export function createLocalChatDisplayProjector(instanceId: string): AppDisplayProjector {
  const prefix = `${instanceId}__`;
  return {
    platform: 'local',
    event: projectLocalChatEvent,
    projectAction(action, imageUrl) {
      if (!action.kind.startsWith(prefix)) return undefined;
      const operation = action.kind.slice(prefix.length);
      return projectLocalChatActionParts(operation, action.args, imageUrl, action.conversation);
    },
  };
}

// ============================================================================
// Chat record formatter (`read_chat_record` & observations)
// ============================================================================

type RecordItem = { at: number; event?: EnvironmentEvent; action?: Action };

function localActorId(event: EnvironmentEvent): string | undefined {
  const parsed = event.source?.actor && parsePersonRef(event.source.actor);
  if (parsed) return parsed.id;
  const payload = isPlainObject(event.payload) ? event.payload : undefined;
  return typeof payload?.senderId === 'string' && payload.senderId ? payload.senderId : undefined;
}

class LocalChatRecordSession implements ChatRecordSession {
  private names = new Map<string, string>();
  constructor(private readonly ctx: ChatRecordContext) {}

  heading(): string {
    return `Local chat room ${this.ctx.identity.id}: [${this.ctx.conversation}]`;
  }

  title(): string {
    return `Chat record of local chat room ${this.ctx.identity.id}`;
  }

  legend(page: ChatRecordPage): string {
    if (!page.lines.length) return '';
    const people = [...this.names]
      .map(([id, name]) => `${name}=${personRef('local', id)}`);
    return formatChatRecordLegend({
      conversation: this.ctx.conversation,
      people,
      timeZone: this.ctx.timeZone,
      referenceAt: page.last,
    });
  }

  private name(userId: string, hinted?: string): string {
    let existing = this.names.get(userId);
    if (existing === undefined) {
      const base = hinted || this.ctx.store.latestActorName(personRef('local', userId)) || userId;
      existing = this.ctx.observed
        ? (base !== userId ? `${base}(${userId})` : userId)
        : ([...this.names.values()].includes(base) ? `${base}(${userId})` : base);
      this.names.set(userId, existing);
    }
    return existing;
  }

  private messageIdTag(id: string | undefined): string {
    return this.ctx.observed && id ? ` [message_id ${id}]` : '';
  }

  private target(messageId: string, quote = false): string {
    const event = this.ctx.store.messageById(this.ctx.conversation, messageId);
    if (event?.source?.own) return 'my message';
    if (event) {
      const actorId = localActorId(event);
      const who = actorId ? this.name(actorId, event.source?.actorName) : (event.source?.actorName || 'someone');
      const body = quote ? event.text.replace(/\s+/g, ' ').trim() : '';
      return `${eventRef(event.id)} (${who}${body ? `: ${body.length > RECORD_QUOTE_LIMIT ? `${body.slice(0, RECORD_QUOTE_LIMIT)}…` : body}` : ''})`;
    }
    if (this.ctx.store.sentMessage(messageId, requireConversationRef(this.ctx.conversation), this.ctx.conversation)) return 'my message';
    return `message ${messageId}`;
  }

  render(events: EnvironmentEvent[], actions: Action[], today = ''): ChatRecordPage {
    const tz = this.ctx.timeZone || DEFAULT_TIME_ZONE;
    for (const event of events) {
      if (event.source?.own) continue;
      const actorId = localActorId(event);
      const label = event.source?.actorName;
      if (actorId && label && !this.names.has(actorId) && (this.ctx.observed || ![...this.names.values()].includes(label))) {
        this.names.set(actorId, this.ctx.observed ? `${label}(${actorId})` : label);
      }
    }

    const items: RecordItem[] = [
      ...events.map(event => ({ at: event.at, event })),
      ...actions.map(action => ({ at: action.createdAt, action })),
    ].sort((a, b) => a.at - b.at);

    const lines: string[] = [];
    const sources: string[][] = [];
    let date = today;
    for (const item of items) {
      const source = item.event?.id ?? item.action!.id;
      if (recordDay(item.at, tz) !== date) {
        date = recordDay(item.at, tz);
        sources.push([]);
        lines.push(`— ${date} —`);
      }
      sources.push([source]);
      lines.push(`${recordClock(item.at, tz)} ${this.line(item)}`);
    }

    const times = [...events.map(event => event.at), ...actions.map(action => action.createdAt)];
    return { lines, sources, last: times.length ? Math.max(...times) : undefined };
  }

  private line(item: RecordItem): string {
    if (item.action) return this.actionLine(item.action);
    const event = item.event!;
    const ref = eventRef(event.id);
    const actorId = localActorId(event);
    const who = event.source?.own
      ? 'me'
      : actorId
        ? this.name(actorId, event.source?.actorName)
        : (event.source?.actorName || 'someone');
    if (event.kind === 'message') {
      const payload = isPlainObject(event.payload) ? event.payload : undefined;
      const id = event.source?.messageId ?? (typeof payload?.messageId === 'string' ? payload.messageId : undefined);
      const images = Array.isArray(payload?.images) ? payload.images.map((_, i) => `[image ${i}]`) : [];
      const addressed = event.source?.conversationType === 'group' && event.source.addressed ? '[addressed to you] ' : '';
      return `${ref}${this.messageIdTag(id)} ${who}: ${addressed}${[clipRecordText(event.text, ref, this.ctx.observed?.limit), ...images].filter(Boolean).join(' ')}`;
    }
    return `${ref} [${event.kind}] ${who}: ${clipRecordText(event.text, ref, this.ctx.observed?.limit)}`;
  }

  private formatActionMediaList(media: unknown): string[] {
    if (!Array.isArray(media) || !media.length) return [];
    return media.slice(0, 10).map(entry => {
      if (typeof entry === 'string') {
        if (DRAWING_REF_PATTERN.test(entry)) return `[image: ${entry}]`;
        if (VOICE_REF_PATTERN.test(entry)) return `[voice: ${entry}]`;
        return `[media: ${entry.slice(0, 80)}]`;
      }
      if (isPlainObject(entry)) {
        const mime = typeof entry.mimeType === 'string' ? entry.mimeType.toLowerCase() : '';
        const name = typeof entry.filename === 'string' ? entry.filename : (typeof entry.ref === 'string' ? entry.ref : 'attachment');
        if (mime.startsWith('image/')) return `[image: ${name}]`;
        if (mime.startsWith('audio/')) return `[voice: ${name}]`;
        if (mime.startsWith('video/')) return `[video: ${name}]`;
        return `[file: ${name}]`;
      }
      return '[media]';
    });
  }

  private actionLine(action: Action): string {
    const caption = this.ctx.actionCaption?.(action);
    if (caption !== undefined) return caption;
    const args = action.args;
    const kind = actionOperation(action);
    if (kind === 'send_message') {
      const reply = typeof args.reply_to === 'string' && args.reply_to
        ? `[reply to ${this.target(args.reply_to, true)}] `
        : '';
      const parts: string[] = [];
      if (typeof args.text === 'string' && args.text.trim()) {
        parts.push(clipRecordText(args.text));
      }
      parts.push(...this.formatActionMediaList(args.media));
      return `me: ${reply}${parts.join(' ') || '[message]'}`;
    }
    // Render cross-app capability / share actions targeting this local room cleanly.
    if (kind.startsWith('cap:') || kind.startsWith('app:')) {
      const parts: string[] = [];
      if (typeof args.text === 'string' && args.text.trim()) parts.push(clipRecordText(args.text));
      else if (typeof args.caption === 'string' && args.caption.trim()) parts.push(clipRecordText(args.caption));
      if (typeof args.url === 'string' && args.url.trim()) parts.push(args.url.trim());
      if (typeof args.voiceId === 'string' && args.voiceId.trim()) parts.push(`[voice: ${args.voiceId.trim()}]`);
      else if (typeof args.mediaRef === 'string' && args.mediaRef.trim()) {
        parts.push(...this.formatActionMediaList([args.mediaRef.trim()]));
      }
      if (parts.length) return `me: ${parts.join(' ')}`;
    }
    return `me used ${kind}`;
  }
}

export const localChatRecordFormatter: ChatRecordFormatter = {
  platform: 'local',
  create: context => new LocalChatRecordSession(context),
};

// ============================================================================
// App definition
// ============================================================================

export function createLocalChatApp(): AppDefinition {
  return defineApp({
    ...LOCAL_CHAT_MANIFEST,
    apiVersion: 3,
    setup(ctx: AppContext) {
      const account = ctx.account;
      if (!account || account.platform !== 'local' || !account.accountId) {
        throw new Error(`Local Chat app instance "${ctx.instanceId}" requires a bound local accountId.`);
      }
      const accountId = account.accountId;
      const settings = resolveSettings(ctx.settings);
      const staticCatalog = loadLocalChatStaticCatalog();
      const residentName = settings.identityName ?? 'Digital Life';
      const mentionName = residentName;

      const uploads = localUploads(ctx);
      ctx.manage?.('purge_orphan_uploads', uploads.purge);
      const pendingOutgoingIds = new Set<string>();
      let hasRealHistory = false;

      const readRawMessages = (): LocalChatMessage[] => {
        const stored = ctx.storage.get<LocalChatMessage[]>('messages', []);
        return Array.isArray(stored) ? stored : [];
      };

      const messageConversation = (msg: LocalChatMessage): string =>
        typeof msg.conversation === 'string' && msg.conversation
          ? msg.conversation
          : conversationRef(account, msg.roomType ?? 'private', msg.roomId);

      // A room keeps its type across reloads, forgets and maxHistory eviction. Map also
      // allows regular IDs such as "constructor" without consulting Object.prototype.
      const roomsMeta = new Map(Object.entries(ctx.storage.get<Record<string, RoomMeta>>('roomsMeta', {}) ?? {}));
      const saveRooms = () => ctx.storage.set('roomsMeta', Object.fromEntries(roomsMeta));
      const rememberRoom = (roomId: string, roomType: RoomType, createdAt: number) => {
        if (roomsMeta.has(roomId)) return;
        roomsMeta.set(roomId, { roomType, createdAt });
        saveRooms();
      };
      const roomTitle = (roomId: string) => {
        const room = roomsMeta.get(roomId);
        return room?.accountId === accountId ? room.title : undefined;
      };
      const resolveRoomType = (roomId: string, requested?: unknown): RoomType => {
        const known = roomsMeta.get(roomId)?.roomType;
        if (requested !== undefined && requested !== 'private' && requested !== 'group') {
          throw new ActionNotDispatchedError('roomType must be private or group.');
        }
        if (known && requested && known !== requested) {
          throw new ActionNotDispatchedError(`roomType conflict: "${roomId}" is already a ${known} room.`);
        }
        return known ?? requested ?? 'private';
      };
      for (const msg of readRawMessages()) {
        if (!roomsMeta.has(msg.roomId)) roomsMeta.set(msg.roomId, { roomType: msg.roomType ?? 'private', createdAt: msg.at });
      }
      resolveRoomType(settings.defaultRoom, 'private');
      if (!roomsMeta.has(settings.defaultRoom)) roomsMeta.set(settings.defaultRoom, { roomType: 'private', createdAt: Date.now() });

      const hasHistoryEntry = (msg: LocalChatMessage, conversation: string): boolean | undefined => {
        const history = ctx.history;
        if (!history) return undefined;
        if (msg.direction === 'incoming') {
          if (typeof history.messageById !== 'function') return undefined;
          const exists = history.messageById(conversation, msg.id) !== undefined;
          if (exists) hasRealHistory = true;
          return exists;
        }
        if (typeof history.hasSentMessage !== 'function') return undefined;
        const exists = history.hasSentMessage(msg.id, conversation);
        if (exists) hasRealHistory = true;
        return exists;
      };

      // Reconcile cached messages against canonical Store history so forgotten/redacted records
      // are removed from responses and physically erased from ctx.storage (ADR-0003).
      // Until ctx.history confirms real backing state (via a hit, action event, or forget notice),
      // untracked entries are retained so isolated unit-test stubs with an empty history still work.
      const readMessages = (persist = true): LocalChatMessage[] => {
        const stored = readRawMessages();
        if (stored.length === 0 || !ctx.history) return stored;
        // Probe all entries first so a confirmed row later in the list flips hasRealHistory
        // before deciding whether earlier legacy untracked rows are missing/forgotten.
        const checked = stored.map(msg => {
          const conversation = messageConversation(msg);
          return { msg, conversation, exists: hasHistoryEntry(msg, conversation) };
        });
        let changed = false;
        const kept: LocalChatMessage[] = [];
        for (const { msg, conversation, exists } of checked) {
          if (msg.trackedInHistory === true) {
            if (exists === false) {
              pendingOutgoingIds.delete(msg.id);
              changed = true;
              continue;
            }
            if (msg.conversation !== conversation) {
              kept.push({ ...msg, conversation });
              changed = true;
            } else {
              kept.push(msg);
            }
            continue;
          }
          if (exists === true) {
            pendingOutgoingIds.delete(msg.id);
            kept.push({ ...msg, conversation, trackedInHistory: true });
            changed = true;
          } else if (exists === false && !pendingOutgoingIds.has(msg.id) && hasRealHistory) {
            changed = true;
          } else {
            kept.push(msg);
          }
        }
        if (persist && changed) {
          ctx.storage.set('messages', kept);
        }
        return kept;
      };

      const markOutgoingTracked = (messageId: string): void => {
        hasRealHistory = true;
        if (!pendingOutgoingIds.delete(messageId) || ctx.signal.aborted) return;
        let stored: LocalChatMessage[];
        try {
          stored = readRawMessages();
        } catch {
          return;
        }
        let changed = false;
        const next = stored.map(msg => {
          if (msg.direction !== 'outgoing' || msg.id !== messageId || msg.trackedInHistory === true) {
            return msg;
          }
          changed = true;
          return { ...msg, conversation: messageConversation(msg), trackedInHistory: true };
        });
        if (changed) {
          try {
            ctx.storage.set('messages', next);
          } catch {
            // Instance stopped or not yet active; lazy reconciliation on the next read will promote it.
          }
        }
      };

      const scheduleOutgoingTrackConfirm = (messageId: string, attempt = 0): void => {
        if (!pendingOutgoingIds.has(messageId) || ctx.signal.aborted || attempt >= 8) {
          pendingOutgoingIds.delete(messageId);
          return;
        }
        queueMicrotask(() => {
          if (!pendingOutgoingIds.has(messageId) || ctx.signal.aborted) {
            pendingOutgoingIds.delete(messageId);
            return;
          }
          try {
            if (ctx.history?.hasSentMessage?.(messageId)) {
              markOutgoingTracked(messageId);
              return;
            }
          } catch {
            pendingOutgoingIds.delete(messageId);
            return;
          }
          scheduleOutgoingTrackConfirm(messageId, attempt + 1);
        });
      };

      ctx.history?.subscribeActions?.(action => {
        if (action.status !== 'success' || !isPlainObject(action.result)) return;
        hasRealHistory = true;
        const rawId = action.result.message_id ?? action.result.id;
        if (typeof rawId === 'string' && pendingOutgoingIds.has(rawId)) {
          markOutgoingTracked(rawId);
        }
      });

      const offForgotten = ctx.history?.subscribeForgotten?.(() => {
        if (ctx.signal.aborted) return;
        hasRealHistory = true;
        readMessages(true);
        uploads.purge();
      });

      ctx.onStart?.(() => {
        sweepExpiredDrafts(ctx.dataDirectory);
        saveRooms();
        readMessages();
        uploads.purge();
      });
      ctx.every(60_000, () => sweepExpiredDrafts(ctx.dataDirectory), 'Expire staged images');

      ctx.onDispose?.(() => {
        offForgotten?.();
        pendingOutgoingIds.clear();
      });

      const appendMessage = (message: LocalChatMessage): void => {
        rememberRoom(message.roomId, message.roomType ?? 'private', message.at);
        // The conversation directory now has an event or a send receipt.
        const room = roomsMeta.get(message.roomId);
        if (room?.empty && room.accountId === accountId) {
          delete room.empty;
          saveRooms();
        }
        const current = readMessages(false);
        const next = [...current, message];
        const trimmed = next.length > settings.maxHistory ? next.slice(next.length - settings.maxHistory) : next;
        ctx.storage.set('messages', trimmed);
      };

      const resolveRoomIdForTool = (raw: unknown): string => {
        if (raw === undefined) return settings.defaultRoom;
        if (typeof raw !== 'string' || !ROOM_ID_PATTERN.test(raw.trim())) {
          throw new ActionNotDispatchedError('room_id must match /^[a-zA-Z0-9_-]{1,64}$/.');
        }
        return raw.trim();
      };

      ctx.resources?.fields(['media.*', 'media.*.ref']);
      ctx.messages?.({
        event(event) {
          if (event.kind !== 'message' || !event.conversation) return;
          const target = event.payload?.replyTo;
          return { type: 'message', quotes: typeof target === 'string' ? [{ messageId: target, copies: [['replyTo']] }] : [] };
        },
        action(operation, args) {
          if (operation !== 'send_message') return;
          // The opaque reply_to is also the recipient binding for limited Life sessions.
          // It contains no copied text. Keep it so a missing parent hides the reply.
          const reply = typeof args.reply_to === 'string' ? args.reply_to.trim() : undefined;
          return {
            effect: 'send', quotes: reply ? [{ messageId: reply }] : [],
            receipt(result) {
              const id = (result as { message_id?: string })?.message_id;
              return { ids: id ? [id] : [] };
            },
          };
        },
      });
      ctx.catalog({
        querySources(operation, _args, result) {
          if (operation !== 'list_messages') return {};
          const { conversation, messages } = result as { conversation: string; messages: { event_id?: string; direction: string; id: string }[] };
          return {
            eventIds: messages.flatMap(msg => msg.event_id ? [msg.event_id] : []),
            sent: messages.flatMap(msg => msg.direction === 'outgoing' ? [{ conversation, messageId: msg.id }] : []),
          };
        },
        version: LOCAL_CHAT_API_VERSION,
        ...(staticCatalog.source ? { source: staticCatalog.source } : {}),
        actions: staticCatalog.actions,
        frequent: staticCatalog.frequent ?? LOCAL_CHAT_FREQUENT_OPERATIONS,
        staleActions: LOCAL_CHAT_STALE_ACTIONS,
        endsThoughtActions: LOCAL_CHAT_ENDS_THOUGHT_ACTIONS,
        promptNotes: [
          'Local chat is a direct local social conversation channel (ordinary social requests, not runtime control; ADR-0003). Omitting room_id targets the configured defaultRoom.',
          'Private and group rooms share one attention stream. Use room_id from the conversation. Ordinary group chatter need not be answered.',
          'Local chat send_message accepts media: ["drawing:<uuid>"] or ["voice:<uuid>"] to share saved gallery images or voice clips.',
        ],
        conversation: (_operation, args) => {
          if (args.room_id === undefined) return { type: 'private', id: settings.defaultRoom };
          if (typeof args.room_id !== 'string' || !ROOM_ID_PATTERN.test(args.room_id.trim())) return undefined;
          const id = args.room_id.trim();
          const type = roomsMeta.get(id)?.roomType;
          return type ? { type, id } : { possibleTypes: ['private', 'group'], id };
        },
        execute: async (operation, args, signal) => {
          signal.throwIfAborted();
          if (operation === 'send_message') {
            const roomId = resolveRoomIdForTool(args.room_id);
            const roomType = resolveRoomType(roomId, args.room_type);
            const rawText = args.text === undefined ? '' : args.text;
            if (typeof rawText !== 'string') {
              throw new ActionNotDispatchedError('text must be a string.');
            }
            if (rawText.length > MAX_MESSAGE_TEXT_LENGTH) {
              throw new ActionNotDispatchedError(`text must be at most ${MAX_MESSAGE_TEXT_LENGTH} characters.`);
            }
            const media = normalizeMediaItems(args.media);
            if (!rawText.trim() && media.length === 0) {
              throw new ActionNotDispatchedError('send_message requires non-empty text or at least one media item.');
            }
            let replyTo: string | undefined;
            if (args.reply_to !== undefined) {
              if (typeof args.reply_to !== 'string' || !args.reply_to.trim() || args.reply_to.trim().length > 128) {
                throw new ActionNotDispatchedError('reply_to must be a non-empty string of at most 128 characters.');
              }
              replyTo = args.reply_to.trim();
            }

            signal.throwIfAborted();
            const messageId = `lmsg_${randomUUID()}`;
            const at = Date.now();
            const conversation = conversationRef(account, roomType, roomId);
            const entry: LocalChatMessage = {
              id: messageId,
              roomId,
              roomType,
              addressed: false,
              conversation,
              direction: 'outgoing',
              senderId: accountId,
              senderName: residentName,
              text: rawText,
              at,
              ...(replyTo ? { replyTo } : {}),
              ...(media.length ? { media } : {}),
            };
            appendMessage(entry);
            if (typeof ctx.history?.hasSentMessage === 'function') {
              pendingOutgoingIds.add(messageId);
              scheduleOutgoingTrackConfirm(messageId);
            }
            return {
              ok: true,
              id: messageId,
              message_id: messageId,
              room_id: roomId,
              room_type: roomType,
              conversation,
              at,
              ...(replyTo ? { reply_to: replyTo } : {}),
              ...(media.length ? { media } : {}),
            };
          }

          if (operation === 'list_messages') {
            const roomId = resolveRoomIdForTool(args.room_id);
            const roomType = resolveRoomType(roomId, args.room_type);
            const limit = args.limit === undefined ? 50 : args.limit;
            if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
              throw new ActionNotDispatchedError('limit must be an integer between 1 and 200.');
            }
            const conversation = conversationRef(account, roomType, roomId);
            const all = readMessages().filter(item => item.roomId === roomId);
            const slice = all.slice(-limit);
            return {
              room_id: roomId,
              room_type: roomType,
              conversation,
              total: all.length,
              messages: slice.map(msg => {
                const canonicalEvent = msg.direction === 'incoming'
                  ? ctx.history?.messageById?.(conversation, msg.id)
                  : undefined;
                return {
                  id: msg.id,
                  ...(canonicalEvent ? { event_id: canonicalEvent.id } : {}),
                  room_id: msg.roomId,
                  room_type: msg.roomType ?? 'private',
                  addressed: msg.addressed ?? (msg.direction === 'incoming'),
                  direction: msg.direction,
                  sender_id: msg.senderId,
                  sender_name: msg.senderName,
                  text: msg.text,
                  at: msg.at,
                  created_at: new Date(msg.at).toISOString(),
                  ...(msg.replyTo ? { reply_to: msg.replyTo } : {}),
                  ...(msg.media?.length ? { media: msg.media } : {}),
                };
              }),
            };
          }

          throw new ActionNotDispatchedError(`Unknown Local Chat operation "${operation}".`);
        },
      });

      ctx.encodeMedia(media => {
        const encoded: EncodedMediaPayload = {
          ...(media.ref ? { ref: media.ref } : {}),
          mimeType: media.mimeType,
          bytes: media.data.byteLength,
          ...(media.filename ? { filename: media.filename } : {}),
          ...(media.path ? { path: media.path } : {}),
        };
        return encoded;
      });

      const resolveCapabilityTarget = (
        args: Record<string, unknown>,
      ): { roomId: string; chatTarget: UserChatTarget } | undefined => {
        if (args.conversation !== undefined) {
          if (typeof args.conversation !== 'string' || !args.conversation.trim()) return undefined;
          const parsed = parseConversationRef(args.conversation.trim());
          if (
            !parsed
            || parsed.platform !== 'local'
            || parsed.accountId !== accountId
            || (parsed.type !== 'private' && parsed.type !== 'group')
            || !ROOM_ID_PATTERN.test(parsed.id)
          ) {
            return undefined;
          }
          return {
            roomId: parsed.id,
            chatTarget: { instance: ctx.instanceId, type: parsed.type, id: parsed.id },
          };
        }
        if (args.room_id !== undefined) {
          if (typeof args.room_id !== 'string' || !ROOM_ID_PATTERN.test(args.room_id.trim())) return undefined;
          const roomId = args.room_id.trim();
          return {
            roomId,
            chatTarget: { instance: ctx.instanceId, type: resolveRoomType(roomId), id: roomId },
          };
        }
        return {
          roomId: settings.defaultRoom,
          chatTarget: { instance: ctx.instanceId, type: 'private', id: settings.defaultRoom },
        };
      };

      const capabilityRoom = (args: Record<string, unknown>) => {
        const resolved = resolveCapabilityTarget(args);
        if (!resolved) {
          throw new ActionNotDispatchedError(
            'Local Chat messaging capability requires a matching local conversation ref (local:<accountId>:<private|group>:<roomId>) or a valid room_id.',
          );
        }
        const roomType = resolveRoomType(resolved.roomId, resolved.chatTarget.type);
        return { room_id: resolved.roomId, room_type: roomType };
      };

      const canSendMessage = (perms: AppContext['permissions']) => permitsOperation(perms, 'send_message');

      ctx.capability?.('messaging.sendText', {
        description: 'Send a text message to a Local Chat room.',
        allowed: canSendMessage,
        chatTarget: args => resolveCapabilityTarget(args)?.chatTarget,
        execute: async (args, capCall) => {
          const room = capabilityRoom(args);
          const text = typeof args.text === 'string' && args.text.trim() ? args.text : undefined;
          if (!text) throw new ActionNotDispatchedError('messaging.sendText requires a non-empty text string.');
          return capCall.dispatch('send_message', { ...room, text });
        },
      });

      ctx.capability?.('messaging.sendLink', {
        description: 'Send a link (with optional title or text) to a Local Chat room.',
        allowed: canSendMessage,
        chatTarget: args => resolveCapabilityTarget(args)?.chatTarget,
        execute: async (args, capCall) => {
          const room = capabilityRoom(args);
          const explicitText = typeof args.text === 'string' && args.text.trim() ? args.text : undefined;
          const url = typeof args.url === 'string' && args.url.trim() ? args.url.trim() : undefined;
          const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
          const text = explicitText ?? (url ? (title ? `${title}\n${url}` : url) : undefined);
          if (!text) throw new ActionNotDispatchedError('messaging.sendLink requires url or text.');
          return capCall.dispatch('send_message', { ...room, text });
        },
      });

      ctx.capability?.('messaging.sendMedia', {
        description: 'Send a media reference (with optional caption) to a Local Chat room.',
        allowed: canSendMessage,
        chatTarget: args => resolveCapabilityTarget(args)?.chatTarget,
        execute: async (args, capCall) => {
          const room = capabilityRoom(args);
          const mediaRef = typeof args.mediaRef === 'string' && args.mediaRef.trim() ? args.mediaRef.trim() : undefined;
          if (!mediaRef) throw new ActionNotDispatchedError('messaging.sendMedia requires a non-empty mediaRef.');
          const caption = typeof args.caption === 'string' && args.caption.trim() ? args.caption : undefined;
          return capCall.dispatch('send_message', {
            ...room,
            text: caption ?? '',
            media: [mediaRef],
          });
        },
      });

      ctx.capability?.('messaging.sendVoice', {
        description: 'Send a voice clip reference (with optional caption) to a Local Chat room.',
        allowed: canSendMessage,
        chatTarget: args => resolveCapabilityTarget(args)?.chatTarget,
        execute: async (args, capCall) => {
          const room = capabilityRoom(args);
          const mediaRef = typeof args.mediaRef === 'string' && args.mediaRef.trim() ? args.mediaRef.trim() : undefined;
          if (!mediaRef) throw new ActionNotDispatchedError('messaging.sendVoice requires a non-empty mediaRef.');
          const caption = typeof args.caption === 'string' && args.caption.trim() ? args.caption : undefined;
          return capCall.dispatch('send_message', {
            ...room,
            text: caption ?? '',
            media: [mediaRef],
          });
        },
      });

      // Opening a group does not publish a message or wake the resident.
      ctx.manage?.('create_group', (args: Record<string, unknown>) => {
        const title = typeof args?.title === 'string' ? args.title.trim() : '';
        if (!title || title.length > 64 || /[\x00-\x1f]/.test(title)) throw new Error('Invalid group name.');
        const roomId = 'group_' + randomUUID();
        roomsMeta.set(roomId, { roomType: 'group', accountId, title, createdAt: Date.now(), empty: true });
        try { saveRooms(); } catch (error) { roomsMeta.delete(roomId); throw error; }
        return { roomId };
      });

      // Operator-only incoming social message bridge (strictly an ordinary social request, NOT runtime control; ADR-0003).
      ctx.manage?.('send', (args: Record<string, unknown> = {}): LocalChatManageSendResult => {
        if (!isPlainObject(args)) {
          throw new Error('Local Chat send arguments must be a JSON object.');
        }
        const tokens = uploadTokens(args.uploadTokens);
        const text = args.text === undefined ? '' : args.text;
        if (typeof text !== 'string') throw new Error('text must be a string.');
        if (text.length > MAX_MESSAGE_TEXT_LENGTH) {
          throw new Error(`text must be at most ${MAX_MESSAGE_TEXT_LENGTH} characters.`);
        }
        const trimmedText = text.trim();
        if (!trimmedText && !tokens.length) {
          throw new Error('text must be a non-empty string.');
        }

        let roomId = settings.defaultRoom;
        if (args.roomId !== undefined && !(typeof args.roomId === 'string' && !args.roomId.trim())) {
          if (typeof args.roomId !== 'string' || !ROOM_ID_PATTERN.test(args.roomId.trim())) {
            throw new Error('roomId must match /^[a-zA-Z0-9_-]{1,64}$/.');
          }
          roomId = args.roomId.trim();
        }

        const roomType = resolveRoomType(roomId, args.roomType);
        if (args.addressed !== undefined && typeof args.addressed !== 'boolean') {
          throw new Error('addressed must be a boolean.');
        }
        const addressed = roomType === 'private' || args.addressed === true || trimmedText.includes(`@${mentionName}`);

        let senderId = settings.defaultSenderId;
        if (args.senderId !== undefined && !(typeof args.senderId === 'string' && !args.senderId.trim())) {
          if (typeof args.senderId !== 'string' || !SENDER_ID_PATTERN.test(args.senderId.trim())) {
            throw new Error('senderId must match /^[a-zA-Z0-9_-]{1,64}$/.');
          }
          senderId = args.senderId.trim();
        }

        let senderName = settings.defaultSenderName;
        if (args.senderName !== undefined && !(typeof args.senderName === 'string' && !args.senderName.trim())) {
          if (typeof args.senderName !== 'string' || args.senderName.trim().length > 64) {
            throw new Error('senderName must be a non-empty string of at most 64 characters.');
          }
          senderName = args.senderName.trim();
        }

        const messageId = `lmsg_${randomUUID()}`;
        const at = Date.now();
        const conversation = conversationRef(account, roomType, roomId);

        const media = uploads.publish(tokens, { conversation, messageId }, images => {
          rememberRoom(roomId, roomType, at);
          ctx.publish({
            key: `msg:${messageId}`,
            kind: 'message',
            at,
            text: trimmedText,
            payload: {
              roomId,
              roomType,
              addressed,
              messageId,
              senderId,
              senderName,
              text: trimmedText,
              direction: 'incoming',
              ...(images.length ? { images } : {}),
            },
            conversation: { type: roomType, id: roomId },
            conversationName: roomTitle(roomId) ?? roomId,
            actor: senderId,
            actorName: senderName,
            messageId,
            own: false,
            addressed,
            attention: 'normal',
          });
        });

        const trackedInHistory = Boolean(ctx.history?.messageById?.(conversation, messageId));
        if (trackedInHistory) hasRealHistory = true;
        appendMessage({
          id: messageId,
          roomId,
          roomType,
          addressed,
          conversation,
          direction: 'incoming',
          senderId,
          senderName,
          text: trimmedText,
          at,
          ...(media.length ? { media } : {}),
          ...(trackedInHistory ? { trackedInHistory: true } : {}),
        });

        return { ok: true, messageId, roomId, roomType, addressed, conversation };
      });

      // Read-only declarative WebUI view handler (ADR-0020).
      ctx.manage?.('view', (args: Record<string, unknown> = {}): LocalChatViewResult => {
        if (!isPlainObject(args)) {
          throw new Error('Local Chat view arguments must be a JSON object.');
        }

        let roomId = settings.defaultRoom;
        if (args.roomId !== undefined && !(typeof args.roomId === 'string' && !args.roomId.trim())) {
          if (typeof args.roomId !== 'string') {
            throw new Error('roomId must be a string.');
          }
          const candidate = args.roomId.trim();
          if (candidate !== '*' && !ROOM_ID_PATTERN.test(candidate)) {
            throw new Error('roomId must match /^[a-zA-Z0-9_-]{1,64}$/ or "*".');
          }
          roomId = candidate;
        }

        const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
        const idFilter = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : undefined;
        const limit = parseOptionalInt(args.limit, 'limit', 1, 200) ?? 50;
        const offset = parseOptionalInt(args.offset, 'offset', 0, 100_000) ?? 0;

        const all = readMessages();
        const counts = new Map<string, { messageCount: number; lastAt?: number }>();
        for (const msg of all) {
          const previous = counts.get(msg.roomId);
          counts.set(msg.roomId, { messageCount: (previous?.messageCount ?? 0) + 1, lastAt: msg.at });
        }
        // Remember the type for future sends without redisplaying forgotten rooms.
        if (roomId !== '*' && roomsMeta.has(roomId) && !counts.has(roomId)) {
          counts.set(roomId, { messageCount: 0 });
        }
        const rooms = [
          settings.defaultRoom,
          ...[...counts.keys()].filter(room => room !== settings.defaultRoom).sort(),
        ];

        const filtered = all.filter(msg => {
          if (roomId !== '*' && msg.roomId !== roomId) return false;
          if (idFilter && msg.id !== idFilter) return false;
          if (query) {
            const mediaHay = (msg.media ?? []).map(m => `${m.ref ?? ''} ${m.filename ?? ''} ${m.mimeType ?? ''}`).join(' ');
            const hay = `${msg.id}\n${msg.roomId}\n${msg.senderId}\n${msg.senderName}\n${msg.text}\n${mediaHay}`.toLowerCase();
            if (!hay.includes(query)) return false;
          }
          return true;
        });

        // Newest-first for declarative WebUI list consistency.
        const newestFirst = [...filtered].reverse();
        const items: LocalChatViewItem[] = newestFirst.slice(offset, offset + limit).map(msg => {
          const mediaLabels = (msg.media ?? []).map(formatMediaBadge);
          const trimmedText = msg.text.trim();
          const title = trimmedText
            ? (mediaLabels.length ? `${trimmedText.slice(0, 400)} ${mediaLabels.join(' ')}` : trimmedText.slice(0, 500))
            : (mediaLabels.join(' ') || '[message]');
          const subtitle = msg.direction === 'incoming'
            ? `${msg.senderName} (${msg.senderId})`
            : (msg.senderName || residentName);
          const metaParts = [
            msg.direction === 'incoming' ? 'incoming · social' : 'outgoing',
            `room:${msg.roomId}`,
            msg.replyTo ? `reply:${msg.replyTo}` : undefined,
            msg.media?.length ? `${msg.media.length} media` : undefined,
          ].filter((part): part is string => Boolean(part));
          const firstMediaRef = msg.media?.find(item => typeof item.ref === 'string' && item.ref)?.ref;
          return {
            id: msg.id,
            roomId: msg.roomId,
            roomType: msg.roomType ?? 'private',
            addressed: msg.addressed ?? (msg.direction === 'incoming'),
            direction: msg.direction,
            text: msg.text,
            ...(msg.media?.length ? { media: msg.media.map(uploads.forView) } : {}),
            title,
            subtitle,
            meta: metaParts.join(' · '),
            ...(firstMediaRef ? { mediaRef: firstMediaRef } : {}),
            createdAt: new Date(msg.at).toISOString(),
          };
        });

        return {
          items,
          total: filtered.length,
          roomId,
          rooms,
          roomDetails: rooms.map(id => ({
            roomId: id,
            roomType: resolveRoomType(id),
            ...(counts.get(id) ?? { messageCount: 0 }),
          })),
        };
      });

      ctx.display(createLocalChatDisplayProjector(ctx.instanceId));
      ctx.recordFormatter(localChatRecordFormatter);
    },
  });
}

export function createLocalChatRegistration(): {
  manifest: AppManifest;
  catalog: () => AppCatalogFile;
  definition: () => AppDefinition;
  directory: string;
} {
  return {
    manifest: LOCAL_CHAT_MANIFEST,
    catalog: () => loadLocalChatStaticCatalog(),
    definition: () => createLocalChatApp(),
    directory: fileURLToPath(new URL('.', import.meta.url)),
  };
}

export default createLocalChatApp();
