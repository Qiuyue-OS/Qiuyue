import { DEEPSEEK } from './deepseek-store.js';
import { streamDeepSeek } from './deepseek-stream.js';
import { CHATGPT } from './oauth-store.js';
import type { SubscriptionOptions } from './subscription.js';
import { streamSubscription } from './subscription-responses.js';
import { environmentCredential, type CredentialReader } from './credentials.js';
import {
  clampThinkingLevel,
  createModels,
  createProvider,
  type AnthropicMessagesCompat,
  type Model,
  type ModelsSimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { googleGenerativeAIApi } from '@earendil-works/pi-ai/api/google-generative-ai.lazy';
import { GEMINI_INTERACTIONS, geminiInteractionsApi } from './gemini-interactions.js';
import type { CustomApi, ModelConfig } from './model-config.js';
import { resolveModel } from './model-catalog.js';
import { LOCAL_NO_AUTH, mediaCarriage } from './model-config.js';
import { outboundMessages } from './media.js';

export {
  addsToolsInPlace,
  atModelPath,
  compatKeysForApi,
  effectiveThinkingLevel,
  filterCompatForApi,
  independentModelUses,
  initialThinkingLevel,
  mediaCarriage,
  modelBudget,
  modelRoute,
  modelUse,
  requiresThoughtSignatures,
  shouldMergeConsecutiveUsers,
  supportedThinkingLevels,
  validateModelConfig,
  type CustomApi,
  type DeferredToolsMode,
  type ModelConfig,
  type ModelOwner,
  type ModelPath,
  type ModelSystemConfig,
  type ModelUseSummary,
} from './model-config.js';

export {
  findCatalogTemplate,
  loadsToolsOnDemand,
  modelReadiness,
  resolveModel,
  resolveModelWithInfo,
  type ResolvedModelInfo,
} from './model-catalog.js';

const apiFactories: Record<CustomApi, () => ReturnType<typeof openAICompletionsApi>> = {
  'openai-completions': openAICompletionsApi,
  'openai-responses': openAIResponsesApi,
  'anthropic-messages': anthropicMessagesApi,
  'google-generative-ai': googleGenerativeAIApi,
  [GEMINI_INTERACTIONS]: geminiInteractionsApi,
};

/** Attach the tool-loader name for transports that require it (such as Gemini Interactions API, ADR-0023). */
export function withToolLoader<S extends (target: Model<any>, context: any, options?: any) => any>(send: S, toolLoader?: string): S {
  if (!toolLoader) return send;
  return ((target, context, options) => target.api === GEMINI_INTERACTIONS
    ? send(target, context, { ...options, toolLoader })
    : send(target, context, options)) as S;
}

/**
 * Hand each model the media it takes in the way its transport carries it, and a line of text for the rest (ADR-0029).
 * Every model call of a thinking process goes through this, so a working context that holds media can be sent to the
 * thinking model and to one that only summarizes it.
 */
export function withMedia<S extends (target: Model<any>, context: any, options?: any) => any>(send: S): S {
  return ((target, context, options) => {
    const messages = outboundMessages(context.messages, modality => mediaCarriage(target, modality));
    return send(target, messages === context.messages ? context : { ...context, messages }, options);
  }) as S;
}

// Pi's OpenAI adapter requires a nonempty API key even for an unauthenticated server.
// Remove the adapter's placeholder before sending the request over the wire.
function keylessFetch(request: typeof fetch = fetch): typeof fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.delete('authorization');
    return request(input, { ...init, headers, redirect: 'error' });
  };
}

export function createModelBackend(config: ModelConfig, credential: CredentialReader = environmentCredential, resolveOptions?: { requireVision?: boolean } & SubscriptionOptions) {
  const model = resolveModel(config, resolveOptions);
  const deepSeek = config.apiKeyEnv === DEEPSEEK;
  const api = deepSeek ? 'anthropic-messages' : config.api;
  const models = api ? createModels() : builtinModels();
  if (api) models.setProvider(createProvider({
    id: config.provider, baseUrl: model.baseUrl, models: [model],
    auth: { apiKey: { name: config.apiKeyEnv, async resolve({ credential: supplied }) { const apiKey = supplied?.key ?? credential(config.apiKeyEnv); return apiKey ? { auth: { apiKey } } : undefined; } } },
    api: apiFactories[api](),
  }));
  const defaultRetries = config.maxRetries ?? 2;
  const defaultRetryDelayMs = config.maxRetryDelayMs ?? 60_000;
  const defaultCacheRetention = config.cacheRetention ?? 'short';
  const stream: typeof models.streamSimple = (target, context, options?: ModelsSimpleStreamOptions & SubscriptionOptions) => {
    // Pi selects ChatGPT request shaping from a non-sk key. Only the pinned fetch sends a real bearer.
    const oauth = config.apiKeyEnv === CHATGPT;
    const keyless = config.apiKeyEnv === LOCAL_NO_AUTH;
    const apiKey = deepSeek ? 'deepseek-oauth' : oauth ? 'chatgpt-oauth' : keyless ? 'unused' : options?.apiKey ?? credential(config.apiKeyEnv);
    if (!apiKey) throw new Error(`Missing credential ${config.apiKeyEnv}.`);
    // Some adapters add a reasoning budget to maxTokens. Keep reasoning inside the caller's total reserve.
    const capped = options?.maxTokens === undefined ? target : { ...target, maxTokens: Math.min(options.maxTokens, target.maxTokens) };
    let reasoning = options?.reasoning;
    if (reasoning !== undefined) {
      const clamped = clampThinkingLevel(capped, reasoning);
      reasoning = clamped === 'off' ? undefined : clamped;
    } else if (capped.api === 'anthropic-messages' && capped.reasoning && capped.thinkingLevelMap?.off === null) {
      const clamped = clampThinkingLevel(capped, 'off');
      if (clamped !== 'off') reasoning = clamped;
    }
    if (capped.api === 'anthropic-messages' && reasoning && (capped.compat as AnthropicMessagesCompat | undefined)?.forceAdaptiveThinking !== true && capped.maxTokens <= 1024) {
      throw new Error('Anthropic budget-based reasoning needs more than 1024 output tokens; increase the output reserve or summary limit, or turn reasoning off.');
    }
    const headers = config.headers || options?.headers ? { ...(config.headers ?? {}), ...(options?.headers ?? {}) } : undefined;
    const samplingParams = config.samplingParams || options?.samplingParams ? { ...(config.samplingParams ?? {}), ...(options?.samplingParams ?? {}) } : undefined;
    const thinkingBudgets = config.thinkingBudgets || options?.thinkingBudgets ? { ...(config.thinkingBudgets ?? {}), ...(options?.thinkingBudgets ?? {}) } : undefined;
    const request = {
      ...options,
      ...(keyless ? { fetch: keylessFetch(options?.fetch) } : {}),
      apiKey,
      reasoning,
      cacheRetention: options?.cacheRetention ?? defaultCacheRetention,
      maxRetries: options?.maxRetries ?? defaultRetries,
      maxRetryDelayMs: options?.maxRetryDelayMs ?? defaultRetryDelayMs,
      ...(headers ? { headers } : {}),
      ...(samplingParams ? { samplingParams } : {}),
      ...(thinkingBudgets ? { thinkingBudgets } : {}),
    };
    if (!oauth && !deepSeek) return models.streamSimple(capped, context, request);
    if (target.provider !== model.provider || target.api !== model.api || target.baseUrl !== model.baseUrl || target.id !== model.id) {
      if (deepSeek) throw new Error('DeepSeek requires the configured Messages model.');
      throw new Error('ChatGPT requires the configured OpenAI Responses model.');
    }
    const { subscriptionSession, deepSeekGeneration, onDeepSeekDispatch, onSubscriptionRefused, nativeCompaction, ...piOptions } = request;
    if (deepSeek) return streamDeepSeek(credential, model, resolveOptions?.deepSeekGeneration ?? deepSeekGeneration, piOptions,
      safe => models.streamSimple(capped, context, safe), onDeepSeekDispatch);
    return streamSubscription(credential, model.id, resolveOptions?.subscriptionSession ?? subscriptionSession, piOptions,
      safe => models.streamSimple(capped, context, safe), onSubscriptionRefused, nativeCompaction);
  };
  return { model, stream };
}
