import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { signWebhookValidation, verifyWebhookSignature } from './auth.js';

const MAX_WEBHOOK_BODY_BYTES = 2_000_000;
const DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS = 300;

export interface QqBotWebhookOptions {
  readonly host: string;
  readonly port: number;
  readonly path: string;
  readonly secret: string;
  readonly onDispatch: (eventName: string, data: any, seq: number | null, eventId?: string) => void;
  readonly onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** Maximum allowed clock skew for X-Signature-Timestamp in seconds (0 disables replay check). Default 300. */
  readonly maxTimestampSkewSeconds?: number;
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

    let payload: WebhookPayload;
    try {
      payload = JSON.parse(rawBody.toString('utf8')) as WebhookPayload;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON payload' });
      return;
    }

    // OpCode 13: Tencent URL validation challenge. Tencent signs this request too when headers are present;
    // verify if headers exist, and always return Ed25519 signature over `event_ts + plain_token`.
    if (payload.op === 13) {
      if (signature || timestamp) {
        if (!signature || !timestamp || !verifyWebhookSignature(this.options.secret, timestamp, rawBody, signature)) {
          sendJson(res, 401, { error: 'Invalid webhook signature' });
          return;
        }
      }
      const plainToken = typeof payload.d?.plain_token === 'string' ? payload.d.plain_token : '';
      const eventTs = typeof payload.d?.event_ts === 'string' ? payload.d.event_ts : '';
      if (!plainToken || !eventTs) {
        sendJson(res, 400, { error: 'Missing plain_token or event_ts' });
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
    if (this.maxSkewSeconds > 0) {
      const parsedTs = Number(timestamp);
      if (!Number.isFinite(parsedTs) || Math.abs(this.nowSeconds() - parsedTs) > this.maxSkewSeconds) {
        sendJson(res, 401, { error: 'Stale or invalid webhook timestamp' });
        return;
      }
    }
    if (!verifyWebhookSignature(this.options.secret, timestamp, rawBody, signature)) {
      sendJson(res, 401, { error: 'Invalid Ed25519 signature' });
      return;
    }

    if (payload.op === 0) {
      const eventName = typeof payload.t === 'string' ? payload.t : '';
      if (eventName) {
        try {
          this.options.onDispatch(eventName, payload.d, typeof payload.s === 'number' ? payload.s : null, payload.id);
        } catch (error) {
          this.options.onLog?.('error', `QQ Bot webhook dispatch failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      // OpCode 12: HTTP Callback ACK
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
        this.options.onLog?.('error', `QQ Bot webhook error: ${error instanceof Error ? error.message : String(error)}`);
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
