import { Fragment, render } from 'preact';
import { useErrorBoundary, useLayoutEffect } from 'preact/hooks';
import { canLeavePage } from './navigation.js';
import { api, Badge, failed, getLang, html, Modal, setLang, t, toast, Toasts, useCallback, useEffect, useRef, useState } from './lib.js';
import { runtimeState } from './runtime-state.js';
import { changedFilesLabel, pendingRestartTitle, ServiceActionModal, useServiceAction } from './service-actions.js';
import { Appearance } from './appearance.js';
import { isDesktopShell, openDataDir, openExternalUrl } from './desktop-bridge.js';
import { setIdentityName } from './feed-model.js';
import { Icon } from './icons.js';
import { awaitingLifeStartup, openLifeAtLaunch, rememberSetupLanguage, setupLanguage, shouldOpenSetup, verifyLocalChatView } from './setup-flow.js';
import { OnboardingWizard } from './onboarding-wizard.js';
import { ConversationsPage } from './pages/conversations.js';
import { Overview } from './pages/overview.js';
import { ChroniclePage } from './pages/chronicle.js';
import { MemoriesPage } from './pages/memories.js';
import { GalleryPage } from './pages/gallery.js';
import { PersonaPage } from './pages/persona.js';
import { AnalyticsPage } from './pages/analytics.js';
import { WorkbenchPage } from './pages/workbench.js';
import { ModelsPage } from './pages/models.js';
import { AppsPage, AppViewModal, buildLocalChatInstance } from './pages/apps.js';
import { ConfigPage } from './pages/config.js';
import { LifeAccessPage } from './pages/life-access.js';
import { ParticipationPage } from './pages/participation.js';

const navGroups = () => [
  {
    label: t('Daily life', '日常'),
    items: [
      ['overview', t('Overview', '运行总览'), Overview],
      ['conversations', t('Conversations', '对话'), ConversationsPage],
      ['chronicle', t('Life chronicle', '生活记录'), ChroniclePage],
      ['memories', t('Memories & people', '记忆与人物'), MemoriesPage],
      ['gallery', t('Gallery', '作品画廊'), GalleryPage],
    ],
  },
  {
    label: t('Manage', '管理'),
    items: [
      ['apps', t('Apps & accounts', '应用与账号'), AppsPage],
      ['participation', t('Group participation', '群聊参与'), ParticipationPage],
      ['access', t('Life access', '生活访问'), LifeAccessPage],
      ['models', t('Models & keys', '模型与凭据'), ModelsPage],
      ['persona', t('Persona & prompt', '人格与提示词'), PersonaPage],
      ['config', t('Configuration', '运行配置'), ConfigPage],
    ],
  },
  {
    label: t('Maintenance', '维护'),
    items: [
      ['analytics', t('Usage & cost', '用量与费用'), AnalyticsPage],
      ['workbench', t('Health & evaluation', '诊断与评测'), WorkbenchPage],
    ],
  },
];

function Navigation({ groups, current, desktop, onSelect }) {
  return html`<nav aria-label=${t('Main navigation', '主导航')}>
    <a class="life-link" href="/life"><${Icon} name="moon" />${t('Open Life', '进入生活')}<${Icon} name="arrow" /></a>
    ${groups.map(group => html`<${Fragment} key=${group.label}>
      <div class="nav-label">${group.label}</div>
      ${group.items.map(([id, label]) => html`
        <a key=${id} href=${`#/${id}`} onClick=${onSelect} class=${id === current.id ? 'active' : ''} aria-current=${id === current.id ? 'page' : undefined}>
          <${Icon} name=${id === 'conversations' ? 'chat' : id} /><span>${label}</span>
        </a>`)}
    <//>`)}
  </nav>
  <div class="side-foot">
    ${desktop?.desktop ? html`
      ${isDesktopShell() ? html`<button type="button" class="ghost" onClick=${() => openDataDir().catch(failed)}><${Icon} name="folder" />${t('Data folder', '打开数据目录')}</button>` : null}
      <a href="#/config/desktop" onClick=${onSelect}><${Icon} name="sliders" />${t('Desktop settings', '桌面设置')}</a>
    ` : html`<a href="#/overview/logs" onClick=${onSelect}><${Icon} name="pulse" />${t('Runtime log', '运行日志')}</a>`}
    ${desktop?.version ? html`<span class="side-muted">Qiuyue OS v${desktop.version}${desktop.portable ? t(' · Portable', ' · 便携') : ''}</span>` : null}
  </div>`;
}

function parseRoute() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  const head = parts[0] || 'overview';
  // Backwards-compatible aliases for old bookmarks pointing at #/prompt or #/plugins.
  if (head === 'prompt') return { id: 'persona', subtab: 'prompt', detail: '' };
  if (head === 'plugins') {
    const rest = parts.slice(1).join('/');
    try { history.replaceState(null, '', rest ? `#/apps/${rest}` : '#/apps'); } catch { /* ignore */ }
    return { id: 'apps', subtab: parts[1] || '' };
  }
  return { id: head, subtab: parts[1] || '', detail: parts[2] || '' };
}

function disconnected(message = '', state = 'disconnected') {
  return { connected: false, state, message, status: undefined, items: [] };
}

/** The overview, polled, and the daemon's live view, pushed: every page reads both. */
function useLive() {
  const [live, setLive] = useState(() => disconnected('', typeof EventSource === 'function' ? 'connecting' : 'disconnected'));
  useEffect(() => {
    if (typeof EventSource !== 'function') return;
    const source = new EventSource('/api/live');
    source.onmessage = message => {
      let packet;
      try { packet = JSON.parse(message.data); } catch { return; }
      if (!packet?.type) return;
      setLive(current => {
        // Only a connected snapshot establishes a new baseline after either link drops.
        if (packet.type === 'connection') return packet.connected ? current : disconnected(packet.message, 'disconnected');
        if (packet.type === 'snapshot') return packet.connected
          ? { connected: true, state: 'connected', message: packet.message, status: packet.status, items: packet.items }
          : disconnected(packet.message, 'disconnected');
        if (!current.connected || !packet.change) return current;
        const { change } = packet;
        if (change.type === 'status') return { ...current, status: change.status };
        if (!change.item) return current;
        const items = current.items.filter(item => item.id !== change.item.id);
        items.push(change.item);
        return { ...current, items: items.slice(-300) };
      });
    };
    source.onerror = () => setLive(disconnected(t('Page connection lost; reconnecting', '网页连接中断，正在重连'), 'reconnecting'));
    return () => source.close();
  }, []);
  return live;
}

async function readOverview(signal) {
  const next = await api('/api/overview', { signal, timeout: 15_000 });
  if (!next?.daemon || !next.config || !Array.isArray(next.daemon.changed)) {
    throw new Error(t('No valid status was received.', '没有收到完整的运行状态。'));
  }
  return next;
}

// A user action or visibility change supersedes an earlier poll. Slow connections
// still get the whole request budget instead of being cancelled every five seconds.
function useOverview(initial) {
  const [overview, setOverview] = useState(initial);
  const [error, setError] = useState(null);
  const pending = useRef(null);
  const refresh = useCallback(async () => {
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    try {
      const next = await readOverview(request.signal);
      if (request.signal.aborted) return;
      setOverview(next);
      setError(null);
      return next;
    } catch (err) {
      if (!request.signal.aborted) setError(err);
    } finally {
      if (pending.current === request) pending.current = null;
    }
  }, []);
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden && !pending.current) refresh(); }, 5000);
    const shown = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', shown);
    addEventListener('online', shown);
    return () => {
      clearInterval(timer);
      pending.current?.abort();
      document.removeEventListener('visibilitychange', shown);
      removeEventListener('online', shown);
    };
  }, [refresh]);
  return { overview, error, refresh };
}

function PageBoundary({ children }) {
  const [error, retry] = useErrorBoundary();
  if (!error) return children;
  return html`<section class="card error-card" role="alert">
    <h2>${t('This page could not be displayed', '此页暂时无法显示')}</h2>
    <p>${error.message}</p>
    <button onClick=${retry}>${t('Retry', '重试')}</button>
    <a class="button ghost" href="#/overview">${t('Overview', '返回总览')}</a>
  </section>`;
}

export function App({ initial }) {
  const [route, setRoute] = useState(parseRoute);
  const { overview, error, refresh } = useOverview(initial);
  const [wizardActive, setWizardActive] = useState(() => shouldOpenSetup(initial, location.hash));
  const [autoOpenLocalChat, setAutoOpenLocalChat] = useState(false);
  const [updateInfo, setUpdateInfo] = useState(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const live = useLive();
  const [menuOpen, setMenuOpen] = useState(false);
  const [restartOpen, setRestartOpen] = useState(false);
  const [localChatOpen, setLocalChatOpen] = useState(false);

  // The first click can arrive before passive effects run. Subscribe as
  // part of mounting the controls, including on a restored history entry.
  useLayoutEffect(() => {
    let previous = location.hash;
    const change = async () => {
      const next = parseRoute();
      const target = location.hash;
      const switchingView = route.id === 'apps' && route.subtab !== next.subtab
        && [route.subtab, next.subtab].some(tab => tab?.startsWith('view:'));
      const switchingGroup = route.id === 'participation' && (next.subtab !== route.subtab || next.detail !== route.detail);
      if (route.id !== next.id || switchingView || switchingGroup) {
        const leave = await canLeavePage();
        if (location.hash !== target) return;
        if (!leave) {
          history.replaceState(null, '', previous || '#/overview');
          return;
        }
        // A subtab history change leaves the in-place chat and its draft mounted.
        setLocalChatOpen(false);
        window.scrollTo?.(0, 0);
      }
      previous = location.hash;
      setMenuOpen(false);
      setRoute(next);
    };
    addEventListener('hashchange', change);
    return () => removeEventListener('hashchange', change);
  }, [route.id, route.subtab, route.detail]);

  // A fresh backup browser has no profile language for polling to apply.
  const uninitialized = overview.onboarding?.configExists === false;
  if (!wizardActive && !uninitialized && overview.lang && overview.lang !== getLang()) setLang(overview.lang);
  useEffect(() => {
    if (overview.config.valid) rememberSetupLanguage(null);
  }, [overview.config.valid]);
  useEffect(() => {
    document.title = t('Qiuyue OS · Operator Workbench', '秋月 OS · 系统工作台');
    setIdentityName(overview.identityName);
  }, [overview.lang, overview.identityName, wizardActive]);
  // Check GitHub Releases gently once in desktop mode.
  useEffect(() => {
    if (!overview.desktop?.desktop) return;
    let cancelled = false;
    api('/api/desktop/updates').then(info => {
      if (!cancelled && info?.updateAvailable) setUpdateInfo(info);
    }, () => {});
    return () => { cancelled = true; };
  }, [overview.desktop?.desktop]);
  const connection = error ? html`<div role="alert" class="note warn refresh-error">
    <span><strong>${t('Status may be outdated.', '当前为上次读取的状态。')}</strong> ${error.message}</span>
    <button class="tiny" onClick=${refresh}>${t('Retry', '重试')}</button>
  </div>` : null;

  if (wizardActive) {
    return html`
      ${connection}
      <${OnboardingWizard}
        overview=${overview}
        refresh=${refresh}
        onSkip=${() => {
          if (uninitialized) rememberSetupLanguage(getLang());
          setWizardActive(false);
          location.hash = '#/overview';
          window.scrollTo?.(0, 0);
        }}
        onComplete=${opts => {
          if (opts?.openLife) { location.replace('/life'); return; }
          setWizardActive(false);
          window.scrollTo?.(0, 0);
          if (opts?.openLocalChat) setAutoOpenLocalChat(true);
          if (location.hash !== '#/overview') location.hash = '#/overview';
        }}
      />
      <${Toasts} />
    `;
  }

  const groups = navGroups();
  const flat = groups.flatMap(g => g.items.map(item => ({ group: g.label, id: item[0], label: item[1], Page: item[2] })));
  const current = flat.find(item => item.id === route.id) ?? flat[0];
  const Page = current.Page;
  const state = runtimeState(overview, live, Boolean(error));
  const accessLost = error?.status === 401 || error?.status === 403;
  const { locked: restartLocked, act: actService } = useServiceAction({
    overview,
    refresh,
    state,
    stale: Boolean(error),
    onStarted: () => setRestartOpen(false),
  });
  const pending = overview.daemon.running && overview.daemon.changed.length > 0;
  const desktop = overview.desktop;
  const localChatInstance = buildLocalChatInstance(overview.onboarding);
  const openLocalChat = () => {
    if (localChatInstance && state.ready) setLocalChatOpen(true);
  };
  const panelLabel = overview.identityName || t('Qiuyue OS', '秋月 OS');
  const restartTitle = pending ? pendingRestartTitle(overview.daemon.changed, Boolean(overview.service)) : '';
  const handlePendingRestart = () => {
    if (overview.service) {
      setRestartOpen(true);
      return;
    }
    const files = changedFilesLabel(overview.daemon.changed);
    toast(
      files
        ? t(`This service is managed externally. Restart it manually to apply changes to ${files}.`, `当前服务由外部托管，请在外部手动重启以应用 ${files} 的修改。`)
        : t('This service is managed externally. Restart it manually to apply changes.', '当前服务由外部托管，请在外部手动重启以应用修改。'),
      'warn',
    );
    if (current.id !== 'overview') location.hash = '#/overview';
  };

  return html`<div class="shell">
    <aside class="side">
      <a class="brand" href="#/overview">
        <span class="brand-moon" aria-hidden="true"></span>
        <span>${t('Qiuyue OS', '秋月 OS')}<small>DIGITAL LIFE OS</small></span>
      </a>
      <${Navigation} groups=${groups} current=${current} desktop=${desktop} />
    </aside>

    <div class=${current.id === 'conversations' ? 'workspace conversation-workspace' : 'workspace'}>
      <header class="topbar">
        <div class="row panel-identity">
          <button class="icon ghost nav-trigger" type="button" aria-expanded=${menuOpen}
            aria-label=${t('Open navigation', '打开导航')} onClick=${() => setMenuOpen(true)}><${Icon} name="menu" /></button>
          <a href="#/overview" class="identity-name" title=${panelLabel}>${panelLabel}</a>
          <a class="connection-state" href=${state.href} title=${state.attention?.detail ?? state.detail} data-runtime-tone=${state.tone || 'neutral'}>
            <span class=${`dot ${state.tone}`.trim()} aria-hidden="true"></span>
            <span>${state.label}</span>
          </a>
          ${state.liveNotice ? html`<span class="live-notice" role="status" title=${state.liveNotice.title} aria-label=${state.liveNotice.label}>
            <${Icon} name="alert" />
            <span class="live-notice-text">${state.liveNotice.label}</span>
          </span>` : null}
        </div>
        <div class="row topbar-right">
          ${!overview.config.valid && overview.onboarding?.configExists
            ? html`<a href="#/config/raw"><${Badge} kind="bad">${t('Check config', '修复配置')}<//></a>`
            : pending ? html`<button type="button" class="restart-badge" title=${restartTitle} aria-label=${restartTitle}
                onClick=${handlePendingRestart}><${Icon} name="refresh" /><span>${t('Restart needed', '待重启')}</span></button>` : null}
          ${localChatInstance && state.ready && current.id !== 'conversations'
            ? html`<button type="button" class="ghost top-chat" aria-label=${t('Local chat', '本地对话')}
                title=${t('Local chat', '本地对话')} onClick=${openLocalChat}><${Icon} name="chat" /><span class="top-chat-label">${t('Local chat', '本地对话')}</span></button>` : null}
          <${Appearance} />
        </div>
      </header>
      <main class="content" id="panel-content">
        ${updateInfo?.updateAvailable && !updateDismissed ? html`
          <div class="update-banner">
            <strong>${t(`v${updateInfo.latestVersion} is available`, `有新版本 v${updateInfo.latestVersion}`)}</strong>
            <div class="row wrap" style="gap:8px">
              <button type="button" class="primary tiny" onClick=${() => openExternalUrl(updateInfo.releaseUrl)}>${t('Download update ↗', '前往下载新版 ↗')}</button>
              <button type="button" class="ghost tiny" onClick=${() => setUpdateDismissed(true)}>${t('Dismiss', '稍后')}</button>
            </div>
          </div>
        ` : null}
        ${connection}
        <${PageBoundary} key=${current.id}>
        <${Page}
          stale=${Boolean(error)}
          accessLost=${accessLost}
          onSetup=${overview.onboarding ? () => setWizardActive(true) : undefined}
          detail=${route.detail}
          overview=${overview}
          live=${live}
          refresh=${refresh}
          subtab=${route.subtab}
          onOpenLocalChat=${current.id === 'overview' ? () => { location.hash = '#/conversations/local'; } : openLocalChat}
          autoOpenLocalChat=${current.id === 'overview' && autoOpenLocalChat}
          onConsumedAutoOpenLocalChat=${() => setAutoOpenLocalChat(false)}
        />
        <//>
      </main>
    </div>
    ${menuOpen ? html`<${Modal} class="nav-dialog" title=${t('Qiuyue OS', '秋月 OS')} onClose=${() => setMenuOpen(false)}>
      <div class="mobile-navigation"><${Navigation} groups=${groups} current=${current} desktop=${desktop} onSelect=${() => setMenuOpen(false)} /></div>
    <//>` : null}
    ${localChatOpen && localChatInstance && !accessLost ? html`<${AppViewModal}
      key=${JSON.stringify([overview.config.hash, overview.forgetRevision?.dbId, localChatInstance.accountId])}
      stale=${Boolean(error)}
      instance=${localChatInstance}
      overview=${overview}
      live=${live}
      refresh=${refresh}
      onClose=${() => setLocalChatOpen(false)}
    />` : null}
    ${restartOpen && overview.service && overview.daemon.running ? html`<${ServiceActionModal}
      action="restart"
      overview=${overview}
      locked=${restartLocked}
      onClose=${() => setRestartOpen(false)}
      onConfirm=${whenIdle => actService('restart', whenIdle)}
    />` : null}
    <${Toasts} />
  </div>`;
}

function OpenFailure({ error }) {
  const [repair, setRepair] = useState(false);
  const retry = async () => { if (await canLeavePage()) start(); };
  if (repair) return html`<main class="content repair-mode">
    <div class="row wrap"><button onClick=${retry}><${Icon} name="refresh" />${t('Retry opening the panel', '重新打开面板')}</button>
      <span class="muted small">${t('Only the configuration editor is available during recovery.', '修复期间只打开配置编辑器。')}</span></div>
    <${PageBoundary}><${ConfigPage} repairOnly refresh=${start} /><//>
    <${Toasts} />
  </main>`;
  const credentialIssue = /credential (?:file|path)|credentialsFile/i.test(error.message);
  return html`<main class="panel-boot" role="alert">
    <span class="brand-moon" aria-hidden="true"></span>
    <h1>${credentialIssue ? t('Check the credential file', '请检查凭据文件') : t('Could not open the panel', '暂时无法打开控制面板')}</h1>
    ${credentialIssue ? html`<p>${t('Repair the file or choose a valid credentialsFile path in configuration, then retry.', '请修复凭据文件，或在配置中改回有效的 credentialsFile 路径，然后重试。')}</p>` : null}
    <p class="small muted">${error.message}</p>
    <div class="row wrap">
      <button class="primary" onClick=${() => start()}>${t('Retry', '重试')}</button>
      ${isDesktopShell() ? html`<button onClick=${() => openDataDir().catch(failed)}>${t('Data folder', '打开数据目录')}</button>` : null}
      ${error.status === 400 ? html`<button class="ghost" onClick=${() => setRepair(true)}>${t('Repair configuration', '修复运行配置')}</button>` : null}
    </div>
    <${Toasts} />
  </main>`;
}

const root = globalThis.document?.getElementById('app');
async function start(autoOpen = false) {
  setLang(globalThis.navigator?.language?.toLowerCase().startsWith('zh') ? 'zh' : 'en');
  render(html`<main class="panel-boot" role="status">${t('Opening Qiuyue OS…', '正在打开秋月 OS…')}</main>`, root);
  // Navigation permanently cancels this launch attempt, even if Back clears
  // the hash before a slow view request answers. Recovery stays in the panel.
  const launch = autoOpen === true && !location.hash ? new AbortController() : null;
  const cancel = () => launch?.abort();
  if (launch) {
    addEventListener('hashchange', cancel);
    addEventListener('pagehide', cancel);
  }
  try {
    let initial = await readOverview();
    try { sessionStorage.removeItem('qiuyue_auto_login_tried'); } catch { /* optional storage */ }
    if (launch) {
      const { signal } = launch;
      const deadline = setTimeout(cancel, 6_000);
      try {
        // Sign-in can finish before managed startup. Only reread status.
        while (!signal.aborted && awaitingLifeStartup(initial, location.hash)) {
          await new Promise(resolve => setTimeout(resolve, 500));
          if (signal.aborted || location.hash) break;
          initial = await readOverview(signal);
        }
        if (!signal.aborted && openLifeAtLaunch(initial, location.hash)) {
          await verifyLocalChatView(initial.onboarding, { signal, timeout: 3_000, reloadOnSignOut: false });
          if (!signal.aborted && !location.hash) {
            location.replace('/life');
            return;
          }
        }
      } catch {
        // A failed optional read must not block the workbench or trigger a restart.
      } finally {
        clearTimeout(deadline);
      }
    }
    setLang(initial.onboarding?.configExists === false ? setupLanguage(initial) : initial.lang);
    setIdentityName(initial.identityName);
    document.title = t('Qiuyue OS · Operator Workbench', '秋月 OS · 系统工作台');
    render(html`<${App} initial=${initial} />`, root);
  } catch (error) {
    render(html`<${OpenFailure} error=${error} />`, root);
  } finally {
    if (launch) {
      removeEventListener('hashchange', cancel);
      removeEventListener('pagehide', cancel);
    }
  }
}
if (root) void start(true);
