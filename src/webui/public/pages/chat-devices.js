import { useUnsavedChanges } from '../navigation.js';
import { api, Card, failed, fullDate, html, Loading, PageHeader, t, toast, useAsync, useEffect, useOperation, useState } from '../lib.js';

export function ChatDevicesPage() {
  const state = useAsync(signal => api('/api/life-access', { signal }));
  const [label, setLabel] = useState('');
  useUnsavedChanges(Boolean(label));
  const [invitation, setInvitation] = useState(null);
  const [busy, run] = useOperation();
  const data = state.data;
  const code = invitation && invitation.expires === data?.pending ? invitation.code : null;
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) void state.poll(); }, 5_000);
    return () => clearInterval(timer);
  }, [state.reload]);
  useEffect(() => {
    if (!code) return;
    const timeout = setTimeout(() => setInvitation(null), Math.max(0, invitation.expires - Date.now()));
    return () => clearTimeout(timeout);
  }, [code]);
  const issue = event => {
    event.preventDefault();
    run('issue', async () => {
      setInvitation(null);
      try {
        const next = await api('/api/life-access/issue', { method: 'POST', body: { label }, timeout: 12_000 });
        setInvitation(next);
        setLabel('');
      } catch (error) { failed(error); }
      finally { await state.reload(); }
    });
  };
  const revoke = id => run(id, async () => {
    try {
      await api('/api/life-access/revoke', { method: 'POST', body: { id }, timeout: 12_000 });
      if (id === 'pending') setInvitation(null);
    } catch (error) { failed(error); }
    finally { await state.reload(); }
  });
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      toast(t('Code copied.', '已复制连接码。'), 'ok');
    } catch { toast(t('Select the code to copy it manually.', '请选中连接码手动复制。')); }
  };
  return html`<section class="chat-devices stack">
    <${PageHeader} title=${t('Linked browsers', '浏览器配对')} description=${t(
      'Use your private chat on another trusted browser without giving it access to the workbench.',
      '允许自己的其他浏览器使用默认私聊，不授予管理权限。')}>
      ${(!data || data.available) && html`<a class="button ghost" href="#/apps">${t('Apps & accounts', '应用与账号')}</a>`}
    <//>
    ${!data ? html`<${Loading} state=${state} />` : html`
      <${Card} title=${t('Connect your browser', '连接自己的浏览器')}>
        <p>${t(
          'Use only on a device you control. A connected browser can see your recent private messages and shared artwork and send as you.',
          '仅用于你自己的设备。连接后可以查看最近的私聊和共同作品，并以你的身份发言。')}</p>
        ${data.available ? html`
          <form class="row wrap" onSubmit=${issue}>
            <input value=${label} onInput=${e => setLabel(e.target.value)} required maxlength="60"
              aria-label=${t('Device name', '设备名称')} placeholder=${t('Device name, e.g. my tablet', '设备名称，如我的平板')} />
            <button type="submit" class="primary" disabled=${Boolean(busy || !label.trim())}>
              ${data.pending ? t('Replace code', '替换连接码') : t('Create a one-time code', '生成一次性连接码')}
            </button>
          </form>
          ${data.pending && html`<div class="note">
            ${code && html`<div class="row wrap">
              <code class="pair-code">${code}</code><button class="ghost" onClick=${copy}>${t('Copy', '复制')}</button>
            </div>`}
            <div>${t('Open this address in a separate browser profile and enter the code before', '在独立浏览器环境中打开下方地址，输入连接码，有效期至')} ${fullDate(data.pending)}。</div>
            <code>${location.origin}/chat</code>
            <button class="ghost" disabled=${!!busy} onClick=${() => revoke('pending')}>${t('Cancel code', '取消连接码')}</button>
          </div>`}
          <p class="small muted">${t(
            'Codes expire in 5 minutes. For another machine, use your own secure tunnel to this local service. Do not expose the workbench to the internet.',
            '连接码 5 分钟内有效。跨设备请通过安全隧道连接本机服务，在对应地址打开 /chat。请勿将工作台暴露到公网。')}</p>
        ` : html`<a href="#/apps">${t('Set up and start Local Chat first', '请先配置并启动本地对话')}</a>`}
      <//>
      <${Card} title=${t('Connected browsers', '已连接的浏览器')} subtitle=${t(
        'Access lasts up to 24 hours. Restarting the management service or restoring a snapshot ends it.',
        '授权最长 24 小时。重启管理服务或恢复快照会结束授权。')}>
        ${data.devices.length ? data.devices.map(device => html`<div key=${device.id} class="row wrap">
          <strong dir="auto">${device.label}</strong>
          <span class="muted small">${device.active ? t('Expires', '到期时间') : t('Inactive until', '已停用，到期时间')} ${fullDate(device.expires)}</span>
          <button type="button" class="ghost" disabled=${Boolean(busy)} onClick=${() => revoke(device.id)}>${t('Disconnect', '断开连接')}</button>
        </div>`) : html`<p class="muted">${t('No browsers connected.', '还没有连接其他浏览器。')}</p>`}
      <//>
    `}
  </section>`;
}
