import { API, DEEPSEEK, GRANT } from './deepseek-store.js';
import { CHATGPT, RESOURCE } from './oauth-store.js';
import { piAccount } from './pi-accounts.js';
import {
  clampThinkingLevel,
  type Api,
  type CacheRetention,
  type Model,
  type Models,
  type ModelThinkingLevel,
  type OpenAICompletionsCompat,
  type OpenAIResponsesCompat,
  type AnthropicMessagesCompat,
  type GoogleCompat,
  type SamplingParams,
  type ThinkingBudgets,
  type ThinkingLevelMap,
} from '@earendil-works/pi-ai';
import { isGemini3OrLaterById, usesThinkingLevelById } from '@earendil-works/pi-ai/api/google-model-id';
import { getResponsesToolSupport } from '@earendil-works/pi-ai/api/openai-responses-shared';
import { DEFAULT_THINKING_BUDGETS } from '@earendil-works/pi-ai/api/simple-options';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { CompatSchemasByApi } from '@earendil-works/pi-ai/providers/compat-schema';
import { CACHE_RETENTIONS, MODEL_THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';
import { Type, type TSchema } from 'typebox';
import { Check } from 'typebox/value';
import { GEMINI_INTERACTIONS } from './gemini-interactions.js';
import { INPUT_MODALITIES, MEDIA_MODALITIES, type InputModality, type MediaCarriage, type MediaModality } from './media.js';

export interface ModelSystemConfig {
  model: ModelConfig;
  review?: { model?: ModelConfig; limits?: { contextTokens?: number; outputReserveTokens?: number } };
  limits: { contextTokens: number; outputReserveTokens: number; contextSafetyTokens: number };
  compaction: { model?: ModelConfig; contextTokens?: number; summaryMaxTokens: number };
}

type BuiltinCatalog = Pick<Models, 'getModel' | 'getModels' | 'getProvider' | 'getProviders'>;
let catalog: BuiltinCatalog | undefined;

/** Offline metadata only. Never install custom providers or credentials on this collection. */
export function builtinCatalog(): BuiltinCatalog {
  return catalog ??= builtinModels();
}

const customApis = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai', GEMINI_INTERACTIONS] as const;
export type CustomApi = typeof customApis[number];
export type DeferredToolsMode = 'auto' | 'always' | 'in-place-only' | 'never';
/** Explicit keyless mode for custom OpenAI-compatible servers. Never read this as a credential. */
export const LOCAL_NO_AUTH = 'QIUYUE_LOCAL_NO_AUTH';

export function localModelBaseUrl(value: string) {
  const base = value.trim().replace(/\/+$/, '').replace(/\/v1\/models$/, '/v1');
  return /^https?:\/\/[^/]+$/i.test(base) ? base + '/v1' : base;
}

const deferredToolsModes: DeferredToolsMode[] = ['auto', 'always', 'in-place-only', 'never'];

export interface ModelConfig {
  provider: string;
  id: string;
  apiKeyEnv: string;
  baseUrl?: string;
  /** An explicit API selects a custom model instead of the built-in catalog. */
  api?: CustomApi;
  /** Optional built-in catalog model ID (or `provider/id`) whose intrinsic metadata is inherited on a custom endpoint. */
  baseModel?: string;
  /** What the model takes in. Audio, video and PDF are declared for a route where they have been checked (ADR-0029); on a catalog model this replaces the catalog's list. */
  input?: InputModality[];
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  compat?: OpenAICompletionsCompat | OpenAIResponsesCompat | AnthropicMessagesCompat | GoogleCompat;
  /** How much the model thinks before each turn; off unless set, and only a reasoning model can think. */
  thinkingLevel?: ModelThinkingLevel;
  /** Optional per-level overrides for provider thinking-level mapping (`null` marks a level unsupported). */
  thinkingLevelMap?: ThinkingLevelMap;
  /** Optional token budgets for budget-based reasoning providers. */
  thinkingBudgets?: ThinkingBudgets;
  /** Prompt cache retention tier: `none`, `short` (default), or `long`. */
  cacheRetention?: CacheRetention;
  /** Optional extra HTTP headers sent with each model request. */
  headers?: Record<string, string>;
  /** Optional sampling parameters (for example `temperature` or `top_p`). */
  samplingParams?: SamplingParams;
  /** Automatic retries for transient provider errors (429/5xx/network). Defaults to 2. */
  maxRetries?: number;
  /** Maximum backoff delay in ms when honoring `Retry-After`. Defaults to 60000. */
  maxRetryDelayMs?: number;
  /** Seldom-used tool loading policy (ADR-0023): `auto` (default), `always`, `in-place-only`, or `never`. */
  deferredTools?: DeferredToolsMode;
  /** Merge consecutive user messages at the LLM wire boundary for strict role-alternation templates. */
  mergeConsecutiveUsers?: boolean;
}

export type ModelOwner = 'main' | 'review';
export type ModelPath = 'model' | 'review.model' | 'compaction.model';

export interface ModelUseSummary {
  billingMode?: 'subscription';
  owner: ModelOwner;
  purpose: 'thought' | 'review' | 'compaction';
  source: ModelPath;
  provider: string;
  id: string;
  api: string;
  apiKeyEnv: string;
  contextWindow: number;
  inputBudget: number;
  thinkingLevel: string;
  effectiveThinkingLevel: ModelThinkingLevel;
  supportedThinkingLevels: ModelThinkingLevel[];
  temperatureOmitted?: 'model' | 'thinking';
  inheritedFrom?: string;
  addsToolsInPlace: boolean;
}

const emptyCompatSchema = Type.Object({});
type CompatObjectSchema = TSchema & { properties: Record<string, unknown> };

function compatSchemaForApi(api: string): CompatObjectSchema {
  const schema = Object.hasOwn(CompatSchemasByApi, api) ? CompatSchemasByApi[api as keyof typeof CompatSchemasByApi] : emptyCompatSchema;
  return schema as unknown as CompatObjectSchema;
}

/** Valid compat property names for a given API protocol. */
export function compatKeysForApi(api: string): string[] {
  return Object.keys(compatSchemaForApi(api).properties);
}

/** Return only compat entries accepted by the given API protocol (or undefined if empty). */
export function filterCompatForApi(api: string, compat: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!compat || typeof compat !== 'object' || Array.isArray(compat)) return undefined;
  const { properties } = compatSchemaForApi(api);
  let filtered: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(compat)) {
    if (Object.hasOwn(properties, key)) (filtered ??= {})[key] = value;
  }
  return filtered;
}

export function validateCompat(api: string, compat: unknown) {
  const schema = compatSchemaForApi(api);
  if (!Check(schema, compat) || Object.keys(compat as object).some(key => !Object.hasOwn(schema.properties, key))) {
    throw new Error('model.compat contains options incompatible with the selected model.api.');
  }
}

export { getSupportedThinkingLevels as supportedThinkingLevels } from '@earendil-works/pi-ai';

export function effectiveThinkingLevel(model: Model<Api>, requested: ModelThinkingLevel = 'off'): ModelThinkingLevel {
  return clampThinkingLevel(model, requested);
}

/** Initial Agent thinking level for a model, handling providers where `off` must clamp to a minimum level. */
export function initialThinkingLevel(model: Model<Api>, requested: ModelThinkingLevel = 'off'): ModelThinkingLevel {
  if (!model.reasoning) return requested;
  if (requested === 'off' && !(model.api === 'anthropic-messages' && model.thinkingLevelMap?.off === null)) return 'off';
  return clampThinkingLevel(model, requested);
}

/** Whether consecutive user turns should be merged on the wire for this model. */
export function shouldMergeConsecutiveUsers(config: ModelConfig, model: Model<Api>): boolean {
  if (config.mergeConsecutiveUsers !== undefined) return config.mergeConsecutiveUsers;
  return (model.compat as OpenAICompletionsCompat | undefined)?.requiresAssistantAfterToolResult === true || model.api === 'mistral-conversations';
}

/**
 * Whether this model strictly requires valid thought signatures on historical function calls
 * (Gemini 3+/4+ and Gemma 4 thinking models on Google's generateContent / Vertex APIs).
 */
export function requiresThoughtSignatures(model: Pick<Model<Api>, 'api' | 'id' | 'reasoning'>): boolean {
  if (!model.reasoning) return false;
  if (model.api !== 'google-generative-ai' && model.api !== 'google-vertex') return false;
  return isGemini3OrLaterById(model.id) || usesThinkingLevelById(model.id);
}

/** Whole-model inheritance and context policies, shared by the brains and management interfaces. */
export function modelUse<T extends ModelSystemConfig>(config: T, owner: ModelOwner) {
  const thinkingSource: ModelPath = owner === 'review' && config.review?.model ? 'review.model' : 'model';
  const thinking = thinkingSource === 'review.model' ? config.review!.model! : config.model;
  const limits = { ...config.limits, ...(owner === 'review' ? config.review?.limits : {}) };
  const compactionSource: ModelPath = config.compaction.model ? 'compaction.model' : thinkingSource;
  return {
    owner, thinking, thinkingSource, limits,
    compaction: config.compaction.model ?? thinking, compactionSource,
    compactionContextTokens: config.compaction.contextTokens ?? limits.contextTokens,
    compactionThinkingLevel: config.compaction.model?.thinkingLevel ?? 'off',
  };
}

export function modelBudget(model: Model<Api>, contextTokens: number, reserve: number, safety: number) {
  const window = Math.min(contextTokens, model.contextWindow);
  return { window, budget: window - reserve - safety };
}

function midConvoToolFlag(api: string) {
  if (api === 'anthropic-messages') return 'supportsMidConvoToolChanges';
  if (api === 'openai-responses') return 'supportsAdditionalTools';
  if (api === 'openai-completions') return 'supportsMidConvoToolAdditions';
}

/** The pair of flags tested by a gateway probe, not a claim that the gateway supports them. */
export function midConvoFlagsForApi(api: string): Record<string, boolean> | undefined {
  const flag = midConvoToolFlag(api);
  return flag && { supportsMidConvoSystemMessages: true, [flag]: true };
}

/**
 * Whether a tool can be declared to this model partway through a conversation without rewriting what came before it.
 * Pi's transports advertise this through compat flags, which its catalog sets for capable models and an operator sets
 * for a custom gateway that preserves mid-conversation tool additions.
 */
export function addsToolsInPlace(model: Model<Api>): boolean {
  if (model.api === GEMINI_INTERACTIONS) return true;
  const compat = model.compat as Record<string, unknown> | undefined;
  // Pi folds later system messages before rendering tool changes unless they can stay in place.
  if (compat?.supportsMidConvoSystemMessages !== true) return false;
  if (model.api === 'openai-responses' || model.api === 'azure-openai-responses' || model.api === 'openai-codex-responses') {
    return getResponsesToolSupport(compat as OpenAIResponsesCompat) !== 'none';
  }
  const flag = midConvoToolFlag(model.api);
  return flag !== undefined && compat[flag] === true;
}

const ALL_MEDIA_INLINE: Record<MediaModality, MediaCarriage> = { audio: 'inline', video: 'inline', pdf: 'inline' };
const ALL_MEDIA_NATIVE: Record<MediaModality, MediaCarriage> = { audio: 'native', video: 'native', pdf: 'native' };

/**
 * How each API's transport carries audio, video, and documents, per modality (ADR-0029).
 * Audited against `@earendil-works/pi-ai` 1.4.0:
 * - `google-generative-ai` and `google-vertex` emit `inlineData` with the block's own MIME type in both user and tool-result messages.
 * - `google-interactions` (our own transport) emits native `audio`, `video`, and `document` blocks.
 * - `anthropic-messages` only serializes `type: "image"` (no `type: "document"` block for PDFs) and drops non-image blocks in tool results.
 * - `openai-completions`, `openai-responses`, `azure-openai-responses`, `openai-codex-responses`, and `mistral-conversations` only serialize image blocks (no `input_audio` or `input_file` blocks) and drop non-image blocks in tool results.
 * - `bedrock-converse-stream` throws on non-image MIME types.
 * Only `(api, modality)` pairs whose transport delivers blocks cleanly on the wire are enabled here.
 */
const mediaCarriages: Partial<Record<string, Partial<Record<MediaModality, MediaCarriage>>>> = {
  'google-generative-ai': ALL_MEDIA_INLINE,
  'google-vertex': ALL_MEDIA_INLINE,
  [GEMINI_INTERACTIONS]: ALL_MEDIA_NATIVE,
};

/** APIs whose transport can deliver the given media modality on the wire. */
export function supportedMediaApis(modality: MediaModality): string[] {
  return Object.entries(mediaCarriages)
    .filter(([, table]) => table?.[modality] !== undefined)
    .map(([api]) => api);
}

/** How this model is handed one kind of media, or undefined when it reads a line of text in its place. */
export function mediaCarriage(model: Pick<Model<Api>, 'api' | 'input'>, modality: MediaModality): MediaCarriage | undefined {
  return (model.input as readonly string[]).includes(modality) ? mediaCarriages[model.api]?.[modality] : undefined;
}

/** A capability declared where no transport can deliver it would leave the model reading placeholders unannounced. */
export function validateMediaInput(model: Pick<Model<Api>, 'api' | 'input'>) {
  const unsupported = MEDIA_MODALITIES.filter(modality => (model.input as readonly string[]).includes(modality) && !mediaCarriages[model.api]?.[modality]);
  if (!unsupported.length) return;
  const sharedApis = Object.entries(mediaCarriages)
    .filter(([, table]) => unsupported.every(modality => table?.[modality] !== undefined))
    .map(([api]) => api);
  if (sharedApis.length) {
    throw new Error(`model.input ${unsupported.join(', ')} can be sent only through ${sharedApis.join(', ')}.`);
  }
  const details = unsupported.map(modality => {
    const apis = supportedMediaApis(modality);
    return `${modality} (${apis.length ? apis.join(', ') : 'none'})`;
  });
  throw new Error(`model.input ${unsupported.join(', ')} cannot be sent through ${model.api}; supported transports: ${details.join('; ')}.`);
}
function validateInput(input: unknown) {
  if (!Array.isArray(input) || !input.includes('text') || input.some(value => !(INPUT_MODALITIES as readonly unknown[]).includes(value))) throw new Error(`model.input must be an array of input capabilities containing text and optionally ${INPUT_MODALITIES.filter(value => value !== 'text').join(', ')}.`);
}

export function modelRoute(model: Model<Api>) { return JSON.stringify([model.provider, model.id, model.api, model.baseUrl]); }

/** Preserve field paths when the same model validator serves several independent configurations. */
export function atModelPath<T>(path: ModelPath, work: () => T): T {
  try { return work(); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${path}: ${message.replace(/\bmodel\./g, `${path}.`)}`);
  }
}

export function independentModelUses(config: ModelSystemConfig) {
  return Boolean(config.review?.model || Object.keys(config.review?.limits ?? {}).length || config.compaction.model || config.compaction.contextTokens !== undefined);
}

/** Configuration and its snapshots are portable. Authentication belongs in the credential store. */
export function rejectCredentialHeaders(headers: unknown) {
  if (!headers || typeof headers !== 'object') return;
  for (const name of Object.keys(headers)) {
    const key = name.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (/(?:authorization|apikey|token|secret|password|cookie|credential|subscriptionkey|accesskey|signature)$/.test(key)) {
      throw new Error('model.headers cannot contain authentication credentials. Use apiKeyEnv with the credentials file or environment.');
    }
  }
}

export function validateModelConfig(config: ModelConfig) {
  for (const field of ['id', 'provider', 'apiKeyEnv'] as const) if (typeof config[field] !== 'string' || !config[field].trim()) throw new Error(`model.${field} must not be empty.`);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.apiKeyEnv)) throw new Error('model.apiKeyEnv must be a credential name.');
  const account = piAccount(config.apiKeyEnv);
  if (account && (config.provider !== account.provider || config.api !== undefined || config.baseUrl !== undefined
    || config.headers !== undefined || config.input !== undefined || !builtinCatalog().getModel(account.provider, config.id))) {
    throw new Error(`${account.label} sign-in requires a built-in ${account.provider} model without endpoint, header or input overrides.`);
  }
  if (config.apiKeyEnv === LOCAL_NO_AUTH && config.api !== 'openai-completions') {
    throw new Error('Keyless models require a custom OpenAI-compatible chat completions endpoint.');
  }
  if (config.apiKeyEnv === GRANT || (config.apiKeyEnv === DEEPSEEK && (config.provider !== 'deepseek'
    || config.api !== undefined || (config.baseUrl !== undefined && config.baseUrl !== API)
    || !builtinCatalog().getModel('deepseek', config.id)))) {
    throw new Error('DeepSeek account login requires a built-in DeepSeek model at https://api.deepseek.com.');
  }
  if (config.apiKeyEnv === CHATGPT && (config.provider !== 'openai' || (config.api && config.api !== 'openai-responses')
    || (config.baseUrl !== undefined && config.baseUrl !== RESOURCE))) {
    throw new Error('ChatGPT requires openai, openai-responses and https://api.openai.com/v1.');
  }
  if (config.baseUrl !== undefined) {
    if (typeof config.baseUrl !== 'string' || !config.baseUrl.trim()) throw new Error('model.baseUrl must be a valid HTTP/HTTPS URL.');
    let url: URL;
    try { url = new URL(config.baseUrl); } catch { throw new Error('model.baseUrl must be a valid HTTP/HTTPS URL.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('model.baseUrl must be an HTTP/HTTPS URL without credentials, query parameters, or a fragment.');
  }
  if (config.baseModel !== undefined && (typeof config.baseModel !== 'string' || !config.baseModel.trim())) throw new Error('model.baseModel must be a non-empty catalog model ID.');
  if (config.thinkingLevel !== undefined && !MODEL_THINKING_LEVELS.includes(config.thinkingLevel)) throw new Error(`model.thinkingLevel must be one of ${MODEL_THINKING_LEVELS.join(', ')}.`);
  if (config.thinkingLevelMap !== undefined) {
    if (!config.thinkingLevelMap || typeof config.thinkingLevelMap !== 'object' || Array.isArray(config.thinkingLevelMap)) throw new Error('model.thinkingLevelMap must be an object.');
    for (const [key, value] of Object.entries(config.thinkingLevelMap)) {
      if (!MODEL_THINKING_LEVELS.includes(key as ModelThinkingLevel)) throw new Error(`model.thinkingLevelMap contains unknown level "${key}".`);
      if (value !== null && typeof value !== 'string') throw new Error(`model.thinkingLevelMap.${key} must be a string or null.`);
    }
  }
  if (config.thinkingBudgets !== undefined) {
    if (!config.thinkingBudgets || typeof config.thinkingBudgets !== 'object' || Array.isArray(config.thinkingBudgets)) throw new Error('model.thinkingBudgets must be an object.');
    for (const [key, value] of Object.entries(config.thinkingBudgets)) {
      if (!Object.hasOwn(DEFAULT_THINKING_BUDGETS, key)) throw new Error(`model.thinkingBudgets contains unknown level "${key}".`);
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`model.thinkingBudgets.${key} must be a positive integer.`);
    }
  }
  if (config.cacheRetention !== undefined && !CACHE_RETENTIONS.includes(config.cacheRetention)) throw new Error(`model.cacheRetention must be one of ${CACHE_RETENTIONS.join(', ')}.`);
  if (config.headers !== undefined) {
    rejectCredentialHeaders(config.headers);
    if (!config.headers || typeof config.headers !== 'object' || Array.isArray(config.headers) || Object.entries(config.headers).some(([key, value]) => !key.trim() || typeof value !== 'string')) {
      throw new Error('model.headers must map non-empty header names to strings.');
    }
  }
  if (config.samplingParams !== undefined && (!config.samplingParams || typeof config.samplingParams !== 'object' || Array.isArray(config.samplingParams))) {
    throw new Error('model.samplingParams must be an object.');
  }
  if (config.apiKeyEnv === CHATGPT && config.samplingParams && Object.keys(config.samplingParams).length) {
    throw new Error('Remove model.samplingParams for ChatGPT subscription requests.');
  }
  if (config.maxRetries !== undefined && (!Number.isSafeInteger(config.maxRetries) || config.maxRetries < 0 || config.maxRetries > 10)) {
    throw new Error('model.maxRetries must be an integer between 0 and 10.');
  }
  if (config.maxRetryDelayMs !== undefined && (!Number.isSafeInteger(config.maxRetryDelayMs) || config.maxRetryDelayMs < 0 || config.maxRetryDelayMs > 600_000)) {
    throw new Error('model.maxRetryDelayMs must be an integer between 0 and 600000.');
  }
  if (config.deferredTools !== undefined && !deferredToolsModes.includes(config.deferredTools)) {
    throw new Error(`model.deferredTools must be one of ${deferredToolsModes.join(', ')}.`);
  }
  if (config.mergeConsecutiveUsers !== undefined && typeof config.mergeConsecutiveUsers !== 'boolean') {
    throw new Error('model.mergeConsecutiveUsers must be a boolean.');
  }

  if (config.api === undefined) {
    if (['contextWindow', 'maxTokens', 'reasoning'].some(key => config[key as keyof ModelConfig] !== undefined)) {
      throw new Error('Custom model capabilities require model.api.');
    }
    if (config.input !== undefined) validateInput(config.input);
    if (config.compat !== undefined) {
      const builtin = builtinCatalog().getModel(config.provider, config.id);
      if (!builtin) throw new Error('Custom model capabilities require model.api.');
      validateCompat(builtin.api, config.compat);
    }
    return;
  }
  if (!customApis.includes(config.api)) throw new Error(`model.api must be one of ${customApis.join(', ')}.`);
  if (!config.baseUrl) throw new Error('A custom model requires model.baseUrl.');
  validateInput(config.input);
  for (const key of ['contextWindow', 'maxTokens'] as const) if (!Number.isSafeInteger(config[key]) || config[key]! <= 0) throw new Error(`The custom model field model.${key} must be a positive integer.`);
  if (config.maxTokens! > config.contextWindow!) throw new Error('model.maxTokens cannot exceed model.contextWindow.');
  if (config.reasoning !== undefined && typeof config.reasoning !== 'boolean') throw new Error('model.reasoning must be a boolean.');
  if (config.compat !== undefined) validateCompat(config.api, config.compat);
}
