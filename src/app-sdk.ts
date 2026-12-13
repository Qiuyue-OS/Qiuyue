/**
 * Public App SDK v3 (`apiVersion: 3`).
 * Built-in apps (`src/apps/*`) and external apps (`apps/<appId>/`) implement this exact same contract.
 */
import type { Action, EnvironmentEvent } from './domain.js';
import type {
  ActionDisplayProjection,
  DisplayImageUrlResolver,
  DisplayMessage,
  DisplayMessagePart,
  EventDisplayProjection,
} from './display-message.js';
import type { ConversationType, EventSource } from './identity.js';
import type { ChatRecordFormatter } from './record-format.js';

export {
  ActionNotDispatchedError,
  NativeApiError,
  definitelyFailed,
  isActionNotDispatched,
  isNativeApiError,
  nativeErrorResult,
} from './platform.js';
export { formatAppToolName, permitsOperation, validateAppCatalog } from './app-manifest.js';
export {
  conversationRef,
  parseConversationRef,
  personRef,
  parsePersonRef,
  requireConversationRef,
} from './identity.js';
export { errorText, isHeartbeat } from './domain.js';
export {
  DEFAULT_TIME_ZONE,
  RECORD_QUOTE_LIMIT,
  actionOperation,
  clipRecordText,
  emojiLabel,
  recordDetails,
} from './record-format.js';
import { recordClock as zonedClock, recordDay as zonedDay, recordOffset as zonedOffset } from './record-format.js';
/**
 * Record times for an App's formatters, in the zone the host hands over as `ChatRecordContext.timeZone` or
 * `AppContext.timeZone`. The zone is required here: an installed App is bundled with its own copy of this module,
 * so a zone the host holds in module state never reaches it.
 */
export const recordClock: (at: number, timeZone: string) => string = zonedClock;
export const recordDay: (at: number, timeZone: string) => string = zonedDay;
export const recordOffset: (at: number, timeZone: string) => string = zonedOffset;
export { displayImageUrl, displayTextParts, type DisplayProjector } from './display-message.js';
export { digest, eventRef } from './store/schema.js';
export { sanitizeToolSchema } from './schema.js';
export { closestLine, unit, type Line, type SemanticSource } from './embedding.js';
export type { Action, EnvironmentEvent } from './domain.js';
export type {
  ActionDisplayProjection,
  DisplayImageUrlResolver,
  DisplayMessage,
  DisplayMessagePart,
  EventDisplayProjection,
} from './display-message.js';
export type {
  ChatRecordContext,
  ChatRecordFormatter,
  ChatRecordPage,
  ChatRecordSession,
} from './record-format.js';
export type { ConversationType, EventSource } from './identity.js';

export type JsonSchema = { type?: string | readonly string[]; [key: string]: unknown };
export type AppCategory = 'chat' | 'social' | 'creative' | 'utility';
export type AppReloadMode = 'hot' | 'restart';

/** Declares an external platform identity bound to an App Instance. */
export interface AppAccountTrait {
  /** Canonical platform identifier (e.g. 'qq', 'telegram', 'discord', 'bilibili'). */
  platform: string;
  /** Optional regular expression pattern enforced against string accountId values (e.g. Discord Snowflakes). */
  accountIdPattern?: string;
  /** Whether accountId is required when the instance is enabled (defaults to true when account trait is declared). */
  required?: boolean;
  /** Default credential environment variable name for this platform account. */
  defaultTokenEnv?: string;
  /** Whether the account endpoint may operate without a configured credential token (e.g. local unauthenticated server). */
  tokenOptional?: boolean;
}

/** Declarative runtime traits governing instantiation, reloadability, startup criticality, and identity. */
export interface AppTraits {
  /**
   * When true, multiple named instances may be configured and every tool is strictly namespaced as `<instanceId>__<op>`.
   * When false (default), the instance key must equal the App ID and tool names remain unprefixed.
   */
  multiInstance?: boolean;
  /** `'hot'` (default) allows reloading between thoughts; `'restart'` requires a daemon restart. */
  reload?: AppReloadMode;
  /**
   * Whether startup failure aborts the daemon.
   * Defaults to true when `account` is present and `reload === 'restart'`, otherwise false.
   * Operators may explicitly override this per instance in config.json.
   */
  essential?: boolean;
  /** External account trait; when an instance sets accountId, `${platform}:${accountId}` must be globally unique. */
  account?: AppAccountTrait;
}

/** Bound platform account identity for an App Instance. */
export interface AppAccount {
  readonly platform: string;
  readonly accountId: string;
}

/** Operation-level allow/deny permissions configured by the operator. */
export interface AppPermissions {
  readonly allow: '*' | readonly string[];
  readonly deny: readonly string[];
}

/** Static `app.json` contract readable offline without executing app code (ADR-0020). */
export interface AppManifest {
  id: string;
  apiVersion: 3;
  name?: string;
  version?: string;
  description?: string;
  category?: AppCategory;
  /** Upstream platform/protocol version label (e.g. 'discord-rest-v10'). */
  apiVersionLabel?: string;
  /** Bump for semantic changes not visible in tool declarations or activity instructions. */
  contextVersion?: string;
  /** Optional relative path to static catalog JSON file (e.g. 'catalog.json'). */
  catalogFile?: string;
  /** Optional suggested prefix when naming new multi-instance entries (e.g. 'qq', 'bili'). */
  defaultInstancePrefix?: string;
  /** Optional non-catalog operation names registered via ctx.tool() that are valid in tools.allow/deny. */
  extraOperations?: string[];
  defaultEnabled?: boolean;
  traits?: AppTraits;
  defaults?: Record<string, unknown>;
  configSchema?: JsonSchema;
}

/** Static catalog provenance metadata. */
export interface AppCatalogSource {
  name: string;
  version: string;
  license?: string;
  url?: string;
  [key: string]: unknown;
}

/** Static operation entry in `catalog.json` or runtime `AppNativeCatalog`. */
export interface AppCatalogAction {
  name: string;
  category?: string;
  summary?: string;
  readOnly: boolean;
  stream?: boolean;
  inputSchema: JsonSchema;
  invariants?: string[];
  returns?: string;
  returnsSchema?: Record<string, unknown>;
  examples?: { summary: string; params: Record<string, unknown>; notes?: string }[];
}

/** Static `catalog.json` contract readable offline by WebUI and validate (ADR-0020). */
export interface AppCatalogFile {
  source?: AppCatalogSource;
  frequent?: string[];
  actions: AppCatalogAction[];
}

/** Runtime native operation catalog registered via `ctx.catalog(...)`. */
export interface AppNativeCatalog {
  /** Exact API/catalog version, not the agent version. */
  version: string;
  source?: AppCatalogSource;
  actions: AppCatalogAction[];
  /** Operations in everyday use; others are deferred where the model API supports on-demand loading (ADR-0023). */
  frequent?: string[];
  /** Operations skipped when a newer addressed message arrives in the same chat before they run (ADR-0002). */
  staleActions?: string[];
  /** Operations that end the thought once a batch made only of ending actions succeeds (ADR-0028). */
  endsThoughtActions?: string[];
  /** Brief platform-specific parameter or protocol notes injected into system instructions while enabled. */
  promptNotes?: string[];
  execute(operation: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  conversation?(operation: string, args: Record<string, unknown>): { type: ConversationType; id: string } | undefined;
}

export interface AppEvent {
  id: string;
  kind: string;
  at: number;
  text: string;
  payload: Record<string, unknown>;
  source?: EventSource;
}

/**
 * Event published by an App instance:
 * - Supply `origin: 'self' | 'external'` for app-scoped observations (non-chat or background updates).
 * - Omit `origin` on an account-bound instance to publish a canonical platform event (`message`, `notice:*`, `request:*`, etc.).
 */
export interface AppPublishEvent {
  key: string;
  kind: string;
  at?: number;
  text: string;
  origin?: 'self' | 'external';
  data?: unknown;
  payload?: Record<string, unknown>;
  conversation?: { type: ConversationType; id: string };
  conversationName?: string;
  actor?: string;
  actorName?: string;
  messageId?: string;
  own?: boolean;
  addressed?: boolean;
  attention?: 'normal' | 'ambient' | 'transport';
  ephemeral?: boolean;
}

export interface AppEventImage {
  label: string;
  viewLabel?: string;
  /** Stable message/attachment identity within this conversation; not shown to the model. */
  dedupKey?: string;
  autoView?: boolean;
  /** 'primary' pictures are seen first, then a message's own images ('message'), then those of a message it quotes ('quoted'). */
  priority?: 'primary' | 'message' | 'quoted';
  unavailable?: string;
  deferred?: string;
  missingReason?: string;
  load(signal: AbortSignal): { data: Uint8Array; mimeType: string } | undefined | Promise<{ data: Uint8Array; mimeType: string } | undefined>;
  onShown?(): void;
}

/** Where audio or video can be read over HTTP(S) at this moment (ADR-0029). */
export interface MediaLocation {
  url: string;
  mimeType: string;
  /** Sent when reading it, such as a User-Agent or Referer its host asks for. Never credentials. */
  headers?: Record<string, string>;
  seconds?: number;
  bytes?: number;
}

/** A voice message, audio, video, or PDF document in an event (ADR-0029). */
export interface EventMedia {
  kind: 'voice' | 'audio' | 'video' | 'document';
  seconds?: number;
  bytes?: number;
  load?(maxBytes: number, signal: AbortSignal): Promise<{ data: Uint8Array; mimeType: string; seconds?: number }>;
  locate?(signal: AbortSignal): Promise<MediaLocation>;
}

/** Resolved local media asset passed to platform apps for native encoding (e.g. multipart upload or base64 URI). */
export interface AppMediaAsset {
  readonly data: Uint8Array;
  readonly mimeType: string;
  readonly path?: string;
  readonly filename?: string;
}

/** Alias retained for parity with adapter terminology. */
export type AdapterMediaAsset = AppMediaAsset;

export interface ResolvedMedia extends AppMediaAsset {
  readonly data: Buffer;
}

export type AppDisplayMessagePart = DisplayMessagePart;
export type AppDisplayMessage = DisplayMessage;
export type AppEventDisplayProjection = EventDisplayProjection;
export type AppActionDisplayProjection = ActionDisplayProjection;

/**
 * Inert display projection for live monitoring (WebUI/TUI).
 * Apps may supply either high-level `{ event, action }` hooks (scoped to this instance)
 * or low-level `{ projectEvent, projectAction }` hooks; the host sanitizes every returned URL.
 */
export interface AppDisplayProjector {
  readonly platform?: string;
  event?(event: AppEvent, imageUrl: DisplayImageUrlResolver): AppEventDisplayProjection | undefined;
  action?(operation: string, args: Record<string, unknown>, result: unknown, imageUrl: DisplayImageUrlResolver): AppActionDisplayProjection | undefined;
  projectEvent?(event: EnvironmentEvent, imageUrl: DisplayImageUrlResolver): EventDisplayProjection | undefined;
  projectAction?(action: Action, imageUrl: DisplayImageUrlResolver): ActionDisplayProjection | undefined;
}

export interface AppActionResult {
  outcome: { id: string; status: 'pending' | 'success' | 'failed' | 'unknown'; result: unknown };
  reused: boolean;
}

/** Compatibility alias for action results. */
export type PluginActionResult = AppActionResult;

export interface AttachImagesResult {
  attached: string[];
  failed: { url: string; error: string }[];
  omitted: string[];
}

export interface UserChatTarget {
  instance: string;
  type: ConversationType;
  id: string;
}

/** Public descriptor of an enabled App Instance exposed via `call.apps.list(...)`. */
export interface AppInstanceInfo {
  readonly instanceId: string;
  readonly appId: string;
  readonly platform?: string;
  readonly accountId?: string;
}

/** Read-only inspector over currently active App Instances and their operation permissions. */
export interface AppInspector {
  list(filter?: { platform?: string; appId?: string }): readonly AppInstanceInfo[];
  allowed(instanceId: string, operation: string): boolean;
  /**
   * The chat an instance's own operation addresses with these arguments, as that App resolves it (a Discord DM or
   * thread behind a channel ID, a Telegram alias or topic). A tool that sends through another instance declares this
   * as its `chatTarget`, so steering, stale checks, conversation policy, and the action record bind to the same chat.
   */
  chatTarget(instanceId: string, operation: string, args: Record<string, unknown>): UserChatTarget | undefined;
}

/** Execution context passed to an `AppTool.execute` callback. */
export interface AppCall {
  readonly signal: AbortSignal;
  readonly reviewing: boolean;
  record(kind: string, result: unknown, options?: { sourceIds?: readonly string[]; origin?: 'self' | 'external' }): { sourceId: string; result: unknown };
  /** Attach actual images to this tool response. URLs must occur in a source recorded by this invocation. */
  attachImages(sourceId: string, urls: string[]): Promise<AttachImagesResult>;
  /** Attach a local binary image block (`{ type: 'image', data, mimeType }`) to this tool response without placing base64 in JSON text. */
  attachImageData(label: string, image: { data: Uint8Array; mimeType: string }): void;
  /**
   * External writes are recorded before dispatch; errors after dispatch preserve an unknown outcome (ADR-0008)
   * unless recognized as `ActionNotDispatchedError` or a definite `NativeApiError` failure.
   */
  action(kind: string, args: Record<string, unknown>, dispatch: (signal: AbortSignal) => Promise<unknown>): Promise<AppActionResult>;
  apps: AppInspector & {
    query(instanceId: string, operation: string, args: Record<string, unknown>): Promise<unknown>;
    action(instanceId: string, operation: string, args: Record<string, unknown>): Promise<AppActionResult>;
    /**
     * Record one action keyed by stable args, prepare via queries, then dispatch at most one target app operation.
     * Failures before dispatch are definite (`failed`); errors after dispatch follow ADR-0008.
     */
    perform(
      kind: string,
      args: Record<string, unknown>,
      run: (dispatch: (instanceId: string, operation: string, params: Record<string, unknown>) => Promise<unknown>, signal: AbortSignal) => Promise<unknown>,
      options?: { target?: UserChatTarget },
    ): Promise<AppActionResult>;
  };
}

/** A tool declared by an App via `ctx.tool(...)`. */
export interface AppTool {
  /** Bare operation name. Automatically namespaced as `<instanceId>__<name>` when `traits.multiInstance` is true. */
  name: string;
  description: string;
  parameters: JsonSchema;
  readOnly?: boolean;
  /** Seldom-used tool loaded on demand via `find_tools` where supported (ADR-0023). */
  defer?: boolean;
  /** Detailed documentation returned by `find_tools`. */
  documentation?(): unknown;
  /** Local kind passed to `call.record`; lets activity suggestions show the last real experience. */
  experienceKind?: string;
  /** Only explicitly read-only tools may be offered during memory review. */
  review?: boolean;
  /** Dynamically gate tool availability against currently enabled app instances and permissions. */
  available?(apps: AppInspector): boolean;
  /** Identify the chat targeted by a call so steering, stale checks, and action records bind to that conversation. */
  chatTarget?(args: any, apps: AppInspector): UserChatTarget | undefined;
  /** Skip execution if a newer addressed message arrived in `chatTarget` before this call started. */
  stale?: boolean;
  /** End the thought once a batch made only of ending actions succeeds. */
  endsThought?: boolean;
  /** Relative ordering hint when building the tool list. */
  insertBefore?: string;
  execute(args: any, call: AppCall): unknown | Promise<unknown>;
}

/** Activity suggestion contributed by an App. */
export interface AppActivity {
  activity: string;
  /** Bare or qualified tool names; host qualifies bare names declared by this instance when `multiInstance` is true. */
  tools: string[];
  /** Stable activity guidance, injected into system instructions while available. No persona or changing state. */
  instructions?: string;
  insertBefore?: string;
  /** Optional readout of the latest successful arguments for a state-setting tool (shown in life wakes). */
  currentValue?: { tool: string; read: (args: Record<string, unknown>) => unknown };
}

/** SSRF-protected public HTTP response returned by `AppHttpClient`. */
export interface AppHttpResponse {
  readonly data: Buffer;
  readonly type: string;
  readonly url: string;
}

/** Host SSRF-protected HTTP helpers supplied on `AppContext.http`. */
export interface AppHttpClient {
  fetch(
    url: string,
    options: { maxBytes: number; timeoutMs: number; signal?: AbortSignal; headers?: Record<string, string>; method?: 'GET' | 'POST'; body?: string },
  ): Promise<AppHttpResponse>;
  fetchImage(url: string, signal?: AbortSignal): Promise<AppHttpResponse>;
}

/** Filter parameters for `AppHistory.actions(...)`, scoped strictly to the calling App Instance. */
export interface AppActionQuery {
  readonly operations?: readonly string[];
  readonly status?: Action['status'];
  readonly since?: number;
  readonly until?: number;
  readonly limit?: number;
  readonly order?: 'asc' | 'desc';
}

/** Read-only scoped queries over persisted events and this instance's recorded actions (`AppContext.history`). */
export interface AppHistory {
  event(idOrRef: string): AppEvent | undefined;
  messageById(conversation: { type: ConversationType; id: string } | string, messageId: string | number): AppEvent | undefined;
  hasSentMessage(messageId: string | number): boolean;
  latestConversationMessage(conversation: { type: ConversationType; id: string } | string): number | undefined;
  lastSuccessfulAction(operation: string): Action | undefined;
  actions(filter?: AppActionQuery): Action[];
  subscribeActions(listener: (action: Action) => void): () => void;
  /** Read-only lookup of a legacy host setting key (e.g. migrating pre-App shared caches). */
  legacySetting<T = unknown>(key: string, fallback?: T): T | undefined;
}

/** Threshold and limit configuration shared from the host's `embedding` section. */
export interface AppSemanticsConfig {
  readonly threshold: number;
  readonly searchThreshold: number;
  readonly stickerThreshold: number;
  readonly stickerLimit: number;
}

/** Optional host semantic embedding capability supplied on `AppContext.semantics` when `embedding.enabled` is true. */
export interface AppSemantics {
  readonly model: string;
  readonly config: AppSemanticsConfig;
  embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]>;
  queries(events: readonly AppEvent[]): Float32Array[];
}

/** Unified runtime context supplied to `AppDefinition.setup(ctx)`. */
export interface AppContext {
  readonly appId: string;
  readonly instanceId: string;
  readonly account?: AppAccount;
  readonly tokenEnv?: string;
  readonly settings: Readonly<Record<string, any>>;
  readonly permissions: Readonly<AppPermissions>;
  readonly directory: string;
  /** Instance-isolated data directory: `<appsDataDirectory>/<instanceId>`. */
  readonly dataDirectory: string;
  /** Host IANA time zone configured for observation/record formatting (e.g. `'Asia/Shanghai'`). */
  readonly timeZone: string;
  /** The operator's interface language (`uiLanguage`), for labels an App writes for the management page and TUI. */
  readonly uiLanguage: 'en' | 'zh';
  readonly signal: AbortSignal;

  credential(name: string): string | undefined;
  log(level: 'info' | 'warn' | 'error', message: string): void;
  storage: {
    get<T = unknown>(key: string, fallback?: T): T | undefined;
    set(key: string, value: unknown): void;
  };
  /** SSRF-protected public HTTP fetch helpers. */
  readonly http: AppHttpClient;
  /** Read-only scoped queries over persisted events and this instance's recorded actions. */
  readonly history: AppHistory;
  /** Present when the host has semantic embeddings enabled (`embedding.enabled: true`). */
  readonly semantics?: AppSemantics;
  /**
   * Record and execute a secondary external write owned by this instance under the shared
   * action ledger, hourly action budget, deduplication, and ADR-0008 unknown-outcome rules.
   */
  recordAction(
    operation: string,
    args: Record<string, unknown>,
    dispatch: (signal: AbortSignal) => Promise<unknown>,
    options?: { key?: string; signal?: AbortSignal; conversation?: string },
  ): Promise<AppActionResult>;

  // 1. Capabilities (freely composable; host enforces namespacing and permissions from traits)
  tool(tool: AppTool): void;
  catalog(catalog: AppNativeCatalog): void;
  activity(activity: AppActivity): void;
  promptNote(note: string): void;

  // 2. Perception, media, and display hooks
  publish(event: AppPublishEvent): void;
  observe(provider: (events: readonly AppEvent[]) => string[]): void;
  images(provider: (event: AppEvent) => AppEventImage[]): void;
  media(provider: (event: AppEvent) => EventMedia[]): void;
  display(projector: AppDisplayProjector): void;
  recordFormatter(formatter: ChatRecordFormatter): void;
  encodeMedia(encoder: (asset: AppMediaAsset) => unknown): void;
  resolveMedia(resolver: (ref: string) => string | ResolvedMedia | undefined): void;
  /** Optional hook mapping a folded image label back to the tool instruction used to view it again. */
  imageViewer?(resolver: (label: string) => string | undefined): void;
  /** Optional hook mapping an app-owned media reference (e.g. `drawing:<uuid>`) to a browser-safe preview URL. */
  mediaPreviewUrl?(resolver: (ref: string) => string | undefined): void;
  /** Optional hook supplying platform system emoji/face names for chat records and recall embeddings. */
  emojiNames?(provider: {
    known(): Record<string, string>;
    load?(events?: readonly AppEvent[], signal?: AbortSignal): Record<string, string> | Promise<Record<string, string>>;
  }): void;
  /** Optional hook formatting a custom caption for an action in chat records. */
  actionCaption?(formatter: (action: Action) => string | undefined): void;
  /** Optional operator-only management command handler (dispatched by daemon control; never exposed as a model tool). */
  manage?(handler: (command: string, args: Record<string, any>) => unknown): void;

  // 3. Lifecycle and background work
  onStart(work: () => void | Promise<void>): void;
  every(ms: number, work: (signal: AbortSignal) => void | Promise<void>): void;
  background(work: (signal: AbortSignal) => void | Promise<void>): void;
  onDispose(cleanup: () => void | Promise<void>): void;
}

/** Unified App package definition exported by both built-in and external apps. */
export interface AppDefinition extends AppManifest {
  setup(ctx: AppContext): void | Promise<void>;
}

/** Identity helper for type-checked App definitions. */
export const defineApp = <T extends AppDefinition>(definition: T): T => definition;
