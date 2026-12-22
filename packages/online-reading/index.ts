import { setTimeout as delay } from 'node:timers/promises';
import {
  ActionNotDispatchedError,
  parseConversationRef,
  type AppActionResult,
  type AppCall,
  type AppContext,
  type AppDeclarativeViewData,
  type AppDeclarativeViewItem,
  type AppInspector,
  type MediaLocation,
  type UserChatTarget,
} from '../../src/app-sdk.js';

export type AppStorage = AppContext['storage'];
export const networkDefaults = { timeoutMs: 20_000, requestGapMs: 1500, requestsPerDay: 120, cooldownMs: 900_000 };
export type NetworkSettings = typeof networkDefaults;
export interface ReadingItem {
  id: string; title: string; url: string; author: string;
  description?: string; cover?: string; locator?: Record<string, string>;
  noteType?: string; category?: string; durationSeconds?: number;
}
export interface ReadingEntry extends ReadingItem {
  discoveredAt: number; readAt?: number; sourceId?: string;
  cursor?: Record<string, number>; note?: string;
  platformFavorite?: { saved: boolean; checkedAt: number; collectionId?: number };
  platformLike?: { liked: boolean; checkedAt: number };
}
export interface Reading {
  item: ReadingItem; cursor?: Record<string, number>; content: Record<string, unknown>; imageUrls?: string[];
}
export interface OnlineReader {
  browse(query: string | undefined, page: number, signal?: AbortSignal): Promise<{ items: ReadingItem[]; more: boolean; mode: string }>;
  read(input: string, previous: ReadingEntry | undefined, restart: boolean, signal?: AbortSignal): Promise<Reading>;
  favorite(item: ReadingEntry, saved: boolean, call: AppCall): Promise<FavoriteResult>;
  like(item: ReadingEntry, liked: boolean, call: AppCall): Promise<LikeResult>;
  /** The video a recorded reading found, which the host fetches or cuts from where `locate` says it is now. */
  video?(reading: Record<string, unknown>): { seconds?: number; locate(signal: AbortSignal): Promise<MediaLocation> } | undefined;
}
export interface FavoriteResult { confirmed: boolean; saved: boolean; collectionId?: number; unchanged?: boolean; action?: AppActionResult }
export interface LikeResult { confirmed: boolean; liked: boolean; unchanged?: boolean; action?: AppActionResult }

/**
 * Resolve an instance's effective credential environment variable name.
 * Precedence: explicit instance `tokenEnv` -> configured settings credential field -> `defaultEnv`.
 */
export function resolveCredentialEnv(
  ctx: AppContext,
  settingsField: unknown,
  defaultEnv: string,
  hasAccountDefault = false,
): string {
  const explicitSettings = typeof settingsField === 'string' && settingsField.trim() ? settingsField.trim() : undefined;
  if (ctx.tokenEnv && (!hasAccountDefault || ctx.tokenEnv !== defaultEnv)) return ctx.tokenEnv;
  if (explicitSettings && explicitSettings !== defaultEnv) return explicitSettings;
  return ctx.tokenEnv ?? explicitSettings ?? defaultEnv;
}

export type SharePlatform = string;
type LegacySharePlatform = 'discord' | 'telegram' | 'qq';
type SendOperation = 'send_group_msg' | 'send_private_msg';
export type ChatShareOperation = 'createMessage' | 'sendMessage' | SendOperation;

/** Where a share goes across any chat app providing `messaging.sendLink` (or legacy Discord/Telegram/QQ fields). */
export interface ChatShareArgs {
  conversation?: string;
  platform?: SharePlatform;
  instance?: string;
  channel_id?: string;
  chat_id?: number | string;
  message_thread_id?: number;
  group_id?: number;
  user_id?: number;
}

export interface ResolvedChatShareTarget {
  platform: SharePlatform;
  instance: string;
  operation: ChatShareOperation | 'messaging.sendLink';
  capability?: 'messaging.sendLink';
  viaCapability?: boolean;
  target: Record<string, unknown>;
  chat?: UserChatTarget;
  formatTextPayload(text: string): Record<string, unknown>;
  extractMessageId(receipt: Record<string, unknown> | null): string | number | undefined;
}

export const chatShareParameters = {
  conversation: {
    type: 'string',
    minLength: 1,
    maxLength: 256,
    description: 'Canonical conversation reference (e.g. "<platform>:<accountId>:<type>:<id>") for any chat app providing messaging.sendLink',
  },
  platform: {
    type: 'string',
    minLength: 1,
    maxLength: 64,
    description: 'Optional platform disambiguator (e.g. discord, telegram, qq, or another chat app platform)',
  },
  channel_id: { type: 'string', pattern: '^[1-9][0-9]{16,20}$', description: 'Target Discord channel, thread, or DM channel ID (Snowflake)' },
  chat_id: { anyOf: [{ type: 'integer' }, { type: 'string', minLength: 1, maxLength: 128 }], description: 'Target Telegram chat ID or @username' },
  message_thread_id: { type: 'integer', minimum: 1, description: 'Optional Telegram forum topic ID (only valid with chat_id)' },
  group_id: { type: 'integer', minimum: 1, description: 'Target QQ group ID' },
  user_id: { type: 'integer', minimum: 1, description: 'Target QQ friend user ID' },
  instance: { type: 'string', minLength: 1, maxLength: 64, description: 'Chat app instance ID (optional when only one matching instance can send the share)' },
};

const PLATFORM_LABELS: Readonly<Record<LegacySharePlatform, string>> = {
  discord: 'Discord',
  telegram: 'Telegram',
  qq: 'QQ',
};

function extractGenericMessageId(receipt: Record<string, unknown> | null): string | number | undefined {
  if (!receipt || typeof receipt !== 'object') return undefined;
  if (typeof receipt.message_id === 'number' || (typeof receipt.message_id === 'string' && receipt.message_id)) {
    return receipt.message_id;
  }
  if ((typeof receipt.id === 'string' && receipt.id) || typeof receipt.id === 'number') {
    return receipt.id;
  }
  return undefined;
}

/** Whether any active chat app instance provides `messaging.sendLink` (or legacy chat send operations). */
export function canShareInChat(apps: AppInspector): boolean {
  if (typeof apps.providers === 'function' && apps.providers('messaging.sendLink').length > 0) {
    return true;
  }
  return apps.list().some(item =>
    (item.platform === 'discord' && apps.allowed(item.instanceId, 'createMessage'))
    || (item.platform === 'telegram' && apps.allowed(item.instanceId, 'sendMessage'))
    || (item.platform === 'qq' && (apps.allowed(item.instanceId, 'send_group_msg') || apps.allowed(item.instanceId, 'send_private_msg'))),
  );
}

/** Resolve and validate the target conversation + app instance + permission via capability discovery or legacy fields. */
export function chatShareTarget(apps: AppInspector, args: ChatShareArgs): ResolvedChatShareTarget {
  const targetCount =
    Number(args.conversation !== undefined)
    + Number(args.channel_id !== undefined)
    + Number(args.chat_id !== undefined)
    + Number(args.group_id !== undefined)
    + Number(args.user_id !== undefined);
  if (targetCount !== 1) {
    throw new Error('Specify exactly one target: conversation, channel_id (Discord), chat_id (Telegram), group_id (QQ group), or user_id (QQ private).');
  }
  if (args.message_thread_id !== undefined && args.chat_id === undefined) {
    throw new Error('message_thread_id can only be specified together with chat_id (Telegram).');
  }

  const providers = typeof apps.providers === 'function' ? apps.providers('messaging.sendLink') : [];
  const providerSet = new Set(providers.map(item => item.instanceId));

  // Universal capability path: works with ANY chat app providing `messaging.sendLink`.
  if (args.conversation !== undefined) {
    const conv = args.conversation.trim();
    if (!conv) throw new Error('conversation must not be blank.');
    const parsed = parseConversationRef(conv);
    if (args.platform && parsed && args.platform !== parsed.platform) {
      throw new Error(`Target conversation conflicts with platform "${args.platform}".`);
    }

    const buildCapabilityResult = (provider: (typeof providers)[number]): ResolvedChatShareTarget => {
      const target = { conversation: conv };
      const chat = apps.capabilityTarget?.(provider.instanceId, 'messaging.sendLink', target)
        ?? (parsed ? { instance: provider.instanceId, type: parsed.type, id: parsed.id } : undefined);
      return {
        platform: provider.platform ?? parsed?.platform ?? args.platform ?? provider.appId,
        instance: provider.instanceId,
        operation: 'messaging.sendLink',
        capability: 'messaging.sendLink',
        viaCapability: true,
        target,
        ...(chat ? { chat } : {}),
        formatTextPayload: text => ({ conversation: conv, text }),
        extractMessageId: extractGenericMessageId,
      };
    };

    if (args.instance !== undefined) {
      const provider = providers.find(item => item.instanceId === args.instance);
      if (provider) {
        if (parsed && provider.platform && provider.platform !== parsed.platform) {
          throw new Error(`Conversation platform "${parsed.platform}" does not match app instance ${args.instance} (${provider.platform}).`);
        }
        if (parsed && provider.accountId && provider.accountId !== parsed.accountId) {
          throw new Error(`Conversation account "${parsed.accountId}" does not match app instance ${args.instance} (${provider.accountId}).`);
        }
        return buildCapabilityResult(provider);
      }
      // Fallback for legacy instances (such as mock QQ fixtures without ctx.capability).
      if (parsed?.platform === 'qq' && (parsed.type === 'group' || parsed.type === 'private') && /^[1-9]\d*$/.test(parsed.id)) {
        return chatShareTarget(apps, {
          instance: args.instance,
          platform: args.platform,
          ...(parsed.type === 'group' ? { group_id: Number(parsed.id) } : { user_id: Number(parsed.id) }),
        });
      }
      throw new Error(`Chat app instance ${args.instance} is not available or does not provide messaging.sendLink.`);
    }

    const eligible = parsed
      ? providers.filter(item =>
          item.platform === parsed.platform && (!item.accountId || item.accountId === parsed.accountId),
        )
      : args.platform
        ? providers.filter(item => item.platform === args.platform)
        : providers;

    if (eligible.length > 1) {
      throw new Error(`Multiple chat app instances can send this share (${eligible.map(item => item.instanceId).join(', ')}); specify instance.`);
    }
    if (eligible[0]) {
      return buildCapabilityResult(eligible[0]);
    }
    // Fallback for legacy QQ instances when no capability provider matched.
    if (parsed?.platform === 'qq' && (parsed.type === 'group' || parsed.type === 'private') && /^[1-9]\d*$/.test(parsed.id)) {
      return chatShareTarget(apps, {
        platform: args.platform,
        ...(parsed.type === 'group' ? { group_id: Number(parsed.id) } : { user_id: Number(parsed.id) }),
      });
    }
    throw new Error(`No chat app instance providing messaging.sendLink matches conversation "${conv}".`);
  }

  // Legacy platform target fields (`channel_id`, `chat_id`, `group_id`, `user_id`), preferring capability dispatch when provided.
  const platform: LegacySharePlatform = args.channel_id !== undefined
    ? 'discord'
    : args.chat_id !== undefined
      ? 'telegram'
      : 'qq';
  if (args.platform && args.platform !== platform) {
    throw new Error(`Target field conflicts with platform "${args.platform}".`);
  }
  const operation: ChatShareOperation = platform === 'discord'
    ? 'createMessage'
    : platform === 'telegram'
      ? 'sendMessage'
      : args.group_id !== undefined
        ? 'send_group_msg'
        : 'send_private_msg';
  const label = PLATFORM_LABELS[platform];

  const platformInstances = new Map<string, { instanceId: string }>();
  for (const provider of providers) {
    if (provider.platform === platform) platformInstances.set(provider.instanceId, provider);
  }
  for (const item of apps.list({ platform })) {
    if (!platformInstances.has(item.instanceId)) platformInstances.set(item.instanceId, item);
  }

  const instanceAllowedForTarget = (instanceId: string): boolean => {
    if (providerSet.has(instanceId)) {
      // On QQ, messaging.sendLink is advertised when either group or private send is allowed;
      // check the specific operation so denying send_private_msg still blocks private targets clearly.
      return platform === 'qq' ? apps.allowed(instanceId, operation) : true;
    }
    return apps.allowed(instanceId, operation);
  };

  let instance: string;
  if (args.instance !== undefined) {
    const account = platformInstances.get(args.instance);
    if (!account) throw new Error(`${label} app instance ${args.instance} is not available.`);
    if (!instanceAllowedForTarget(account.instanceId)) {
      throw new Error(`The operator has not enabled ${operation} on ${account.instanceId}.`);
    }
    instance = account.instanceId;
  } else {
    const eligible = [...platformInstances.values()].filter(item => instanceAllowedForTarget(item.instanceId));
    if (eligible.length > 1) {
      throw new Error(`Multiple ${label} app instances can send this share (${eligible.map(item => item.instanceId).join(', ')}); specify instance.`);
    }
    if (!eligible[0]) {
      throw new Error(`No ${label} app instance has ${operation} enabled.`);
    }
    instance = eligible[0].instanceId;
  }

  const viaCapability = providerSet.has(instance);

  if (platform === 'discord') {
    const channelId = args.channel_id!;
    const target = { channel_id: channelId };
    return {
      platform,
      instance,
      operation,
      ...(viaCapability ? { viaCapability: true, capability: 'messaging.sendLink' as const } : {}),
      target,
      chat: (viaCapability ? apps.capabilityTarget?.(instance, 'messaging.sendLink', target) : undefined)
        ?? apps.chatTarget(instance, operation, target)
        ?? { instance, type: 'channel', id: channelId },
      formatTextPayload: text => ({ channel_id: channelId, content: text }),
      extractMessageId: receipt => (typeof receipt?.id === 'string' && receipt.id ? receipt.id : undefined),
    };
  }

  if (platform === 'telegram') {
    const chatId = args.chat_id!;
    const chatStr = String(chatId);
    const type: UserChatTarget['type'] = args.message_thread_id !== undefined
      ? 'thread'
      : chatStr.startsWith('-')
        ? 'group'
        : chatStr.startsWith('@')
          ? 'channel'
          : 'private';
    const id = args.message_thread_id !== undefined ? `${chatStr}/${args.message_thread_id}` : chatStr;
    const target = { chat_id: chatId, ...(args.message_thread_id !== undefined ? { message_thread_id: args.message_thread_id } : {}) };
    return {
      platform,
      instance,
      operation,
      ...(viaCapability ? { viaCapability: true, capability: 'messaging.sendLink' as const } : {}),
      target,
      chat: (viaCapability ? apps.capabilityTarget?.(instance, 'messaging.sendLink', target) : undefined)
        ?? apps.chatTarget(instance, operation, target)
        ?? { instance, type, id },
      formatTextPayload: text => ({ ...target, text }),
      extractMessageId: receipt => (typeof receipt?.message_id === 'number' ? receipt.message_id : undefined),
    };
  }

  const target = args.group_id !== undefined ? { group_id: args.group_id } : { user_id: args.user_id! };
  return {
    platform: 'qq',
    instance,
    operation,
    ...(viaCapability ? { viaCapability: true, capability: 'messaging.sendLink' as const } : {}),
    target,
    chat: (viaCapability ? apps.capabilityTarget?.(instance, 'messaging.sendLink', target) : undefined)
      ?? apps.chatTarget(instance, operation, target)
      ?? { instance, type: args.group_id !== undefined ? 'group' : 'private', id: String(args.group_id ?? args.user_id!) },
    formatTextPayload: text => ({ ...target, message: [{ type: 'text', data: { text } }] }),
    extractMessageId: receipt => (typeof receipt?.message_id === 'number' ? receipt.message_id : undefined),
  };
}

/** Use the same live events to validate a cache entry and to cite it in a share. */
export function readingSourceIds(...ids: (string | undefined)[]) {
  return [...new Set(ids.filter((id): id is string => !!id))];
}

export function liveReadings<T>(history: AppContext['history'], items: T[], sources: (item: T) => string[]) {
  const present = new Map<string, boolean>();
  const exists = (id: string) => {
    if (!present.has(id)) present.set(id, history.event(id)?.id === id);
    return present.get(id);
  };
  return items.filter(item => {
    const ids = sources(item);
    return ids.length > 0 && ids.every(exists);
  });
}

/** Dispatch a link share through `messaging.sendLink` capability when provided, falling back to native operations for legacy apps. */
export function sendChatLink(
  call: AppCall,
  resolved: ResolvedChatShareTarget,
  payload: { url: string; title?: string; text?: string },
  actionArgs: Record<string, unknown>,
  sourceIds?: readonly string[],
): Promise<AppActionResult> {
  if (resolved.viaCapability && typeof call.apps.invokeCapability === 'function') {
    return call.apps.invokeCapability(
      resolved.instance,
      'messaging.sendLink',
      {
        ...resolved.target,
        url: payload.url,
        ...(payload.title !== undefined ? { title: payload.title } : {}),
        ...(payload.text !== undefined ? { text: payload.text } : {}),
      },
      { actionKind: 'share', actionArgs, sourceIds },
    );
  }
  const body = payload.text ?? payload.url;
  return call.apps.perform(
    'share',
    actionArgs,
    dispatch => dispatch(resolved.instance, resolved.operation as ChatShareOperation, resolved.formatTextPayload(body)),
    { target: resolved.chat, sourceIds },
  );
}

/** The chat a share call is aimed at, so steering and its action record bind to it; none while the call cannot go anywhere. */
export function chatShareChat(apps: AppInspector, args: ChatShareArgs | undefined): UserChatTarget | undefined {
  try { return args ? chatShareTarget(apps, args).chat : undefined; } catch { return undefined; }
}

/** Where a share goes in QQ: one group or one friend, and the account to send it from when several could. */
export interface QqShareArgs { group_id?: number; user_id?: number; instance?: string }
export const qqShareParameters = {
  group_id: { type: 'integer', minimum: 1, description: 'Target QQ group ID; specify exactly one of group_id or user_id' },
  user_id: { type: 'integer', minimum: 1, description: 'Target QQ friend user ID; specify exactly one of group_id or user_id' },
  instance: { type: 'string', minLength: 1, maxLength: 64, description: 'QQ app instance ID (optional when only one QQ app instance can send the share)' },
};
/** QQ app instances the operator lets send into a chat and call whatever else a share needs, such as signing a card. */
function qqSenders(apps: AppInspector, needs: readonly string[], operation?: SendOperation) {
  return apps.list({ platform: 'qq' }).filter(item =>
    needs.every(need => apps.allowed(item.instanceId, need))
    && (operation
      ? apps.allowed(item.instanceId, operation)
      : apps.allowed(item.instanceId, 'send_group_msg') || apps.allowed(item.instanceId, 'send_private_msg')),
  );
}
export const canShareInQq = (apps: AppInspector, needs: readonly string[] = []) => qqSenders(apps, needs).length > 0;
/** The chat a share goes to, and the one QQ app instance that sends it there. */
export function qqShareTarget(apps: AppInspector, args: QqShareArgs, needs: readonly string[] = []) {
  if ((args.group_id === undefined) === (args.user_id === undefined)) throw new Error('Specify exactly one of group_id or user_id.');
  const operation: SendOperation = args.group_id !== undefined ? 'send_group_msg' : 'send_private_msg';
  let instance: string;
  if (args.instance !== undefined) {
    const account = apps.list({ platform: 'qq' }).find(item => item.instanceId === args.instance);
    if (!account) throw new Error(`QQ app instance ${args.instance} is not available.`);
    const missing = [...needs, operation].find(need => !apps.allowed(account.instanceId, need));
    if (missing) throw new Error(`The operator has not enabled ${missing} on ${account.instanceId}.`);
    instance = account.instanceId;
  } else {
    const eligible = qqSenders(apps, needs, operation);
    if (eligible.length > 1) throw new Error(`Multiple QQ app instances can send this share (${eligible.map(item => item.instanceId).join(', ')}); specify instance.`);
    if (!eligible[0]) throw new Error(`No QQ app instance has ${[...needs, operation].join(' and ')} enabled.`);
    instance = eligible[0].instanceId;
  }
  const target = args.group_id !== undefined ? { group_id: args.group_id } : { user_id: args.user_id! };
  const chat: UserChatTarget = { instance, type: args.group_id !== undefined ? 'group' : 'private', id: String(args.group_id ?? args.user_id) };
  return { instance, operation, target, chat };
}
/** The chat a share call is aimed at, so steering and its action record bind to it; none while the call cannot go anywhere. */
export function qqShareChat(apps: AppInspector, args: QqShareArgs | undefined, needs: readonly string[] = []) {
  try { return args ? qqShareTarget(apps, args, needs).chat : undefined; } catch { return undefined; }
}

/** Bounded platform requests. Limits survive reloads; credentials never follow redirects or enter error text. */
export class PlatformNetwork {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private platform: string, private storage: AppStorage, private settings: NetworkSettings, private fetcher: typeof fetch = fetch) {}
  coolDown() { this.storage.set('blockedUntil', Date.now() + this.settings.cooldownMs); }
  async request(url: string, init: RequestInit = {}, signal?: AbortSignal, allowRedirect = false): Promise<Response> {
    // Hold the slot until the body is consumed, and apply a single timeout to both headers and body.
    const controller = AbortSignal.any([AbortSignal.timeout(this.settings.timeoutMs), ...(signal ? [signal] : [])]);
    const work = this.queue.catch(() => {}).then(async () => {
      controller.throwIfAborted();
      const blocked = this.storage.get('blockedUntil', 0)!;
      if (Date.now() < blocked) throw new Refused(`${this.platform} is cooling down until ${new Date(blocked).toISOString()}.`);
      const day = new Date().toISOString().slice(0, 10);
      const previous = this.storage.get('requests', { day, count: 0, at: 0 })!;
      const used = previous.day === day ? previous.count : 0;
      if (used >= this.settings.requestsPerDay) throw new Refused(`${this.platform} daily read budget exhausted.`);
      const wait = previous.at + this.settings.requestGapMs - Date.now();
      if (wait > 0) await delay(wait, undefined, { signal: controller });
      controller.throwIfAborted();
      this.storage.set('requests', { day, count: used + 1, at: Date.now() });
      let response: Response;
      try { response = await this.fetcher(url, { ...init, signal: controller, redirect: 'manual' }); }
      catch { controller.throwIfAborted(); throw new Error(`${this.platform} connection failed.`); }
      if ([403, 412, 429].includes(response.status)) this.coolDown();
      if (allowRedirect && response.status >= 300 && response.status < 400) { await response.body?.cancel(); return new Response(null, { status: response.status, headers: response.headers }); }
      if (!response.ok) { await response.body?.cancel(); throw new Error(`${this.platform} HTTP ${response.status}; no automatic retry.`); }
      const chunks: Uint8Array[] = []; let size = 0;
      const reader = response.body?.getReader();
      if (!reader) throw new Error(`${this.platform} returned an empty response.`);
      try {
        while (true) {
          controller.throwIfAborted();
          const next = await reader.read(); if (next.done) break;
          size += next.value.byteLength;
          if (size > 4_000_000) throw new Error(`${this.platform} response exceeds the size limit.`);
          chunks.push(next.value);
        }
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      controller.throwIfAborted();
      return new Response(Buffer.concat(chunks), { status: response.status, headers: response.headers });
    });
    this.queue = work;
    return work;
  }
  async json(url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<any> {
    const response = await this.request(url, init, signal);
    try { return await response.json(); } catch { throw new Error(`${this.platform} returned invalid JSON.`); }
  }
  /** The request that carries out an external write, as the first thing its action does. Refused here by the cool-down or the daily budget, nothing was sent, so the attempt is a definite failure rather than an unknown outcome (ADR-0008). */
  async write(url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<any> {
    try { return await this.json(url, init, signal); }
    catch (error) { throw error instanceof Refused ? new ActionNotDispatchedError(error.message) : error; }
  }
}
/** Declined by this app's own limits before any request was made. */
class Refused extends Error {}

/** Bounded navigation cache. Eviction never changes remote favorites or likes. */
export class ReadingHistory {
  constructor(private storage: AppStorage) {}
  private entries() { return this.storage.get<ReadingEntry[]>('history', [])!; }
  get(input: string) { return this.entries().find(item => item.id === input || item.url === input); }
  private write(entries: ReadingEntry[]) {
    const kept = entries.filter(item => item.platformFavorite?.saved).sort((a, b) => (b.platformFavorite?.checkedAt ?? b.readAt ?? b.discoveredAt) - (a.platformFavorite?.checkedAt ?? a.readAt ?? a.discoveredAt)).slice(0, 100);
    const recent = entries.filter(item => !item.platformFavorite?.saved).sort((a, b) => (b.readAt ?? b.discoveredAt) - (a.readAt ?? a.discoveredAt)).slice(0, 200);
    this.storage.set('history', [...kept, ...recent]);
  }
  discover(items: ReadingItem[]) {
    const entries = new Map(this.entries().map(item => [item.id, item]));
    for (const item of items) entries.set(item.id, { discoveredAt: Date.now(), ...entries.get(item.id), ...item });
    this.write([...entries.values()]);
  }
  read(reading: Reading, sourceId: string) {
    this.discover([reading.item]);
    this.write(this.entries().map(item => item.id === reading.item.id ? { ...item, readAt: Date.now(), sourceId, cursor: reading.cursor } : item));
  }
  keep(id: string, saved: boolean, note?: string, collectionId?: number) {
    const entries = this.entries(), item = entries.find(item => item.id === id);
    if (!item) throw new Error('Read or discover this item before keeping it.');
    if (note !== undefined) item.note = note;
    item.platformFavorite = { saved, checkedAt: Date.now(), ...(collectionId === undefined ? {} : { collectionId }) };
    this.write(entries);
    return { id, saved, note: item.note };
  }
  like(id: string, liked: boolean) {
    const entries = this.entries(), item = entries.find(item => item.id === id);
    if (!item) throw new Error('Read or discover this item before liking it.');
    item.platformLike = { liked, checkedAt: Date.now() };
    this.write(entries);
    return { id, liked };
  }
  list(savedOnly: boolean, offset: number) {
    const entries = this.entries().filter(item => !savedOnly || item.platformFavorite?.saved).sort((a, b) => (b.readAt ?? b.discoveredAt) - (a.readAt ?? a.discoveredAt));
    return { items: entries.slice(offset, offset + 20).map(({ locator: _, ...item }) => item), nextOffset: offset + 20 < entries.length ? offset + 20 : null,
      scope: 'Local reading cache, not a full or live account favorites or likes listing. platformFavorite and platformLike are the last confirmed account states.' };
  }
  /** Read-only declarative WebUI view projection (never exposes private `locator` tokens). */
  view(args: { savedOnly?: boolean; query?: string; limit?: number; offset?: number } = {}): AppDeclarativeViewData {
    const savedOnly = args.savedOnly === true;
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
    const offset = typeof args.offset === 'number' && Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
    const limit = typeof args.limit === 'number' && Number.isSafeInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 100) : 50;
    const filtered = this.entries()
      .filter(item => !savedOnly || item.platformFavorite?.saved)
      .filter(item => {
        if (!query) return true;
        const hay = `${item.id}\n${item.title}\n${item.author}\n${item.description ?? ''}\n${item.note ?? ''}`.toLowerCase();
        return hay.includes(query);
      })
      .sort((a, b) => (b.readAt ?? b.discoveredAt) - (a.readAt ?? a.discoveredAt));
    const items: AppDeclarativeViewItem[] = filtered.slice(offset, offset + limit).map(item => {
      const metaParts = [
        item.category,
        item.noteType,
        item.durationSeconds !== undefined ? `${item.durationSeconds}s` : undefined,
        item.platformFavorite?.saved ? 'Saved' : undefined,
        item.platformLike?.liked ? 'Liked' : undefined,
        item.note,
      ].filter((part): part is string => typeof part === 'string' && part.length > 0);
      return {
        id: item.id,
        title: item.title || item.id,
        ...(item.author ? { subtitle: item.author } : {}),
        ...(metaParts.length ? { meta: metaParts.join(' · ') } : {}),
        url: item.url,
        ...(item.cover ? { mediaRef: item.cover } : {}),
        createdAt: new Date(item.readAt ?? item.discoveredAt).toISOString(),
      };
    });
    return { items, total: filtered.length };
  }
}

export function registerOnlineReading(ctx: AppContext, reader: OnlineReader, descriptions: { browse: string; read: string; activity: string; browseGuidance?: string }) {
  const history = new ReadingHistory(ctx.storage);
  const platform = ctx.appId;
  const readingKind = `app:${ctx.instanceId}:reading`;
  const toolRef = (op: string) => `${ctx.instanceId}__${op}`;
  if (reader.video) {
    // The reading a tool recorded holds the video, numbered 0, which view_event_media watches.
    ctx.media(event => {
      if (event.kind !== readingKind) return [];
      const result = (event.payload as { result?: unknown } | null)?.result;
      const video = result && typeof result === 'object' ? reader.video!(result as Record<string, unknown>) : undefined;
      return video ? [{ kind: 'video', ...video }] : [];
    });
  }
  const browseHint = descriptions.browseGuidance ? ` ${descriptions.browseGuidance}` : '';
  ctx.activity({
    activity: descriptions.activity,
    tools: ['browse', 'read'],
    instructions: `Browse according to your own interests; there is no need to manufacture something to talk about.${browseHint} Previews are not full reading experiences, and share only what you actually read or saw. When something you read genuinely catches your eye or reminds you of a group or friend, sharing it into a quiet group chat or private chat is a natural part of being an ordinary peer—not interrupting or over-talking. Share it as people in chats do: the link or card goes alone as a message of its own, through this platform's share tool where there is one, and whatever you want to say about it is a separate short message before or after it, or nothing; do not write your words and the link into one message. Let it stand whether or not anyone replies, and keep sharing occasional rather than routine. Liking or favoriting only updates the platform account and does not enter your memory; if you want to recall a good find later (for instance when chats are busy now), save a short note with remember including its sourceId and URL. New items and comments on this platform are seen by checking, not pushed to you.`,
  });
  ctx.activity({ activity: `Resume your ${platform} reading`, tools: ['history'], instructions: 'Local history helps you find something again and continue where you left off. It is navigation state, not new evidence or a full live account favorites listing.' });
  ctx.activity({ activity: `Manage your ${platform} favorites`, tools: ['keep'], instructions: 'Favorite something you want to return to, or unfavorite it when your interest changes. These are real account changes; choose for your interests, not to fill a quota or deliberately train recommendations.' });
  ctx.activity({ activity: `Like something on ${platform}`, tools: ['like'], instructions: 'Like content you enjoy, or unlike it when your interest changes. Likes are real account interactions that may influence recommendations; choose according to your own interests. There is no quota or obligation to like each item.' });
  ctx.tool({
    name: 'browse', readOnly: true, experienceKind: 'discovery',
    description: `${descriptions.browse} Results are previews, not read experiences. Open an item with ${toolRef('read')}.`,
    parameters: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 200 }, page: { type: 'integer', minimum: 1, maximum: 100 } }, additionalProperties: false },
    async execute({ query, page = 1 }, call) {
      const result = await reader.browse(query, page, call.signal); call.signal.throwIfAborted();
      const recorded = call.record('discovery', { ...result, items: result.items.map(({ locator: _, ...item }) => item), nextPage: result.more ? page + 1 : null });
      history.discover(result.items); return recorded;
    },
  });
  ctx.tool({
    name: 'read', readOnly: true, experienceKind: 'reading',
    description: `${descriptions.read} Omitting restart resumes the saved reading cursor; restart:true starts again. Use ${toolRef('like')} to like something, ${toolRef('keep')} to favorite it on your platform account, and ${toolRef('history')} to find it. Likes and favorites do not put the item in your memory: if a genuine find strikes you as worth keeping for later, save a brief note with remember (with this result's sourceId and URL), or share it in a quiet group or private chat: the link or card alone as one message, and anything you say about it as another.`,
    parameters: { type: 'object', properties: { input: { type: 'string', minLength: 1, maxLength: 2000, description: 'An item ID or platform URL' }, restart: { type: 'boolean' } }, required: ['input'], additionalProperties: false },
    async execute({ input, restart = false }, call) {
      const reading = await reader.read(input, history.get(input), restart, call.signal); call.signal.throwIfAborted();
      const { locator: _, ...item } = reading.item;
      const result = call.record('reading', { ...item, ...reading.content, nextCursor: reading.cursor ?? null });
      history.read(reading, result.sourceId);
      if (reading.imageUrls) return { ...result, imageDelivery: await call.attachImages(result.sourceId, reading.imageUrls) };
      return result;
    },
  });
  ctx.tool({
    name: 'history', readOnly: true, review: true,
    description: `Browse your ${platform} local reading history or cached favorites (not the full live platform collection), including the last confirmed like state, real reading source and cursor. This is navigation state, not new evidence. Open a result to continue; important long-term interests belong in pursuits.`,
    parameters: { type: 'object', properties: { savedOnly: { type: 'boolean' }, offset: { type: 'integer', minimum: 0 } }, additionalProperties: false },
    execute: ({ savedOnly = false, offset = 0 }) => history.list(savedOnly, offset),
  });
  ctx.tool({
    name: 'like',
    description: `Like (liked:true) or unlike (liked:false) an already discovered ${platform} item on your logged-in platform account. This is a real account interaction that may influence recommendations; choose according to your own interests. Requires login. Checks current remote state before dispatch and updates the local cache only after confirmation. Unknown outcomes are not blindly retried.`,
    parameters: { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: 100 }, liked: { type: 'boolean' } }, required: ['id', 'liked'], additionalProperties: false },
    async execute({ id, liked }, call) {
      const item = history.get(id);
      if (!item) throw new Error('Read or discover this item before liking it.');
      const receipt = await reader.like(item, liked, call);
      if (!receipt.confirmed) return { ...receipt, localUpdated: false, warning: 'The requested account state is not confirmed. Local like state was not changed; verify before retrying.' };
      call.signal.throwIfAborted();
      return { ...receipt, localUpdated: true, local: history.like(id, liked) };
    },
  });
  ctx.tool({
    name: 'keep',
    description: `Favorite (saved:true) or unfavorite (saved:false) an already discovered ${platform} item on your logged-in platform account. This is a real account interaction and may affect recommendations; choose it for your own genuine interests. Requires login. The local reading cache updates only after confirmed success. A note stays local. If outcome is unknown, do not assume success or blindly retry.`,
    parameters: { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: 100 }, saved: { type: 'boolean' }, note: { type: 'string', maxLength: 1000 } }, required: ['id', 'saved'], additionalProperties: false },
    async execute({ id, saved, note }, call) {
      const item = history.get(id);
      if (!item) throw new Error('Read or discover this item before favoriting it.');
      const receipt = await reader.favorite(item, saved, call);
      if (!receipt.confirmed) return { ...receipt, localUpdated: false, warning: 'The requested account state is not confirmed. Local favorite state was not changed; verify before retrying.' };
      call.signal.throwIfAborted();
      return { ...receipt, localUpdated: true, local: history.keep(id, saved, note, receipt.collectionId) };
    },
  });
  ctx.manage?.('view', args => history.view(args));
}
