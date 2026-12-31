import { contentRefusal } from './failure-policy.js';

/** Never forward provider prose, arbitrary fields, headers or parser errors to the SDK. */
export const CONTENT_FILTERED = 'content_filter: ChatGPT refused this content.';
export const USAGE_URL = 'https://chatgpt.com/settings/usage';
const limits = new Set(['subscription_sharing_usage_limit_exceeded', 'subscription_sharing_workplace_individual_usage_limit_exceeded']);
const codes = new Set([...limits, 'rate_limit_exceeded', 'subscription_sharing_usage_unavailable',
  'subscription_sharing_user_unavailable', 'subscription_sharing_user_not_eligible', 'subscription_sharing_invalid_user',
  'subscription_sharing_unsupported_capability', 'subscription_sharing_route_not_supported',
  'chatpass_v2_scope_not_authorized', 'chatpass_v2_invalid_authorization_context']);
const parameters = new Set(['model', 'input', 'tools', 'store', 'stream', 'service_tier', 'temperature', 'max_output_tokens']);

export function quotaMessage(until?: number) {
  return `ChatGPT subscription usage limit reached${until ? ' (retry after ' + until + ')' : ''}. See ${USAGE_URL}`;
}

function retryTime(headers: Headers, receivedAt: number) {
  const retry = headers.get('retry-after') ?? '';
  const at = /^\d+$/.test(retry) ? receivedAt + Number(retry) * 1000 : Date.parse(retry);
  return Number.isSafeInteger(at) && at > 0 && at <= 8.64e15 ? at : undefined;
}

export interface Cooldown {
  quotaUntil?: number;
  backoffUntil?: number;
  rateLimitUntil?: number;
}

type RecordDelay = (delay: Cooldown) => Promise<void>;

async function safeError(raw: any, retry: number | undefined, record: RecordDelay, status?: number, observedAt = Date.now()) {
  const code = typeof raw?.code === 'string' && codes.has(raw.code) ? raw.code : 'chatgpt_request_failed';
  const param = parameters.has(raw?.param) ? raw.param as string : undefined;
  const quota = limits.has(code);
  // Retain only a classification, never the provider's prose (it can echo the
  // encrypted item). An ordinary input refusal must still reach the role policy.
  const inputItem = /^input(?:\[(\d+)\]|\.(\d+))(?:\.|$)/.exec(raw?.param ?? '');
  const itemIndex = inputItem ? Number(inputItem[1] ?? inputItem[2]) : undefined;
  const compact = (status === undefined || status === 400 || status === 422) &&
    (code === 'chatgpt_request_failed' || code === 'subscription_sharing_unsupported_capability') &&
    (/^(?:invalid_encrypted_content|invalid_compaction(?:_item)?|compaction_expired|unsupported_compaction)$/.test(raw?.code ?? '')
      || /\bcompaction(?:_trigger)?\b/i.test(raw?.param ?? '') || (inputItem && /\.encrypted_content$/.test(raw.param))
      || /\bcompaction(?:_trigger)?\b/i.test(raw?.message ?? '') && /invalid|expired|unsupported|not supported|not allowed|not valid|unrecognized|cannot be verified/i.test(raw.message));
  if (quota) await record(retry ? { quotaUntil: retry } : { backoffUntil: observedAt + 900_000 });
  else if (code === 'rate_limit_exceeded' || status === 429) await record({ rateLimitUntil: retry ?? observedAt + 30_000 });
  // Pi preserves only the message on errors. Keep a fixed, recognizable
  // diagnostic for explicit input filters, without echoing any provider text.
  if (!compact && code === 'chatgpt_request_failed' && (status === undefined || status === 400 || status === 422)
    && contentRefusal(raw)) {
    return { code: 'content_filter', param, status, message: CONTENT_FILTERED };
  }
  return {
    code, param, status,
    ...(compact ? { compactionRejected: true } : {}),
    ...(itemIndex !== undefined && Number.isSafeInteger(itemIndex) ? { itemIndex } : {}),
    message: quota ? quotaMessage(retry)
      : code === 'rate_limit_exceeded' || status === 429 ? 'ChatGPT rate limited this request. Try again later.'
      : code === 'subscription_sharing_usage_unavailable' ? 'ChatGPT usage is temporarily unavailable. Try again later.'
      : code === 'subscription_sharing_user_not_eligible' ? 'ChatGPT plan usage is unavailable for this account or workspace. Check eligibility before retrying.'
      : code === 'subscription_sharing_unsupported_capability' ? 'ChatGPT does not support this capability. Correct the request settings before retrying.'
      : 'ChatGPT request failed. Check model access and request settings.',
  };
}

// A failed response can still report billable tokens. Rebuild the nested
// objects from numbers only, since error payloads can echo private values.
function safeUsage(raw: any) {
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  const input = raw?.input_tokens, output = raw?.output_tokens;
  const cached = raw?.input_tokens_details?.cached_tokens ?? 0;
  const written = raw?.input_tokens_details?.cache_write_tokens ?? 0;
  if (!count(input) || !count(output) || !count(cached) || !count(written) || cached + written > input) return;
  const reasoning = raw?.output_tokens_details?.reasoning_tokens;
  return {
    input_tokens: input, output_tokens: output,
    input_tokens_details: { cached_tokens: cached, cache_write_tokens: written },
    ...(count(reasoning) && reasoning <= output ? { output_tokens_details: { reasoning_tokens: reasoning } } : {}),
  };
}

export type FailedUsage = ReturnType<typeof safeUsage>;

/** Accept only messages rebuilt by protectResponse or the local grant transport. */
export function subscriptionDiagnostic(error: { code?: string; message: string; param?: string; status?: number }, requestId?: string | null) {
  return [error.message, error.status && `HTTP ${error.status}`, error.code, error.param, requestId].filter(Boolean).join(' ');
}

export async function subscriptionHttpError(response: Response) {
  const body = await response.json().catch(() => undefined);
  const error = body?.error ?? { status: response.status, message: 'ChatGPT request failed.' };
  return { code: error.code as string | undefined, message: subscriptionDiagnostic(error, response.headers.get('x-request-id')),
    compactionRejected: error.compactionRejected === true, itemIndex: error.itemIndex as number | undefined };
}

export function failure(status: number, message: string, code = 'chatgpt_request_failed') {
  return Response.json({ error: { status, code, message } }, { status, headers: { 'x-should-retry': 'false' } });
}

// Both budgets count UTF-8 bytes from the start of the body. A Responses
// event can carry the full tool schemas and instructions before its type.
// An early SSE data object only earns more space, never admission.
const prefixBytes = 64 * 1024;
const firstEventBytes = 2 * 1024 * 1024;
type Probe = { bytes: number };
type Rejection = 'content_type' | 'prefix_limit' | 'first_event_limit' | 'unrecognized'
  | 'parse_error' | 'early_eof' | 'read_error' | 'processing_error';

class InvalidStream extends Error {
  constructor(readonly reason: Rejection) { super(); }
}

function eventFields(frame: string, probe: boolean) {
  const lines = frame.split(/\r\n|\r|\n/);
  // The prefix checkpoint can split a field name. Validate only terminated
  // lines here. At an event boundary the final (unterminated) line is empty.
  if (probe && lines.some((line, i) => i < lines.length - 1 && line && !/^(?:event|data|id|retry)?:/.test(line))) {
    throw new InvalidStream('unrecognized');
  }
  const fields = lines.filter(line => line.startsWith('data:'));
  const data = fields.length ? fields.map(line => line.slice(5).trimStart()).join('\n') : undefined;
  const name = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
  return { data, name };
}

// Missing media type needs both a known event and its corresponding payload.
function isResponsesEvent(type: string, event: any) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  const response = event.response;
  const hasError = (value: any) => typeof value?.code === 'string' || typeof value?.message === 'string';
  switch (type) {
    case 'response.created':
    case 'response.in_progress':
    case 'response.queued':
      return response?.status === 'in_progress' || response?.status === 'queued' || (typeof response?.id === 'string' && !!response.id);
    case 'response.completed': return response?.status === 'completed';
    case 'response.incomplete': return response?.status === 'incomplete';
    case 'response.failed': return response?.status === 'failed' || hasError(response?.error);
    case 'error': return hasError(event.error ?? event);
    case 'response.output_item.added':
    case 'response.output_item.done': return typeof event.item?.type === 'string';
    case 'response.content_part.added':
    case 'response.content_part.done': return typeof event.part?.type === 'string';
    case 'response.output_text.delta':
    case 'response.reasoning_summary_text.delta':
    case 'response.reasoning_text.delta':
    case 'response.refusal.delta':
    case 'response.custom_tool_call_input.delta':
    case 'response.function_call_arguments.delta': return typeof event.delta === 'string';
    default: return false;
  }
}

// Event data may straddle network chunks, UTF-8 boundaries and CR/LF pairs.
// Decode only complete events. A partial final record cannot establish success.
async function* events(reader: ReadableStreamDefaultReader<Uint8Array>, retry: number | undefined, record: RecordDelay, token: string, probe?: Probe) {
  const decoder = new TextDecoder('utf-8', { fatal: !!probe }), encoder = new TextEncoder();
  function decode(bytes: Uint8Array) {
    try { return decoder.decode(bytes, { stream: true }); }
    catch { throw new InvalidStream('parse_error'); }
  }
  let buffer = '', endings = '';
  while (true) {
    const { done, value } = await reader.read().catch(() => { throw new InvalidStream('read_error'); });
    if (done) {
      if (probe && buffer) eventFields(buffer + '\n', true);
      return;
    }
    let start = 0;
    for (let i = 0; i < value.length; i++) {
      if (probe && ++probe.bytes === prefixBytes) {
        buffer += decode(value.subarray(start, i + 1));
        start = i + 1;
        const { data } = eventFields(buffer, true);
        if (!data?.trimStart().startsWith('{')) throw new InvalidStream('prefix_limit');
      }
      const byte = value[i];
      if (byte === 10 || byte === 13) endings += byte === 10 ? '\n' : '\r';
      else endings = '';
      const boundary = endings.length >= 2 && /\r\n\r\n|\n\n|\r\r/.test(endings);
      if (probe && probe.bytes >= firstEventBytes && !boundary) throw new InvalidStream('first_event_limit');
      if (!boundary) continue;
      endings = '';

      // Stop at this blank line. The generator retains the unread suffix of
      // the chunk, even when it is much larger than the entire probe budget.
      buffer += decode(value.subarray(start, i + 1));
      start = i + 1;
      const { data, name } = eventFields(buffer, !!probe);
      buffer = '';
      if (data === undefined || (!probe && !data)) continue;
      if (!probe && data === '[DONE]') { yield encoder.encode('data: [DONE]\n\n'); return; }
      let event;
      try { event = JSON.parse(data); }
      catch { throw new InvalidStream('parse_error'); }
      const type = event?.type ?? name;
      if (typeof type !== 'string' || !/^[a-z0-9_.-]+$/i.test(type)) throw new InvalidStream('unrecognized');
      if (probe && ((name && name !== type) || !isResponsesEvent(type, event))) throw new InvalidStream('unrecognized');
      probe = undefined;
      if (!event.type) event.type = type;
      if (type === 'response.failed' || type === 'error' || event.error || event.response?.error) {
        const error = await safeError(event.response?.error ?? event.error ?? event, retry, record);
        event = type === 'response.failed' ? { type, response: { status: 'failed', error, usage: safeUsage(event.response?.usage) } } : { type: 'error', ...error };
      }
      const reason = event.response?.incomplete_details?.reason;
      if (reason !== undefined && reason !== 'max_output_tokens' && reason !== 'content_filter') {
        event.response.incomplete_details = { reason: 'unknown' };
      }
      const encoded = JSON.stringify(event);
      if (encoded.includes(token)) throw new InvalidStream('unrecognized');
      // The OpenAI SDK throws on an SSE event named "error" before Pi's
      // observer sees it. Keep the typed JSON and use the default SSE event.
      const prefix = event.type === 'error' ? '' : 'event: ' + event.type + '\n';
      yield encoder.encode(prefix + 'data: ' + encoded + '\n\n');
    }
    buffer += decode(value.subarray(start));
    if (buffer.length > 32 * 1024 * 1024) throw new Error('Oversized ChatGPT event.');
  }
}

export async function protectResponse(
  attempt: { response: Response; receivedAt: number; token: string; signal?: AbortSignal }, catalog: boolean,
  check: () => Promise<void>, record: RecordDelay, cancel: () => void,
) {
  // Keep the header's original deadline even if verification or body reads take time.
  const { response, receivedAt, token, signal } = attempt;
  const retry = retryTime(response.headers, receivedAt);
  const headers = new Headers({ 'x-should-retry': 'false' });
  const id = response.headers.get('x-request-id');
  if (id && /^req_[a-f0-9]{16,64}$/i.test(id) && !id.includes(token)) headers.set('x-request-id', id);
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    await check();
    const error = await safeError(body?.error ?? body?.detail ?? body, retry, record, response.status, receivedAt);
    await check();
    return Response.json({ error }, { status: response.status >= 400 ? response.status : 502, headers });
  }
  if (catalog) {
    const body = await response.json().catch(() => null);
    await check();
    if (!body || JSON.stringify(body).includes(token)) return failure(502, 'Invalid ChatGPT catalog.');
    return Response.json(body, { headers });
  }
  const contentType = response.headers.get('content-type')?.trim();
  const probe = contentType ? undefined : { bytes: 0 };
  function rejected(reason: Rejection) {
    const media = contentType === undefined ? 'missing' : contentType ? 'declared' : 'blank';
    return failure(502, `Expected a ChatGPT event stream. sse=${reason} upstream=${response.status} media=${media} inspected_bytes=${probe?.bytes ?? 0}`);
  }
  if (!response.body || (contentType && !/^text\/event-stream\s*(?:;|$)/i.test(contentType))) {
    await response.body?.cancel().catch(() => {});
    return rejected(response.body ? 'content_type' : 'early_eof');
  }
  const reader = response.body.getReader();
  const stream = events(reader, retry, record, token, probe);
  let first: Uint8Array | undefined;
  let released = false;
  function release() {
    if (released) return;
    released = true;
    signal?.removeEventListener('abort', release);
    first = undefined;
    void reader.cancel().catch(() => {});
    reader.releaseLock();
    void stream.return();
  }
  if (signal?.aborted) { release(); signal.throwIfAborted(); }
  signal?.addEventListener('abort', release, { once: true });
  if (probe) {
    // Reuse the sanitized first event exactly once. Recheck the session both
    // after the probe and on the first pull, which may happen much later.
    const result = await stream.next().catch(error =>
      error instanceof InvalidStream ? error : new InvalidStream('processing_error'));
    try { await check(); } catch (error) { release(); throw error; }
    if (result instanceof InvalidStream || result.done) {
      release();
      return rejected(result instanceof InvalidStream ? result.reason : 'early_eof');
    }
    first = result.value;
  }
  headers.set('content-type', 'text/event-stream');
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        await check();
        const value = first ?? (await stream.next()).value;
        first = undefined;
        await check();
        if (value) controller.enqueue(value);
        else { controller.close(); release(); }
      } catch {
        controller.error(new Error('Invalid or interrupted ChatGPT stream. Check the account and try again.'));
        release();
      }
    },
    cancel() { cancel(); release(); },
  }, { highWaterMark: 0 }), { headers });
}
