import {
  calculateCost, createAssistantMessageEventStream, type Api, type AssistantMessageEventStream, type Model, type ModelsSimpleStreamOptions, type Usage,
} from '@earendil-works/pi-ai';
import type { CredentialReader } from './credentials.js';
import type { SubscriptionSession } from './oauth-openai.js';
import { CONTENT_FILTERED, subscriptionDiagnostic, subscriptionHttpError, type FailedUsage } from './oauth-response.js';
import { bindSubscription, type CompactionExchange } from './subscription.js';

// Validate the serialized request, after Pi's compat, sampling and onPayload transforms.
const fields = new Set(['model', 'input', 'store', 'stream', 'reasoning', 'include', 'instructions', 'prompt_cache_key', 'tool_choice', 'tools']);
const invalidPayload = 'Unsupported ChatGPT Responses payload. Remove extra parameters and use text, images and local tools.';
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function localTools(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.every(tool => record(tool) && (tool.type === 'function' || tool.type === 'custom'));
}

function payload(body: BodyInit | null | undefined, model: string, native?: CompactionExchange) {
  if (typeof body !== 'string') throw new Error(invalidPayload);
  const data: unknown = JSON.parse(body);
  let changed = false;
  if (!record(data) || data.model !== model || data.stream !== true || data.store !== false
    || !Array.isArray(data.input) || Object.keys(data).some(key => !fields.has(key))) throw new Error(invalidPayload);
  // Non-reasoning Pi models use system roles and a flat tools array. The subscription
  // route expects developer messages and declarations carried in additional_tools.
  for (const item of data.input) {
    if (!record(item) || (item.type === 'additional_tools' && !localTools(item.tools))
      || ['tool_search_call', 'tool_search_output', 'configuration_update', 'compaction', 'compaction_trigger'].includes(String(item.type))) throw new Error(invalidPayload);
    if (item.role === 'system') { item.role = 'developer'; changed = true; }
    if (Array.isArray(item.content) && item.content.some(part => record(part) &&
      (part.type === 'input_audio' || part.type === 'input_video'))) throw new Error(invalidPayload);
  }
  if (data.tools !== undefined) {
    if (!localTools(data.tools)) throw new Error(invalidPayload);
    if (data.tools.length) data.input.unshift({ type: 'additional_tools', role: 'developer', tools: data.tools });
    delete data.tools;
    changed = true;
  }
  // A checkpoint goes before the fresh tool declarations; a trigger must be last.
  if (native?.previous) {
    const { id, encrypted_content } = native.previous;
    data.input.unshift({ type: 'compaction', encrypted_content, ...(id && { id }) });
    changed = true;
  }
  const triggerIndex = native?.trigger ? data.input.push({ type: 'compaction_trigger' }) - 1 : undefined;
  return { body: changed || native?.trigger ? JSON.stringify(data) : body, triggerIndex };
}

// Pi finalizes usage for completed and incomplete events, but throws before doing
// so on response.failed. Keep only reported counts, never error text or raw data.
function failedUsage(model: Model<Api>, raw: FailedUsage): Usage | undefined {
  if (!raw) return;
  const { input_tokens: input, output_tokens: output } = raw;
  const { cached_tokens: cacheRead, cache_write_tokens: cacheWrite } = raw.input_tokens_details;
  const reasoning = raw.output_tokens_details?.reasoning_tokens;
  const usage: Usage = {
    input: input - cacheRead - cacheWrite, output, cacheRead, cacheWrite, totalTokens: input + output,
    reasoning,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  calculateCost(model, usage);
  return usage;
}

/** Pi treats a max-output incomplete response as a recoverable length stop. Only
 * response.completed may commit a subscription result or dispatch tools. */
export function streamSubscription(
  credential: CredentialReader, model: string, bound: SubscriptionSession | undefined, options: ModelsSimpleStreamOptions,
  start: (options: ModelsSimpleStreamOptions) => AssistantMessageEventStream,
  onRefused?: (code: string) => void,
  native?: CompactionExchange,
) {
  const session = bindSubscription(credential, bound);
  let requestId: string | null = null;
  const send = session.fetch(options.fetch);
  let completed = false;
  let failedCounts: Usage | undefined;
  let failure: string | undefined;
  let refusal: string | undefined;
  let triggerIndex: number | undefined;
  const rejectItem = (error: { compactionRejected?: unknown; itemIndex?: unknown; code?: unknown }) => {
    if (!native) return;
    const attributed = error.itemIndex !== undefined && (error.itemIndex === triggerIndex || (native.previous && error.itemIndex === 0));
    if ((error.compactionRejected === true && (attributed || error.itemIndex === undefined))
      || (attributed && error.code === 'subscription_sharing_unsupported_capability')) {
      native.rejected = native.previous && (error.itemIndex === 0 || !native.trigger) ? 'item' : 'trigger';
    }
  };
  const source = start({
    ...options,
    maxRetries: 0,
    fetch: async (input, init) => {
      let body: string;
      try {
        ({ body, triggerIndex } = payload(init?.body, model, native));
      }
      catch { failure = invalidPayload; throw new Error(invalidPayload); }
      const response = await send(input, { ...init, body });
      requestId = response.headers.get('x-request-id');
      if (!response.ok) {
        const error = await subscriptionHttpError(response.clone());
        if (response.status === 400 || response.status === 422) rejectItem(error);
        failure = error.message;
        if (response.status === 400 || response.status === 403) refusal = error.code;
      }
      return response;
    },
    onProviderStreamEvent: async (event, target) => {
      if (record(event)) {
        const result = record(event.response) ? event.response : undefined;
        if (event.type === 'response.completed') {
          completed = result?.status === 'completed';
          if (native?.trigger && completed && Array.isArray(result?.output) && result.output.length === 1) {
            const item = result.output[0];
            if (record(item) && item.type === 'compaction' && typeof item.encrypted_content === 'string' && item.encrypted_content.trim()) {
              native.result = { type: 'compaction', encrypted_content: item.encrypted_content,
                ...(typeof item.id === 'string' ? { id: item.id } : {}) };
            }
          }
        }
        if (event.type === 'response.incomplete') {
          failure = record(result?.incomplete_details) && result.incomplete_details.reason === 'content_filter'
            ? CONTENT_FILTERED : 'ChatGPT returned an incomplete response.';
        }
        if (event.type === 'response.failed' || event.type === 'error') {
          failedCounts = failedUsage(target, result?.usage as FailedUsage);
          const error = record(result?.error) ? result.error : event;
          rejectItem(error);
          refusal = typeof error.code === 'string' ? error.code : undefined;
          failure = typeof error.message === 'string' ? subscriptionDiagnostic({
            message: error.message, code: typeof error.code === 'string' ? error.code : undefined,
            param: typeof error.param === 'string' ? error.param : undefined,
          }, requestId) : 'ChatGPT response failed.';
        }
      }
      await options.onProviderStreamEvent?.(event, target);
    },
  });
  const output = createAssistantMessageEventStream();
  void (async () => {
    for await (const event of source) {
      if (event.type !== 'done' && event.type !== 'error') {
        output.push(event);
        continue;
      }
      try { await session.wait(options.signal); }
      catch { refusal = undefined; failure ??= 'ChatGPT session changed. Start a new request.'; }
      if (!native?.rejected && (refusal === 'subscription_sharing_user_not_eligible' || refusal === 'subscription_sharing_unsupported_capability')) {
        onRefused?.(refusal);
      }
      if (event.type === 'done' && completed && !failure) output.push(event);
      else {
        // Upstream messages can echo credentials. Only expose fixed local diagnostics.
        const message = event.type === 'done' ? event.message : event.error;
        const reason = options.signal?.aborted || message.stopReason === 'aborted' ? 'aborted' : 'error';
        output.push({ type: 'error', reason, error: {
          role: 'assistant', api: message.api, model: message.model, provider: message.provider, timestamp: message.timestamp,
          usage: failedCounts ?? message.usage, content: [], stopReason: reason,
          errorMessage: failure ?? (reason === 'aborted' ? 'ChatGPT request cancelled.' : 'ChatGPT stream ended without response.completed.'),
        } });
      }
    }
    output.end();
  })();
  return output;
}
