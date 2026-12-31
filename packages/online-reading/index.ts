import { setTimeout as delay } from 'node:timers/promises';
import {
  ActionNotDispatchedError,
  catalogOperation,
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

export { catalogOperation };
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
  /** A saved location may still be terminal. The reader decides whether to continue. */
  continuation?: string | null;
  firstPage?: boolean;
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

/** A canonical conversation or a single older platform address. */
export interface ChatShareArgs {
  conversation?: string;
  platform?: string;
  instance?: string;
  channel_id?: string;
  chat_id?: number | string;
  message_thread_id?: number;
  group_id?: number;
  user_id?: number;
}

type ChatCapability = 'messaging.sendLink' | 'messaging.sendVoice';
type NativeOperation = 'createMessage' | 'sendMessage' | 'sendVoice' | 'send_group_msg' | 'send_private_msg';

export interface ChatTarget {
  platform: string;
  instance: string;
  operation: NativeOperation | ChatCapability;
  viaCapability?: true;
  targetFields: Record<string, unknown>;
  chat?: UserChatTarget;
  targetLabel: string;
}

export function canSendToChat(apps: AppInspector, capability: ChatCapability): boolean {
  if (apps.providers?.(capability).length) return true;
  return apps.list().some(({ instanceId, platform }) =>
    (platform === 'discord' && apps.allowed(instanceId, 'createMessage'))
    || (platform === 'telegram' && apps.allowed(instanceId, capability === 'messaging.sendVoice' ? 'sendVoice' : 'sendMessage'))
    || (platform === 'qq' && (apps.allowed(instanceId, 'send_group_msg') || apps.allowed(instanceId, 'send_private_msg'))),
  );
}

/** Only old target fields need a native operation and a fallback chat identity. */
function nativeTarget(args: ChatShareArgs, capability: ChatCapability): {
  platform: 'discord' | 'telegram' | 'qq';
  operation: NativeOperation;
  fields: Record<string, unknown>;
  type: UserChatTarget['type'];
  id: string;
} {
  if (args.channel_id !== undefined) {
    return {
      platform: 'discord', operation: 'createMessage', fields: { channel_id: args.channel_id },
      type: 'channel', id: args.channel_id,
    };
  }
  if (args.chat_id !== undefined) {
    const chat = String(args.chat_id), thread = args.message_thread_id;
    const type: UserChatTarget['type'] = thread !== undefined ? 'thread'
      : chat.startsWith('-') ? 'group' : chat.startsWith('@') ? 'channel' : 'private';
    return {
      platform: 'telegram', operation: capability === 'messaging.sendVoice' ? 'sendVoice' : 'sendMessage',
      fields: { chat_id: args.chat_id, ...(thread !== undefined && { message_thread_id: thread }) },
      type, id: thread !== undefined ? `${chat}/${thread}` : chat,
    };
  }
  return args.group_id !== undefined
    ? { platform: 'qq', operation: 'send_group_msg', fields: { group_id: args.group_id }, type: 'group', id: String(args.group_id) }
    : { platform: 'qq', operation: 'send_private_msg', fields: { user_id: args.user_id! }, type: 'private', id: String(args.user_id) };
}

/** Link and voice shares use the same account, target and permission checks. */
export function resolveChatTarget(apps: AppInspector, args: ChatShareArgs, capability: ChatCapability): ChatTarget {
  const targets = [args.conversation, args.channel_id, args.chat_id, args.group_id, args.user_id];
  if (targets.filter(value => value !== undefined).length !== 1) {
    throw new Error('Specify exactly one target: conversation, channel_id (Discord), chat_id (Telegram), group_id (QQ group), or user_id (QQ private).');
  }
  if (args.message_thread_id !== undefined && args.chat_id === undefined) {
    throw new Error('message_thread_id can only be specified together with chat_id (Telegram).');
  }

  const providers = apps.providers?.(capability) ?? [];
  const conversation = args.conversation?.trim();
  const parsed = conversation ? parseConversationRef(conversation) : undefined;
  let address = args;
  if (args.conversation !== undefined) {
    if (!conversation) throw new Error('conversation must not be blank.');
    if (parsed && args.platform && args.platform !== parsed.platform) {
      throw new Error(`Target conversation conflicts with platform "${args.platform}".`);
    }
    const eligible = providers.filter(item => {
      if (args.instance !== undefined) return item.instanceId === args.instance;
      if (parsed) return item.platform === parsed.platform && (!item.accountId || item.accountId === parsed.accountId);
      return !args.platform || item.platform === args.platform;
    });
    if (eligible.length > 1) throw new Error('Multiple chat app instances match the conversation; specify instance.');
    const provider = eligible[0];
    if (provider) {
      const instance = provider.instanceId;
      if (parsed && provider.platform && provider.platform !== parsed.platform) {
        throw new Error(`Conversation platform "${parsed.platform}" does not match app instance ${instance} (${provider.platform}).`);
      }
      if (parsed && provider.accountId && provider.accountId !== parsed.accountId) {
        throw new Error(`Conversation account "${parsed.accountId}" does not match app instance ${instance} (${provider.accountId}).`);
      }
      const targetFields = { conversation };
      const chat = apps.capabilityTarget?.(instance, capability, targetFields)
        ?? (parsed ? { instance, type: parsed.type, id: parsed.id } : undefined);
      return {
        platform: provider.platform ?? parsed?.platform ?? args.platform ?? provider.appId,
        instance, operation: capability, viaCapability: true, targetFields, chat, targetLabel: conversation,
      };
    }
    // Older personal QQ Apps accept native targets only. Keep the account from the canonical reference.
    if (!parsed || parsed.platform !== 'qq' || !['group', 'private'].includes(parsed.type) || !/^[1-9]\d*$/.test(parsed.id)) {
      throw new Error(`No chat app instance providing ${capability} matches conversation "${conversation}".`);
    }
    address = parsed.type === 'group' ? { group_id: Number(parsed.id) } : { user_id: Number(parsed.id) };
  }

  const { platform, operation, fields, type, id } = nativeTarget(address, capability);
  if (args.platform && args.platform !== platform) throw new Error(`Target field conflicts with platform "${args.platform}".`);
  const label = platform === 'qq' ? 'QQ' : platform === 'discord' ? 'Discord' : 'Telegram';
  const providerIds = new Set(providers.filter(p => p.platform === platform).map(p => p.instanceId));
  const candidates = apps.list({ platform }).filter(item =>
    (args.instance === undefined || item.instanceId === args.instance)
    && (!parsed || item.accountId === parsed.accountId));
  if (args.instance !== undefined && !candidates.length) throw new Error(`${label} app instance ${args.instance} is not available.`);
  // QQ may advertise the capability when only one of its group and private operations is enabled.
  const eligible = candidates.filter(({ instanceId }) =>
    (platform !== 'qq' && providerIds.has(instanceId)) || apps.allowed(instanceId, operation));
  if (eligible.length > 1) throw new Error(`Multiple ${label} app instances can send (${eligible.map(item => item.instanceId).join(', ')}); specify instance.`);
  if (!eligible[0]) throw new Error(args.instance
    ? `The operator has not enabled ${operation} on ${args.instance}.`
    : `No ${label} app instance has ${operation} enabled.`);
  const instance = eligible[0].instanceId;
  const viaCapability = providerIds.has(instance);
  const chat = (viaCapability ? apps.capabilityTarget?.(instance, capability, fields) : undefined)
    ?? apps.chatTarget(instance, operation, fields) ?? { instance, type, id };
  return {
    platform, instance, operation, ...(viaCapability && { viaCapability: true }), targetFields: fields, chat,
    targetLabel: platform === 'qq' ? `qq:${chat.type}:${chat.id}` : `${platform}:${id}`,
  };
}

export const canShareInChat = (apps: AppInspector) => canSendToChat(apps, 'messaging.sendLink');

export function chatShareTarget(apps: AppInspector, args: ChatShareArgs) {
  const { platform, instance, operation, viaCapability, chat, targetFields: target } =
    resolveChatTarget(apps, args, 'messaging.sendLink');
  return {
    platform, instance, operation, viaCapability, chat, target,
    formatTextPayload(text: string) {
      if (operation === 'createMessage') return { ...target, content: text };
      if (operation === 'sendMessage' || operation === 'messaging.sendLink') return { ...target, text };
      return { ...target, message: [{ type: 'text', data: { text } }] };
    },
    extractMessageId(receipt: Record<string, unknown> | null) {
      if (operation === 'createMessage') return typeof receipt?.id === 'string' && receipt.id ? receipt.id : undefined;
      if (typeof receipt?.message_id === 'number') return receipt.message_id;
      if (operation !== 'messaging.sendLink') return;
      if (typeof receipt?.message_id === 'string' && receipt.message_id) return receipt.message_id;
      if (typeof receipt?.id === 'number' || (typeof receipt?.id === 'string' && receipt.id)) return receipt.id;
    },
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
  resolved: ReturnType<typeof chatShareTarget>,
  payload: { url: string; title?: string; text?: string },
  actionArgs: Record<string, unknown>,
  sourceIds?: readonly string[],
): Promise<AppActionResult> {
  if (resolved.viaCapability && typeof call.apps.invokeCapability === 'function') {
    return call.apps.invokeCapability(
      resolved.instance,
      'messaging.sendLink',
      { ...resolved.target, ...payload },
      { actionKind: 'share', actionArgs, sourceIds },
    );
  }
  const body = payload.text ?? payload.url;
  return call.apps.perform(
    'share',
    actionArgs,
    dispatch => dispatch(resolved.instance, resolved.operation, resolved.formatTextPayload(body)),
    { target: resolved.chat, sourceIds },
  );
}

/** The chat a share call is aimed at, so steering and its action record bind to it; none while the call cannot go anywhere. */
export function chatShareChat(apps: AppInspector, args: ChatShareArgs | undefined): UserChatTarget | undefined {
  try { return args ? chatShareTarget(apps, args).chat : undefined; } catch { return undefined; }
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

export function registerOnlineReading(
  ctx: AppContext,
  reader: OnlineReader,
  descriptions: {
    catalog?: Parameters<typeof catalogOperation>[0];
    browse?: string;
    read?: string;
    activity: string;
    browseGuidance?: string;
    extraTools?: readonly string[];
  },
) {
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
    tools: ['browse', 'read', 'history', 'keep', 'like', ...(descriptions.extraTools ?? [])],
    instructions: `Follow your own interests without manufacturing topics.${browseHint} Previews are not full reading; open an item with ${toolRef('read')} before relying on or sharing it. ${toolRef('history')} is local navigation state (not live account state or new evidence). ${toolRef('like')} and ${toolRef('keep')} update the logged-in account and do not enter memory—use remember with sourceId and URL to keep a good find. Updates are checked on demand, not pushed.`,
  });
  const browseSpec = descriptions.catalog
    ? catalogOperation(descriptions.catalog, 'browse')
    : {
        name: 'browse',
        readOnly: true,
        description: `${descriptions.browse ?? `Browse ${platform}.`} Results are previews, not read experiences. Open an item with ${toolRef('read')}.`,
        parameters: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 200 }, page: { type: 'integer', minimum: 1, maximum: 100 } }, additionalProperties: false },
      };
  ctx.tool({
    ...browseSpec,
    experienceKind: 'discovery',
    async execute({ query, page = 1 }, call) {
      const result = await reader.browse(query, page, call.signal); call.signal.throwIfAborted();
      const recorded = call.record('discovery', { ...result, items: result.items.map(({ locator: _, ...item }) => item), nextPage: result.more ? page + 1 : null });
      history.discover(result.items); return recorded;
    },
  });
  const readSpec = descriptions.catalog
    ? catalogOperation(descriptions.catalog, 'read')
    : {
        name: 'read',
        readOnly: true,
        description: `${descriptions.read ?? `Read an item on ${platform}.`} Omitting restart resumes the saved reading cursor; restart:true starts again.`,
        parameters: { type: 'object', properties: { input: { type: 'string', minLength: 1, maxLength: 2000, description: 'An item ID or platform URL' }, restart: { type: 'boolean' } }, required: ['input'], additionalProperties: false },
      };
  ctx.tool({
    ...readSpec,
    experienceKind: 'reading',
    async execute({ input, restart = false }, call) {
      const reading = await reader.read(input, history.get(input), restart, call.signal); call.signal.throwIfAborted();
      const { locator: _, ...item } = reading.item;
      const result = call.record('reading', { ...item, ...reading.content, nextCursor: reading.cursor ?? null }, {
        activity: item.title?.trim() ? { kind: 'reading', title: item.title, firstPage: reading.firstPage } : undefined,
      });
      history.read(reading, result.sourceId);
      if (reading.continuation !== undefined) call.continuation?.(restart ? null : reading.continuation);
      if (reading.imageUrls) return { ...result, imageDelivery: await call.attachImages(result.sourceId, reading.imageUrls) };
      return result;
    },
  });
  const historySpec = descriptions.catalog
    ? catalogOperation(descriptions.catalog, 'history')
    : {
        name: 'history',
        readOnly: true,
        review: true,
        description: `Browse your ${platform} local reading history or cached favorites (navigation state, not live account listing or new evidence).`,
        parameters: { type: 'object', properties: { savedOnly: { type: 'boolean' }, offset: { type: 'integer', minimum: 0 } }, additionalProperties: false },
      };
  ctx.tool({
    ...historySpec,
    execute: ({ savedOnly = false, offset = 0 }) => history.list(savedOnly, offset),
  });
  const likeSpec = descriptions.catalog
    ? catalogOperation(descriptions.catalog, 'like')
    : {
        name: 'like',
        readOnly: false,
        description: `Like (liked:true) or unlike (liked:false) a discovered ${platform} item on your logged-in account.`,
        parameters: { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: 100 }, liked: { type: 'boolean' } }, required: ['id', 'liked'], additionalProperties: false },
      };
  ctx.tool({
    ...likeSpec,
    async execute({ id, liked }, call) {
      const item = history.get(id);
      if (!item) throw new Error('Read or discover this item before liking it.');
      const receipt = await reader.like(item, liked, call);
      if (!receipt.confirmed) return { ...receipt, localUpdated: false, warning: 'The requested account state is not confirmed. Local like state was not changed.' };
      call.signal.throwIfAborted();
      return { ...receipt, localUpdated: true, local: history.like(id, liked) };
    },
  });
  const keepSpec = descriptions.catalog
    ? catalogOperation(descriptions.catalog, 'keep')
    : {
        name: 'keep',
        readOnly: false,
        description: `Favorite (saved:true) or unfavorite (saved:false) a discovered ${platform} item on your logged-in account (note stays local).`,
        parameters: { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: 100 }, saved: { type: 'boolean' }, note: { type: 'string', maxLength: 1000 } }, required: ['id', 'saved'], additionalProperties: false },
      };
  ctx.tool({
    ...keepSpec,
    async execute({ id, saved, note }, call) {
      const item = history.get(id);
      if (!item) throw new Error('Read or discover this item before favoriting it.');
      const receipt = await reader.favorite(item, saved, call);
      if (!receipt.confirmed) return { ...receipt, localUpdated: false, warning: 'The requested account state is not confirmed. Local favorite state was not changed.' };
      call.signal.throwIfAborted();
      return { ...receipt, localUpdated: true, local: history.keep(id, saved, note, receipt.collectionId) };
    },
  });
  ctx.manage?.('view', args => history.view(args));
}
