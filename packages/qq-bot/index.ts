import {
  ActionNotDispatchedError,
  NativeApiError,
  conversationRef,
  defineApp,
  parseConversationRef,
  permitsOperation,
  type AppContext,
  type AppDefinition,
  type AppEventImage,
  type AppManifest,
  type ConversationType,
  type EventMedia,
  type UserChatTarget,
} from '../../src/app-sdk.js';
import {
  DEFAULT_QQ_BOT_TOKEN_URL,
  QqBotTokenManager,
  resolveQqBotApiBaseUrl,
  validateHttpUrl,
  type QqBotAuthMode,
} from './auth.js';
import {
  QQ_BOT_API_VERSION,
  QQ_BOT_ENDS_THOUGHT_ACTIONS,
  QQ_BOT_FREQUENT_OPERATIONS,
  QQ_BOT_OPERATION_MAP,
  QQ_BOT_STALE_ACTIONS,
  loadQqBotStaticCatalog,
} from './catalog.js';
import {
  QqBotRestClient,
  assertNoConflictingDestinationFields,
  extractQqBotAttachments,
  safeQqBotAttachmentUrl,
  stripLeadingBotMention,
} from './client.js';
import { createQqBotDisplayProjector, qqBotDisplayProjector } from './display.js';
import { QqBotGatewayClient, validateQqBotGatewayUrl } from './gateway.js';
import { createQqBotChatRecordFormatter, qqBotChatRecordFormatter } from './record.js';
import { QqBotWebhookServer } from './webhook.js';

export {
  DEFAULT_QQ_BOT_PROD_API_URL,
  DEFAULT_QQ_BOT_SANDBOX_API_URL,
  DEFAULT_QQ_BOT_TOKEN_URL,
  QqBotTokenManager,
  deriveEd25519KeyPair,
  deriveEd25519Seed,
  resolveQqBotApiBaseUrl,
  signWebhookValidation,
  verifyWebhookSignature,
  type QqBotAuthMode,
} from './auth.js';
export {
  QQ_BOT_API_VERSION,
  QQ_BOT_CATALOG_SOURCE,
  QQ_BOT_ENDS_THOUGHT_ACTIONS,
  QQ_BOT_FREQUENT_OPERATIONS,
  QQ_BOT_OPERATION_MAP,
  QQ_BOT_OPERATIONS,
  QQ_BOT_STALE_ACTIONS,
  loadQqBotStaticCatalog,
  qqBotCatalogActions,
} from './catalog.js';
export {
  QqBotRestClient,
  assertNoConflictingDestinationFields,
  extractQqBotAttachments,
  inferQqFileType,
  isSilkAudio,
  safeQqBotAttachmentUrl,
  stripLeadingBotMention,
} from './client.js';
export { createQqBotDisplayProjector, qqBotDisplayProjector } from './display.js';
export { QqBotGatewayClient, validateQqBotGatewayUrl } from './gateway.js';
export { createQqBotChatRecordFormatter, qqBotChatRecordFormatter } from './record.js';
export { QqBotWebhookServer } from './webhook.js';

export interface QqBotAppDeps {
  readonly fetcher?: typeof fetch;
  readonly WebSocketImpl?: typeof WebSocket;
  readonly connectTimeoutMs?: number;
  readonly reconnectBaseDelayMs?: number;
  readonly now?: () => number;
  readonly tokenEnv?: string;
  readonly tokenEnvFor?: (instanceId: string) => string | undefined;
  readonly maxWebhookTimestampSkewSeconds?: number;
}

export const QQ_BOT_DEFAULT_INTENTS =
  (1 << 0) // GUILDS
  | (1 << 1) // GUILD_MEMBERS
  | (1 << 10) // GUILD_MESSAGE_REACTIONS
  | (1 << 12) // DIRECT_MESSAGE
  | (1 << 25) // GROUP_AND_C2C_EVENT
  | (1 << 30); // PUBLIC_GUILD_MESSAGES

export const QQ_BOT_MANIFEST: AppManifest = {
  id: 'qq-bot',
  apiVersion: 3,
  name: 'QQ Bot',
  version: '1.0.0',
  description: 'Connect a Tencent Official QQ Bot (or QQ Bot API v2 compatible gateway) across QQ Groups, C2C private chats, and QQ Guilds via WebSocket or Ed25519 Webhook.',
  category: 'chat',
  apiVersionLabel: QQ_BOT_API_VERSION,
  contextVersion: '1',
  catalogFile: 'catalog.json',
  defaultInstancePrefix: 'qqbot',
  defaultEnabled: false,
  traits: {
    multiInstance: true,
    reload: 'restart',
    essential: true,
    account: {
      platform: 'qqbot',
      accountIdPattern: '^[0-9]{5,20}$',
      required: true,
      defaultTokenEnv: 'QQ_BOT_SECRET',
      tokenFormat: 'non-empty',
    },
  },
  provides: ['messaging.sendText', 'messaging.sendLink', 'messaging.sendMedia', 'messaging.sendVoice'],
  defaults: {
    receive: 'websocket',
    sandbox: false,
    authMode: 'oauth2',
    apiBaseUrl: '',
    tokenUrl: DEFAULT_QQ_BOT_TOKEN_URL,
    gatewayUrl: '',
    intents: QQ_BOT_DEFAULT_INTENTS,
    webhookHost: '127.0.0.1',
    webhookPort: 8090,
    webhookPath: '/webhook',
    webhookRequireSignedValidation: false,
    allowProactive: true,
    passiveWindowMs: 300_000,
    allowGuildIds: [],
    maxFileBytes: 20_000_000,
    silkEncoder: [],
    nonSilkVoiceFallback: 'file',
  },
  configSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      receive: { type: 'string', enum: ['websocket', 'webhook'], title: 'Event Reception Mode' },
      sandbox: { type: 'boolean', title: 'Sandbox Environment' },
      authMode: { type: 'string', enum: ['oauth2', 'static', 'bot'], title: 'Authentication Mode' },
      apiBaseUrl: { type: 'string', title: 'OpenAPI Base URL' },
      tokenUrl: { type: 'string', minLength: 1, format: 'http-url', title: 'Access Token URL' },
      gatewayUrl: { type: 'string', title: 'Gateway WebSocket URL Override' },
      intents: { type: 'integer', minimum: 0, maximum: 2_147_483_647, title: 'Gateway Intents' },
      webhookHost: { type: 'string', minLength: 1, title: 'Webhook Bind Host' },
      webhookPort: { type: 'integer', minimum: 0, maximum: 65535, title: 'Webhook Bind Port' },
      webhookPath: { type: 'string', minLength: 1, pattern: '^/', title: 'Webhook Path' },
      webhookRequireSignedValidation: { type: 'boolean', title: 'Require Signed Op 13 Challenges' },
      allowProactive: { type: 'boolean', title: 'Allow Proactive Messages' },
      passiveWindowMs: { type: 'integer', minimum: 1000, maximum: 3_600_000, title: 'Passive Reply Window (ms)' },
      allowGuildIds: { type: 'array', items: { type: 'string', pattern: '^[0-9A-Za-z_-]{1,64}$' }, title: 'Allowed Guild IDs' },
      maxFileBytes: { type: 'integer', minimum: 1, maximum: 104_857_600, title: 'Max File Bytes' },
      silkEncoder: { type: 'array', items: { type: 'string', minLength: 1 }, title: 'Optional SILK Encoder Command' },
      nonSilkVoiceFallback: { type: 'string', enum: ['file', 'error'], title: 'Non-SILK Voice Fallback' },
    },
  },
};

const MAX_TRACKED_MSG_SEQS = 1000;
const MAX_TRACKED_PASSIVE_CONVERSATIONS = 200;

interface PassiveRecord {
  msgId: string;
  at: number;
  eventId?: string;
}

interface MsgSeqRecord {
  seq: number;
  expiresAt: number;
}

interface PassiveState {
  conversations: Record<string, PassiveRecord>;
  msgSeq: Record<string, MsgSeqRecord>;
}

function parseTimestampMs(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
    const num = Number(raw.trim());
    if (Number.isFinite(num)) return num < 1e12 ? num * 1000 : num;
  }
  return fallback;
}

function summarizeIncomingMessage(data: any, botIds: readonly string[]): string {
  const rawContent = typeof data?.content === 'string' ? data.content : '';
  const content = stripLeadingBotMention(rawContent, botIds);
  const extras: string[] = [];
  if (Array.isArray(data?.attachments)) {
    for (const att of data.attachments.slice(0, 5)) {
      const type = typeof att?.content_type === 'string' ? att.content_type.toLowerCase() : '';
      const name = typeof att?.filename === 'string' && att.filename ? att.filename : 'file';
      if (type.startsWith('image/')) extras.push(`[image: ${name}]`);
      else if (type.startsWith('audio/')) extras.push(`[audio: ${name}]`);
      else if (type.startsWith('video/')) extras.push(`[video: ${name}]`);
      else extras.push(`[file: ${name}]`);
    }
  }
  if (!content && Array.isArray(data?.embeds) && data.embeds.length) {
    const first = data.embeds[0];
    const label = [first?.title, first?.prompt].filter(Boolean).join(' — ');
    extras.push(label ? `[embed: ${String(label).slice(0, 200)}]` : '[embed]');
  }
  return [content, ...extras].filter(Boolean).join(' ') || '[message]';
}

function resolveTokenEnv(ctx: AppContext, deps?: QqBotAppDeps): string {
  const ctxTokenEnv = (ctx as { tokenEnv?: string }).tokenEnv;
  return ctxTokenEnv
    ?? deps?.tokenEnvFor?.(ctx.instanceId)
    ?? deps?.tokenEnv
    ?? QQ_BOT_MANIFEST.traits!.account!.defaultTokenEnv!;
}

function messageMentionsBot(data: any, botIds: readonly string[]): boolean {
  if (data?.mention_everyone === true) return true;
  if (!Array.isArray(data?.mentions)) return false;
  const idSet = new Set(botIds.filter(Boolean));
  return data.mentions.some((m: any) => {
    if (!m || typeof m !== 'object') return false;
    if (typeof m.is_you === 'boolean') return m.is_you;
    const candidateIds = [m.id, m.user_openid, m.member_openid, m.union_openid]
      .filter((v): v is string => typeof v === 'string' && v.length > 0);
    return candidateIds.some(id => idSet.has(id));
  });
}

function collectGuildMessageReferences(
  args: Record<string, unknown>,
  item: unknown,
): { type: ConversationType; id: string; messageId: string }[] {
  if (!item || typeof item !== 'object') return [];
  const root = (item as Record<string, unknown>).message && typeof (item as Record<string, unknown>).message === 'object'
    ? (item as Record<string, unknown>).message
    : item;
  const refs: { type: ConversationType; id: string; messageId: string }[] = [];
  const seen = new Set<string>();
  const add = (channelId: unknown, messageId: unknown) => {
    if (typeof channelId !== 'string' || !channelId || typeof messageId !== 'string' || !messageId) return;
    const key = `${channelId}:${messageId}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({ type: 'channel', id: channelId, messageId });
  };

  let current: any = root;
  let fallbackChannel = typeof args.channel_id === 'string' ? args.channel_id : undefined;
  let hops = 0;
  while (current && typeof current === 'object' && hops < 10) {
    hops++;
    const ch = typeof current.channel_id === 'string' && current.channel_id ? current.channel_id : fallbackChannel;
    if (ch) fallbackChannel = ch;
    add(ch, current.id);
    if (typeof current.message_reference?.message_id === 'string') {
      add(ch, current.message_reference.message_id);
    }
    current = current.referenced_message;
  }
  return refs;
}

export function createQqBotApp(deps?: QqBotAppDeps): AppDefinition {
  return defineApp({
    ...QQ_BOT_MANIFEST,
    setup(ctx: AppContext) {
      const account = ctx.account;
      if (!account || account.platform !== 'qqbot' || !account.accountId) {
        throw new Error(`QQ Bot app instance "${ctx.instanceId}" requires a bound qqbot accountId (AppID).`);
      }
      const accountId = account.accountId;
      const now = deps?.now ?? (() => Date.now());

      const receive: 'websocket' | 'webhook' = ctx.settings.receive === 'webhook' ? 'webhook' : 'websocket';
      const sandbox = ctx.settings.sandbox === true;
      const authMode: QqBotAuthMode = ctx.settings.authMode === 'static'
        ? 'static'
        : ctx.settings.authMode === 'bot'
          ? 'bot'
          : 'oauth2';
      const apiBaseUrl = resolveQqBotApiBaseUrl(ctx.settings.apiBaseUrl, sandbox);
      const tokenUrl = typeof ctx.settings.tokenUrl === 'string' && ctx.settings.tokenUrl.trim()
        ? validateHttpUrl(ctx.settings.tokenUrl.trim(), 'qq-bot.tokenUrl')
        : DEFAULT_QQ_BOT_TOKEN_URL;
      const explicitGatewayUrl = typeof ctx.settings.gatewayUrl === 'string' && ctx.settings.gatewayUrl.trim()
        ? validateQqBotGatewayUrl(ctx.settings.gatewayUrl.trim())
        : undefined;
      const intents = typeof ctx.settings.intents === 'number' && Number.isSafeInteger(ctx.settings.intents) && ctx.settings.intents >= 0
        ? ctx.settings.intents
        : QQ_BOT_DEFAULT_INTENTS;
      const webhookHost = typeof ctx.settings.webhookHost === 'string' && ctx.settings.webhookHost.trim()
        ? ctx.settings.webhookHost.trim()
        : '127.0.0.1';
      const webhookPort = typeof ctx.settings.webhookPort === 'number' && Number.isSafeInteger(ctx.settings.webhookPort)
        ? ctx.settings.webhookPort
        : 8090;
      const webhookPath = typeof ctx.settings.webhookPath === 'string' && ctx.settings.webhookPath.startsWith('/')
        ? ctx.settings.webhookPath
        : '/webhook';
      const webhookRequireSignedValidation = ctx.settings.webhookRequireSignedValidation === true;
      const allowProactive = ctx.settings.allowProactive !== false;
      const passiveWindowMs = typeof ctx.settings.passiveWindowMs === 'number' && Number.isFinite(ctx.settings.passiveWindowMs) && ctx.settings.passiveWindowMs >= 1000
        ? Math.floor(ctx.settings.passiveWindowMs)
        : 300_000;
      const allowGuilds = new Set(
        Array.isArray(ctx.settings.allowGuildIds)
          ? ctx.settings.allowGuildIds.map((id: unknown) => String(id).trim()).filter(Boolean)
          : [],
      );
      const maxFileBytes = typeof ctx.settings.maxFileBytes === 'number' && Number.isSafeInteger(ctx.settings.maxFileBytes) && ctx.settings.maxFileBytes > 0
        ? ctx.settings.maxFileBytes
        : 20_000_000;
      const silkEncoder = Array.isArray(ctx.settings.silkEncoder)
        ? ctx.settings.silkEncoder.filter((item: unknown): item is string => typeof item === 'string' && item.trim().length > 0)
        : [];
      const nonSilkVoiceFallback: 'file' | 'error' = ctx.settings.nonSilkVoiceFallback === 'error' ? 'error' : 'file';

      const staticCatalog = loadQqBotStaticCatalog();
      let tokenManager: QqBotTokenManager | undefined;
      let client: QqBotRestClient | undefined;
      let gateway: QqBotGatewayClient | undefined;
      let webhookServer: QqBotWebhookServer | undefined;
      let botGuildUserId: string | undefined;
      let ready = false;
      let connected = false;
      let lastFatalError: string | null = null;

      const getBotIds = (): readonly string[] => (botGuildUserId ? [accountId, botGuildUserId] : [accountId]);

      // Persistent passive msg_id & monotonic msg_seq tracking (survives restarts to prevent duplicate msg_seq rejections).
      const PASSIVE_STORAGE_KEY = 'passive_state';
      const loadPassiveState = (): PassiveState => {
        if (!ctx.signal.aborted) {
          try {
            const raw = ctx.storage.get<unknown>(PASSIVE_STORAGE_KEY);
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
              const obj = raw as Record<string, unknown>;
              const normalizedSeq: Record<string, MsgSeqRecord> = {};
              if (obj.msgSeq && typeof obj.msgSeq === 'object' && !Array.isArray(obj.msgSeq)) {
                const defaultExpiry = now() + passiveWindowMs;
                for (const [key, val] of Object.entries(obj.msgSeq as Record<string, unknown>)) {
                  if (typeof val === 'number' && Number.isSafeInteger(val) && val > 0) {
                    normalizedSeq[key] = { seq: val, expiresAt: defaultExpiry };
                  } else if (val && typeof val === 'object' && !Array.isArray(val)) {
                    const rec = val as Record<string, unknown>;
                    if (typeof rec.seq === 'number' && Number.isSafeInteger(rec.seq) && rec.seq > 0) {
                      const expiresAt = typeof rec.expiresAt === 'number' && Number.isFinite(rec.expiresAt)
                        ? rec.expiresAt
                        : defaultExpiry;
                      normalizedSeq[key] = { seq: rec.seq, expiresAt };
                    }
                  }
                }
              }
              return {
                conversations: obj.conversations && typeof obj.conversations === 'object' && !Array.isArray(obj.conversations)
                  ? { ...(obj.conversations as Record<string, PassiveRecord>) }
                  : {},
                msgSeq: normalizedSeq,
              };
            }
          } catch {
            /* ignore */
          }
        }
        return { conversations: {}, msgSeq: {} };
      };
      const passiveState: PassiveState = loadPassiveState();

      const persistPassiveState = (throwOnError = false) => {
        if (ctx.signal.aborted) return;
        const currentNow = now();
        const convKeys = Object.keys(passiveState.conversations);
        if (convKeys.length > MAX_TRACKED_PASSIVE_CONVERSATIONS) {
          const sorted = convKeys.sort((a, b) => (passiveState.conversations[a]?.at ?? 0) - (passiveState.conversations[b]?.at ?? 0));
          for (const key of sorted.slice(0, convKeys.length - MAX_TRACKED_PASSIVE_CONVERSATIONS)) {
            delete passiveState.conversations[key];
          }
        }

        // Prune expired msg_seq entries first; never silently evict unexpired replyable msg_id counters.
        const activeConversationMsgIds = new Set<string>();
        for (const rec of Object.values(passiveState.conversations)) {
          if (rec?.msgId && currentNow - rec.at <= passiveWindowMs) {
            activeConversationMsgIds.add(rec.msgId);
          }
        }
        for (const [key, rec] of Object.entries(passiveState.msgSeq)) {
          if (rec.expiresAt < currentNow && !activeConversationMsgIds.has(key)) {
            delete passiveState.msgSeq[key];
          }
        }
        if (throwOnError && Object.keys(passiveState.msgSeq).length > MAX_TRACKED_MSG_SEQS) {
          throw new ActionNotDispatchedError(
            `Active QQ Bot passive msg_seq tracking capacity (${MAX_TRACKED_MSG_SEQS}) exceeded; retry after older passive windows expire.`,
          );
        }

        try {
          ctx.storage.set(PASSIVE_STORAGE_KEY, passiveState);
        } catch (error) {
          if (throwOnError) {
            throw new ActionNotDispatchedError(
              `Failed to persist QQ Bot passive sequence state before dispatch: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      };

      const recordPassiveWindow = (type: ConversationType, id: string, msgId: string, at: number, eventId?: string) => {
        if (!msgId) return;
        const ref = conversationRef({ platform: 'qqbot', accountId }, type, id);
        const existing = passiveState.conversations[ref];
        // Ignore delayed/out-of-order callbacks that are older than the current passive window.
        if (existing && at < existing.at) return;
        passiveState.conversations[ref] = { msgId, at, ...(eventId ? { eventId } : {}) };
        persistPassiveState(false);
      };

      const reserveMsgSeq = (msgId: string, explicitSeq?: unknown): number => {
        const existing = passiveState.msgSeq[msgId];
        const prev = existing?.seq ?? 0;
        let next: number;
        if (explicitSeq !== undefined) {
          if (typeof explicitSeq !== 'number' || !Number.isSafeInteger(explicitSeq) || explicitSeq < 1) {
            throw new ActionNotDispatchedError(`Invalid QQ Bot msg_seq "${String(explicitSeq)}": expected a positive integer.`);
          }
          if (explicitSeq <= prev) {
            throw new ActionNotDispatchedError(
              `Duplicate QQ Bot msg_seq ${explicitSeq} for msg_id "${msgId}" (already used up to ${prev}). Omit msg_seq to auto-allocate or use a higher integer.`,
            );
          }
          next = explicitSeq;
        } else {
          next = prev + 1;
        }
        const expiresAt = Math.max(existing?.expiresAt ?? 0, now() + passiveWindowMs);
        passiveState.msgSeq[msgId] = { seq: next, expiresAt };
        try {
          persistPassiveState(true);
        } catch (error) {
          if (!existing) delete passiveState.msgSeq[msgId];
          else passiveState.msgSeq[msgId] = existing;
          throw error;
        }
        return next;
      };

      const activePassiveMsgId = (type: ConversationType, id: string): string | undefined => {
        const ref = conversationRef({ platform: 'qqbot', accountId }, type, id);
        const entry = passiveState.conversations[ref];
        if (!entry) return undefined;
        if (now() - entry.at > passiveWindowMs) return undefined;
        return entry.msgId;
      };

      // Strictly resolve conversation target from each operation's actual route parameters (ADR-0030)
      // and reject conflicting/foreign destination fields before policy or transport runs.
      const conversationForOperation = (
        operation: string,
        args: Record<string, unknown>,
      ): { type: ConversationType; id: string } | undefined => {
        const spec = QQ_BOT_OPERATION_MAP.get(operation);
        if (!spec) return undefined;
        assertNoConflictingDestinationFields(spec, args);
        const pathParams = spec.pathParams ?? [];
        if (pathParams.includes('group_openid')) {
          return typeof args.group_openid === 'string' && args.group_openid
            ? { type: 'group', id: args.group_openid }
            : undefined;
        }
        if (pathParams.includes('openid')) {
          return typeof args.openid === 'string' && args.openid
            ? { type: 'private', id: args.openid }
            : undefined;
        }
        if (operation === 'sendDirectMessage' || operation === 'recallDirectMessage') {
          return typeof args.guild_id === 'string' && args.guild_id
            ? { type: 'private', id: `dms:${args.guild_id}` }
            : undefined;
        }
        if (operation === 'createGuildAnnounce') {
          return typeof args.channel_id === 'string' && args.channel_id
            ? { type: 'channel', id: args.channel_id }
            : undefined;
        }
        if (pathParams.includes('channel_id')) {
          return typeof args.channel_id === 'string' && args.channel_id
            ? { type: 'channel', id: args.channel_id }
            : undefined;
        }
        return undefined;
      };

      const preparePassiveAndProactive = (
        operation: string,
        rawArgs: Record<string, unknown>,
        options: { reserveSeq: boolean },
      ): Record<string, unknown> => {
        const spec = QQ_BOT_OPERATION_MAP.get(operation);
        if (!spec) return rawArgs;

        // Direct upload with srv_send_msg=true immediately delivers a proactive message without msg_id.
        if (spec.uploadMedia && rawArgs.srv_send_msg === true) {
          const sendOp = spec.uploadMedia === 'group' ? 'sendGroupMessage' : 'sendC2CMessage';
          if (!permitsOperation(ctx.permissions, sendOp)) {
            throw new ActionNotDispatchedError(
              `Operation "${operation}" with srv_send_msg=true sends a message and requires "${sendOp}" permission.`,
            );
          }
          if (!allowProactive) {
            throw new ActionNotDispatchedError(
              `Immediate upload delivery (srv_send_msg=true on ${operation}) sends a proactive message and is blocked when settings.allowProactive=false; set srv_send_msg=false and reply via ${sendOp} instead.`,
            );
          }
          return rawArgs;
        }

        if (!spec.groupOrC2CMessage && !spec.guildMessage) return rawArgs;

        const target = conversationForOperation(operation, rawArgs);
        const args: Record<string, unknown> = { ...rawArgs };
        const hasExplicitMsgId = typeof args.msg_id === 'string' && args.msg_id.trim().length > 0;
        const hasExplicitEventId = typeof args.event_id === 'string' && args.event_id.trim().length > 0;

        if (!hasExplicitMsgId && !hasExplicitEventId && target) {
          const passiveId = activePassiveMsgId(target.type, target.id);
          if (passiveId) {
            args.msg_id = passiveId;
          }
        }

        const effectiveMsgId = typeof args.msg_id === 'string' && args.msg_id.trim() ? args.msg_id.trim() : undefined;
        const effectiveEventId = typeof args.event_id === 'string' && args.event_id.trim() ? args.event_id.trim() : undefined;

        const isWakeup = spec.groupOrC2CMessage === 'c2c' && args.is_wakeup === true;
        if (!effectiveMsgId && !effectiveEventId && !isWakeup && !allowProactive) {
          throw new ActionNotDispatchedError(
            `Proactive QQ Bot sending is disabled (settings.allowProactive=false) and no unexpired passive msg_id is available for ${operation}.`,
          );
        }

        if (options.reserveSeq && spec.groupOrC2CMessage && effectiveMsgId) {
          args.msg_seq = reserveMsgSeq(effectiveMsgId, args.msg_seq);
        }

        return args;
      };

      const guildAllowed = (guildId: unknown): boolean => {
        if (allowGuilds.size === 0) return true;
        return typeof guildId === 'string' && guildId.trim().length > 0 && allowGuilds.has(guildId.trim());
      };

      const handleDispatch = (eventName: string, data: any, seq: number | null, eventId?: string) => {
        if (eventName === 'READY') {
          if (typeof data?.user?.id === 'string' && data.user.id) {
            botGuildUserId = data.user.id;
          }
          return;
        }

        const botIds = getBotIds();

        // 1. QQ Group @ / full messages
        if (eventName === 'GROUP_AT_MESSAGE_CREATE' || eventName === 'GROUP_MESSAGE_CREATE') {
          const groupOpenId = typeof data?.group_openid === 'string' ? data.group_openid : '';
          const messageId = typeof data?.id === 'string' ? data.id : '';
          if (!groupOpenId || !messageId) return;
          const actorId = typeof data?.author?.member_openid === 'string' ? data.author.member_openid : undefined;
          const at = parseTimestampMs(data?.timestamp, now());
          const addressed = eventName === 'GROUP_AT_MESSAGE_CREATE' || messageMentionsBot(data, botIds);
          ctx.publish({
            key: `qqbot:${accountId}:group:${groupOpenId}:msg:${messageId}`,
            kind: 'message',
            at,
            text: summarizeIncomingMessage(data, botIds),
            payload: { t: eventName, d: data, ...(eventId ? { id: eventId } : {}) },
            conversation: { type: 'group', id: groupOpenId },
            ...(actorId ? { actor: actorId } : {}),
            messageId,
            own: false,
            addressed,
            attention: 'normal',
          });
          recordPassiveWindow('group', groupOpenId, messageId, at, eventId);
          return;
        }

        // 2. QQ C2C Private Chat messages
        if (eventName === 'C2C_MESSAGE_CREATE') {
          const userOpenId = typeof data?.author?.user_openid === 'string'
            ? data.author.user_openid
            : typeof data?.author?.id === 'string'
              ? data.author.id
              : '';
          const messageId = typeof data?.id === 'string' ? data.id : '';
          if (!userOpenId || !messageId) return;
          const at = parseTimestampMs(data?.timestamp, now());
          ctx.publish({
            key: `qqbot:${accountId}:c2c:${userOpenId}:msg:${messageId}`,
            kind: 'message',
            at,
            text: summarizeIncomingMessage(data, botIds),
            payload: { t: eventName, d: data, ...(eventId ? { id: eventId } : {}) },
            conversation: { type: 'private', id: userOpenId },
            actor: userOpenId,
            messageId,
            own: false,
            addressed: true,
            attention: 'normal',
          });
          recordPassiveWindow('private', userOpenId, messageId, at, eventId);
          return;
        }

        // 3. QQ Group / C2C lifecycle notices
        if (
          eventName === 'GROUP_ADD_ROBOT'
          || eventName === 'GROUP_DEL_ROBOT'
          || eventName === 'GROUP_MSG_REJECT'
          || eventName === 'GROUP_MSG_RECEIVE'
        ) {
          const groupOpenId = typeof data?.group_openid === 'string' ? data.group_openid : '';
          if (!groupOpenId) return;
          const opMember = typeof data?.op_member_openid === 'string' ? data.op_member_openid : undefined;
          const at = parseTimestampMs(data?.timestamp, now());
          ctx.publish({
            key: `qqbot:${accountId}:group:${groupOpenId}:${eventName}:${eventId ?? seq ?? at}`,
            kind: `notice:${eventName.toLowerCase()}`,
            at,
            text: `${eventName} in group ${groupOpenId}`,
            payload: { t: eventName, d: data, ...(eventId ? { id: eventId } : {}) },
            conversation: { type: 'group', id: groupOpenId },
            ...(opMember ? { actor: opMember } : {}),
            own: false,
            addressed: false,
            attention: 'ambient',
          });
          return;
        }

        if (
          eventName === 'FRIEND_ADD'
          || eventName === 'FRIEND_DEL'
          || eventName === 'C2C_MSG_REJECT'
          || eventName === 'C2C_MSG_RECEIVE'
        ) {
          const openid = typeof data?.openid === 'string' ? data.openid : '';
          if (!openid) return;
          const at = parseTimestampMs(data?.timestamp, now());
          ctx.publish({
            key: `qqbot:${accountId}:c2c:${openid}:${eventName}:${eventId ?? seq ?? at}`,
            kind: `notice:${eventName.toLowerCase()}`,
            at,
            text: `${eventName} for user ${openid}`,
            payload: { t: eventName, d: data, ...(eventId ? { id: eventId } : {}) },
            conversation: { type: 'private', id: openid },
            actor: openid,
            own: false,
            addressed: false,
            attention: 'ambient',
          });
          return;
        }

        // 4. QQ Guild sub-channel messages
        if (eventName === 'AT_MESSAGE_CREATE' || eventName === 'MESSAGE_CREATE') {
          const guildId = typeof data?.guild_id === 'string' ? data.guild_id : '';
          const channelId = typeof data?.channel_id === 'string' ? data.channel_id : '';
          const messageId = typeof data?.id === 'string' ? data.id : '';
          if (!channelId || !messageId) return;
          if (!guildAllowed(guildId)) return;
          const authorId = typeof data?.author?.id === 'string' ? data.author.id : undefined;
          const authorName = typeof data?.member?.nick === 'string' && data.member.nick.trim()
            ? data.member.nick.trim()
            : typeof data?.author?.username === 'string' && data.author.username.trim()
              ? data.author.username.trim()
              : undefined;
          const own = Boolean(authorId && (authorId === botGuildUserId || authorId === accountId));
          const at = parseTimestampMs(data?.timestamp, now());
          const mentionsBot = eventName === 'AT_MESSAGE_CREATE' || messageMentionsBot(data, botIds);
          ctx.publish({
            key: `qqbot:${accountId}:channel:${channelId}:msg:${messageId}`,
            kind: 'message',
            at,
            text: summarizeIncomingMessage(data, botIds),
            payload: { t: eventName, d: data, ...(eventId ? { id: eventId } : {}) },
            conversation: { type: 'channel', id: channelId },
            ...(authorId ? { actor: authorId } : {}),
            ...(authorName ? { actorName: authorName } : {}),
            messageId,
            own,
            addressed: !own && mentionsBot,
            attention: 'normal',
          });
          if (!own) recordPassiveWindow('channel', channelId, messageId, at, eventId);
          return;
        }

        // 5. QQ Guild Direct Messages (DMS)
        if (eventName === 'DIRECT_MESSAGE_CREATE') {
          const guildId = typeof data?.guild_id === 'string' ? data.guild_id : '';
          const messageId = typeof data?.id === 'string' ? data.id : '';
          if (!guildId || !messageId) return;
          // Enforce allowGuildIds against source guild (src_guild_id) while preserving DM session guild_id for replies.
          if (!guildAllowed(data?.src_guild_id)) return;
          const authorId = typeof data?.author?.id === 'string' ? data.author.id : undefined;
          const authorName = typeof data?.author?.username === 'string' && data.author.username.trim()
            ? data.author.username.trim()
            : undefined;
          const own = Boolean(authorId && (authorId === botGuildUserId || authorId === accountId));
          const dmId = `dms:${guildId}`;
          const at = parseTimestampMs(data?.timestamp, now());
          ctx.publish({
            key: `qqbot:${accountId}:dms:${guildId}:msg:${messageId}`,
            kind: 'message',
            at,
            text: summarizeIncomingMessage(data, botIds),
            payload: { t: eventName, d: data, ...(eventId ? { id: eventId } : {}) },
            conversation: { type: 'private', id: dmId },
            ...(authorId ? { actor: authorId } : {}),
            ...(authorName ? { actorName: authorName } : {}),
            messageId,
            own,
            addressed: !own,
            attention: 'normal',
          });
          if (!own) recordPassiveWindow('private', dmId, messageId, at, eventId);
          return;
        }

        // 6. QQ Guild reactions
        if (eventName === 'MESSAGE_REACTION_ADD' || eventName === 'MESSAGE_REACTION_REMOVE') {
          const guildId = typeof data?.guild_id === 'string' ? data.guild_id : '';
          const channelId = typeof data?.channel_id === 'string' ? data.channel_id : '';
          const targetId = typeof data?.target?.id === 'string' ? data.target.id : '';
          if (!channelId || !targetId) return;
          if (!guildAllowed(guildId)) return;
          const userId = typeof data?.user_id === 'string' ? data.user_id : undefined;
          const own = Boolean(userId && (userId === botGuildUserId || userId === accountId));
          const added = eventName === 'MESSAGE_REACTION_ADD';
          ctx.publish({
            key: `qqbot:${accountId}:channel:${channelId}:react:${added ? 'add' : 'rem'}:${targetId}:${userId ?? 'u'}:${data?.emoji?.type ?? ''}:${data?.emoji?.id ?? ''}:${eventId ?? seq ?? now()}`,
            kind: added ? 'notice:reaction_add' : 'notice:reaction_remove',
            at: now(),
            text: `${added ? 'Added' : 'Removed'} reaction ${data?.emoji?.id ?? ''} on message ${targetId}`,
            payload: { t: eventName, d: data, ...(eventId ? { id: eventId } : {}) },
            conversation: { type: 'channel', id: channelId },
            ...(userId ? { actor: userId } : {}),
            own,
            addressed: false,
            attention: 'ambient',
          });
          return;
        }

        // 7. Interactive button/menu callbacks (supplies interaction_id for ackInteraction)
        if (eventName === 'INTERACTION_CREATE') {
          const interactionId = typeof data?.id === 'string' ? data.id : '';
          if (!interactionId) return;
          const guildId = typeof data?.guild_id === 'string' ? data.guild_id : '';
          const channelId = typeof data?.channel_id === 'string' ? data.channel_id : '';
          const groupOpenId = typeof data?.group_openid === 'string' ? data.group_openid : '';
          const userOpenId = typeof data?.user_openid === 'string'
            ? data.user_openid
            : typeof data?.group_member_openid === 'string'
              ? data.group_member_openid
              : typeof data?.data?.resolved?.user_id === 'string'
                ? data.data.resolved.user_id
                : undefined;
          if ((guildId || channelId || data?.chat_type === 0) && !guildAllowed(guildId)) return;
          let conversation: { type: ConversationType; id: string } | undefined;
          if (groupOpenId) conversation = { type: 'group', id: groupOpenId };
          else if (channelId) conversation = { type: 'channel', id: channelId };
          else if (userOpenId) conversation = { type: 'private', id: userOpenId };
          const at = parseTimestampMs(data?.timestamp, now());
          const buttonData = typeof data?.data?.resolved?.button_data === 'string' ? data.data.resolved.button_data : '';
          const buttonId = typeof data?.data?.resolved?.button_id === 'string' ? data.data.resolved.button_id : '';
          const detail = [buttonId && `button=${buttonId}`, buttonData && `data=${buttonData.slice(0, 120)}`].filter(Boolean).join(' ');
          ctx.publish({
            key: `qqbot:${accountId}:interaction:${interactionId}`,
            kind: 'notice:interaction',
            at,
            text: `Interaction ${interactionId}${detail ? ` (${detail})` : ''}`,
            payload: { t: eventName, d: data, ...(eventId ? { id: eventId } : {}) },
            ...(conversation ? { conversation } : {}),
            ...(userOpenId ? { actor: userOpenId } : {}),
            own: false,
            addressed: true,
            attention: 'normal',
          });
          return;
        }

        // 8. QQ Guild / Channel / Member lifecycle events (matching default intents)
        if (eventName === 'GUILD_CREATE' || eventName === 'GUILD_UPDATE' || eventName === 'GUILD_DELETE') {
          const guildId = typeof data?.id === 'string' ? data.id : '';
          if (!guildId || !guildAllowed(guildId)) return;
          const at = parseTimestampMs(
            eventName === 'GUILD_CREATE' ? (data?.timestamp ?? data?.joined_at) : data?.timestamp,
            now(),
          );
          ctx.publish({
            key: `qqbot:${accountId}:guild:${guildId}:${eventName}:${eventId ?? seq ?? at}`,
            kind: `notice:${eventName.toLowerCase()}`,
            at,
            text: `${eventName} for guild ${guildId}${typeof data?.name === 'string' && data.name ? ` (${data.name})` : ''}`,
            payload: { t: eventName, d: data, ...(eventId ? { id: eventId } : {}) },
            own: false,
            addressed: false,
            attention: 'ambient',
          });
          return;
        }

        if (eventName === 'CHANNEL_CREATE' || eventName === 'CHANNEL_UPDATE' || eventName === 'CHANNEL_DELETE') {
          const guildId = typeof data?.guild_id === 'string' ? data.guild_id : '';
          const channelId = typeof data?.id === 'string' ? data.id : '';
          if (!channelId || !guildAllowed(guildId)) return;
          const at = parseTimestampMs(data?.timestamp, now());
          ctx.publish({
            key: `qqbot:${accountId}:channel:${channelId}:${eventName}:${eventId ?? seq ?? at}`,
            kind: `notice:${eventName.toLowerCase()}`,
            at,
            text: `${eventName} for channel ${channelId}${typeof data?.name === 'string' && data.name ? ` (${data.name})` : ''}`,
            payload: { t: eventName, d: data, ...(eventId ? { id: eventId } : {}) },
            conversation: { type: 'channel', id: channelId },
            own: false,
            addressed: false,
            attention: 'ambient',
          });
          return;
        }

        if (eventName === 'GUILD_MEMBER_ADD' || eventName === 'GUILD_MEMBER_UPDATE' || eventName === 'GUILD_MEMBER_REMOVE') {
          const guildId = typeof data?.guild_id === 'string' ? data.guild_id : '';
          const userId = typeof data?.user?.id === 'string' ? data.user.id : '';
          if (!guildId || !guildAllowed(guildId)) return;
          const at = parseTimestampMs(
            eventName === 'GUILD_MEMBER_ADD' ? (data?.timestamp ?? data?.joined_at) : data?.timestamp,
            now(),
          );
          const label = typeof data?.nick === 'string' && data.nick.trim()
            ? data.nick.trim()
            : typeof data?.user?.username === 'string' && data.user.username.trim()
              ? data.user.username.trim()
              : userId || 'member';
          ctx.publish({
            key: `qqbot:${accountId}:guild:${guildId}:member:${userId || 'unknown'}:${eventName}:${eventId ?? seq ?? at}`,
            kind: `notice:${eventName.toLowerCase()}`,
            at,
            text: `${eventName} in guild ${guildId}: ${label}`,
            payload: { t: eventName, d: data, ...(eventId ? { id: eventId } : {}) },
            ...(userId ? { actor: userId } : {}),
            ...(label && userId ? { actorName: label } : {}),
            own: false,
            addressed: false,
            attention: 'ambient',
          });
        }
      };

      // Native catalog registration (ADR-0022 / ADR-0023)
      ctx.catalog({
        version: QQ_BOT_API_VERSION,
        source: staticCatalog.source,
        actions: staticCatalog.actions,
        frequent: [...QQ_BOT_FREQUENT_OPERATIONS],
        staleActions: [...QQ_BOT_STALE_ACTIONS],
        endsThoughtActions: [...QQ_BOT_ENDS_THOUGHT_ACTIONS],
        promptNotes: [
          'Tencent Official QQ Bot uses AppID + OpenID identifiers (group_openid for QQ Groups, openid for C2C private chats, channel_id for QQ Guild channels, guild_id for Guild DMs).',
          'Passive replies automatically backfill the latest unexpired msg_id and increment msg_seq when omitted; pass host-resolved media_ref (e.g. drawing:<uuid>) on sendGroupMessage/sendC2CMessage (or file_image on Guild messages) to send media.',
        ],
        conversation: (operation, args) => conversationForOperation(operation, args),
        messageReferences: (operation, args, item) => {
          if (operation !== 'getChannelMessage') return [];
          return collectGuildMessageReferences(args, item);
        },
        execute: async (operation, args, signal) => {
          if (!client || !ready) {
            throw new ActionNotDispatchedError(`QQ Bot instance "${ctx.instanceId}" is not connected.`);
          }
          const spec = QQ_BOT_OPERATION_MAP.get(operation);
          if (!spec) {
            throw new ActionNotDispatchedError(`Unknown QQ Bot REST operation: ${operation}.`);
          }
          assertNoConflictingDestinationFields(spec, args);

          // Two-step media_ref send: validate upload permission, decode media, AND pin/reserve passive reply
          // context (msg_id + msg_seq) ONCE BEFORE issuing any external upload so invalid sequences never
          // transfer bytes and concurrent incoming messages cannot shift the reply target mid-flight.
          if (spec.groupOrC2CMessage && args.media_ref !== undefined && args.media === undefined) {
            const uploadOp = spec.groupOrC2CMessage === 'group' ? 'uploadGroupMedia' : 'uploadC2CMedia';
            if (!permitsOperation(ctx.permissions, uploadOp)) {
              throw new ActionNotDispatchedError(
                `Operation "${operation}" with media_ref requires "${uploadOp}" permission, which is not enabled.`,
              );
            }
            const targetKey = spec.groupOrC2CMessage === 'group' ? 'group_openid' : 'openid';
            const uploadArgs = client.buildMediaRefUploadArgs(
              spec.groupOrC2CMessage,
              args[targetKey],
              args.media_ref,
              args.media_file_type,
            );
            const sendBaseArgs: Record<string, unknown> = { ...args };
            delete sendBaseArgs.media_ref;
            delete sendBaseArgs.media_file_type;
            const pinnedSendArgs = preparePassiveAndProactive(operation, sendBaseArgs, { reserveSeq: true });

            const uploaded = await client.call(uploadOp, uploadArgs, signal);
            const fileInfo = typeof uploaded?.file_info === 'string' && uploaded.file_info.trim()
              ? uploaded.file_info.trim()
              : undefined;
            if (!fileInfo) {
              throw new NativeApiError(
                { message: 'QQ Bot media upload completed without file_info; outcome is unknown.' },
                'QQ Bot media upload completed without file_info; outcome is unknown.',
                'unknown',
              );
            }
            return client.call(operation, { ...pinnedSendArgs, msg_type: 7, media: { file_info: fileInfo } }, signal);
          }

          const prepared = preparePassiveAndProactive(operation, args, { reserveSeq: true });
          return client.call(operation, prepared, signal);
        },
      });

      // Local media encoding hook for gallery drawings, voice-tts clips, and host-managed media assets.
      ctx.encodeMedia(asset => `data:${asset.mimeType};base64,${Buffer.from(asset.data).toString('base64')}`);

      // Cross-app messaging.* capabilities
      const resolveCapabilityTarget = (
        args: Record<string, unknown>,
      ): { operation: 'sendGroupMessage' | 'sendC2CMessage' | 'sendChannelMessage' | 'sendDirectMessage'; targetFields: Record<string, string>; chatTarget: UserChatTarget } | undefined => {
        const convRaw = typeof args.conversation === 'string' ? args.conversation.trim() : '';
        if (convRaw) {
          const parsed = parseConversationRef(convRaw);
          if (!parsed || parsed.platform !== 'qqbot' || parsed.accountId !== accountId) return undefined;
          if (parsed.type === 'group') {
            return {
              operation: 'sendGroupMessage',
              targetFields: { group_openid: parsed.id },
              chatTarget: { instance: ctx.instanceId, type: 'group', id: parsed.id },
            };
          }
          if (parsed.type === 'private') {
            if (parsed.id.startsWith('dms:')) {
              const guildId = parsed.id.slice(4);
              return {
                operation: 'sendDirectMessage',
                targetFields: { guild_id: guildId },
                chatTarget: { instance: ctx.instanceId, type: 'private', id: parsed.id },
              };
            }
            return {
              operation: 'sendC2CMessage',
              targetFields: { openid: parsed.id },
              chatTarget: { instance: ctx.instanceId, type: 'private', id: parsed.id },
            };
          }
          if (parsed.type === 'channel') {
            return {
              operation: 'sendChannelMessage',
              targetFields: { channel_id: parsed.id },
              chatTarget: { instance: ctx.instanceId, type: 'channel', id: parsed.id },
            };
          }
        }
        const type = args.chatType === 'group' || args.chatType === 'private' || args.chatType === 'channel'
          ? args.chatType
          : undefined;
        const targetId = typeof args.targetId === 'string' && args.targetId.trim() ? args.targetId.trim() : undefined;
        if (type === 'group' && targetId) {
          return {
            operation: 'sendGroupMessage',
            targetFields: { group_openid: targetId },
            chatTarget: { instance: ctx.instanceId, type: 'group', id: targetId },
          };
        }
        if (type === 'private' && targetId) {
          if (targetId.startsWith('dms:')) {
            return {
              operation: 'sendDirectMessage',
              targetFields: { guild_id: targetId.slice(4) },
              chatTarget: { instance: ctx.instanceId, type: 'private', id: targetId },
            };
          }
          return {
            operation: 'sendC2CMessage',
            targetFields: { openid: targetId },
            chatTarget: { instance: ctx.instanceId, type: 'private', id: targetId },
          };
        }
        if (type === 'channel' && targetId) {
          return {
            operation: 'sendChannelMessage',
            targetFields: { channel_id: targetId },
            chatTarget: { instance: ctx.instanceId, type: 'channel', id: targetId },
          };
        }
        return undefined;
      };

      const requireTarget = (args: Record<string, unknown>) => {
        const resolved = resolveCapabilityTarget(args);
        if (!resolved) {
          throw new ActionNotDispatchedError(
            `Target must be a canonical qqbot:${accountId}:<group|private|channel>:<id> conversation ref or { chatType, targetId }.`,
          );
        }
        return resolved;
      };

      const canSendAny = (perms: AppContext['permissions']) =>
        permitsOperation(perms, 'sendGroupMessage')
        || permitsOperation(perms, 'sendC2CMessage')
        || permitsOperation(perms, 'sendChannelMessage')
        || permitsOperation(perms, 'sendDirectMessage');

      ctx.capability?.('messaging.sendText', {
        description: 'Send a text message to a QQ Group, C2C private chat, QQ Guild channel, or Guild DM.',
        allowed: canSendAny,
        chatTarget: args => resolveCapabilityTarget(args)?.chatTarget,
        execute: async (args, capCall) => {
          const target = requireTarget(args);
          const text = typeof args.text === 'string' && args.text.trim() ? args.text.trim() : undefined;
          if (!text) throw new ActionNotDispatchedError('messaging.sendText requires non-empty text.');
          return capCall.dispatch(target.operation, {
            ...target.targetFields,
            content: text,
          });
        },
      });

      ctx.capability?.('messaging.sendLink', {
        description: 'Share a titled link (with optional summary/note) to a QQ Bot conversation.',
        allowed: canSendAny,
        chatTarget: args => resolveCapabilityTarget(args)?.chatTarget,
        execute: async (args, capCall) => {
          const target = requireTarget(args);
          const url = typeof args.url === 'string' && args.url.trim() ? args.url.trim() : undefined;
          if (!url) throw new ActionNotDispatchedError('messaging.sendLink requires a non-empty url.');
          const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
          const note = typeof args.note === 'string' && args.note.trim() ? args.note.trim() : undefined;
          const summary = typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim() : undefined;
          const lines = [note, title, summary, url].filter(Boolean);
          return capCall.dispatch(target.operation, {
            ...target.targetFields,
            content: lines.join('\n'),
          });
        },
      });

      ctx.capability?.('messaging.sendMedia', {
        description: 'Send a host-resolved or remote media reference (image, video, audio, or document) to a QQ Bot conversation.',
        allowed: canSendAny,
        chatTarget: args => resolveCapabilityTarget(args)?.chatTarget,
        execute: async (args, capCall) => {
          const target = requireTarget(args);
          const mediaRef = typeof args.mediaRef === 'string' && args.mediaRef.trim() ? args.mediaRef.trim() : undefined;
          if (!mediaRef) throw new ActionNotDispatchedError('messaging.sendMedia requires a non-empty mediaRef.');
          const caption = typeof args.caption === 'string' && args.caption.trim() ? args.caption.trim() : undefined;
          const mediaType = typeof args.mediaType === 'string' ? args.mediaType : undefined;

          if (target.operation === 'sendChannelMessage' || target.operation === 'sendDirectMessage') {
            const isUrl = /^https?:\/\//i.test(mediaRef);
            return capCall.dispatch(target.operation, {
              ...target.targetFields,
              ...(isUrl ? { image: mediaRef } : { file_image: mediaRef }),
              ...(caption ? { content: caption } : {}),
            });
          }

          const fileType = mediaType === 'image'
            ? 1
            : mediaType === 'video'
              ? 2
              : mediaType === 'voice'
                ? 3
                : mediaType === 'document' || mediaType === 'audio'
                  ? 4
                  : undefined;

          return capCall.dispatch(target.operation, {
            ...target.targetFields,
            media_ref: mediaRef,
            ...(fileType !== undefined ? { media_file_type: fileType } : {}),
            ...(caption ? { content: caption } : {}),
          });
        },
      });

      ctx.capability?.('messaging.sendVoice', {
        description: 'Send a voice clip to a QQ Group or C2C chat (uses native SILK when available, optional silkEncoder transcoding, or configured fallback).',
        allowed: perms =>
          (permitsOperation(perms, 'sendGroupMessage') && permitsOperation(perms, 'uploadGroupMedia'))
          || (permitsOperation(perms, 'sendC2CMessage') && permitsOperation(perms, 'uploadC2CMedia')),
        chatTarget: args => resolveCapabilityTarget(args)?.chatTarget,
        execute: async (args, capCall) => {
          if (!client || !ready) {
            throw new ActionNotDispatchedError(`QQ Bot instance "${ctx.instanceId}" is not connected.`);
          }
          const target = requireTarget(args);
          if (target.operation !== 'sendGroupMessage' && target.operation !== 'sendC2CMessage') {
            throw new ActionNotDispatchedError('QQ Bot voice messages are supported in QQ Group and C2C conversations.');
          }
          const uploadOp = target.operation === 'sendGroupMessage' ? 'uploadGroupMedia' : 'uploadC2CMedia';
          if (!capCall.allowed(target.operation) || !capCall.allowed(uploadOp)) {
            throw new ActionNotDispatchedError(
              `messaging.sendVoice requires both "${uploadOp}" and "${target.operation}" permissions on "${ctx.instanceId}".`,
            );
          }
          const mediaRef = typeof args.mediaRef === 'string' && args.mediaRef.trim() ? args.mediaRef.trim() : undefined;
          if (!mediaRef) throw new ActionNotDispatchedError('messaging.sendVoice requires a non-empty mediaRef.');

          // Pin reply context and verify passive/proactive eligibility ONCE before transcoding or uploading bytes.
          const pinnedPassive = preparePassiveAndProactive(target.operation, target.targetFields, { reserveSeq: false });
          const pinnedMsgId = typeof pinnedPassive.msg_id === 'string' && pinnedPassive.msg_id.trim()
            ? pinnedPassive.msg_id.trim()
            : undefined;

          const resolved = capCall.resolveMedia(mediaRef);
          const { fileType, media } = await client.prepareVoiceUpload(resolved, capCall.signal);
          const uploaded = await capCall.dispatch(uploadOp, {
            ...target.targetFields,
            file_type: fileType,
            file_data: media.bytes.toString('base64'),
            srv_send_msg: false,
          }) as { file_info?: unknown } | undefined;
          const fileInfo = typeof uploaded?.file_info === 'string' && uploaded.file_info.trim()
            ? uploaded.file_info.trim()
            : undefined;
          if (!fileInfo) {
            throw new NativeApiError(
              { message: 'QQ Bot voice media upload completed without file_info; outcome is unknown.' },
              'QQ Bot voice media upload completed without file_info; outcome is unknown.',
              'unknown',
            );
          }
          const caption = typeof args.caption === 'string' && args.caption.trim() ? args.caption.trim() : undefined;
          return capCall.dispatch(target.operation, {
            ...target.targetFields,
            ...(pinnedMsgId ? { msg_id: pinnedMsgId } : {}),
            msg_type: 7,
            media: { file_info: fileInfo },
            ...(caption ? { content: caption } : {}),
          });
        },
      });

      ctx.display(createQqBotDisplayProjector(ctx.instanceId, apiBaseUrl, getBotIds, accountId));
      ctx.recordFormatter(createQqBotChatRecordFormatter(apiBaseUrl, getBotIds, accountId));

      // Inbound image perception (aligned 1-to-1 with record.ts via extractQqBotAttachments)
      ctx.images(event => {
        const activeClient = client;
        const data = (event.payload as { d?: any } | null)?.d;
        if (!data || !activeClient) return [];
        const images: AppEventImage[] = [];
        for (const att of extractQqBotAttachments(data.attachments, apiBaseUrl)) {
          if (att.kind !== 'image' || att.imageIndex === undefined || !att.url) continue;
          const label = `QQ image ${att.imageIndex} (${att.name}) from event ${event.id}`;
          images.push({
            label,
            viewLabel: label,
            dedupKey: data.id ? JSON.stringify([data.id, att.rawUrl ?? att.name]) : undefined,
            load: signal => activeClient.fetchAttachmentBytes(att.url!, maxFileBytes, signal),
          });
        }
        return images;
      });

      // Inbound native audio / video / PDF perception (ADR-0029, aligned 1-to-1 with record.ts)
      ctx.media(event => {
        const activeClient = client;
        const data = (event.payload as { d?: any } | null)?.d;
        if (!data || !activeClient) return [];
        const list: EventMedia[] = [];
        for (const att of extractQqBotAttachments(data.attachments, apiBaseUrl)) {
          if (att.mediaIndex === undefined || !att.url) continue;
          if (att.kind !== 'audio' && att.kind !== 'video' && att.kind !== 'document') continue;
          const targetUrl = att.url;
          list.push({
            kind: att.kind,
            bytes: att.size,
            load: async (limitBytes, signal) => {
              const res = await activeClient.fetchAttachmentBytes(targetUrl, Math.min(limitBytes, maxFileBytes), signal);
              if (!res) throw new Error('Unable to download QQ attachment within size limit.');
              return res;
            },
          });
        }
        return list;
      });

      // Operator diagnostics view (read-only)
      ctx.manage?.('status', () => ({
        receive,
        sandbox,
        authMode,
        apiBaseUrl,
        ready,
        connected,
        botGuildUserId: botGuildUserId ?? null,
        lastFatalError,
        webhook: webhookServer?.address ?? null,
        trackedPassiveConversations: Object.keys(passiveState.conversations).length,
      }), { readOnly: true });

      ctx.onStart(async () => {
        const tokenEnv = resolveTokenEnv(ctx, deps);
        const secret = ctx.credential(tokenEnv);
        if (!secret) {
          throw new Error(`QQ Bot instance "${ctx.instanceId}" is missing credential "${tokenEnv}".`);
        }

        tokenManager = new QqBotTokenManager({
          appId: accountId,
          secret,
          authMode,
          tokenUrl,
          fetcher: deps?.fetcher,
          now,
        });

        client = new QqBotRestClient({
          apiBaseUrl,
          tokenManager,
          fetcher: deps?.fetcher,
          maxFileBytes,
          silkEncoder,
          nonSilkVoiceFallback,
          authorizeUpload: uploadOp => {
            if (!permitsOperation(ctx.permissions, uploadOp)) {
              throw new ActionNotDispatchedError(`Operation "${uploadOp}" is not permitted on "${ctx.instanceId}".`);
            }
          },
        });

        // Verify credential exchange / connectivity before opening event receiver.
        await tokenManager.getAccessToken(ctx.signal);

        if (receive === 'webhook') {
          // Best-effort lookup of Guild bot user ID so leading <@!botId> mentions normalize in webhook mode too.
          try {
            const me = await client.call('getMe', {}, ctx.signal);
            if (typeof me?.id === 'string' && me.id.trim()) {
              botGuildUserId = me.id.trim();
            }
          } catch {
            /* ignore if proxy/gateway does not expose /users/@me */
          }

          webhookServer = new QqBotWebhookServer({
            host: webhookHost,
            port: webhookPort,
            path: webhookPath,
            secret,
            requireSignedValidation: webhookRequireSignedValidation,
            onDispatch: handleDispatch,
            onLog: (level, message) => ctx.log(level, message),
            maxTimestampSkewSeconds: deps?.maxWebhookTimestampSkewSeconds,
            nowSeconds: () => Math.floor(now() / 1000),
          });
          const bound = await webhookServer.start(ctx.signal);
          ready = true;
          connected = true;
          lastFatalError = null;
          ctx.log('info', `QQ Bot webhook listening on http://${bound.host}:${bound.port}${bound.path}`);
        } else {
          const resolveUrl = async (signal?: AbortSignal) => {
            if (explicitGatewayUrl) return explicitGatewayUrl;
            const res = await client!.call('getGateway', {}, signal);
            if (typeof res?.url !== 'string' || !res.url.trim()) {
              throw new Error('QQ Bot GET /gateway did not return a WebSocket url.');
            }
            return res.url.trim();
          };
          gateway = new QqBotGatewayClient({
            resolveGatewayUrl: resolveUrl,
            tokenManager,
            intents,
            onDispatch: handleDispatch,
            onStateChange: isConnected => {
              connected = isConnected;
            },
            onFatalClose: (_code, message) => {
              ready = false;
              connected = false;
              lastFatalError = message;
            },
            onReconnect: resumed => {
              if (!resumed) {
                ctx.publish({
                  key: `qqbot:${accountId}:gap:${now()}`,
                  kind: 'perception_gap',
                  at: now(),
                  text: 'QQ Bot gateway reconnected with a fresh session; events during disconnect may have been missed.',
                  payload: { resumed: false },
                  own: false,
                  addressed: false,
                  attention: 'transport',
                });
              }
            },
            onLog: (level, message) => ctx.log(level, message),
            WebSocketImpl: deps?.WebSocketImpl,
            connectTimeoutMs: deps?.connectTimeoutMs,
            reconnectBaseDelayMs: deps?.reconnectBaseDelayMs,
          });
          await gateway.connect(ctx.signal);
          ready = true;
          connected = true;
          lastFatalError = null;
          ctx.log('info', `QQ Bot WebSocket gateway connected (AppID ${accountId}, sandbox=${sandbox}).`);
        }
      });

      ctx.onDispose(async () => {
        ready = false;
        connected = false;
        gateway?.close();
        gateway = undefined;
        await webhookServer?.close();
        webhookServer = undefined;
        tokenManager?.invalidate();
        tokenManager = undefined;
        client = undefined;
      });
    },
  });
}

export default createQqBotApp();
