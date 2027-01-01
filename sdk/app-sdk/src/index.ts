/**
 * Public App SDK v3 (`apiVersion: 3`) — `@qiuyue-os/app-sdk`.
 * Built-in apps (`src/apps/*`), first-party packages (`packages/*`), and standalone third-party
 * apps implement this exact same contract.
 */
export {
  ActionNotDispatchedError,
  NativeApiError,
  definitelyFailed,
  isActionNotDispatched,
  isNativeApiError,
  nativeErrorResult,
} from './errors.js';

export {
  APP_ID_PATTERN,
  CAPABILITY_ID_PATTERN,
  CREDENTIAL_ENV_PATTERN,
  MANAGE_COMMAND_PATTERN,
  MULTI_INSTANCE_ID_PATTERN,
  PLATFORM_ID_PATTERN,
  VALID_APP_CATEGORIES,
  VALID_CREDENTIAL_POLICIES,
  VALID_CREDENTIAL_PRECEDENCES,
  VALID_HISTORY_PERMISSIONS,
  VALID_RELOAD_MODES,
  VALID_VIEW_LAYOUTS,
  VIEW_ID_PATTERN,
  VIEW_MANAGE_COMMAND_PATTERN,
  catalogOperation,
  formatAppToolName,
  missingAppFieldTranslations,
  permitsOperation,
  validAppId,
  validateAppCatalog,
  validateAppManifest,
} from './manifest.js';

export {
  conversationRef,
  parseConversationRef,
  personRef,
  parsePersonRef,
  requireConversationRef,
  validateSource,
  type ConversationType,
  type EventSource,
  type PlatformIdentity,
} from './identity.js';

export {
  digest,
  errorText,
  eventRef,
  isHeartbeat,
} from './utils.js';

export {
  DEFAULT_TIME_ZONE,
  RECORD_LINE_LIMIT,
  RECORD_QUOTE_LIMIT,
  actionOperation,
  clipRecordText,
  dayStartMs,
  emojiLabel,
  formatChatRecordLegend,
  isValidTimeZone,
  recordClock,
  recordDay,
  recordDetails,
  recordOffset,
  recordParts,
  recordTime,
  type ChatRecordContext,
  type ChatRecordFormatter,
  type ChatRecordPage,
  type ChatRecordSession,
  type ChatRecordStore,
  type ZonedParts,
} from './record.js';

export { chatAvatarTarget, type AppChatPresentation, type ChatCard, type ChatContent, type ChatInline } from './chat-presentation.js';

export {
  displayImageUrl,
  displayTextParts,
  sanitizeDisplayMessage,
  type ActionActivity,
  type ActionDisplayProjection,
  type DisplayImageUrlResolver,
  type DisplayMessage,
  type DisplayMessagePart,
  type DisplayProjector,
  type EventDisplayProjection,
  type MediaPreviewResolver,
} from './display.js';

export {
  ANY_JSON_VALUE,
  sanitizeToolSchema,
} from './schema.js';

export {
  closestLine,
  unit,
  type Embedder,
  type Line,
  type SemanticSource,
} from './embedding.js';

export {
  defineApp,
  type Action,
  type AdapterMediaAsset,
  type AppAccount,
  type AppAccountTrait,
  type AppActionContribution,
  type AppActionDisplayProjection,
  type AppActionQuery,
  type AppActionResult,
  type AppActivity,
  type AppActivitySummary,
  type AppCall,
  type AppCapabilityCall,
  type AppCapabilityHandler,
  type AppCapabilityInvokeOptions,
  type AppCapabilityProviderInfo,
  type AppCatalogAction,
  type AppCatalogFile,
  type AppCatalogSource,
  type AppCategory,
  type AppContext,
  type AppContributions,
  type AppOperationContribution,
  type AppCredentialPolicy,
  type AppCredentialPrecedence,
  type AppCredentialTrait,
  type AppDeclarativeView,
  type AppDeclarativeViewData,
  type AppDeclarativeViewItem,
  type AppDeclarativeViewLayout,
  type AppDefinition,
  type AppDisplayMessage,
  type AppDisplayMessagePart,
  type AppDisplayProjector,
  type AppEvent,
  type AppEventDisplayProjection,
  type AppEventImage,
  type AppHistory,
  type AppHistoryPermission,
  type AppHttpClient,
  type AppHttpResponse,
  type AppInspector,
  type AppInstanceHealth,
  type AppInstanceInfo,
  type AppJobInfo,
  type AppManageOptions,
  type AppManifest,
  type AppManifestPermissions,
  type AppMediaAsset,
  type AppMediaDescriptor,
  type AppModelContribution,
  type AppNativeCatalog,
  type AppPermissions,
  type AppPublishEvent,
  type AppQuota,
  type AppQuotaOptions,
  type AppQuotaStatus,
  type AppReloadMode,
  type AppSemantics,
  type AppSemanticsConfig,
  type AppSettingsContribution,
  type AppTool,
  type AppTraits,
  type AppViewLinkContribution,
  type AttachImagesResult,
  type EnvironmentEvent,
  type EventMedia,
  type JsonSchema,
  type MediaLocation,
  type PluginActionResult,
  type ResolvedMedia,
  type UserChatTarget,
} from './types.js';

export type { AppMessages, MessageAction, MessageAttachment, MessageContext, MessageQuote, MessageReceipt, QuerySources } from './messages.js';

export type { AppImageReference, AppResourceCall, AppResourceJob, AppResourceWork, AppResourceQuery, AppResources } from './resources.js';

export { resolveAppCredential, isCredentialRequired } from './credential.js';

export type { AppLabel, AppManagement, AppSetupIdentity, AppSetupProbe, AppSetupRequest, AppSetupScan } from './management.js';
export type { AppComposerContribution, AppComposerRoom } from './composer.js';
export type { AppCollectionContribution } from './collections.js';
export { isAppActivityKind, type AppActivityKind, type AppActivityContribution } from './activities.js';
export type { AppMediaReferenceContribution } from './media-references.js';
