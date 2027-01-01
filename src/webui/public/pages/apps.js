import { Choice } from '../choice.js';
import { useLayoutEffect } from 'preact/hooks';
import { useSection } from '../navigation.js';
import { Icon } from '../icons.js';
import { useCurrentLive } from './chronicle.js';
import {
  api, confirmAction, EmptyState, failed, html, Loading, PageTitle, Tabs, t, toast, useAsync, useEffect, useOperation, useRef, useState,
} from '../lib.js';
import {
  appViewHref, CATEGORIES, categoryCounts, categoryIcon, categoryLabel, localizeApp, localizeManifest, notifyAppReload,
} from './apps/shared.js';
import { dialogModule, PermissionsModal } from './apps/dialog.js';
import { InstanceList } from './apps/list.js';
import { useCatalog, PackageNotices, AppCatalog } from './apps/catalog.js';

export { requiresCredentialToEnable } from '../credential-target.js';
export {
  accountIdGuidance, appViewAudioUrl, buildLocalChatInstance, externalServiceHint, generateShortObjectId,
  notifyAppReload, safeAudioUrl, safeExternalUrl,
} from './apps/shared.js';

const forms = dialogModule(suffix => import('./apps/instance-form.js' + suffix));
const AddInstanceModal = forms.dialog('AddInstanceModal');
const InstanceEditorModal = forms.dialog('InstanceEditorModal');
const qr = dialogModule(suffix => import('../account-qr.js' + suffix));
const ScanModal = qr.dialog('ScanModal', { suspendParent: true });
const ScanSavedModal = qr.dialog('ScanSavedModal');
const DeleteInstanceModal = dialogModule(suffix => import('./apps/delete.js' + suffix)).dialog('DeleteInstanceModal');
const AppView = dialogModule(suffix => import('./apps/view.js' + suffix)).dialog('AppView');

export function AppViewModal(props) {
  const { revision, live } = useCurrentLive(props.overview, props.live);
  return html`<${AppView} key=${props.instance.composer?.binding ?? props.instance.instanceId} ...${props} live=${live} revision=${revision} />`;
}

export function AppsPage({ subtab, ...props } = {}) {
  // Existing #/apps links open accounts. The top bar links directly to Quick launch.
  const [tab, select] = useSection('apps', subtab, ['active', 'catalog', 'library']);
  return html`
    <header class="apps-head">
      <${PageTitle}>${t('Apps', '应用')}<//>
      <${Tabs} value=${tab} onChange=${select} tabs=${[
        ['library', t('Quick launch', '快捷打开')],
        ['active', t('Apps & accounts', '应用与账号')],
        ['catalog', t('App marketplace', '应用市场')],
      ]} />
      <a class="button ghost" href="#/participation"><${Icon} name="people" />${t('Group participation', '群聊参与')}</a>
    </header>
    ${tab === 'library'
      ? html`<${AppLibrary} key=${props.overview.config.hash} ...${props} />`
      : html`<${AppManagement} ...${props} activeTab=${tab} subtab=${subtab} />`}
  `;
}

// Opening a running app needs neither the package inventory nor credential metadata.
function AppLibrary({ overview, live, stale, accessLost, refresh, detail }) {
  const apps = useAsync(signal => api('/api/apps', { signal }), [overview.config.hash, overview.daemon.running]);
  const [selected, select] = useState('');
  if (accessLost) return null;
  if (!apps.data) return html`<${Loading} state=${apps} />`;
  const available = (apps.data.instances ?? []).filter(app => apps.data.daemonRunning
    && app.enabled && app.state === 'running' && !app.removedFromConfig && app.views?.length);
  if (!available.length) return html`<${EmptyState}
    icon=${html`<${Icon} name="apps" />`}
    title=${t('No apps to open yet', '暂无可打开的应用')}
    description=${apps.data.daemonRunning
      ? t('Running apps with a view appear here.', '运行中且支持查看内容的应用会显示在这里。')
      : t('Start the service to open apps.', '启动服务后即可打开应用。')}
    action=${apps.data.daemonRunning
      ? html`<a class="button primary" href="#/apps/catalog">${t('Browse marketplace', '浏览应用市场')}</a>`
      : html`<a class="button primary" href="#/overview">${t('Go to Overview', '前往运行总览')}</a>`} />`;
  const primary = overview.onboarding?.localChatInstances?.find(instance => instance.enabled);
  const current = detail ? available.find(app => app.views.some(view => detail === app.instanceId + ':' + view.id))
    : available.find(app => app.instanceId === selected);
  const shortcuts = new Map((apps.data.templates ?? []).map(app => [app.id, app.manifest?.contributes?.navigation]));
  const counts = new Map();
  for (const app of available) counts.set(app.appId, (counts.get(app.appId) ?? 0) + 1);
  const tile = (icon, name, caption) => html`<${Icon} name=${icon} /><span><strong>${name}</strong>
    <small>${caption}</small></span><${Icon} name="next" />`;
  return html`
  ${detail && !current && html`<p role="status" class="note warn">${t('This view is unavailable.', '此视图当前不可用。')}</p>`}
  <nav class="app-library" aria-label=${t('App shortcuts', '应用快捷入口')}>
    ${available.map(app => {
      const name = localizeApp(app.appId, app.name, app.description, app.management).name;
      const caption = app.account?.alias || (counts.get(app.appId) > 1
        ? app.instanceId : app.views.map(view => t(view.title, view.titleZh || view.title)).filter(Boolean).join(' · '));
      const links = shortcuts.get(app.appId);
      if (links?.length) return links.map(link => html`<a key=${app.instanceId + ':' + link.id}
        href=${appViewHref(app.instanceId, link.view)}>
        ${tile(categoryIcon(app.category), t(link.title.en, link.title.zh), name + ' · ' + app.instanceId)}
      </a>`);
      if (app.appId === 'local-chat' && app.instanceId === primary?.instanceId) {
        return html`<a key=${app.instanceId} href="#/conversations/local">${tile('chat', name, caption)}</a>`;
      }
      return html`<button key=${app.instanceId} type="button" onClick=${() => {
        select(app.instanceId);
        if (detail) location.hash = '#/apps/library';
      }}>
        ${tile(categoryIcon(app.category), name, caption)}</button>`;
    })}
  </nav>
  ${current && html`<${AppViewModal} key=${detail || selected} initialView=${detail?.split(':')[1]} instance=${current} overview=${overview}
    refresh=${refresh} live=${live} stale=${stale} onClose=${() => {
      select('');
      if (detail) location.hash = '#/apps/library';
    }} />`}`;
}

function AppManagement({ activeTab, overview, live, refresh, subtab, detail, stale, accessLost }) {
  const info = useAsync(signal => api('/api/apps', { signal }), [], { retainOnError: true });
  const secrets = useAsync(signal => api('/api/secrets', { signal }));
  const packages = useAsync(signal => api('/api/apps/packages', { signal }));
  const [category, setCategory] = useState('all');
  const [search, setSearch] = useState('');
  const [reloadingTarget, setReloadingTarget] = useState(null);
  const [togglingId, setTogglingId] = useState(null);
  const [lastReloadResult, setLastReloadResult] = useState(null);
  const [editing, setEditing] = useState(null); // { instance, initialError? }
  const [addingAppId, setAddingAppId] = useState(null); // string | '' (open wizard) | null
  const [scan, setScan] = useState(null);
  const [scanSaved, setScanSaved] = useState(null);
  const [permInstance, setPermInstance] = useState(null);
  const [viewingInstance, setViewingInstance] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [acting, perform] = useOperation();
  const openedSubtabRef = useRef('');

  const modalOpen = Boolean(editing || addingAppId !== null || scan || permInstance || viewingInstance || deleting || acting);

  // History and tab clicks should reset filters in the same way.
  useLayoutEffect(() => {
    setCategory('all');
    setSearch(detail || '');
  }, [activeTab, detail]);

  // History can switch Apps subtabs without unmounting this page.
  useLayoutEffect(() => {
    if (scan) {
      setScan(null);
      setAddingAppId(null);
    }
  }, [subtab]);

  useEffect(() => {
    if (!subtab?.startsWith('view:')) {
      if (openedSubtabRef.current) setViewingInstance(null);
      openedSubtabRef.current = '';
      return;
    }
    if (openedSubtabRef.current === subtab) return;
    const targetId = subtab.slice(5);
    if (!info.data) return;
    const list = info.data.instances ?? [];
    const match = list.find(inst => inst.instanceId === targetId && inst.views?.length && !inst.removedFromConfig);
    if (!match) {
      setViewingInstance(null);
      openedSubtabRef.current = subtab;
      toast(t('This app view is no longer available.', '当前应用已无法打开此视图。'), 'warn');
      return;
    }
    const loc = localizeApp(match.appId, match.name, match.description, match.management);
    openedSubtabRef.current = subtab;
    setViewingInstance({ ...match, name: loc.name, description: loc.description });
  }, [subtab, info.data]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden && !modalOpen) info.poll();
    }, 4000);
    return () => clearInterval(timer);
  }, [info.poll, modalOpen]);

  const reloadAllData = async () => {
    await Promise.all([info.reload(), secrets.reload(), packages.reload(), refresh?.()]);
  };

  const templates = (info.data?.templates ?? []).map(tpl => ({ ...tpl, manifest: localizeManifest(tpl.id, tpl.manifest) }));
  const catalog = useCatalog({
    templates, info, packages, refresh, reloadAllData,
    blocked: togglingId || reloadingTarget || info.error || acting,
  });
  const { unifiedCatalog, writePending, updates } = catalog;

  if (!info.data) return html`<${Loading} state=${info} />`;

  const data = info.data;
  const instances = (data.instances ?? []).map(inst => {
    const loc = localizeApp(inst.appId, inst.name, inst.description, inst.management);
    return { ...inst, name: loc.name, description: loc.description };
  });
  const diagnostics = data.diagnostics ?? [];
  const templateMap = new Map(templates.map(tpl => [tpl.id, tpl]));
  const takenIds = new Set(instances.filter(inst => inst.configured).map(inst => inst.instanceId));
  const secretEntries = secrets.data?.entries ?? [];
  const secretMap = new Map(secretEntries.map(entry => [entry.name, entry]));
  const paused = (live?.connected ? live.status?.paused : undefined) ?? overview?.status?.paused;
  const scanAccount = (appId, instanceId, hash = data.configHash) => setScan({ appId, instanceId, hash, secretRevision: secrets.data?.revision });

  const needle = search.trim().toLowerCase();
  const clearFilters = () => { setCategory('all'); setSearch(''); };
  const pendingRestartIds = data.running?.restartRequired ?? [];
  const canHotReload = Boolean(data.daemonRunning && data.running?.ready);
  const reported = data.running?.lastReload;
  const activeReload = !lastReloadResult || reported?.finishedAt > lastReloadResult.finishedAt ? reported : lastReloadResult;
  const credProblems = data.inspected?.credentials?.problems ?? [];
  const credWarnings = data.inspected?.credentials?.warnings ?? [];
  const enabled = instances.filter(inst => inst.enabled && !inst.removedFromConfig).length;
  const disabled = instances.filter(inst => !inst.enabled && !inst.removedFromConfig).length;

  const runAction = (instance, action) => perform(action.id, async () => {
    const title = t(action.title.en, action.title.zh);
    const message = `${instance.instanceId} · ${title} — ${t(action.confirm.en, action.confirm.zh)}`;
    if (!await confirmAction(message, t('Run action', '执行操作'), false, { focusCancel: true })) return;
    try {
      const result = await api(`/api/apps/${encodeURIComponent(instance.instanceId)}/actions/${encodeURIComponent(action.id)}`, {
        method: 'POST', body: { hash: data.configHash, revision: instance.actionRevision }, timeout: 30_000,
      });
      if (!result?.ok) throw new Error(t('Action unconfirmed. Check the app before retrying.', '结果尚未确认，请先检查应用状态。'));
      toast(t(`${title} completed.`, `${title}已完成。`), 'ok');
      await info.reload();
    } catch (error) { failed(error); }
  });

  const handleToggleEnabled = async (inst, nextEnabled) => {
    if (writePending) return;
    setTogglingId(inst.instanceId);
    try {
      const result = await api(`/api/apps/instances/${encodeURIComponent(inst.instanceId)}`, {
        method: 'PUT', timeout: 30_000,
        body: { enabled: nextEnabled, hash: data.configHash },
      });
      toast(
        nextEnabled
          ? (result.restartRequired
            ? t(`Enabled ${inst.instanceId}. Restart the daemon to start it.`, `已启用 ${inst.instanceId}，重启常驻进程后生效。`)
            : t(`Enabled ${inst.instanceId}. Click Hot-reload to apply now.`, `已启用 ${inst.instanceId}，可点击热重载立即生效。`))
          : (result.restartRequired
            ? t(`Disabled ${inst.instanceId}. Restart the daemon to stop it.`, `已停用 ${inst.instanceId}，重启常驻进程后生效。`)
            : t(`Disabled ${inst.instanceId}. Click Hot-reload to apply now.`, `已停用 ${inst.instanceId}，可点击热重载立即生效。`)),
        'ok',
      );
      await reloadAllData();
    } catch (err) {
      // If enabling failed due to missing required accountId or settings, open the editor immediately with the message.
      if (nextEnabled && err.status === 400) {
        setEditing({ instance: inst, initialEnabled: true, initialError: err.message });
      } else {
        failed(err);
      }
    } finally {
      setTogglingId(null);
    }
  };

  const handleReload = async target => {
    if (writePending) return;
    setReloadingTarget(target);
    try {
      const result = await api('/api/apps/reload', { method: 'POST', body: { target } });
      setLastReloadResult(result);
      notifyAppReload(result);
      await info.reload();
    } catch (err) {
      failed(err);
    } finally {
      setReloadingTarget(null);
    }
  };

  const handleConfigureSingleton = tpl => {
    const existing = instances.find(inst => inst.instanceId === tpl.id);
    if (existing) {
      setEditing({ instance: existing });
      return;
    }
    setEditing({
      instance: {
        instanceId: tpl.id,
        appId: tpl.id,
        origin: tpl.origin,
        name: tpl.manifest.name ?? tpl.id,
        category: tpl.category,
        enabled: true,
        essential: tpl.traits.essential,
        essentialOverride: null,
        accountId: null,
        tokenEnv: tpl.traits.account?.defaultTokenEnv ?? null,
        rawTokenEnv: null,
        tools: { allow: '*', deny: [] },
        rawSettings: structuredClone(tpl.manifest.defaults ?? {}),
        traits: tpl.traits,
        hasCatalog: tpl.hasCatalog,
        reloadMode: tpl.traits.reload,
      },
    });
  };

  const activeCategoryCounts = categoryCounts(activeTab === 'active' ? instances : unifiedCatalog);
  const searchLabel = activeTab === 'active' ? t('Search apps or accounts', '搜索应用或账号') : t('Search apps', '搜索应用');

  return html`
    ${activeTab === 'active' && html`<div class="page-head apps-summary">
      <span class="muted small">${t(`${enabled} enabled · ${disabled} off`, `已启用 ${enabled} 个，已停用 ${disabled} 个`)}</span>
      <div class="row wrap page-head-actions">
        ${data.daemonRunning ? html`<button disabled=${!canHotReload || writePending} onClick=${() => handleReload('all')}>
          <${Icon} name="refresh" />${reloadingTarget === 'all' ? t('Reloading…', '重载中…') : t('Hot-reload all', '全部热重载')}
        </button>` : null}
        <button class="primary" disabled=${writePending} onClick=${() => setAddingAppId('')}><${Icon} name="plus" />${t('Add instance', '添加实例')}</button>
      </div>
    </div>`}
    ${info.error ? html`<${Loading} state=${info} />` : null}
    ${secrets.error ? html`<${Loading} state=${secrets} />` : null}

    <datalist id="apps-secret-names">${secretEntries.map(entry => html`<option key=${entry.name} value=${entry.name} />`)}</datalist>

    ${data.error ? html`<p class="note error">${t('Configuration error: ', '配置解析错误：')}${data.error} — <a href="#/config/raw">${t('Repair in Configuration', '前往配置页修复')}</a></p>` : null}
    ${!data.daemonRunning ? html`<p class="note info">${t('Daemon stopped — editing offline.', '服务未运行，当前为离线编辑模式。')}</p>` : null}
    ${pendingRestartIds.length ? html`<div class="note warn row between wrap">
      <span>${t('Restart needed to apply changes for: ', '以下应用的修改需重启生效：')}<strong>${pendingRestartIds.join(', ')}</strong></span>
      <a class="button ghost tiny" href="#/overview">${t('Restart in Overview', '去总览页重启')}</a>
    </div>` : null}
    ${activeReload && activeReload.status !== 'done' ? html`<p class=${`note ${activeReload.status === 'failed' ? 'error' : activeReload.status === 'restart_required' ? 'warn' : 'ok'}`} role="status">
      <strong>${t('Last reload', '最近热重载')} (${activeReload.target})</strong> · ${activeReload.status}
      ${activeReload.changed?.length ? ` · ${activeReload.changed.join(', ')}` : ''}
      ${activeReload.skippedRestartRequired?.length ? ` · ${t('restart required:', '需重启：')} ${activeReload.skippedRestartRequired.join(', ')}` : ''}
      ${activeReload.reason ? ` · ${activeReload.reason}` : ''}
      ${activeReload.error ? ` · ${activeReload.error}` : ''}
    </p>` : null}
    ${credProblems.length > 0 && html`<div class="note error">
      ${credProblems.map(text => html`<div key=${text}>${text}</div>`)}
      <a href="#/models/credentials">${t('Fix credentials', '前往设置凭据')}</a>
    </div>`}
    ${diagnostics.map(diag => html`<p key=${`${diag.origin}:${diag.id}`} class="note error"><strong>${t('App discovery issue', '应用发现异常')} (${diag.id}):</strong> ${diag.error}</p>`)}
    <${PackageNotices} catalog=${catalog} />

    <div class="apps-filters">
      <div class="kind-pills" role="group" aria-label=${t('Filter apps by category', '按分类筛选应用')}>
        ${CATEGORIES.filter(cat => activeCategoryCounts[cat] || cat === 'all' || category === cat).map(cat => html`
          <button key=${cat} type="button" aria-pressed=${category === cat} class=${`kind-pill ${category === cat ? 'active' : ''}`}
            onClick=${() => setCategory(cat)}>${categoryLabel(cat)} <span>${activeCategoryCounts[cat] ?? 0}</span>
          </button>`)}
      </div>
      <${Choice} mode="search" compact class="app-category" aria-label=${t('Category', '应用分类')} value=${category} onChange=${e => setCategory(e.currentTarget.value)}>
        ${CATEGORIES.map(cat => html`<option key=${cat} value=${cat}>${categoryLabel(cat)} (${activeCategoryCounts[cat] ?? 0})</option>`)}
      <//>
      <div class="search-field">
        <${Icon} name="search" />
        <input type="search" aria-label=${searchLabel} placeholder=${searchLabel + '…'}
          value=${search} onInput=${event => setSearch(event.currentTarget.value)} />
      </div>
    </div>

    ${activeTab === 'active' ? html`<${InstanceList}
      primaryChatId=${overview?.onboarding?.localChatInstances?.find(instance => instance.enabled)?.instanceId}
      instances=${instances} category=${category} needle=${needle} clearFilters=${clearFilters}
      data=${data} templateMap=${templateMap} canHotReload=${canHotReload} updates=${updates} writePending=${writePending}
      runAction=${!stale && !accessLost && runAction}
      handleToggleEnabled=${handleToggleEnabled} setEditing=${setEditing} setViewingInstance=${setViewingInstance}
      setPermInstance=${setPermInstance} handleReload=${handleReload} reloadingTarget=${reloadingTarget} setDeleting=${setDeleting} />`
      : html`<${AppCatalog} catalog=${catalog} instances=${instances} category=${category} needle=${needle}
          clearFilters=${clearFilters} scanAccount=${scanAccount} setAddingAppId=${setAddingAppId}
          handleConfigureSingleton=${handleConfigureSingleton} />`}

    ${credWarnings.length > 0 && html`<div class="app-notes">
      <details>
        <summary>${t(`${credWarnings.length} optional features need credentials`, `${credWarnings.length} 项可选功能需补充凭据`)}</summary>
        ${credWarnings.map(text => html`<p key=${text}>${text}</p>`)}
        ${!credProblems.length && html`<a href="#/models/credentials">${t('Manage credentials', '凭据管理')}</a>`}
      </details>
    </div>`}

    ${addingAppId !== null ? html`<${AddInstanceModal}
      templates=${templates}
      takenIds=${takenIds}
      initialAppId=${addingAppId}
      secretCtx=${{
        paused,
        secretMap,
        secretRevision: secrets.data?.revision ?? '',
        onSecretSaved: saved => secrets.set(saved),
        onReloadSecrets: () => secrets.reload(),
      }}
      configHash=${data.configHash}
      onClose=${() => setAddingAppId(null)}
      onScan=${scanAccount}
      onCreated=${reloadAllData} />` : null}

    ${scan && html`<${ScanModal} initial=${scan} onClose=${verify => {
        setScan(null);
        // The catalog shortcut can install a bundled package before scanning.
        if (verify || !scan.instanceId) void reloadAllData();
      }}
      onSaved=${saved => {
        setScan(null);
        setAddingAppId(null);
        setScanSaved({ ...saved, appId: scan.appId });
        void reloadAllData();
      }} />`}
    ${scanSaved && html`<${ScanSavedModal} saved=${scanSaved} apps=${data} overview=${overview} live=${live}
      stale=${stale || Boolean(info.error)} refresh=${reloadAllData} onClose=${() => setScanSaved(null)} />`}

    ${editing ? html`<${InstanceEditorModal}
      instance=${editing.instance}
      initialEnabled=${editing.initialEnabled}
      template=${templateMap.get(editing.instance.appId)}
      secretCtx=${{
        paused,
        secretMap,
        secretRevision: secrets.data?.revision ?? '',
        onSecretSaved: saved => secrets.set(saved),
        onReloadSecrets: () => secrets.reload(),
      }}
      configHash=${data.configHash}
      initialError=${editing.initialError ?? ''}
      onClose=${() => setEditing(null)}
      onSaved=${reloadAllData}
      onPermissionsSaved=${() => Promise.all([info.reload(), refresh?.()])} />` : null}

    ${permInstance ? html`<${PermissionsModal}
      instance=${permInstance}
      configHash=${data.configHash}
      onClose=${() => setPermInstance(null)}
      onSaved=${reloadAllData} />` : null}

    ${viewingInstance && !(accessLost && (viewingInstance.composer || viewingInstance.appId === 'local-chat')) ? html`<${AppViewModal}
      instance=${viewingInstance}
      stale=${stale}
      overview=${overview}
      live=${live}
      refresh=${refresh}
      onReloaded=${reloadAllData}
      onClose=${() => {
        setViewingInstance(null);
        if (subtab?.startsWith('view:')) {
          openedSubtabRef.current = '';
          location.hash = '#/apps';
        }
      }} />` : null}

    ${deleting ? html`<${DeleteInstanceModal}
      instance=${deleting}
      configHash=${data.configHash}
      onClose=${() => setDeleting(null)}
      onDeleted=${reloadAllData} />` : null}
  `;
}
