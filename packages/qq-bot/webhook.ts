import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { signWebhookValidation, verifyWebhookSignature } from './auth.js';

const MAX_WEBHOOK_BODY_BYTES = 2_000_000;
const DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS = 300;
// Strict domain separation for Op 13 URL validation:
// Op 0 callbacks are always JSON objects (`{...}`). Restricting `plain_token` to opaque token characters
// (strictly excluding `{`, `}`, `"`, `:`, whitespace) and `event_ts` to ASCII digits mathematically prevents
// Op 13 from ever acting as a signing oracle for forged Op 0 webhook payloads.
const OP13_PLAIN_TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{1,256}$/;
const OP13_EVENT_TS_PATTERN = /^\d{9,13}$/;

export interface QqBotWebhookOptions {
  readonly host: string;
  readonly port: number;
  readonly path: string;
  readonly secret: string;
  readonly onDispatch: (eventName: string, data: any, seq: number | null, eventId?: string) => void | Promise<void>;
  readonly onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** Maximum allowed clock skew for X-Signature-Timestamp / Op 13 event_ts in seconds (0 disables replay check). Default 300. */
  readonly maxTimestampSkewSeconds?: number;
  /** Require valid Ed25519 signature headers on Op 13 URL validation challenges too (default false for standard Tencent enrollment). */
  readonly requireSignedValidation?: boolean;
  readonly nowSeconds?: () => number;
}

interface WebhookPayload {
  op?: number;
  d?: any;
  s?: number | null;
  t?: string | null;
  id?: string;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(json),
  });
  res.end(json);
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw Object.assign(new Error('Webhook payload too large.'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export class QqBotWebhookServer {
  private server?: Server;
  private boundPort?: number;
  private closed = false;
  private readonly expectedPath: string;
  private readonly maxSkewSeconds: number;
  private readonly nowSeconds: () => number;

  constructor(private readonly options: QqBotWebhookOptions) {
    this.expectedPath = options.path.startsWith('/') ? options.path : `/${options.path}`;
    this.maxSkewSeconds = options.maxTimestampSkewSeconds ?? DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS;
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  get address(): { host: string; port: number; path: string } | undefined {
    if (this.boundPort === undefined) return undefined;
    return { host: this.options.host, port: this.boundPort, path: this.expectedPath };
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reqUrl = new URL(req.url ?? '/', 'http://localhost');
    if (reqUrl.pathname !== this.expectedPath) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    let rawBody: Buffer;
    try {
      rawBody = await readBody(req, MAX_WEBHOOK_BODY_BYTES);
    } catch (error) {
      const status = Number((error as { statusCode?: number }).statusCode ?? 400);
      sendJson(res, status, { error: status === 413 ? 'Payload too large' : 'Failed to read request body' });
      return;
    }

    const sigHeader = req.headers['x-signature-ed25519'];
    const tsHeader = req.headers['x-signature-timestamp'];
    const signature = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;
    const timestamp = Array.isArray(tsHeader) ? tsHeader[0] : tsHeader;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON payload' });
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendJson(res, 400, { error: 'Webhook payload must be a JSON object' });
      return;
    }
    const payload = parsed as WebhookPayload;

    const isFreshTimestamp = (rawTs: string): boolean => {
      if (!/^\d{9,13}$/.test(rawTs)) return false;
      if (this.maxSkewSeconds <= 0) return true;
      const numeric = Number(rawTs);
      if (!Number.isFinite(numeric)) return false;
      const seconds = rawTs.length >= 13 ? Math.floor(numeric / 1000) : numeric;
      return Math.abs(this.nowSeconds() - seconds) <= this.maxSkewSeconds;
    };

    // OpCode 13: Tencent URL validation challenge.
    // Enforce signature verification whenever headers are present (or requireSignedValidation=true),
    // and strictly validate event_ts freshness + opaque non-JSON plain_token charset so Op 13 cannot
    // be abused as an oracle to sign forged Op 0 JSON bodies.
    if (payload.op === 13) {
      if (this.options.requireSignedValidation && (!signature || !timestamp)) {
        sendJson(res, 401, { error: 'Missing Ed25519 signature headers for challenge validation' });
        return;
      }
      if (signature || timestamp) {
        if (!signature || !timestamp || !isFreshTimestamp(timestamp) || !verifyWebhookSignature(this.options.secret, timestamp, rawBody, signature)) {
          sendJson(res, 401, { error: 'Invalid webhook signature' });
          return;
        }
      }
      const plainToken = typeof payload.d?.plain_token === 'string' ? payload.d.plain_token : '';
      const eventTs = typeof payload.d?.event_ts === 'string' ? payload.d.event_ts : '';
      if (!OP13_PLAIN_TOKEN_PATTERN.test(plainToken) || !OP13_EVENT_TS_PATTERN.test(eventTs)) {
        sendJson(res, 400, { error: 'Invalid plain_token or event_ts for Op 13 challenge' });
        return;
      }
      if (!isFreshTimestamp(eventTs)) {
        sendJson(res, 401, { error: 'Stale Op 13 challenge event_ts' });
        return;
      }
      const responseSig = signWebhookValidation(this.options.secret, eventTs, plainToken);
      sendJson(res, 200, { plain_token: plainToken, signature: responseSig });
      return;
    }

    // All non-challenge webhook callbacks MUST pass strict Ed25519 signature & timestamp validation.
    if (!signature || !timestamp) {
      sendJson(res, 401, { error: 'Missing Ed25519 signature headers' });
      return;
    }
    if (!isFreshTimestamp(timestamp)) {
      sendJson(res, 401, { error: 'Stale or invalid webhook timestamp' });
      return;
    }
    if (!verifyWebhookSignature(this.options.secret, timestamp, rawBody, signature)) {
      sendJson(res, 401, { error: 'Invalid Ed25519 signature' });
      return;
    }

    if (payload.op === 0) {
      const eventName = typeof payload.t === 'string' ? payload.t : '';
      if (eventName) {
        try {
          await this.options.onDispatch(eventName, payload.d, typeof payload.s === 'number' ? payload.s : null, payload.id);
        } catch (error) {
          try {
            this.options.onLog?.('error', `QQ Bot webhook dispatch failed: ${error instanceof Error ? error.message : String(error)}`);
          } catch {
            /* ignore logging errors so HTTP 500 failure ACK still sends */
          }
          sendJson(res, 500, { op: 12, d: 1, error: 'Dispatch failed' });
          return;
        }
      }
      // OpCode 12: HTTP Callback ACK (sent only after durable acceptance)
      sendJson(res, 200, { op: 12, d: 0 });
      return;
    }

    sendJson(res, 200, { op: 12, d: 0 });
  }

  async start(signal?: AbortSignal): Promise<{ host: string; port: number; path: string }> {
    if (this.closed) throw new Error('QQ Bot webhook server is closed.');
    if (signal?.aborted) throw new Error('QQ Bot webhook server startup aborted.');

    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch(error => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: 'Internal webhook handler error' });
        }
        try {
          this.options.onLog?.('error', `QQ Bot webhook error: ${error instanceof Error ? error.message : String(error)}`);
        } catch {
          /* ignore */
        }
      });
    });
    this.server = server;

    if (signal) {
      signal.addEventListener('abort', () => {
        void this.close();
      }, { once: true });
    }

    await new Promise<void>((resolveStart, rejectStart) => {
      const onError = (error: Error) => {
        server.off('listening', onListening);
        rejectStart(error);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address() as AddressInfo | null;
        this.boundPort = addr?.port ?? this.options.port;
        resolveStart();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.options.port, this.options.host);
    });

    return { host: this.options.host, port: this.boundPort!, path: this.expectedPath };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>(resolveClose => {
      server.close(() => resolveClose());
    });
  }
}
