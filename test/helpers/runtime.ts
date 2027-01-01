import assert from 'node:assert/strict';
import type { ThoughtContext } from '../../src/tool-runtime.js';
import { environmentCredential, type CredentialReader } from '../../src/credentials.js';
import { AppHost, createAppInstanceSync, type AppRuntimeInstance } from '../../src/app-host.js';
import { AppRegistry } from '../../src/app-registry.js';
import type { AppDefinition, AppPublishEvent } from '../../src/app-sdk.js';
import { createBuiltinAppRegistrations, type BuiltinAppRuntimeDeps } from '../../src/apps/index.js';
import { createDiscordRegistration, DISCORD_MANIFEST } from '../../packages/discord/index.js';
import { createTelegramRegistration, TELEGRAM_MANIFEST } from '../../packages/telegram/index.js';
import {
  MOCK_QQ_ACTION_NAMES,
  createMockQqApp,
  createMockQqRegistration,
  mockQqMessages,
  normalizeMockQqEvent,
} from './mock-qq-app.js';
import { loadConfig, resolveDefaultGalleryDirectory } from '../../src/config.js';
import { conversationRef, parseConversationRef, personRef } from '../../src/identity.js';
import { messageContext } from '../../src/store/messages.js';
import { Store } from '../../src/store.js';
export type InboundEvent = Parameters<Store['receive']>[0];
import { PiBrain } from '../../src/brain.js';
import { createTools as builtinTools, forReview } from '../../src/tools.js';
import { createModels, fauxProvider } from '@earendil-works/pi-ai';
import type { SocialAdapter } from '../../src/platform.js';
import type { SemanticRecall } from '../../src/recall.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const scratch = join(tmpdir(), `qiuyue-fixture-${process.pid}-${crypto.randomUUID()}`);

export function config() {
  const value = loadConfig(fileURLToPath(new URL('../../config.example.json', import.meta.url)));
  // Fixed wall-clock expectations in chat records and life wakes.
  value.timeZone = 'Asia/Shanghai';
  // Prompt-pressure fixtures must not depend on the length of the editable example persona.
  value.persona = 'Qiuyue, a virtual singer with her own interests and daily life.';
  value.apps.discord_main = {
    app: 'discord',
    enabled: false,
    accountId: '1234567890123456789',
    tokenEnv: 'DISCORD_BOT_TOKEN',
    tools: { allow: '*', deny: ['bulkDeleteMessages', 'deleteMessage', 'createWebhook', 'executeWebhook'] },
    settings: structuredClone(DISCORD_MANIFEST.defaults ?? {}),
  };
  value.apps.telegram_main = {
    app: 'telegram',
    enabled: false,
    accountId: '123456789',
    tokenEnv: 'TELEGRAM_BOT_TOKEN',
    tools: { allow: '*', deny: ['deleteMessage', 'deleteMessages', 'banChatMember', 'logOut', 'close', 'setWebhook', 'deleteWebhook'] },
    settings: structuredClone(TELEGRAM_MANIFEST.defaults ?? {}),
  };
  value.apps.qq_main = {
    app: 'snowluma',
    enabled: true,
    accountId: '900',
    tokenEnv: 'SNOWLUMA_TOKEN',
    tools: { allow: '*', deny: [] },
    settings: {
      url: 'ws://127.0.0.1:3001',
      groups: [100, 200],
      maxStreamBytes: 32_000_000,
      features: { stickers: true, faces: true, qzoneShare: true },
    },
  };
  value.apps['web-reader']!.enabled = false;
  value.apps['web-search']!.enabled = false;
  value.limits.tickMs = 10000;
  value.limits.debounceMs = 0;
  // The example's paths resolve into the checkout, where an operator's own database, socket, credentials and apps may live.
  // A fixture must neither read nor reach them; nothing is created here until a test writes to it.
  value.database = join(scratch, 'life.sqlite');
  value.socket = join(scratch, 'control.sock');
  value.credentialsFile = join(scratch, 'credentials.json');
  value.appsDirectory = join(scratch, 'apps');
  value.appsDataDirectory = join(scratch, 'app-data');
  value.apps.drawing!.settings.dir = join(scratch, 'drawings');
  value.apps.gallery!.settings.dir = join(scratch, 'drawings');
  return value;
}

/** Remove events together with the events derived from them, as when a whole chain of evidence is gone.
 * Memories and actions that cite them stay, with their sources missing. */
export function dropEvents(store: Store, ...ids: string[]) {
  const { changes } = store.db.prepare(`WITH RECURSIVE reach(id) AS (
      SELECT value FROM json_each(?)
      UNION SELECT derived_id FROM event_derivations, reach WHERE origin_id=reach.id
      UNION SELECT owner_id FROM sources, reach WHERE source_id=reach.id AND owner_id GLOB 'e:*'
    ) DELETE FROM events WHERE id IN (SELECT id FROM reach)`).run(JSON.stringify(ids));
  assert.ok(Number(changes) >= ids.length);
}

export const textMsg = (text: string) => [{ type: 'text', data: { text } }];

export function event(store: Store, text = 'Hello', groupId = 100, key: string = crypto.randomUUID()) {
  return store.receive(qqEvent({ key, kind: 'message', at: Date.now(), text, groupId, actorId: 7, payload: { message: [{ type: 'text', data: { text } }] } }, store))!;
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

/** Wrap an AppDefinition into an active AppRuntimeInstance synchronously for tests. */
export function makeTestAppInstance(
  definition: AppDefinition,
  options: {
    instanceId?: string;
    store: Store;
    settings?: Record<string, unknown>;
    permissions?: { allow: '*' | string[]; deny: string[] };
    account?: { platform: string; accountId: string };
    tokenEnv?: string;
    dataDir?: string;
    directory?: string;
    host?: AppHost;
    credential?: CredentialReader;
    activate?: boolean;
    enabled?: boolean | (() => boolean);
    essential?: boolean;
    skipStartHooks?: boolean;
  },
): AppRuntimeInstance {
  const instanceId = options.instanceId ?? definition.id;
  return createAppInstanceSync({
    instanceId,
    definition,
    settings: options.settings ?? structuredClone(definition.defaults ?? {}),
    permissions: options.permissions ?? { allow: '*', deny: [] },
    ...(options.account ? { account: options.account } : {}),
    ...(options.tokenEnv !== undefined ? { tokenEnv: options.tokenEnv } : {}),
    ...(options.enabled !== undefined ? { enabled: options.enabled } : {}),
    ...(options.essential !== undefined ? { essential: options.essential } : {}),
    directory: options.directory ?? join(scratch, 'apps', definition.id),
    dataDirectory: options.dataDir ?? join(scratch, 'app-data', instanceId),
    store: options.store,
    credential: options.credential ?? environmentCredential,
    ...(options.host ? { host: options.host } : {}),
    activate: options.activate ?? true,
    skipStartHooks: options.skipStartHooks ?? true,
  });
}

function isRuntimeInstance(value: AppRuntimeInstance | AppDefinition): value is AppRuntimeInstance {
  return typeof (value as AppRuntimeInstance).stop === 'function' && typeof (value as AppRuntimeInstance).instanceId === 'string';
}

export type FixtureExtensionFactory = (
  store: Store,
  cfg: ReturnType<typeof config>,
  helpers: { social: SocialAdapter; host: AppHost },
) => Array<AppRuntimeInstance | AppDefinition>;

export function fixture(
  social?: SocialAdapter,
  existingStore?: Store,
  recall?: SemanticRecall,
  extensions?: FixtureExtensionFactory,
) {
  const cfg = config();
  const store = existingStore ?? new Store(':memory:', false, cfg.timeZone);
  const drawingDir = join(tmpdir(), `qiuyue-fixture-images-${crypto.randomUUID()}`);
  cfg.apps.drawing!.settings.dir = drawingDir;
  cfg.apps.gallery!.settings.dir = drawingDir;
  const sent: { kind: string; args: Record<string, unknown> }[] = [];
  const adapter = social ?? {
    execute: async (kind: string, args: Record<string, unknown>) => {
      sent.push({ kind, args });
      return kind === 'get_msg' ? { group_id: 100, message_type: 'group', message_id: -42 } : { message_id: -42 };
    },
  };
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  // A review runs beside the thoughts, so its model answers from a script of its own.
  const reviewFaux = fauxProvider();
  const reviewModels = createModels();
  reviewModels.setProvider(reviewFaux.provider);
  let brain: PiBrain;
  let reviewer: PiBrain;
  let tools: ReturnType<typeof createTools>;
  let reviewTools: ReturnType<typeof createTools>;

  let plugins!: AppHost;
  const buildHost = () => {
    if (extensions) {
      const host = new AppHost();
      const rawItems = extensions(store, cfg, { social: adapter, host });
      const instances = rawItems.map(item =>
        isRuntimeInstance(item)
          ? item
          : makeTestAppInstance(item, { store, host, dataDir: join(cfg.appsDataDirectory, item.id) }),
      );
      if (!instances.some(item => item.instanceId === 'qq_main') && cfg.apps.qq_main?.enabled) {
        const qqEntry = cfg.apps.qq_main;
        instances.push(
          createAppInstanceSync({
            instanceId: 'qq_main',
            definition: createMockQqApp({
              store,
              social: adapter,
              semantics: recall,
              embedding: cfg.embedding,
              timeZone: cfg.timeZone,
              actionsPerHour: cfg.limits.actionsPerHour,
            }),
            settings: qqEntry.settings,
            permissions: qqEntry.tools,
            account: { platform: 'qq', accountId: qqEntry.accountId ?? '900' },
            tokenEnv: qqEntry.tokenEnv,
            directory: join(cfg.appsDirectory, 'snowluma'),
            dataDirectory: join(cfg.appsDataDirectory, 'qq_main'),
            store,
            credential: environmentCredential,
            host,
            activate: true,
            skipStartHooks: true,
          }),
        );
      }
      host.install(instances);
      return host;
    }
    return createPlugins(cfg, store, adapter, recall);
  };
  plugins = buildHost();

  const restart = () => {
    if (!extensions) plugins = buildHost();
    tools = createTools(cfg, store, adapter, () => brain.thought, recall, plugins);
    // pi-ai's fauxProvider double-counts input + cacheWrite when sessionId is set with cacheRetention !== 'none'.
    const fauxStream = (target: typeof models, selected: () => ReturnType<typeof config>['model']) => (m: any, c: any, o: any) =>
      target.streamSimple(m, c, { ...o, cacheRetention: selected().cacheRetention ?? 'none' });
    brain = new PiBrain(cfg, store, tools, { model: faux.getModel(), stream: fauxStream(models, () => cfg.model) }, undefined, recall);
    reviewTools = forReview(createTools(cfg, store, adapter, () => reviewer.thought, recall, plugins));
    reviewer = new PiBrain(cfg, store, reviewTools, { model: reviewFaux.getModel(), stream: fauxStream(reviewModels, () => cfg.review?.model ?? cfg.model) }, undefined, recall, undefined, 'review');
    return brain;
  };
  restart();
  return {
    cfg,
    store,
    get plugins() { return plugins; },
    get brain() { return brain; },
    get reviewer() { return reviewer; },
    faux,
    reviewFaux,
    sent,
    get tools() { return tools; },
    get reviewTools() { return reviewTools; },
    restart,
  };
}

/** Convert an `AppPublishEvent` into an `InboundEvent` matching `AppHost`'s `ctx.publish` envelope. */
export function toPublishedInboundEvent(
  published: AppPublishEvent,
  account: { platform: string; accountId: string },
  instanceId: string,
): InboundEvent {
  const message = mockQqMessages.event(published);
  return {
    key: `adapter:${account.platform}:${account.accountId}:${published.key}`,
    kind: published.kind,
    at: published.at ?? Date.now(),
    text: published.text,
    payload: published.payload ?? {},
    source: {
      ...account,
      instance: instanceId,
      own: published.own ?? false,
      addressed: published.addressed ?? false,
      attention: published.attention ?? 'normal',
      ...(published.actor === undefined
        ? {}
        : {
            actor: personRef(account.platform, published.actor),
            ...(published.actorName === undefined ? {} : { actorName: published.actorName }),
          }),
      ...(message && { message: messageContext(message, published.messageId) }),
      ...(published.messageId === undefined ? {} : { messageId: published.messageId }),
      ...(published.ephemeral ? { ephemeral: true } : {}),
      ...(published.conversation
        ? {
            conversation: conversationRef(account, published.conversation.type, published.conversation.id),
            conversationType: published.conversation.type,
            ...(published.conversationName ? { conversationName: published.conversationName } : {}),
          }
        : {}),
    },
  };
}

/** Normalize a raw SnowLuma/OneBot push event into a canonical `InboundEvent` for tests. */
export function normalizeQqInbound(
  raw: Record<string, any>,
  accountId = '900',
  sent: (id: number) => boolean = () => false,
  instanceId = 'qq_main',
): InboundEvent | undefined {
  const published = normalizeMockQqEvent(raw, accountId, sent);
  if (!published) return undefined;
  return toPublishedInboundEvent(published, { platform: 'qq', accountId }, instanceId);
}

/** Explicit native QQ input fixtures; production only accepts canonical events. */
export function qqEvent(input: any, store?: Store): any {
  if (input.source) {
    const { groupId, actorId, ...canonical } = input;
    return canonical;
  }
  const { groupId, actorId, ...rest } = input;
  if (groupId === undefined && actorId === undefined && !/^(message|notice:|request:|meta_event:)/.test(input.kind)) return rest;
  const payload = input.payload ?? {};
  const native = {
    ...payload,
    self_id: 900,
    group_id: payload.group_id ?? groupId,
    user_id: payload.user_id ?? actorId,
    post_type: payload.post_type ?? input.kind.split(':')[0],
    notice_type: payload.notice_type ?? (input.kind.startsWith('notice:') ? input.kind.split(':')[1] : undefined),
    sub_type: payload.sub_type ?? input.kind.split(':')[2],
  };
  const normalized = normalizeQqInbound(
    native,
    '900',
    id => store?.sentMessage(id, { platform: 'qq', accountId: '900' }) ?? false,
    'qq_main',
  )!;
  return { ...rest, source: normalized.source };
}

/** Synchronously instantiate all enabled built-in Apps from `cfg.apps` into an `AppHost`. */
export function createPlugins(
  cfg: ReturnType<typeof config>,
  store: Store,
  social?: SocialAdapter,
  semantics?: SemanticRecall,
  credential?: CredentialReader,
  extraDeps?: Partial<BuiltinAppRuntimeDeps>,
): AppHost {
  const host = new AppHost();
  const registrations = [
    ...createBuiltinAppRegistrations({
      store,
      host,
      semantics,
      embedding: cfg.embedding,
      defaultGalleryDir: () => resolveDefaultGalleryDirectory(cfg),
      ...extraDeps,
    }),
    createDiscordRegistration(),
    createTelegramRegistration(),
    createMockQqRegistration(social ? { social } : {}),
  ];
  const registry = new AppRegistry({ builtins: registrations });
  const regById = new Map(registrations.map(reg => [reg.manifest.id, reg]));
  const instances: AppRuntimeInstance[] = [];
  for (const [instanceId, entry] of Object.entries(cfg.apps)) {
    if (!entry.enabled) continue;
    const reg = registry.get(entry.app);
    const builtin = regById.get(entry.app);
    if (!reg || !builtin) continue;
    const resolved = typeof builtin.definition === 'function' ? builtin.definition() : builtin.definition;
    if (resolved instanceof Promise) {
      throw new Error(`Built-in app "${entry.app}" returned an async definition in synchronous test helper.`);
    }
    const definition = resolved;
    const account = reg.manifest.traits?.account && entry.accountId
      ? { platform: reg.manifest.traits.account.platform, accountId: entry.accountId }
      : undefined;
    instances.push(
      createAppInstanceSync({
        instanceId,
        definition,
        settings: entry.settings,
        permissions: entry.tools,
        ...(account ? { account } : {}),
        ...(entry.tokenEnv !== undefined ? { tokenEnv: entry.tokenEnv } : {}),
        directory: reg.directory ?? join(cfg.appsDirectory, entry.app),
        dataDirectory: join(cfg.appsDataDirectory, instanceId),
        store,
        credential: credential ?? environmentCredential,
        host,
        activate: true,
        skipStartHooks: true,
      }),
    );
  }
  host.install(instances);
  return host;
}

export function createTools(
  cfg: ReturnType<typeof config>,
  store: Store,
  social: SocialAdapter,
  context: () => ThoughtContext,
  recall?: SemanticRecall,
  host?: AppHost,
) {
  return builtinTools(cfg, store, context, recall, host ?? createPlugins(cfg, store, social, recall));
}

/** Record a native fixture action with its canonical account and conversation. */
export function beginAction(store: Store, ...values: Parameters<Store['beginAction']>) {
  let [key, kind, args, sources, triggers, limit, conversation] = values;
  if (MOCK_QQ_ACTION_NAMES.has(kind) || kind === 'share_qzone_post' || kind === 'share_qzone_feed') {
    kind = `qq_main__${kind}`;
  }
  if (!conversation && kind.startsWith('qq_main__') && (args.group_id != null || args.user_id != null)) {
    conversation = `qq:900:${args.group_id != null ? 'group' : 'private'}:${args.group_id ?? args.user_id}`;
  }
  return store.beginAction(key, kind, args, sources, triggers, limit, conversation, undefined, qqDispatch(kind, args, conversation));
}

/** The message projection the host stores for a mock QQ operation. */
function qqDispatch(kind: string, args: Record<string, unknown>, conversation?: string) {
  const action = kind.startsWith('qq_main__') ? mockQqMessages.action(kind.slice('qq_main__'.length), args) : undefined;
  if (!action) return;
  const scope = conversation ? parseConversationRef(conversation) : undefined;
  return { ...action, instance: 'qq_main', account: { platform: 'qq', accountId: scope?.accountId ?? '900' } };
}

/** Confirm a send as the host does, keeping the message IDs its receipt names. */
export function finishSend(store: Store, action: { id: string; kind: string; args: Record<string, unknown>; conversation?: string }, result: unknown) {
  store.finishAction(action.id, 'success', result, undefined, qqDispatch(action.kind, action.args, action.conversation));
}
