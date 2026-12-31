import { ThoughtTimeoutError, type FailureCategory } from './attention-health.js';

// A provider may return its requested delay as the only surviving part of a retry header.
const delayed = /^Server requested (\d+)s retry delay \(max: \d+s\)\.\s*/i;

// Pi adapters may keep only the error string ("429: …" or "API error (429): …").
// Do not treat arbitrary service-specific codes in the body as HTTP statuses.
export function upstreamStatus(error: unknown) {
  const e = error as { status?: number; statusCode?: number; message?: string } | null;
  const message = String(e?.message ?? error).replace(delayed, '');
  const status = e?.status ?? e?.statusCode ?? Number(message.match(/(?:^\s*|\bHTTP(?:\/[\d.]+)?\s+|\bstatus(?: code)?[:= ]+|\bAPI error \()([45]\d\d)\b/i)?.[1]);
  return Number.isInteger(status) && status >= 400 && status < 600 ? status : null;
}

/** Some providers use 400 for account errors. Inspect only the provider's
 * own diagnostic, never a substring of input echoed in a request or refusal. */
function accountFailure(error: unknown): FailureCategory | undefined {
  const e = error as { message?: string; code?: string; type?: string } | null;
  let message = String(e?.message ?? error).trim().replace(/^(?:(?:HTTP(?:\/[\d.]+)?\s+)?400\b(?: Bad Request)?|(?:[\w -]+ )?API error \(400\))[:\s]*/i, '');
  if (/content[_ -]?filter|content[_ -]?policy|safety[_ -]?(?:filter|block)/i.test([e?.code, e?.type, message].join(' '))) return;
  if (message.startsWith('{')) {
    try {
      const body = JSON.parse(message);
      const diagnostic = body.error ?? body;
      if (typeof diagnostic.message !== 'string' || diagnostic.role || diagnostic.prompt || diagnostic.input || diagnostic.messages) return;
      message = diagnostic.message.trim();
    } catch { return; }
  }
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
  if (!overflow && (status === 400 || status === 413 || status === 422
    || (status === null && /content[_ -]?filter|content[_ -]?policy[_ -]?violation|blocked by (?:the )?safety|safety[_ -]?(?:filter|block)/i.test(detail)))) return 'rejected';
  if (status !== null) return status >= 500 ? 'server_error' : 'unknown';
  const e = error as NodeJS.ErrnoException | null;
  const cause = e?.cause as NodeJS.ErrnoException | undefined;
  const transport = [e?.name, e?.code, cause?.code, cause?.message, e?.message ?? String(error)].join(' ');
  if (/\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_\w+|fetch failed|abort(?:ed|error)?|timeout(?:error)?|timed out)\b/i.test(transport)) return 'network';
  return 'unknown';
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
  const seconds = String(hint).trim().match(/^(\d+(?:\.\d+)?)\s*(?:s(?:econds?)?)?$/i);
  const at = seconds ? now + Math.ceil(Number(seconds[1]) * 1000) : Date.parse(String(hint));
  if (Number.isSafeInteger(at) && at > now) return at;
}

export function retryDelay(failures: number, random: () => number) {
  const base = 30_000 * 2 ** Math.min(failures - 1, 5);
  return Math.min(900_000, base + Math.floor(base * 0.1 * random()));
}
