import { callTimer, waitFor } from './async.js';
import { ui } from './ui-language.js';
import { DEEPSEEK } from './deepseek-store.js';
import { streamDeepSeek } from './deepseek-stream.js';
import { CHATGPT } from './oauth-store.js';
import { piAccount, piRequest } from './pi-login.js';
import type { SubscriptionOptions } from './subscription.js';
import { streamSubscription } from './subscription-responses.js';
import { environmentCredential, type CredentialReader } from './credentials.js';
import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  envApiKeyAuth,
  type AnthropicMessagesCompat,
  type AssistantMessage,
  type Model,
  type Models,
  type ModelsSimpleStreamOptions,
  type ProviderStreams,
} from '@earendil-works/pi-ai';
import { MIN_ANSWER_TOKENS } from '@earendil-works/pi-ai/api/simple-options';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { googleGenerativeAIApi } from '@earendil-works/pi-ai/api/google-generative-ai.lazy';
import { GEMINI_INTERACTIONS, geminiInteractionsApi } from './gemini-interactions.js';
import { builtinCatalog, resolveModel } from './model-catalog.js';
import { initialThinkingLevel, LOCAL_NO_AUTH, mediaCarriage, type CustomApi, type ModelConfig } from './model-config.js';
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

const apiFactories: Record<CustomApi, () => ProviderStreams> = {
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

export const DEFAULT_MODEL_IDLE_TIMEOUT_MS = 120_000;
type ModelStream = Models['streamSimple'];

/** One idle clock spans the whole provider request, including Pi's retry backoff and subscription authentication.
 * Watch bytes before SSE parsing so even a partial event or a keepalive counts as progress. */
function withIdleTimeout(send: ModelStream, ms: number | null = DEFAULT_MODEL_IDLE_TIMEOUT_MS): ModelStream {
  if (ms === null) return send;
  return (model, context, options) => {
    const output = createAssistantMessageEventStream();
    const timestamp = Date.now();
    const controller = new AbortController();
    const signal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    let usage: AssistantMessage['usage'] | undefined;
    const timer = callTimer(ms, () => {
      // A timeout is a network error for the caller, while the transport must see cancellation to stop retrying.
      const reason = signal.aborted ? 'aborted' : 'error';
      controller.abort();
      output.push({ type: 'error', reason, error: {
        role: 'assistant', provider: model.provider, model: model.id, api: model.api, timestamp, content: [],
        usage: usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: reason, rawStopReason: reason === 'error' ? 'model_idle_timeout' : undefined,
        errorMessage: reason === 'aborted' ? ui('Model request cancelled.', '已取消模型请求。') : ui(
          `The model stopped sending data. The request timed out after ${ms} ms without data.`,
          `模型已连续 ${ms} 毫秒没有发来数据，等待超时（network timeout）。`,
        ),
      } });
      output.end();
    });
    const request = options?.fetch ?? fetch;
    const watched: typeof fetch = async (input, init) => {
      const upstream = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      // Some SDKs detach their own controller once headers arrive. Keep ours on the live body as well.
      const within = upstream ? AbortSignal.any([signal, upstream]) : signal;
      within.throwIfAborted();
      const response = await waitFor(request(input, { ...init, signal: within }), within);
      if (!response.body || !response.ok) return response;
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, sink) {
          if (chunk.byteLength) timer.refresh();
          sink.enqueue(chunk);
        },
      }), { signal: within });
      return new Response(body, response);
    };
    try {
      const source = send(model, context, { ...options, signal, fetch: watched });
      void (async () => {
        try {
          for await (const event of source) {
            if (controller.signal.aborted) break;
            if ('partial' in event) {
              usage = event.partial.usage;
              // Non-HTTP transports can deliver model events without going through fetch.
              if (event.type !== 'start') timer.refresh();
            }
            output.push(event);
          }
        } finally { timer.stop(); output.end(); }
      })();
      return output;
    } catch (error) { timer.stop(); throw error; }
  };
}

function requestOverrides<T extends object>(configured?: T, supplied?: T): T | undefined {
  if (!configured || configured === supplied) return supplied;
  return supplied ? { ...configured, ...supplied } : configured;
}

export function createModelBackend(config: ModelConfig, credential: CredentialReader = environmentCredential, resolveOptions?: { requireVision?: boolean; modelIdleTimeoutMs?: number | null } & SubscriptionOptions) {
  const model = resolveModel(config, resolveOptions);
  const { apiKeyEnv } = config;
  const deepSeek = apiKeyEnv === DEEPSEEK;
  const oauth = apiKeyEnv === CHATGPT;
  const keyless = apiKeyEnv === LOCAL_NO_AUTH;
  const account = piAccount(apiKeyEnv);
  const api = deepSeek ? 'anthropic-messages' : config.api;
  // Pi OAuth constructs a generation-bound registry per request. Other backends own only their selected provider.
  const models = account ? undefined : createModels();
  if (models) models.setProvider(api ? createProvider({
    id: config.provider, baseUrl: model.baseUrl, models: [model],
    // The request supplies the key. Never let a custom provider fall back to ambient credentials.
    auth: { apiKey: envApiKeyAuth(apiKeyEnv, []) },
    api: apiFactories[api](),
  }) : builtinCatalog().getProvider(model.provider)!);
  // Pi selects ChatGPT request shaping from a non-sk key. Only the pinned fetch sends a real bearer.
  const transportKey = deepSeek ? 'deepseek-oauth' : oauth ? 'chatgpt-oauth' : keyless ? 'unused' : undefined;
  const stream: ModelStream = (target, context, options?: ModelsSimpleStreamOptions & SubscriptionOptions) => {
    const apiKey = account ? undefined : transportKey ?? options?.apiKey ?? credential(apiKeyEnv);
    if (!account && !apiKey) throw new Error(`Missing credential ${apiKeyEnv}.`);
    // Some adapters add a reasoning budget to maxTokens. Keep reasoning inside the caller's total reserve.
    const capped = options?.maxTokens !== undefined && options.maxTokens < target.maxTokens ? { ...target, maxTokens: options.maxTokens } : target;
    const level = target.reasoning ? initialThinkingLevel(target, options?.reasoning) : 'off';
    if (target.api === 'anthropic-messages' && level !== 'off' && (target.compat as AnthropicMessagesCompat | undefined)?.forceAdaptiveThinking !== true && capped.maxTokens <= MIN_ANSWER_TOKENS) {
      throw new Error(`Anthropic budget-based reasoning needs more than ${MIN_ANSWER_TOKENS} output tokens; increase the output reserve or summary limit, or turn reasoning off.`);
    }
    // Models merges model and request headers. Explicit sampling overrides must also win over per-level defaults.
    const request: ModelsSimpleStreamOptions & SubscriptionOptions = {
      ...options, apiKey,
      reasoning: level === 'off' ? undefined : level,
      cacheRetention: options?.cacheRetention ?? config.cacheRetention ?? 'short',
      maxRetries: options?.maxRetries ?? config.maxRetries ?? 2,
      maxRetryDelayMs: options?.maxRetryDelayMs ?? config.maxRetryDelayMs ?? 60_000,
      samplingParams: requestOverrides(config.samplingParams, options?.samplingParams),
      thinkingBudgets: requestOverrides(config.thinkingBudgets, options?.thinkingBudgets),
    };
    if (keyless) request.fetch = keylessFetch(options?.fetch);
    // Only OpenAI-compatible adapters merge samplingParams into the body. Let others enforce their thinking restrictions.
    const temperature = request.samplingParams?.temperature;
    if (!oauth && !deepSeek && typeof temperature === 'number') request.temperature ??= temperature;
    if (!oauth && !deepSeek && models) return models.streamSimple(capped, context, request);
    if (target.provider !== model.provider || target.api !== model.api || target.baseUrl !== model.baseUrl || target.id !== model.id) {
      if (account) throw new Error(`${account.label} requires the configured subscription model.`);
      if (deepSeek) throw new Error('DeepSeek requires the configured Messages model.');
      throw new Error('ChatGPT requires the configured OpenAI Responses model.');
    }
    if (!models) {
      const { piSession, ...piOptions } = request;
      const { models: signedIn, send } = piRequest(credential, account!, model.id, resolveOptions?.piSession ?? piSession, options?.fetch);
      piOptions.fetch = send;
      return signedIn.streamSimple(capped, context, piOptions);
    }
    const { subscriptionSession, deepSeekGeneration, onDeepSeekDispatch, onSubscriptionRefused, nativeCompaction, ...piOptions } = request;
    const start = (safe: ModelsSimpleStreamOptions) => models.streamSimple(capped, context, safe);
    if (deepSeek) return streamDeepSeek(credential, model, resolveOptions?.deepSeekGeneration ?? deepSeekGeneration, piOptions, start, onDeepSeekDispatch);
    return streamSubscription(credential, model.id, resolveOptions?.subscriptionSession ?? subscriptionSession, piOptions, start, onSubscriptionRefused, nativeCompaction);
  };
  return { model, stream: withIdleTimeout(stream, resolveOptions?.modelIdleTimeoutMs) };
}
