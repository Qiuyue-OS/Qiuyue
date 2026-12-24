import { Fragment, render } from 'preact';
import { useErrorBoundary } from 'preact/hooks';
import { canLeavePage } from './navigation.js';
import { api, Badge, getLang, html, setLang, t, Toasts, useCallback, useEffect, useRef, useState } from './lib.js';
import { Appearance } from './appearance.js';
import { isDesktopShell, openDataDir, openExternalUrl } from './desktop-bridge.js';
import { setIdentityName } from './feed-model.js';
import { Icon } from './icons.js';
import { OnboardingWizard } from './onboarding-wizard.js';
import { Overview } from './pages/overview.js';
import { ChroniclePage } from './pages/chronicle.js';
import { MemoriesPage } from './pages/memories.js';
import { GalleryPage } from './pages/gallery.js';
import { PersonaPage } from './pages/persona.js';
import { AnalyticsPage } from './pages/analytics.js';
import { WorkbenchPage } from './pages/workbench.js';
import { ModelsPage } from './pages/models.js';
import { AppsPage } from './pages/apps.js';
import { ConfigPage } from './pages/config.js';

const navGroups = () => [
  {
    label: t('LIFE & OBSERVATION', '日常与观察'),
    items: [
      ['overview', t('Overview & live', '总览与动态'), Overview],
      ['chronicle', t('Life Chronicle', 'TA 的一天'), ChroniclePage],
      ['memories', t('Memories & people', '记忆与人物'), MemoriesPage],
      ['gallery', t('Gallery', '作品画廊'), GalleryPage],
    ],
  },
  {
    label: t('IDENTITY & INSIGHT', '人格与分析'),
    items: [
      ['persona', t('Persona & prompt', '人格与提示词'), PersonaPage],
      ['analytics', t('Cost & cache', '用量与缓存'), AnalyticsPage],
      ['workbench', t('Eval & health', '评测与诊断'), WorkbenchPage],
    ],
  },
  {
    label: t('SYSTEM', '系统与设定'),
    items: [
      ['apps', t('Apps', '应用与账号'), AppsPage],
      ['models', t('Models & keys', '模型与凭据'), ModelsPage],
      ['config', t('Configuration', '运行配置'), ConfigPage],
    ],
  },
];

function parseRoute() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  const head = parts[0] || 'overview';
  // Backwards-compatible aliases for old bookmarks pointing at #/prompt or #/plugins.
  if (head === 'prompt') return { id: 'persona', subtab: 'prompt' };
  if (head === 'plugins') {
    const rest = parts.slice(1).join('/');
    try { history.replaceState(null, '', rest ? `#/apps/${rest}` : '#/apps'); } catch { /* ignore */ }
    return { id: 'apps', subtab: parts[1] || '' };
  }
  return { id: head, subtab: parts[1] || '', detail: parts[2] || '' };
}

function disconnected(message = '') {
  return { connected: false, message, status: undefined, items: [] };
}

/** The overview, polled, and the daemon's live view, pushed: every page reads both. */
function useLive() {
  const [live, setLive] = useState(disconnected);
  useEffect(() => {
    if (typeof EventSource !== 'function') return;
    const source = new EventSource('/api/live');
    source.onmessage = message => {
      let packet;
      try { packet = JSON.parse(message.data); } catch { return; }
      if (!packet?.type) return;
      setLive(current => {
        // Only a connected snapshot establishes a new baseline after either link drops.
        if (packet.type === 'connection') return packet.connected ? current : disconnected(packet.message);
        if (packet.type === 'snapshot') return packet.connected
          ? { connected: true, message: packet.message, status: packet.status, items: packet.items }
          : disconnected(packet.message);
        if (!current.connected || !packet.change) return current;
        const { change } = packet;
        if (change.type === 'status') return { ...current, status: change.status };
        if (!change.item) return current;
        const items = current.items.filter(item => item.id !== change.item.id);
        items.push(change.item);
        return { ...current, items: items.slice(-300) };
      });
    };
    source.onerror = () => setLive(disconnected(t('Page connection lost; reconnecting', '网页连接中断，正在重连')));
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

function App({ initial }) {
  const [route, setRoute] = useState(parseRoute);
  const { overview, error, refresh } = useOverview(initial);
  const [wizardActive, setWizardActive] = useState(() => {
    if (!initial.desktop?.desktop || !initial.onboarding) return false;
    try {
      if (sessionStorage.getItem('qiuyue_wizard_step')) return true;
    } catch { /* ignore */ }
    return !initial.onboarding.configExists || !initial.onboarding.modelReady;
  });
  const [autoOpenLocalChat, setAutoOpenLocalChat] = useState(false);
  const [updateInfo, setUpdateInfo] = useState(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const live = useLive();

  useEffect(() => {
    let previous = location.hash;
    const change = () => {
      const next = parseRoute();
      if (route.id !== next.id) {
        if (!canLeavePage()) {
          history.replaceState(null, '', previous || '#/overview');
          return;
        }
        window.scrollTo?.(0, 0);
      }
      previous = location.hash;
      setRoute(next);
    };
    addEventListener('hashchange', change);
    return () => removeEventListener('hashchange', change);
  }, [route.id]);

  // While onboarding, the operator's unsaved language takes precedence over polling.
  if (!wizardActive && overview.lang && overview.lang !== getLang()) setLang(overview.lang);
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
        onSkip=${() => setWizardActive(false)}
        onComplete=${opts => {
          setWizardActive(false);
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
  const daemon = overview.daemon;
  const paused = live.status?.paused ?? overview.status?.paused;
  const pending = daemon.running && daemon.changed.length > 0;
  const desktop = overview.desktop;

  return html`<div class="shell">
    <aside class="side">
      <a class="brand" href="#/overview">
        <span class="brand-moon" aria-hidden="true"></span>
        <span>${t('Qiuyue OS', '秋月 OS')}<small>DIGITAL LIFE OS</small></span>
      </a>
      <nav aria-label=${t('Main navigation', '主导航')}>
        ${groups.map(group => html`<${Fragment} key=${group.label}>
          <div class="nav-label">${group.label}</div>
          ${group.items.map(([id, label]) => html`
            <a key=${id} href=${`#/${id}`} class=${id === current.id ? 'active' : ''} aria-current=${id === current.id ? 'page' : undefined}>
              <${Icon} name=${id} /><span>${label}</span>
            </a>`)}
        <//>`)}
      </nav>
      <div class="side-foot">
        <div class="side-status-card">
          <div class="row">
            <span class=${`dot ${daemon.running ? (paused ? 'warn' : live.connected ? 'ok' : 'warn') : 'bad'}`}></span>
            <strong>${!daemon.running ? t('Daemon stopped', '服务未运行') : paused ? t('Paused', '思考已暂停') : t('Daemon running', '服务运行中')}</strong>
          </div>
          ${overview.identityName ? html`<span class="side-muted">${t('Identity', '当前主体')} · ${overview.identityName}</span>` : null}
          ${!live.connected ? html`<span class="side-muted warn-text">${t('Offline', '离线只读')}</span>` : null}
          ${pending || !overview.config.valid ? html`<div class="row wrap" style="margin-top:6px">
            ${pending ? html`<a href="#/overview"><${Badge} kind="warn">${t('Restart needed', '待重启')}<//></a>` : null}
            ${!overview.config.valid ? html`<a href="#/config"><${Badge} kind="bad">${t('Config invalid', '配置无效')}<//></a>` : null}
          </div>` : null}
          ${desktop?.desktop ? html`<div class="row between wrap" style="margin-top:8px;padding-top:8px;border-top:1px solid var(--side-line)">
            <span class="side-muted mono">v${desktop.version}${desktop.portable ? ` · ${t('Portable', '便携')}` : ''}</span>
            ${isDesktopShell() ? html`<button type="button" class="link small" onClick=${() => void openDataDir()}>${t('Data folder', '数据目录')}</button>` : null}
          </div>` : null}
        </div>
      </div>
    </aside>

    <div class="workspace">
      <header class="topbar">
        <div class="breadcrumb">
          <span class="crumb-root">${t('Qiuyue OS', '秋月 OS')}</span>
          <span class="crumb-sep">/</span>
          <span class="crumb-group">${current.group}</span>
          <span class="crumb-sep">/</span>
          <strong>${current.label}</strong>
        </div>
        <div class="row wrap topbar-right">
          <${Badge} kind=${!daemon.running ? 'bad' : paused ? 'warn' : live.connected ? 'ok' : 'warn'}>
            <span class=${`dot ${!daemon.running ? 'bad' : paused ? 'warn' : live.connected ? 'ok' : 'warn'}`}></span>
            ${!daemon.running ? t('Offline', '离线') : paused ? t('Paused', '已暂停') : live.connected ? t('Live', '实时') : t('Reconnecting', '重连中')}
          <//>
          <${Appearance} />
        </div>
      </header>
      <main class="content">
        ${updateInfo?.updateAvailable && !updateDismissed ? html`
          <div class="update-banner">
            <div>
              <strong>${t(`v${updateInfo.latestVersion} is available`, `有新版本 v${updateInfo.latestVersion}`)}</strong>
              <span class="small muted"> ${t('(memories & settings are kept)', '（记忆和设置会保留）')}</span>
            </div>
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
          detail=${route.detail}
          overview=${overview}
          live=${live}
          refresh=${refresh}
          subtab=${route.subtab}
          autoOpenLocalChat=${current.id === 'overview' && autoOpenLocalChat}
          onConsumedAutoOpenLocalChat=${() => setAutoOpenLocalChat(false)}
        />
        <//>
      </main>
    </div>
    <${Toasts} />
  </div>`;
}

const root = document.getElementById('app');
async function start() {
  setLang(globalThis.navigator?.language?.toLowerCase().startsWith('zh') ? 'zh' : 'en');
  render(html`<main class="panel-boot" role="status">${t('Opening Qiuyue OS…', '正在打开秋月 OS…')}</main>`, root);
  try {
    const initial = await readOverview();
    setLang(initial.lang);
    setIdentityName(initial.identityName);
    document.title = t('Qiuyue OS · Operator Workbench', '秋月 OS · 系统工作台');
    render(html`<${App} initial=${initial} />`, root);
    try { sessionStorage.removeItem('qiuyue_auto_login_tried'); } catch { /* optional storage */ }
  } catch (error) {
    render(html`<main class="panel-boot" role="alert">
      <span class="brand-moon" aria-hidden="true"></span>
      <h1>${t('Could not open the panel', '暂时无法打开控制面板')}</h1>
      <p>${error.message}</p>
      <button class="primary" onClick=${start}>${t('Retry', '重试')}</button>
    </main>`, root);
  }
}
void start();
