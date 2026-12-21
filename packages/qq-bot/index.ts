import {
  ActionNotDispatchedError,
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
  safeQqBotAttachmentUrl,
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
  inferQqFileType,
  isSilkAudio,
  safeQqBotAttachmentUrl,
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
      authMode: { type: 'string', enum: ['oauth2', 'static'], title: 'Authentication Mode' },
      apiBaseUrl: { type: 'string', title: 'OpenAPI Base URL' },
      tokenUrl: { type: 'string', minLength: 1, format: 'http-url', title: 'Access Token URL' },
      gatewayUrl: { type: 'string', title: 'Gateway WebSocket URL Override' },
      intents: { type: 'integer', minimum: 0, maximum: 2_147_483_647, title: 'Gateway Intents' },
      webhookHost: { type: 'string', minLength: 1, title: 'Webhook Bind Host' },
      webhookPort: { type: 'integer', minimum: 0, maximum: 65535, title: 'Webhook Bind Port' },
      webhookPath: { type: 'string', minLength: 1, pattern: '^/', title: 'Webhook Path' },
      allowProactive: { type: 'boolean', title: 'Allow Proactive Messages' },
      passiveWindowMs: { type: 'integer', minimum: 1000, maximum: 3_600_000, title: 'Passive Reply Window (ms)' },
      allowGuildIds: { type: 'array', items: { type: 'string', pattern: '^[0-9A-Za-z_-]{1,64}$' }, title: 'Allowed Guild IDs' },
      maxFileBytes: { type: 'integer', minimum: 1, maximum: 104_857_600, title: 'Max File Bytes' },
      silkEncoder: { type: 'array', items: { type: 'string', minLength: 1 }, title: 'Optional SILK Encoder Command' },
      nonSilkVoiceFallback: { type: 'string', enum: ['file', 'error'], title: 'Non-SILK Voice Fallback' },
    },
  },
};

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_TRACKED_MSG_SEQS = 200;
const MAX_TRACKED_PASSIVE_CONVERSATIONS = 200;

interface PassiveRecord {
  msgId: string;
  at: number;
  eventId?: string;
}

interface PassiveState {
  conversations: Record<string, PassiveRecord>;
  msgSeq: Record<string, number>;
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

function summarizeIncomingMessage(data: any): string {
  const content = typeof data?.content === 'string' ? data.content.trim() : '';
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

function stripGuildMentionPrefix(content: string, botUserId?: string): string {
  if (!botUserId) return content;
  return content.replace(new RegExp(`<@!?${botUserId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}>`, 'g'), '').trim();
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
      const authMode: QqBotAuthMode = ctx.settings.authMode === 'static' ? 'static' : 'oauth2';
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

      // Persistent passive msg_id & monotonic msg_seq tracking (survives restarts to prevent duplicate msg_seq rejections).
      const PASSIVE_STORAGE_KEY = 'passive_state';
      const loadPassiveState = (): PassiveState => {
        if (!ctx.signal.aborted) {
          try {
            const raw = ctx.storage.get<unknown>(PASSIVE_STORAGE_KEY);
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
              const obj = raw as Record<string, unknown>;
              return {
                conversations: obj.conversations && typeof obj.conversations === 'object' && !Array.isArray(obj.conversations)
                  ? { ...(obj.conversations as Record<string, PassiveRecord>) }
                  : {},
                msgSeq: obj.msgSeq && typeof obj.msgSeq === 'object' && !Array.isArray(obj.msgSeq)
                  ? { ...(obj.msgSeq as Record<string, number>) }
                  : {},
              };
            }
          } catch {
            /* ignore */
          }
        }
        return { conversations: {}, msgSeq: {} };
      };
      const passiveState: PassiveState = loadPassiveState();

      const persistPassiveState = () => {
        if (ctx.signal.aborted) return;
        const convKeys = Object.keys(passiveState.conversations);
        if (convKeys.length > MAX_TRACKED_PASSIVE_CONVERSATIONS) {
          const sorted = convKeys.sort((a, b) => (passiveState.conversations[a]?.at ?? 0) - (passiveState.conversations[b]?.at ?? 0));
          for (const key of sorted.slice(0, convKeys.length - MAX_TRACKED_PASSIVE_CONVERSATIONS)) {
            delete passiveState.conversations[key];
          }
        }
        const seqKeys = Object.keys(passiveState.msgSeq);
        if (seqKeys.length > MAX_TRACKED_MSG_SEQS) {
          for (const key of seqKeys.slice(0, seqKeys.length - MAX_TRACKED_MSG_SEQS)) {
            delete passiveState.msgSeq[key];
          }
        }
        try {
          ctx.storage.set(PASSIVE_STORAGE_KEY, passiveState);
        } catch {
          /* ignore */
        }
      };

      const recordPassiveWindow = (type: ConversationType, id: string, msgId: string, at: number, eventId?: string) => {
        if (!msgId) return;
        const ref = conversationRef({ platform: 'qqbot', accountId }, type, id);
        passiveState.conversations[ref] = { msgId, at, ...(eventId ? { eventId } : {}) };
        persistPassiveState();
      };

      const allocateMsgSeq = (msgId: string): number => {
        const next = (passiveState.msgSeq[msgId] ?? 0) + 1;
        passiveState.msgSeq[msgId] = next;
        persistPassiveState();
        return next;
      };

      const activePassiveMsgId = (type: ConversationType, id: string): string | undefined => {
        const ref = conversationRef({ platform: 'qqbot', accountId }, type, id);
        const entry = passiveState.conversations[ref];
        if (!entry) return undefined;
        if (now() - entry.at > passiveWindowMs) return undefined;
        return entry.msgId;
      };

      const conversationForOperation = (
        operation: string,
        args: Record<string, unknown>,
      ): { type: ConversationType; id: string } | undefined => {
        if (typeof args.group_openid === 'string' && args.group_openid) {
          return { type: 'group', id: args.group_openid };
        }
        if (typeof args.openid === 'string' && args.openid) {
          return { type: 'private', id: args.openid };
        }
        if (operation === 'sendDirectMessage' || operation === 'recallDirectMessage') {
          if (typeof args.guild_id === 'string' && args.guild_id) {
            return { type: 'private', id: `dms:${args.guild_id}` };
          }
        }
        if (typeof args.channel_id === 'string' && args.channel_id) {
          return { type: 'channel', id: args.channel_id };
        }
        return undefined;
      };

      const applyPassiveReplyRules = (operation: string, rawArgs: Record<string, unknown>): Record<string, unknown> => {
        const spec = QQ_BOT_OPERATION_MAP.get(operation);
        if (!spec || (!spec.groupOrC2CMessage && !spec.guildMessage)) return rawArgs;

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

        if (spec.groupOrC2CMessage && effectiveMsgId && args.msg_seq === undefined) {
          args.msg_seq = allocateMsgSeq(effectiveMsgId);
        }

        const isWakeup = spec.groupOrC2CMessage === 'c2c' && args.is_wakeup === true;
        if (!effectiveMsgId && !effectiveEventId && !isWakeup && !allowProactive) {
          throw new ActionNotDispatchedError(
            `Proactive QQ Bot sending is disabled (settings.allowProactive=false) and no unexpired passive msg_id is available for ${operation}.`,
          );
        }

        return args;
      };

      const handleDispatch = (eventName: string, data: any, seq: number | null, eventId?: string) => {
        if (eventName === 'READY') {
          if (typeof data?.user?.id === 'string' && data.user.id) {
            botGuildUserId = data.user.id;
          }
          return;
        }

        // 1. QQ Group @ / full messages
        if (eventName === 'GROUP_AT_MESSAGE_CREATE' || eventName === 'GROUP_MESSAGE_CREATE') {
          const groupOpenId = typeof data?.group_openid === 'string' ? data.group_openid : '';
          const messageId = typeof data?.id === 'string' ? data.id : '';
          if (!groupOpenId || !messageId) return;
          const actorId = typeof data?.author?.member_openid === 'string' ? data.author.member_openid : undefined;
          const at = parseTimestampMs(data?.timestamp, now());
          recordPassiveWindow('group', groupOpenId, messageId, at, eventId);
          ctx.publish({
            key: `qqbot:${accountId}:group:${groupOpenId}:msg:${messageId}`,
            kind: 'message',
            at,
            text: summarizeIncomingMessage(data),
            payload: { t: eventName, d: data, ...(eventId ? { id: eventId } : {}) },
            conversation: { type: 'group', id: groupOpenId },
            ...(actorId ? { actor: actorId } : {}),
            messageId,
            own: false,
            addressed: eventName === 'GROUP_AT_MESSAGE_CREATE',
            attention: 'normal',
          });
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
          recordPassiveWindow('private', userOpenId, messageId, at, eventId);
          ctx.publish({
            key: `qqbot:${accountId}:c2c:${userOpenId}:msg:${messageId}`,
            kind: 'message',
            at,
            text: summarizeIncomingMessage(data),
            payload: { t: eventName, d: data, ...(eventId ? { id: eventId } : {}) },
            conversation: { type: 'private', id: userOpenId },
            actor: userOpenId,
            messageId,
            own: false,
            addressed: true,
            attention: 'normal',
          });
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
          if (guildId && allowGuilds.size > 0 && !allowGuilds.has(guildId)) return;
          const authorId = typeof data?.author?.id === 'string' ? data.author.id : undefined;
          const authorName = typeof data?.member?.nick === 'string' && data.member.nick.trim()
            ? data.member.nick.trim()
            : typeof data?.author?.username === 'string' && data.author.username.trim()
              ? data.author.username.trim()
              : undefined;
          const own = Boolean(authorId && (authorId === botGuildUserId || authorId === accountId));
          const at = parseTimestampMs(data?.timestamp, now());
          if (!own) recordPassiveWindow('channel', channelId, messageId, at, eventId);
          const mentionsBot = eventName === 'AT_MESSAGE_CREATE'
            || (Array.isArray(data?.mentions) && data.mentions.some((m: any) => String(m?.id ?? '') === botGuildUserId || String(m?.id ?? '') === accountId));
          ctx.publish({
            key: `qqbot:${accountId}:channel:${channelId}:msg:${messageId}`,
            kind: 'message',
            at,
            text: summarizeIncomingMessage({ ...data, content: stripGuildMentionPrefix(String(data?.content ?? ''), botGuildUserId) }),
            payload: { t: eventName, d: data, ...(eventId ? { id: eventId } : {}) },
            conversation: { type: 'channel', id: channelId },
            ...(authorId ? { actor: authorId } : {}),
            ...(authorName ? { actorName: authorName } : {}),
            messageId,
            own,
            addressed: !own && mentionsBot,
            attention: 'normal',
          });
          return;
        }

        // 5. QQ Guild Direct Messages (DMS)
        if (eventName === 'DIRECT_MESSAGE_CREATE') {
          const guildId = typeof data?.guild_id === 'string' ? data.guild_id : '';
          const messageId = typeof data?.id === 'string' ? data.id : '';
          if (!guildId || !messageId) return;
          const authorId = typeof data?.author?.id === 'string' ? data.author.id : undefined;
          const authorName = typeof data?.author?.username === 'string' && data.author.username.trim()
            ? data.author.username.trim()
            : undefined;
          const own = Boolean(authorId && (authorId === botGuildUserId || authorId === accountId));
          const dmId = `dms:${guildId}`;
          const at = parseTimestampMs(data?.timestamp, now());
          if (!own) recordPassiveWindow('private', dmId, messageId, at, eventId);
          ctx.publish({
            key: `qqbot:${accountId}:dms:${guildId}:msg:${messageId}`,
            kind: 'message',
            at,
            text: summarizeIncomingMessage(data),
            payload: { t: eventName, d: data, ...(eventId ? { id: eventId } : {}) },
            conversation: { type: 'private', id: dmId },
            ...(authorId ? { actor: authorId } : {}),
            ...(authorName ? { actorName: authorName } : {}),
            messageId,
            own,
            addressed: !own,
            attention: 'normal',
          });
          return;
        }

        // 6. QQ Guild reactions
        if (eventName === 'MESSAGE_REACTION_ADD' || eventName === 'MESSAGE_REACTION_REMOVE') {
          const guildId = typeof data?.guild_id === 'string' ? data.guild_id : '';
          const channelId = typeof data?.channel_id === 'string' ? data.channel_id : '';
          const targetId = typeof data?.target?.id === 'string' ? data.target.id : '';
          if (!channelId || !targetId) return;
          if (guildId && allowGuilds.size > 0 && !allowGuilds.has(guildId)) return;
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
          'Passive replies automatically backfill the latest unexpired msg_id and increment msg_seq when omitted; pass media_ref on sendGroupMessage/sendC2CMessage (or file_image on Guild messages) to send drawings or local media.',
        ],
        conversation: (operation, args) => conversationForOperation(operation, args),
        execute: async (operation, args, signal) => {
          if (!client || !ready) {
            throw new ActionNotDispatchedError(`QQ Bot instance "${ctx.instanceId}" is not connected.`);
          }
          const prepared = applyPassiveReplyRules(operation, args);
          return client.call(operation, prepared, signal);
        },
      });

      // Local media encoding hook for gallery drawings, voice-tts clips, and local attachments.
      // Encode as a standard data URI string so string-typed schema fields (media_ref, file_data, file_image)
      // pass host schema validation cleanly while preserving MIME type and raw bytes.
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
        description: 'Send a local or remote media reference (image, video, audio, or document) to a QQ Bot conversation.',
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
        allowed: perms => permitsOperation(perms, 'sendGroupMessage') || permitsOperation(perms, 'sendC2CMessage'),
        chatTarget: args => resolveCapabilityTarget(args)?.chatTarget,
        execute: async (args, capCall) => {
          if (!client || !ready) {
            throw new ActionNotDispatchedError(`QQ Bot instance "${ctx.instanceId}" is not connected.`);
          }
          const target = requireTarget(args);
          if (target.operation !== 'sendGroupMessage' && target.operation !== 'sendC2CMessage') {
            throw new ActionNotDispatchedError('QQ Bot voice messages are supported in QQ Group and C2C conversations.');
          }
          const mediaRef = typeof args.mediaRef === 'string' && args.mediaRef.trim() ? args.mediaRef.trim() : undefined;
          if (!mediaRef) throw new ActionNotDispatchedError('messaging.sendVoice requires a non-empty mediaRef.');
          const resolved = capCall.resolveMedia(mediaRef);
          const { fileType, media } = await client.prepareVoiceUpload(resolved, capCall.signal);
          const uploadOp = target.operation === 'sendGroupMessage' ? 'uploadGroupMedia' : 'uploadC2CMedia';
          const uploaded = await client.call(uploadOp, {
            ...target.targetFields,
            file_type: fileType,
            file_data: media.bytes.toString('base64'),
            srv_send_msg: false,
          }, capCall.signal);
          const fileInfo = typeof uploaded?.file_info === 'string' ? uploaded.file_info : undefined;
          if (!fileInfo) {
            throw new ActionNotDispatchedError('QQ Bot voice media upload did not return file_info.');
          }
          const caption = typeof args.caption === 'string' && args.caption.trim() ? args.caption.trim() : undefined;
          return capCall.dispatch(target.operation, {
            ...target.targetFields,
            msg_type: 7,
            media: { file_info: fileInfo },
            ...(caption ? { content: caption } : {}),
          });
        },
      });

      ctx.display(createQqBotDisplayProjector(ctx.instanceId, apiBaseUrl));
      ctx.recordFormatter(createQqBotChatRecordFormatter(apiBaseUrl));

      // Inbound image perception
      ctx.images(event => {
        const activeClient = client;
        const data = (event.payload as { d?: any } | null)?.d;
        if (!data || !activeClient || !Array.isArray(data.attachments)) return [];
        const images: AppEventImage[] = [];
        let idx = 0;
        for (const att of data.attachments.slice(0, 10)) {
          const rawType = typeof att?.content_type === 'string' ? att.content_type.split(';')[0]!.trim().toLowerCase() : '';
          if (!IMAGE_MIMES.has(rawType)) continue;
          const safeUrl = safeQqBotAttachmentUrl(att?.url, apiBaseUrl);
          if (!safeUrl) continue;
          const name = typeof att?.filename === 'string' && att.filename ? att.filename : `image_${idx}`;
          const label = `QQ image ${idx} (${name}) from event ${event.id}`;
          idx++;
          images.push({
            label,
            viewLabel: label,
            dedupKey: data.id ? JSON.stringify([data.id, att.url ?? name]) : undefined,
            load: signal => activeClient.fetchAttachmentBytes(safeUrl, maxFileBytes, signal),
          });
        }
        return images;
      });

      // Inbound native audio / video / PDF perception (ADR-0029)
      ctx.media(event => {
        const activeClient = client;
        const data = (event.payload as { d?: any } | null)?.d;
        if (!data || !activeClient || !Array.isArray(data.attachments)) return [];
        const list: EventMedia[] = [];
        for (const att of data.attachments.slice(0, 10)) {
          const rawType = typeof att?.content_type === 'string' ? att.content_type.split(';')[0]!.trim().toLowerCase() : '';
          const safeUrl = safeQqBotAttachmentUrl(att?.url, apiBaseUrl);
          if (!safeUrl) continue;
          let kind: EventMedia['kind'] | undefined;
          if (rawType.startsWith('audio/') && !rawType.includes('silk') && !rawType.includes('amr')) kind = 'audio';
          else if (rawType.startsWith('video/')) kind = 'video';
          else if (rawType === 'application/pdf') kind = 'document';
          if (!kind) continue;
          list.push({
            kind,
            bytes: typeof att?.size === 'number' && Number.isFinite(att.size) ? att.size : undefined,
            load: async (limitBytes, signal) => {
              const res = await activeClient.fetchAttachmentBytes(safeUrl, Math.min(limitBytes, maxFileBytes), signal);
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
        });

        // Verify credential exchange / connectivity before opening event receiver.
        await tokenManager.getAccessToken(ctx.signal);

        if (receive === 'webhook') {
          webhookServer = new QqBotWebhookServer({
            host: webhookHost,
            port: webhookPort,
            path: webhookPath,
            secret,
            onDispatch: handleDispatch,
            onLog: (level, message) => ctx.log(level, message),
            maxTimestampSkewSeconds: deps?.maxWebhookTimestampSkewSeconds,
            nowSeconds: () => Math.floor(now() / 1000),
          });
          const bound = await webhookServer.start(ctx.signal);
          ready = true;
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
          ctx.log('info', `QQ Bot WebSocket gateway connected (AppID ${accountId}, sandbox=${sandbox}).`);
        }
      });

      ctx.onDispose(async () => {
        ready = false;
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
