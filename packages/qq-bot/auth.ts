import {
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { ActionNotDispatchedError, NativeApiError } from '../../src/app-sdk.js';

export const DEFAULT_QQ_BOT_PROD_API_URL = 'https://api.sgroup.qq.com';
export const DEFAULT_QQ_BOT_SANDBOX_API_URL = 'https://sandbox.api.sgroup.qq.com';
export const DEFAULT_QQ_BOT_TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';

// RFC 8410 PKCS#8 DER prefix for a raw 32-byte Ed25519 private seed.
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export function validateHttpUrl(raw: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} must be a valid HTTP/HTTPS URL.`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`${label} must be an HTTP/HTTPS URL without credentials, query, or fragment.`);
  }
  return parsed.href.replace(/\/+$/, '');
}

export function resolveQqBotApiBaseUrl(apiBaseUrl: unknown, sandbox: boolean): string {
  if (typeof apiBaseUrl === 'string' && apiBaseUrl.trim()) {
    return validateHttpUrl(apiBaseUrl.trim(), 'qq-bot.apiBaseUrl');
  }
  return sandbox ? DEFAULT_QQ_BOT_SANDBOX_API_URL : DEFAULT_QQ_BOT_PROD_API_URL;
}

/**
 * Derive Tencent QQ Bot's 32-byte Ed25519 seed from `appSecret` by repeating
 * the UTF-8 secret until at least 32 bytes and taking the first 32 bytes.
 */
export function deriveEd25519Seed(secret: string): Buffer {
  const bytes = Buffer.from(secret, 'utf8');
  if (bytes.length === 0) {
    throw new Error('QQ Bot secret must be non-empty to derive Ed25519 keys.');
  }
  const seed = Buffer.alloc(32);
  for (let offset = 0; offset < 32; offset += bytes.length) {
    bytes.copy(seed, offset, 0, Math.min(bytes.length, 32 - offset));
  }
  return seed;
}

export function deriveEd25519KeyPair(secret: string): { privateKey: KeyObject; publicKey: KeyObject } {
  const seed = deriveEd25519Seed(secret);
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const publicKey = createPublicKey(privateKey);
  return { privateKey, publicKey };
}

/** Compute the hex Ed25519 signature for Tencent Webhook OpCode 13 URL validation (`event_ts + plain_token`). */
export function signWebhookValidation(secret: string, eventTs: string, plainToken: string): string {
  const { privateKey } = deriveEd25519KeyPair(secret);
  const message = Buffer.from(`${eventTs}${plainToken}`, 'utf8');
  return cryptoSign(null, message, privateKey).toString('hex');
}

/** Verify Tencent Webhook request headers (`X-Signature-Ed25519` over `X-Signature-Timestamp + rawBody`). */
export function verifyWebhookSignature(
  secret: string,
  timestamp: string,
  rawBody: Buffer,
  signatureHex: string,
): boolean {
  if (!timestamp || !/^[0-9a-f]{128}$/i.test(signatureHex)) return false;
  try {
    const { publicKey } = deriveEd25519KeyPair(secret);
    const sig = Buffer.from(signatureHex, 'hex');
    const payload = Buffer.concat([Buffer.from(timestamp, 'utf8'), rawBody]);
    return cryptoVerify(null, payload, publicKey, sig);
  } catch {
    return false;
  }
}

export type QqBotAuthMode = 'oauth2' | 'static' | 'bot';

export interface QqBotTokenManagerOptions {
  readonly appId: string;
  readonly secret: string;
  readonly authMode?: QqBotAuthMode;
  readonly tokenUrl?: string;
  readonly fetcher?: typeof fetch;
  readonly now?: () => number;
  /** Proactively refresh this many ms before token expiration (default 60_000). */
  readonly refreshBufferMs?: number;
}

export class QqBotTokenManager {
  private readonly authMode: QqBotAuthMode;
  private readonly tokenUrl: string;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly refreshBufferMs: number;
  private cachedToken?: string;
  private expiresAt = 0;
  private inflight?: Promise<string>;

  constructor(private readonly options: QqBotTokenManagerOptions) {
    this.authMode = options.authMode ?? 'oauth2';
    this.tokenUrl = validateHttpUrl(options.tokenUrl ?? DEFAULT_QQ_BOT_TOKEN_URL, 'qq-bot.tokenUrl');
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.refreshBufferMs = Math.max(1000, options.refreshBufferMs ?? 60_000);
  }

  get supportsRefresh(): boolean {
    return this.authMode === 'oauth2';
  }

  /** Redact the configured AppSecret, active OAuth token, and auth header values from diagnostic strings. */
  redactSecrets(input: string): string {
    let out = input;
    if (this.options.secret) out = out.split(this.options.secret).join('[REDACTED]');
    if (this.cachedToken) out = out.split(this.cachedToken).join('[REDACTED]');
    out = out.replace(/\b(QQBot|Bot|Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]');
    return out;
  }

  invalidate(): void {
    this.cachedToken = undefined;
    this.expiresAt = 0;
  }

  /** Format the `Authorization` header value (`QQBot <token>` for OAuth2/static or `Bot <appId>.<token>` for legacy bot auth). */
  async authorizationHeader(signal?: AbortSignal, forceRefresh = false): Promise<string> {
    if (this.authMode === 'bot') {
      if (!this.options.secret) {
        throw new ActionNotDispatchedError('QQ Bot secret is not configured.');
      }
      return `Bot ${this.options.appId}.${this.options.secret}`;
    }
    const token = await this.getAccessToken(signal, forceRefresh);
    return `QQBot ${token}`;
  }

  async getAccessToken(signal?: AbortSignal, forceRefresh = false): Promise<string> {
    if (!this.options.secret) {
      throw new ActionNotDispatchedError('QQ Bot secret is not configured.');
    }
    if (this.authMode !== 'oauth2') {
      return this.options.secret;
    }
    const now = this.now();
    if (!forceRefresh && this.cachedToken && now + this.refreshBufferMs < this.expiresAt) {
      return this.cachedToken;
    }
    if (forceRefresh) this.invalidate();
    if (this.inflight) return this.inflight;

    this.inflight = this.fetchAccessToken(signal).finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async fetchAccessToken(signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) {
      throw new ActionNotDispatchedError('QQ Bot token request aborted before dispatch.');
    }
    let response: Response;
    try {
      response = await this.fetcher(this.tokenUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          appId: this.options.appId,
          clientSecret: this.options.secret,
        }),
        signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
        redirect: 'error',
      });
    } catch {
      throw new ActionNotDispatchedError('Failed to reach QQ Bot getAppAccessToken endpoint.');
    }

    let body: Record<string, unknown> | undefined;
    try {
      const text = await response.text();
      body = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    } catch {
      body = undefined;
    }

    if (!response.ok) {
      const message = typeof body?.message === 'string'
        ? this.redactSecrets(body.message).slice(0, 400)
        : `QQ Bot token exchange failed with HTTP ${response.status}.`;
      const safeCode = typeof body?.code === 'number' && Number.isFinite(body.code)
        ? body.code
        : typeof body?.code === 'string' && body.code.trim()
          ? this.redactSecrets(body.code.trim()).slice(0, 128)
          : undefined;
      throw new NativeApiError(
        { status: response.status, ...(safeCode !== undefined ? { code: safeCode } : {}), message },
        message,
        'failed',
      );
    }

    const token = typeof body?.access_token === 'string' ? body.access_token.trim() : '';
    const expiresIn = Number(body?.expires_in);
    if (!token || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      throw new NativeApiError(
        { status: response.status, message: 'QQ Bot token endpoint returned an invalid access_token payload.' },
        'QQ Bot token endpoint returned an invalid access_token payload.',
        'failed',
      );
    }

    this.cachedToken = token;
    this.expiresAt = this.now() + Math.floor(expiresIn * 1000);
    return token;
  }
}
