import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { AppSetupScan } from '../app-sdk.js';
import { setupRequest } from './bot-diagnostics.js';

type Waiting = { state: 'waiting'; qrUrl: string; expiresAt: number };
export type ScanCommitResult =
  | { state: 'saved'; instanceId: string; accountId: string; restartRequired: true }
  | { state: 'failed'; code: string };
type Terminal = ScanCommitResult | { state: 'cancelled' | 'expired'; code: string };
type Commit = (accountId: string, secret: string) => ScanCommitResult;
type Session = {
  provider: AppSetupScan;
  binding: ReturnType<AppSetupScan['create']>;
  snapshot: Waiting | Terminal;
  controller: AbortController;
  timer: NodeJS.Timeout;
};

/** One owner per authenticated WebUI profile. Only the waiting snapshot contains a QR URL. */
export class AccountScans {
  private readonly sessions = new Map<string, Session>();

  async start(provider: AppSetupScan, commit: Commit) {
    const id = randomUUID();
    const controller = new AbortController();
    const session: Session = {
      provider, controller,
      snapshot: { state: 'waiting', qrUrl: '', expiresAt: Date.now() + provider.lifetimeMs },
      binding: provider.create(setupRequest(provider.origin), controller.signal),
      timer: setTimeout(() => this.finish(id, session, { state: 'expired', code: 'timeout' }), provider.lifetimeMs).unref(),
    };
    this.sessions.set(id, session);
    try {
      await this.begin(session);
      const first = { id, ...session.snapshot };
      void this.poll(id, session, commit);
      return first;
    } catch {
      this.dispose(session);
      this.sessions.delete(id);
      throw new Error('Could not start account setup.');
    }
  }

  snapshot(provider: AppSetupScan, id: string, cancel = false) {
    const session = this.sessions.get(id);
    if (!session || session.provider !== provider) return;
    if (cancel) this.finish(id, session, { state: 'cancelled', code: 'cancelled' });
    return { id, ...session.snapshot };
  }

  clear() {
    for (const session of this.sessions.values()) this.dispose(session);
    this.sessions.clear();
  }

  private dispose(session: Session) {
    clearTimeout(session.timer);
    session.controller.abort();
    session.binding.dispose();
  }

  private finish(id: string, session: Session, result: Terminal) {
    if (session.controller.signal.aborted) return;
    session.snapshot = result;
    this.dispose(session);
    session.timer = setTimeout(() => this.sessions.delete(id), 60_000).unref();
  }

  private async begin(session: Session) {
    const url = new URL(await session.binding.begin());
    session.controller.signal.throwIfAborted();
    if (session.snapshot.state !== 'waiting' || url.origin !== session.provider.origin ||
      url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid account setup URL');
    session.snapshot.qrUrl = url.href;
  }

  private async poll(id: string, session: Session, commit: Commit) {
    const { signal } = session.controller;
    try {
      while (session.snapshot.state === 'waiting' && !signal.aborted) {
        const data = await session.binding.poll();
        if (signal.aborted) return;
        if (Date.now() >= session.snapshot.expiresAt) return this.finish(id, session, { state: 'expired', code: 'timeout' });
        switch (data.state) {
          case 'waiting':
            await delay(data.delayMs, undefined, { signal, ref: false });
            break;
          case 'refresh':
            await this.begin(session);
            break;
          case 'ready':
            // No await between the cancellation check, conditional file writes and publication.
            return this.finish(id, session, commit(data.accountId, data.secret));
        }
      }
    } catch {
      this.finish(id, session, { state: 'failed', code: 'bind_failed' });
    }
  }
}
