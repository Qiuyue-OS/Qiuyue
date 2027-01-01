import { api, LOCAL_ACCESS, useLayoutEffect, useMemo, useRef, useState } from './lib.js';
import { openExternalUrl } from './desktop-bridge.js';

export const DEEPSEEK_OAUTH = 'DEEPSEEK_PLATFORM_OAUTH';
export const DEEPSEEK_KEY = 'DEEPSEEK_API_KEY';
export const isDeepSeekOAuth = model => typeof model?.apiKeyEnv === 'string' && model.apiKeyEnv.trim() === DEEPSEEK_OAUTH;
export const deepSeekModel = id => ({ provider: 'deepseek', id, apiKeyEnv: DEEPSEEK_OAUTH });

const base = '/api/oauth/deepseek/';
const waiting = phase => phase === 'waiting' || phase === 'exchanging';

// The account and the attempt are independent. During a switch the old account
// can remain usable through every phase, including failed and cancelled.
export function createDeepSeekSession({ notify, onSecrets, current = () => ({}), request = api, open = openExternalUrl }) {
  const view = { status: null, apiKeySet: false, busy: false, pending: false, version: 0, outcome: null, fault: null };
  let activeSessionId, timer, expectedRevision, seq = 0, disposed = false;
  const controller = new AbortController();
  const options = { sensitive: true, signal: controller.signal };
  const post = (action, body) => request(base + action, { ...options, method: 'POST', body, timeout: 30_000 });
  const publish = patch => {
    if (disposed) return;
    Object.assign(view, patch);
    notify();
  };
  const ready = () => view.status === 'ok' && !view.busy && !view.pending && !view.observing && !view.fault && !disposed;
  // Nothing ran on the server, so there is no result to confirm or account to read again.
  const refused = error => {
    if (error?.code !== LOCAL_ACCESS) return false;
    publish({ busy: false, fault: 'local', reason: error.message });
    return true;
  };
  const schedule = () => {
    clearTimeout(timer);
    if ((activeSessionId || view.observing) && !disposed) timer = setTimeout(check, 2000);
  };

  function invalidate() {
    clearTimeout(timer);
    activeSessionId = undefined;
    ++seq;
    expectedRevision = undefined;
    publish({ status: null, fault: null, outcome: null, pending: false, busy: false, observing: false, version: view.version + 1 });
  }

  async function syncSecrets(outcome, expected) {
    const id = ++seq;
    expectedRevision = expected;
    publish({ busy: true, pending: false, fault: null, outcome, version: view.version + 1 });
    try {
      const secrets = await request('/api/secrets', options);
      if (disposed || id !== seq) return;
      if (expected && secrets.revision !== expected && current().review?.reject({ status: 409 })) return;
      expectedRevision = undefined;
      onSecrets(secrets);
      publish({ busy: false });
    } catch {
      if (id === seq) publish({ busy: false, fault: 'secrets' });
    }
  }

  function accept(data, fresh) {
    if (!['ok', 'signed_out', 'reauth_required'].includes(data?.status)) throw new Error();
    const account = { status: data.status, apiKeySet: data.apiKeySet === true, fault: null };
    const elsewhere = waiting(data.attempt?.phase);
    if (!activeSessionId) {
      const revision = current().secretRevision;
      if (revision && (data.secretRevision && data.secretRevision !== revision || fresh && fresh.revision !== revision)
        && current().review?.reject({ status: 409 })) return;
      const reset = view.status && (view.status !== account.status || Boolean(view.observing) !== elsewhere);
      publish({ ...account, observing: elsewhere, ...(reset && { outcome: null, version: view.version + 1 }) });
      if (elsewhere) schedule();
      return;
    }
    const attempt = data.attempt;
    const phase = attempt?.sessionId === activeSessionId ? attempt.phase : null;
    if (waiting(phase)) {
      publish({ ...account, busy: false, pending: true });
      return schedule();
    }
    activeSessionId = undefined;
    clearTimeout(timer);
    publish({ ...account, observing: false });
    if (phase === 'succeeded') return syncSecrets(data.status === 'ok' ? phase : 'unknown', data.secretRevision);
    if (data.secretRevision && data.secretRevision !== current().secretRevision && current().review?.reject({ status: 409 })) return;
    if (!['failed', 'expired', 'cancelled'].includes(phase)) return syncSecrets('unknown');
    publish({ busy: false, pending: false, outcome: phase });
  }

  async function check(reconcile = false) {
    if (disposed || view.busy || current().review?.blocked) return;
    if (view.fault === 'secrets') return syncSecrets(view.outcome, expectedRevision);
    const id = ++seq;
    try {
      const [data, fresh] = await Promise.all([
        request(base + 'status', options),
        reconcile === true || view.observing ? request('/api/secrets', options) : null,
      ]);
      if (!disposed && seq === id) await accept(data, fresh);
    } catch (error) {
      if (disposed || seq !== id || current().review?.reject(error)) return;
      if (!refused(error)) publish({ fault: 'status' });
      schedule();
    }
  }

  async function operate(action, { configHash, secretRevision } = {}) {
    if (disposed || view.busy || view.observing || (action === 'cancel') !== Boolean(activeSessionId)) return;
    if (action !== 'cancel' && (!configHash || !secretRevision || view.fault)) return;
    clearTimeout(timer);
    const id = ++seq; // A cancel reply supersedes any outstanding poll, even if it confirms success.
    publish({ busy: true, outcome: null, fault: null, version: view.version + 1 });
    try {
      if (action === 'cancel') {
        const data = await post(action, { sessionId: activeSessionId });
        if (!disposed && id === seq) await accept(data);
      } else if (action === 'logout') {
        const data = await post(action, { secretRevision });
        if (disposed || id !== seq) return;
        if (data?.status !== 'signed_out') throw new Error();
        publish({ status: 'signed_out' });
        await syncSecrets(['confirmed', 'not_needed'].includes(data.revocation) ? 'signed_out' : 'unconfirmed', data.secretRevision);
      } else {
        const { sessionId, authUrl } = await post('start', { configHash, secretRevision });
        if (disposed || id !== seq) return;
        const url = new URL(authUrl);
        if (typeof sessionId !== 'string' || !sessionId || url.origin !== 'https://platform.deepseek.com'
          || url.username || url.password || url.hash) throw new Error();
        activeSessionId = sessionId;
        publish({ busy: false, pending: true });
        schedule();
        // The URL only exists in this call, never in render state or a retry link.
        try {
          if (await open(authUrl, { privateUrl: true }) === false) throw new Error();
        } catch {
          if (activeSessionId === sessionId) publish({ outcome: 'open_failed' });
        }
      }
    } catch (error) {
      if (disposed || id !== seq) return;
      if (current().review?.reject(error)) return;
      if (refused(error)) return schedule();
      publish({ busy: false, outcome: error?.status === 409 ? 'changed' : 'unknown' });
      if (activeSessionId) schedule();
      else {
        if (action === 'logout') await syncSecrets(view.outcome);
        await check();
      }
    }
  }

  function dispose() {
    disposed = true;
    ++seq;
    clearTimeout(timer);
    controller.abort();
  }
  return { view, ready, check, operate, invalidate, dispose };
}

// Own the attempt above the role tabs so a tab change cannot lose a credential update.
export function useDeepSeek({ enabled, configHash, secretRevision, onSecrets, review }) {
  const [, render] = useState(0);
  const latest = useRef();
  const synced = useRef(null);
  latest.current = { onSecrets, review, secretRevision };
  const session = useMemo(() => createDeepSeekSession({
    notify: () => render(n => n + 1), current: () => latest.current,
    onSecrets: secrets => { synced.current = secrets.revision; latest.current.onSecrets(secrets); },
  }), []);
  useLayoutEffect(() => () => session.dispose(), []);
  useLayoutEffect(() => {
    if (review.blocked) { session.invalidate(); return; }
    if (!enabled || !configHash || !secretRevision) return;
    if (synced.current !== secretRevision && !session.view.pending) void session.check();
    synced.current = null;
    const reconcile = () => {
      if (!document.hidden) void session.check(true);
    };
    window.addEventListener?.('focus', reconcile);
    document.addEventListener?.('visibilitychange', reconcile);
    return () => {
      window.removeEventListener?.('focus', reconcile);
      document.removeEventListener?.('visibilitychange', reconcile);
    };
  }, [enabled, configHash, secretRevision, review.blocked]);
  return { ...session, review, secretRevision, act: action => {
    if (review.active() && !review.blocked) return session.operate(action, { configHash, secretRevision });
  } };
}
