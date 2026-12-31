import { getLang, html, t, useEffect, useLayoutEffect, useOperation, useRef, useState } from '../lib.js';
import { followPrivateChat } from './client.js';
import { useLifeDialog } from './dialog.js';
import { invokeDesktop, isDesktopShell } from '../desktop-bridge.js';

// Consent and the message cursor belong to this window only. No
// names, message IDs, chat text or permissions are written to web storage.
let subscription;
export const wantsBackgroundUpdates = () => Boolean(subscription);

// /api/life already selects one verified private thread. Never subscribe to
// the management feed. Keep a high-water mark even if history is truncated,
// and remember ties so two receipts in the same millisecond work correctly.
function messageCursor(history) {
  let at = -Infinity;
  const ids = new Set();
  function advance(messages) {
    let newest;
    for (const message of messages) {
      if (!Number.isSafeInteger(message.at) || message.at < at || !message.id
        || (message.roomType && message.roomType !== 'private')
        || (message.conversationType && message.conversationType !== 'private')) continue;
      if (message.at > at) {
        at = message.at;
        ids.clear();
      }
      if (ids.has(message.id)) continue;
      ids.add(message.id);
      if (message.from === 'resident') newest = message.id;
    }
    return newest;
  }
  advance(history);
  return advance;
}

// Only one tab may alert for this origin. Where Web Locks are unavailable
// the browser's stable, non-renotifying tag also coalesces pending banners.
function claimAlerts() {
  const locks = window.navigator?.locks;
  if (!locks) return () => {};
  return new Promise((resolve, reject) => {
    locks.request('qiuyue-life-alerts', { ifAvailable: true }, lock => {
      if (!lock) return resolve(null);
      return new Promise(release => resolve(release));
    }).catch(reject);
  });
}

export function presence({ phase, activity }) {
  return ['offline', 'paused', 'resting', 'unavailable'].includes(phase) ? phase : activity || phase;
}

export function phaseLabel(data) {
  switch (presence(data)) {
    case 'drawing': return t('Drawing', '正在画画');
    case 'reading': return t('Reading', '正在阅读');
    case 'searching': return t('Looking something up', '正在查资料');
    case 'offline': return t('Offline', '暂时未连接');
    case 'unavailable': return t('Temporarily unable to respond', '暂时无法回应');
    case 'paused': return t('Paused', '已暂停运行');
    case 'resting': return t('Resting', '正在休息');
    case 'thinking': return t('Thinking', '正在想事情');
    case 'acting': return t('Busy', '正在忙');
    case 'reviewing': return t('Revisiting memories', '正在整理回忆');
    default: return t('Here', '在这里');
  }
}

function SmallWindow({ data, restore, busy, error }) {
  const panel = useLifeDialog();
  const back = t('Return to full window', '返回完整窗口');
  return html`<dialog ref=${panel} class="life-compact" aria-label=${t('Desk companion', '桌面陪伴')}
    onCancel=${event => { event.preventDefault(); restore(false); }}>
    <button type="button" class="life-expand" title=${back} aria-label=${back} disabled=${busy}
      onClick=${() => restore(false)}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-7 7M10 20H4v-6m0 6 7-7"/></svg>
    </button>
    <div class="life-compact-body">
      <h1 dir="auto" title=${data.name}>${data.name}</h1>
      <div role="status" class="life-compact-status" data-phase=${data.phase}>${data.statusLabel || phaseLabel(data)}</div>
      ${error && html`<p role="alert">${error}</p>`}
      <button type="button" class="life-cta" disabled=${busy} onClick=${() => restore(true)}>
        ${data.configured ? t('Open chat', '打开聊天') : t('Set up local chat', '设置本地对话')}
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 19 19 5M6 5h13v13"/></svg>
      </button>
    </div>
  </dialog>`;
}

async function windowMode(compact) {
  const result = await invokeDesktop('life_companion', { compact });
  if (typeof result !== 'boolean') throw new Error();
  return result;
}

function Controls({ data, openChat, desktop, workbench, reading }) {
  const [expanded, setExpanded] = useState(false);
  const [compact, setCompact] = useState(false);
  const [alerts, setAlerts] = useState(false);
  const [error, setError] = useState('');
  const [busy, run] = useOperation();
  const tools = useRef();
  const toggle = useRef();
  const latest = useRef(data);
  const current = useRef();
  const modeRequest = useRef(0);
  const page = useRef(0);

  function stopAlerts() {
    const active = current.current;
    if (!active) return;
    current.current = undefined;
    if (subscription === active) subscription = undefined;
    active.poll?.stop();
    active.release();
    active.banner?.close();
    setAlerts(false);
  }

  function alertFailed() {
    stopAlerts();
    setError(t('Alerts are off. Check notification permissions.', '提醒已关闭，请检查通知权限。'));
  }

  const toggleAlerts = () => run('alerts', async () => {
    setError('');
    if (current.current) return stopAlerts();
    const request = page.current;
    try {
      if (!desktop) {
        const api = window.Notification;
        const result = api.permission === 'default' ? await api.requestPermission() : api.permission;
        if (result !== 'granted') return alertFailed();
      }
      const release = await claimAlerts();
      if (!release) return setError(t('Alerts are on in another tab.', '已在其他标签页开启提醒。'));
      if (request !== page.current || !latest.current?.configured) return release();
      const active = subscription = current.current = { release };
      if (workbench) {
        // Only poll after consent. Never read the operator event stream for alerts.
        active.poll = followPrivateChat(next => {
          if (active !== current.current) return;
          if (!next.operator || !next.configured || (active.advance && active.viewKey !== next.viewKey)) return stopAlerts();
          if (active.advance) notify(active, next.messages);
          else {
            active.viewKey = next.viewKey;
            active.advance = messageCursor(next.messages);
          }
        }, { alertsOnly: true, background: wantsBackgroundUpdates, signedOut: stopAlerts });
      } else active.advance = messageCursor(latest.current.messages);
      setAlerts(true);
    } catch { alertFailed(); }
  });

  function enterChat(id) {
    setExpanded(false);
    if (data.configured) openChat(id);
    else window.location.hash = '#/apps';
  }

  const resize = (small, chat = false) => run('window', async () => {
    modeRequest.current++;
    setError('');
    let actual;
    try { actual = await windowMode(small); }
    catch (err) {
      if (err === 'fullscreen') return setError(t('Leave full screen first.', '请先退出全屏。'));
      // A lost response is not proof the resize failed. Inspect once, never
      // repeat the command or open a conversation behind a pinned panel.
      actual = await windowMode(null).catch(() => undefined);
    }
    if (!latest.current) return;
    if (actual !== undefined) setCompact(actual);
    if (actual !== small) {
      setError(t('Could not confirm window size. Check the window and try again.', '无法确认窗口大小，请检查后再试。'));
      return;
    }
    setExpanded(false);
    toggle.current?.focus();
    if (chat) enterChat();
  });

  useLayoutEffect(() => {
    if (desktop) {
      const request = modeRequest.current;
      windowMode(null).then(value => {
        if (latest.current && request === modeRequest.current) setCompact(value);
      }).catch(() => {});
    }
    const leave = () => { page.current++; stopAlerts(); };
    window.addEventListener('pagehide', leave);
    return () => {
      latest.current = null;
      window.removeEventListener('pagehide', leave);
      leave();
    };
  }, []);

  useLayoutEffect(() => {
    latest.current = data;
    const active = current.current;
    if (!active) return;
    if (!data.configured) return stopAlerts();
    if (!desktop && window.Notification?.permission !== 'granted') return alertFailed();
    if (!workbench) notify(active, data.messages);
  }, [data]);

  function notify(active, messages) {
    const id = active.advance(messages);
    const inChat = workbench
      ? document.querySelector('.conversation-thread[data-primary-chat] .thread-stream') && !document.querySelector('.life-compact[open]')
      : reading;
    if (!id || (inChat && !document.hidden && document.hasFocus?.())) return;
    const fail = () => { if (current.current === active) alertFailed(); };
    if (desktop) {
      invokeDesktop('notify_private_message', { zh: getLang() === 'zh' }).catch(fail);
      return;
    }
    try {
      active.banner?.close();
      const banner = active.banner = new window.Notification('Qiuyue OS', {
        body: t('New private message', '收到一条私信'), tag: 'qiuyue-life', renotify: false,
      });
      banner.onclick = () => {
        if (active !== current.current || banner !== active.banner) return;
        banner.close();
        window.focus();
        enterChat(!workbench && latest.current.messages.some(m => m.id === id) ? id : undefined);
      };
      banner.onerror = () => { if (banner === active.banner) fail(); };
    } catch { fail(); }
  }

  useEffect(() => {
    if (!desktop || !alerts) return;
    const activate = () => {
      if (!current.current) return;
      if (compact) resize(false, true);
      else enterChat();
    };
    window.addEventListener('qiuyue:private-alert', activate);
    return () => window.removeEventListener('qiuyue:private-alert', activate);
  }, [desktop, alerts, compact]);

  useEffect(() => {
    if (!expanded) return;
    const outside = event => { if (!tools.current?.contains(event.target)) setExpanded(false); };
    const escape = event => {
      if (event.key === 'Escape') { setExpanded(false); toggle.current?.focus(); }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [expanded]);

  const label = desktop ? t('Desk companion and alerts', '桌面陪伴与提醒') : t('Message alerts', '消息提醒');
  const notification = t('Private message alerts', '私信提醒');
  return html`<div class="life-companion" ref=${tools}>
    <button type="button" class="life-tool" ref=${toggle} title=${expanded ? undefined : label} aria-label=${label}
      aria-expanded=${expanded} data-alerts=${alerts} onClick=${() => setExpanded(!expanded)}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <rect x="2" y="3.5" width="20" height="14.5" rx="3"/>
        <path d="M8 21h8m-4-3v3M11 7a4 4 0 1 0 5 5 4.3 4.3 0 0 1-5-5Z"/>
      </svg>
    </button>
    ${expanded && html`<section class="life-companion-menu" aria-label=${label}>
      ${desktop && html`<button type="button" class="life-pin" disabled=${Boolean(busy)} onClick=${() => resize(true)}>
        <span>${t('Desk companion', '桌面陪伴')}
          <small>${t('Keep a small window on top', '打开始终置顶的小窗')}</small>
        </span>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 3H5a2 2 0 0 0-2 2v12M21 8V5a2 2 0 0 0-2-2M3 19a2 2 0 0 0 2 2h2"/><rect x="10" y="11" width="11" height="10" rx="2"/></svg>
      </button>`}
      ${data.configured && html`
        <div class="life-alert-row">
          <span>${notification}</span>
          <button type="button" class="life-alert-switch" role="switch" aria-checked=${alerts} aria-label=${notification}
            aria-describedby="life-alert-privacy" disabled=${Boolean(busy)} onClick=${toggleAlerts}></button>
        </div>
        <small id="life-alert-privacy">${t('Only while this window is open. Names and messages stay hidden.', '仅在此窗口打开时提醒，隐藏姓名和消息内容。')}</small>
      `}
      ${error && html`<p role="alert">${error}</p>`}
    </section>`}
    ${compact && html`<${SmallWindow} data=${data} busy=${Boolean(busy)} error=${error}
      restore=${chat => resize(false, chat)} />`}
  </div>`;
}

export function LifeCompanion({ data, openChat, workbench = false, reading = false }) {
  const desktop = isDesktopShell();
  if (desktop ? data.operator !== true : !data.configured || typeof window.Notification?.requestPermission !== 'function') return null;
  return html`<${Controls} key=${data.viewKey ?? data.revision} data=${data} openChat=${openChat} desktop=${desktop} workbench=${workbench} reading=${reading} />`;
}
