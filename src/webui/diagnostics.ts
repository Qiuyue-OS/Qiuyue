import { classifyError, describeFailure, upstreamStatus } from '../failure-policy.js';
import { piProvider } from '../pi-accounts.js';
import { release } from 'node:os';
import type { Config } from '../config.js';
import { errorText } from '../domain.js';
import { maskInlineData } from '../prompt-itemization.js';
import { redactActionText } from '../store/conversations.js';
import { readAppVersion } from './desktop.js';

export { classifyError, upstreamStatus };

const hints = {
  auth: { en: 'Check the API key and model permissions.', zh: '请检查 API 密钥和模型访问权限。' },
  quota_or_rate_limit: { en: 'Check available credit and request limits.', zh: '请检查余额、配额和请求频率。' },
  not_found: { en: 'Check the API base URL and model ID.', zh: '请检查接口地址和模型 ID。' },
  network: { en: 'Check the connection, proxy and server address.', zh: '请检查网络连接、代理和服务地址。' },
  server_error: { en: 'The service returned a server error. Check its status.', zh: '服务端出现错误，请检查服务状态。' },
  rejected: { en: 'Check the input and attachment size.', zh: '请检查消息内容和附件大小。' },
  timeout: { en: 'Check the model response time and the thinking time limit.', zh: '请检查模型响应速度和思考时限。' },
  unknown: { en: 'Check the error details and model settings.', zh: '请查看错误详情和模型设置。' },
};

export type ErrorCategory = keyof typeof hints;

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

const operations = {
  model: { en: 'Model test', zh: '模型测试' },
  models: { en: 'Model list request', zh: '获取模型列表' },
  main: { en: 'Main model request', zh: '主模型请求' },
  review: { en: 'Memory review', zh: '记忆复盘' },
  compaction: { en: 'Context compaction', zh: '上下文压缩' },
  runtime: { en: 'Runtime operation', zh: '运行时操作' },
  service: { en: 'Daemon service', zh: '守护进程' },
  recall: { en: 'Memory recall', zh: '记忆召回' },
};

const recallSteps = {
  rerank: { en: 'Automatic memory reranking', zh: '自动记忆重排' },
  search_rerank: { en: 'Memory search reranking', zh: '记忆搜索重排' },
  search: { en: 'Semantic memory search', zh: '记忆语义搜索' },
  describe: { en: 'Memory description backfill', zh: '记忆描述补全' },
  message: { en: 'Message embedding', zh: '消息向量化' },
  memory: { en: 'Memory embedding', zh: '记忆向量化' },
  historical: { en: 'Historical memory indexing', zh: '历史记忆索引' },
  gallery: { en: 'Gallery indexing', zh: '画廊索引' },
};
type RecallStage = keyof typeof recallSteps;

export function isRecallStage(value: unknown): value is RecallStage {
  return typeof value === 'string' && Object.hasOwn(recallSteps, value);
}

const fallbacks: Partial<Record<RecallStage, { en: string; zh: string }>> = {
  rerank: { en: 'This turn used vector recall instead.', zh: '本轮已回退到向量召回。' },
  search_rerank: { en: 'Search kept the original order.', zh: '本次搜索已保留原排序。' },
  search: { en: 'Search used keywords instead.', zh: '本次已回退到关键词搜索。' },
};

interface ErrorContext {
  target: keyof typeof operations;
  stage?: RecallStage;
  latencyMs?: number;
  billingMode?: 'api' | 'subscription';
  provider?: string;
  retryAt?: number;
  quotaExceeded?: boolean;
}

const failures = {
  auth: { en: 'was denied access', zh: '未获授权' },
  quota_or_rate_limit: { en: 'hit a quota or rate limit', zh: '触发额度或频率限制' },
  not_found: { en: 'could not find the requested resource', zh: '未找到请求的资源' },
  rejected: { en: 'was rejected', zh: '被拒绝' },
  server_error: { en: 'received a server error', zh: '遇到服务端错误' },
  network: { en: 'could not complete the connection', zh: '连接失败' },
  timeout: { en: 'timed out', zh: '超时' },
  unknown: { en: 'failed', zh: '失败' },
};

function issueHint(context: ErrorContext, category: ErrorCategory, timedOut: boolean, status: number | null) {
  const { target, stage, quotaExceeded, billingMode } = context;
  const pi = piProvider(context.provider);
  if (pi && category === 'auth') return {
    en: `Check your ${pi.label} sign-in and model permissions.`,
    zh: `请检查 ${pi.label} 登录状态和模型访问权限。`,
  };
  if ((target === 'model' || target === 'models') && !timedOut) return hints[category];
  if (target === 'main' && quotaExceeded !== undefined) return quotaExceeded
    ? { en: 'ChatGPT plan limit reached.', zh: '已达到 ChatGPT 订阅限额。' }
    : { en: 'ChatGPT subscription unavailable.', zh: 'ChatGPT 订阅暂时不可用。' };
  if (target === 'main' && category === 'timeout') return { en: 'The main thought exceeded its time limit.', zh: '主思考超出时间限制。' };
  const step = stage ? recallSteps[stage] : operations[target];
  const fallback = stage && fallbacks[stage];
  const reason = failures[timedOut ? 'timeout' : category];
  const plan = billingMode === 'subscription' && category === 'auth';
  return {
    en: step.en + ' ' + reason.en + (status ? ` (HTTP ${status})` : '') + '.' + (fallback ? ' ' + fallback.en : '')
      + (plan ? ' Check your ChatGPT sign-in.' : ''),
    zh: step.zh + reason.zh + (status ? `（HTTP ${status}）` : '') + (fallback ? '，' + fallback.zh : '。')
      + (plan ? '请检查 ChatGPT 登录状态。' : ''),
  };
}

export function diagnoseError(error: unknown, secrets: readonly string[], context: ErrorContext) {
  const { category: errorCategory, status, retryAt: providerRetryAt } = describeFailure(error);
  const rawDetail = safeDetail(errorText(error), secrets);
  const retryAt = context.retryAt ?? providerRetryAt ?? (error && typeof error === 'object' && 'retryAt' in error && typeof error.retryAt === 'number' ? error.retryAt : null);
  const requestTimedOut = errorCategory === 'network' && /\b(?:timeout(?:error)?|timed out|ETIMEDOUT|UND_ERR_\w+_TIMEOUT)\b/i.test(rawDetail);
  const hint = issueHint(context, errorCategory, requestTimedOut, status);
  return {
    errorCategory, category: errorCategory, upstreamStatus: status, requestTimedOut,
    target: context.target, stage: context.stage, latencyMs: context.latencyMs, billingMode: context.billingMode ?? null,
    ...(context.provider && { provider: context.provider }),
    retryAt: Number.isSafeInteger(retryAt) ? retryAt : null, quotaExceeded: context.quotaExceeded ?? null,
    hint, rawDetail, safeDetail: rawDetail,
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
