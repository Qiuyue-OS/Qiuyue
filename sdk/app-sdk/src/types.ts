import type { AppResourceCall, AppResources } from './resources.js';
import type { AppMessages, MessageContext, QuerySources } from './messages.js';
import type { AppLabel } from './management.js';
import type {
  ActionDisplayProjection,
  DisplayImageUrlResolver,
  DisplayMessage,
  DisplayMessagePart,
  EventDisplayProjection,
} from './display.js';
import type { AppChatPresentation, ChatContent } from './chat-presentation.js';
import type { ConversationType, EventSource } from './identity.js';
import type { ChatRecordFormatter } from './record.js';

export interface EnvironmentEvent {
  id: string;
  key: string;
  kind: string;
  at: number;
  text: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'processing' | 'processed' | 'quarantined' | 'dismissed';
  receivedAt?: number;
  /** Present on platform events; internal life events have no platform source. */
  source?: EventSource;
}

export interface Action {
  id: string;
  key: string;
  fingerprint: string;
  kind: string;
  args: Record<string, unknown>;
  sources: string[];
  status: 'pending' | 'success' | 'failed' | 'unknown';
  result: unknown;
  createdAt: number;
  conversation?: string;
  /** Whether this attempt was a communicative chat action. Absent on older ledger records. */
  chatAction?: boolean;
}

export type JsonSchema = {
  type?: string | readonly string[];
  /** Optional WebUI labels keyed by the original string enum values in configSchema. */
  enumLabels?: Readonly<Record<string, import('./management.js').AppLabel>>;
  [key: string]: unknown;
};
export type AppCategory = 'chat' | 'social' | 'creative' | 'utility' | 'embodiment' | 'sense' | 'workspace' | 'bridge';
export type AppReloadMode = 'hot' | 'restart';
export type AppHistoryPermission = 'none' | 'self';
export type AppDeclarativeViewLayout = 'list' | 'grid' | 'audio' | 'cards';
export type AppCredentialPrecedence = 'token-first' | 'settings-first' | 'settings-over-default-token';
export type AppCredentialPolicy = 'optional' | 'essential' | 'required';

/** Optional static least-privilege permissions declared in `app.json`. Omitting `permissions` keeps legacy unrestricted behavior. */
export interface AppManifestPermissions {
  /** Allowed destination hosts for `ctx.http.fetch` / `fetchImage`: exact hostname, `*.domain.com`, or `'loopback'`. */
  network?: string[];
  /** Scoped read-only history access (`'none'` blocks `ctx.history.*`; `'self'` allows scoped access). */
  history?: AppHistoryPermission;
  /** Allowed cross-app capability IDs this app may invoke via `call.apps.invokeCapability`. */
  peerCapabilities?: string[];
  /** Allowed credential environment variable names for `ctx.credential(name)` (instance's own `ctx.tokenEnv` is always permitted). */
  credentials?: string[];
}

/** Static read-only WebUI view descriptor declared in `app.json` (ADR-0020: zero external code execution in WebUI). */
export interface AppDeclarativeView {
  id: string;
  title: string;
  titleZh?: string;
  description?: string;
  descriptionZh?: string;
  layout: AppDeclarativeViewLayout;
  manageCommand: string;
  /** Optional read-only `ctx.manage` command (e.g. `"read_media"`) returning an `AppMediaDescriptor` for `item.mediaId`. */
  mediaCommand?: string;
  /** For a list: read a paginated text document by its relative path in item.id. */
  detail?: { kind: 'text'; manageCommand: 'read' };
}

interface AppContribution {
  /** Stable within this App and contribution kind. The host adds the instance namespace. */
  id: string;
  title: AppLabel;
}

/** A model editor for this instance. Model IDs and endpoints bind to top-level string settings. */
export interface AppModelContribution extends AppContribution {
  capability: string;
  /** OpenAI-compatible endpoints support model discovery. Manual endpoints use typed model IDs. */
  protocol: 'openai-compatible' | 'manual';
  bindings: {
    model: `settings.${string}`;
    baseUrl: `settings.${string}`;
    credential: 'tokenEnv';
  };
  /** Extra top-level configSchema property names, without the settings prefix. */
  fields?: string[];
}

export interface AppSettingsContribution extends AppContribution {
  /** Top-level configSchema property names. Credential names have their own controls. */
  fields: string[];
}

export interface AppViewLinkContribution extends AppContribution {
  /** ID of a read-only view declared by this App. */
  view: string;
}

/** An App's native operation ID (before the host adds an instance prefix). */
export interface AppOperationContribution extends AppContribution {}

/** An operator-confirmed, argument-free management command on the owning instance. */
export interface AppActionContribution extends AppContribution {
  command: `action_${string}`;
  confirm: AppLabel;
}

/** Inert descriptors for the management shell. Never include scripts, URLs for navigation or secrets. */
export interface AppContributions {
  /** Native operation names and their localized descriptions. */
  operations?: AppOperationContribution[];
  media?: import('./media-references.js').AppMediaReferenceContribution[];
  composer?: import('./composer.js').AppComposerContribution;
  collections?: import('./collections.js').AppCollectionContribution[];
  activities?: import('./activities.js').AppActivityContribution[];
  models?: AppModelContribution[];
  settings?: AppSettingsContribution[];
  views?: AppDeclarativeView[];
  navigation?: AppViewLinkContribution[];
  widgets?: AppViewLinkContribution[];
  actions?: AppActionContribution[];
}

/** Read-only descriptor returned by a view's `mediaCommand` handler for host-verified WebUI media playback. */
export interface AppMediaDescriptor {
  /** Safe canonical relative path inside the instance's `ctx.dataDirectory` (no leading `/`, `..`, backslashes, or symlinks). */
  path: string;
  /** Media kind verified by the host via magic-byte inspection before streaming. */
  kind: 'audio';
  /** Expected file extension matching the verified audio format (`mp3`, `ogg`, `wav`, `flac`). */
  ext: string;
  /** Optional declared MIME type (always verified against actual file magic bytes by the host). */
  mimeType?: string;
}

/** Standard item shape returned by read-only `manage('view', ...)` handlers for declarative WebUI views. */
export interface AppDeclarativeViewItem {
  id: string;
  title: string;
  subtitle?: string;
  meta?: string;
  url?: string;
  mediaRef?: string;
  /** Composer attachments. Supply a MIME type for resource: refs so the UI can select the viewer. */
  media?: readonly { ref?: string; mimeType?: string; filename?: string }[];
  /** Opaque media ID scoped to this view and resolved by `view.mediaCommand` (keeps WebUI HTTP routes out of app code). */
  mediaId?: string;
  createdAt?: number | string;
}

/** Standard payload returned by read-only `manage('view', ...)` handlers. */
export interface AppDeclarativeViewData {
  items: AppDeclarativeViewItem[];
  total: number;
}

/** Declares an external platform identity bound to an App Instance. */
export interface AppAccountTrait {
  /** Canonical platform identifier (e.g. 'qqbot', 'telegram', 'discord', 'bilibili'). */
  platform: string;
  /** Optional regular expression pattern enforced against string accountId values (e.g. Discord Snowflakes). */
  accountIdPattern?: string;
  /** Whether accountId is required when the instance is enabled (defaults to true when account trait is declared). */
  required?: boolean;
  /** Default credential environment variable name for this platform account. */
  defaultTokenEnv?: string;
  /** Whether the account endpoint may operate without a configured credential token (e.g. local unauthenticated server). */
  tokenOptional?: boolean;
  /** Reject missing or malformed tokens during static validation. id-token uses a decimal ID, a colon and a URL-safe token. */
  tokenFormat?: 'non-empty' | 'id-token';
}

/** Declares credential alias, fallback, precedence, and enablement policy in `app.json`. */
export interface AppCredentialTrait {
  /** Top-level `configSchema.properties` key that aliases instance `tokenEnv` (must declare `credential: true`). */
  aliasField?: string;
  /** Default credential environment variable name when neither `tokenEnv` nor `aliasField` is set. */
  defaultEnv?: string;
  /** Optional `configSchema.properties` key selecting a provider for `providerDefaultEnvs`. */
  providerField?: string;
  /** Mapping from provider values to default credential environment variable names. */
  providerDefaultEnvs?: Record<string, string>;
  /** Resolution order between top-level `tokenEnv` and `settings[aliasField]` (defaults to `'token-first'`). */
  precedence?: AppCredentialPrecedence;
  /** Whether a credential is required when enabling an instance (`'optional'`, `'essential'`, or `'required'`). */
  policy?: AppCredentialPolicy;
  /** Static diagnostic for missing optional credentials. A map selects by providerField. */
  missingDiagnostic?: 'warning' | 'error' | Record<string, 'warning' | 'error'>;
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
  /** Optional declarative credential resolution and enablement policy. */
  credential?: AppCredentialTrait;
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
  /** Static extension points. Validation also projects contributed views into views for existing consumers. */
  contributes?: AppContributions;
  /** Static management text. No setup code, request templates or credentials. */
  management?: import('./management.js').AppManagement;
  /** Optional offline conversation display rules for a chat App. */
  chatPresentation?: AppChatPresentation;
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
  /** Optional suggested prefix when naming new multi-instance entries (e.g. 'qqbot', 'bili'). */
  defaultInstancePrefix?: string;
  /** Optional non-catalog operation names registered via ctx.tool() that are valid in tools.allow/deny. */
  extraOperations?: string[];
  defaultEnabled?: boolean;
  traits?: AppTraits;
  /** Capability IDs provided by this app via `ctx.capability(...)` (e.g. `"messaging.sendLink"`). */
  provides?: string[];
  /** Optional/declared peer capability IDs this app can consume via `call.apps.providers` / `invokeCapability`. */
  requires?: string[];
  /** Optional least-privilege permissions enforced by the host when declared. */
  permissions?: AppManifestPermissions;
  /** Optional static read-only WebUI view descriptors rendered without executing app code (ADR-0020). */
  views?: AppDeclarativeView[];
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
  /** When `false` on a `readOnly` action, return the query result directly without copying it into a separate `events` row (default `true`). */
  recordResult?: boolean;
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
  /** Low-level protocol or client-housekeeping operations excluded from wildcard `allow: "*"` unless explicitly allowed (ADR-0023). */
  defaultDeny?: string[];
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
  /** Low-level protocol or client-housekeeping operations disabled under wildcard `allow: "*"` unless explicitly listed in `tools.allow` (ADR-0023). */
  defaultDeny?: string[];
  /** Operations skipped when a newer addressed message arrives in the same chat before they run (ADR-0002). */
  staleActions?: string[];
  /** Operations that end the thought once a batch made only of ending actions succeeds (ADR-0028). */
  endsThoughtActions?: string[];
  /** Brief platform-specific parameter or protocol notes injected into system instructions while enabled. */
  promptNotes?: string[];
  execute(operation: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  /** Return possibleTypes when a write targets a chat whose exact identity is still unknown. */
  conversation?(operation: string, args: Record<string, unknown>):
    | { type: ConversationType; id: string }
    | { possibleTypes: readonly ConversationType[]; id?: string }
    | undefined;
  /** Explicit evidence for recordResult:false. Only existing, scoped sources are accepted. */
  querySources?(operation: string, args: Record<string, unknown>, result: unknown): QuerySources;
  /** Identify the messages carried by one read result or by one item in a list of results. */
  messageReferences?(operation: string, args: Record<string, unknown>, item: unknown):
    readonly { type: ConversationType; id: string; messageId: string }[];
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
  message?: MessageContext & { content?: ChatContent };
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
  /** The original resource reference, supplied only at dispatch to an App encoder. */
  readonly ref?: string;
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

/** Public descriptor of an enabled App Instance providing a declared capability via `ctx.capability(...)`. */
export interface AppCapabilityProviderInfo {
  readonly instanceId: string;
  readonly appId: string;
  readonly platform?: string;
  readonly accountId?: string;
  readonly capability: string;
  readonly description?: string;
}

/** Execution context passed to an `AppCapabilityHandler.execute` callback. */
export interface AppCapabilityCall {
  readonly signal: AbortSignal;
  readonly callerInstanceId: string;
  readonly callerAppId: string;
  /** Execute one of this provider instance's own native or custom operations (enforcing permissions, ADR-0030 policy, and media resolution). */
  dispatch(operation: string, args: Record<string, unknown>): Promise<unknown>;
  /** Execute one of this provider instance's own read-only operations. */
  query(operation: string, args: Record<string, unknown>): Promise<unknown>;
  /** Check whether an operation is currently allowed on this provider instance. */
  allowed(operation: string): boolean;
  /** Resolve local media references (such as `voice:<uuid>` or `drawing:<uuid>`) through the host. */
  resolveMedia(value: unknown): unknown;
}

/** Cross-app capability handler registered via `ctx.capability(name, handler)`. */
export interface AppCapabilityHandler {
  description?: string;
  /** Dynamic gate against operator `tools.allow`/`deny` permissions on this instance (defaults to true). */
  allowed?(permissions: AppPermissions): boolean;
  /** Resolve the target chat conversation for ADR-0030 policy enforcement, steering, stale checks, and action records. */
  chatTarget?(args: Record<string, unknown>): UserChatTarget | undefined;
  execute(args: Record<string, unknown>, call: AppCapabilityCall): unknown | Promise<unknown>;
}

/** Configuration for a kernel-managed persistent quota (`ctx.quota`). */
export interface AppQuotaOptions {
  readonly limit: number;
  readonly windowMs: number;
  readonly minGapMs?: number;
  readonly cooldownMs?: number;
}

/** Snapshot returned by `AppQuota.check / consume / cooldown / status`. */
export interface AppQuotaStatus {
  readonly name: string;
  readonly allowed: boolean;
  readonly reason?: 'cooldown' | 'limit' | 'min_gap';
  readonly retryAfterMs: number;
  readonly used: number;
  readonly limit: number;
  readonly remaining: number;
  readonly windowMs: number;
  readonly resetAt: number | null;
  readonly lastAt: number | null;
  readonly cooldownUntil: number | null;
  readonly cooldownReason?: string;
}

/** Kernel-managed persistent quota handle backed by `ctx.storage` (`__quota:<name>`). */
export interface AppQuota {
  check(now?: number): AppQuotaStatus;
  consume(now?: number): AppQuotaStatus;
  cooldown(now?: number, reason?: string): AppQuotaStatus;
  status(now?: number): AppQuotaStatus;
}

/** Telemetry summary for a background or periodic App job (`AppHost.listJobs()` / `AppManager.listJobs()`). */
export interface AppJobInfo {
  readonly instanceId: string;
  readonly appId: string;
  readonly kind: 'background' | 'every';
  readonly label: string;
  readonly running: boolean;
  readonly runs: number;
  readonly failures: number;
  readonly lastStartedAt?: number;
  readonly lastFinishedAt?: number;
  readonly lastError?: string;
}

/** Per-instance health summary (`AppManager.appHealth()`). */
export interface AppInstanceHealth {
  readonly instanceId: string;
  readonly appId: string;
  readonly state: 'running' | 'disabled' | 'failed' | 'unloaded';
  readonly reload: AppReloadMode;
  readonly restartRequired: boolean;
  readonly essential: boolean;
  readonly failures: number;
  readonly error: string | null;
}

/** Options when invoking a cross-app capability via `call.apps.invokeCapability(...)`. */
export interface AppCapabilityInvokeOptions {
  /** Optional local action kind (recorded under `app:<callerInstanceId>:<actionKind>` instead of `cap:<target>:<capability>`). */
  readonly actionKind?: string;
  /** Optional stable arguments stored in the action ledger (defaults to the capability args). */
  readonly actionArgs?: Record<string, unknown>;
  /** Existing events used by this action, including reads from earlier thoughts. */
  readonly sourceIds?: readonly string[];
}

/** Read-only inspector over currently active App Instances, capabilities, and their operation permissions. */
export interface AppInspector {
  list(filter?: { platform?: string; appId?: string }): readonly AppInstanceInfo[];
  allowed(instanceId: string, operation: string): boolean;
  /**
   * The chat an instance's own operation addresses with these arguments, as that App resolves it (a Discord DM or
   * thread behind a channel ID, a Telegram alias or topic). A tool that sends through another instance declares this
   * as its `chatTarget`, so steering, stale checks, conversation policy, and the action record bind to the same chat.
   */
  chatTarget(instanceId: string, operation: string, args: Record<string, unknown>): UserChatTarget | undefined;
  /** Enabled App Instances providing `capability` whose capability handler exists and passes `allowed(permissions)`. */
  providers?(capability: string): readonly AppCapabilityProviderInfo[];
  /** Resolve the chat conversation addressed by an instance's capability call, as that provider resolves it. */
  capabilityTarget?(instanceId: string, capability: string, args: Record<string, unknown>): UserChatTarget | undefined;
}

export interface AppActivitySummary {
  kind: 'reading' | 'browsing' | 'listening' | 'watching' | 'creating';
  title: string;
  /** True on a successful first page, never on a resumed page. */
  firstPage?: boolean;
}

/** Execution context passed to an `AppTool.execute` callback. */
export interface AppCall {
  readonly resources?: AppResourceCall;
  readonly signal: AbortSignal;
  readonly reviewing: boolean;
  /** Report actual progress in a sequential read. A null cursor explicitly ends continuation. */
  continuation?(cursor: string | null): void;
  record(kind: string, result: unknown, options?: {
    sourceIds?: readonly string[];
    /** Events supplying cached data. These links document provenance for reused content. */
    derivedFrom?: readonly string[];
    origin?: 'self' | 'external';
    /** A candidate summary. The host decides whether this record can be shown. */
    activity?: AppActivitySummary;
  }): { sourceId: string; result: unknown };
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
      options?: { target?: UserChatTarget; sourceIds?: readonly string[] },
    ): Promise<AppActionResult>;
    /**
     * Invoke a peer App Instance's declared capability by capability ID.
     * Enforces manifest `permissions.peerCapabilities`, ADR-0030 `observe-only` conversation policies
     * BEFORE dispatch, and records under the shared action ledger with ADR-0008 unknown-outcome preservation.
     */
    invokeCapability?(
      instanceId: string,
      capability: string,
      args: Record<string, unknown>,
      options?: AppCapabilityInvokeOptions,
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
  /** Opt pure read-only tools into parallel batch execution; ignored unless `readOnly: true` (defaults to `'sequential'`). */
  executionMode?: 'sequential' | 'parallel';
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
  hasSentMessage(messageId: string | number, conversation?: { type: ConversationType; id: string } | string): boolean;
  /** Latest native message ID, preserved as an opaque string. */
  latestMessageId?(conversation: { type: ConversationType; id: string } | string): string | undefined;
  /** Local receipt time (ms) of the last retained platform event for this account, before connecting. */
  lastReceivedAt?(): number | undefined;
  /** @deprecated Use latestMessageId. Safe decimal integers retain the historical numeric result. */
  latestConversationMessage(conversation: { type: ConversationType; id: string } | string): string | number | undefined;
  lastSuccessfulAction(operation: string): Action | undefined;
  actions(filter?: AppActionQuery): Action[];
  subscribeActions(listener: (action: Action) => void): () => void;
  /** @deprecated Only for completing pending deletions from older releases (ADR-0042). New memory changes never trigger this callback. */
  subscribeForgotten?(listener: () => void): () => void;
  /** Read-only lookup of a legacy host setting key (e.g. migrating pre-App shared caches). */
  legacySetting<T = unknown>(key: string, fallback?: T): T | undefined;
}

/** Threshold and limit configuration shared from the host's `embedding` section. */
export interface AppSemanticsConfig {
  readonly threshold: number;
  readonly searchThreshold: number;
  /** @deprecated Legacy override. Supply defaults and overrides in the consuming App. */
  readonly stickerThreshold?: number;
  /** @deprecated Legacy override. Supply defaults and overrides in the consuming App. */
  readonly stickerLimit?: number;
}

/** Optional host semantic embedding capability supplied on `AppContext.semantics` when `embedding.enabled` is true. */
export interface AppSemantics {
  readonly model: string;
  readonly config: AppSemanticsConfig;
  embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]>;
  queries(events: readonly AppEvent[]): Float32Array[];
}

/** Options when registering a named operator management command via `ctx.manage(command, handler, options)`. */
export interface AppManageOptions {
  /** Whether this command is safe for read-only invocation (`apps manage --read-only`). Defaults to `true` only for `"view"` and `"read"`. */
  readonly readOnly?: boolean;
}

/** Unified runtime context supplied to `AppDefinition.setup(ctx)`. */
export interface AppContext {
  readonly resources?: AppResources;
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
  /** Register a declarative cross-app capability handler (e.g. `"messaging.sendLink"`, `"messaging.sendVoice"`). */
  capability?(name: string, handler: AppCapabilityHandler): void;
  /** Obtain a kernel-managed persistent quota handle backed by `ctx.storage` (`__quota:<name>`). */
  quota?(name: string, options: AppQuotaOptions): AppQuota;
  activity(activity: AppActivity): void;
  promptNote(note: string): void;

  // 2. Perception, media, and display hooks
  messages?(projector: AppMessages): void;
  publish(event: AppPublishEvent): void;
  /** Atomically admit missed group/channel/thread messages using their live event keys. */
  publishBacklog?(messages: readonly AppPublishEvent[]): void;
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
  manage?: {
    (handler: (command: string, args: Record<string, any>) => unknown): void;
    (command: string, handler: (args: Record<string, any>) => unknown, options?: AppManageOptions): void;
  };

  // 3. Lifecycle and background work
  onStart(work: () => void | Promise<void>): void;
  every(ms: number, work: (signal: AbortSignal) => void | Promise<void>, label?: string): void;
  background(work: (signal: AbortSignal) => void | Promise<void>, label?: string): void;
  onDispose(cleanup: () => void | Promise<void>): void;
}

/** Unified App package definition exported by both built-in and external apps. */
export interface AppDefinition extends AppManifest {
  setup(ctx: AppContext): void | Promise<void>;
}

/** Identity helper for type-checked App definitions. */
export const defineApp = <T extends AppDefinition>(definition: T): T => definition;
