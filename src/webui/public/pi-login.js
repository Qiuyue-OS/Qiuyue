import { Choice } from './choice.js';
import { openExternalUrl } from './desktop-bridge.js';
import { api, html, t, time, toast, useLayoutEffect, useState } from './lib.js';

function createAccount(pi, notify) {
  const base = `/api/oauth/pi/${pi.provider}/`;
  const view = { status: null, models: [], busy: false, version: 0 };
  let attempt, timer, expiry, sequence = 0, disposed = false;
  const post = (action, body) => api(base + action, { method: 'POST', body, sensitive: true, timeout: 30_000 });
  const cancel = sessionId => post('cancel', { sessionId });
  const publish = patch => {
    Object.assign(view, patch);
    notify();
  };
  const clear = () => {
    clearTimeout(timer);
    clearTimeout(expiry);
    attempt = null;
  };
  const schedule = () => { timer = setTimeout(() => check(true), 2000); };
  const accept = ({ status, models }) => {
    if (status === 'pending') {
      publish({ status, busy: false, fault: false });
      schedule();
      return;
    }
    clear();
    publish({ status, models: status === 'signed_in' ? models : [], device: null, busy: false, fault: false, version: view.version + 1 });
  };

  // A sign-out or cancellation supersedes any poll in flight. Only the page
  // that started a device flow knows its session ID and can cancel it.
  async function check(poll = false) {
    if (disposed || view.busy) return;
    clearTimeout(timer);
    const seq = ++sequence;
    if (!poll) publish({ busy: true, fault: false, version: view.version + 1 });
    try {
      const query = attempt ? '?sessionId=' + encodeURIComponent(attempt) : '';
      const data = await api(base + 'status' + query, { sensitive: true });
      if (sequence === seq) accept(data);
    } catch {
      if (sequence === seq) publish({ busy: false, fault: true });
    }
  }

  async function act(action) {
    if (disposed || view.busy) return;
    clearTimeout(timer);
    const seq = ++sequence;
    publish({ busy: true, fault: false, version: view.version + 1 });
    try {
      const data = await (action === 'cancel' ? cancel(attempt) : post(action, {}));
      if (action !== 'start') {
        if (sequence === seq) accept(data);
        return;
      }
      const { sessionId, verificationUri, userCode, expiresAt } = data;
      if (sequence !== seq) return void cancel(sessionId).catch(() => {});
      const url = new URL(verificationUri);
      if (url.protocol !== 'https:' || url.username || url.password || !userCode || !sessionId || !Number.isFinite(expiresAt)) throw new Error();
      attempt = sessionId;
      publish({ status: 'pending', busy: false, models: [], device: { url: url.href, userCode, expiresAt } });
      expiry = setTimeout(() => {
        ++sequence;
        accept({ status: 'expired' });
      }, Math.max(0, expiresAt - Date.now()));
      schedule();
    } catch {
      if (sequence === seq) publish({ busy: false, fault: true });
    }
  }

  function dispose() {
    disposed = true;
    ++sequence;
    // The device code is never persisted. Don't leave an abandoned login
    // running when the operator switches providers or leaves the editor.
    if (attempt && !view.busy) void cancel(attempt).catch(() => {});
    clear();
  }
  const ready = () => !disposed && !view.busy && !view.fault && view.status === 'signed_in';
  const available = (id, vision = true) => ready() && view.models.some(item => item.id === id && (!vision || item.input.includes('image')));
  return { pi, view, act, check, dispose, ready, available };
}

// Several roles can use the same provider. Keep one session per account, and
// only read status for the current selection or a role that needs validation.
export function usePiAccounts(...providers) {
  const [accounts] = useState(() => new Map());
  const [, render] = useState(0);
  useLayoutEffect(() => {
    for (const [pi, account] of accounts) {
      if (!providers.includes(pi)) {
        account.dispose();
        accounts.delete(pi);
      }
    }
    for (const pi of providers) {
      if (!pi || accounts.has(pi)) continue;
      const account = createAccount(pi, () => render(n => n + 1));
      accounts.set(pi, account);
      void account.check();
    }
  });
  useLayoutEffect(() => () => {
    for (const account of accounts.values()) account.dispose();
    accounts.clear();
  }, []);
  return accounts;
}

function DeviceCode({ device }) {
  const [failed, setFailed] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(device.userCode);
      toast(t('Code copied.', '已复制设备码。'), 'ok');
    } catch { toast(t('Select the code to copy it manually.', '请选中设备码手动复制。')); }
  };
  const open = async event => {
    event.preventDefault();
    setFailed(await openExternalUrl(device.url, { privateUrl: true }) === false);
  };
  return html`<div class="plan-wait">
    <div>${t('Open the verification page and confirm this code:', '打开验证页面，确认以下设备码：')}</div>
    <a href=${device.url} target="_blank" rel="noopener noreferrer" onClick=${open}>${device.url} ↗</a>
    <div class="row between wrap">
      <div class="row wrap"><code class="device-code">${device.userCode}</code>
        <button type="button" class="ghost tiny" onClick=${copy}>${t('Copy code', '复制设备码')}</button></div>
      <span class="small muted">${t(`Expires at ${time(device.expiresAt)}`, `${time(device.expiresAt)} 过期`)}</span></div>
    ${failed ? html`<span class="small error" role="alert">${t('Copy the link into your browser.', '请复制链接到浏览器打开。')}</span>` : null}
  </div>`;
}

export function PiPanel({ account, id, value, onChange, disabled, requireVision = true }) {
  if (!account) return null;
  const { view, pi, act, check } = account;
  const { status, device, busy, fault, models } = view;
  const locked = disabled || busy;
  const signed = status === 'signed_in';
  const waiting = status === 'pending';
  const message = busy && !device ? t('Checking…', '正在确认…')
    : signed ? t(`Signed in to ${pi.label}`, `已登录 ${pi.label}`)
    : waiting ? device ? t('Waiting for sign-in…', '等待完成登录…') : t('Sign-in in progress on another page.', '正在等待另一页面完成登录。')
    : status === 'cancelled' ? t('Sign-in cancelled.', '登录已取消。')
    : status === 'expired' ? t('Code expired. Sign in again.', '设备码已过期，请重新登录。')
    : status === 'failed' ? t('Sign-in failed. Try again.', '登录失败，请重试。')
    : t(`Sign in to ${pi.label} with a device code.`, `使用设备码登录 ${pi.label}。`);
  const current = account.available(value, requireVision) ? value : '';
  const empty = !models.some(item => !requireVision || item.input.includes('image'));
  return html`<section class="pi-panel" aria-label=${t(`${pi.label} account`, `${pi.label} 账号`)}>
    <div class="pi-account">
      ${!signed && !waiting && pi.provider === 'github-copilot' ? html`<div class="note warn small">${t(
        'When you sign in, Pi may enable models in your GitHub Copilot settings.',
        '登录时，Pi 可能会在你的 GitHub Copilot 设置中启用模型。')}</div>` : null}
      ${device ? html`<${DeviceCode} device=${device} />` : null}
      <div class="row between wrap">
        ${fault ? html`<span role="alert">${t(`Could not confirm ${pi.label} status.`, `未能确认 ${pi.label} 登录状态。`)}</span>`
          : html`<span role="status">${message}</span>`}
        <div class="row wrap">
          ${!waiting || fault ? html`<button class="link small" type="button" disabled=${locked} onClick=${() => check()}>${t('Refresh status', '刷新状态')}</button>` : null}
          ${device ? html`<button class="ghost tiny" type="button" disabled=${busy} onClick=${() => act('cancel')}>${t('Cancel sign-in', '取消登录')}</button>`
            : !status || fault || waiting ? null : signed ? html`<button class="ghost tiny" type="button" disabled=${locked} onClick=${() => act('logout')}>${t('Sign out', '退出登录')}</button>`
            : html`<button class="primary" type="button" disabled=${locked} onClick=${() => act('start')}>${t('Get device code', '获取设备码')}</button>`}
        </div>
      </div>
    </div>
    ${id && account.ready() ? html`<div class="field plan-models">
      <label for=${id}>${t(`${pi.label} model`, `${pi.label} 模型`)}</label>
      <${Choice} mode="search" icon="models" id=${id} value=${current} disabled=${disabled || empty}
        onChange=${event => { const next = event.currentTarget.value; if (account.available(next, requireVision)) onChange(next); }}>
        <option value="" disabled selected=${!current}>${empty ? requireVision ? t('No vision models available', '暂无可用的视觉模型') : t('No models available', '暂无可用模型') : t('Choose a model', '选择模型')}</option>
        ${models.map(item => {
          const textOnly = !item.input.includes('image');
          return html`<option key=${item.id} value=${item.id} disabled=${requireVision && textOnly} selected=${current === item.id}>${item.name || item.id}${textOnly ? t(' (text only)', '（纯文本）') : ''}</option>`;
        })}
      <//>
      ${value && !current ? html`<span class="field-help">${t(`${value} is unavailable for this account.`, `当前账号无法使用 ${value}。`)}</span>` : null}
    </div>` : null}
  </section>`;
}
