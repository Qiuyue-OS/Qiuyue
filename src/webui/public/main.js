import { render } from 'preact';
import { useErrorBoundary, useLayoutEffect } from 'preact/hooks';
import { canLeavePage, PageSections } from './navigation.js';
import { api, Badge, failed, getLang, html, PageTitle, PageTitleContext, setLang, t, toast, Toasts, useCallback, useEffect, useMediaQuery, useRef, useState } from './lib.js';
import { runtimeState } from './runtime-state.js';
import { changedFilesLabel, pendingRestartTitle, ServiceActionModal, useServiceAction } from './service-actions.js';
import { Appearance } from './appearance.js';
import { isDesktopShell, openDataDir, openExternalUrl } from './desktop-bridge.js';
import { setIdentityName } from './feed-model.js';
import { Icon } from './icons.js';
import { awaitingLifeStartup, openLifeAtLaunch, rememberSetupLanguage, setupLanguage, shouldOpenSetup, verifyLocalChatView } from './setup-flow.js';
import { OnboardingWizard } from './onboarding-wizard.js';
import { AppViewModal, buildLocalChatInstance } from './pages/apps.js';
import { ConfigPage } from './pages/config.js';
import { VaultPanel } from './vault.js';
import { LifeCompanion } from './chat/companion.js';
import { useConversationDrafts } from './pages/conversations.js';
import { groups, parseRoute } from './routes.js';

function readRoute() {
  const route = parseRoute(location.hash);
  if (route.replace) {
    try { history.replaceState(null, '', route.replace); } catch { /* The alias still works. */ }
  }
  return route;
}

const [daily, ...management] = groups;
const dailyPages = daily.items.filter(page => !page.utilityHref);
const managementPages = management.flatMap(group => group.items);

function ResidentIcon({ name }) {
  const [portrait, setPortrait] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    const channel = window.BroadcastChannel && new window.BroadcastChannel('qiuyue.persona');
    const load = async () => {
      try {
        const data = await api('/api/life/welcome', { signal: controller.signal, reloadOnSignOut: false });
        if (!controller.signal.aborted) setPortrait(data.avatarUrl === '/api/persona/avatar' ? data.avatarUrl + '?v=' + data.now : null);
      } catch { /* Keep the default mark when opening an offline or incomplete profile. */ }
    };
    if (channel) channel.onmessage = load;
    load();
    return () => { controller.abort(); channel?.close(); };
  }, []);
  const src = portrait || (/^(qiuyue|秋月)$/i.test(name) && '/app/life/portrait.webp');
  return src ? html`<img class="resident-icon" src=${src} alt="" onError=${() => setPortrait(null)} />`
    : html`<span class="resident-icon" aria-hidden="true"><${Icon} name="moon" /></span>`;
}

function ResidentIdentity({ name, showIcon, dbId, state, admin }) {
  const label = admin ? state.label : state.phaseLabel || state.label;
  const status = html`<${state.href ? 'a' : 'span'} class="connection-state" href=${state.href}
    title=${state.attention?.detail ?? state.detail} data-runtime-tone=${state.tone || 'neutral'}>
    <span class=${`dot ${state.tone}`.trim()} aria-hidden="true"></span>
    <span>${label}</span>
  <//>`;
  return html`<div class="resident-state">
    <a class="resident-home" href="#/now">
      ${showIcon && html`<${ResidentIcon} key=${JSON.stringify([name, dbId])} name=${name} />`}
      <span class="identity-name" title=${name}>${name}</span>
      ${!state.href && status}
      <span class="visually-hidden">${t('Now', '此刻')}</span>
    </a>
    ${state.href && status}
  </div>`;
}

function Navigation({ route, admin, topbar, select }) {
  // Keep the two rows in the same grid cell for the transition. Only the active
  // one participates in keyboard navigation and the accessibility tree.
  const links = (pages, name, active) => html`<div class=${'nav-links ' + name}
    inert=${!active} aria-hidden=${active ? undefined : 'true'}>
    ${pages.map((page, index) => html`
      ${topbar && index > 0 && pages[index - 1].group !== page.group && html`<span class="nav-divider" aria-hidden="true" />`}
      <a key=${page.id} href=${'#/' + page.id} onClick=${select}
        aria-current=${page.id === route.entryId ? 'page' : undefined} aria-label=${page.label()} title=${page.label()}>
        <span class="nav-item"><${Icon} name=${page.icon} />${topbar && page.compact ? page.compact() : page.label()}</span>
      </a>`)}
  </div>`;
  return html`<nav id="primary-nav" class="primary-nav" aria-label=${admin ? t('Management', '管理') : daily.label()}>
    ${links(dailyPages, 'daily-nav', !admin)}
    ${links(managementPages, 'management-nav', admin)}
  </nav>`;
}

function TitleNavigation({ route, admin, title, id }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const trigger = useRef(null);

  useLayoutEffect(() => { setOpen(false); }, [route]);
  useLayoutEffect(() => {
    if (!open) return;
    const outside = event => { if (!root.current?.contains(event.target)) setOpen(false); };
    const escape = event => {
      if (event.key === 'Escape') {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  const select = event => {
    if (!open) return;
    setOpen(false);
    // In-page changes and the current link don't move focus to a new heading.
    if (event.currentTarget.hash === '#/' + route.page.id) trigger.current?.focus();
  };
  return html`<div class="title-nav" ref=${root}>
    <h1 id=${id} tabindex="-1">
      <button class="nav-trigger" ref=${trigger} type="button" aria-expanded=${open} aria-controls="primary-nav"
        onClick=${() => setOpen(!open)}>${title}<${Icon} name="next" /></button>
    </h1>
    <${Navigation} route=${route} admin=${admin} select=${select} />
  </div>`;
}

function ManagementFooter({ desktop }) {
  if (!desktop?.desktop && !desktop?.version) return null;
  return html`<footer class="management-footer">
    ${desktop?.desktop ? html`
      ${isDesktopShell() ? html`<button type="button" class="ghost" onClick=${() => openDataDir().catch(failed)}><${Icon} name="folder" />${t('Data folder', '打开数据目录')}</button>` : null}
      <a href="#/config/desktop"><${Icon} name="sliders" />${t('Desktop settings', '桌面设置')}</a>
    ` : null}
    ${desktop?.version ? html`<span>Qiuyue OS v${desktop.version}${desktop.portable ? t(' · Portable', ' · 便携') : ''}</span>` : null}
  </footer>`;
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
    <${PageTitle}>${t('This page could not be displayed', '此页暂时无法显示')}<//>
    <p>${error.message}</p>
    <button onClick=${retry}>${t('Retry', '重试')}</button>
    <a class="button ghost" href="#/overview">${t('Overview', '返回总览')}</a>
  </section>`;
}

export function App({ initial }) {
  const [route, setRoute] = useState(readRoute);
  const current = route.page;
  const lastDaily = useRef('#/now');
  const compactNav = useMediaQuery('(max-width: 980px)');
  const { overview, error, refresh } = useOverview(initial);
  const accessLost = error?.status === 401 || error?.status === 403;
  const [wizardActive, setWizardActive] = useState(() => shouldOpenSetup(initial, location.hash));
  const [updateInfo, setUpdateInfo] = useState(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const live = useLive();
  const draftSession = useConversationDrafts(overview, live, accessLost);
  const person = useRef(null);
  const showPerson = ref => {
    person.current = { ref, session: draftSession.id };
    location.hash = '#/memories/people';
  };
  const [restartOpen, setRestartOpen] = useState(false);
  const [localChatOpen, setLocalChatOpen] = useState(false);

  const focusHeading = useRef(false);
  useLayoutEffect(() => {
    if (!focusHeading.current) return;
    focusHeading.current = false;
    if (!document.querySelector('[role="dialog"][aria-modal="true"]')) {
      document.querySelector('#panel-content h1')?.focus({ preventScroll: true });
    }
  }, [current]);

  // The first click can arrive before passive effects run. Subscribe as
  // part of mounting the controls, including on a restored history entry.
  useLayoutEffect(() => {
    let previous = location.hash;
    const change = async () => {
      const next = readRoute();
      const target = location.hash;
      const switchingView = current.id === 'apps' && (route.subtab !== next.subtab || route.detail !== next.detail)
        && [route.subtab, next.subtab].some(tab => tab === 'library' || tab?.startsWith('view:'));
      const switchingGroup = current.id === 'participation' && (next.subtab !== route.subtab || next.detail !== route.detail);
      if (current !== next.page || switchingView || switchingGroup) {
        const leave = await canLeavePage();
        if (location.hash !== target) return;
        if (!leave) {
          person.current = null;
          history.replaceState(null, '', previous || '#/overview');
          return;
        }
        // A subtab history change leaves the in-place chat and its draft mounted.
        setLocalChatOpen(false);
        window.scrollTo?.(0, 0);
      }
      if (next.page.id !== 'memories' || next.subtab !== 'people') person.current = null;
      focusHeading.current = current !== next.page;
      if (current.group === 'daily' && next.page.group !== 'daily') lastDaily.current = previous;
      previous = location.hash;
      setRoute(next);
    };
    addEventListener('hashchange', change);
    return () => removeEventListener('hashchange', change);
  }, [current.id, route.subtab, route.detail]);

  // A fresh backup browser has no profile language for polling to apply.
  const uninitialized = overview.onboarding?.configExists === false;
  if (!wizardActive && !uninitialized && overview.lang && overview.lang !== getLang()) setLang(overview.lang);
  useEffect(() => {
    if (overview.config.valid) rememberSetupLanguage(null);
  }, [overview.config.valid]);
  useEffect(() => {
    const title = t('Qiuyue OS · Operator Workbench', '秋月 OS · 系统工作台');
    document.title = wizardActive ? title : current.label() + ' · ' + title;
    setIdentityName(overview.identityName);
  }, [overview.lang, overview.identityName, wizardActive, current]);
  // Check GitHub Releases gently once in desktop mode.
  useEffect(() => {
    if (!overview.desktop?.desktop) return;
    let cancelled = false;
    api('/api/desktop/updates').then(info => {
      if (!cancelled && info?.updateAvailable) setUpdateInfo(info);
    }, () => {});
    return () => { cancelled = true; };
  }, [overview.desktop?.desktop]);
  const connection = error ? html`<div role="alert" class="note warn row wrap refresh-error">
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
          if (opts?.openLife) { setWizardActive(false); location.hash = '#/now'; return; }
          setWizardActive(false);
          window.scrollTo?.(0, 0);
          if (opts?.openLocalChat) { location.hash = '#/conversations/local'; return; }
          if (location.hash !== '#/overview') location.hash = '#/overview';
        }}
      />
      <${Toasts} />
    `;
  }

  const Page = current.Page;
  const state = runtimeState(overview, live, Boolean(error));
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

  const admin = current.group !== 'daily';
  const renderTitle = compactNav
    ? (title, id) => html`<${TitleNavigation} route=${route} admin=${admin} title=${title} id=${id} />`
    : null;
  const switchLabel = admin ? t('Back to daily life', '返回日常') : t('Manage', '管理');
  const repairLabel = t('Check config', '修复配置');
  return html`<div class=${current.id === 'conversations' ? 'workspace conversation-workspace' : 'workspace'}>
      <header class="topbar">
        <div class="row panel-identity">
          <${ResidentIdentity} name=${panelLabel} showIcon=${!accessLost && overview.config.valid}
            dbId=${overview.forgetRevision?.dbId} state=${state} admin=${admin} />
          ${state.liveNotice ? html`<span class="live-notice" role="status" title=${state.liveNotice.title} aria-label=${state.liveNotice.label}>
            <${Icon} name="alert" />
            <span class="live-notice-text">${state.liveNotice.label}</span>
          </span>` : null}
        </div>
        ${!compactNav && html`<div class="nav-slot"><${Navigation} route=${route} admin=${admin} topbar /></div>`}
        <div class="row topbar-right">
          ${daily.items.filter(page => page.utilityHref).map(page => html`<a key=${page.id} href=${page.utilityHref}
            class="area-link" aria-current=${route.entryId === page.id ? 'page' : undefined} aria-label=${page.label()}>
            <${Icon} name=${page.icon} /><span>${page.label()}</span></a>`)}
          <a href=${admin ? lastDaily.current : '#/overview'} class="area-link mode-switch"
            data-mode=${admin ? 'daily' : 'manage'} aria-label=${switchLabel} title=${switchLabel}>
            <${Icon} name=${admin ? 'previous' : 'config'} /><span>${admin ? t('Daily life', '返回日常') : switchLabel}</span>
            <span class="mode-short">${admin ? t('Daily', '日常') : switchLabel}</span></a>
          ${!overview.config.valid && overview.onboarding?.configExists
            ? html`<a class="repair-link" href="#/config/raw" title=${repairLabel} aria-label=${repairLabel}>
                <${Icon} name="alert" /><${Badge} kind="bad">${repairLabel}<//></a>`
            : pending ? html`<button type="button" class="restart-badge" title=${restartTitle} aria-label=${restartTitle}
                onClick=${handlePendingRestart}><${Icon} name="refresh" /><span>${t('Restart needed', '待重启')}</span></button>` : null}
          ${!accessLost && html`<${LifeCompanion} workbench data=${{
            name: panelLabel, configured: Boolean(localChatInstance), operator: true,
            statusLabel: state.phaseLabel || state.label, phase: !state.ready ? 'offline' : state.paused ? 'paused' : 'idle',
          }} openChat=${() => {
            window.dispatchEvent(new Event('qiuyue:open-private-chat'));
            location.hash = '#/conversations/local';
          }} />`}
          <${Appearance} />
        </div>
      </header>
    <div class=${admin ? 'shell' : 'daily-shell'}>
      <main class="content" id="panel-content">
        ${updateInfo?.updateAvailable && !updateDismissed ? html`
          <div class="note accent row wrap update-banner">
            <strong>${t(`v${updateInfo.latestVersion} is available`, `有新版本 v${updateInfo.latestVersion}`)}</strong>
            <div class="row wrap update-actions">
              <button type="button" class="primary tiny" onClick=${() => openExternalUrl(updateInfo.releaseUrl)}>${t('Download update ↗', '前往下载新版 ↗')}</button>
              <button type="button" class="ghost tiny" onClick=${() => setUpdateDismissed(true)}>${t('Dismiss', '稍后')}</button>
            </div>
          </div>
        ` : null}
        ${connection}
        <${PageTitleContext.Provider} value=${renderTitle}>
          <${PageBoundary} key=${current.id}>
            <${Page}
              stale=${Boolean(error)}
              accessLost=${accessLost}
              onSetup=${overview.onboarding ? () => setWizardActive(true) : undefined}
              draftSession=${draftSession}
              onPerson=${showPerson}
              initialPerson=${person.current?.session === draftSession.id ? person.current.ref : undefined}
              sections=${html`<${PageSections} route=${route} />`}
              detail=${route.detail}
              overview=${overview}
              live=${live}
              refresh=${refresh}
              subtab=${route.subtab}
              onOpenLocalChat=${openLocalChat}
            />
          <//>
        <//>
      </main>
      ${admin && html`<${ManagementFooter} desktop=${desktop} />`}
    </div>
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
    let showNow = !initial.desktop?.desktop && initial.config.valid && initial.daemon.running
      && !shouldOpenSetup(initial, location.hash);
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
          showNow = true;
        }
      } catch {
        // A failed optional read must not block the workbench or trigger a restart.
      } finally {
        clearTimeout(deadline);
      }
    }
    if (showNow && launch && !launch.signal.aborted && !location.hash) {
      history.replaceState(null, '', '#/now');
    }
    setLang(initial.onboarding?.configExists === false ? setupLanguage(initial) : initial.lang);
    setIdentityName(initial.identityName);
    document.title = t('Qiuyue OS · Operator Workbench', '秋月 OS · 系统工作台');
    render(html`<${App} initial=${initial} />`, root);
  } catch (error) {
    if (error.desktopVault) {
      if (error.desktopVault.lang) setLang(error.desktopVault.lang);
      return render(html`<${VaultPanel} vault=${error.desktopVault} refresh=${() => start(true)} />`, root);
    }
    render(html`<${OpenFailure} error=${error} />`, root);
  } finally {
    if (launch) {
      removeEventListener('hashchange', cancel);
      removeEventListener('pagehide', cancel);
    }
  }
}
if (root) void start(true);
