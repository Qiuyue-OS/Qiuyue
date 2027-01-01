import { forms } from '#app-management';
import { api, html, LOCAL_ACCESS, Modal, t, useEffect, useLayoutEffect, useRef, useState } from './lib.js';
import { runtimeState } from './runtime-state.js';
import { useServiceAction } from './service-actions.js';
import { setupHint } from './pages/apps/shared.js';

const { encode } = await import('./vendor/uqr.js' + new URL(import.meta.url).search);

const sensitive = { sensitive: true, timeout: 20_000 };

function draw(url) {
  const { size, data } = encode(url, { border: 4, ecc: 'M' });
  const path = [];
  data.forEach((row, y) => row.forEach((dark, x) => {
    if (dark) path.push(`M${x} ${y}h1v1h-1z`);
  }));
  return { size, path: path.join('') };
}

// Each dialog attempt owns one task. Only a matching, serial GET or the
// cancellation receipt can settle it. Keep the URL out of render state.
export function startScan(appId, body, notify, request = api) {
  if (!Object.hasOwn(forms, appId) || !forms[appId].scan) throw new Error('Account scan is unavailable.');
  const endpoint = '/api/apps/' + encodeURIComponent(appId) + '/qr';
  let id, timer, expiresAt, previousUrl, image;
  let reading = false, closing = false, disposed = false, done = false;
  const reads = new AbortController();
  const path = () => endpoint + '/' + encodeURIComponent(id);
  const stop = () => {
    clearInterval(timer);
    reads.abort();
    previousUrl = image = undefined;
  };
  const finish = snapshot => {
    stop();
    done = true;
    if (!disposed) notify(snapshot);
  };
  const fail = error => finish(error?.code === LOCAL_ACCESS ? { state: 'failed', code: LOCAL_ACCESS, message: error.message }
    : error?.status === 409 ? { state: 'failed', code: 'conflict' } : { state: 'unconfirmed' });

  function accept(snapshot) {
    if (snapshot.state !== 'waiting') return finish(snapshot);
    if (previousUrl !== snapshot.qrUrl) {
      previousUrl = snapshot.qrUrl;
      image = draw(previousUrl);
    }
    expiresAt = snapshot.expiresAt;
    notify({ state: 'waiting', image, expiresAt });
  }

  async function poll() {
    if (reading) return;
    reading = true;
    try {
      const snapshot = await request(path(), { ...sensitive, signal: reads.signal });
      if (reads.signal.aborted) return;
      if (snapshot.id === id) accept(snapshot);
    } catch (error) {
      if (reads.signal.aborted) return;
      if (error.status === 409 || error.code === LOCAL_ACCESS || Date.now() >= expiresAt) fail(error);
      else notify({ state: 'waiting', image, expiresAt, reconnecting: true });
    } finally {
      reading = false;
    }
  }

  async function remove() {
    try {
      const receipt = await request(path(), { ...sensitive, method: 'DELETE', body: {} });
      if (receipt.state === 'cancelled' || receipt.id === id && receipt.state !== 'waiting') finish(receipt);
      else fail();
    } catch (error) {
      fail(error);
    }
  }

  async function start() {
    try {
      let { hash, secretRevision, instanceId } = body;
      if (!hash || !secretRevision) {
        const [apps, secrets] = await Promise.all([
          request('/api/apps', sensitive), request('/api/secrets', sensitive),
        ]);
        if (closing) return finish({ state: 'cancelled' });
        hash = apps.configHash;
        secretRevision = secrets.revision;
      }
      // A close during POST still needs the assigned ID to cancel the task.
      const snapshot = await request(endpoint, {
        ...sensitive, method: 'POST', body: { hash, secretRevision, ...(instanceId ? { instanceId } : {}) },
      });
      id = snapshot.id;
      if (snapshot.state !== 'waiting') return finish(snapshot);
      if (closing) return remove();
      accept(snapshot);
      timer = setInterval(poll, 2000);
    } catch (error) {
      if (error.status === 400) finish({ state: 'failed', code: 'bind_failed' });
      else fail(error);
    }
  }

  function cancel() {
    if (done || closing) return;
    closing = true;
    stop();
    if (id) void remove();
  }

  void start();
  return { cancel, dispose() { disposed = true; cancel(); } };
}

export function scanFailure(appId, { code, state, message = '' }) {
  const copy = forms[appId].scan;
  switch (code) {
    case LOCAL_ACCESS: return message;
    case 'timeout': return t('QR code expired.', '二维码已过期。');
    case 'bind_failed': return t(...copy.bindFailed);
    case 'conflict': return t('Settings or credentials changed. Refresh to try again.', '配置或凭据已变更，请刷新后重试。');
    case 'save_failed': return t(...copy.saveFailed);
    case 'check_credentials': return t('Check the app and its credentials before retrying.', '请先核对应用和凭据再重试。');
  }
  if (state === 'expired') return t('QR code expired.', '二维码已过期。');
  return setupHint(appId, code) || t('Result unknown. Check the app list before retrying.', '结果未知，请先核对应用列表再重试。');
}

function WaitingCode({ copy, image, expiresAt, reconnecting }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.ceil((expiresAt - now) / 1000);
  if (seconds <= 0) return html`<p role="status">${t('Code expired. Checking status…', '二维码已过期，正在核对状态…')}</p>`;
  return html`<div class="account-scan">
    <svg viewBox=${`0 0 ${image.size} ${image.size}`} role="img" aria-label=${t(...copy.imageLabel)} shape-rendering="crispEdges">
      <rect width="100%" height="100%" fill="white" />
      <path d=${image.path} fill="black" />
    </svg>
    <p>${t(...copy.prompt)}</p>
    <p class="small muted">${reconnecting ? t('Reconnecting…', '正在重连…')
      : t(`${seconds}s remaining`, `剩余 ${seconds} 秒`)}</p>
  </div>`;
}

export function ScanModal({ initial, onClose, onSaved }) {
  const copy = forms[initial.appId].scan;
  const [attempt, retry] = useState(0);
  const [view, setView] = useState({ state: 'starting' });
  const session = useRef(null);
  useLayoutEffect(() => {
    const body = attempt ? { instanceId: initial.instanceId } : initial;
    const scan = startScan(initial.appId, body, snapshot => {
      if (snapshot.state === 'saved') onSaved(snapshot);
      else if (snapshot.state === 'cancelled') onClose();
      else setView(snapshot);
    });
    session.current = scan;
    return () => scan.dispose();
  }, [attempt]);

  const pending = ['starting', 'waiting'].includes(view.state);
  const closing = view.state === 'closing';
  const verify = view.state === 'unconfirmed' || view.code === 'check_credentials';
  const close = () => {
    if (!pending) return onClose(verify);
    setView({ state: 'closing' });
    session.current.cancel();
  };
  return html`<${Modal} class="scan-dialog" suspendParent title=${t(...copy.title)} onClose=${close} busy=${closing}
    footer=${html`
      <button type="button" class="ghost" disabled=${closing} onClick=${close}>${pending || closing ? t('Cancel', '取消') : t('Close', '关闭')}</button>
      ${!pending && !closing && !verify && html`<button type="button" class="primary"
        onClick=${() => { setView({ state: 'starting' }); retry(attempt + 1); }}>${t('Refresh and retry', '刷新后重试')}</button>`}
    `}>
    ${view.state === 'waiting' ? html`<${WaitingCode} copy=${copy} ...${view} />`
      : html`<p role="status">${closing ? t('Checking the result…', '正在核对结果…')
        : pending ? t('Preparing QR code…', '正在生成二维码…') : scanFailure(initial.appId, view)}</p>`}
  <//>`;
}

export function ScanSavedModal({ saved, overview, live, stale, apps, refresh, onClose }) {
  const { appId } = saved;
  const copy = forms[appId].scan;
  const [attempt, setAttempt] = useState(null);
  const state = overview && runtimeState(overview, live, stale);
  const { act, busy, locked, waiting } = useServiceAction({
    overview, state, stale, refresh,
    onStarted: () => setAttempt({}),
    notify: (message, kind) => setAttempt(kind === 'error'
      ? { error: setupHint(appId, message) || t('Check service status before retrying.', '请先检查服务状态再重试。') }
      : { requested: true }),
  });
  const restarting = overview?.daemon.running;
  const instance = apps.instances?.find(item => item.instanceId === saved.instanceId && item.appId === appId);
  const ipHint = setupHint(appId, instance?.error) || setupHint(appId, overview?.service?.lastError) || setupHint(appId, overview?.job?.message);
  const failure = ipHint || attempt?.error || (attempt && overview?.job?.state === 'failed' && overview.job.action === 'restart'
    ? t('Restart failed. Check service status.', '重启失败，请检查服务状态。') : '');
  // Check the running binding, never the configured account or service receipt alone.
  const online = state?.ready && !failure && apps.running?.ready && Object.entries(copy.readySettings).every(([key, value]) => instance?.settings?.[key] === value)
    && apps.running.apps?.some(item => item.instanceId === saved.instanceId && item.appId === appId
      && item.account?.accountId === saved.accountId && item.state === 'running' && !item.pending && !item.error);
  return html`<${Modal} class="scan-dialog" title=${t(...copy.saved)} onClose=${onClose}
    footer=${html`
      <button type="button" class="ghost" onClick=${onClose}>${t('Close', '关闭')}</button>
      ${overview?.service && !online && html`<button type="button" class="primary" disabled=${locked}
        onClick=${() => act(restarting ? 'restart' : 'start', true)}>
        ${restarting ? t('Restart when idle', '空闲时重启') : t('Start service', '启动服务')}
      </button>`}
    `}>
    <p class="mono">${saved.instanceId} · ${copy.accountLabel} ${saved.accountId}</p>
    ${failure ? html`<p class="note warn" role="alert">${failure}</p>` : html`<p role="status">${online ? t(...copy.connected)
      : !overview?.service ? t('Restart the service manually.', '请手动重启服务。')
      : waiting || busy ? t('Waiting for the service.', '正在等待服务。')
      : attempt?.requested ? t(...copy.connecting)
      : t('Start or restart the service to connect.', '启动或重启服务后连接。')}</p>`}
  <//>`;
}
