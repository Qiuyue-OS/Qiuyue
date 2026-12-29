import { release } from 'node:os';
import type { Config } from '../config.js';
import { errorText } from '../domain.js';
import { maskInlineData } from '../prompt-itemization.js';
import { redactActionText } from '../store/conversations.js';
import { readAppVersion } from './desktop.js';

const hints = {
  auth: { en: 'Check the API key and model permissions.', zh: '请检查 API 密钥和模型访问权限。' },
  quota_or_rate_limit: { en: 'Check available credit and request limits.', zh: '请检查余额、配额和请求频率。' },
  not_found: { en: 'Check the API base URL and model ID.', zh: '请检查接口地址和模型 ID。' },
  network: { en: 'Check the connection, proxy and server address.', zh: '请检查网络连接、代理和服务地址。' },
  server_error: { en: 'The service returned a server error. Check its status.', zh: '服务端出现错误，请检查服务状态。' },
  unknown: { en: 'Check the error details and model settings.', zh: '请查看错误详情和模型设置。' },
};

export type ErrorCategory = keyof typeof hints;

// Pi adapters may keep only the error string ("429: …" or "API error (429): …").
// Do not treat arbitrary service-specific codes in the body as HTTP statuses.
function upstreamStatus(error: unknown) {
  const e = error as { status?: number; statusCode?: number; message?: string } | null;
  const message = e?.message ?? String(error);
  const status = e?.status ?? e?.statusCode ?? Number(message.match(/(?:^\s*|\bHTTP(?:\/[\d.]+)?\s+|\bstatus(?: code)?[:= ]+|\bAPI error \()([45]\d\d)\b/i)?.[1]);
  return Number.isInteger(status) && status >= 400 && status < 600 ? status : null;
}

export function classifyError(error: unknown): ErrorCategory {
  const status = upstreamStatus(error);
  if (status === 401 || status === 403) return 'auth';
  if (status === 402 || status === 429) return 'quota_or_rate_limit';
  if (status === 404) return 'not_found';
  if (status !== null) return status >= 500 ? 'server_error' : 'unknown';
  const e = error as NodeJS.ErrnoException | null;
  const cause = e?.cause as NodeJS.ErrnoException | undefined;
  const transport = [e?.name, e?.code, cause?.code, cause?.message, e?.message ?? String(error)].join(' ');
  if (/\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_\w+|fetch failed|abort(?:ed|error)?|timeout(?:error)?|timed out)\b/i.test(transport)) return 'network';
  return 'unknown';
}

/** Redact before clipping since a credential can span the clipping boundary. */
export function scrubDiagnosticText(text: string, secrets: readonly string[]) {
  return maskInlineData(redactActionText(text, secrets))
    .replace(/https?:\/\/[^\s"'<>()]+/gi, '[url]')
    .replace(/\?[^\s"'<>]*=[^\s"'<>]*/g, '[query]')
    .replace(/(?:\/(?:home|Users)\/|[a-z]:\\+Users\\+)[^\s"']+/gi, '[home]')
    .replace(/[\w.+-]+@[\w.-]+\.\w+/g, '[email]')
    .replace(/("(?:[\w-]*token|api[_-]?key|password|secret|authorization|cookie)"\s*:\s*)"(?:\\.|[^"\\])*"/gi, '$1"[redacted]"');
}

/** A gateway may append an entire request or response to a useful status line. */
export function safeDetail(text: string, secrets: readonly string[]) {
  // Preserve a short explanation such as "images unsupported" from a simple error envelope.
  // Never expand structured request data that accompanies it.
  const envelope = text.match(/^((?:HTTP\s+)?[45]\d\d:?\s*)(\{.*\})$/s);
  if (envelope) {
    try {
      const body = JSON.parse(envelope[2]!);
      const error = body.error ?? body;
      if (typeof error?.message === 'string' && Object.values(error).every(v => !v || typeof v !== 'object')) {
        text = envelope[1] + error.message;
      }
    } catch { /* The payload below may have been clipped by the provider. */ }
  }
  const summary = text.replace(/(?:\{\s*"|\[\s*[{"]|<html\b|\b(?:chat|body|messages?|prompt|persona|content)\s*[:=])[\s\S]*/i, '[payload]');
  return scrubDiagnosticText(summary, secrets).slice(0, 600);
}

/** Preserve operational trace fields while keeping nested request data out of the log viewer. */
export function safeTraceData(data: string, secrets: readonly string[]) {
  try {
    const parsed = JSON.parse(redactActionText(data, secrets));
    return JSON.stringify(parsed, (name, value) => {
      if (/^(?:body|messages|prompt|persona|content|chat|text|headers|authorization|request|response|payload)$/i.test(name)) return '[payload]';
      if (name === 'error' && typeof value === 'object') return '[payload]';
      return typeof value === 'string' ? safeDetail(value, secrets) : value;
    });
  } catch {
    // readTraceRows can return a truncated JSON value.
    return safeDetail(data, secrets);
  }
}

interface ErrorContext {
  target: string;
  billingMode?: 'api' | 'subscription';
  retryAt?: number;
  quotaExceeded?: boolean;
}

export function diagnoseError(error: unknown, secrets: readonly string[], context: ErrorContext) {
  const errorCategory = classifyError(error);
  const rawDetail = safeDetail(errorText(error), secrets);
  const retryAt = context.retryAt ?? (error as { retryAt?: number })?.retryAt;
  return {
    errorCategory, category: errorCategory, upstreamStatus: upstreamStatus(error),
    target: context.target, billingMode: context.billingMode ?? null,
    retryAt: Number.isSafeInteger(retryAt) ? retryAt : null, quotaExceeded: context.quotaExceeded ?? null,
    hint: hints[errorCategory], rawDetail, safeDetail: rawDetail,
  };
}

export interface RuntimeError extends ErrorContext {
  at: number | null;
  source: string;
  message: string;
}

interface DaemonSummary {
  running: boolean;
  status: { ready?: boolean; paused: boolean } | null;
}

/** A shareable allowlist. Never serialize the daemon status, file paths, settings or error text. */
export function diagnosticBundle(config: Config | undefined, daemon: DaemonSummary, errors: RuntimeError[], secrets: readonly string[], liveModel?: string) {
  const identity = config?.identity?.name?.trim().toLowerCase();
  const safeId = (value: string) => {
    if (!/^[a-z0-9][\w.:-]*(?:\/[\w.:-]+)*$/i.test(value) || value.length > 160
      || (identity && value.toLowerCase().split('/').includes(identity))
      || scrubDiagnosticText(value, secrets) !== value) return '[redacted]';
    return value;
  };
  const separator = liveModel?.indexOf('/') ?? -1;
  const model = liveModel && separator > 0
    ? { provider: liveModel.slice(0, separator), id: liveModel.slice(separator + 1) } : config?.model;
  const apps = Object.values(config?.apps ?? {}).filter(app => app.enabled).map(app => safeId(app.app));
  return {
    version: readAppVersion(),
    os: { platform: process.platform, release: release().match(/^[\d.]+/)?.[0] ?? null, arch: process.arch },
    nodeVersion: process.version,
    daemon: { running: daemon.running, ready: daemon.status?.ready ?? null, paused: daemon.status?.paused ?? null },
    configValid: Boolean(config),
    model: model ? { provider: safeId(model.provider), id: safeId(model.id) } : null,
    enabledAppIds: [...new Set(apps)].sort(),
    recentErrors: errors.map(({ at, source, message }) => ({ at, source, errorCategory: classifyError(message) })),
  };
}
