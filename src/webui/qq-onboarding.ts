import { createDecipheriv, randomBytes, randomFillSync, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// Independent Node implementation of Tencent's Onboard wire protocol.
// Reference: tencent-connect/qqbot-agent-sdk (MIT, Copyright (c) 2025 walli)
// https://github.com/tencent-connect/qqbot-agent-sdk/blob/6163b5dc979a2f12379b1916805009075008c3c3/src/qqbot_agent_sdk/onboard.py
const host = 'https://q.qq.com';
const lifetime = 5 * 60_000;

type Waiting = { state: 'waiting'; qrUrl: string; expiresAt: number };
export type QqCommitResult =
  | { state: 'saved'; instanceId: string; accountId: string; restartRequired: true }
  | { state: 'failed'; code: string };
type Terminal = QqCommitResult | { state: 'cancelled' | 'expired'; code: string };
type QqCommit = (accountId: string, secret: string) => QqCommitResult;
type Session = {
  snapshot: Waiting | Terminal;
  key: Buffer;
  controller: AbortController;
  timer: NodeJS.Timeout;
};

async function request(method: 'create_bind_task' | 'poll_bind_result', body: object, signal: AbortSignal): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(host + '/lite/' + method, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch {
    // Only a read can ride out a transient network interruption. Never repeat task creation.
    if (method === 'poll_bind_result' && !signal.aborted) return { status: 1 };
    throw new Error('QQ request failed');
  }
  if (response.status !== 200) throw new Error('QQ request failed');
  const result = await response.json();
  if (result?.retcode !== 0 || !result.data || typeof result.data !== 'object') throw new Error('Invalid QQ response');
  return result.data;
}

function openSecret(value: unknown, key: Buffer) {
  if (typeof value !== 'string') throw new Error('Invalid credential');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length <= 28 || bytes.toString('base64') !== value) throw new Error('Invalid credential');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(-16));
  const plain = decipher.update(bytes.subarray(12, -16));
  try {
    decipher.final(); // AES-GCM emits no trailing plaintext. Authenticate before reading any of it.
    const secret = new TextDecoder('utf-8', { fatal: true }).decode(plain);
    if (!secret.trim() || /[\0\r\n]/.test(secret)) throw new Error('Invalid credential');
    return secret;
  } finally {
    plain.fill(0);
  }
}

/** One owner per authenticated WebUI profile. Only the waiting snapshot contains a QR URL. */
export class QqOnboarding {
  private readonly sessions = new Map<string, Session>();

  async start(commit: QqCommit) {
    const id = randomUUID();
    const session: Session = {
      snapshot: { state: 'waiting', qrUrl: '', expiresAt: Date.now() + lifetime },
      controller: new AbortController(), key: randomBytes(32),
      timer: setTimeout(() => this.finish(id, session, { state: 'expired', code: 'timeout' }), lifetime).unref(),
    };
    this.sessions.set(id, session);
    try {
      const task = await this.create(session);
      const first = { id, ...session.snapshot };
      void this.poll(id, session, task, commit);
      return first;
    } catch {
      this.dispose(session);
      this.sessions.delete(id);
      throw new Error('Could not start QQ onboarding.');
    }
  }

  snapshot(id: string, cancel = false) {
    const session = this.sessions.get(id);
    if (!session) return;
    if (cancel) this.finish(id, session, { state: 'cancelled', code: 'cancelled' });
    return { id, ...session.snapshot };
  }

  clear() {
    for (const session of this.sessions.values()) this.dispose(session);
    this.sessions.clear();
  }

  private dispose(session: Session) {
    clearTimeout(session.timer);
    session.key.fill(0);
    session.controller.abort();
  }

  private finish(id: string, session: Session, result: Terminal) {
    if (session.controller.signal.aborted) return;
    session.snapshot = result;
    this.dispose(session);
    session.timer = setTimeout(() => this.sessions.delete(id), 60_000).unref();
  }

  private async create(session: Session) {
    const { signal } = session.controller;
    const { task_id: task } = await request('create_bind_task', { key: session.key.toString('base64') }, signal);
    signal.throwIfAborted();
    if (session.snapshot.state !== 'waiting' || typeof task !== 'string' || !task.trim()) throw new Error('Invalid QR task');
    session.snapshot.qrUrl = host + '/qqbot/openclaw/connect.html?task_id=' + encodeURIComponent(task) + '&source=&_wv=2';
    return task;
  }

  private async poll(id: string, session: Session, task: string, commit: QqCommit) {
    const { signal } = session.controller;
    try {
      while (session.snapshot.state === 'waiting' && !signal.aborted) {
        const data = await request('poll_bind_result', { task_id: task }, signal);
        if (signal.aborted) return;
        if (Date.now() >= session.snapshot.expiresAt) return this.finish(id, session, { state: 'expired', code: 'timeout' });
        switch (data.status) {
          case 0:
          case 1:
            await delay(2000, undefined, { signal, ref: false });
            break;
          case 3:
            randomFillSync(session.key);
            task = await this.create(session);
            break;
          case 2: {
            const appId = data.bot_appid;
            if (!(typeof appId === 'string' || Number.isSafeInteger(appId)) || !/^\d{5,20}$/.test(String(appId))) {
              throw new Error('Invalid QQ account');
            }
            const secret = openSecret(data.bot_encrypt_secret, session.key);
            // No await between the cancellation check, conditional file writes and publication.
            return this.finish(id, session, commit(String(appId), secret));
          }
          default: throw new Error('Invalid QQ status');
        }
      }
    } catch {
      this.finish(id, session, { state: 'failed', code: 'bind_failed' });
    }
  }
}
