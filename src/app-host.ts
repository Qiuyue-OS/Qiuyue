/**
 * Unified App runtime host (`AppHost`) and per-instance execution scope (`createAppInstance`).
 *
 * Both built-in Apps and external Apps compile through the exact same `AppContext` scope
 * with zero privilege gap: tool registration & strict namespacing, native catalogs,
 * permissions, cross-instance `call.apps.*` dispatch, ADR-0008 structured error classification,
 * ADR-0023 deferred tools, ADR-0029 multimodal media hooks, scoped storage (`app:<instanceId>:*`),
 * instance-isolated data directories, and working-context fingerprinting.
 */
import { chatSegmentQuotes, type AppMessages } from './app-sdk.js';
import { bindMessage, messageContext, wrappedQuotes, type MessageDispatch } from './store/messages.js';
import { rememberImageViewer } from './context.js';
import { appResources, linkMediaUses } from './app-resources.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { Check } from 'typebox/value';
import type { TSchema } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { toToolDeclaration } from '@earendil-works/pi-ai';
import { waitFor } from './async.js';
import type { CredentialReader } from './credentials.js';
import type { DisplayProjector } from './display-message.js';
import { conversationPolicyMode, errorText, type PoliciesConfig, type Action, type EnvironmentEvent, type MemoryKind } from './domain.js';
import { conversationRef, parseConversationRef, personRef } from './identity.js';
import {
  ActionNotDispatchedError,
  definitelyFailed,
  isActionNotDispatched,
  nativeErrorResult,
  type NativeActionDefinition,
} from './platform.js';
import type { SemanticSource } from './embedding.js';
import type { ActivityPrompt } from './prompts.js';
import { DEFAULT_TIME_ZONE, type ChatRecordFormatter } from './record-format.js';
import { sanitizeToolSchema } from './schema.js';
import { digest, type Store } from './store.js';
import {
  hostMedia,
  isEventMedia,
  jsonResult,
  trackToolAction,
  type AdapterInfo,
  type PluginTool,
  type ThoughtContext,
  type ToolExtensions,
  type ToolImage,
  type ToolMedia,
  type ToolRuntime,
} from './tool-runtime.js';
import { fetchImage, publicFetch } from './web.js';
import type {
  AppAccount,
  AppLabel,
  AppActionResult,
  AppActivity,
  AppCall,
  AppCapabilityCall,
  AppCapabilityHandler,
  AppCapabilityProviderInfo,
  AppContext,
  AppDefinition,
  AppDisplayProjector,
  AppEvent,
  AppEventImage,
  AppInspector,
  AppInstanceHealth,
  AppInstanceInfo,
  AppJobInfo,
  AppManageOptions,
  AppMediaAsset,
  AppNativeCatalog,
  AppPermissions,
  AppPublishEvent,
  AppQuota,
  AppQuotaOptions,
  AppQuotaStatus,
  AppSemantics,
  AppSemanticsConfig,
  AppTool,
  EventMedia,
  ResolvedMedia,
  UserChatTarget,
} from './app-sdk.js';
import {
  CAPABILITY_ID_PATTERN,
  MANAGE_COMMAND_PATTERN,
  formatAppToolName,
  matchesNetworkPermission,
  normalizeToolPermissions,
  permitsOperation,
  resolveAppCredential,
  resolveAppTraits,
  validateToolPermissions,
  type ResolvedAppTraits,
} from './app-manifest.js';
import { legacyAppCursor } from './app-legacy-cursor.js';
import { bindNativeCatalog, type BoundNativeCatalog } from './app-native.js';

export type { ActivityPrompt } from './prompts.js';
export type { AdapterInfo, PluginTool } from './tool-runtime.js';
export type { AppCapabilityProviderInfo, AppInstanceHealth, AppJobInfo } from './app-sdk.js';

export interface OnlineActivity extends AppActivity {
  memoryKind?: MemoryKind;
  currentValue?: { tool: string; read(args: Record<string, unknown>): unknown };
}

export type MediaEncoder = (media: ResolvedMedia) => unknown;
export const encodeBase64Uri: MediaEncoder = media => `base64://${media.data.toString('base64')}`;

// A sharing tool can rename its action or transform the returned value. Bind
// message IDs to the sending account's native response, never the wrapper's id.
class Delivery {
  conversation?: string;
  private message?: MessageDispatch;
  private response?: unknown;

  capture(target: { resolvedConversation(): string | undefined; message?: MessageDispatch }, response: unknown) {
    if (target.message) {
      this.conversation = target.resolvedConversation();
      this.message = target.message;
      this.response = response;
    }
    return response;
  }

  binding(result: unknown) {
    const message = this.message;
    if (!message || this.response === result) return message;
    return { ...message, receipt: () => {
      const receipt = message.receipt?.(structuredClone(this.response));
      return { ids: receipt?.ids, quotes: wrappedQuotes(receipt?.quotes, this.response, result) };
    } };
  }
}

const LOCAL_KIND_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const TOOL_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const QUOTA_NAME_PATTERN = /^[a-zA-Z0-9._-]{1,120}$/;
const MAX_FINISHED_BG_JOBS = 20;
const MAX_EVERY_BACKOFF_MS = 300_000;

interface TrackedJob {
  readonly kind: 'background' | 'every';
  readonly label: string;
  running: boolean;
  runs: number;
  failures: number;
  consecutiveFailures: number;
  nextAllowedAt: number;
  lastStartedAt?: number;
  lastFinishedAt?: number;
  lastError?: string;
}

interface StoredQuotaState {
  timestamps?: number[];
  lastAt?: number | null;
  cooldownUntil?: number | null;
  cooldownReason?: string;
}

interface RegisteredTool {
  readonly bareName: string;
  readonly toolName: string;
  readonly tool: AppTool;
  readonly schema: TSchema;
}

export interface AppRuntimeInstance {
  readonly instanceId: string;
  readonly appId: string;
  readonly manifest: Omit<AppDefinition, 'setup'>;
  readonly traits: ResolvedAppTraits;
  readonly essential: boolean;
  readonly account?: AppAccount;
  readonly contextVersion: string;
  readonly dataDirectory: string;
  readonly signal: AbortSignal;
  enabled(): boolean;
  attachHost(host: AppHost | undefined): void;
  listToolNames(): string[];
  toolDeclarations(): { name: string; description: string; parameters: TSchema; defer?: boolean }[];
  operationToolName(operation: string): string | undefined;
  operationAllowed(operation: string): boolean;
  operationReadOnly(operation: string): boolean | undefined;
  operationParallel?(operation: string): boolean;
  nativeDefinition(toolName: string): NativeActionDefinition | undefined;
  nativeAllowed(toolName: string): boolean;
  nativeExecute(toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  hasOperation(operation: string): boolean;
  executeCustomOperation(operation: string, args: Record<string, unknown>, runtime: ToolRuntime, signal: AbortSignal, readOnlyOnly: boolean): Promise<unknown>;
  capabilities(): readonly AppCapabilityProviderInfo[];
  hasCapability(capability: string): boolean;
  capabilityAllowed(capability: string): boolean;
  capabilityChatTarget(capability: string, args: Record<string, unknown>): UserChatTarget | undefined;
  executeCapability(capability: string, args: Record<string, unknown>, call: AppCapabilityCall): Promise<unknown>;
  jobs(): AppJobInfo[];
  jobFailures(): number;
  lastJobError(): string | undefined;
  buildTools(runtime: ToolRuntime): PluginTool[];
  reviewTools(): readonly string[];
  chatActions(): readonly string[];
  chatAction?(toolName: string): boolean | undefined;
  messageAction?(operation: string, args: Record<string, unknown>): MessageDispatch | undefined;
  staleActions(): readonly string[];
  chatTarget(toolName: string, args: unknown, policies?: PoliciesConfig): string | undefined;
  endsThought(toolName: string, details: unknown): boolean;
  experienceKind(toolName: string): string | undefined;
  activities(): readonly OnlineActivity[];
  promptNotes(): readonly string[];
  observation(events: EnvironmentEvent[], thought: ThoughtContext): string[];
  images(event: EnvironmentEvent): ToolImage[];
  media(event: EnvironmentEvent): ToolMedia[];
  operationLabel?(toolName: string): AppLabel | undefined;
  displayProjectors(): readonly DisplayProjector[];
  recordFormatters(): readonly ChatRecordFormatter[];
  encodeMedia(toolName: string, media: ResolvedMedia): unknown | undefined;
  resolveMedia(ref: string): string | ResolvedMedia | undefined;
  mediaFields?(toolName: string): ReadonlySet<string> | undefined;
  imageViewer(label: string): string | undefined;
  mediaPreviewUrl(ref: string): string | undefined;
  emojiNames(events?: EnvironmentEvent[], signal?: AbortSignal): Record<string, string> | Promise<Record<string, string>>;
  knownEmojiNames(): Record<string, string>;
  actionCaption(action: Action): string | undefined;
  manage?(command: string, args: Record<string, any>, readOnlyOnly?: boolean): unknown;
  decorateTool?(tool: AgentTool, runtime: ToolRuntime): AgentTool;
  start(): Promise<void>;
  quiesce(): () => void;
  idle(): Promise<void>;
  stop(): Promise<void>;
}

export interface CreateAppInstanceOptions {
  readonly definition: AppDefinition;
  readonly instanceId: string;
  readonly traits?: ResolvedAppTraits;
  readonly essential?: boolean;
  readonly enabled?: boolean | (() => boolean);
  readonly account?: AppAccount;
  readonly tokenEnv?: string;
  readonly settings: Record<string, unknown>;
  readonly permissions?: AppPermissions;
  readonly directory: string;
  readonly dataDirectory: string;
  readonly store: Store;
  readonly credential: CredentialReader;
  readonly setupSignal?: AbortSignal;
  readonly host?: AppHost;
  /** Managed instances share a single post-commit dispatch. Standalone instances listen directly. */
  readonly subscribeForgotten?: (listener: () => void) => () => void;
  readonly semantics?: SemanticSource;
  readonly embedding?: Partial<AppSemanticsConfig>;
  readonly timeZone?: string;
  readonly uiLanguage?: 'en' | 'zh';
  readonly actionsPerHour?: number | null;
  readonly fetchUrl?: typeof publicFetch;
  readonly onCleanup?: () => void;
}

const receipt = ({ id, status, result }: Action) => ({ id, status, result });

function adaptDisplayProjector(
  projector: AppDisplayProjector,
  instanceId: string,
  account: AppAccount | undefined,
  bareOpForTool: (toolName: string) => string | undefined,
): DisplayProjector {
  const ownsEvent = (event: EnvironmentEvent): boolean => {
    if (account && event.source?.platform === account.platform && event.source.accountId === account.accountId) return true;
    return event.kind.startsWith(`app:${instanceId}:`);
  };
  return {
    platform: projector.platform ?? account?.platform,
    ...(projector.projectEvent || projector.event
      ? {
          projectEvent: (event, imageUrl) => {
            if (projector.projectEvent) {
              const projected = projector.projectEvent(event, imageUrl);
              if (projected) return projected;
            }
            if (projector.event && ownsEvent(event)) {
              return projector.event(event as AppEvent, imageUrl);
            }
            return undefined;
          },
        }
      : {}),
    ...(projector.projectAction || projector.action
      ? {
          projectAction: (action, imageUrl) => {
            if (projector.projectAction) {
              const projected = projector.projectAction(action, imageUrl);
              if (projected) return projected;
            }
            if (projector.action) {
              const bare = bareOpForTool(action.kind);
              if (bare !== undefined) {
                return projector.action(bare, action.args, action.result, imageUrl);
              }
            }
            return undefined;
          },
        }
      : {}),
  };
}

/** Create a disabled placeholder instance that executes zero app code. */
export function createDisabledAppInstance(options: {
  instanceId: string;
  manifest: Omit<AppDefinition, 'setup'>;
  traits?: ResolvedAppTraits;
  essential?: boolean;
  account?: AppAccount;
  dataDirectory: string;
}): AppRuntimeInstance {
  const traits = options.traits ?? resolveAppTraits(options.manifest);
  const controller = new AbortController();
  controller.abort();
  return {
    instanceId: options.instanceId,
    appId: options.manifest.id,
    manifest: structuredClone(options.manifest),
    traits,
    essential: options.essential ?? traits.essential,
    ...(options.account ? { account: { ...options.account } } : {}),
    contextVersion: options.manifest.contextVersion ?? '1',
    dataDirectory: options.dataDirectory,
    signal: controller.signal,
    enabled: () => false,
    attachHost: () => {},
    listToolNames: () => [],
    toolDeclarations: () => [],
    operationToolName: () => undefined,
    operationAllowed: () => false,
    operationReadOnly: () => undefined,
    nativeDefinition: () => undefined,
    nativeAllowed: () => false,
    nativeExecute: async () => { throw new ActionNotDispatchedError(`App instance "${options.instanceId}" is disabled.`); },
    hasOperation: () => false,
    executeCustomOperation: async () => { throw new ActionNotDispatchedError(`App instance "${options.instanceId}" is disabled.`); },
    capabilities: () => [],
    hasCapability: () => false,
    capabilityAllowed: () => false,
    capabilityChatTarget: () => undefined,
    executeCapability: async () => { throw new ActionNotDispatchedError(`App instance "${options.instanceId}" is disabled.`); },
    jobs: () => [],
    jobFailures: () => 0,
    lastJobError: () => undefined,
    buildTools: () => [],
    reviewTools: () => [],
    chatActions: () => [],
    staleActions: () => [],
    chatTarget: () => undefined,
    endsThought: () => false,
    experienceKind: () => undefined,
    activities: () => [],
    promptNotes: () => [],
    observation: () => [],
    images: () => [],
    media: () => [],
    displayProjectors: () => [],
    recordFormatters: () => [],
    encodeMedia: () => undefined,
    resolveMedia: () => undefined,
    imageViewer: () => undefined,
    mediaPreviewUrl: () => undefined,
    emojiNames: () => ({}),
    knownEmojiNames: () => ({}),
    actionCaption: () => undefined,
    start: async () => {},
    quiesce: () => () => {},
    idle: async () => {},
    stop: async () => {},
  };
}

export interface CreateAppInstanceSyncOptions extends CreateAppInstanceOptions {
  /** Activate synchronously after setup (for in-memory test fixtures); false/omitted keeps staged offline state. */
  readonly activate?: boolean;
  /** When activating synchronously, skip `onStart` hooks (useful for offline/mock fixtures without network). */
  readonly skipStartHooks?: boolean;
}

function parallelQuery(tool: AppTool | undefined): boolean {
  return tool?.readOnly === true && tool.executionMode === 'parallel';
}

// setup() can capture ctx.recordAction. Keep its authority bounded by the active
// invocation, including across awaits and after an AppCall has closed.
const invocation = new AsyncLocalStorage<'read-only' | {
  write: () => void;
  signal: AbortSignal;
  runtime: ToolRuntime;
}>();

function buildAppInstanceCore(options: CreateAppInstanceOptions) {
  const {
    definition,
    instanceId,
    store,
    credential,
    directory,
    dataDirectory,
    onCleanup,
  } = options;

  const traits = options.traits ?? resolveAppTraits(definition);
  const essential = options.essential ?? traits.essential;
  const isEnabled = typeof options.enabled === 'function' ? options.enabled : () => options.enabled ?? true;
  const tokenEnv = resolveAppCredential({ traits, defaults: definition.defaults }, options.tokenEnv, options.settings).effective || undefined;
  const permissions = normalizeToolPermissions(options.permissions);
  const frozenPermissions: Readonly<AppPermissions> = Object.freeze({
    allow: permissions.allow === '*' ? '*' : Object.freeze([...permissions.allow]),
    deny: Object.freeze([...permissions.deny]),
  });
  const account: AppAccount | undefined = options.account ? Object.freeze({ ...options.account }) : undefined;

  const controller = new AbortController();
  let state: 'staged' | 'active' | 'stopping' | 'stopped' = 'staged';
  let suspended = false;
  let stopping: Promise<void> | undefined;
  let hostRef: AppHost | undefined = options.host;

  const work = new Set<Promise<void>>();
  const timers: {
    ms: number;
    run: (signal: AbortSignal) => void | Promise<void>;
    timer?: ReturnType<typeof setInterval>;
    busy: boolean;
    job: TrackedJob;
  }[] = [];
  const backgroundJobs: TrackedJob[] = [];
  let bgJobSeq = 0;
  let totalJobFailures = 0;
  let lastJobErr: string | undefined;
  const startHooks: (() => void | Promise<void>)[] = [];
  const disposeHooks: (() => void | Promise<void>)[] = [];
  const storeSubscriptions = new Set<() => void>();
  let startHooksRan = false;
  const hostFetch = options.fetchUrl ?? publicFetch;
  const manifestPerms = definition.permissions;
  const allowedNetwork = manifestPerms?.network;
  const historyDenied = manifestPerms?.history === 'none';
  const historySelfOnly = manifestPerms?.history === 'self';
  const allowedPeerCapabilities = manifestPerms?.peerCapabilities;
  const allowedCredentials = manifestPerms?.credentials;
  const timeZone = options.timeZone ?? DEFAULT_TIME_ZONE;
  const actionsPerHour = options.actionsPerHour ?? null;
  const semantics: AppSemantics | undefined = options.semantics
    ? {
        model: options.semantics.model,
        config: Object.freeze({
          threshold: options.embedding?.threshold ?? 0.65,
          searchThreshold: options.embedding?.searchThreshold ?? 0.55,
          // Old configurations supplied these values to v3 Apps. New Apps own their own settings.
          ...(options.embedding?.stickerThreshold === undefined ? {} : { stickerThreshold: options.embedding.stickerThreshold }),
          ...(options.embedding?.stickerLimit === undefined ? {} : { stickerLimit: options.embedding.stickerLimit }),
        }),
        embed: (texts, signal) => options.semantics!.embed(texts, signal),
        queries: events => options.semantics!.queries(events as EnvironmentEvent[]),
      }
    : undefined;

  const registeredTools: RegisteredTool[] = [];
  const registeredToolsByBare = new Map<string, RegisteredTool>();
  const registeredToolsByName = new Map<string, RegisteredTool>();
  const boundCatalogs: BoundNativeCatalog[] = [];
  const capabilities = new Map<string, AppCapabilityHandler>();
  const rawActivities: AppActivity[] = [];
  const notes: string[] = [];
  const observations: ((events: readonly AppEvent[]) => string[])[] = [];
  const imageProviders: ((event: AppEvent) => AppEventImage[])[] = [];
  const mediaProviders: ((event: AppEvent) => EventMedia[])[] = [];
  const displayRaw: AppDisplayProjector[] = [];
  const formatters: ChatRecordFormatter[] = [];
  const mediaEncoders: ((asset: AppMediaAsset) => unknown)[] = [];
  const mediaResolvers: ((ref: string) => string | ResolvedMedia | undefined)[] = [];
  const imageViewers: ((label: string) => string | undefined)[] = [];
  const mediaPreviewResolvers: ((ref: string) => string | undefined)[] = [];
  const emojiProviders: {
    known(): Record<string, string>;
    load?(events?: readonly AppEvent[], signal?: AbortSignal): Record<string, string> | Promise<Record<string, string>>;
  }[] = [];
  const actionCaptions: ((action: Action) => string | undefined)[] = [];
  let manageHandler: ((command: string, args: Record<string, any>) => unknown) | undefined;
  const manageCommands = new Map<string, { handler: (args: Record<string, any>) => unknown; readOnly: boolean }>();

  const assertActive = () => {
    if (state !== 'active') throw new Error(`App instance "${instanceId}" is not active.`);
  };
  const assertStaged = () => {
    if (state !== 'staged') throw new Error(`App instance "${instanceId}" may only register capabilities during setup().`);
  };
  const storageKey = (key: string) => {
    if (typeof key !== 'string' || !key || key.length > 200) {
      throw new Error('App storage keys must be non-empty strings of at most 200 characters.');
    }
    return `app:${instanceId}:${key}`;
  };
  const log = (level: 'info' | 'warn' | 'error', message: string) => {
    if (state !== 'stopped') {
      store.log('app_log', { app: definition.id, instance: instanceId, level, message: String(message).slice(0, 2000) });
    }
  };

  const checkNetworkUrl = (parsed: URL): void => {
    if (allowedNetwork === undefined) return;
    if (!matchesNetworkPermission(parsed, allowedNetwork)) {
      throw new Error(
        `Permission denied: app instance "${instanceId}" is not permitted to access network host "${parsed.hostname}" (manifest permissions.network).`,
      );
    }
  };
  const assertNetworkAllowed = (rawUrl: string): void => {
    if (allowedNetwork === undefined) return;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(`Permission denied: invalid URL "${rawUrl}" for app instance "${instanceId}".`);
    }
    checkNetworkUrl(parsed);
  };
  const guardedFetch: typeof publicFetch = async (url, fetchOptions) => {
    assertNetworkAllowed(url);
    const callerCheck = fetchOptions.checkUrl;
    const checkUrl = allowedNetwork !== undefined
      ? (parsed: URL) => {
          checkNetworkUrl(parsed);
          callerCheck?.(new URL(parsed.href));
        }
      : callerCheck;
    const response = await hostFetch(url, checkUrl ? { ...fetchOptions, checkUrl } : fetchOptions);
    if (response?.url) assertNetworkAllowed(response.url);
    return response;
  };
  const assertHistoryAllowed = (): void => {
    if (historyDenied) {
      throw new Error(
        `Permission denied: app instance "${instanceId}" declares permissions.history = "none" and cannot access ctx.history.`,
      );
    }
  };
  const ownsHistoryEvent = (event: EnvironmentEvent): boolean => {
    if (event.kind.startsWith(`app:${instanceId}:`)) return true;
    if (event.source?.instance === instanceId) {
      return !account || (event.source.platform === account.platform && event.source.accountId === account.accountId);
    }
    return Boolean(account && event.source?.platform === account.platform && event.source.accountId === account.accountId);
  };
  const ownsConversationRef = (ref: string): boolean => {
    if (!account) return false;
    try {
      const parsed = parseConversationRef(ref);
      return Boolean(parsed && parsed.platform === account.platform && parsed.accountId === account.accountId);
    } catch {
      return false;
    }
  };
  const isScopedSettingKey = (key: string): boolean => (
    typeof key === 'string' && (
      key.startsWith(`app:${instanceId}:`)
      || (account !== undefined && key.startsWith(`adapter:${account.platform}:${account.accountId}:`))
    )
  );

  const pruneFinishedBackgroundJobs = () => {
    let finishedCount = 0;
    for (let i = backgroundJobs.length - 1; i >= 0; i--) {
      if (!backgroundJobs[i]!.running) {
        finishedCount++;
        if (finishedCount > MAX_FINISHED_BG_JOBS) {
          backgroundJobs.splice(i, 1);
        }
      }
    }
  };

  const trackBackground = (
    run: (signal: AbortSignal) => void | Promise<void>,
    label?: string,
    existingJob?: TrackedJob,
    backoffBaseMs?: number,
  ): Promise<void> => {
    assertActive();
    if (suspended) throw new Error(`App instance "${instanceId}" is quiesced for reload.`);
    const job: TrackedJob = existingJob ?? {
      kind: 'background',
      label: (typeof label === 'string' && label.trim()) || run.name || `background#${++bgJobSeq}`,
      running: false,
      runs: 0,
      failures: 0,
      consecutiveFailures: 0,
      nextAllowedAt: 0,
    };
    if (!existingJob) {
      backgroundJobs.push(job);
    }
    job.running = true;
    job.runs++;
    job.lastStartedAt = Date.now();
    const task = Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        return run(controller.signal);
      })
      .then(() => {
        job.consecutiveFailures = 0;
        job.nextAllowedAt = 0;
        job.lastFinishedAt = Date.now();
      })
      .catch(error => {
        job.lastFinishedAt = Date.now();
        if (!controller.signal.aborted) {
          const message = errorText(error);
          job.failures++;
          job.consecutiveFailures++;
          job.lastError = message;
          totalJobFailures++;
          lastJobErr = message;
          if (backoffBaseMs !== undefined) {
            const delayMs = Math.min(
              backoffBaseMs * Math.pow(2, Math.min(job.consecutiveFailures, 6)),
              MAX_EVERY_BACKOFF_MS,
            );
            job.nextAllowedAt = Date.now() + delayMs;
          }
          log('error', message);
        }
      })
      .finally(() => {
        job.running = false;
        work.delete(task);
        if (!existingJob) pruneFinishedBackgroundJobs();
      });
    work.add(task);
    return task;
  };

  const scheduleTimers = () => {
    for (const timer of timers) {
      timer.timer = setInterval(() => {
        if (timer.busy || suspended || state !== 'active' || controller.signal.aborted) return;
        if (timer.job.nextAllowedAt > 0 && Date.now() < timer.job.nextAllowedAt) return;
        timer.busy = true;
        void trackBackground(timer.run, undefined, timer.job, !essential ? timer.ms : undefined).finally(() => {
          timer.busy = false;
        });
      }, timer.ms);
      timer.timer.unref();
    }
  };

  const idle = async () => {
    while (work.size) await Promise.all([...work]);
  };

  const stop = (): Promise<void> =>
    (stopping ??= (async () => {
      state = 'stopping';
      controller.abort();
      for (const timer of timers) {
        if (timer.timer !== undefined) {
          clearInterval(timer.timer);
          timer.timer = undefined;
        }
      }
      for (const unsubscribe of storeSubscriptions) {
        try { unsubscribe(); } catch { /* ignore listener cleanup error */ }
      }
      storeSubscriptions.clear();
      const errors: unknown[] = [];
      try {
        try {
          await waitFor(idle(), AbortSignal.timeout(5000));
        } catch (error) {
          errors.push(error);
        }
        for (const cleanup of [...disposeHooks].reverse()) {
          try {
            await cleanup();
          } catch (error) {
            errors.push(error);
          }
        }
        try {
          onCleanup?.();
        } catch (error) {
          errors.push(error);
        }
      } finally {
        state = 'stopped';
      }
      if (errors.length) {
        throw new AggregateError(errors, `App instance "${instanceId}" disposal failed.`);
      }
    })());

  const resolveConversationArg = (conversation: { type: 'private' | 'group' | 'channel' | 'thread'; id: string } | string): string | undefined => {
    if (typeof conversation === 'string') return conversation;
    if (!account) return undefined;
    return conversationRef(account, conversation.type, conversation.id);
  };
  const ownsActionKind = (kind: string): boolean => (
    traits.multiInstance
      ? kind.startsWith(`${instanceId}__`)
      : registeredToolsByName.has(kind) || boundCatalogs.some(cat => cat.operations.has(kind))
  );

  // A target alone also covers administration. Stale/turn-ending hooks identify the
  // App's communicative operations even when the ledger uses a different local name.
  const chatAction = (toolName: string): boolean | undefined => {
    const tool = registeredToolsByName.get(toolName)?.tool;
    if (tool) return Boolean(tool.chatTarget && (tool.stale || tool.endsThought));
    for (const catalog of boundCatalogs) {
      const op = catalog.operations.get(toolName);
      if (op) return !op.definition.readOnly && (op.stale || op.endsThought);
    }
    return undefined;
  };

  let messages: AppMessages | undefined;
  const messageAction = (operation: string, args: Record<string, unknown>): MessageDispatch | undefined => {
    if (!account || !messages?.action) return;
    const action = messages.action(operation, structuredClone(args));
    if (!action) return;
    const binding = { ...action, instance: instanceId, account };
    bindMessage(binding);
    return binding;
  };

  const publish = (event: AppPublishEvent, recovered = false) => {
    assertActive();
    if (controller.signal.aborted) throw new Error(`App instance "${instanceId}" is stopped.`);
    if (!event || typeof event.key !== 'string' || !event.key || typeof event.kind !== 'string' || !event.kind || typeof event.text !== 'string') {
      throw new Error('Published events require non-empty key, kind, and text.');
    }
    if (event.origin !== undefined) {
      if (event.origin !== 'self' && event.origin !== 'external') {
        throw new Error('Published observation origin must be "self" or "external".');
      }
      store.receive({
        key: storageKey(`event:${event.key}`),
        kind: `app:${instanceId}:${event.kind}`,
        at: event.at ?? Date.now(),
        text: event.text,
        payload: { origin: event.origin, app: definition.id, instance: instanceId, data: event.data },
      });
      return;
    }
    if (!account) {
      throw new Error(`App instance "${instanceId}" has no bound account; published observations must set origin: "self" | "external".`);
    }
    const {
      conversation,
      conversationName,
      actor,
      actorName,
      messageId,
      own = false,
      addressed = false,
      attention = 'normal',
      ephemeral,
    } = event;
    const projection = event.message ?? messages?.event?.(event);
    const quotes = !projection && event.kind === 'message' && chatSegmentQuotes(definition.chatPresentation, event.payload);
    const message = projection ?? (quotes ? { type: 'message' as const, quotes } : undefined);
    if (message && !conversation) throw new Error('Message relations require a conversation.');
    store.receive({
      key: `adapter:${account.platform}:${account.accountId}:${event.key}`,
      kind: event.kind,
      at: event.at ?? Date.now(),
      text: event.text,
      payload: event.payload ?? {},
      source: {
        ...account,
        instance: instanceId,
        own,
        addressed,
        attention,
        ...(recovered && { recovered: true }),
        ...(message && { message: messageContext(message, messageId) }),
        ...(actor === undefined ? {} : { actor: personRef(account.platform, actor), ...(actorName === undefined ? {} : { actorName }) }),
        ...(messageId === undefined ? {} : { messageId }),
        ...(ephemeral ? { ephemeral: true } : {}),
        ...(conversation
          ? {
              conversation: conversationRef(account, conversation.type, conversation.id),
              conversationType: conversation.type,
              ...(conversationName ? { conversationName } : {}),
            }
          : {}),
      },
    });
  };

  const resources = appResources({
    store, appId: definition.id, instanceId, signal: controller.signal,
    active: assertActive, staged: assertStaged, history: assertHistoryAllowed, scoped: historySelfOnly,
    accessible: event => !historySelfOnly || ownsHistoryEvent(event),
    writable: () => {
      assertActive();
      if (invocation.getStore() === 'read-only') throw new Error('Read-only tools cannot finish resource jobs.');
    },
    fetchImage: (url, signal) => fetchImage(url, signal, guardedFetch),
    subscribe: listener => {
      const off = store.subscribe(notice => {
        if (state !== 'active' || suspended || notice.kind !== 'environment') return;
        try { listener(notice.event); } catch (error) { log('error', errorText(error)); }
      });
      storeSubscriptions.add(off);
    },
  });

  const context: AppContext = {
    resources: resources.context,
    appId: definition.id,
    instanceId,
    ...(account ? { account } : {}),
    ...(tokenEnv !== undefined ? { tokenEnv } : {}),
    settings: Object.freeze(structuredClone(options.settings)),
    permissions: frozenPermissions,
    directory,
    dataDirectory,
    timeZone,
    uiLanguage: options.uiLanguage ?? 'en',
    signal: controller.signal,
    credential: name => {
      if (allowedCredentials !== undefined) {
        const ownToken = tokenEnv !== undefined && name === tokenEnv;
        if (!ownToken && !allowedCredentials.includes(name)) {
          throw new Error(
            `Permission denied: app instance "${instanceId}" is not permitted to read credential "${name}" (manifest permissions.credentials).`,
          );
        }
      }
      return credential(name);
    },
    log,
    storage: {
      get: <T = unknown>(key: string, fallback?: T): T | undefined => {
        if (state === 'stopped') throw new Error(`App instance "${instanceId}" is stopped.`);
        return structuredClone(store.setting<T | undefined>(storageKey(key), fallback));
      },
      set: (key, value) => {
        assertActive();
        store.setSetting(storageKey(key), value);
      },
    },
    http: {
      fetch: (url, fetchOptions) => guardedFetch(url, fetchOptions),
      fetchImage: (url, signal) => fetchImage(url, signal, guardedFetch),
    },
    history: {
      event: idOrRef => {
        assertHistoryAllowed();
        if (state === 'stopped') throw new Error(`App instance "${instanceId}" is stopped.`);
        try {
          const found = store.event(store.resolve(idOrRef));
          if (!found) return undefined;
          if (historySelfOnly && !ownsHistoryEvent(found)) return undefined;
          return found as AppEvent;
        } catch {
          return undefined;
        }
      },
      messageById: (conversation, messageId) => {
        assertHistoryAllowed();
        if (state === 'stopped') throw new Error(`App instance "${instanceId}" is stopped.`);
        const ref = resolveConversationArg(conversation);
        if (!ref || (historySelfOnly && !ownsConversationRef(ref))) return undefined;
        return store.messageById(ref, messageId) as AppEvent | undefined;
      },
      hasSentMessage: (messageId, conversation) => {
        assertHistoryAllowed();
        if (state === 'stopped') throw new Error(`App instance "${instanceId}" is stopped.`);
        const ref = conversation === undefined ? undefined : resolveConversationArg(conversation);
        return !!account && (conversation === undefined || !!ref && ownsConversationRef(ref)) && store.sentMessage(messageId, account, ref);
      },
      lastReceivedAt: () => {
        assertHistoryAllowed();
        if (!account || state === 'stopped') return undefined;
        return store.lastReceivedAt(account, instanceId);
      },
      latestConversationMessage: conversation => {
        const id = context.history.latestMessageId!(conversation);
        const num = Number(id);
        return Number.isSafeInteger(num) && String(num) === id ? num : id;
      },
      latestMessageId: conversation => {
        assertHistoryAllowed();
        if (state === 'stopped') throw new Error(`App instance "${instanceId}" is stopped.`);
        const ref = resolveConversationArg(conversation);
        if (!ref || (historySelfOnly && !ownsConversationRef(ref))) return undefined;
        return store.latestGroupMessage(ref);
      },
      lastSuccessfulAction: operation => {
        assertHistoryAllowed();
        if (state === 'stopped') throw new Error(`App instance "${instanceId}" is stopped.`);
        const kind = formatAppToolName(instanceId, operation, traits.multiInstance);
        if (!ownsActionKind(kind)) return undefined;
        return store.lastSuccessfulAction(kind);
      },
      actions: (filter = {}) => {
        assertHistoryAllowed();
        if (state === 'stopped') throw new Error(`App instance "${instanceId}" is stopped.`);
        const kinds = filter.operations?.length
          ? filter.operations
              .map(op => formatAppToolName(instanceId, op, traits.multiInstance))
              .filter(ownsActionKind)
          : undefined;
        if (kinds && kinds.length === 0) return [];
        const prefix = traits.multiInstance ? `${instanceId}__` : undefined;
        const singletonKinds = !traits.multiInstance ? [...registeredToolsByName.keys()] : undefined;
        return store.queryActions({
          ...(kinds ? { kinds } : prefix ? { kindPrefix: prefix } : { kinds: singletonKinds ?? [] }),
          ...(filter.status !== undefined ? { status: filter.status } : {}),
          ...(filter.since !== undefined ? { since: filter.since } : {}),
          ...(filter.until !== undefined ? { until: filter.until } : {}),
          ...(filter.limit !== undefined ? { limit: filter.limit } : {}),
          ...(filter.order !== undefined ? { order: filter.order } : {}),
        });
      },
      subscribeActions: listener => {
        assertHistoryAllowed();
        if (state === 'stopped' || state === 'stopping') return () => {};
        const off = store.subscribe(notice => {
          if (notice.kind === 'action' && ownsActionKind(notice.action.kind)) {
            listener(notice.action);
          }
        });
        const wrapped = () => {
          storeSubscriptions.delete(wrapped);
          off();
        };
        storeSubscriptions.add(wrapped);
        return wrapped;
      },
      subscribeForgotten: listener => {
        assertHistoryAllowed();
        if (state === 'stopped' || state === 'stopping') return () => {};
        const off = options.subscribeForgotten?.(listener) ?? store.subscribe(notice => {
          if (notice.kind === 'trace' && notice.name === 'memory_forgotten') {
            listener();
          }
        });
        const wrapped = () => {
          storeSubscriptions.delete(wrapped);
          off();
        };
        storeSubscriptions.add(wrapped);
        return wrapped;
      },
      legacySetting: <T = unknown>(key: string, fallback?: T): T | undefined => {
        assertHistoryAllowed();
        if (state === 'stopped') throw new Error(`App instance "${instanceId}" is stopped.`);
        if (historySelfOnly && !isScopedSettingKey(key)) {
          throw new Error(
            `Permission denied: app instance "${instanceId}" declares permissions.history = "self" and cannot read unscoped setting "${key}".`,
          );
        }
        return structuredClone(store.setting<T | undefined>(key, fallback));
      },
    },
    ...(semantics ? { semantics } : {}),
    recordAction: async (operation, args, dispatch, actionOptions = {}) => {
      assertActive();
      const scope = invocation.getStore();
      if (scope === 'read-only') throw new ActionNotDispatchedError('This read-only tool cannot perform external actions.');
      scope?.write();
      const instance = hostRef?.get(instanceId);
      if (!permitsOperation(permissions, operation) || (instance?.hasOperation(operation)
        && (!instance.operationAllowed(operation) || instance.operationReadOnly(operation)))) {
        throw new ActionNotDispatchedError(`Operation "${operation}" is not enabled for writes.`);
      }
      const kind = formatAppToolName(instanceId, operation, traits.multiInstance);
      const policies = scope?.runtime.config.policies;
      const target = instance?.chatTarget(kind, args, policies);
      if (policies && [target, actionOptions.conversation].some(ref => ref && conversationPolicyMode(policies, ref) === 'observe-only')) {
        throw new ActionNotDispatchedError('Outgoing action blocked by observe-only conversation policy.');
      }
      const conversation = target ?? actionOptions.conversation;
      const thought = scope?.runtime.context();
      const key = actionOptions.key ?? `${kind}:${crypto.randomUUID()}`;
      const message = messageAction(operation, args);
      const attempt = store.beginAction(key, kind, args, [...thought?.sources ?? []], [...thought?.triggers ?? []],
        scope ? scope.runtime.config.limits.actionsPerHour : actionsPerHour, conversation, chatAction(kind) || undefined, message, resources.slots.size ? resources.slots : undefined);
      if (attempt.fresh) {
        let dispatched = false;
        const finish = trackToolAction(store, attempt.action.id, () => dispatched);
        const callSignal = AbortSignal.any([controller.signal, ...scope ? [scope.signal] : [], ...actionOptions.signal ? [actionOptions.signal] : []]);
        try {
          callSignal.throwIfAborted();
          dispatched = true;
          const result = await dispatch(callSignal);
          finish('success', result, conversation, message);
        } catch (error) {
          const status = !dispatched || isActionNotDispatched(error) || definitelyFailed(error, operation)
            ? 'failed'
            : 'unknown';
          finish(status, nativeErrorResult(error), conversation);
        }
      }
      return { outcome: receipt(store.actionById(attempt.action.id)!), reused: !attempt.fresh };
    },
    tool: tool => {
      assertStaged();
      if (
        !tool ||
        typeof tool.name !== 'string' ||
        !TOOL_NAME_PATTERN.test(tool.name) ||
        typeof tool.description !== 'string' ||
        !tool.description.trim() ||
        typeof tool.execute !== 'function' ||
        !tool.parameters ||
        tool.parameters.type !== 'object'
      ) {
        throw new Error(`Invalid tool declaration in app instance "${instanceId}": needs valid name, description, object parameters, and execute function.`);
      }
      if (tool.review && !tool.readOnly) {
        throw new Error(`Tool "${tool.name}" in "${instanceId}": only read-only tools may run during memory review.`);
      }
      if (tool.experienceKind !== undefined && (typeof tool.experienceKind !== 'string' || !LOCAL_KIND_PATTERN.test(tool.experienceKind))) {
        throw new Error(`Tool "${tool.name}" experienceKind must be a local event kind.`);
      }
      if (tool.available !== undefined && typeof tool.available !== 'function') {
        throw new Error(`Tool "${tool.name}" available must be a function.`);
      }
      if (tool.chatTarget !== undefined && typeof tool.chatTarget !== 'function') {
        throw new Error(`Tool "${tool.name}" chatTarget must be a function.`);
      }
      if (tool.stale && !tool.chatTarget) {
        throw new Error(`Stale tool "${tool.name}" must declare chatTarget.`);
      }
      if (tool.readOnly && (tool.chatTarget || tool.stale || tool.endsThought)) {
        throw new Error(`Read-only tool "${tool.name}" cannot declare chat action hooks.`);
      }
      const schema = sanitizeToolSchema(structuredClone(tool.parameters) as TSchema);
      // Exercise TypeBox schema compilation eagerly so malformed schemas fail before activation.
      Check(schema, {});
      const toolName = formatAppToolName(instanceId, tool.name, traits.multiInstance);
      if (registeredToolsByBare.has(tool.name) || registeredToolsByName.has(toolName)) {
        throw new Error(`Duplicate tool "${tool.name}" (${toolName}) in app instance "${instanceId}".`);
      }
      const entry: RegisteredTool = {
        bareName: tool.name,
        toolName,
        tool: { ...tool, parameters: structuredClone(tool.parameters) },
        schema,
      };
      registeredTools.push(entry);
      registeredToolsByBare.set(tool.name, entry);
      registeredToolsByName.set(toolName, entry);
    },
    catalog: catalog => {
      assertStaged();
      const bound = bindNativeCatalog({
        instanceId,
        appId: definition.id,
        multiInstance: traits.multiInstance,
        account,
        catalog,
        permissions,
        isActive: () => state === 'active',
        lifetimeSignal: controller.signal,
        isForgotten: (chat, id) => store.isMessageForgotten(chat, id, instanceId),
        validatePermissions: false,
      });
      boundCatalogs.push(bound);
      for (const note of bound.promptNotes) notes.push(note);
    },
    capability: (name, handler) => {
      assertStaged();
      if (typeof name !== 'string' || !CAPABILITY_ID_PATTERN.test(name)) {
        throw new Error(`Invalid capability name "${String(name)}" in app instance "${instanceId}".`);
      }
      if (!handler || typeof handler !== 'object' || typeof handler.execute !== 'function') {
        throw new Error(`Capability "${name}" in app instance "${instanceId}" requires an execute(args, call) function.`);
      }
      if (handler.description !== undefined && typeof handler.description !== 'string') {
        throw new Error(`Capability "${name}" description must be a string.`);
      }
      if (handler.allowed !== undefined && typeof handler.allowed !== 'function') {
        throw new Error(`Capability "${name}" allowed must be a function.`);
      }
      if (handler.chatTarget !== undefined && typeof handler.chatTarget !== 'function') {
        throw new Error(`Capability "${name}" chatTarget must be a function.`);
      }
      if (capabilities.has(name)) {
        throw new Error(`Duplicate capability "${name}" in app instance "${instanceId}".`);
      }
      capabilities.set(name, handler);
    },
    quota: (name: string, quotaOptions: AppQuotaOptions): AppQuota => {
      if (state === 'stopped') throw new Error(`App instance "${instanceId}" is stopped.`);
      if (typeof name !== 'string' || !QUOTA_NAME_PATTERN.test(name)) {
        throw new Error(`Invalid quota name "${String(name)}" in app instance "${instanceId}".`);
      }
      if (!quotaOptions || !Number.isSafeInteger(quotaOptions.limit) || quotaOptions.limit < 1) {
        throw new Error(`Quota "${name}" limit must be a positive integer.`);
      }
      if (!Number.isSafeInteger(quotaOptions.windowMs) || quotaOptions.windowMs < 1) {
        throw new Error(`Quota "${name}" windowMs must be a positive integer.`);
      }
      if (quotaOptions.minGapMs !== undefined && (!Number.isSafeInteger(quotaOptions.minGapMs) || quotaOptions.minGapMs < 0)) {
        throw new Error(`Quota "${name}" minGapMs must be a non-negative integer.`);
      }
      if (quotaOptions.cooldownMs !== undefined && (!Number.isSafeInteger(quotaOptions.cooldownMs) || quotaOptions.cooldownMs < 1)) {
        throw new Error(`Quota "${name}" cooldownMs must be a positive integer.`);
      }
      const key = `__quota:${name}`;
      const { limit, windowMs, minGapMs = 0, cooldownMs = 60_000 } = quotaOptions;

      const readQuota = (now: number) => {
        const raw = context.storage.get<StoredQuotaState>(key);
        const timestamps = Array.isArray(raw?.timestamps)
          ? raw.timestamps
              .filter((ts): ts is number => typeof ts === 'number' && Number.isFinite(ts) && ts > now - windowMs)
              .sort((a, b) => a - b)
          : [];
        const lastAt = typeof raw?.lastAt === 'number' && Number.isFinite(raw.lastAt)
          ? raw.lastAt
          : (timestamps.length ? timestamps[timestamps.length - 1]! : null);
        const cooldownActive = typeof raw?.cooldownUntil === 'number' && Number.isFinite(raw.cooldownUntil) && now < raw.cooldownUntil;
        const cooldownUntil = cooldownActive ? raw!.cooldownUntil! : null;
        const cooldownReason = cooldownActive && typeof raw?.cooldownReason === 'string' ? raw.cooldownReason : undefined;
        return { timestamps, lastAt, cooldownUntil, cooldownReason };
      };

      const computeStatus = (snapshot: ReturnType<typeof readQuota>, now: number): AppQuotaStatus => {
        const used = snapshot.timestamps.length;
        const remaining = Math.max(0, limit - used);
        const resetAt = used > 0 ? snapshot.timestamps[0]! + windowMs : null;
        if (snapshot.cooldownUntil !== null && now < snapshot.cooldownUntil) {
          return {
            name,
            allowed: false,
            reason: 'cooldown',
            retryAfterMs: snapshot.cooldownUntil - now,
            used,
            limit,
            remaining,
            windowMs,
            resetAt,
            lastAt: snapshot.lastAt,
            cooldownUntil: snapshot.cooldownUntil,
            ...(snapshot.cooldownReason !== undefined ? { cooldownReason: snapshot.cooldownReason } : {}),
          };
        }
        if (used >= limit) {
          return {
            name,
            allowed: false,
            reason: 'limit',
            retryAfterMs: Math.max(1, (snapshot.timestamps[0]! + windowMs) - now),
            used,
            limit,
            remaining: 0,
            windowMs,
            resetAt,
            lastAt: snapshot.lastAt,
            cooldownUntil: null,
          };
        }
        if (minGapMs > 0 && snapshot.lastAt !== null && now < snapshot.lastAt + minGapMs) {
          return {
            name,
            allowed: false,
            reason: 'min_gap',
            retryAfterMs: (snapshot.lastAt + minGapMs) - now,
            used,
            limit,
            remaining,
            windowMs,
            resetAt,
            lastAt: snapshot.lastAt,
            cooldownUntil: null,
          };
        }
        return {
          name,
          allowed: true,
          retryAfterMs: 0,
          used,
          limit,
          remaining,
          windowMs,
          resetAt,
          lastAt: snapshot.lastAt,
          cooldownUntil: null,
        };
      };

      const inspect = (now = Date.now()): AppQuotaStatus => computeStatus(readQuota(now), now);

      return {
        check: inspect,
        status: inspect,
        consume: (now = Date.now()): AppQuotaStatus => {
          const snapshot = readQuota(now);
          const current = computeStatus(snapshot, now);
          if (!current.allowed) return current;
          const timestamps = [...snapshot.timestamps, now];
          const nextState: StoredQuotaState = { timestamps, lastAt: now, cooldownUntil: null };
          context.storage.set(key, nextState);
          return {
            name,
            allowed: true,
            retryAfterMs: 0,
            used: timestamps.length,
            limit,
            remaining: Math.max(0, limit - timestamps.length),
            windowMs,
            resetAt: timestamps[0]! + windowMs,
            lastAt: now,
            cooldownUntil: null,
          };
        },
        cooldown: (now = Date.now(), reason?: string): AppQuotaStatus => {
          const snapshot = readQuota(now);
          const cooldownUntil = now + cooldownMs;
          const nextState: StoredQuotaState = {
            timestamps: snapshot.timestamps,
            lastAt: snapshot.lastAt,
            cooldownUntil,
            ...(reason !== undefined ? { cooldownReason: reason } : {}),
          };
          context.storage.set(key, nextState);
          return computeStatus(
            { timestamps: snapshot.timestamps, lastAt: snapshot.lastAt, cooldownUntil, cooldownReason: reason },
            now,
          );
        },
      };
    },
    activity: activity => {
      assertStaged();
      if (
        !activity ||
        typeof activity.activity !== 'string' ||
        !activity.activity.trim() ||
        !Array.isArray(activity.tools) ||
        !activity.tools.length ||
        activity.tools.some(name => typeof name !== 'string' || !name.trim())
      ) {
        throw new Error(`Invalid activity in app instance "${instanceId}": requires description and non-empty tool list.`);
      }
      if (activity.instructions !== undefined && (typeof activity.instructions !== 'string' || !activity.instructions.trim())) {
        throw new Error(`Activity instructions in app instance "${instanceId}" must be a non-empty string.`);
      }
      rawActivities.push({
        activity: activity.activity,
        tools: [...activity.tools],
        ...(activity.instructions !== undefined ? { instructions: activity.instructions } : {}),
        ...(activity.insertBefore !== undefined ? { insertBefore: activity.insertBefore } : {}),
        ...(activity.currentValue ? { currentValue: { tool: activity.currentValue.tool, read: activity.currentValue.read } } : {}),
      });
    },
    promptNote: note => {
      assertStaged();
      if (typeof note !== 'string' || !note.trim()) {
        throw new Error(`promptNote in app instance "${instanceId}" must be a non-empty string.`);
      }
      notes.push(note.trim());
    },
    messages: projector => {
      assertStaged();
      if (!account || messages || !projector) throw new Error('A bound account can register one message projector.');
      messages = projector;
    },
    publish: event => publish(event),
    publishBacklog: messages => {
      assertActive();
      store.transaction(() => {
        for (const event of messages) {
          if (event.origin !== undefined || event.kind !== 'message' || !event.conversation
            || event.conversation.type === 'private' || !event.messageId || !Number.isFinite(event.at)
            || event.ephemeral || (event.attention && event.attention !== 'normal')) {
            throw new Error('Expected a dated group, channel or thread message with a message ID.');
          }
          publish(event, true);
        }
      });
    },
    observe: provider => {
      assertStaged();
      if (typeof provider !== 'function') throw new Error('observe requires a function.');
      observations.push(provider);
    },
    images: provider => {
      assertStaged();
      if (typeof provider !== 'function') throw new Error('images requires a function.');
      imageProviders.push(provider);
    },
    media: provider => {
      assertStaged();
      if (typeof provider !== 'function') throw new Error('media requires a function.');
      mediaProviders.push(provider);
    },
    display: projector => {
      assertStaged();
      if (!projector || typeof projector !== 'object') throw new Error('display requires a projector object.');
      displayRaw.push(projector);
    },
    recordFormatter: formatter => {
      assertStaged();
      if (!formatter || typeof formatter.platform !== 'string' || typeof formatter.create !== 'function') {
        throw new Error('recordFormatter requires a valid ChatRecordFormatter.');
      }
      formatters.push(formatter);
    },
    encodeMedia: encoder => {
      assertStaged();
      if (typeof encoder !== 'function') throw new Error('encodeMedia requires a function.');
      mediaEncoders.push(encoder);
    },
    resolveMedia: resolver => {
      assertStaged();
      if (typeof resolver !== 'function') throw new Error('resolveMedia requires a function.');
      mediaResolvers.push(resolver);
    },
    imageViewer: resolver => {
      assertStaged();
      if (typeof resolver !== 'function') throw new Error('imageViewer requires a function.');
      imageViewers.push(resolver);
    },
    mediaPreviewUrl: resolver => {
      assertStaged();
      if (typeof resolver !== 'function') throw new Error('mediaPreviewUrl requires a function.');
      mediaPreviewResolvers.push(resolver);
    },
    emojiNames: provider => {
      assertStaged();
      if (!provider || typeof provider.known !== 'function') throw new Error('emojiNames requires a provider with known().');
      emojiProviders.push(provider);
    },
    actionCaption: formatter => {
      assertStaged();
      if (typeof formatter !== 'function') throw new Error('actionCaption requires a function.');
      actionCaptions.push(formatter);
    },
    manage: ((
      commandOrHandler: string | ((command: string, args: Record<string, any>) => unknown),
      handler?: (args: Record<string, any>) => unknown,
      manageOptions?: AppManageOptions,
    ) => {
      assertStaged();
      if (typeof commandOrHandler === 'string') {
        if (!MANAGE_COMMAND_PATTERN.test(commandOrHandler) || typeof handler !== 'function') {
          throw new Error(`Invalid manage command "${commandOrHandler}" in app instance "${instanceId}".`);
        }
        if (manageOptions !== undefined && (typeof manageOptions !== 'object' || manageOptions === null || Array.isArray(manageOptions))) {
          throw new Error(`Invalid manage options for command "${commandOrHandler}" in app instance "${instanceId}".`);
        }
        if (manageOptions?.readOnly !== undefined && typeof manageOptions.readOnly !== 'boolean') {
          throw new Error(`Invalid readOnly option for manage command "${commandOrHandler}" in app instance "${instanceId}".`);
        }
        if (manageCommands.has(commandOrHandler)) {
          throw new Error(`Duplicate manage command "${commandOrHandler}" in app instance "${instanceId}".`);
        }
        const readOnly = manageOptions?.readOnly === undefined
          ? (commandOrHandler === 'view' || commandOrHandler === 'read')
          : manageOptions.readOnly;
        manageCommands.set(commandOrHandler, { handler, readOnly });
        return;
      }
      if (typeof commandOrHandler !== 'function') throw new Error('manage requires a function.');
      manageHandler = commandOrHandler;
    }) as NonNullable<AppContext['manage']>,
    onStart: hook => {
      assertStaged();
      if (typeof hook !== 'function') throw new Error('onStart requires a function.');
      startHooks.push(hook);
    },
    every: (ms, run, label) => {
      assertStaged();
      if (!Number.isSafeInteger(ms) || ms < 100 || ms > 2_147_483_647 || typeof run !== 'function') {
        throw new Error('every requires a function and an integer interval from 100 to 2147483647 ms.');
      }
      const job: TrackedJob = {
        kind: 'every',
        label: (typeof label === 'string' && label.trim()) || run.name || `every:${ms}ms#${timers.length + 1}`,
        running: false,
        runs: 0,
        failures: 0,
        consecutiveFailures: 0,
        nextAllowedAt: 0,
      };
      timers.push({ ms, run, busy: false, job });
    },
    background: (run, label) => {
      if (typeof run !== 'function') throw new Error('background requires a function.');
      void trackBackground(run, label);
    },
    onDispose: cleanup => {
      assertStaged();
      if (typeof cleanup !== 'function') throw new Error('onDispose requires a function.');
      disposeHooks.push(cleanup);
    },
  };

  const finalize = (): AppRuntimeInstance => {
    // Detect collisions between custom ctx.tool() declarations and ctx.catalog() operations.
    const allToolNames = new Set<string>(registeredToolsByName.keys());
    const allBareOps = new Set<string>(registeredToolsByBare.keys());
    for (const catalog of boundCatalogs) {
      for (const op of catalog.operations.values()) {
        if (allToolNames.has(op.toolName)) {
          throw new Error(`Duplicate tool name "${op.toolName}" across catalog and tools in app instance "${instanceId}".`);
        }
        allToolNames.add(op.toolName);
        allBareOps.add(op.operation);
      }
    }

    // Validate permissions against the combined registered operations of this instance when operations exist.
    if (allBareOps.size > 0) {
      validateToolPermissions(permissions, undefined, allBareOps);
    }

  const findCatalogByTool = (toolName: string) => boundCatalogs.find(catalog => catalog.operations.has(toolName));
  const findCatalogByOp = (operation: string) => boundCatalogs.find(catalog => catalog.byOperation.has(operation));

  const bareOpForTool = (toolName: string): string | undefined => {
    const custom = registeredToolsByName.get(toolName);
    if (custom) return custom.bareName;
    const cat = findCatalogByTool(toolName);
    return cat?.definition(toolName)?.name;
  };

  const makeInspector = (): Required<AppInspector> => ({
    list: filter => hostRef?.listInstances(filter) ?? [],
    allowed: (targetInstanceId, operation) => hostRef?.operationAllowed(targetInstanceId, operation) ?? false,
    chatTarget: (targetInstanceId, operation, parameters) => hostRef?.operationChatTarget(targetInstanceId, operation, parameters),
    providers: capability => hostRef?.listCapabilityProviders(capability) ?? [],
    capabilityTarget: (targetInstanceId, capability, parameters) => hostRef?.capabilityChatTarget(targetInstanceId, capability, parameters),
  });

  const resolveUserTarget = (target: UserChatTarget | undefined): string | undefined => {
    if (!target || typeof target.instance !== 'string' || typeof target.id !== 'string' || !target.id) return undefined;
    const info = hostRef?.listInstances().find(item => item.instanceId === target.instance);
    if (!info?.platform || !info.accountId) return undefined;
    return conversationRef({ platform: info.platform, accountId: info.accountId }, target.type, target.id);
  };

  const ownsEvent = (event: EnvironmentEvent): boolean => {
    if (account && event.source?.platform === account.platform && event.source.accountId === account.accountId) return true;
    return event.kind.startsWith(`app:${instanceId}:`);
  };
  // A peer observation must match the exact producer and kind registered in setup.
  const acceptsEvent = (event: EnvironmentEvent): boolean => {
    if (resources.accepts(event)) return true;
    if (account || traits.multiInstance || event.kind.startsWith('app:')) return ownsEvent(event);
    return true;
  };

  // Qualify bare activity tool references for multiInstance apps.
  const qualifyActivityTool = (name: string): string => {
    if (!traits.multiInstance) return name;
    if (registeredToolsByBare.has(name)) return registeredToolsByBare.get(name)!.toolName;
    const cat = findCatalogByOp(name);
    if (cat) return cat.toolNameFor(name)!;
    return name;
  };
  const activities: OnlineActivity[] = rawActivities.map(act => ({
    ...act,
    tools: act.tools.map(qualifyActivityTool),
    ...(act.currentValue ? { currentValue: { ...act.currentValue, tool: qualifyActivityTool(act.currentValue.tool) } } : {}),
  }));

  const projectors: DisplayProjector[] = displayRaw.map(projector =>
    adaptDisplayProjector(projector, instanceId, account, bareOpForTool),
  );

  type AppToolOutput = {
    images: { type: 'image'; data: string; mimeType: string }[];
    labels: string[];
    continuationCursor?: string | null;
  };
  const executeToolEntry = async (
    entry: RegisteredTool,
    args: unknown,
    runtime: ToolRuntime,
    signal: AbortSignal | undefined,
    output?: AppToolOutput,
  ): Promise<unknown> => {
    assertActive();
    if (!permitsOperation(permissions, entry.bareName)) {
      throw new ActionNotDispatchedError(`Operation "${entry.bareName}" on "${instanceId}" is disabled by operator permissions.`);
    }
    if (!Check(entry.schema, args)) {
      throw new ActionNotDispatchedError(`Invalid arguments for ${entry.toolName}.`);
    }
    const thought = runtime.context();
    const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
    let open = true;
    const sources = new Set<string>();
    let imageSlots = Math.min(runtime.config.limits.maxImages, 20);
    let imageBytes = 0;
    let localImageCount = 0;
    let localImageBytes = 0;

    const check = () => {
      assertActive();
      if (!open || runtime.context() !== thought) throw new Error('This app tool call has ended.');
      runtime.check(combined);
    };
    const write = () => {
      check();
      if (thought.reviewing || entry.tool.readOnly) {
        throw new ActionNotDispatchedError('This read-only tool cannot perform external actions.');
      }
    };
    const citeActionSources = (ids?: readonly string[]) => {
      const cited = [...new Set(ids)];
      for (const id of cited) {
        const event = typeof id === 'string' && store.event(id);
        if (!event || (historySelfOnly && !ownsHistoryEvent(event)) || (historyDenied && !sources.has(id))) {
          throw new ActionNotDispatchedError('An action source is missing or unavailable to this app.');
        }
      }
      for (const id of cited) thought.sources.add(id);
      return cited;
    };

    const inspector = makeInspector();
    const call: AppCall = {
      resources: resources.call(runtime, check, write),
      signal: combined,
      reviewing: thought.reviewing ?? false,
      ...(entry.tool.readOnly && !parallelQuery(entry.tool) && output ? {
        continuation(cursor: string | null) {
          check();
          if (cursor !== null && (typeof cursor !== 'string' || !cursor.trim() || cursor.length > 4096)) {
            throw new Error('Continuation requires a non-empty cursor up to 4096 characters, or null.');
          }
          // Keep opaque platform cursors out of the model response and tool details.
          output.continuationCursor = cursor === null ? null : digest(cursor);
        },
      } : {}),
      record: (kind, value, options) => {
        check();
        const sourceIds = options?.sourceIds?.filter(id => typeof id === 'string' && id);
        const derivedFrom = options?.derivedFrom?.filter(id => typeof id === 'string' && id);
        const record = () => runtime.record(`app:${instanceId}:${kind}`, value, options?.origin, undefined,
          options?.activity, options?.activity ? [...(sourceIds ?? []), ...(derivedFrom ?? [])] : undefined);
        // Publish the event only after its evidence is part of the same commit.
        const recorded = sourceIds?.length || derivedFrom?.length ? store.transaction(() => {
          const event = record();
          if (sourceIds?.length) for (const id of store.linkEventSources(event.sourceId, sourceIds)) thought.sources.add(id);
          if (derivedFrom?.length) for (const id of store.linkEventDerivations(event.sourceId, derivedFrom)) thought.sources.add(id);
          return event;
        }) : record();
        sources.add(recorded.sourceId);
        return recorded;
      },
      attachImages: async (sourceId, urls) => {
        check();
        if (!sources.has(sourceId) || !Array.isArray(urls) || urls.some(url => typeof url !== 'string') || urls.length > 100) {
          throw new Error('Images need URLs from a source recorded by this invocation.');
        }
        const available = new Set<string>();
        const collect = (value: unknown) => {
          if (typeof value === 'string') available.add(value);
          else if (value && typeof value === 'object') Object.values(value).forEach(collect);
        };
        collect(store.event(sourceId)?.payload);
        const unique = [...new Set(urls)];
        if (unique.some(url => !available.has(url))) {
          throw new Error('An image URL does not appear in the recorded source.');
        }
        const selected = unique.slice(0, imageSlots);
        imageSlots -= selected.length;
        const delivery = { attached: [] as string[], failed: [] as { url: string; error: string }[], omitted: unique.slice(selected.length) };
        const results = await Promise.all(
          selected.map(async url => {
            try { return { url, image: await fetchImage(url, combined, undefined, allowedNetwork !== undefined ? checkNetworkUrl : undefined) }; }
            catch { check(); return { url }; }
          }),
        );
        check();
        for (const { url, image } of results) {
          if (!image) {
            delivery.failed.push({ url, error: 'Image unavailable; its appearance has not been perceived.' });
            continue;
          }
          if (imageBytes + image.data.length > 12_000_000) {
            delivery.omitted.push(url);
            continue;
          }
          imageBytes += image.data.length;
          delivery.attached.push(url);
          output?.labels.push(`Image from ${sourceId}: ${url}`);
          output?.images.push({ type: 'image', data: image.data.toString('base64'), mimeType: image.type });
        }
        return delivery;
      },
      attachImageData: (label, image) => {
        check();
        if (typeof label !== 'string') {
          throw new Error('Image label must be a string.');
        }
        if (
          !image ||
          !(image.data instanceof Uint8Array) ||
          image.data.byteLength === 0 ||
          typeof image.mimeType !== 'string' ||
          !/^image\/[a-z0-9.+-]+$/i.test(image.mimeType.trim())
        ) {
          throw new Error('attachImageData requires non-empty Uint8Array data and an image/* mimeType.');
        }
        if (localImageCount >= 20) {
          throw new Error('At most 20 local images may be attached to one tool response.');
        }
        if (localImageBytes + image.data.byteLength > 20_000_000) {
          throw new Error('Attached image data exceeds the 20 MB per-response limit.');
        }
        localImageCount++;
        localImageBytes += image.data.byteLength;
        const mimeType = image.mimeType.trim().toLowerCase();
        const base64 = Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength).toString('base64');
        output?.labels.push(label);
        output?.images.push({ type: 'image', data: base64, mimeType });
      },
      action: async (kind, parameters, dispatch): Promise<AppActionResult> => {
        write();
        const actionKind = `app:${instanceId}:${kind}`;
        const message = messageAction(kind, parameters);
        const target = entry.tool.chatTarget ? resolveUserTarget(entry.tool.chatTarget(args, inspector)) : undefined;
        const attempt = store.beginAction(
          `${actionKind}:${crypto.randomUUID()}`,
          actionKind,
          parameters,
          [...thought.sources],
          [...thought.triggers],
          runtime.config.limits.actionsPerHour,
          target,
          chatAction(entry.toolName), message, resources.slots.size ? resources.slots : undefined,
        );
        if (attempt.fresh) {
          let dispatched = false;
          const finish = trackToolAction(store, attempt.action.id, () => dispatched);
          try {
            check();
            dispatched = true;
            const result = await dispatch(combined);
            finish('success', result, target, message);
          } catch (error) {
            const status = !dispatched || definitelyFailed(error, actionKind) ? 'failed' : 'unknown';
            finish(status, nativeErrorResult(error), target);
          }
        }
        return { outcome: receipt(store.actionById(attempt.action.id)!), reused: !attempt.fresh };
      },
      apps: {
        list: filter => {
          check();
          return inspector.list(filter);
        },
        allowed: (targetInstanceId, operation) => {
          check();
          return inspector.allowed(targetInstanceId, operation);
        },
        chatTarget: (targetInstanceId, operation, parameters) => {
          check();
          return inspector.chatTarget(targetInstanceId, operation, parameters);
        },
        providers: capability => {
          check();
          return inspector.providers(capability);
        },
        capabilityTarget: (targetInstanceId, capability, parameters) => {
          check();
          return inspector.capabilityTarget(targetInstanceId, capability, parameters);
        },
        query: async (targetInstanceId, operation, parameters) => {
          check();
          if (!hostRef) throw new ActionNotDispatchedError('AppHost is not attached.');
          return hostRef.queryOperation(targetInstanceId, operation, parameters, runtime, combined, parallelQuery(entry.tool));
        },
        action: async (targetInstanceId, operation, parameters): Promise<AppActionResult> => {
          write();
          if (!hostRef) throw new ActionNotDispatchedError('AppHost is not attached.');
          return hostRef.executeActionOperation(targetInstanceId, operation, parameters, runtime, combined);
        },
        perform: async (kind, parameters, run, performOptions): Promise<AppActionResult> => {
          write();
          if (!hostRef) throw new ActionNotDispatchedError('AppHost is not attached.');
          if (typeof kind !== 'string' || !LOCAL_KIND_PATTERN.test(kind)) {
            throw new ActionNotDispatchedError('An action kind must be a local identifier.');
          }
          const target = performOptions?.target ?? entry.tool.chatTarget?.(args, inspector);
          const conversation = resolveUserTarget(target);
          const actionKind = `app:${instanceId}:${kind}`;
          const sourceIds = citeActionSources(performOptions?.sourceIds);
          const attempt = store.beginAction(
            `${actionKind}:${crypto.randomUUID()}`,
            actionKind,
            parameters,
            [...thought.sources],
            [...thought.triggers],
            runtime.config.limits.actionsPerHour,
            conversation,
            chatAction(entry.toolName),
          );
          if (attempt.fresh) {
            let dispatched: string | undefined;
            const delivery = new Delivery();
            const finish = trackToolAction(store, attempt.action.id, () => dispatched !== undefined);
            try {
              if (sourceIds.length) store.linkEventSources(attempt.action.id, sourceIds);
              const result = await run(async (targetInstanceId, operation, actionArgs) => {
                check();
                if (dispatched !== undefined) {
                  throw new Error('apps.perform may dispatch at most one operation per recorded action.');
                }
                const resolved = hostRef!.prepareDispatch(targetInstanceId, operation, actionArgs, runtime);
                resolved.markMediaUses(attempt.action.id);
                if (resolved.message || hostRef!.chatAction(resolved.toolName)) {
                  store.markChatDispatch(attempt.action.id, resolved.message, resolved.conversation, actionArgs);
                }
                dispatched = operation;
                return delivery.capture(resolved, await resolved.run(combined));
              }, combined);
              finish('success', result, delivery.conversation ?? conversation, delivery.binding(result));
            } catch (error) {
              const status = dispatched === undefined || definitelyFailed(error, dispatched) ? 'failed' : 'unknown';
              finish(status, nativeErrorResult(error), dispatched ? undefined : conversation);
            }
          }
          return { outcome: receipt(store.actionById(attempt.action.id)!), reused: !attempt.fresh };
        },
        invokeCapability: async (targetInstanceId, capability, parameters, invokeOptions): Promise<AppActionResult> => {
          write();
          if (typeof capability !== 'string' || !CAPABILITY_ID_PATTERN.test(capability)) {
            throw new ActionNotDispatchedError(`Invalid capability identifier "${String(capability)}".`);
          }
          if (allowedPeerCapabilities !== undefined && !allowedPeerCapabilities.includes(capability)) {
            throw new ActionNotDispatchedError(
              `Permission denied: app instance "${instanceId}" is not permitted to invoke peer capability "${capability}" (manifest permissions.peerCapabilities).`,
            );
          }
          if (!hostRef) throw new ActionNotDispatchedError('AppHost is not attached.');
          if (invokeOptions?.actionKind !== undefined && (typeof invokeOptions.actionKind !== 'string' || !LOCAL_KIND_PATTERN.test(invokeOptions.actionKind))) {
            throw new ActionNotDispatchedError('An action kind must be a local identifier.');
          }
          return hostRef.executeCapability(targetInstanceId, capability, parameters, runtime, combined, {
            callerInstanceId: instanceId,
            callerAppId: definition.id,
            sourceIds: citeActionSources(invokeOptions?.sourceIds),
            ...(invokeOptions?.actionKind ? { actionKind: `app:${instanceId}:${invokeOptions.actionKind}` } : {}),
            ...(invokeOptions?.actionArgs ? { actionArgs: invokeOptions.actionArgs } : {}),
          });
        },
      },
    };

    try {
      check();
      const result = await invocation.run(
        entry.tool.readOnly || thought.reviewing ? 'read-only' : { write, signal: combined, runtime },
        () => entry.tool.execute(args, call),
      );
      check();
      return result;
    } finally {
      open = false;
    }
  };

  const { setup: _setup, ...manifestMeta } = definition;
  const contextVersion = definition.contextVersion
    ?? (boundCatalogs.length ? boundCatalogs.map(catalog => catalog.version).join(',') : '1');

  const viewerForImage = (label: string) => {
    for (const viewer of imageViewers) {
      try {
        const result = viewer(label);
        if (typeof result === 'string' && result) return result;
      } catch (error) { log('error', errorText(error)); }
    }
    return undefined;
  };
  const reviewToolsList = [
    ...registeredTools.filter(item => item.tool.review).map(item => item.toolName),
    ...boundCatalogs.flatMap(catalog => catalog.reviewTools),
  ];
  const chatActionsList = [
    ...registeredTools.filter(item => item.tool.chatTarget).map(item => item.toolName),
    ...boundCatalogs.flatMap(catalog => catalog.chatActions),
  ];
  const staleActionsList = [
    ...registeredTools.filter(item => item.tool.chatTarget && item.tool.stale).map(item => item.toolName),
    ...boundCatalogs.flatMap(catalog => catalog.staleActions),
  ];
  const customEndsThought = new Set(registeredTools.filter(item => item.tool.endsThought).map(item => item.toolName));
  const experienceKinds = new Map<string, string>([
    ...registeredTools
      .filter(item => item.tool.experienceKind)
      .map((item): [string, string] => [item.toolName, `app:${instanceId}:${item.tool.experienceKind}`]),
    ...boundCatalogs.flatMap(catalog =>
      [...catalog.operations.values()].map((op): [string, string] => [op.toolName, `app:${instanceId}:${op.operation}`]),
    ),
  ]);

  return {
    instanceId,
    appId: definition.id,
    manifest: structuredClone(manifestMeta),
    traits,
    essential,
    ...(account ? { account } : {}),
    contextVersion,
    dataDirectory,
    signal: controller.signal,
    enabled: () => isEnabled() && state !== 'stopping' && state !== 'stopped',
    attachHost: host => {
      hostRef = host;
    },
    listToolNames: () => [
      ...registeredTools.map(item => item.toolName),
      ...boundCatalogs.flatMap(catalog => [...catalog.operations.keys()]),
    ],
    toolDeclarations: () => {
      const custom = registeredTools
        .filter(item => permitsOperation(permissions, item.bareName) && (item.tool.available ? (() => { try { return Boolean(item.tool.available!(makeInspector())); } catch { return false; } })() : true))
        .map(item => ({
          name: item.toolName,
          description: item.tool.description,
          parameters: item.schema,
          ...(item.tool.defer ? { defer: true } : {}),
        }));
      const native = boundCatalogs.flatMap(catalog =>
        [...catalog.operations.values()]
          .filter(op => catalog.allowed(op.toolName))
          .map(op => ({
            name: op.toolName,
            description: op.definition.summary ?? op.operation,
            parameters: op.schema,
            ...(op.deferred ? { defer: true } : {}),
          })),
      );
      return [...custom, ...native];
    },
    operationToolName: operation => {
      const custom = registeredToolsByBare.get(operation);
      if (custom) return custom.toolName;
      return findCatalogByOp(operation)?.toolNameFor(operation);
    },
    hasOperation: operation => registeredToolsByBare.has(operation) || findCatalogByOp(operation) !== undefined,
    operationAllowed: operation => {
      const custom = registeredToolsByBare.get(operation);
      if (custom) {
        if (!permitsOperation(permissions, operation)) return false;
        if (custom.tool.available) {
          try { return Boolean(custom.tool.available(makeInspector())); }
          catch (error) { log('error', errorText(error)); return false; }
        }
        return true;
      }
      const catalog = findCatalogByOp(operation);
      return catalog ? catalog.allowedOperation(operation) : false;
    },
    operationParallel: operation => parallelQuery(registeredToolsByBare.get(operation)?.tool),
    operationReadOnly: operation => {
      const custom = registeredToolsByBare.get(operation);
      if (custom) return Boolean(custom.tool.readOnly);
      const catalog = findCatalogByOp(operation);
      return catalog?.definitionByOp(operation)?.readOnly;
    },
    nativeDefinition: toolName => findCatalogByTool(toolName)?.definition(toolName),
    nativeAllowed: toolName => findCatalogByTool(toolName)?.allowed(toolName) ?? false,
    nativeExecute: (toolName, args, signal) => {
      const catalog = findCatalogByTool(toolName);
      if (!catalog) {
        return Promise.reject(new ActionNotDispatchedError(`Unknown native operation "${toolName}" on "${instanceId}".`));
      }
      return catalog.definition(toolName)?.readOnly
        ? invocation.run('read-only', () => catalog.execute(toolName, args, signal))
        : catalog.execute(toolName, args, signal);
    },
    executeCustomOperation: async (operation, args, runtime, signal, readOnlyOnly) => {
      const entry = registeredToolsByBare.get(operation);
      if (!entry) throw new ActionNotDispatchedError(`Unknown operation "${operation}" on "${instanceId}".`);
      if (readOnlyOnly && !entry.tool.readOnly) {
        throw new ActionNotDispatchedError('Use apps.action for external writes.');
      }
      return executeToolEntry(entry, args, runtime, signal);
    },
    capabilities: () => {
      const items: AppCapabilityProviderInfo[] = [];
      for (const [capability, handler] of capabilities) {
        let allowed = true;
        if (handler.allowed) {
          try {
            allowed = Boolean(handler.allowed(frozenPermissions));
          } catch (error) {
            log('error', errorText(error));
            allowed = false;
          }
        }
        if (!allowed) continue;
        items.push({
          instanceId,
          appId: definition.id,
          ...(account ? { platform: account.platform, accountId: account.accountId } : {}),
          capability,
          ...(handler.description !== undefined ? { description: handler.description } : {}),
        });
      }
      return items;
    },
    hasCapability: capability => capabilities.has(capability),
    capabilityAllowed: capability => {
      const handler = capabilities.get(capability);
      if (!handler) return false;
      if (!handler.allowed) return true;
      try {
        return Boolean(handler.allowed(frozenPermissions));
      } catch (error) {
        log('error', errorText(error));
        return false;
      }
    },
    capabilityChatTarget: (capability, args) => {
      const handler = capabilities.get(capability);
      if (!handler?.chatTarget) return undefined;
      try {
        const target = handler.chatTarget(args);
        if (!target || typeof target.id !== 'string' || !target.id) return undefined;
        return { ...target, instance: target.instance || instanceId };
      } catch (error) {
        log('error', errorText(error));
        return undefined;
      }
    },
    executeCapability: async (capability, args, capCall) => {
      assertActive();
      const handler = capabilities.get(capability);
      if (!handler) {
        throw new ActionNotDispatchedError(`App instance "${instanceId}" does not provide capability "${capability}".`);
      }
      const allowed = handler.allowed ? Boolean(handler.allowed(frozenPermissions)) : true;
      if (!allowed) {
        throw new ActionNotDispatchedError(`The operator has not enabled capability "${capability}" on "${instanceId}".`);
      }
      return handler.execute(args, capCall);
    },
    jobs: () => {
      const format = (job: TrackedJob): AppJobInfo => ({
        instanceId,
        appId: definition.id,
        kind: job.kind,
        label: job.label,
        running: job.running,
        runs: job.runs,
        failures: job.failures,
        ...(job.lastStartedAt !== undefined ? { lastStartedAt: job.lastStartedAt } : {}),
        ...(job.lastFinishedAt !== undefined ? { lastFinishedAt: job.lastFinishedAt } : {}),
        ...(job.lastError !== undefined ? { lastError: job.lastError } : {}),
      });
      return [...timers.map(timer => format(timer.job)), ...backgroundJobs.map(format)];
    },
    jobFailures: () => totalJobFailures,
    lastJobError: () => lastJobErr,
    buildTools: runtime => {
      const customTools: PluginTool[] = registeredTools.map(entry => {
        const insertBefore = entry.tool.insertBefore
          ? traits.multiInstance && registeredToolsByBare.has(entry.tool.insertBefore)
            ? registeredToolsByBare.get(entry.tool.insertBefore)!.toolName
            : entry.tool.insertBefore
          : undefined;
        const executionMode = parallelQuery(entry.tool) ? 'parallel' : 'sequential';
        return {
          ...runtime.tool(entry.toolName, entry.tool.description, entry.schema, async (args, signal) => {
            const collector: AppToolOutput = { images: [], labels: [] };
            const result = await executeToolEntry(entry, args, runtime, signal, collector);
            const response = result === undefined && collector.images.length > 0
              ? { content: [] as ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[], details: {} }
              : jsonResult(result);
            if (entry.tool.readOnly && executionMode === 'sequential') {
              let cursor = collector.continuationCursor;
              if (cursor === undefined) {
                const legacy = legacyAppCursor(entry.tool.parameters, args, result);
                if (legacy !== undefined) cursor = digest(legacy);
              }
              if (cursor) response.details = { ...response.details, continuationCursor: cursor };
            }
            for (const [index, image] of collector.images.entries()) {
              const label = collector.labels[index];
              if (label && label.trim()) {
                response.content.push({ type: 'text', text: label });
              }
              response.content.push(rememberImageViewer(image, label ? viewerForImage(label) : undefined));
            }
            return response;
          }, { executionMode }),
          available: () => {
            if (!permitsOperation(permissions, entry.bareName)) return false;
            if (!entry.tool.available) return true;
            try { return Boolean(entry.tool.available(makeInspector())); }
            catch (error) { log('error', errorText(error)); return false; }
          },
          ...(entry.tool.readOnly ? { readOnly: true } : {}),
          ...(entry.tool.defer ? { defer: true } : {}),
          ...(entry.tool.documentation ? { documentation: entry.tool.documentation } : {}),
          ...(insertBefore ? { insertBefore } : {}),
        };
      });
      const catalogTools = boundCatalogs.flatMap(catalog => catalog.buildTools(runtime));
      return [...customTools, ...catalogTools];
    },
    reviewTools: () => reviewToolsList,
    chatActions: () => chatActionsList,
    chatAction,
    messageAction,
    staleActions: () => staleActionsList,
    chatTarget: (toolName, args, policies) => {
      const custom = registeredToolsByName.get(toolName);
      if (custom?.tool.chatTarget) {
        try { return resolveUserTarget(custom.tool.chatTarget(args, makeInspector())); }
        catch (error) { log('error', errorText(error)); return undefined; }
      }
      const catalog = findCatalogByTool(toolName);
      if (catalog) {
        try { return catalog.chatTarget(toolName, (args ?? {}) as Record<string, unknown>, policies); }
        catch (error) {
          if (policies && Object.values(policies.conversations).some(rule => rule.mode === 'observe-only')) {
            throw new ActionNotDispatchedError(`Cannot verify conversation policy: ${errorText(error)}`);
          }
          log('error', errorText(error));
          return undefined;
        }
      }
      return undefined;
    },
    endsThought: (toolName, details) => {
      if (customEndsThought.has(toolName)) return true;
      return findCatalogByTool(toolName)?.endsThought(toolName, details) ?? false;
    },
    experienceKind: toolName => experienceKinds.get(toolName),
    activities: () => activities,
    promptNotes: () => notes,
    observation: events =>
      observations.flatMap(provider => {
        try {
          const lines = provider(structuredClone(events));
          if (!Array.isArray(lines) || lines.some(line => typeof line !== 'string')) {
            throw new Error('observe must return an array of strings.');
          }
          return lines;
        } catch (error) {
          log('error', errorText(error));
          return [];
        }
      }),
    images: event => {
      if (!acceptsEvent(event)) return [];
      return imageProviders.flatMap(provider => {
        try {
          const items = provider(structuredClone(event));
          if (!Array.isArray(items)) throw new Error('images must return an array.');
          return items.map(img => ({
            label: img.label,
            ...(img.viewLabel !== undefined ? { viewLabel: img.viewLabel } : {}),
            ...(img.dedupKey !== undefined ? { dedupKey: JSON.stringify([instanceId, event.source?.conversation ?? event.id, img.dedupKey]) } : {}),
            autoView: img.autoView ?? true,
            priority: img.priority ?? 'message',
            unavailable: img.unavailable ?? 'This image is unavailable; its appearance has not been perceived.',
            deferred: img.deferred ?? `Use view_event_image with event ${event.id} and its image index to see it.`,
            ...(img.missingReason !== undefined ? { missingReason: img.missingReason } : {}),
            load: async signal => {
              assertActive();
              const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
              const loaded = await img.load(combined);
              return loaded ? { ...loaded, data: Buffer.from(loaded.data) } : undefined;
            },
            ...(img.onShown ? { onShown: img.onShown } : {}),
          }));
        } catch (error) {
          log('error', errorText(error));
          return [];
        }
      });
    },
    media: event => {
      if (!acceptsEvent(event)) return [];
      return mediaProviders.flatMap(provider => {
        try {
          const items = provider(structuredClone(event));
          if (!Array.isArray(items) || !items.every(isEventMedia)) {
            throw new Error('media must return EventMedia items with a kind and load or locate function.');
          }
          return items.map(item => hostMedia(item, assertActive, controller.signal));
        } catch (error) {
          log('error', errorText(error));
          return [];
        }
      });
    },
    operationLabel: name => {
      const key = bareOpForTool(name);
      const labels = manifestMeta.management?.operations;
      return key && labels && Object.hasOwn(labels, key) ? labels[key] : undefined;
    },
    displayProjectors: () => projectors,
    recordFormatters: () => formatters,
    encodeMedia: (toolName, media) => {
      if (!mediaEncoders.length) return undefined;
      if (!registeredToolsByName.has(toolName) && !findCatalogByTool(toolName)) return undefined;
      return mediaEncoders[0]!(media);
    },
    mediaFields: name => resources.slots.size && bareOpForTool(name) ? resources.slots : undefined,
    resolveMedia: ref => {
      if (ref.startsWith('resource:')) return resources.resolve(ref);
      for (const resolver of mediaResolvers) {
        const resolved = resolver(ref);
        if (resolved !== undefined) return resolved;
      }
      return undefined;
    },
    imageViewer: viewerForImage,
    mediaPreviewUrl: ref => {
      for (const resolver of mediaPreviewResolvers) {
        const result = resolver(ref);
        if (result !== undefined) return result;
      }
      return undefined;
    },
    emojiNames: async (events, signal) => {
      if (!emojiProviders.length) return {};
      const entries = await Promise.all(
        emojiProviders.map(provider => (provider.load ? provider.load(events, signal) : provider.known())),
      );
      return Object.assign({}, ...entries);
    },
    knownEmojiNames: () => {
      if (!emojiProviders.length) return {};
      return Object.assign({}, ...emojiProviders.map(provider => provider.known()));
    },
    actionCaption: action => {
      for (const captioner of actionCaptions) {
        const caption = captioner(action);
        if (caption !== undefined) return caption;
      }
      return undefined;
    },
    ...(manageHandler || manageCommands.size > 0
      ? {
          manage: (command: string, args: Record<string, any>, readOnlyOnly = false) => {
            const named = manageCommands.get(command);
            if (named) {
              if (readOnlyOnly && !named.readOnly) {
                throw new Error(`Manage command "${command}" on "${instanceId}" is not read-only.`);
              }
              return named.handler(args);
            }
            if (manageHandler) {
              if (readOnlyOnly) {
                throw new Error(`Manage command "${command}" on "${instanceId}" is not read-only.`);
              }
              return manageHandler(command, args);
            }
            throw new Error(`Unknown management command "${command}" on app instance "${instanceId}".`);
          },
        }
      : {}),
    start: async () => {
      if (state !== 'staged' && !(state === 'active' && !startHooksRan)) {
        throw new Error(`App instance "${instanceId}" already started or stopped.`);
      }
      if (account) store.bindPlatformAccount(instanceId, account);
      mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
      state = 'active';
      startHooksRan = true;
      try {
        for (const hook of startHooks) {
          controller.signal.throwIfAborted();
          await hook();
        }
        controller.signal.throwIfAborted();
        scheduleTimers();
      } catch (error) {
        try { await waitFor(stop(), AbortSignal.timeout(5000)); } catch { /* preserve original start error */ }
        throw error;
      }
    },
    quiesce: () => {
      suspended = true;
      for (const timer of timers) {
        if (timer.timer !== undefined) {
          clearInterval(timer.timer);
          timer.timer = undefined;
        }
      }
      return () => {
        if (state === 'active') {
          suspended = false;
          scheduleTimers();
        }
      };
    },
    idle,
    stop,
  };
  };

  const activateSync = (skipStartHooks: boolean) => {
    if (state !== 'staged') return;
    if (account) store.bindPlatformAccount(instanceId, account);
    state = 'active';
    if (!skipStartHooks) {
      startHooksRan = true;
      for (const hook of startHooks) {
        const res = hook();
        if (res && typeof (res as Promise<unknown>).then === 'function') {
          void (res as Promise<unknown>).catch(error => {
            if (!controller.signal.aborted) log('error', errorText(error));
          });
        }
      }
    }
  };

  return { context, finalize, activateSync, stop };
}

/**
 * Compile an `AppDefinition` into a live-manageable `AppRuntimeInstance`.
 * Runs `definition.setup(ctx)` while staged; timers and `onStart` hooks begin only upon `start()`.
 */
export async function createAppInstance(options: CreateAppInstanceOptions): Promise<AppRuntimeInstance> {
  const { context, finalize, stop } = buildAppInstanceCore(options);
  try {
    const setupPromise = Promise.resolve(options.definition.setup(context));
    if (options.setupSignal) {
      await waitFor(setupPromise, options.setupSignal);
      options.setupSignal.throwIfAborted();
    } else {
      await setupPromise;
    }
    return finalize();
  } catch (error) {
    try {
      await waitFor(stop(), AbortSignal.timeout(5000));
    } catch {
      /* preserve original setup error */
    }
    throw error;
  }
}

/**
 * Synchronously compile a built-in `AppDefinition` whose `setup(ctx)` is synchronous
 * (used for offline `inspectConfig` and synchronous in-memory test fixtures).
 */
export function createAppInstanceSync(options: CreateAppInstanceSyncOptions): AppRuntimeInstance {
  const { context, finalize, activateSync, stop } = buildAppInstanceCore(options);
  try {
    const result = options.definition.setup(context);
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      throw new Error(`App "${options.definition.id}" has an asynchronous setup() and cannot be created synchronously.`);
    }
    const instance = finalize();
    if (options.activate) {
      activateSync(options.skipStartHooks === true);
    }
    return instance;
  } catch (error) {
    void stop().catch(() => {});
    throw error;
  }
}

function availableActivities(activities: OnlineActivity[], available: ReadonlySet<string>): OnlineActivity[] {
  return activities
    .map(item => ({ ...item, tools: item.tools.filter(name => available.has(name)) }))
    .filter(item => item.tools.length > 0);
}

/**
 * Unified runtime host managing active App Instances, tool binding, cross-instance `call.apps.*`,
 * global `${platform}:${accountId}` uniqueness, media/display/record hooks, and working-context identity.
 */
export class AppHost implements ToolExtensions {
  private instances: readonly AppRuntimeInstance[] = [];
  private stopping?: Promise<void>;
  private validators: ((instances: readonly AppRuntimeInstance[]) => void)[] = [];

  constructor(initial: readonly AppRuntimeInstance[] = []) {
    if (initial.length) this.install(initial);
  }

  installed(): readonly AppRuntimeInstance[] {
    return this.instances;
  }

  enabledIds(): string[] {
    return this.instances.filter(item => item.enabled()).map(item => item.instanceId);
  }

  manage(
    instanceId: string,
    command: string,
    args: Record<string, any>,
    readOnlyOnly = false,
    expectedAppId?: string,
  ): unknown {
    const instance = this.get(instanceId);
    if (this.stopping || !instance || !instance.enabled() || !instance.manage) {
      throw new Error(`App instance "${instanceId}" is unavailable for management.`);
    }
    if (expectedAppId !== undefined && instance.appId !== expectedAppId) {
      throw new Error(
        `App instance "${instanceId}" is running as "${instance.appId}", which does not match expected app "${expectedAppId}". Reload or restart the daemon before retrying.`,
      );
    }
    return instance.manage(command, args, readOnlyOnly);
  }

  get(instanceId: string): AppRuntimeInstance | undefined {
    return this.instances.find(item => item.instanceId === instanceId);
  }

  /**
   * Validate a candidate instance set before committing:
   * - Unique instance IDs
   * - Global `${platform}:${accountId}` uniqueness across ALL enabled instances (even across different apps)
   * - Unique exposed tool names across instances
   * - Bound runtime tool conflict validators
   */
  validate(instances: readonly AppRuntimeInstance[]): void {
    const ids = new Set<string>();
    const accounts = new Map<string, string>();
    const toolNames = new Map<string, string>();

    for (const instance of instances) {
      if (ids.has(instance.instanceId)) {
        throw new Error(`Duplicate app instance ID: "${instance.instanceId}".`);
      }
      ids.add(instance.instanceId);

      if (instance.enabled() && instance.account) {
        const key = `${instance.account.platform}:${instance.account.accountId}`;
        const existing = accounts.get(key);
        if (existing) {
          throw new Error(`Duplicate platform account "${key}" (claimed by both "${existing}" and "${instance.instanceId}").`);
        }
        accounts.set(key, instance.instanceId);
      }

      for (const toolName of instance.listToolNames()) {
        const existingOwner = toolNames.get(toolName);
        if (existingOwner) {
          throw new Error(`Duplicate tool name "${toolName}" (declared by both "${existingOwner}" and "${instance.instanceId}").`);
        }
        toolNames.set(toolName, instance.instanceId);
      }
    }

    for (const validator of this.validators) {
      validator(instances);
    }
  }

  /** Synchronously swap the active instance roster after validation. */
  install(instances: readonly AppRuntimeInstance[]): void {
    this.validate(instances);
    const nextSet = new Set(instances);
    for (const old of this.instances) {
      if (!nextSet.has(old)) old.attachHost(undefined);
    }
    this.instances = [...instances];
    for (const item of this.instances) {
      item.attachHost(this);
    }
  }

  /** Start all installed instances; essential failures stop already-started instances and rethrow. */
  async start(onFailure?: (instance: AppRuntimeInstance, error: unknown) => void): Promise<void> {
    const started: AppRuntimeInstance[] = [];
    for (const instance of this.instances) {
      if (!instance.enabled()) continue;
      try {
        await instance.start();
        started.push(instance);
      } catch (error) {
        if (instance.essential) {
          await Promise.allSettled(started.map(item => item.stop()));
          throw error;
        }
        onFailure?.(instance, error);
      }
    }
  }

  listInstances(filter?: { platform?: string; appId?: string }): AppInstanceInfo[] {
    return this.instances
      .filter(item => item.enabled())
      .filter(item => (!filter?.appId || item.appId === filter.appId) && (!filter?.platform || item.account?.platform === filter.platform))
      .map(item => ({
        instanceId: item.instanceId,
        appId: item.appId,
        ...(item.account ? { platform: item.account.platform, accountId: item.account.accountId } : {}),
      }));
  }

  operationAllowed(instanceId: string, operation: string): boolean {
    const instance = this.get(instanceId);
    if (!instance || !instance.enabled()) return false;
    return instance.operationAllowed(operation);
  }

  operationToolName(instanceId: string, operation: string): string | undefined {
    return this.get(instanceId)?.operationToolName(operation);
  }

  /** The chat an instance's own operation addresses with these arguments, as that App resolves it. */
  operationChatTarget(instanceId: string, operation: string, args: Record<string, unknown>): UserChatTarget | undefined {
    const instance = this.get(instanceId);
    if (!instance || !instance.enabled()) return undefined;
    const toolName = instance.operationToolName(operation);
    const conversation = toolName ? instance.chatTarget(toolName, args) : undefined;
    const ref = conversation ? parseConversationRef(conversation) : undefined;
    return ref ? { instance: instanceId, type: ref.type, id: ref.id } : undefined;
  }

  /** List all background and periodic jobs tracked across installed App Instances. */
  listJobs(): AppJobInfo[] {
    return this.instances.flatMap(instance => instance.jobs());
  }

  /** Per-instance runtime health summary across installed App Instances. */
  appHealth(): AppInstanceHealth[] {
    return this.instances.map(instance => ({
      instanceId: instance.instanceId,
      appId: instance.appId,
      state: instance.enabled() ? 'running' : 'disabled',
      reload: instance.traits.reload,
      restartRequired: false,
      essential: instance.essential,
      failures: instance.jobFailures(),
      error: instance.lastJobError() ?? null,
    }));
  }

  /** Enabled App Instances providing `capability` whose handler exists and passes `allowed(permissions)`. */
  listCapabilityProviders(capability: string): AppCapabilityProviderInfo[] {
    return this.instances
      .filter(item => item.enabled())
      .flatMap(item => item.capabilities().filter(info => info.capability === capability));
  }

  /** Resolve the chat target addressed by an instance's capability handler. */
  capabilityChatTarget(instanceId: string, capability: string, args: Record<string, unknown>): UserChatTarget | undefined {
    const instance = this.get(instanceId);
    if (!instance || !instance.enabled()) return undefined;
    return instance.capabilityChatTarget(capability, args);
  }

  /** Resolve canonical conversation ref for an instance's capability call (for ADR-0030 policy and ledger). */
  capabilityConversation(instanceId: string, capability: string, args: Record<string, unknown>): string | undefined {
    const instance = this.get(instanceId);
    if (!instance || !instance.enabled()) return undefined;
    const target = instance.capabilityChatTarget(capability, args);
    if (target) {
      const targetInst = target.instance === instanceId ? instance : this.get(target.instance);
      if (targetInst?.account) {
        return conversationRef(targetInst.account, target.type, target.id);
      }
      if (instance.account) {
        return conversationRef(instance.account, target.type, target.id);
      }
    }
    if (typeof args.conversation === 'string' && parseConversationRef(args.conversation)) {
      return args.conversation;
    }
    return undefined;
  }

  /**
   * Execute a cross-instance capability invocation via `call.apps.invokeCapability(...)`.
   * Enforces ADR-0030 `observe-only` policies BEFORE dispatch and preserves ADR-0008 unknown outcomes.
   */
  async executeCapability(
    instanceId: string,
    capability: string,
    args: Record<string, unknown>,
    runtime: ToolRuntime,
    signal: AbortSignal,
    meta: { callerInstanceId: string; callerAppId: string; actionKind?: string; actionArgs?: Record<string, unknown>; sourceIds?: readonly string[] },
  ): Promise<AppActionResult> {
    const thought = runtime.context();
    const actionKind = meta.actionKind ?? `cap:${instanceId}:${capability}`;
    const recordedArgs = meta.actionArgs ?? args;
    const targetConversation = this.capabilityConversation(instanceId, capability, args);
    const provider = this.get(instanceId);
    const declared = provider?.enabled() && provider.hasCapability(capability) && provider.capabilityAllowed(capability)
      ? provider.messageAction?.(capability, recordedArgs) : undefined;
    const attempt = runtime.store.beginAction(
      `${actionKind}:${crypto.randomUUID()}`,
      actionKind,
      recordedArgs,
      [...thought.sources],
      [...thought.triggers],
      runtime.config.limits.actionsPerHour,
      targetConversation,
      ['messaging.sendText', 'messaging.sendLink', 'messaging.sendMedia', 'messaging.sendVoice'].includes(capability), declared,
    );
    if (attempt.fresh) {
      let entered = false;
      let dispatchedOp: string | undefined;
      const delivery = new Delivery();
      const finish = trackToolAction(runtime.store, attempt.action.id, () => entered);
      try {
        runtime.check(signal);
        if (meta.sourceIds?.length) runtime.store.linkEventSources(attempt.action.id, meta.sourceIds);
        const targetInstance = this.get(instanceId);
        if (!targetInstance || !targetInstance.enabled()) {
          throw new ActionNotDispatchedError(`App instance "${instanceId}" is unavailable or disabled.`);
        }
        if (!targetInstance.hasCapability(capability)) {
          throw new ActionNotDispatchedError(`App instance "${instanceId}" does not provide capability "${capability}".`);
        }
        if (!targetInstance.capabilityAllowed(capability)) {
          throw new ActionNotDispatchedError(`The operator has not enabled capability "${capability}" on "${instanceId}".`);
        }
        const conversation = targetConversation ?? this.capabilityConversation(instanceId, capability, args);
        if (conversation && conversationPolicyMode(runtime.config.policies, conversation) === 'observe-only') {
          throw new ActionNotDispatchedError(
            `Blocked by operator conversation policy: ${conversation} is configured as observe-only, so outgoing social actions there are not permitted.`,
          );
        }
        const capSignal = AbortSignal.any([targetInstance.signal, signal]);
        const capCall: AppCapabilityCall = {
          signal: capSignal,
          callerInstanceId: meta.callerInstanceId,
          callerAppId: meta.callerAppId,
          allowed: operation => targetInstance.operationAllowed(operation),
          query: (operation, params) => this.queryOperation(instanceId, operation, params, runtime, capSignal),
          dispatch: async (operation, params) => {
            runtime.check(capSignal);
            const prepared = this.prepareDispatch(instanceId, operation, params, runtime);
            prepared.markMediaUses(attempt.action.id);
            if (prepared.message || this.chatAction(prepared.toolName)) {
              runtime.store.markChatDispatch(attempt.action.id, prepared.message, prepared.conversation, params);
            }
            dispatchedOp = operation;
            return delivery.capture(prepared, await prepared.run(capSignal));
          },
          resolveMedia: value => {
            const uses = new Set<string>();
            const resolved = this.resolveMedia(value, undefined, uses);
            linkMediaUses(runtime.store, attempt.action.id, uses);
            return resolved;
          },
        };
        entered = true;
        const result = await targetInstance.executeCapability(capability, args, capCall);
        finish('success', result, delivery.conversation ?? conversation, delivery.binding(result) ?? declared);
      } catch (error) {
        const status = !entered || definitelyFailed(error, dispatchedOp ?? capability) ? 'failed' : 'unknown';
        finish(status, nativeErrorResult(error), dispatchedOp ? undefined : targetConversation);
      }
    }
    return { outcome: receipt(runtime.store.actionById(attempt.action.id)!), reused: !attempt.fresh };
  }

  /** Execute a read-only cross-instance query via `call.apps.query(...)`. */
  async queryOperation(
    instanceId: string,
    operation: string,
    args: Record<string, unknown>,
    runtime: ToolRuntime,
    signal: AbortSignal,
    parallel = false,
  ): Promise<unknown> {
    runtime.check(signal);
    const instance = this.get(instanceId);
    if (!instance || !instance.enabled()) {
      throw new ActionNotDispatchedError(`App instance "${instanceId}" is unavailable or disabled.`);
    }
    if (!instance.hasOperation(operation)) {
      throw new ActionNotDispatchedError(`Unknown operation "${operation}" on app instance "${instanceId}".`);
    }
    if (!instance.operationReadOnly(operation)) {
      throw new ActionNotDispatchedError(`Operation "${operation}" on "${instanceId}" is not read-only; use apps.action for external writes.`);
    }
    if (!instance.operationAllowed(operation)) {
      throw new ActionNotDispatchedError(`The operator has not enabled "${operation}" on "${instanceId}".`);
    }
    const toolName = instance.operationToolName(operation)!;
    if (runtime.context().reviewing && !instance.reviewTools().includes(toolName)) {
      throw new ActionNotDispatchedError(`Operation "${toolName}" is not available during memory review.`);
    }
    if (parallel && !instance.operationParallel?.(operation)) {
      throw new ActionNotDispatchedError(`Operation "${toolName}" does not allow parallel queries. Use a sequential caller.`);
    }
    const nativeDef = instance.nativeDefinition(toolName);
    if (nativeDef) {
      const result = await runtime.query(toolName, args, signal);
      if (nativeDef.recordResult === false) {
        runtime.citeEventIds(instanceId, instance.account, result);
      }
      return result;
    }
    const result = await instance.executeCustomOperation(operation, args, runtime, signal, true);
    runtime.check(signal);
    return result;
  }

  /** Prepare a single target operation dispatch for `call.apps.action` or `call.apps.perform` (pre-dispatch checks throw ActionNotDispatchedError). */
  prepareDispatch(
    instanceId: string,
    operation: string,
    args: Record<string, unknown>,
    runtime: ToolRuntime,
  ): { toolName: string; conversation?: string; resolvedConversation(): string | undefined; message?: MessageDispatch; markMediaUses(id: string): void; run: (signal: AbortSignal) => Promise<unknown> } {
    const instance = this.get(instanceId);
    if (!instance || !instance.enabled()) {
      throw new ActionNotDispatchedError(`App instance "${instanceId}" is unavailable or disabled.`);
    }
    if (!instance.hasOperation(operation)) {
      throw new ActionNotDispatchedError(`Unknown operation "${operation}" on app instance "${instanceId}".`);
    }
    if (!instance.operationAllowed(operation)) {
      throw new ActionNotDispatchedError(`The operator has not enabled "${operation}" on "${instanceId}".`);
    }
    if (instance.operationReadOnly(operation)) {
      throw new ActionNotDispatchedError(
        `Operation "${operation}" on "${instanceId}" is read-only; use apps.query instead of apps.action or apps.perform.`,
      );
    }
    const toolName = instance.operationToolName(operation)!;
    // An observe-only conversation takes no outgoing action however the send reaches it (ADR-0030): one App sending
    // through another is checked here against the chat the sending App itself resolves, whatever the calling tool declared.
    const message = instance.messageAction?.(operation, args);
    const conversation = instance.chatTarget(toolName, args, runtime.config.policies);
    bindMessage(message, conversation);
    if (!instance.operationReadOnly(operation)) {
      if (conversation && conversationPolicyMode(runtime.config.policies, conversation) === 'observe-only') {
        throw new ActionNotDispatchedError(`Blocked by operator conversation policy: ${conversation} is configured as observe-only, so outgoing social actions there are not permitted.`);
      }
    }
    const uses = new Set<string>();
    const resolvedArgs = this.resolveMedia(args, toolName, uses) as Record<string, unknown>;
    const markMediaUses = (id: string) => linkMediaUses(runtime.store, id, uses);
    // The platform may only learn a room's canonical ID when the first send
    // returns. The policy check above still applies before any network write.
    const resolvedConversation = () => instance.chatTarget(toolName, args) ?? conversation;
    if (instance.nativeDefinition(toolName)) {
      return {
        toolName, markMediaUses, conversation, resolvedConversation, message,
        run: signal => instance.nativeExecute(toolName, resolvedArgs, signal),
      };
    }
    return {
      toolName, markMediaUses, conversation, resolvedConversation, message,
      run: signal => instance.executeCustomOperation(operation, resolvedArgs, runtime, signal, false),
    };
  }

  /** Execute a recorded cross-instance write action via `call.apps.action(...)` with ADR-0008 error classification. */
  async executeActionOperation(
    instanceId: string,
    operation: string,
    args: Record<string, unknown>,
    runtime: ToolRuntime,
    signal: AbortSignal,
  ): Promise<AppActionResult> {
    const thought = runtime.context();
    const targetInstance = this.get(instanceId);
    if (targetInstance?.hasOperation(operation) && targetInstance.operationReadOnly(operation)) {
      throw new ActionNotDispatchedError(
        `Operation "${operation}" on "${instanceId}" is read-only; use apps.query instead of apps.action.`,
      );
    }
    const actionKind = targetInstance?.operationToolName(operation) ?? `${instanceId}__${operation}`;
    const targetConversation = targetInstance?.chatTarget(actionKind, args);
    const message = targetInstance?.messageAction?.(operation, args);
    const attempt = runtime.store.beginAction(
      `${actionKind}:${crypto.randomUUID()}`,
      actionKind,
      args,
      [...thought.sources],
      [...thought.triggers],
      runtime.config.limits.actionsPerHour,
      targetConversation,
      targetInstance?.chatAction?.(actionKind), message, targetInstance?.mediaFields?.(actionKind),
    );
    if (attempt.fresh) {
      let dispatched: string | undefined;
      const finish = trackToolAction(runtime.store, attempt.action.id, () => dispatched !== undefined);
      try {
        runtime.check(signal);
        const prepared = this.prepareDispatch(instanceId, operation, args, runtime);
        prepared.markMediaUses(attempt.action.id);
        dispatched = operation;
        const result = await prepared.run(signal);
        finish('success', result, prepared.resolvedConversation() ?? targetConversation, message);
      } catch (error) {
        const status = dispatched === undefined || definitelyFailed(error, dispatched) ? 'failed' : 'unknown';
        finish(status, nativeErrorResult(error), targetConversation);
      }
    }
    return { outcome: receipt(runtime.store.actionById(attempt.action.id)!), reused: !attempt.fresh };
  }

  // --- ToolExtensions implementation ---

  nativeDefinition(name: string): NativeActionDefinition {
    for (const instance of this.instances) {
      const def = instance.nativeDefinition(name);
      if (def) return def;
    }
    throw new Error(`Unknown native interface: ${name}`);
  }

  readOnlyNative(name: string): boolean {
    for (const instance of this.instances) {
      const def = instance.nativeDefinition(name);
      if (def) return def.readOnly;
    }
    return false;
  }

  nativeAllowed(name: string): boolean {
    for (const instance of this.instances) {
      if (instance.nativeDefinition(name)) {
        return instance.enabled() && instance.nativeAllowed(name);
      }
    }
    throw new Error(`Unknown native interface: ${name}`);
  }

  hasNativeAllowed(name: string): boolean {
    for (const instance of this.instances) {
      if (instance.nativeDefinition(name)) {
        return instance.enabled() && instance.nativeAllowed(name);
      }
    }
    return false;
  }

  nativeExecute(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> | undefined {
    for (const instance of this.instances) {
      if (instance.nativeDefinition(name)) {
        if (!instance.enabled()) {
          return Promise.reject(new ActionNotDispatchedError(`App instance "${instance.instanceId}" is disabled.`));
        }
        return instance.nativeExecute(name, args, signal);
      }
    }
    return undefined;
  }

  adapters(): readonly AdapterInfo[] {
    return this.instances
      .filter(item => item.enabled() && item.account)
      .map(item => ({
        instance: item.instanceId,
        platform: item.account!.platform,
        accountId: item.account!.accountId,
      }));
  }

  bind(runtime: ToolRuntime): (builtins: AgentTool[], following?: AgentTool[]) => AgentTool[] {
    const cache = new WeakMap<AppRuntimeInstance, PluginTool[]>();
    const register = (instance: AppRuntimeInstance) => {
      let tools = cache.get(instance);
      if (tools) return { instance, tools };
      tools = instance.buildTools(runtime).map(tool => ({
        ...tool,
        parameters: sanitizeToolSchema(tool.parameters),
        execute: async (...args: Parameters<AgentTool['execute']>) => {
          runtime.check(args[2]);
          if (this.stopping) throw new Error('The program is shutting down; app tools are unavailable.');
          if (!this.instances.includes(instance)) throw new Error(`App instance "${instance.instanceId}" was reloaded; this tool belongs to an old version.`);
          if (!instance.enabled()) throw new Error(`App instance "${instance.instanceId}" is disabled.`);
          if (tool.available && !tool.available()) throw new Error('The operator has not enabled this tool.');
          return runtime.executeAppTool(tool, ...args);
        },
      }));
      cache.set(instance, tools);
      return { instance, tools };
    };

    const build = (instances: readonly AppRuntimeInstance[], builtins: AgentTool[], following: AgentTool[]) => {
      const registered = instances.map(register);
      const names = new Set<string>();
      for (const tool of [...builtins, ...registered.flatMap(item => item.tools), ...following]) {
        if (names.has(tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
        names.add(tool.name);
      }
      const additions = registered
        .filter(item => item.instance.enabled())
        .flatMap(item => item.tools)
        .filter(tool => tool.available?.() ?? true);
      const ordered: AgentTool[] = [...builtins, ...additions, ...following];
      for (const tool of additions) {
        if (tool.insertBefore && tool.insertBefore !== tool.name && ordered.some(item => item.name === tool.insertBefore)) {
          ordered.splice(ordered.findIndex(item => item === tool), 1);
          ordered.splice(ordered.findIndex(item => item.name === tool.insertBefore), 0, tool);
        }
      }
      return ordered.map(tool => {
        const decorated: PluginTool = this.decorate(tool, runtime, instances);
        const { defer, documentation, readOnly }: PluginTool = tool;
        return decorated.defer === defer && decorated.documentation === documentation && decorated.readOnly === readOnly
          ? decorated
          : { ...decorated, defer, documentation, readOnly };
      });
    };

    let base: AgentTool[] = [];
    let after: AgentTool[] = [];
    this.validators.push(instances => {
      build(instances, base, after);
    });
    return (builtins, following = []) => {
      base = builtins;
      after = following;
      return build(this.instances, builtins, following);
    };
  }

  decorate(original: AgentTool, runtime: ToolRuntime, instances = this.instances): AgentTool {
    let result = original;
    for (const instance of instances) {
      if (!instance.enabled() || !instance.decorateTool) continue;
      const decorated = instance.decorateTool(result, runtime);
      if (decorated.name !== result.name) {
        throw new Error(`App instance "${instance.instanceId}" cannot rename tool "${result.name}".`);
      }
      if (decorated === result) continue;
      result = {
        ...decorated,
        parameters: sanitizeToolSchema(decorated.parameters),
        execute: async (...args: Parameters<AgentTool['execute']>) => {
          runtime.check(args[2]);
          if (this.stopping || !this.instances.includes(instance) || !instance.enabled()) {
            throw new Error(`App instance "${instance.instanceId}" is disabled, reloaded, or stopping.`);
          }
          return decorated.execute(...args);
        },
      };
    }
    return result;
  }

  reviewAllowed(tool: string): boolean {
    return this.instances.some(instance => instance.enabled() && instance.reviewTools().includes(tool));
  }

  messageAction(tool: string, args: Record<string, unknown>): MessageDispatch | undefined {
    for (const instance of this.instances) {
      const operation = instance.enabled() && instance.nativeDefinition(tool)?.name;
      if (operation) return instance.messageAction?.(operation, args);
    }
    return undefined;
  }

  chatAction(tool: string): boolean | undefined {
    for (const instance of this.instances) {
      if (!instance.enabled()) continue;
      const declared = instance.chatAction?.(tool);
      if (declared !== undefined) return declared;
    }
    return undefined;
  }

  endsThought(tool: string, details: unknown): boolean {
    return this.instances.some(instance => instance.enabled() && instance.endsThought(tool, details));
  }

  experienceKind(tool: string): string {
    for (const instance of this.instances) {
      const kind = instance.experienceKind(tool);
      if (kind !== undefined) return kind;
    }
    return tool;
  }

  chatTarget(tool: string, args: unknown, staleOnly = false): string | undefined {
    for (const instance of this.instances) {
      if (!instance.enabled()) continue;
      const list = staleOnly ? instance.staleActions() : instance.chatActions();
      if (!list.includes(tool)) continue;
      const chat = instance.chatTarget(tool, args);
      if (chat) return chat;
    }
    return undefined;
  }

  observation(events: EnvironmentEvent[], thought: ThoughtContext): string[] {
    if (thought.reviewing) return [];
    return this.instances.filter(item => item.enabled()).flatMap(item => item.observation(events, thought));
  }

  async idle(): Promise<void> {
    await Promise.all(this.instances.map(item => item.idle()));
  }

  activities(builtins: OnlineActivity[] = [], available?: ReadonlySet<string>): OnlineActivity[] {
    const additions = this.instances.filter(item => item.enabled()).flatMap(item => item.activities());
    const ordered = [...builtins, ...additions];
    for (const activity of additions) {
      if (activity.insertBefore && ordered.some(item => item.activity === activity.insertBefore)) {
        ordered.splice(ordered.indexOf(activity), 1);
        ordered.splice(ordered.findIndex(item => item.activity === activity.insertBefore), 0, activity);
      }
    }
    return available ? availableActivities(ordered, available) : ordered;
  }

  activityPrompts(available: ReadonlySet<string>): ActivityPrompt[] {
    return this.instances.filter(item => item.enabled()).flatMap(item =>
      availableActivities([...item.activities()], available).flatMap(({ activity, tools, instructions }) =>
        instructions?.trim() ? [{ plugin: item.instanceId, activity, tools, instructions }] : [],
      ),
    );
  }

  platformNotes(): string[] {
    const seen = new Set<string>();
    const notes: string[] = [];
    for (const instance of this.instances) {
      if (!instance.enabled()) continue;
      for (const raw of instance.promptNotes()) {
        const note = raw.trim();
        if (note && !seen.has(note)) {
          seen.add(note);
          notes.push(note);
        }
      }
    }
    return notes;
  }

  operationLabel(toolName: string) {
    for (const item of this.instances) {
      const label = item.enabled() && item.operationLabel?.(toolName);
      if (label) return label;
    }
    return undefined;
  }

  displayProjectors(): DisplayProjector[] {
    return this.instances.filter(item => item.enabled()).flatMap(item => item.displayProjectors());
  }

  recordFormatters(): ChatRecordFormatter[] {
    return this.instances.filter(item => item.enabled()).flatMap(item => item.recordFormatters());
  }

  images(event: EnvironmentEvent): ToolImage[] {
    return this.instances.filter(item => item.enabled()).flatMap(item => item.images(event));
  }

  media(event: EnvironmentEvent): ToolMedia[] {
    return this.instances.filter(item => item.enabled()).flatMap(item => item.media(event));
  }

  async emojiNames(events?: EnvironmentEvent[], signal?: AbortSignal): Promise<Record<string, string>> {
    const entries = await Promise.all(
      this.instances.filter(item => item.enabled()).map(item => item.emojiNames(events, signal)),
    );
    return Object.assign({}, ...entries);
  }

  knownEmojiNames(): Record<string, string> {
    return Object.assign({}, ...this.instances.filter(item => item.enabled()).map(item => item.knownEmojiNames()));
  }

  imageViewer(label: string): string | undefined {
    for (const instance of this.instances) {
      if (!instance.enabled()) continue;
      const viewer = instance.imageViewer(label);
      if (viewer !== undefined) return viewer;
    }
    return undefined;
  }

  actionCaption(action: Action): string | undefined {
    for (const instance of this.instances) {
      if (!instance.enabled()) continue;
      const caption = instance.actionCaption(action);
      if (caption !== undefined) return caption;
    }
    return undefined;
  }

  mediaPreviewUrl(value: string): string | undefined {
    for (const instance of this.instances) {
      if (!instance.enabled()) continue;
      const url = instance.mediaPreviewUrl(value);
      if (url !== undefined) return url;
    }
    return undefined;
  }

  private mediaEncoder(actionName?: string): MediaEncoder {
    if (actionName) {
      for (const instance of this.instances) {
        if (!instance.enabled()) continue;
        const probe = instance.nativeDefinition(actionName) || instance.listToolNames().includes(actionName);
        if (probe) {
          return media => instance.encodeMedia(actionName, media) ?? encodeBase64Uri(media);
        }
      }
    }
    return encodeBase64Uri;
  }

  mediaFields(toolName: string): ReadonlySet<string> | undefined {
    for (const instance of this.instances) {
      if (!instance.enabled()) continue;
      const fields = instance.mediaFields?.(toolName);
      if (fields) return fields;
    }
  }

  resolveMedia(value: unknown, actionName?: string, uses?: Set<string>): unknown {
    const encode = this.mediaEncoder(actionName);
    const fields = actionName ? this.mediaFields(actionName) : undefined;
    const visit = (node: unknown, path: string): unknown => {
      if (typeof node === 'string') {
        if (path && (fields ? !fields.has(path) : node.startsWith('resource:'))) return node;
        for (const instance of this.instances) {
          if (!instance.enabled()) continue;
          const resolved = instance.resolveMedia(node);
          if (resolved === undefined) continue;
          if (/^(?:drawing|resource):[0-9a-f-]{36}$/.test(node)) uses?.add(node);
          return typeof resolved === 'string' ? resolved : encode({ ...resolved, ref: node });
        }
        if (/^resource:[0-9a-f-]{36}$/.test(node)) throw new ActionNotDispatchedError('Resource unavailable.');
        return node;
      }
      if (Array.isArray(node)) return node.map(item => visit(item, path + '.*'));
      if (node && typeof node === 'object') {
        return Object.fromEntries(Object.entries(node).map(([key, item]) => [key, visit(item, path ? path + '.' + key : key)]));
      }
      return node;
    };
    return visit(value, '');
  }

  /**
   * Compute a deterministic working-context fingerprint covering active instances,
   * accounts, `contextVersion`, exposed tool schemas (including deferred flag),
   * activity instructions, and platform prompt notes.
   */
  workingContextFingerprint(boundTools?: readonly AgentTool[]): string {
    const active = this.instances.filter(item => item.enabled());
    const instances = active.map(item => ({
      instanceId: item.instanceId,
      appId: item.appId,
      contextVersion: item.contextVersion,
      ...(item.account ? { account: item.account } : {}),
    }));
    const accounts = active
      .filter(item => item.account)
      .map(item => ({
        instanceId: item.instanceId,
        appId: item.appId,
        platform: item.account!.platform,
        accountId: item.account!.accountId,
      }));
    const tools = boundTools
      ? boundTools.map(tool => ({
          ...toToolDeclaration(tool),
          ...((tool as PluginTool).defer ? { defer: true } : {}),
        }))
      : active.flatMap(item => item.toolDeclarations());
    const availableNames = new Set(tools.map(tool => tool.name));
    const activityPrompts = this.activityPrompts(availableNames);
    const platformNotes = this.platformNotes();
    return digest({ instances, accounts, tools, activityPrompts, platformNotes });
  }

  async stop(): Promise<void> {
    return (this.stopping ??= (async () => {
      const results = await Promise.allSettled(this.instances.map(instance => instance.stop()));
      const errors = results
        .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        .map(result => result.reason);
      for (const item of this.instances) item.attachHost(undefined);
      this.instances = [];
      if (errors.length) {
        throw new AggregateError(errors, 'Not all app instances could be stopped cleanly.');
      }
    })());
  }
}
