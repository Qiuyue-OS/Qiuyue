import { api, t, useLayoutEffect, useMemo, useState } from './lib.js';
import { openExternalUrl } from './desktop-bridge.js';
import { planProvider } from './setup-models.js';

const base = '/api/oauth/openai/';
const eligible = status => Boolean(status?.accountId && status.status === 'ok' && status.planEnabled && !status.quotaExceeded && !status.retryAt);
const identity = status => JSON.stringify([status?.accountId, status?.status, status?.planEnabled, status?.recovery]);
const pending = account => account?.status === 'reauth_required' && ['refresh_unknown', 'verification_pending'].includes(account.recovery);
// An already signed-out registration can be a valid sign-in target. Only
// invalidate on a new logout, removal, or loss of the pending registration.
function attemptInvalidated(attempt, previous, status) {
  if (attempt.restart && !status.registrationPending) return true;
  return [attempt.current, attempt.target].some(id => {
    if (!id) return false;
    const account = status.accounts.find(item => item.accountId === id);
    if (!account || account.status === 'revoking') return true;
    return account.status === 'signed_out' && (attempt.initial.get(id) !== 'signed_out'
      || previous.accounts.find(item => item.accountId === id)?.status !== 'signed_out');
  });
}

const accessError = error => [401, 403, 409].includes(error?.status);
const changed = () => Object.assign(new Error(t('Settings changed. Check them before continuing.', '设置已改变，请核对后继续。')), { status: 409 });
const unknown = () => new Error(t('Result unconfirmed. Check the current status before trying again.', '结果未确认，请先核对当前状态。'));

export function validStart(data) {
  try {
    const link = new URL(data.authUrl);
    const redirect = new URL(data.redirectUri);
    return Boolean(typeof data.sessionId === 'string' && data.sessionId && data.authUrl.startsWith('https://auth.openai.com/api/accounts/authorize?')
      && link.origin === 'https://auth.openai.com'
      && link.pathname === '/api/accounts/authorize' && !link.username && !link.password && !link.hash
      && link.searchParams.getAll('redirect_uri').length === 1 && link.searchParams.get('redirect_uri') === data.redirectUri
      && link.searchParams.getAll('state').length === 1 && link.searchParams.get('state')
      && redirect.origin + redirect.pathname === data.redirectUri && redirect.protocol === 'http:'
      && redirect.hostname === '127.0.0.1' && redirect.port !== '0'
      && ['/auth/openai/callback', '/auth/callback'].includes(redirect.pathname));
  } catch { return false; }
}

export function validCallback(data, value) {
  try {
    const url = new URL(value);
    return value.startsWith(data.redirectUri + '?') && url.origin + url.pathname === data.redirectUri
      && !url.hash && !url.username && !url.password && !url.searchParams.has('error')
      && ['code', 'state'].every(key => url.searchParams.getAll(key).length === 1 && url.searchParams.get(key))
      && url.searchParams.getAll('client_id').length <= 1
      && url.searchParams.get('state') === new URL(data.authUrl).searchParams.get('state');
  } catch { return false; }
}

export function planError(error) {
  switch (error?.status) {
    case 401: return t('Sign in to the management page again.', '请重新登录管理端。');
    case 403: return t('Operator access required.', '需要管理权限。');
    case 409: return changed().message;
    case 503: return t('Temporarily unavailable. Check the status later.', '服务暂时不可用，请稍后查看状态。');
    case 400: return t('Could not confirm the request. Check account eligibility, model settings and tools before retrying.',
      '请求未确认。请先核对账号资格、模型设置和工具支持情况。');
    default: return unknown().message;
  }
}

// Only one page can open a browser at a time. Each mount owns its own reads,
// credentials and timers. Never expose the authorization request as render state.
let owner;
let nextVersion = 0;
export function createPlanSession({ configHash, secretRevision, setup = false, directory = true, review, notify, request = api, open = openExternalUrl }) {
  let disposed = false, read = 0, listing = 0, action = 0, attempt, poll, expiry;
  let previousRecovery = new Map();
  const uncertainLogout = new Set();
  const controller = new AbortController();
  const view = { version: ++nextVersion, status: null, entries: null, checking: [], loading: false };
  function publish(patch) {
    if (disposed) return;
    Object.assign(view, patch);
    notify?.();
  }
  const options = { signal: controller.signal, sensitive: true, reloadOnSignOut: false };
  const get = path => request(path, options);
  const post = (path, body, timeout = 30_000) => request(path, { ...options, method: 'POST', timeout, body });

  async function checkConfig() {
    if (setup) {
      const overview = await get('/api/overview');
      if (overview.onboarding?.configExists !== false) throw changed();
    } else {
      const current = await get('/api/config');
      if (!current.raw) throw Object.assign(unknown(), { status: 400 });
      if (!configHash || current.hash !== configHash) throw changed();
    }
  }
  function invalidate() {
    listing++;
    publish({ version: ++nextVersion, entries: null, loading: false, listError: null });
  }
  function endAttempt() {
    clearTimeout(expiry);
    attempt = undefined;
    if (owner === view) owner = undefined;
    publish({ attemptId: null, starting: false, waiting: false, canPaste: false, opening: false });
  }
  function block(error) {
    action++;
    read++;
    clearTimeout(poll);
    endAttempt();
    invalidate();
    previousRecovery.clear();
    publish({ busy: false, fault: error?.status || -1, status: null, notice: null });
  }
  function schedule() {
    clearTimeout(poll);
    if (disposed || view.busy || view.fault) return;
    const delay = view.checking.length ? 1500 : attempt ? 3000
      : view.status?.retryAt > Date.now() ? Math.min(2147483647, view.status.retryAt - Date.now() + 100) : 0;
    if (delay) poll = setTimeout(() => refresh(), delay);
  }

  async function refresh({ force = false, internal = false } = {}) {
    if (disposed || (view.busy && !internal)) return;
    clearTimeout(poll);
    const seq = ++read;
    try {
      const status = await get(base + 'status');
      if (disposed || read !== seq) return;
      await checkConfig();
      if (disposed || read !== seq) return;
      if (!Array.isArray(status.accounts) || !['ok', 'signed_out', 'plan_disabled', 'reauth_required', 'revoking'].includes(status.status)) throw unknown();
      const recovery = new Map(status.accounts.filter(pending).map(a => [a.accountId, a.recovery]));
      const checking = [...recovery.keys()].filter(id => recovery.get(id) !== previousRecovery.get(id));
      previousRecovery = recovery;
      for (const account of status.accounts) {
        if (account.status === 'signed_out' || account.status === 'revoking') uncertainLogout.delete(account.accountId);
      }
      const different = identity(status) !== identity(view.status);
      const resumed = eligible(status) && !eligible(view.status);
      if (different || resumed || !eligible(status) && eligible(view.status)) invalidate();
      // A status read has no attempt ID. A change of active account ends the
      // wait, but proves nothing about which tab or attempt made that change.
      const ended = attempt && (status.accountId !== attempt.current || attemptInvalidated(attempt, view.status, status));
      if (ended && status.accountId === attempt.current) {
        endAttempt();
        publish({ notice: t('Sign-in is no longer pending. Check the current account.', '登录等待已结束，请核对当前账号。') });
      } else if (ended) {
        const unexpected = attempt.target ? status.accountId !== attempt.target : attempt.initial.has(status.accountId);
        endAttempt();
        publish({ notice: unexpected ? t('A different account is active. Review it before continuing.', '当前账号与所选账号不同，请核对后继续。')
          : t('Active account changed. Check your model choice.', '当前账号已更换，请核对模型选择。') });
      }
      publish({ status, checking, fault: null, uncertainLogout: [...uncertainLogout] });
      if (!attempt && !view.busy && directory && eligible(status) && (force || different || resumed || ended)) void list();
      schedule();
      return status;
    } catch (error) {
      if (!disposed && read === seq) block(error);
    }
  }
  async function list() {
    const seq = ++listing, version = view.version;
    const current = () => !disposed && listing === seq && view.version === version;
    publish({ loading: true, listError: null });
    try {
      const result = await post('/api/providers/models', { provider: planProvider, providerId: 'openai', configHash, secretRevision }, 65_000);
      if (!current()) return;
      await refresh();
      if (!current()) return;
      if (result.billingMode !== 'subscription' || !Array.isArray(result.modelEntries)) throw unknown();
      publish({ entries: result.modelEntries.filter(entry => typeof entry.slug === 'string' && entry.slug.trim()), loading: false });
    } catch (error) {
      if (!current()) return;
      if (review?.reject(error) || accessError(error)) return block(error);
      await refresh();
      if (current()) publish({ entries: null, listError: planError(error), loading: false });
    }
  }

  async function openBrowser(id = view.attemptId, first = false) {
    const session = attempt;
    if (!session || session.id !== id || view.opening || disposed || view.busy) return;
    publish({ opening: true });
    try {
      if (!first) {
        const status = await refresh();
        if (!status || attempt !== session || view.busy || disposed) return;
      }
      if (session.expires <= Date.now()) return cancel(id, true);
      if (await open(session.data.authUrl, { privateUrl: true }) === false) throw unknown();
    } catch {
      if (attempt === session) publish({ notice: t('Could not open the browser. Open it again when ready.', '未能打开浏览器，可再次手动打开。') });
    } finally {
      if (attempt === session) publish({ opening: false });
    }
  }
  async function operate(kind, body = {}, id = view.attemptId) {
    if (disposed || view.busy || view.fault || !view.status || owner && owner !== view) return;
    if (Boolean(attempt) !== (kind === 'paste') || (attempt && attempt.id !== id)) return;
    const original = view.status;
    const starting = kind === 'start' || kind === 'restart';
    // An empty start selects the active registration if the pending one
    // disappears. Bind that choice across both reads around the POST.
    const implicit = starting && !body.accountId && !body.addAccount;
    const restart = kind === 'restart';
    if (restart && (!implicit || !original.registrationPending)) return;
    if (implicit && !restart && (original.accountId || original.registrationPending)) return;
    const seq = ++action;
    const active = () => !disposed && action === seq;
    owner = view;
    publish({ busy: true, starting, notice: null, ...(starting ? { attemptId: seq } : {}) });
    const startTime = Date.now();
    const session = attempt;
    const target = session?.target ?? body.accountId;
    try {
      // Re-read the target immediately before every mutation, including a paste.
      const status = await refresh({ internal: true });
      if (!active() || !status || identity(status) !== identity(original) || session !== attempt) return;
      const selected = status.accounts.find(a => a.accountId === target);
      const prior = original.accounts.find(a => a.accountId === target);
      if (target && (!selected || identity(selected) !== identity(prior))) return;
      if (starting) {
        if (implicit && Boolean(status.registrationPending) !== restart) return;
        if (status.status === 'revoking' || selected?.status === 'revoking' || (target && view.checking.includes(target))
          || selected?.recovery === 'verification_pending' || (body.reconsent && selected?.status !== 'plan_disabled')) return;
        invalidate();
        const data = await post(base + 'start', restart ? {} : body);
        if (!active()) return;
        if (!validStart(data)) throw unknown();
        const latest = await refresh({ internal: true });
        if (!active() || !latest || identity(latest) !== identity(status)
          || (implicit && Boolean(latest.registrationPending) !== restart)
          || (target && identity(latest.accounts.find(a => a.accountId === target)) !== identity(selected))) return;
        const initial = new Map(status.accounts.map(a => [a.accountId, a.status]));
        attempt = { id: seq, data, current: status.accountId, target, restart, initial, expires: startTime + 600_000 };
        expiry = setTimeout(() => cancel(seq, true), Math.max(0, attempt.expires - Date.now()));
        publish({ busy: false, waiting: true, canPaste: data.supportsManualPaste === true });
        void openBrowser(seq, true);
        return;
      }
      if (kind === 'logout') {
        if (!selected || selected.status === 'signed_out' || view.checking.includes(target) || uncertainLogout.has(target)) return;
        invalidate();
        const result = await post(base + 'logout', { accountId: target });
        if (!active()) return;
        if (result.loggedOutAccountId !== target || !['confirmed', 'not_needed', 'unconfirmed'].includes(result.revocation)) throw unknown();
        if (result.revocation === 'unconfirmed') publish({ unconfirmed: true });
      } else if (kind === 'verify') {
        if (!selected || selected.recovery !== 'verification_pending' || view.checking.includes(target)) return;
        invalidate();
        await post(base + 'complete', { retryVerification: true, accountId: target });
      } else if (kind === 'paste') {
        if (Date.now() >= session.expires || !validCallback(session.data, body.redirectUrl)) {
          publish({ notice: t('Paste the complete return address from this sign-in.', '请粘贴此次登录的完整返回地址。') });
          return;
        }
        // Once sent, the callback is spent even when the response gets lost.
        const { sessionId } = session.data;
        endAttempt();
        owner = view;
        await post(base + 'complete', { sessionId, redirectUrl: body.redirectUrl });
      }
    } catch (error) {
      if (!active()) return;
      if (kind === 'logout' && !accessError(error)) {
        uncertainLogout.add(target);
        publish({ unconfirmed: true });
      }
      if (accessError(error)) return block(error);
      publish({ notice: error?.status !== 503 && (starting || kind === 'paste' || kind === 'verify')
        ? t('Sign-in could not be confirmed. Check the current status.', '暂时无法确认登录结果，请核对当前状态。') : planError(error) });
    } finally {
      if (active()) {
        publish({ busy: false, starting: false, attemptId: attempt?.id ?? null });
        if (!attempt) {
          if (owner === view) owner = undefined;
          await refresh({ force: true });
        } else schedule();
      }
    }
  }
  function cancel(id = view.attemptId, expired = false) {
    if (disposed || !id || view.attemptId !== id) return;
    action++;
    read++;
    clearTimeout(poll);
    endAttempt();
    invalidate();
    publish({ busy: false, notice: expired ? t('Sign-in wait expired. Check the current status.', '登录等待已超时，请核对当前状态。') : null });
    void refresh({ force: true });
  }
  const ready = () => !disposed && !view.busy && !attempt && !view.fault && eligible(view.status);
  async function ensure(version) {
    if (!ready() || view.version !== version) throw unknown();
    const status = await refresh();
    if (!status || view.version !== version || !ready()) throw unknown();
  }
  let running;
  async function run(path, body, version, timeout = 65_000, targetActive = () => true) {
    const current = () => !disposed && view.version === version && targetActive();
    if (running?.() || !current()) throw unknown();
    running = current;
    try {
      await ensure(version);
      if (!current()) throw unknown();
      const result = await post(path, body, timeout);
      if (!current()) throw unknown();
      if (path !== '/api/onboarding/model') await ensure(version);
      if (!current()) throw unknown();
      return result;
    } catch (error) {
      if (current()) {
        if (accessError(error)) block(error);
        else await refresh();
      }
      if (error?.category && error.status === 400) throw error;
      throw Object.assign(new Error(planError(error)), { status: error?.status });
    } finally { if (running === current) running = undefined; }
  }
  function dispose() {
    disposed = true;
    clearTimeout(poll);
    endAttempt();
    controller.abort();
  }
  return { view, refresh, operate, cancel, openBrowser, ready, ensure, run, dispose };
}

export function useChatGPT({ enabled, configHash, secretRevision, setup = false, directory = true, review, scope, overview }) {
  const [, render] = useState(0);
  const [restored, restore] = useState(0);
  const session = useMemo(() => enabled && (setup || configHash)
    ? createPlanSession({ configHash, secretRevision, setup, directory, review, notify: () => render(n => n + 1) })
    : null, [enabled, configHash, secretRevision, setup, directory, scope, restored]);
  useLayoutEffect(() => {
    if (!session) return;
    const check = () => { void session.refresh(); };
    check();
    window.addEventListener?.('focus', check);
    const onShow = event => { if (event.persisted) restore(n => n + 1); };
    window.addEventListener?.('pagehide', session.dispose);
    window.addEventListener?.('pageshow', onShow);
    return () => {
      session.dispose();
      window.removeEventListener?.('focus', check);
      window.removeEventListener?.('pagehide', session.dispose);
      window.removeEventListener?.('pageshow', onShow);
    };
  }, [session]);
  useLayoutEffect(() => {
    if (session && (overview?.config?.hash && overview.config.hash !== configHash
      || !setup && overview?.onboarding?.configExists === false)) void session.refresh();
  }, [overview?.config?.hash, overview?.onboarding?.configExists]);
  return session;
}
