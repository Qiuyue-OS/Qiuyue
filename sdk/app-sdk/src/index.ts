/**
 * Public App SDK v3 (`apiVersion: 3`) — `qiuyue-app-sdk`.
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
  formatAppToolName,
  permitsOperation,
  validateAppCatalog,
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

export {
  displayImageUrl,
  displayTextParts,
  sanitizeDisplayMessage,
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
  type AppActionDisplayProjection,
  type AppActionQuery,
  type AppActionResult,
  type AppActivity,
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
  type AppNativeCatalog,
  type AppPermissions,
  type AppPublishEvent,
  type AppQuota,
  type AppQuotaOptions,
  type AppQuotaStatus,
  type AppReloadMode,
  type AppSemantics,
  type AppSemanticsConfig,
  type AppTool,
  type AppTraits,
  type AttachImagesResult,
  type EnvironmentEvent,
  type EventMedia,
  type JsonSchema,
  type MediaLocation,
  type PluginActionResult,
  type ResolvedMedia,
  type UserChatTarget,
} from './types.js';
