/** Never forward provider prose, arbitrary fields, headers or parser errors to the SDK. */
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
  if (quota) await record(retry ? { quotaUntil: retry } : { backoffUntil: observedAt + 900_000 });
  else if (code === 'rate_limit_exceeded' || status === 429) await record({ rateLimitUntil: retry ?? observedAt + 30_000 });
  return {
    code, param, status,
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
  return { code: error.code as string | undefined, message: subscriptionDiagnostic(error, response.headers.get('x-request-id')) };
}

export function failure(status: number, message: string, code = 'chatgpt_request_failed') {
  return Response.json({ error: { status, code, message } }, { status, headers: { 'x-should-retry': 'false' } });
}

// Event data may straddle network chunks, UTF-8 boundaries and CR/LF pairs.
// Decode only complete events. A partial final record cannot establish success.
async function* events(reader: ReadableStreamDefaultReader<Uint8Array>, retry: number | undefined, record: RecordDelay, token: string) {
  const decoder = new TextDecoder(), encoder = new TextEncoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    const rows = buffer.split(/\r\n\r\n|\n\n|\r\r/);
    buffer = rows.pop()!;
    if (buffer.length > 32 * 1024 * 1024) throw new Error('Oversized ChatGPT event.');
    for (const row of rows) {
      const lines = row.split(/\r\n|\r|\n/);
      const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      if (data === '[DONE]') { yield encoder.encode('data: [DONE]\n\n'); return; }
      let event = JSON.parse(data);
      const type = event?.type ?? lines.find(line => line.startsWith('event:'))?.slice(6).trim();
      if (typeof type !== 'string' || !/^[a-z0-9_.-]+$/i.test(type)) throw new Error();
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
      if (encoded.includes(token)) throw new Error('Private data in ChatGPT event.');
      // The OpenAI SDK throws on an SSE event named "error" before Pi's
      // observer sees it. Keep the typed JSON and use the default SSE event.
      const prefix = event.type === 'error' ? '' : 'event: ' + event.type + '\n';
      yield encoder.encode(prefix + 'data: ' + encoded + '\n\n');
    }
    if (done) return;
  }
}

export async function protectResponse(
  attempt: { response: Response; receivedAt: number; token: string }, catalog: boolean,
  check: () => Promise<void>, record: RecordDelay, cancel: () => void,
) {
  // Keep the header's original deadline even if verification or body reads take time.
  const { response, receivedAt, token } = attempt;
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
  if (!response.body || !response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) {
    await response.body?.cancel();
    return failure(502, 'Expected a ChatGPT event stream.');
  }
  const reader = response.body.getReader();
  const stream = events(reader, retry, record, token);
  headers.set('content-type', 'text/event-stream');
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        await check();
        const { done, value } = await stream.next();
        await check();
        if (done) { controller.close(); await reader.cancel(); }
        else controller.enqueue(value);
      } catch {
        controller.error(new Error('Invalid or interrupted ChatGPT stream. Check the account and try again.'));
        await reader.cancel().catch(() => {});
      }
    },
    async cancel() { cancel(); await reader.cancel().catch(() => {}); },
  }, { highWaterMark: 0 }), { headers });
}
