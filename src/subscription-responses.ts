import {
  calculateCost, createAssistantMessageEventStream, type Api, type AssistantMessageEventStream, type Model, type ModelsSimpleStreamOptions, type Usage,
} from '@earendil-works/pi-ai';
import type { CredentialReader } from './credentials.js';
import { REAUTH } from './oauth-store.js';
import { USAGE_URL } from './oauth-openai.js';
import { bindSubscription } from './subscription.js';

// Validate the serialized request, after Pi's compat, sampling and onPayload transforms.
const fields = new Set(['model', 'input', 'store', 'stream', 'reasoning', 'include', 'instructions', 'prompt_cache_key', 'tool_choice', 'tools']);
const invalidPayload = 'Unsupported ChatGPT Responses payload. Remove extra parameters and use text, images and local tools.';
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function localTools(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.every(tool => record(tool) && (tool.type === 'function' || tool.type === 'custom'));
}

function payload(body: BodyInit | null | undefined, model: string) {
  const data: unknown = typeof body === 'string' ? JSON.parse(body) : undefined;
  if (!record(data) || data.model !== model || data.stream !== true || data.store !== false
    || !Array.isArray(data.input) || Object.keys(data).some(key => !fields.has(key))) throw new Error(invalidPayload);
  // Non-reasoning Pi models use system roles and a flat tools array. The subscription
  // route expects developer messages and declarations carried in additional_tools.
  for (const item of data.input) {
    if (!record(item) || (item.type === 'additional_tools' && !localTools(item.tools))
      || ['tool_search_call', 'tool_search_output', 'configuration_update'].includes(String(item.type))) throw new Error(invalidPayload);
    if (item.role === 'system') item.role = 'developer';
    if (Array.isArray(item.content) && item.content.some(part => record(part) &&
      (part.type === 'input_audio' || part.type === 'input_video'))) throw new Error(invalidPayload);
  }
  if (data.tools !== undefined) {
    if (!localTools(data.tools)) throw new Error(invalidPayload);
    if (data.tools.length) data.input.unshift({ type: 'additional_tools', role: 'developer', tools: data.tools });
    delete data.tools;
  }
  return JSON.stringify(data);
}

// Pi finalizes usage for completed and incomplete events, but throws before doing
// so on response.failed. Keep only reported counts, never error text or raw data.
function failedUsage(model: Model<Api>, raw: unknown): Usage | undefined {
  if (!record(raw)) return;
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  const { input_tokens: input, output_tokens: output } = raw;
  const details = record(raw.input_tokens_details) ? raw.input_tokens_details : {};
  const cacheRead = details.cached_tokens ?? 0;
  const cacheWrite = details.cache_write_tokens ?? 0;
  if (!count(input) || !count(output) || !count(cacheRead) || !count(cacheWrite) || cacheRead + cacheWrite > input) return;
  const reasoning = record(raw.output_tokens_details) ? raw.output_tokens_details.reasoning_tokens : undefined;
  const usage: Usage = {
    input: input - cacheRead - cacheWrite, output, cacheRead, cacheWrite, totalTokens: input + output,
    ...(count(reasoning) && reasoning <= output ? { reasoning } : {}),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  calculateCost(model, usage);
  return usage;
}

const usageLimit = `ChatGPT usage limit reached. See ${USAGE_URL}`;
const temporary = 'ChatGPT usage is temporarily unavailable. Try again later.';

/** Pi treats a max-output incomplete response as a recoverable length stop. Only
 * response.completed may commit a subscription result or dispatch tools. */
export function streamSubscription(
  credential: CredentialReader, model: string, options: ModelsSimpleStreamOptions,
  start: (options: ModelsSimpleStreamOptions) => AssistantMessageEventStream,
) {
  const session = bindSubscription(credential);
  const send = session.fetch(options.fetch);
  let completed = false;
  let failedCounts: Usage | undefined;
  let failure: string | undefined;
  const source = start({
    ...options,
    maxRetries: 0,
    fetch: async (input, init) => {
      let body: string;
      try { body = payload(init?.body, model); }
      catch { failure = invalidPayload; throw new Error(invalidPayload); }
      const response = await send(input, { ...init, body });
      if (response.status === 401) failure = REAUTH;
      else if (response.status === 429 && session.quotaExceeded()) failure = usageLimit;
      else if (response.status === 429 || response.status === 503) {
        session.backoff(false);
        failure = response.status === 429 ? 'ChatGPT rate limited this request (HTTP 429). Try again later.' : temporary;
      } else if (!response.ok) failure = `ChatGPT request failed (HTTP ${response.status}). Check model access and request settings.`;
      return response;
    },
    onProviderStreamEvent: async (event, target) => {
      if (record(event)) {
        const result = record(event.response) ? event.response : undefined;
        if (event.type === 'response.completed') completed = result?.status === 'completed';
        if (event.type === 'response.incomplete') failure = 'ChatGPT returned an incomplete response.';
        if (event.type === 'response.failed' || event.type === 'error') {
          failedCounts = failedUsage(target, result?.usage);
          const code = record(result?.error) ? result.error.code : event.code;
          if (code === 'subscription_sharing_usage_limit_exceeded' || code === 'subscription_sharing_workplace_individual_usage_limit_exceeded') {
            failure = usageLimit;
            session.backoff(true);
          } else if (code === 'subscription_sharing_usage_unavailable') {
            failure = temporary;
            session.backoff(false);
          } else failure = 'ChatGPT response failed.';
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
      try { session.check(); } catch { failure = 'ChatGPT session changed. Start a new request.'; }
      if (event.type === 'done' && completed && !failure) output.push(event);
      else {
        // Upstream messages can echo credentials. Only expose fixed local diagnostics.
        const message = event.type === 'done' ? event.message : event.error;
        const reason = message.stopReason === 'aborted' ? 'aborted' : 'error';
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
