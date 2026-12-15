import { randomUUID } from 'node:crypto';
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
  parseConversationRef,
  parsePersonRef,
  permitsOperation,
  personRef,
  recordClock,
  recordDay,
  recordOffset,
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
}

export interface LocalChatMessage {
  readonly id: string;
  readonly roomId: string;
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
  readonly conversation: string;
}

export interface LocalChatViewResult extends AppDeclarativeViewData {
  readonly roomId: string;
  readonly rooms: string[];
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
  return { defaultRoom, defaultSenderId, defaultSenderName, maxHistory };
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

function projectLocalChatEvent(event: AppEvent): AppEventDisplayProjection | undefined {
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
  event: event => projectLocalChatEvent(event),
  action: (operation, args, _result, imageUrl) => projectLocalChatActionParts(operation, args, imageUrl),
};

/** Platform-level display projector for offline/historical Local Chat records. */
export const localChatDisplayProjector: DisplayProjector = {
  platform: 'local',
  projectEvent: event => projectLocalChatEvent(event as AppEvent),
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
    event: event => projectLocalChatEvent(event),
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
      .map(([id, name]) => `${name}=${personRef('local', id)}`)
      .join(', ');
    const tz = this.ctx.timeZone || DEFAULT_TIME_ZONE;
    const offset = recordOffset(page.last ?? Date.now(), tz);
    const zoneText = tz === DEFAULT_TIME_ZONE ? offset : `${offset} (${tz})`;
    return `Conversation: ${this.ctx.conversation}. People: ${people || 'none'}; "me" is you. Times are ${zoneText}. #xxxxxxxx refs can be cited as sources and opened with read_event or view_event_image.`;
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
    if (this.ctx.store.sentMessage(messageId, requireConversationRef(this.ctx.conversation))) return 'my message';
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
    let date = today;
    for (const item of items) {
      if (recordDay(item.at, tz) !== date) {
        date = recordDay(item.at, tz);
        lines.push(`— ${date} —`);
      }
      lines.push(`${recordClock(item.at, tz)} ${this.line(item)}`);
    }

    const times = [...events.map(event => event.at), ...actions.map(action => action.createdAt)];
    return { lines, last: times.length ? Math.max(...times) : undefined };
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
      return `${ref}${this.messageIdTag(id)} ${who}: ${clipRecordText(event.text, ref, this.ctx.observed?.limit)}`;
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

      const pendingOutgoingIds = new Set<string>();
      let hasRealHistory = false;

      const readRawMessages = (): LocalChatMessage[] => {
        const stored = ctx.storage.get<LocalChatMessage[]>('messages', []);
        return Array.isArray(stored) ? stored : [];
      };

      const messageConversation = (msg: LocalChatMessage): string =>
        typeof msg.conversation === 'string' && msg.conversation
          ? msg.conversation
          : conversationRef(account, 'private', msg.roomId);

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
        const exists = history.hasSentMessage(msg.id);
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
        hasRealHistory = true;
        if (ctx.signal.aborted) return;
        try {
          readMessages(true);
        } catch {
          // Instance may be initializing or stopping; onStart / next read will reconcile.
        }
      });

      ctx.onStart?.(() => {
        readMessages();
      });

      ctx.onDispose?.(() => {
        offForgotten?.();
        pendingOutgoingIds.clear();
      });

      const appendMessage = (message: LocalChatMessage): void => {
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

      ctx.catalog({
        version: LOCAL_CHAT_API_VERSION,
        ...(staticCatalog.source ? { source: staticCatalog.source } : {}),
        actions: staticCatalog.actions,
        frequent: staticCatalog.frequent ?? LOCAL_CHAT_FREQUENT_OPERATIONS,
        staleActions: LOCAL_CHAT_STALE_ACTIONS,
        endsThoughtActions: LOCAL_CHAT_ENDS_THOUGHT_ACTIONS,
        promptNotes: [
          'Local chat is a direct local social conversation channel (ordinary social requests, not runtime control; ADR-0003). Omitting room_id targets the configured defaultRoom.',
          'Local chat send_message accepts media: ["drawing:<uuid>"] or ["voice:<uuid>"] to share saved gallery images or voice clips.',
        ],
        conversation: (_operation, args) => {
          if (args.room_id === undefined) return { type: 'private', id: settings.defaultRoom };
          if (typeof args.room_id !== 'string' || !ROOM_ID_PATTERN.test(args.room_id.trim())) return undefined;
          return { type: 'private', id: args.room_id.trim() };
        },
        execute: async (operation, args, signal) => {
          signal.throwIfAborted();
          if (operation === 'send_message') {
            const roomId = resolveRoomIdForTool(args.room_id);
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
            const conversation = conversationRef(account, 'private', roomId);
            const entry: LocalChatMessage = {
              id: messageId,
              roomId,
              conversation,
              direction: 'outgoing',
              senderId: accountId,
              senderName: 'Digital Life',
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
              conversation,
              at,
              ...(replyTo ? { reply_to: replyTo } : {}),
              ...(media.length ? { media } : {}),
            };
          }

          if (operation === 'list_messages') {
            const roomId = resolveRoomIdForTool(args.room_id);
            const limit = args.limit === undefined ? 50 : args.limit;
            if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
              throw new ActionNotDispatchedError('limit must be an integer between 1 and 200.');
            }
            const conversation = conversationRef(account, 'private', roomId);
            const all = readMessages().filter(item => item.roomId === roomId);
            const slice = all.slice(-limit);
            return {
              room_id: roomId,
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
            || parsed.type !== 'private'
            || !ROOM_ID_PATTERN.test(parsed.id)
          ) {
            return undefined;
          }
          return {
            roomId: parsed.id,
            chatTarget: { instance: ctx.instanceId, type: 'private', id: parsed.id },
          };
        }
        if (args.room_id !== undefined) {
          if (typeof args.room_id !== 'string' || !ROOM_ID_PATTERN.test(args.room_id.trim())) return undefined;
          const roomId = args.room_id.trim();
          return {
            roomId,
            chatTarget: { instance: ctx.instanceId, type: 'private', id: roomId },
          };
        }
        return {
          roomId: settings.defaultRoom,
          chatTarget: { instance: ctx.instanceId, type: 'private', id: settings.defaultRoom },
        };
      };

      const requireCapabilityRoomId = (args: Record<string, unknown>): string => {
        const resolved = resolveCapabilityTarget(args);
        if (!resolved) {
          throw new ActionNotDispatchedError(
            'Local Chat messaging capability requires a matching local conversation ref (local:<accountId>:private:<roomId>) or a valid room_id.',
          );
        }
        return resolved.roomId;
      };

      const canSendMessage = (perms: AppContext['permissions']) => permitsOperation(perms, 'send_message');

      ctx.capability?.('messaging.sendText', {
        description: 'Send a text message to a Local Chat room.',
        allowed: canSendMessage,
        chatTarget: args => resolveCapabilityTarget(args)?.chatTarget,
        execute: async (args, capCall) => {
          const roomId = requireCapabilityRoomId(args);
          const text = typeof args.text === 'string' && args.text.trim() ? args.text : undefined;
          if (!text) throw new ActionNotDispatchedError('messaging.sendText requires a non-empty text string.');
          return capCall.dispatch('send_message', { room_id: roomId, text });
        },
      });

      ctx.capability?.('messaging.sendLink', {
        description: 'Send a link (with optional title or text) to a Local Chat room.',
        allowed: canSendMessage,
        chatTarget: args => resolveCapabilityTarget(args)?.chatTarget,
        execute: async (args, capCall) => {
          const roomId = requireCapabilityRoomId(args);
          const explicitText = typeof args.text === 'string' && args.text.trim() ? args.text : undefined;
          const url = typeof args.url === 'string' && args.url.trim() ? args.url.trim() : undefined;
          const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
          const text = explicitText ?? (url ? (title ? `${title}\n${url}` : url) : undefined);
          if (!text) throw new ActionNotDispatchedError('messaging.sendLink requires url or text.');
          return capCall.dispatch('send_message', { room_id: roomId, text });
        },
      });

      ctx.capability?.('messaging.sendMedia', {
        description: 'Send a media reference (with optional caption) to a Local Chat room.',
        allowed: canSendMessage,
        chatTarget: args => resolveCapabilityTarget(args)?.chatTarget,
        execute: async (args, capCall) => {
          const roomId = requireCapabilityRoomId(args);
          const mediaRef = typeof args.mediaRef === 'string' && args.mediaRef.trim() ? args.mediaRef.trim() : undefined;
          if (!mediaRef) throw new ActionNotDispatchedError('messaging.sendMedia requires a non-empty mediaRef.');
          const caption = typeof args.caption === 'string' && args.caption.trim() ? args.caption : undefined;
          return capCall.dispatch('send_message', {
            room_id: roomId,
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
          const roomId = requireCapabilityRoomId(args);
          const mediaRef = typeof args.mediaRef === 'string' && args.mediaRef.trim() ? args.mediaRef.trim() : undefined;
          if (!mediaRef) throw new ActionNotDispatchedError('messaging.sendVoice requires a non-empty mediaRef.');
          const caption = typeof args.caption === 'string' && args.caption.trim() ? args.caption : undefined;
          return capCall.dispatch('send_message', {
            room_id: roomId,
            text: caption ?? '',
            media: [mediaRef],
          });
        },
      });

      // Operator-only incoming social message bridge (strictly an ordinary social request, NOT runtime control; ADR-0003).
      ctx.manage?.('send', (args: Record<string, unknown> = {}): LocalChatManageSendResult => {
        if (!isPlainObject(args)) {
          throw new Error('Local Chat send arguments must be a JSON object.');
        }
        if (typeof args.text !== 'string') {
          throw new Error('text must be a non-empty string.');
        }
        if (args.text.length > MAX_MESSAGE_TEXT_LENGTH) {
          throw new Error(`text must be at most ${MAX_MESSAGE_TEXT_LENGTH} characters.`);
        }
        const trimmedText = args.text.trim();
        if (!trimmedText) {
          throw new Error('text must be a non-empty string.');
        }

        let roomId = settings.defaultRoom;
        if (args.roomId !== undefined && !(typeof args.roomId === 'string' && !args.roomId.trim())) {
          if (typeof args.roomId !== 'string' || !ROOM_ID_PATTERN.test(args.roomId.trim())) {
            throw new Error('roomId must match /^[a-zA-Z0-9_-]{1,64}$/.');
          }
          roomId = args.roomId.trim();
        }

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
        const conversation = conversationRef(account, 'private', roomId);

        ctx.publish({
          key: `msg:${messageId}`,
          kind: 'message',
          at,
          text: trimmedText,
          payload: {
            roomId,
            messageId,
            senderId,
            senderName,
            text: trimmedText,
            direction: 'incoming',
          },
          conversation: { type: 'private', id: roomId },
          conversationName: roomId,
          actor: senderId,
          actorName: senderName,
          messageId,
          own: false,
          addressed: true,
          attention: 'normal',
        });

        const trackedInHistory = Boolean(ctx.history?.messageById?.(conversation, messageId));
        if (trackedInHistory) hasRealHistory = true;
        appendMessage({
          id: messageId,
          roomId,
          conversation,
          direction: 'incoming',
          senderId,
          senderName,
          text: trimmedText,
          at,
          ...(trackedInHistory ? { trackedInHistory: true } : {}),
        });

        return { ok: true, messageId, roomId, conversation };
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
        const roomSet = new Set<string>([settings.defaultRoom]);
        for (const msg of all) roomSet.add(msg.roomId);
        const rooms = [
          settings.defaultRoom,
          ...[...roomSet].filter(room => room !== settings.defaultRoom).sort(),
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
        const items: AppDeclarativeViewItem[] = newestFirst.slice(offset, offset + limit).map(msg => {
          const mediaLabels = (msg.media ?? []).map(formatMediaBadge);
          const trimmedText = msg.text.trim();
          const title = trimmedText
            ? (mediaLabels.length ? `${trimmedText.slice(0, 400)} ${mediaLabels.join(' ')}` : trimmedText.slice(0, 500))
            : (mediaLabels.join(' ') || '[message]');
          const subtitle = msg.direction === 'incoming'
            ? `${msg.senderName} (${msg.senderId})`
            : 'Digital Life';
          const metaParts = [
            msg.direction === 'incoming' ? 'incoming · social' : 'outgoing',
            `room:${msg.roomId}`,
            msg.replyTo ? `reply:${msg.replyTo}` : undefined,
            msg.media?.length ? `${msg.media.length} media` : undefined,
          ].filter((part): part is string => Boolean(part));
          const firstMediaRef = msg.media?.find(item => typeof item.ref === 'string' && item.ref)?.ref;
          return {
            id: msg.id,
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
