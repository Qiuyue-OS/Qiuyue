import { getOverflowPatterns, isContextOverflow, type AssistantMessage } from '@earendil-works/pi-ai';
import { ThoughtTimeoutError, type FailureCategory } from './attention-health.js';

// A provider may return its requested delay as the only surviving part of a retry header.
const delayed = /^Server requested (\d+)s retry delay \(max: \d+s\)\.\s*/i;

export const SUMMARY_FAILURE = 'The continuity summary was not generated completely: ';

interface FailureDetails {
  category: FailureCategory;
  status: number | null;
  retryAt?: number;
  refused?: boolean;
  overflow?: 'payload_too_large' | 'overflow';
}

/** Keep the original provider status and deadline when Pi relays only the message to the agent. */
export class ModelRequestError extends Error {
  readonly failure: FailureDetails;
  constructor(message: string, cause?: unknown, response?: AssistantMessage) {
    super(message, { cause });
    this.failure = describeFailure(cause ?? message, response);
  }
}

// Pi adapters may keep only the error string ("429: …" or "API error (429): …").
// Do not treat arbitrary service-specific codes in the body as HTTP statuses.
export function upstreamStatus(error: unknown) {
  if (error instanceof ModelRequestError) return error.failure.status;
  const e = error as { status?: number; statusCode?: number; message?: string } | null;
  const message = String(e?.message ?? error).replace(delayed, '');
  const status = e?.status ?? e?.statusCode ?? Number(message.match(/(?:^\s*|\bHTTP(?:\/[\d.]+)?\s+|\bstatus(?: code)?[:= ]+|\bAPI error \()([45]\d\d)\b/i)?.[1]);
  return Number.isInteger(status) && status >= 400 && status < 600 ? status : null;
}

const badRequest = /^(?:(?:HTTP(?:\/[\d.]+)?\s+)?400\b(?: Bad Request)?|(?:[\w -]+ )?API error \(400\))[:\s]*/i;
const filterCode = /^(?:content[_ -]?(?:filter(?:ed)?|policy(?:[_ -]?violation)?)|safety[_ -]?(?:filter|block(?:ed)?))$/i;

interface Diagnostic { code?: unknown; type?: unknown; message?: unknown }
function diagnostic(error: unknown): Diagnostic | undefined {
  const e = error as { code?: string; type?: string; message?: string; error?: unknown } | null;
  const message = String(e?.message ?? error).trim().replace(badRequest, '');
  if (!e?.error && !message.startsWith('{')) return { message };
  try {
    const body = e?.error ?? JSON.parse(message);
    const detail = body.error ?? body;
    if (!detail.role && !detail.prompt && !detail.input && !detail.messages) return detail;
  } catch { return; }
}

/** Only a provider diagnostic can waive a shared-failure wait. Never search quoted input. */
export function contentRefusal(error: unknown): boolean {
  return isRefusal(error, diagnostic(error));
}

function isRefusal(error: unknown, detail: Diagnostic | undefined): boolean {
  if (error && typeof error === 'object' && ('role' in error || 'prompt' in error || 'input' in error || 'messages' in error)) return false;
  const e = error as { code?: string; type?: string } | null;
  if ([e?.code, e?.type, detail?.code, detail?.type].some(value => typeof value === 'string' && filterCode.test(value))) return true;
  if (typeof detail?.message !== 'string') return false;
  const text = detail.message.trim().replace(/^Provider finish_reason:\s*/i, '');
  return filterCode.test(text.split(':', 1)[0]!.trim().replace(/\.$/, ''))
    || /^(?:(?:the )?(?:request|prompt|input) (?:was |is )?)?(?:blocked by (?:the )?(?:safety(?: filter)?|content filter)|(?:violates?|violated) (?:the )?content policy)\.?$/i.test(text);
}

/** Some providers use 400 for account errors. Inspect only the provider's
 * own diagnostic, never a substring of input echoed in a request or refusal. */
function accountFailure(error: unknown, detail: Diagnostic | undefined): FailureCategory | undefined {
  const e = error as { message?: string; code?: string; type?: string } | null;
  if (typeof detail?.message !== 'string') return;
  if (/content[_ -]?filter|content[_ -]?policy|safety[_ -]?(?:filter|block)/i.test([e?.code, e?.type, e?.message ?? error, detail.code, detail.type].join(' '))) return;
  const message = detail.message.trim();
  // Pi reports refresh failures before inference. They cannot be caused by a waiting message.
  if (/^OAuth refresh failed for [^.]+\. Sign in again\.$/.test(message)) return 'auth';
  if (/^(?:API key (?:is )?not valid(?:\. Please pass a valid API key)?|invalid API key|API key is invalid|invalid x-api-key)\.?$/i.test(message)) return 'auth';
  if (/^Your credit balance is too low to access the (?:[\w-]+ )?API\.?(?: Please go to Plans & Billing to upgrade or purchase credits\.)?$/i.test(message)) return 'quota_or_rate_limit';
}

// Pi combines byte and token limits. Only a byte limit warrants dropping binary inputs first.
const overflowPatterns = getOverflowPatterns();
const byteLimit = /\brequest_too_large\b|decoded body exceeds \d+ bytes|(?:entity|payload) too large/i;
const windowHint = /context[_ -]?(?:window|length|size|overflow)|token (?:count|limit).*exceed|exceed.*token limit|maximum prompt length/i;

function overflowKind(text: string, status: number | null, response?: AssistantMessage): FailureDetails['overflow'] {
  if (byteLimit.test(text) || status === 413 && !windowHint.test(text)) return 'payload_too_large';
  // Use the full provider-specific test on live messages; probes and saved diagnostics only have text.
  const overflow = response ? isContextOverflow(response) : overflowPatterns.some(pattern => pattern.test(text));
  if (overflow || /ContextWindowExceededError/i.test(text)) return 'overflow';
}

export function describeFailure(error: unknown, response?: AssistantMessage): FailureDetails {
  if (error instanceof ModelRequestError) return error.failure;
  if (response?.rawStopReason === 'model_idle_timeout' || response?.stopReason === 'aborted') return { category: 'network', status: null };
  if (typeof error === 'string' && error.startsWith(SUMMARY_FAILURE)) error = error.slice(SUMMARY_FAILURE.length);
  if (error instanceof ThoughtTimeoutError || /^The thought exceeded limits\.runTimeoutMs \(\d+ ms\)\.$/.test(String(error))) {
    return { category: 'timeout', status: null };
  }
  const status = upstreamStatus(error);
  if (status === 401 || status === 403) return { category: 'auth', status };
  if (status === 402 || status === 429) return { category: 'quota_or_rate_limit', status, retryAt: providerRetryAt(error, Date.now()) };
  if (status === 404) return { category: 'not_found', status };
  if (status !== null && status >= 500) return { category: 'server_error', status };

  const detail = diagnostic(error);
  const refused = isRefusal(error, detail);
  if (status === 400 || status === null) {
    const category = accountFailure(error, detail);
    if (category) return { category, status, retryAt: category === 'quota_or_rate_limit' ? providerRetryAt(error, Date.now()) : undefined };
  }
  const e = error as NodeJS.ErrnoException | null;
  const text = e?.message ?? String(error);
  const diagnosticText = e?.code ? `${e.code} ${text}` : text;
  const inputError = status === 400 || status === 413 || status === 422;
  const rejected = inputError || status === null && (refused
    || /content[_ -]?filter|content[_ -]?policy[_ -]?violation|blocked by (?:the )?safety|safety[_ -]?(?:filter|block)/i.test(diagnosticText));
  const overflow = overflowKind(diagnosticText, status, response);
  if (rejected && overflow !== 'overflow' && !windowHint.test(diagnosticText)) return { category: 'rejected', status, refused, overflow };
  if (status !== null) return { category: 'unknown', status, overflow };
  const cause = e?.cause as NodeJS.ErrnoException | undefined;
  const transport = [e?.name, e?.code, cause?.code, cause?.message, text].join(' ');
  if (/\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_\w+|fetch failed|abort(?:ed|error)?|timeout(?:error)?|timed out)\b/i.test(transport)) {
    return { category: 'network', status };
  }
  return { category: 'unknown', status, overflow };
}

export function classifyError(error: unknown): FailureCategory {
  return describeFailure(error).category;
}

/** Resolve relative delays once, when the headers arrive, not after processing the body. */
export function retryAfterTime(value: string, receivedAt: number) {
  const seconds = value.trim().match(/^(\d+(?:\.\d+)?)\s*(?:s(?:econds?)?)?$/i);
  const at = seconds ? receivedAt + Math.ceil(Number(seconds[1]) * 1000) : Date.parse(value);
  return Number.isSafeInteger(at) && at > 0 && at <= 8.64e15 ? at : undefined;
}

/** Absolute provider deadlines are milliseconds. Retry-After is either seconds or an HTTP date. */
export function providerRetryAt(error: unknown, now: number): number | undefined {
  const e = error as {
    retryAt?: number; retryAfterMs?: number; retryAfter?: number | string;
    headers?: Headers | Record<string, string>; message?: string;
  } | null;
  if (e?.retryAt && Number.isSafeInteger(e.retryAt) && e.retryAt > now) return e.retryAt;
  if (e?.retryAfterMs && Number.isFinite(e.retryAfterMs) && e.retryAfterMs > 0) return now + e.retryAfterMs;
  const text = String(e?.message ?? error);
  const headers = e?.headers;
  const hint = e?.retryAfter ?? (headers instanceof Headers ? headers.get('retry-after') : headers?.['retry-after'] ?? headers?.['Retry-After'])
    ?? text.match(delayed)?.[1] ?? text.match(/\bretry[- ]after[:= ]+([^\r\n]+)/i)?.[1];
  if (hint === undefined) return;
  const at = retryAfterTime(String(hint), now);
  if (at !== undefined && at > now) return at;
}

export function retryDelay(failures: number, random: () => number) {
  const base = 30_000 * 2 ** Math.min(failures - 1, 5);
  return Math.min(900_000, base + Math.floor(base * 0.1 * random()));
}
