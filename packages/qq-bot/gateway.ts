import type { QqBotTokenManager } from './auth.js';

// Tencent Gateway v2 close-code policy:
// - Fatal (stop reconnecting): invalid shard/sharding/version/intents, bot offline/banned.
// - 4004 (auth failed): refresh OAuth2 token & re-identify with bounded retries (fatal for fixed static/bot secrets or repeated failures).
// - Reset session (re-identify with Op 2): 1000/1001/4003/4004/4005/4006 (invalid session)/4007 (invalid seq).
// - Resumable (try Op 6 RESUME first): 4009 (session timed out), 4008, 1006, 4000, etc.
const FATAL_CLOSE_CODES = new Set([4010, 4011, 4012, 4013, 4014, 4914, 4915]);
const RESET_SESSION_CLOSE_CODES = new Set([1000, 1001, 4003, 4004, 4005, 4006, 4007]);
const MAX_CONSECUTIVE_AUTH_FAILURES = 3;

export function validateQqBotGatewayUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('qq-bot.gatewayUrl must be a valid ws:// or wss:// URL.');
  }
  if (!['ws:', 'wss:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
    throw new Error('qq-bot.gatewayUrl must be a ws:// or wss:// URL without credentials or fragment.');
  }
  return parsed.href;
}

export interface QqBotGatewayOptions {
  readonly resolveGatewayUrl: (signal?: AbortSignal) => Promise<string>;
  readonly tokenManager: QqBotTokenManager;
  readonly intents: number;
  readonly onDispatch: (eventName: string, data: any, seq: number | null, eventId?: string) => void | Promise<void>;
  readonly onReconnect?: (resumed: boolean) => void;
  readonly onStateChange?: (connected: boolean) => void;
  readonly onFatalClose?: (code: number, message: string) => void;
  readonly onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
  readonly WebSocketImpl?: typeof WebSocket;
  readonly connectTimeoutMs?: number;
  readonly reconnectBaseDelayMs?: number;
}

interface GatewayPayload {
  op: number;
  d: any;
  s?: number | null;
  t?: string | null;
  id?: string;
}

export class QqBotGatewayClient {
  private socket?: WebSocket;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private initialHeartbeatTimer?: ReturnType<typeof setTimeout>;
  private handshakeTimer?: ReturnType<typeof setTimeout>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private seq: number | null = null;
  private sessionId?: string;
  private awaitingAck = false;
  private closed = false;
  private reconnectAttempt = 0;
  private consecutiveAuthFailures = 0;
  private readyResolved = false;
  private lifetimeSignal?: AbortSignal;
  private abortHandler?: () => void;

  constructor(private readonly options: QqBotGatewayOptions) {}

  private safeLog(level: 'info' | 'warn' | 'error', message: string) {
    try {
      this.options.onLog?.(level, message);
    } catch {
      /* never let diagnostic logging crash gateway recovery */
    }
  }

  private clearHandshakeTimer() {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }
  }

  private clearHeartbeat() {
    if (this.initialHeartbeatTimer) {
      clearTimeout(this.initialHeartbeatTimer);
      this.initialHeartbeatTimer = undefined;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.awaitingAck = false;
  }

  private clearReconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private sendPayload(payload: { op: number; d: unknown }) {
    const ws = this.socket;
    if (!ws || ws.readyState !== 1) return;
    ws.send(JSON.stringify(payload));
  }

  private sendHeartbeat() {
    if (this.awaitingAck) {
      this.safeLog('warn', 'QQ Bot gateway heartbeat ACK missed; reconnecting.');
      this.clearHeartbeat();
      try {
        this.socket?.close(4000, 'Heartbeat timeout');
      } catch {
        /* ignore */
      }
      return;
    }
    this.awaitingAck = true;
    this.sendPayload({ op: 1, d: this.seq });
  }

  private startHeartbeat(intervalMs: number) {
    this.clearHeartbeat();
    const interval = Math.max(50, Math.floor(intervalMs));
    const firstDelay = Math.max(10, Math.min(interval, Math.floor(interval * (0.2 + Math.random() * 0.5))));
    this.initialHeartbeatTimer = setTimeout(() => {
      this.initialHeartbeatTimer = undefined;
      if (this.closed) return;
      this.sendHeartbeat();
      this.heartbeatTimer = setInterval(() => {
        if (this.closed) {
          this.clearHeartbeat();
          return;
        }
        this.sendHeartbeat();
      }, interval);
      this.heartbeatTimer.unref?.();
    }, firstDelay);
    this.initialHeartbeatTimer.unref?.();
  }

  private scheduleReconnect(onReady?: () => void, onFail?: (error: Error) => void) {
    if (this.closed || this.lifetimeSignal?.aborted) return;
    this.clearReconnect();
    const baseDelay = Math.max(10, this.options.reconnectBaseDelayMs ?? 1000);
    const delayMs = Math.min(30_000, baseDelay * Math.pow(2, Math.min(this.reconnectAttempt, 5)));
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closed || this.lifetimeSignal?.aborted) return;
      void this.openSocket(onReady, onFail);
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private async openSocket(onReady?: () => void, onFail?: (error: Error) => void): Promise<void> {
    if (this.closed || this.lifetimeSignal?.aborted) {
      onFail?.(new Error('QQ Bot gateway stopped before connecting.'));
      return;
    }
    this.clearHeartbeat();
    this.clearHandshakeTimer();

    let url: string;
    let authToken: string;
    try {
      url = validateQqBotGatewayUrl(await this.options.resolveGatewayUrl(this.lifetimeSignal));
      authToken = await this.options.tokenManager.authorizationHeader(this.lifetimeSignal);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      if (!this.readyResolved) onFail?.(err);
      else {
        this.safeLog('warn', `QQ Bot gateway preparation failed: ${err.message}`);
        this.scheduleReconnect();
      }
      return;
    }

    if (this.closed || this.lifetimeSignal?.aborted) {
      onFail?.(new Error('QQ Bot gateway stopped before opening WebSocket.'));
      return;
    }

    const WsCtor = this.options.WebSocketImpl ?? globalThis.WebSocket;
    let ws: WebSocket;
    try {
      ws = new WsCtor(url);
    } catch {
      const error = new Error('Failed to open QQ Bot gateway WebSocket.');
      if (!this.readyResolved) onFail?.(error);
      else this.scheduleReconnect();
      return;
    }
    this.socket = ws;

    const handshakeTimeoutMs = Math.max(100, this.options.connectTimeoutMs ?? 20_000);
    this.handshakeTimer = setTimeout(() => {
      if (this.socket !== ws || this.closed) return;
      this.handshakeTimer = undefined;
      this.clearHeartbeat();
      this.socket = undefined;
      this.options.onStateChange?.(false);
      try {
        ws.close(4000, 'Handshake timeout');
      } catch {
        /* ignore */
      }
      const message = `QQ Bot gateway handshake timed out after ${handshakeTimeoutMs}ms before READY/RESUMED.`;
      if (!this.readyResolved) {
        onFail?.(new Error(message));
      } else {
        this.safeLog('warn', `${message} Scheduling reconnect.`);
        this.scheduleReconnect();
      }
    }, handshakeTimeoutMs);
    this.handshakeTimer.unref?.();

    let socketAborted = false;
    let dispatchChain: Promise<void> = Promise.resolve();
    let pendingAsyncDispatches = 0;

    const abortForDispatchFailure = (eventName: string, error: unknown) => {
      if (socketAborted) return;
      socketAborted = true;
      const err = error instanceof Error ? error : new Error(String(error));
      if (this.socket === ws) {
        this.clearHeartbeat();
        this.clearHandshakeTimer();
        this.socket = undefined;
        try {
          this.options.onStateChange?.(false);
        } catch {
          /* ignore */
        }
        try {
          ws.close(4000, 'Dispatch failed');
        } catch {
          /* ignore */
        }
        this.safeLog(
          'error',
          `QQ Bot gateway dispatch failed for ${eventName}: ${err.message}; reconnecting to resume from seq ${this.seq ?? 'null'}.`,
        );
        if (!this.readyResolved) {
          onFail?.(err);
        } else {
          this.scheduleReconnect();
        }
      } else {
        this.safeLog(
          'error',
          `QQ Bot gateway dispatch failed for ${eventName}: ${err.message}.`,
        );
      }
    };

    const advanceSeqIfActive = (candidateSeq: number | null) => {
      if (socketAborted || this.socket !== ws || this.closed) return;
      if (candidateSeq !== null && (this.seq === null || candidateSeq > this.seq)) {
        this.seq = candidateSeq;
      }
    };

    const invokeDispatch = (eventName: string, data: any, candidateSeq: number | null, eventId?: string) => {
      if (socketAborted || this.socket !== ws || this.closed) return;

      const runOne = () => {
        if (socketAborted || this.socket !== ws || this.closed) return;
        try {
          const result = this.options.onDispatch(eventName, data, candidateSeq, eventId);
          if (result && typeof (result as PromiseLike<void>).then === 'function') {
            pendingAsyncDispatches++;
            const p = Promise.resolve(result).then(
              () => {
                advanceSeqIfActive(candidateSeq);
              },
              error => {
                abortForDispatchFailure(eventName, error);
              },
            ).finally(() => {
              pendingAsyncDispatches--;
            });
            dispatchChain = p;
            return;
          }
          advanceSeqIfActive(candidateSeq);
        } catch (error) {
          abortForDispatchFailure(eventName, error);
        }
      };

      if (pendingAsyncDispatches > 0) {
        pendingAsyncDispatches++;
        dispatchChain = dispatchChain.then(async () => {
          if (socketAborted || this.socket !== ws || this.closed) return;
          try {
            await this.options.onDispatch(eventName, data, candidateSeq, eventId);
            advanceSeqIfActive(candidateSeq);
          } catch (error) {
            abortForDispatchFailure(eventName, error);
          }
        }).finally(() => {
          pendingAsyncDispatches--;
        });
        return;
      }

      runOne();
    };

    const handleFrame = (raw: string) => {
      if (socketAborted || this.socket !== ws || this.closed) return;
      let payload: GatewayPayload;
      try {
        payload = JSON.parse(raw) as GatewayPayload;
      } catch {
        return;
      }

      const frameSeq = typeof payload.s === 'number' ? payload.s : null;

      switch (payload.op) {
        case 10: {
          // HELLO
          if (frameSeq !== null) this.seq = frameSeq;
          const interval = Number(payload.d?.heartbeat_interval);
          if (Number.isFinite(interval) && interval > 0) this.startHeartbeat(interval);
          if (this.sessionId && this.seq !== null) {
            this.sendPayload({
              op: 6, // RESUME
              d: { token: authToken, session_id: this.sessionId, seq: this.seq },
            });
          } else {
            this.sendPayload({
              op: 2, // IDENTIFY
              d: {
                token: authToken,
                intents: this.options.intents,
                shard: [0, 1],
                properties: {
                  $os: process.platform,
                  $browser: 'qiuyue-os',
                  $device: 'qiuyue-os',
                },
              },
            });
          }
          break;
        }
        case 1: {
          // HEARTBEAT request
          if (frameSeq !== null) this.seq = frameSeq;
          this.sendPayload({ op: 1, d: this.seq });
          break;
        }
        case 11: {
          // HEARTBEAT_ACK
          if (frameSeq !== null) this.seq = frameSeq;
          this.awaitingAck = false;
          break;
        }
        case 7: {
          // RECONNECT
          this.clearHeartbeat();
          this.clearHandshakeTimer();
          try {
            ws.close(4000, 'Server requested reconnect');
          } catch {
            /* ignore */
          }
          break;
        }
        case 9: {
          // INVALID_SESSION
          const resumable = payload.d === true;
          if (!resumable) {
            this.sessionId = undefined;
            this.seq = null;
          }
          this.clearHeartbeat();
          this.clearHandshakeTimer();
          try {
            ws.close(4000, 'Invalid session');
          } catch {
            /* ignore */
          }
          break;
        }
        case 0: {
          // DISPATCH
          const eventName = typeof payload.t === 'string' ? payload.t : '';
          if (!eventName) {
            if (frameSeq !== null) this.seq = frameSeq;
            break;
          }
          if (eventName === 'READY') {
            this.clearHandshakeTimer();
            this.sessionId = typeof payload.d?.session_id === 'string' ? payload.d.session_id : undefined;
            if (frameSeq !== null) this.seq = frameSeq;
            const wasReady = this.readyResolved;
            this.readyResolved = true;
            this.reconnectAttempt = 0;
            this.consecutiveAuthFailures = 0;
            this.options.onStateChange?.(true);
            onReady?.();
            if (wasReady) this.options.onReconnect?.(false);
            invokeDispatch(eventName, payload.d, frameSeq, payload.id);
            break;
          }
          if (eventName === 'RESUMED') {
            this.clearHandshakeTimer();
            if (frameSeq !== null) this.seq = frameSeq;
            this.reconnectAttempt = 0;
            this.consecutiveAuthFailures = 0;
            this.options.onStateChange?.(true);
            this.options.onReconnect?.(true);
            break;
          }
          invokeDispatch(eventName, payload.d, frameSeq, payload.id);
          break;
        }
        default:
          if (frameSeq !== null) this.seq = frameSeq;
          break;
      }
    };

    ws.addEventListener('message', (event: MessageEvent) => {
      if (typeof event.data === 'string') {
        handleFrame(event.data);
      } else if (event.data instanceof ArrayBuffer) {
        handleFrame(Buffer.from(event.data).toString('utf8'));
      } else if (ArrayBuffer.isView(event.data)) {
        handleFrame(Buffer.from(event.data.buffer, event.data.byteOffset, event.data.byteLength).toString('utf8'));
      }
    });

    ws.addEventListener('error', () => {
      if (this.socket !== ws || this.closed) return;
      if (!this.readyResolved) {
        this.clearHandshakeTimer();
        onFail?.(new Error('QQ Bot gateway WebSocket error before READY.'));
      }
    });

    ws.addEventListener('close', (event: CloseEvent) => {
      if (this.socket !== ws) return;
      this.socket = undefined;
      this.clearHeartbeat();
      this.clearHandshakeTimer();
      this.options.onStateChange?.(false);
      if (this.closed || this.lifetimeSignal?.aborted) return;
      const code = Number(event?.code ?? 1006);

      if (FATAL_CLOSE_CODES.has(code)) {
        this.closed = true;
        const message = `QQ Bot gateway closed with fatal code ${code} (check AppID, AppSecret, and granted intents).`;
        this.safeLog('error', message);
        this.options.onFatalClose?.(code, message);
        if (!this.readyResolved) onFail?.(new Error(message));
        return;
      }

      if (code === 4004) {
        this.sessionId = undefined;
        this.seq = null;
        this.consecutiveAuthFailures++;
        if (!this.options.tokenManager.supportsRefresh || this.consecutiveAuthFailures > MAX_CONSECUTIVE_AUTH_FAILURES) {
          this.closed = true;
          const message = `QQ Bot gateway authentication failed (code 4004) after ${this.consecutiveAuthFailures} attempt(s); stopping reconnect.`;
          this.safeLog('error', message);
          this.options.onFatalClose?.(code, message);
          if (!this.readyResolved) onFail?.(new Error(message));
          return;
        }
        this.options.tokenManager.invalidate();
        this.safeLog('warn', `QQ Bot gateway auth failed (code 4004, attempt ${this.consecutiveAuthFailures}/${MAX_CONSECUTIVE_AUTH_FAILURES}); refreshing token and reconnecting.`);
        if (!this.readyResolved) {
          this.scheduleReconnect(onReady, onFail);
        } else {
          this.scheduleReconnect();
        }
        return;
      }

      if (RESET_SESSION_CLOSE_CODES.has(code)) {
        this.sessionId = undefined;
        this.seq = null;
      }
      if (!this.readyResolved) {
        onFail?.(new Error(`QQ Bot gateway closed before READY (code ${code}).`));
        return;
      }
      this.safeLog('warn', `QQ Bot gateway disconnected (code ${code}); scheduling reconnect.`);
      this.scheduleReconnect();
    });
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.closed) throw new Error('QQ Bot gateway client is closed.');
    this.lifetimeSignal = signal;
    if (signal) {
      if (signal.aborted) throw new Error('QQ Bot gateway startup aborted.');
      this.abortHandler = () => this.close();
      signal.addEventListener('abort', this.abortHandler, { once: true });
    }

    const timeoutMs = Math.max(100, this.options.connectTimeoutMs ?? 20_000);
    await new Promise<void>((resolveReady, rejectReady) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) rejectReady(err);
        else resolveReady();
      };
      const timer = setTimeout(() => {
        this.close();
        finish(new Error(`QQ Bot gateway did not become READY within ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref?.();
      void this.openSocket(
        () => finish(),
        error => {
          this.close();
          finish(error);
        },
      );
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.clearHeartbeat();
    this.clearHandshakeTimer();
    this.clearReconnect();
    this.options.onStateChange?.(false);
    if (this.lifetimeSignal && this.abortHandler) {
      this.lifetimeSignal.removeEventListener('abort', this.abortHandler);
      this.abortHandler = undefined;
    }
    const ws = this.socket;
    this.socket = undefined;
    if (ws) {
      try {
        ws.close(1000, 'Shutdown');
      } catch {
        /* ignore */
      }
    }
  }
}
