import { Fragment, render } from 'preact';
import { api, Badge, getLang, html, setLang, t, Toasts, useEffect, useState } from './lib.js';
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
  return { id: head, subtab: parts[1] || '' };
}

function disconnected(message = '') {
  return { connected: false, message, status: undefined, items: [] };
}

/** The overview, polled, and the daemon's live view, pushed: every page reads both. */
function useLive() {
  const [live, setLive] = useState(disconnected);
  useEffect(() => {
    const source = new EventSource('/api/live');
    source.onmessage = message => {
      const packet = JSON.parse(message.data);
      setLive(current => {
        // Only a connected snapshot establishes a new baseline after either link drops.
        if (packet.type === 'connection') return packet.connected ? current : disconnected(packet.message);
        if (packet.type === 'snapshot') return packet.connected
          ? { connected: true, message: packet.message, status: packet.status, items: packet.items }
          : disconnected(packet.message);
        if (!current.connected) return current;
        const { change } = packet;
        if (change.type === 'status') return { ...current, status: change.status };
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

function App({ initial }) {
  const [route, setRoute] = useState(parseRoute);
  const [overview, setOverview] = useState(initial);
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
    const change = () => setRoute(parseRoute());
    addEventListener('hashchange', change);
    return () => removeEventListener('hashchange', change);
  }, []);

  const refresh = () => api('/api/overview').then(next => {
    setOverview(next);
    return next;
  }, () => {});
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
  // A tab nobody is looking at asks nothing; it catches up when it is shown again.
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) refresh(); }, 5000);
    const shown = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', shown);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', shown); };
  }, []);

  if (wizardActive) {
    return html`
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
          <span class="side-muted">${live.connected ? t('Live telemetry connected', '实时动态流已连接') : t('Read-only database view', '数据库只读视图可用')}</span>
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
              <strong>${t(`New version available: v${updateInfo.latestVersion}`, `发现新版本：v${updateInfo.latestVersion}`)}</strong>
              <span class="small muted"> · ${t(`Current v${updateInfo.currentVersion}. Upgrading keeps all memories and settings intact.`, `当前 v${updateInfo.currentVersion}，覆盖安装或替换便携程序不会丢失记忆与配置。`)}</span>
            </div>
            <div class="row wrap" style="gap:8px">
              <button type="button" class="primary tiny" onClick=${() => openExternalUrl(updateInfo.releaseUrl)}>${t('Download update ↗', '前往下载新版 ↗')}</button>
              <button type="button" class="ghost tiny" onClick=${() => setUpdateDismissed(true)}>${t('Dismiss', '稍后')}</button>
            </div>
          </div>
        ` : null}
        <${Page}
          overview=${overview}
          live=${live}
          refresh=${refresh}
          subtab=${route.subtab}
          autoOpenLocalChat=${current.id === 'overview' && autoOpenLocalChat}
          onConsumedAutoOpenLocalChat=${() => setAutoOpenLocalChat(false)}
        />
      </main>
    </div>
    <${Toasts} />
  </div>`;
}

const root = document.getElementById('app');
api('/api/overview').then(initial => {
  setLang(initial.lang);
  setIdentityName(initial.identityName);
  document.title = t('Qiuyue OS · Operator Workbench', '秋月 OS · 系统工作台');
  render(html`<${App} initial=${initial} />`, root);
}, error => { root.textContent = error.message; });
