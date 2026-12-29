import { html, Modal, money, t, useEffect, useLayoutEffect, useRef, useState } from './lib.js';
import { openExternalUrl } from './desktop-bridge.js';
import { planError } from './chatgpt-session.js';

export function UsageLink({ primary = false }) {
  return html`<button type="button" class=${primary ? 'primary' : 'link small'}
    onClick=${() => openExternalUrl('https://chatgpt.com/settings/usage')}>${t('Manage ChatGPT usage', '管理 ChatGPT 用量')} ↗</button>`;
}
export const planLabel = () => t('ChatGPT plan · API-equivalent estimate', '订阅额度 · API 等价估算');
export function Estimate({ result }) {
  if (result?.billingMode !== 'subscription') return null;
  const price = result.priceSource === 'configured' ? t('Configured rate', '配置单价')
    : result.priceSource === 'catalog' ? t('Catalog rate', '目录单价') : '';
  return html`<span class="plan-estimate">${planLabel()} · ${money(result.estimatedCost, result.currency)} ${result.currency}${price && ` · ${price}`}</span>`;
}
export const independentKeyMessage = () => t('Embeddings, reranking and images need separate API keys. Set a key or turn the feature off.',
  '向量检索、重排、生图与修图需要独立 API 密钥，请另配密钥或停用。');

export function PlanMethod({ selected, onChange, disabled }) {
  return html`<div class="plan-method" role="group" aria-label=${t('OpenAI connection', 'OpenAI 连接方式')}>
    <button type="button" aria-pressed=${!selected} disabled=${disabled} onClick=${() => !selected || onChange(false)}>API Key</button>
    <button type="button" aria-pressed=${selected} disabled=${disabled} onClick=${() => selected || onChange(true)}>${t('Sign in with ChatGPT', '使用 ChatGPT 订阅登录')}</button>
  </div>`;
}

export function PlanModels({ session, id, value, onChange, disabled, catalog, requireVision = true }) {
  const entries = session?.view.entries;
  const placeholder = session?.view.loading ? t('Loading models…', '正在获取模型…')
    : entries?.length === 0 ? t('No models available for this account', '此账号暂无可用模型') : t('Choose a model', '选择模型');
  const current = entries?.some(item => item.slug === value) ? value : '';
  return html`<div class="field plan-models">
    <label for=${id}>${t('ChatGPT model', 'ChatGPT 模型')}</label>
    <select id=${id} disabled=${disabled || !session?.ready() || !entries?.length} value=${current}
      onChange=${event => { if (event.currentTarget.value) onChange(event.currentTarget.value); }}>
      <option value="" disabled selected=${!current}>${placeholder}</option>
      ${(entries ?? []).map(({ slug, display_name }) => {
        const meta = catalog?.find(model => model.id === slug);
        const textOnly = requireVision && meta?.input && !meta.input.includes('image');
        return html`<option key=${slug} value=${slug} selected=${slug === current} disabled=${textOnly}>${display_name || slug}${textOnly ? t(' (text only)', '（纯文本）') : ''}</option>`;
      })}
    </select>
  </div>`;
}

const welcomeKey = 'qiuyue_chatgpt_plan_explained';
let explained = false;
function Welcome({ enabled, focus }) {
  const [show, setShow] = useState(false);
  useLayoutEffect(() => {
    if (!enabled || explained) return;
    explained = true;
    try {
      if (localStorage.getItem(welcomeKey)) return;
      localStorage.setItem(welcomeKey, '1');
    } catch { /* still once across both entry points in this page */ }
    focus.current?.focus?.({ preventScroll: true });
    setShow(true);
  }, [enabled]);
  const close = () => setShow(false);
  return show && enabled ? html`<${Modal} title=${t('Your ChatGPT plan is available', '已可使用 ChatGPT 订阅')} onClose=${close}
    footer=${html`<button type="button" class="primary" onClick=${close}>${t('Got it', '知道了')}</button>`}>
    <p>${t('Models you choose with ChatGPT use your plan. Manage usage in ChatGPT settings.', '选择订阅模型后，相关请求会使用订阅额度。可在 ChatGPT 设置中管理用量。')}</p>
    <${UsageLink} />
  <//>` : null;
}

function ManualPaste({ session, attemptId }) {
  const input = useRef(null);
  const [shown, setShown] = useState(false);
  useLayoutEffect(() => {
    const field = input.current;
    if (shown) field?.focus();
    const clear = () => { if (field) field.value = ''; };
    window.addEventListener?.('pagehide', clear);
    return () => { clear(); window.removeEventListener?.('pagehide', clear); };
  }, [shown]);
  function submit() {
    if (!input.current) return;
    const redirectUrl = input.current.value.trim();
    input.current.value = '';
    if (redirectUrl) void session.operate('paste', { redirectUrl }, attemptId);
  }
  return html`<div>
    <button type="button" class="link small" aria-expanded=${shown} onClick=${() => setShown(!shown)}>${t('Paste return address manually', '手动粘贴返回地址')}</button>
    ${shown ? html`<div class="row wrap plan-paste">
      <input ref=${input} aria-label=${t('Full return address', '完整返回地址')} autocomplete="off" type="password" spellcheck="false"
        placeholder=${t('Full return address', '粘贴完整返回地址')} disabled=${session.view.busy}
        onKeyDown=${event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); submit(); } }} />
      <button type="button" disabled=${session.view.busy} onClick=${submit}>${t('Confirm', '确认')}</button>
    </div>` : null}
  </div>`;
}

function accountName(account, accounts) {
  const name = account.accountLabel || t('ChatGPT account', 'ChatGPT 账号');
  const same = accounts.filter(a => a.accountLabel === account.accountLabel);
  // A visible discriminator is useful for registrations sharing an email.
  const prefix = same.length > 1 || !account.accountLabel ? '#' + (accounts.indexOf(account) + 1) + ' · ' + account.accountId.slice(-6) + ' · ' : '';
  return prefix + name + (account.plan ? ' · ' + account.plan : '');
}
function accountState(account, checking) {
  if (checking) return t('Confirming sign-in status…', '正在确认登录状态…');
  switch (account?.status) {
    case 'ok': return t('Signed in with ChatGPT', '已登录 ChatGPT');
    case 'plan_disabled': return t('Signed in. Allow plan access or choose an API key.', '已登录。请授权使用订阅，或另选 API 密钥。');
    case 'revoking': return t('Sign-out incomplete', '退出尚未完成');
    case 'reauth_required': return account.recovery === 'verification_pending'
      ? t('Identity verification pending', '身份验证尚未完成')
      : account.recovery === 'refresh_unknown' ? t('Check ChatGPT settings, then sign in again.', '请核对 ChatGPT 设置后重新登录。')
        : t('Sign in again to continue.', '需要重新登录。');
    default: return t('Signed out', '尚未登录');
  }
}

export function PlanStatus({ session, onRepair }) {
  const view = session?.view;
  if (!view) return null;
  const { status, fault, unconfirmed } = view;
  const retry = status?.retryAt;
  return html`
    ${fault ? html`<div role="alert" class="note error">${fault === 400 ? t('Check your configuration before continuing.', '请先检查并修复配置。') : planError({ status: fault })}
      ${fault === 400 || fault === 409 ? html`<a href="#/config/raw" onClick=${onRepair}>${t('Open configuration', '打开配置')}</a>` : null}
    </div>` : null}
    ${unconfirmed ? html`<div role="alert" class="note warn">${t('Remote sign-out unconfirmed. Disconnect the app in ChatGPT settings.', '远端退出未确认，请在 ChatGPT 设置中断开此应用。')}</div>` : null}
    ${status?.quotaExceeded || retry ? html`<div class="note warn row wrap">
      <span>${status.quotaExceeded ? t('ChatGPT plan or app limit reached.', '已达到 ChatGPT 订阅或应用限额。') : t('Requests are temporarily paused.', '请求暂时受限。')}
        ${retry ? t(' Try after ', '可重试时间 ') + new Date(retry).toLocaleString(t('en', 'zh-CN')) : ''}</span>
      <${UsageLink} primary=${status.quotaExceeded} />
    </div>` : null}
    ${view.notice || view.listError ? html`<div role="status" class="small">${view.listError || view.notice}</div>` : null}`;
}

export function ChatGPTPanel({ session, disabled, onRepair }) {
  const [choice, choose] = useState(null);
  const focus = useRef(null);
  const { status, busy, waiting, attemptId, checking = [], fault } = session?.view ?? {};
  const accounts = status?.accounts ?? [];
  const current = accounts.find(a => a.accountId === status?.accountId);
  const selected = accounts.find(a => a.accountId === choice) ?? current;
  const confirming = checking.includes(selected?.accountId);
  useEffect(() => { choose(null); }, [session, status?.accountId]);
  const locked = busy || disabled;
  const action = (kind, body) => { if (!locked) void session.operate(kind, body); };
  const canLogin = status && status.status !== 'revoking' && selected?.status !== 'revoking' && !confirming;
  const active = selected?.active;
  const state = accountState(current ?? status, checking.includes(current?.accountId));
  const reconnect = selected && (selected.status === 'ok' || selected.status === 'plan_disabled');
  const verify = selected?.recovery === 'verification_pending';
  const start = () => action(!selected && status.registrationPending ? 'restart' : 'start', selected ? { accountId: selected.accountId, ...(selected.status === 'plan_disabled' ? { reconsent: true } : {}) } : {});
  return html`<section class="chatgpt-panel" aria-label=${t('ChatGPT account', 'ChatGPT 账号')}>
    <div class="row wrap between">
      <span class="plan-status" role="status" tabIndex="-1" ref=${focus}>
        ${status ? html`<strong>${state}</strong>${current ? html`<span>${t('Current', '当前')} · ${accountName(current, accounts)}</span>` : null}`
          : fault ? 'ChatGPT' : t('Checking ChatGPT…', '正在查询 ChatGPT…')}
      </span>
      <div class="row wrap">
        ${status && status.status !== 'signed_out' && !status.quotaExceeded && !status.retryAt ? html`<${UsageLink} />` : null}
        <button class="link small" type="button" disabled=${!session || locked} onClick=${() => session.refresh({ force: !waiting })}>${t('Refresh status', '刷新状态')}</button>
      </div>
    </div>
    <${PlanStatus} session=${session} onRepair=${onRepair} />
    ${status && !waiting ? html`
      ${selected && !active ? html`<div class="small" role="status">${t('Selected', '已选')} · ${accountName(selected, accounts)} · ${accountState(selected, confirming)}</div>` : null}
      <div class="row wrap plan-actions">
        ${accounts.length > 1 ? html`<select aria-label=${t('Manage account', '管理账号')} disabled=${locked}
          value=${selected?.accountId} onChange=${event => choose(event.currentTarget.value)}>
          ${accounts.map(a => html`<option key=${a.accountId} value=${a.accountId} selected=${a === selected}>${accountName(a, accounts)}${a.active ? t(' (current)', '（当前）') : ''}</option>`)}
        </select>` : null}
        ${canLogin && !verify ? reconnect ? html`<button type="button" disabled=${locked} onClick=${start}>
          ${selected.status === 'plan_disabled' ? t('Allow plan access', '授权使用订阅') : active ? t('Sign in again', '重新登录') : t('Switch account', '切换账号')}
        </button>` : html`<button class="chatgpt-continue" type="button" disabled=${locked} onClick=${start}>
          <img src="/app/chatgpt-logo-white.svg" alt="" width="20" height="20"/>${t('Continue with ChatGPT', '使用 ChatGPT 继续')}
        </button>` : null}
        ${verify && !confirming ? html`<button type="button" disabled=${locked} onClick=${() => action('verify', { accountId: selected.accountId })}>${t('Retry identity verification', '重试身份验证')}</button>` : null}
        ${canLogin && accounts.length ? html`<button type="button" class="ghost" disabled=${locked} onClick=${() => action('start', { addAccount: true })}>${t('Add account', '添加账号')}</button>` : null}
        ${canLogin && status.registrationPending && selected ? html`<button type="button" disabled=${locked} onClick=${() => action('restart')}>${t('Restart pending sign-in', '重新发起未完成的登录')}</button>` : null}
        ${selected && !confirming && selected.status !== 'signed_out' && !session.view.uncertainLogout?.includes(selected.accountId) ? html`<button type="button" class="ghost danger" disabled=${locked} onClick=${() => action('logout', { accountId: selected.accountId })}>
          ${selected.status === 'revoking' ? t('Retry sign-out', '继续退出') : t('Sign out', '退出账号')}
        </button>` : null}
      </div>
    ` : null}
    ${waiting ? html`<div class="plan-wait" key=${attemptId}>
      <div class="row wrap"><span>${t('Waiting for browser sign-in…', '等待在浏览器中登录…')}</span>
        <button type="button" disabled=${locked || session.view.opening} onClick=${() => session.openBrowser(attemptId)}>${t('Open browser again', '重新打开浏览器')}</button>
      </div>
      ${session.view.canPaste ? html`<${ManualPaste} session=${session} attemptId=${attemptId} />` : null}
    </div>` : null}
    ${waiting || busy && session.view.starting ? html`<button type="button" class="ghost tiny" onClick=${() => session.cancel(attemptId)}>${t('Stop waiting here', '停止本页等待')}</button>` : null}
    <${Welcome} enabled=${status?.status === 'ok' && status.planEnabled && !waiting} focus=${focus} />
  </section>`;
}
