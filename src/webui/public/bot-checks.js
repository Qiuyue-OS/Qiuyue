import { api, Badge, html, t, useAsync, useLayoutEffect, useRef, useState } from './lib.js';

// Keep the origin of an ID so replacing a token never carries over an inferred
// identity or clears an ID entered by the operator.
export function useAccountDraft(initial = '') {
  const [account, set] = useState({ id: initial, edit: 0 });
  return {
    accountId: account.id,
    setAccountId: id => set(current => ({ id, edit: current.edit + 1 })),
    edit: account.edit,
    fill: id => set(current => current.id.trim() ? current : { ...current, id, auto: true }),
    clearAuto: () => set(current => current.auto ? { ...current, id: '', auto: false } : current),
  };
}

function PermissionSummary({ platform, result }) {
  if (platform === 'telegram') {
    if (result.groupPrivacy === 'on') return html`<p>${t(
      'Group privacy is on. In @BotFather, send /setprivacy → Disable, then re-add the bot. Group admins are exempt.',
      '群隐私模式已开启。向 @BotFather 发送 /setprivacy → Disable，再重新拉群。群管理员不受此限制。',
    )}</p>`;
    return html`<p>${result.groupPrivacy === 'off'
      ? t('Group privacy is off.', '群隐私模式已关闭。')
      : t('Group privacy unknown.', '群隐私模式未知。')}</p>`;
  }
  const permission = result.messageContent === 'granted' ? t('Granted', '已授权')
    : result.messageContent === 'limited' ? t('Granted for fewer than 100 servers', '已授权（少于 100 个服务器）')
    : result.messageContent === 'off' ? t('Off', '未开启') : t('Unknown', '未知');
  return html`<p>${t('Portal · Message Content', '开发者门户 · 消息内容权限')} · ${permission}</p>
    <p>${t('Gateway · Bit 15', '本地 Gateway · 第 15 位')} · ${result.requested
      ? t('Subscribed', '已订阅') : t('Not subscribed', '未订阅')}</p>`;
}

export function deliveryNotice({ outcome, code }, discord) {
  if (outcome === 'success') return t('Test message sent.', '测试消息已发送。');
  if (outcome === 'failed') {
    switch (code) {
      case 'invalid_target': return t('Check the target ID.', '请检查目标 ID。');
      case 'paused': return t('Test messages are disabled while paused.', '暂停期间无法试发。');
      case 'auth_invalid': return t('Invalid token.', '令牌无效。');
      case 'auth_unknown': return t('Could not verify token.', '未能验证令牌。');
      case 'account_mismatch': return t('Account ID does not match this token.', '账号 ID 与令牌不匹配。');
      case 'rejected': return t('Message rejected. Check the ID and send permissions.', '消息被拒绝，请检查目标 ID 和发送权限。');
      default: return t('Send failed.', '发送失败。');
    }
  }
  // Includes unconfirmed receipts and transport interruptions.
  return discord
    ? t('Delivery unknown. Check the channel before sending again.', '发送结果未知，请先到频道核实再决定是否重发。')
    : t('Delivery unknown. Check the chat before sending again.', '发送结果未知，请先到目标会话核实再决定是否重发。');
}

export function BotChecks({ draft, token, paused, disabled }) {
  const { platform, account, instanceId, settings, enabled, essentialMode, configHash } = draft;
  const discord = platform === 'discord';
  const [result, setResult] = useState(null);
  const [target, setTarget] = useState('');
  const [receipt, setReceipt] = useState(null);
  const [busy, setBusy] = useState('');
  const active = useRef(null);
  const panel = useRef(null);

  // A changed draft invalidates both requests, including A → B → A changes.
  // An ID filled by this response is part of the same draft.
  useLayoutEffect(() => {
    setBusy('');
    setResult(null);
    setTarget('');
    setReceipt(null);
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [token, platform, instanceId, account.edit, settings, enabled, essentialMode, configHash]);
  useLayoutEffect(() => {
    if (result || receipt) panel.current?.scrollIntoView?.({ block: 'nearest' });
  }, [result, receipt]);

  // A stopped daemon has no live status. Tasks also reads the persisted pause.
  const offline = paused == null && result?.auth === 'valid';
  const tasks = useAsync(signal => offline ? api('/api/tasks', { signal }) : null, [offline]);
  const suspended = paused ?? tasks.data?.paused;

  const accountId = account.accountId.trim();
  const targetId = target.trim();
  const mismatch = Boolean(result?.accountId && result.accountId !== accountId);
  const canSend = suspended === false && !mismatch && result?.auth === 'valid' && /^\d+$/.test(accountId)
    && (discord ? /^[1-9]\d{0,20}$/ : /^-?[1-9]\d{0,19}$/).test(targetId);

  const run = async action => {
    const sending = action === 'test-message';
    if (disabled || active.current || !token.trim() || (sending && !canSend)) return;
    const request = new AbortController();
    active.current = request;
    setBusy(action);
    setReceipt(null);
    if (!sending) setResult(null);
    const body = { token: token.trim() };
    if (sending) Object.assign(body, { accountId, targetId });
    else if (discord) body.intents = settings.intents ?? 65025;
    try {
      const data = await api(`/api/apps/${platform}/${action}`, {
        method: 'POST', body, sensitive: true, timeout: 30_000, signal: request.signal,
      });
      if (active.current !== request) return;
      if (sending) {
        setReceipt({ outcome: data?.outcome, code: data?.code });
      } else {
        const id = typeof data?.accountId === 'string' && /^\d+$/.test(data.accountId) ? data.accountId : '';
        if (data?.auth === 'valid' && id) account.fill(id);
        setResult({ auth: data?.auth, accountId: id, groupPrivacy: data?.groupPrivacy,
          messageContent: data?.messageContent, requested: data?.requested });
      }
    } catch {
      if (active.current !== request) return;
      if (sending) setReceipt({ outcome: 'unknown' });
      else setResult({ auth: 'unknown' });
    } finally {
      if (active.current === request) {
        active.current = null;
        setBusy('');
      }
    }
  };

  const label = discord ? t('Discord channel ID', 'Discord 频道 ID') : t('Telegram chat_id', 'Telegram 会话 chat_id');
  return html`<div ref=${panel} class="bot-checks small">
    <div class="row wrap">
      <button type="button" class="tiny" disabled=${disabled || !!busy || !token.trim()} onClick=${() => run('diagnose')}>
        ${busy === 'diagnose' ? t('Checking…', '自检中…') : t('Diagnose', '自检')}
      </button>
      ${!result ? html`<span class="muted">${t('Checks without saving.', '自检不会保存令牌。')}</span>`
        : result.auth === 'valid' ? html`<${Badge} kind="ok">${t('Token valid', '令牌有效')}<//> ${result.accountId}`
        : html`<span class="warn-text" role="status">${result.auth === 'invalid'
          ? t('Invalid token.', '令牌无效。') : t('Could not verify token.', '未能验证令牌。')}</span>`}
    </div>
    ${result?.auth === 'valid' && html`
      <div role="status"><${PermissionSummary} platform=${platform} result=${result} /></div>
      ${mismatch && html`<p class="warn-text">${t('Account ID does not match this token.', '账号 ID 与令牌不匹配。')}</p>`}
      <div class="row wrap">
        <input class="mono" type="text" autocomplete="off" spellcheck="false" aria-label=${label} placeholder=${label}
          value=${target} disabled=${!!busy} onInput=${event => { setTarget(event.currentTarget.value); setReceipt(null); }} />
        <button type="button" class="tiny" disabled=${disabled || !!busy || !canSend} onClick=${() => run('test-message')}>
          ${busy === 'test-message' ? t('Sending…', '发送中…') : t('Send test message', '发测试消息')}
        </button>
      </div>
      ${suspended && receipt?.code !== 'paused' && html`<p class="warn-text">${t('Test messages are disabled while paused.', '暂停期间无法试发。')}</p>`}
      ${offline && tasks.error && html`<p class="warn-text">${t('Pause status unavailable.', '无法确认暂停状态。')}</p>`}
      ${receipt && html`<p class=${receipt.outcome === 'success' ? '' : 'warn-text'} role="status">${deliveryNotice(receipt, discord)}</p>`}
    `}
  </div>`;
}
