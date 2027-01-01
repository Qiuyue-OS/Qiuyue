import { ThoughtTimeoutError, type FailureCategory } from './attention-health.js';

// A provider may return its requested delay as the only surviving part of a retry header.
const delayed = /^Server requested (\d+)s retry delay \(max: \d+s\)\.\s*/i;

// Pi preserves only the message when request preparation fails. Keep the
// provider diagnostic intact for status, account and Retry-After parsing.
export const SUMMARY_FAILURE = 'The continuity summary was not generated completely: ';
export function summaryDiagnostic(error: unknown) {
  const text = error instanceof Error ? error.message : error;
  return typeof text === 'string' && text.startsWith(SUMMARY_FAILURE) ? text.slice(SUMMARY_FAILURE.length) : error;
}

// Pi adapters may keep only the error string ("429: …" or "API error (429): …").
// Do not treat arbitrary service-specific codes in the body as HTTP statuses.
export function upstreamStatus(error: unknown) {
  const e = error as { status?: number; statusCode?: number; message?: string } | null;
  const message = String(e?.message ?? error).replace(delayed, '');
  const status = e?.status ?? e?.statusCode ?? Number(message.match(/(?:^\s*|\bHTTP(?:\/[\d.]+)?\s+|\bstatus(?: code)?[:= ]+|\bAPI error \()([45]\d\d)\b/i)?.[1]);
  return Number.isInteger(status) && status >= 400 && status < 600 ? status : null;
}

const badRequest = /^(?:(?:HTTP(?:\/[\d.]+)?\s+)?400\b(?: Bad Request)?|(?:[\w -]+ )?API error \(400\))[:\s]*/i;
const filterCode = /^(?:content[_ -]?(?:filter(?:ed)?|policy(?:[_ -]?violation)?)|safety[_ -]?(?:filter|block(?:ed)?))$/i;

function diagnostic(error: unknown): { code?: unknown; type?: unknown; message?: unknown } | undefined {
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
  if (error && typeof error === 'object' && ('role' in error || 'prompt' in error || 'input' in error || 'messages' in error)) return false;
  const e = error as { code?: string; type?: string } | null;
  const detail = diagnostic(error);
  if ([e?.code, e?.type, detail?.code, detail?.type].some(value => typeof value === 'string' && filterCode.test(value))) return true;
  if (typeof detail?.message !== 'string') return false;
  const text = detail.message.trim().replace(/^Provider finish_reason:\s*/i, '');
  return filterCode.test(text.split(':', 1)[0]!.trim().replace(/\.$/, ''))
    || /^(?:(?:the )?(?:request|prompt|input) (?:was |is )?)?(?:blocked by (?:the )?(?:safety(?: filter)?|content filter)|(?:violates?|violated) (?:the )?content policy)\.?$/i.test(text);
}

/** Some providers use 400 for account errors. Inspect only the provider's
 * own diagnostic, never a substring of input echoed in a request or refusal. */
function accountFailure(error: unknown): FailureCategory | undefined {
  const e = error as { message?: string; code?: string; type?: string } | null;
  const detail = diagnostic(error);
  if (typeof detail?.message !== 'string') return;
  if (/content[_ -]?filter|content[_ -]?policy|safety[_ -]?(?:filter|block)/i.test([e?.code, e?.type, e?.message ?? error, detail.code, detail.type].join(' '))) return;
  const message = detail.message.trim();
  // Pi reports refresh failures before inference. They cannot be caused by a waiting message.
  if (/^OAuth refresh failed for [^.]+\. Sign in again\.$/.test(message)) return 'auth';
  if (/^(?:API key (?:is )?not valid(?:\. Please pass a valid API key)?|invalid API key|API key is invalid|invalid x-api-key)\.?$/i.test(message)) return 'auth';
  if (/^Your credit balance is too low to access the (?:[\w-]+ )?API\.?(?: Please go to Plans & Billing to upgrade or purchase credits\.)?$/i.test(message)) return 'quota_or_rate_limit';
}

export function classifyError(error: unknown): FailureCategory {
  if (error instanceof ThoughtTimeoutError || /^The thought exceeded limits\.runTimeoutMs \(\d+ ms\)\.$/.test(String(error))) return 'timeout';
  const status = upstreamStatus(error);
  if (status === 401 || status === 403) return 'auth';
  if (status === 402 || status === 429) return 'quota_or_rate_limit';
  if (status === 404) return 'not_found';
  if (status === 400 || status === null) {
    const account = accountFailure(error);
    if (account) return account;
  }
  const { message, code } = (error ?? {}) as { message?: string; code?: string };
  const detail = [code, message ?? String(error)].join(' ');
  // A token-window overflow has its own compaction path. A body-size limit alone is a rejected request.
  const overflow = /context[_ -]?(?:window|length|size|overflow)|prompt (?:is )?too long|too many tokens|token (?:count|limit).*exceed|exceed.*token limit|maximum prompt length|reduce the length of the messages/i.test(detail);
  const refusal = status === null && (contentRefusal(error)
    || /content[_ -]?filter|content[_ -]?policy[_ -]?violation|blocked by (?:the )?safety|safety[_ -]?(?:filter|block)/i.test(detail));
  if (!overflow && (status === 400 || status === 413 || status === 422 || refusal)) return 'rejected';
  if (status !== null) return status >= 500 ? 'server_error' : 'unknown';
  const e = error as NodeJS.ErrnoException | null;
  const cause = e?.cause as NodeJS.ErrnoException | undefined;
  const transport = [e?.name, e?.code, cause?.code, cause?.message, e?.message ?? String(error)].join(' ');
  if (/\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_\w+|fetch failed|abort(?:ed|error)?|timeout(?:error)?|timed out)\b/i.test(transport)) return 'network';
  return 'unknown';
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
