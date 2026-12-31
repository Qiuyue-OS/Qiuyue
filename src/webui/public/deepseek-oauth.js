import { api, html, t, useAsync } from './lib.js';

// Preserve the platform's decimal strings, including precision beyond Number.
// A scaled zero such as 0E-16 can be displayed without the exponent.
function amount(value) {
  if (value === null) return '—';
  if (typeof value !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) throw new Error();
  return /^[+-]?0+(?:\.0+)?e/i.test(value) ? '0' : value;
}

export async function readBalance(source, signal, secretRevision, binding) {
  if (!secretRevision || source === 'apiKey' && !binding) throw new Error();
  const query = new URLSearchParams({ source, secretRevision, ...(source === 'apiKey' ? binding : {}) });
  const data = await api(`/api/deepseek/balance?${query}`, { sensitive: true, signal });
  if (data?.source !== source || !Array.isArray(data.balances)) throw new Error();
  return {
    unavailable: data.isAvailable === false,
    balances: data.balances.map(({ currency, topUp, bonus, total }) => {
      if (!/^[A-Z]{3}$/.test(currency)) throw new Error();
      return { currency, topUp: amount(topUp), bonus: amount(bonus), total: total == null ? null : amount(total) };
    }),
  };
}

function Balance({ source, disabled, previous, binding, session }) {
  // Each credential gets a fresh mount. useAsync also sequences refreshes and
  // invalidates pending requests on unmount, even when fetch ignores abort.
  const { data, loading, error, reload } = useAsync(async signal => {
    try { return await readBalance(source, signal, session.secretRevision, binding); }
    catch (problem) {
      if (!signal.aborted) session.review.reject(problem);
      throw problem;
    }
  });
  return html`<div class="deepseek-balance" aria-live="polite">
    <div class="row between wrap">
      <strong>${previous ? t('Previous account balance', '原账号余额') : t('Balance', '账户余额')}</strong>
      <button type="button" class="ghost tiny" disabled=${loading || disabled} onClick=${reload}>
        ${loading ? t('Loading…', '查询中…') : error ? t('Retry', '重试') : t('Refresh', '刷新')}
      </button>
    </div>
    ${loading ? null : error ? html`<div class="error">${t('Could not load the balance.', '余额查询失败。')}</div>` : html`
      ${data.unavailable ? html`<div class="note warn">${t('API key unavailable.', 'API Key 暂不可用。')}</div>` : null}
      ${data.balances.length ? data.balances.map(row => html`<div class="deepseek-currency">
        <strong>${row.currency}</strong>
        <span>${t('Top-up', '充值余额')} <b>${row.topUp}</b></span>
        <span>${t('Bonus', '赠金')} <b>${row.bonus}</b></span>
        ${row.total == null ? null : html`<span>${t('Total', '总计')} <b>${row.total}</b></span>`}
      </div>`) : html`<span class="muted">${t('No balance details available.', '暂无余额明细。')}</span>`}
    `}
  </div>`;
}

function message(outcome) {
  return ({
    succeeded: t('Sign-in successful.', '登录成功。'),
    failed: t('Sign-in failed.', '本次登录失败。'),
    cancelled: t('Sign-in cancelled.', '本次登录已取消。'),
    expired: t('Sign-in expired.', '本次登录已过期。'),
    signed_out: t('Signed out.', '已退出登录。'),
    unconfirmed: t('Signed out locally. Remote revocation is unconfirmed.', '已在本机退出，远端授权撤销尚未确认。'),
    open_failed: t('Could not open the browser. Cancel and try again.', '未能打开浏览器，请取消后重试。'),
    changed: t('Settings changed. Reload and check them.', '设置已改变，请重新加载并核对。'),
    unknown: t('Result unconfirmed. Check the current account.', '结果尚未确认，请核对当前账号。'),
  })[outcome];
}

export function DeepSeekPanel({ session, oauth, onChange, disabled, binding, standalone }) {
  const { view, act, check, secretRevision } = session;
  const { busy, pending, fault, observing } = view;
  const status = session.review.blocked ? session.review.state.status : view.status;
  const outcome = !session.review.blocked && view.outcome;
  disabled ||= session.review.blocked;
  const locked = disabled || busy;
  const source = !session.review.blocked && !observing && secretRevision
    && (oauth ? session.ready() && 'oauth' : binding && !busy && !fault && 'apiKey');
  const previous = oauth && ['failed', 'cancelled', 'expired'].includes(outcome);
  // A different provider can be selected while the browser is still open.
  // Keep cancellation and recovery accessible without changing that draft.
  if (!onChange && !binding && !pending && fault !== 'secrets') return null;
  return html`<div class="deepseek-panel">
    ${onChange && !standalone ? html`<div class="plan-method" role="group" aria-label=${t('DeepSeek connection', 'DeepSeek 连接方式')}>
      <button type="button" aria-pressed=${!oauth} disabled=${disabled} onClick=${() => oauth && onChange(false)}>API Key</button>
      <button type="button" aria-pressed=${oauth} disabled=${disabled} onClick=${() => !oauth && onChange(true)}>${t('Sign in with DeepSeek', '使用 DeepSeek 登录')}</button>
    </div>` : null}
    ${oauth || pending || source || fault && (binding || fault === 'secrets') ? html`<div class="deepseek-account">
      ${fault ? html`<div class="row between wrap" role="alert">
        ${fault === 'secrets' ? t('Could not refresh credentials.', '未能更新凭据状态。') : t('Could not check DeepSeek status.', '未能查询 DeepSeek 状态。')}
        <button type="button" class="ghost tiny" disabled=${locked} onClick=${check}>${t('Retry', '重试')}</button>
      </div>` : null}
      ${observing ? html`<div role="status">${t('Another sign-in is in progress.', '正在等待另一页面完成登录。')}</div>`
        : pending ? html`<div class="row between wrap" role="status">
        ${message(outcome) || t('Waiting for DeepSeek sign-in…', '等待浏览器登录 DeepSeek…')}
        <button type="button" class="ghost tiny" disabled=${locked} onClick=${() => act('cancel')}>${t('Cancel sign-in', '取消登录')}</button>
      </div>` : oauth && !fault ? html`<div class="row between wrap">
        <span role="status">${busy || !status ? t('Checking…', '正在确认…') : message(outcome) || (status === 'ok'
          ? t('Signed in to DeepSeek', '已登录 DeepSeek') : status === 'reauth_required'
            ? t('Sign in again.', '请重新登录。') : t('Use your DeepSeek balance.', '使用 DeepSeek 账户余额。'))}</span>
        <div class="row wrap">
          <button type="button" class=${status === 'ok' ? 'ghost tiny' : 'primary'} disabled=${locked || !status} onClick=${() => act('start')}>
            ${status === 'ok' ? t('Switch account', '切换账号') : t('Continue in browser', '在浏览器中登录')} ↗
          </button>
          ${status && status !== 'signed_out' ? html`<button type="button" class="ghost tiny" disabled=${locked} onClick=${() => act('logout')}>${t('Sign out', '退出登录')}</button>` : null}
        </div>
      </div>` : null}
      ${source ? html`<${Balance} key=${JSON.stringify([source, secretRevision, view.version, binding])} session=${session} binding=${binding} source=${source} disabled=${disabled} previous=${previous} />` : null}
    </div>` : null}
    ${standalone ? html`<div><button type="button" class="link small" disabled=${disabled} onClick=${() => onChange(false)}>
      ${t('Use DeepSeek API key', '改用 DeepSeek API Key')}</button></div>` : null}
  </div>`;
}
