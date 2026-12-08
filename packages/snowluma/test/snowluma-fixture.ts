import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider } from '@earendil-works/pi-ai';
import { AppHost, createAppInstanceSync, type AppRuntimeInstance } from '../../../src/app-host.js';
import { AppRegistry } from '../../../src/app-registry.js';
import { createBuiltinAppRegistrations, type BuiltinAppRuntimeDeps } from '../../../src/apps/index.js';
import { PiBrain } from '../../../src/brain.js';
import { resolveDefaultGalleryDirectory } from '../../../src/config.js';
import { environmentCredential, type CredentialReader } from '../../../src/credentials.js';
import type { SocialAdapter } from '../../../src/platform.js';
import type { SemanticRecall } from '../../../src/recall.js';
import { Store } from '../../../src/store.js';
import { createTools as builtinTools, forReview } from '../../../src/tools.js';
import {
  beginAction as baseBeginAction,
  config,
  deferred,
  makeTestAppInstance,
  textMsg,
  toPublishedInboundEvent,
  type FixtureExtensionFactory,
} from '../../../test/helpers.js';
import { getSnowlumaCatalog } from '../catalog.js';
import { normalizeSnowlumaEvent } from '../client.js';
import { createSnowlumaApp, createSnowlumaRegistration } from '../index.js';

export { config, deferred, makeTestAppInstance, textMsg, toPublishedInboundEvent };

export function normalizeQqInbound(
  raw: Record<string, any>,
  accountId = '900',
  sent: (id: number) => boolean = () => false,
  instanceId = 'qq_main',
) {
  const published = normalizeSnowlumaEvent(raw, accountId, sent);
  if (!published) return undefined;
  return toPublishedInboundEvent(published, { platform: 'qq', accountId }, instanceId);
}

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

export function event(store: Store, text = 'Hello', groupId = 100, key: string = crypto.randomUUID()) {
  return store.receive(qqEvent({ key, kind: 'message', at: Date.now(), text, groupId, actorId: 7, payload: { message: [{ type: 'text', data: { text } }] } }, store))!;
}

export function beginAction(store: Store, ...values: Parameters<Store['beginAction']>) {
  let [key, kind, args, sources, triggers, limit, conversation] = values;
  if (getSnowlumaCatalog().actions.some(action => action.name === kind) || kind === 'share_qzone_post' || kind === 'share_qzone_feed') {
    kind = `qq_main__${kind}`;
  }
  return baseBeginAction(store, key, kind, args, sources, triggers, limit, conversation);
}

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
      timeZone: cfg.timeZone,
      actionsPerHour: cfg.limits.actionsPerHour,
      defaultGalleryDir: () => resolveDefaultGalleryDirectory(cfg),
      ...extraDeps,
    }),
    createSnowlumaRegistration({
      store,
      ...(social ? { social } : {}),
      semantics,
      embedding: cfg.embedding,
      timeZone: cfg.timeZone,
      actionsPerHour: cfg.limits.actionsPerHour,
    }),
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
      throw new Error(`App "${entry.app}" returned an async definition in synchronous test helper.`);
    }
    const account = reg.manifest.traits?.account && entry.accountId
      ? { platform: reg.manifest.traits.account.platform, accountId: entry.accountId }
      : undefined;
    instances.push(
      createAppInstanceSync({
        instanceId,
        definition: resolved,
        settings: entry.settings,
        permissions: entry.tools,
        ...(account ? { account } : {}),
        ...(entry.tokenEnv !== undefined ? { tokenEnv: entry.tokenEnv } : {}),
        directory: reg.directory ?? join(cfg.appsDirectory, entry.app),
        dataDirectory: join(cfg.appsDataDirectory, instanceId),
        store,
        credential: credential ?? environmentCredential,
        host,
        semantics,
        embedding: cfg.embedding,
        timeZone: cfg.timeZone,
        actionsPerHour: cfg.limits.actionsPerHour,
        activate: true,
        skipStartHooks: true,
      }),
    );
  }
  host.install(instances);
  return host;
}

export function fixture(
  social?: SocialAdapter,
  existingStore?: Store,
  recall?: SemanticRecall,
  extensions?: FixtureExtensionFactory,
) {
  const cfg = config();
  const store = existingStore ?? new Store(':memory:');
  const drawingDir = join(tmpdir(), `qiuyue-sl-fixture-images-${crypto.randomUUID()}`);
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
  const reviewFaux = fauxProvider();
  const reviewModels = createModels();
  reviewModels.setProvider(reviewFaux.provider);
  let brain: PiBrain;
  let reviewer: PiBrain;
  let tools: ReturnType<typeof builtinTools>;
  let reviewTools: ReturnType<typeof builtinTools>;
  let plugins!: AppHost;

  const buildHost = () => {
    if (extensions) {
      const host = new AppHost();
      const rawItems = extensions(store, cfg, { social: adapter, host });
      const instances = rawItems.map(item =>
        typeof (item as AppRuntimeInstance).stop === 'function' && typeof (item as AppRuntimeInstance).instanceId === 'string'
          ? item as AppRuntimeInstance
          : makeTestAppInstance(item as any, { store, host, dataDir: join(cfg.appsDataDirectory, (item as any).id) }),
      );
      if (!instances.some(item => item.instanceId === 'qq_main') && cfg.apps.qq_main?.enabled) {
        const qqEntry = cfg.apps.qq_main;
        instances.push(
          createAppInstanceSync({
            instanceId: 'qq_main',
            definition: createSnowlumaApp({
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
            semantics: recall,
            embedding: cfg.embedding,
            timeZone: cfg.timeZone,
            actionsPerHour: cfg.limits.actionsPerHour,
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
    tools = builtinTools(cfg, store, () => brain.thought, recall, plugins);
    const fauxStream = (target: typeof models, selected: () => ReturnType<typeof config>['model']) => (m: any, c: any, o: any) =>
      target.streamSimple(m, c, { ...o, cacheRetention: selected().cacheRetention ?? 'none' });
    brain = new PiBrain(cfg, store, tools, { model: faux.getModel(), stream: fauxStream(models, () => cfg.model) }, undefined, recall);
    reviewTools = forReview(builtinTools(cfg, store, () => reviewer.thought, recall, plugins));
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
