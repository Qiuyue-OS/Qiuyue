import assert from 'node:assert/strict';
import type { ThoughtContext } from '../../src/tool-runtime.js';
import { environmentCredential, type CredentialReader } from '../../src/credentials.js';
import { AppHost, createAppInstanceSync, type AppRuntimeInstance } from '../../src/app-host.js';
import type { BuiltinAppRegistration } from '../../src/app-registry.js';
import type { AppDefinition, AppPublishEvent } from '../../src/app-sdk.js';
import { createBuiltinAppRegistrations } from '../../src/apps/index.js';
import { chatApp, chatMessages, chatOperations } from './chat.js';
import { loadConfig, resolveDefaultGalleryDirectory } from '../../src/config.js';
import { conversationRef, parseConversationRef, personRef } from '../../src/identity.js';
import { messageContext } from '../../src/store/messages.js';
import { Store } from '../../src/store.js';
import { PiBrain } from '../../src/brain.js';
import { createTools as builtinTools, forReview } from '../../src/tools.js';
import { createModels, fauxProvider } from '@earendil-works/pi-ai';
import type { SocialAdapter } from '../../src/platform.js';
import type { SemanticRecall } from '../../src/recall.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

export type InboundEvent = Parameters<Store['receive']>[0];

const scratch = join(tmpdir(), `qiuyue-fixture-${process.pid}-${crypto.randomUUID()}`);

export function config() {
  const value = loadConfig(fileURLToPath(new URL('../../config.example.json', import.meta.url)));
  // Fixed wall-clock expectations in chat records and life wakes.
  value.timeZone = 'Asia/Shanghai';
  // Prompt-pressure fixtures must not depend on the length of the editable example persona.
  value.persona = 'A virtual singer with her own interests and daily life.';
  value.apps.chat_main = {
    app: 'chat', enabled: true, accountId: '900', tools: { allow: '*', deny: [] }, settings: {},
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
  return store.receive(chatEvent({ key, kind: 'message', at: Date.now(), text, groupId, actorId: 7, payload: { message: [{ type: 'text', data: { text } }] } }, store))!;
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
      return kind === 'get_message' ? { group_id: 100, message_type: 'group', message_id: -42 } : { message_id: -42 };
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
  const buildHost = (extra: BuiltinAppRegistration[]) => {
    if (extensions) {
      const host = new AppHost();
      const rawItems = extensions(store, cfg, { social: adapter, host });
      const instances = rawItems.map(item =>
        isRuntimeInstance(item)
          ? item
          : makeTestAppInstance(item, { store, host, dataDir: join(cfg.appsDataDirectory, item.id) }),
      );
      if (!instances.some(item => item.instanceId === 'chat_main') && cfg.apps.chat_main?.enabled) {
        const entry = cfg.apps.chat_main;
        instances.push(makeTestAppInstance(chatApp(adapter), {
          host, store, instanceId: 'chat_main', settings: entry.settings, permissions: entry.tools,
          account: { platform: 'chat', accountId: entry.accountId! },
        }));
      }
      host.install(instances);
      return host;
    }
    return createTestHost(cfg, store, adapter, recall, extra);
  };
  const restart = (extra: BuiltinAppRegistration[] = []) => {
    if (!extensions || !plugins) plugins = buildHost(extra);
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
  const message = chatMessages.event(published);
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

type ChatInput = InboundEvent & { groupId?: number; actorId?: number };

/** Build a canonical event directly, without a network protocol or account login. */
export function chatEvent({ groupId, actorId, ...input }: ChatInput, store?: Store): InboundEvent {
  if (input.source || (groupId == null && actorId == null && !input.kind.startsWith('message'))) return input;
  const data = input.payload;
  const sender = data.sender as { card?: string; nickname?: string } | undefined;
  const actor = actorId ?? data.user_id;
  const group = groupId ?? data.group_id;
  const type = group == null || data.message_type === 'private' ? 'private' : 'group';
  const room = type === 'group' ? group : actor;
  const own = String(actor) === '900' && data.operator_id == null;
  const parts = Array.isArray(data.message) ? data.message : [];
  const addressed = input.kind === 'message'
    ? type === 'private' || parts.some(part =>
        (part.type === 'at' && String(part.data?.id) === '900')
        || (part.type === 'reply' && store?.sentMessage(Number(part.data?.id), { platform: 'chat', accountId: '900' })))
    : String(data.target_id) === '900' || (String(actor) === '900' && data.operator_id != null);
  const typing = input.kind === 'notice:typing';
  const ambient = typing || input.kind === 'notice:reaction' || (input.kind === 'notice:nudge' && own);
  const published: AppPublishEvent = {
    ...input, own, addressed: !own && addressed, attention: ambient ? 'ambient' : 'normal',
    ...(typing && { ephemeral: true }),
    ...(actor != null && { actor: String(actor), actorName: sender?.card || sender?.nickname }),
    ...(room != null && { conversation: { type, id: String(room) }, conversationName: typeof data.group_name === 'string' ? data.group_name : undefined }),
    ...(data.message_id != null && { messageId: String(data.message_id) }),
  };
  const { source } = toPublishedInboundEvent(published, { platform: 'chat', accountId: '900' }, 'chat_main');
  return { ...input, source };
}

/** Only install the synthetic chat, built-ins and any explicitly supplied registrations. */
function createTestHost(
  cfg: ReturnType<typeof config>,
  store: Store,
  social?: SocialAdapter,
  semantics?: SemanticRecall,
  extra: BuiltinAppRegistration[] = [],
): AppHost {
  const host = new AppHost();
  const chat = chatApp(social);
  const registrations: BuiltinAppRegistration[] = [
    ...createBuiltinAppRegistrations({
      store, host, semantics, embedding: cfg.embedding,
      defaultGalleryDir: () => resolveDefaultGalleryDirectory(cfg),
    }),
    { manifest: chat, definition: chat },
    ...extra,
  ];
  const instances: AppRuntimeInstance[] = [];
  for (const [instanceId, entry] of Object.entries(cfg.apps)) {
    if (!entry.enabled) continue;
    const builtin = registrations.find(item => item.manifest.id === entry.app);
    if (!builtin) continue;
    const definition = typeof builtin.definition === 'function' ? builtin.definition() : builtin.definition;
    if (definition instanceof Promise) {
      throw new Error(`Built-in app "${entry.app}" returned an async definition in synchronous test helper.`);
    }
    const account = builtin.manifest.traits?.account && entry.accountId
      ? { platform: builtin.manifest.traits.account.platform, accountId: entry.accountId }
      : undefined;
    instances.push(makeTestAppInstance(definition, {
      instanceId, host, store, settings: entry.settings, permissions: entry.tools, account, tokenEnv: entry.tokenEnv,
      directory: builtin.directory ?? join(cfg.appsDirectory, entry.app),
      dataDir: join(cfg.appsDataDirectory, instanceId),
    }));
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
  return builtinTools(cfg, store, context, recall, host ?? createTestHost(cfg, store, social, recall));
}

/** Record a native fixture action with its canonical account and conversation. */
export function beginAction(store: Store, ...values: Parameters<Store['beginAction']>) {
  let [key, kind, args, sources, triggers, limit, conversation] = values;
  if (chatOperations.has(kind)) {
    kind = `chat_main__${kind}`;
  }
  if (!conversation && kind.startsWith('chat_main__') && (args.group_id != null || args.user_id != null)) {
    conversation = `chat:900:${args.group_id != null ? 'group' : 'private'}:${args.group_id ?? args.user_id}`;
  }
  return store.beginAction(key, kind, args, sources, triggers, limit, conversation, undefined, chatDispatch(kind, args, conversation));
}

/** The message projection the host stores for a synthetic chat operation. */
function chatDispatch(kind: string, args: Record<string, unknown>, conversation?: string) {
  const action = kind.startsWith('chat_main__') ? chatMessages.action(kind.slice('chat_main__'.length), args) : undefined;
  if (!action) return;
  const scope = conversation ? parseConversationRef(conversation) : undefined;
  return { ...action, instance: 'chat_main', account: { platform: 'chat', accountId: scope?.accountId ?? '900' } };
}

/** Confirm a send as the host does, keeping the message IDs its receipt names. */
export function finishSend(store: Store, action: { id: string; kind: string; args: Record<string, unknown>; conversation?: string }, result: unknown) {
  store.finishAction(action.id, 'success', result, undefined, chatDispatch(action.kind, action.args, action.conversation));
}
