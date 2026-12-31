import { useLayoutEffect } from 'preact/hooks';
import { useSection } from '../navigation.js';
import { Icon } from '../icons.js';
import { useCurrentLive } from './chronicle.js';
import {
  api, ContextNote, failed, html, Loading, PageHeader, Tabs, t, time, toast, useAsync, useEffect, useRef, useState,
} from '../lib.js';
import {
  CATEGORIES, categoryCounts, categoryLabel, localizeApp, localizeManifest, notifyAppReload,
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
  return html`<${AppView} key=${props.instance.instanceId} ...${props} live=${live} revision=${revision} />`;
}

// Daily navigation opens content. Package management, credentials and
// configuration remain in Apps & accounts, at its original address.
export function AppLibrary({ overview, live, stale, accessLost, refresh }) {
  const apps = useAsync(signal => api('/api/apps', { signal }), [overview.config.hash, overview.daemon.running]);
  const [selected, select] = useState('');
  const available = (apps.data?.instances ?? []).filter(app => apps.data.daemonRunning
    && app.state === 'running' && !app.removedFromConfig && app.views?.length);
  const primary = overview.onboarding?.localChatInstances?.find(instance => instance.enabled);
  const current = available.find(app => app.instanceId === selected);
  const counts = new Map();
  for (const app of available) counts.set(app.appId, (counts.get(app.appId) ?? 0) + 1);
  const tile = (icon, name, caption) => html`<${Icon} name=${icon} /><span><strong>${name}</strong>
    <small>${caption}</small></span><${Icon} name="next" />`;
  return html`<${PageHeader} title=${t('Apps', '应用')}>
    <a class="button ghost" href="#/apps"><${Icon} name="config" />${t('Apps & accounts', '应用与账号')}</a>
  <//>
  <div class="app-library">
    <a href="/life">${tile('moon', t('Companion view', '陪伴视图'), t('Room, shared stories and alerts', '房间、共同作品与提醒'))}</a>
    ${!accessLost && available.map(app => {
      const name = localizeApp(app.appId, app.name, app.description, app.management).name;
      const caption = app.account?.alias || (counts.get(app.appId) > 1
        ? app.instanceId : app.views.map(view => t(view.title, view.titleZh || view.title)).filter(Boolean).join(' · '));
      if (app.appId === 'local-chat' && app.instanceId === primary?.instanceId) {
        return html`<a key=${app.instanceId} href="#/conversations/local">${tile('chat', name, caption)}</a>`;
      }
      return html`<button key=${app.instanceId} type="button" onClick=${() => select(app.instanceId)}>
        ${tile('apps', name, caption)}</button>`;
    })}
  </div>
  ${!apps.data && html`<${Loading} state=${apps} />`}
  ${current && !accessLost && html`<${AppViewModal} instance=${current} overview=${overview}
    refresh=${refresh} live=${live} stale=${stale} onClose=${() => select('')} />`}`;
}

export function AppsPage({ sections, overview, live, refresh, subtab, stale, accessLost } = {}) {
  const info = useAsync(signal => api('/api/apps', { signal }), [], { retainOnError: true });
  const secrets = useAsync(signal => api('/api/secrets', { signal }));
  const packages = useAsync(signal => api('/api/apps/packages', { signal }));
  const [activeTab, setActiveTab] = useSection('apps', subtab, ['active', 'catalog']);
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
  const openedSubtabRef = useRef('');

  const modalOpen = Boolean(editing || addingAppId !== null || scan || permInstance || viewingInstance || deleting);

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
    blocked: togglingId || reloadingTarget || info.error,
  });
  const { unifiedCatalog, writePending, updates, setPkgError } = catalog;

  const title = t('Apps & accounts', '应用与账号');
  if (!info.data) return html`<${PageHeader} title=${title} />${sections}<${Loading} state=${info} />`;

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

  return html`
    <${PageHeader} title=${title}
      description=${t(`${enabled} enabled · ${disabled} off`, `已启用 ${enabled} 个，已停用 ${disabled} 个`)}>
      ${data.daemonRunning ? html`<button disabled=${!canHotReload || writePending} onClick=${() => handleReload('all')}>
        <${Icon} name="refresh" />${reloadingTarget === 'all' ? t('Reloading…', '重载中…') : t('Hot-reload all', '全部热重载')}
      </button>` : null}
      <button class="primary" disabled=${writePending} onClick=${() => setAddingAppId('')}><${Icon} name="plus" />${t('Add instance', '添加实例')}</button>
    <//>
    ${sections}
    ${info.error ? html`<${Loading} state=${info} />` : null}
    ${secrets.error ? html`<${Loading} state=${secrets} />` : null}

    <datalist id="apps-secret-names">${secretEntries.map(entry => html`<option key=${entry.name} value=${entry.name} />`)}</datalist>

    ${data.error ? html`<p class="note error">${t('Configuration error: ', '配置解析错误：')}${data.error} — <a href="#/config">${t('Repair in Configuration ↗', '前往配置页修复 ↗')}</a></p>` : null}
    ${!data.daemonRunning ? html`<p class="note info">${t('Daemon stopped — editing offline.', '服务未运行，当前为离线编辑模式。')}</p>` : null}
    ${pendingRestartIds.length ? html`<div class="note warn row between wrap">
      <span>${t('Restart needed to apply changes for: ', '以下应用的修改需重启生效：')}<strong>${pendingRestartIds.join(', ')}</strong></span>
      <a class="button ghost tiny" href="#/overview">${t('Restart in Overview ↗', '去总览页重启 ↗')}</a>
    </div>` : null}
    ${activeReload && activeReload.status !== 'done' ? html`<p class=${`note ${activeReload.status === 'failed' ? 'error' : activeReload.status === 'restart_required' ? 'warn' : 'ok'}`} role="status">
      <strong>${t('Last reload', '最近热重载')} (${activeReload.target})</strong> · ${activeReload.status}
      ${activeReload.changed?.length ? ` · ${activeReload.changed.join(', ')}` : ''}
      ${activeReload.skippedRestartRequired?.length ? ` · ${t('restart required:', '需重启：')} ${activeReload.skippedRestartRequired.join(', ')}` : ''}
      ${activeReload.reason ? ` · ${activeReload.reason}` : ''}
      ${activeReload.error ? ` · ${activeReload.error}` : ''}
    </p>` : null}
    ${credProblems.map(text => html`<p key=${text} class="note error">${text} <a href="#/models/credentials">${t('Fix credentials ↗', '前往设置凭据 ↗')}</a></p>`)}
    ${diagnostics.map(diag => html`<p key=${`${diag.origin}:${diag.id}`} class="note error"><strong>${t('App discovery issue', '应用发现异常')} (${diag.id}):</strong> ${diag.error}</p>`)}
    <${PackageNotices} catalog=${catalog} />

    <${Tabs} value=${activeTab} onChange=${next => { setActiveTab(next); setCategory('all'); setPkgError(''); }} tabs=${[
      ['active', t('My apps', '当前应用'), instances.length],
      ['catalog', t('Add Apps', '添加应用'), unifiedCatalog.length],
    ]} />

    <div class="apps-filters">
      <div class="kind-pills" role="group" aria-label=${t('Filter apps by category', '按分类筛选应用')}>
        ${CATEGORIES.filter(cat => activeCategoryCounts[cat] || cat === 'all' || category === cat).map(cat => html`
          <button key=${cat} type="button" aria-pressed=${category === cat} class=${`kind-pill ${category === cat ? 'active' : ''}`}
            onClick=${() => setCategory(cat)}>${categoryLabel(cat)} <span>${activeCategoryCounts[cat] ?? 0}</span>
          </button>`)}
      </div>
      <select class="app-category" aria-label=${t('Category', '应用分类')} value=${category} onChange=${e => setCategory(e.currentTarget.value)}>
        ${CATEGORIES.map(cat => html`<option key=${cat} value=${cat}>${categoryLabel(cat)} (${activeCategoryCounts[cat] ?? 0})</option>`)}
      </select>
      <div class="search-field">
        <${Icon} name="search" />
        <input type="search" aria-label=${t('Search apps', '搜索应用或账号')} placeholder=${t('Search apps…', '搜索应用或账号…')}
          value=${search} onInput=${event => setSearch(event.currentTarget.value)} />
      </div>
    </div>

    ${activeTab === 'active' ? html`<${InstanceList}
      instances=${instances} category=${category} needle=${needle} clearFilters=${clearFilters}
      data=${data} templateMap=${templateMap} canHotReload=${canHotReload} updates=${updates} writePending=${writePending}
      handleToggleEnabled=${handleToggleEnabled} setEditing=${setEditing} setViewingInstance=${setViewingInstance}
      setPermInstance=${setPermInstance} handleReload=${handleReload} reloadingTarget=${reloadingTarget} setDeleting=${setDeleting} />`
      : html`<${AppCatalog} catalog=${catalog} instances=${instances} category=${category} needle=${needle}
          clearFilters=${clearFilters} scanAccount=${scanAccount} setAddingAppId=${setAddingAppId}
          handleConfigureSingleton=${handleConfigureSingleton} />`}

    <div class="app-notes">
      <a href="#/models/credentials"><${Icon} name="key" />${t('Credentials', '凭据管理')}</a>
      ${credWarnings.length ? html`<details>
        <summary>${t(`${credWarnings.length} optional features need credentials`, `${credWarnings.length} 项可选功能需补充凭据`)}</summary>
        ${credWarnings.map(text => html`<p key=${text}>${text}</p>`)}
      </details>` : null}
      ${data.inspected || activeReload ? html`<details><summary>${t('Reload details', '重载详情')}</summary>
        ${activeReload ? html`<p>${activeReload.target} · ${activeReload.status} · ${time(activeReload.finishedAt)}
          ${activeReload.changed?.length ? html`<br />${activeReload.changed.join(', ')}` : null}
          ${activeReload.skippedRestartRequired?.length ? html`<br />${t('Restart required', '需要重启')} · ${activeReload.skippedRestartRequired.join(', ')}` : null}</p>` : null}
        <${ContextNote} context=${data.inspected} />
      </details>` : null}
    </div>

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

    ${viewingInstance && !(accessLost && viewingInstance.appId === 'local-chat') ? html`<${AppViewModal}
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
          setActiveTab('active');
        }
      }} />` : null}

    ${deleting ? html`<${DeleteInstanceModal}
      instance=${deleting}
      configHash=${data.configHash}
      onClose=${() => setDeleting(null)}
      onDeleted=${reloadAllData} />` : null}
  `;
}
