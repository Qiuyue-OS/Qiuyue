import { forms } from '#app-management';
import { Icon } from '../../icons.js';
import { api, Badge, confirmAction, EmptyState, failed, html, Loading, t, toast, useOperation, useState } from '../../lib.js';
import { externalServiceHint, categoryLabel, categoryIcon, localizeApp, ParticipationLink } from './shared.js';

export function useCatalog({ templates, info, packages, refresh, reloadAllData, blocked }) {
  const [installingPkg, install] = useOperation();
  const [upgradingPkg, setUpgradingPkg] = useState(null);
  const [uninstallingPkg, setUninstallingPkg] = useState(null);
  const [pkgError, setPkgError] = useState('');
  const [customPkgSource, setCustomPkgSource] = useState('');

  const data = info.data;
  const pkgData = packages.data;
  const installedPkgMap = new Map((pkgData?.installed ?? []).map(pkg => [pkg.id, pkg]));
  const availablePkgs = (pkgData?.available ?? []).filter(item => !item.isolatedDependencies);
  const templateIds = new Set(templates.map(tpl => tpl.id));
  // The polled templates form one snapshot for the banner, buttons and confirmation.
  // Combining them with older package flags can re-offer an edited or removed app.
  const updatablePackages = [
    ...templates
      .filter(tpl => tpl.origin === 'external' && tpl.updateAvailable && tpl.integrityOk === true)
      .map(tpl => ({
        id: tpl.id, name: tpl.manifest.name ?? tpl.id, currentVersion: tpl.manifest.version, bundledVersion: tpl.bundledVersion,
      })),
    // Official packages this release cannot load are among the diagnostics, not the templates.
    ...(data?.diagnostics ?? [])
      .filter(item => item.updateAvailable)
      .map(({ id, name, currentVersion, bundledVersion }) => ({ id, name: name ?? id, currentVersion, bundledVersion })),
  ];
  const updates = new Map(updatablePackages.map(item => [item.id, item]));
  const integrityIssues = new Set([
    ...templates.filter(tpl => tpl.integrityOk === false).map(tpl => tpl.id),
    ...(pkgData?.installed ?? []).filter(pkg => pkg.integrityOk === false && !updates.has(pkg.id)).map(pkg => pkg.id),
  ]);
  const unifiedCatalog = [
    ...templates.map(tpl => {
      const pkg = installedPkgMap.get(tpl.id);
      const currentVersion = tpl.manifest?.version ?? pkg?.manifest?.version ?? null;
      const bundledVersion = tpl.bundledVersion ?? pkg?.bundledVersion ?? null;
      const updateAvailable = updates.has(tpl.id);
      return {
        kind: 'template',
        id: tpl.id,
        name: tpl.manifest.name ?? tpl.id,
        description: tpl.manifest.description || '',
        category: tpl.category,
        origin: tpl.origin,
        currentVersion,
        bundledVersion,
        updateAvailable,
        tpl,
      };
    }),
    ...availablePkgs
      .filter(pkg => !templateIds.has(pkg.id) && !installedPkgMap.has(pkg.id))
      .map(pkg => {
        return {
          kind: 'package',
          id: pkg.id,
          ...localizeApp(pkg.id, pkg.name || pkg.id, pkg.description || '', pkg.management),
          category: pkg.category,
          origin: 'external',
          pkg,
        };
      }),
  ];

  const writePending = Boolean(installingPkg || upgradingPkg || uninstallingPkg || blocked);

  const installSource = source => install(source.trim(), async () => {
    const target = source.trim();
    if (!target || writePending) return;
    setPkgError('');
    try {
      const res = await api('/api/apps/packages/install', { method: 'POST', body: { source: target } });
      toast(t(`Installed "${res.installed.id}". You can now add an instance.`, `已安装「${res.installed.id}」，现在可添加实例。`), 'ok');
      setCustomPkgSource('');
      await Promise.all([info.reload(), packages.reload(), refresh?.()]);
    } catch (err) {
      failed(err);
    }
  });

  const handleUpgradePackages = async target => {
    if (writePending) return;
    const targets = updatablePackages.filter(pkg => target == null || pkg.id === target)
      .map(({ id, currentVersion, bundledVersion }) => ({ id, currentVersion, bundledVersion }));
    if (!targets.length) return;
    const changes = targets.map(item => `${item.id} (${item.currentVersion} → ${item.bundledVersion})`).join(', ');
    if (!await confirmAction(t(`Update these official apps? ${changes}`, `确认更新以下官方应用？${changes}`), t('Update', '更新'))) return;
    setPkgError('');
    setUpgradingPkg(target ?? 'all');
    try {
      const res = await api('/api/apps/packages/upgrade', { method: 'POST', body: { confirm: true, targets } });
      const upgraded = Array.isArray(res?.upgraded) ? res.upgraded : [];
      const failedList = Array.isArray(res?.failed) ? res.failed : [];
      if (failedList.length > 0) {
        const detail = failedList.map(item => `${item.id}: ${item.error}`).join('; ');
        setPkgError(t(`Some app updates failed: ${detail}`, `部分应用包更新失败：${detail}`));
        toast(t(`Update failed for ${failedList.length} package(s).`, `有 ${failedList.length} 个应用包更新失败。`), 'error');
      } else if (upgraded.length > 0) {
        const names = upgraded.map(item => item.id).join(t(', ', '、'));
        toast(
          t(
            `Updated ${upgraded.length} official app package(s): ${names}. Hot-reload or restart to apply.`,
            `已更新 ${upgraded.length} 个官方应用包：${names}。热重载或重启服务后生效。`,
          ),
          'ok',
        );
      } else {
        toast(t('All official app packages are already up to date.', '所有官方应用包均已是最新版本。'), 'info');
      }
      await Promise.all([info.reload(), packages.reload(), refresh?.()]);
    } catch (err) {
      setPkgError(err.message);
      if (err.status === 409) await reloadAllData();
      failed(err);
    } finally {
      setUpgradingPkg(null);
    }
  };

  const handleUninstallPackage = async (pkgId, pkgName, instanceCount) => {
    if (writePending) return;
    const msg = instanceCount > 0
      ? t(
        `Uninstall external app package "${pkgName}" (${pkgId})? Disable and remove the ${instanceCount} configured instance(s) first. Memories and files in ${data.appsDataDirectory} are kept.`,
        `确定卸载外部应用包「${pkgName}」（${pkgId}）？请先停用并删除引用此包的 ${instanceCount} 个实例。记忆和 ${data.appsDataDirectory} 中的数据会保留。`,
      )
      : t(
        `Uninstall external app package "${pkgName}" (${pkgId})? Package files under ${data.appsDirectory} will be removed, while your data directory (${data.appsDataDirectory}) and memories are preserved.`,
        `确定卸载外部应用包「${pkgName}」（${pkgId}）？将移除 ${data.appsDirectory} 下的应用包文件，数据目录（${data.appsDataDirectory}）与历史记忆将完整保留。`,
      );
    if (!await confirmAction(msg, t('Uninstall package', '卸载应用包'), true)) return;
    setPkgError('');
    setUninstallingPkg(pkgId);
    try {
      await api(`/api/apps/packages/${encodeURIComponent(pkgId)}`, { method: 'DELETE', body: {} });
      toast(
        t(
          `Uninstalled app package "${pkgId}".`,
          `已卸载应用包「${pkgId}」。`,
        ),
        'ok',
      );
      await Promise.all([info.reload(), packages.reload(), refresh?.()]);
    } catch (err) {
      const message = err.status === 409
        ? err.message + t(` Files in ${data.appsDataDirectory} are kept.`, ` ${data.appsDataDirectory} 中的文件会保留。`)
        : err.message;
      setPkgError(message);
      toast(message, 'error');
    } finally {
      setUninstallingPkg(null);
    }
  };

  return {
    unifiedCatalog, updates, integrityIssues, updatablePackages, pkgData, data, packages,
    installingPkg, upgradingPkg, uninstallingPkg, pkgError, setPkgError, customPkgSource, setCustomPkgSource,
    writePending, installSource, handleUpgradePackages, handleUninstallPackage,
  };
}

export function PackageNotices({ catalog }) {
  const { integrityIssues, updatablePackages, writePending, handleUpgradePackages, upgradingPkg, pkgError, setPkgError } = catalog;
  return html`
    ${integrityIssues.size ? html`<p class="note warn app-pkg-integrity" role="status">
      <code>${[...integrityIssues].join(', ')}</code> · ${t('Integrity check failed. Excluded from updates. Check local files.', '完整性校验失败，已排除更新。请核对本地文件。')}
    </p>` : null}
    ${updatablePackages.length ? html`<div class="note info row between wrap app-pkg-update-banner" role="status">
      <span>
        <strong>${t(`${updatablePackages.length} official app update${updatablePackages.length === 1 ? '' : 's'} available`, `检测到 ${updatablePackages.length} 个官方应用可更新`)}</strong>
        ${' · '}
        ${updatablePackages.map(pkg => `${pkg.name} (${pkg.currentVersion ?? '?'} → ${pkg.bundledVersion})`).join(t(', ', '、'))}
      </span>
      <button type="button" class="primary tiny" disabled=${writePending} onClick=${() => handleUpgradePackages()}>
        <${Icon} name="download" />${upgradingPkg === 'all' ? t('Updating…', '更新中…') : t('Update official apps', '更新官方应用')}
      </button>
    </div>` : null}
    ${pkgError ? html`<div class="note error row between wrap" role="alert">
      <span>${pkgError}</span>
      <button type="button" class="ghost tiny" onClick=${() => setPkgError('')}>${t('Dismiss', '关闭')}</button>
    </div>` : null}
  `;
}

export function AppCatalog({ catalog, instances, category, needle, clearFilters, scanAccount, setAddingAppId, handleConfigureSingleton }) {
  const {
    unifiedCatalog, packages, pkgData, data, installingPkg, upgradingPkg, uninstallingPkg, writePending,
    handleUpgradePackages, handleUninstallPackage, installSource, customPkgSource, setCustomPkgSource,
  } = catalog;
  const filteredCatalog = unifiedCatalog.filter(item => {
    if (category !== 'all' && item.category !== category) return false;
    if (!needle) return true;
    return [item.id, item.name, item.description, item.category]
      .some(part => typeof part === 'string' && part.toLowerCase().includes(needle));
  });

  return html`<div class="stack">
    ${packages.error ? html`<${Loading} state=${packages} />` : null}
    ${filteredCatalog.length ? html`<div class="apps-template-grid">
      ${filteredCatalog.map(item => {
        const extHint = externalServiceHint(item.category, item.tpl?.manifest.management ?? item.pkg?.management);
        if (item.kind === 'template') {
          const tpl = item.tpl;
          const instanceCount = instances.filter(inst => inst.appId === tpl.id && !inst.removedFromConfig).length;
          const isExternal = tpl.origin === 'external';
          return html`<div key=${tpl.id} class="app-template-card">
            <div class="row between wrap app-row-tight">
              <div class="row app-row-compact">
                <${Icon} class="app-template-icon" name=${categoryIcon(tpl.category)} />
                <strong>${item.name}</strong>
              </div>
              <div class="row wrap app-tile-badges">
                ${extHint ? html`<${Badge} kind="warn" title=${extHint}>${t('External service', '需外置服务')}<//>` : null}
                ${item.updateAvailable ? html`<${Badge} kind="info">${item.currentVersion ?? '?'} → ${item.bundledVersion}<//>` : null}
                <${Badge} kind=${instanceCount ? 'ok' : ''}>${instanceCount ? t(`${instanceCount} instance(s)`, `${instanceCount} 个实例`) : categoryLabel(tpl.category)}<//>
              </div>
            </div>
            <p class="small muted clamp app-template-description">${item.description || t('No description provided.', '暂无说明。')}</p>
            ${tpl.catalogError ? html`<p class="note error small app-template-error">${tpl.catalogError}</p>` : null}
            <div class="row between wrap app-template-actions app-row-tight">
              <span class="mono small muted">${tpl.id}${isExternal && item.currentVersion ? ` · v${item.currentVersion}` : ''}</span>
              <div class="row wrap app-row-tight">
                ${tpl.category === 'chat' && html`<${ParticipationLink} app=${tpl} />`}
                ${item.updateAvailable ? html`<button type="button" class="primary tiny" disabled=${writePending}
                  onClick=${() => handleUpgradePackages(tpl.id)}>
                  ${upgradingPkg === tpl.id ? t('Updating…', '升级中…') : t('Upgrade', '升级')}
                </button>` : null}
                ${isExternal ? html`<button type="button" class="ghost tiny danger" disabled=${writePending}
                  onClick=${() => handleUninstallPackage(tpl.id, item.name, instanceCount)}>
                  ${uninstallingPkg === tpl.id ? t('Removing…', '卸载中…') : t('Uninstall', '卸载应用包')}
                </button>` : null}
                ${forms[tpl.id]?.scan && html`<button type="button" class="tiny" disabled=${writePending}
                  onClick=${() => scanAccount(item.id)}>${t('Scan QR', '扫码接入')}</button>`}
                ${tpl.traits.multiInstance
                  ? html`<button type="button" class="primary tiny" disabled=${writePending} onClick=${() => setAddingAppId(tpl.id)}><${Icon} name="plus" />${t('Add instance', '添加实例')}</button>`
                  : html`<button type="button" class="ghost tiny" disabled=${writePending} onClick=${() => handleConfigureSingleton(tpl)}>${instanceCount ? t('Configure', '配置') : t('Enable', '启用')}</button>`}
              </div>
            </div>
          </div>`;
        }
        const pkg = item.pkg;
        return html`<div key=${pkg.id} class="app-template-card">
          <div class="row between wrap app-row-tight">
            <div class="row app-row-compact">
              <${Icon} class="app-template-icon" name=${categoryIcon(pkg.category)} />
              <strong>${item.name}</strong>
            </div>
            <div class="row wrap app-tile-badges">
              ${extHint ? html`<${Badge} kind="warn" title=${extHint}>${t('External service', '需外置服务')}<//>` : null}
              <${Badge} kind="info">${pkgData?.bundledOffline ? t('Ready offline', '可一键安装') : categoryLabel(pkg.category)}<//>
            </div>
          </div>
          <p class="small muted clamp app-template-description">${item.description || t('Official Qiuyue OS App package.', '秋月 OS 官方应用包。')}</p>
          <div class="row between wrap app-package-actions">
            <span class="mono small muted">${pkg.id}</span>
            ${forms[pkg.id]?.scan && pkgData?.bundledOffline && html`<button type="button" class="tiny" disabled=${writePending}
              onClick=${() => scanAccount(item.id)}>${t('Scan QR', '扫码接入')}</button>`}
            ${pkgData?.bundledOffline
              ? html`<button type="button" class="primary tiny" disabled=${Boolean(installingPkg)} onClick=${() => installSource(pkg.id)}>
                  ${installingPkg === pkg.id ? t('Installing…', '安装中…') : t('Install', '一键安装')}
                </button>`
              : html`<span class="mono small muted">npm run app:install -- ${pkg.id}</span>`}
          </div>
        </div>`;
      })}
    </div>` : html`<${EmptyState} icon=${html`<${Icon} name="apps" />`}
      title=${t('No apps match', '没有匹配的应用')}
      action=${html`<button class="ghost" onClick=${clearFilters}>${t('Clear filters', '清除筛选')}</button>`} />`}

    <details class="card">
      <summary class="small muted">${t('Install external package & app paths', '安装外部应用包与目录路径')}</summary>
      <form class="row wrap app-row-compact app-package-install" onSubmit=${e => { e.preventDefault(); void installSource(customPkgSource); }}>
        <input type="text" disabled=${Boolean(installingPkg)} aria-label=${t('Package source', '应用包来源')} value=${customPkgSource} onInput=${e => setCustomPkgSource(e.currentTarget.value)} placeholder=${t('Local path, .tgz archive, or git URL…', '本地目录、.tgz 压缩包路径或 Git 地址…')} />
        <button type="submit" class="ghost" disabled=${Boolean(installingPkg) || !customPkgSource.trim()}>
          ${installingPkg && installingPkg === customPkgSource.trim() ? t('Installing…', '安装中…') : t('Install', '安装')}
        </button>
      </form>
      <div class="row wrap small muted app-package-paths">
        <span>${t('Apps:', '应用目录：')} <code>${data.appsDirectory}</code></span>
        <span>· ${t('Data:', '数据目录：')} <code>${data.appsDataDirectory}</code></span>
        <a href="#/config/webui" class="small">${t('Edit paths', '修改路径')}</a>
      </div>
    </details>
  </div>`;
}
