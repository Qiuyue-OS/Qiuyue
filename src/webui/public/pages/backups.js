import { api, Badge, Card, failed, formatBytes, fullDate, html, Loading, Modal, PageHeader, t, toast, useAsync, useLayoutEffect, useState } from '../lib.js';
import { useForgetRevision } from './chronicle.js';

function HotBackupModal({ onClose, onDone }) {
  const [out, setOut] = useState('');
  const [keep, setKeep] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    try {
      const body = {};
      if (out.trim()) body.out = out.trim();
      if (keep.trim()) body.keep = Number(keep.trim());
      const result = await api('/api/backup', { method: 'POST', body });
      toast(t('Hot backup created successfully.', '在线热备份已创建。'), 'ok');
      onDone(result);
    } catch (error) { failed(error); }
    finally { setBusy(false); }
  };

  return html`<${Modal} title=${t('Create online hot backup', '创建在线热备份')} onClose=${() => { if (!busy) onClose(); }}
    footer=${html`<button class="ghost" disabled=${busy} onClick=${onClose}>${t('Cancel', '取消')}</button><button class="primary" disabled=${busy} onClick=${run}>${busy ? t('Backing up…', '备份中…') : t('Create backup now', '立即创建热备份')}</button>`}>
    <p class="note ok">${t('Back up memories, settings, persona, gallery and app data while the service runs. API keys and credential files are excluded.', '无需停机。备份包含记忆、配置、人设、画廊和应用数据，不含 API 密钥和凭据文件。')}</p>
    <div class="fields">
      <div class="field wide">
        <div class="field-label"><label>${t('Destination directory (optional)', '备份目录（可选）')}</label></div>
        <input class="mono" value=${out} placeholder=${t('Default: backups/ beside life.sqlite', '默认：life.sqlite 同级 backups/ 目录')} onInput=${event => setOut(event.currentTarget.value)} spellcheck="false" />
      </div>
      <div class="field wide">
        <div class="field-label"><label>${t('Rotate & keep latest N backups (optional)', '自动轮转保留份数（可选）')}</label></div>
        <input type="number" min="1" max="1000" class="num" value=${keep} placeholder=${t('Leave blank to keep all', '留空表示全部保留')} onInput=${event => setKeep(event.currentTarget.value)} />
      </div>
    </div>
  <//>`;
}

function RestoreSnapshotModal({ snapshot, daemonRunning, onClose, onRestored }) {
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const preview = useAsync(
    signal => daemonRunning
      ? Promise.resolve(null)
      : api('/api/backups/restore', { method: 'POST', body: { id: snapshot.id, dryRun: true }, signal }),
    [snapshot.id, daemonRunning],
  );

  const plan = preview.data;
  const canRestore = !daemonRunning && confirmed && !busy && Boolean(plan) && !preview.error;

  const executeRestore = async () => {
    if (!canRestore) return;
    setBusy(true);
    setError('');
    try {
      const result = await api('/api/backups/restore', {
        method: 'POST',
        body: { id: snapshot.id, dryRun: false, confirm: true },
      });
      toast(t('Life Snapshot restored. Start the daemon when ready.', '生命快照已恢复，确认无误后可启动常驻进程。'), 'ok');
      onRestored(result);
    } catch (err) {
      setError(err.message);
      failed(err);
    } finally {
      setBusy(false);
    }
  };

  return html`<${Modal} title=${t('Restore Life Snapshot', '恢复生命快照')} wide onClose=${() => { if (!busy) onClose(); }}
    footer=${html`
      <button class="ghost" disabled=${busy} onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button class="danger" disabled=${!canRestore} onClick=${executeRestore}>
        ${busy ? t('Restoring…', '正在恢复…') : t('Confirm restore', '确认恢复快照')}
      </button>
    `}>
    <div class="stack-sm">
      ${daemonRunning ? html`<div class="note warn" role="alert">
        ${t(
          'Stop the running service before restoring this snapshot.',
          '请先停止正在运行的常驻进程，再恢复快照。',
        )}
      </div>` : html`<div class="note warn">
        ${t(
          'Restore first backs up the current state, then replaces the life database, config.json, persona, system prompt and policy, gallery and app data. The credential file stays unchanged.',
          '系统会先自动备份当前状态，再用快照覆盖记忆数据库、config.json、人设、系统提示词与策略、画廊和应用数据。凭据文件保持不变。',
        )}
      </div>`}

      ${error ? html`<div class="note error" role="alert">${error}</div>` : null}

      <div class="mem-facts-grid">
        <div><span>${t('Snapshot ID', '快照目录')}</span><strong class="mono">${snapshot.id}</strong></div>
        <div><span>${t('Created at', '创建时间')}</span><strong>${fullDate(snapshot.createdAt)}</strong></div>
        <div><span>${t('Format & size', '格式与体积')}</span><strong>${snapshot.version ? `Snapshot v${snapshot.version}` : '—'} · ${snapshot.totalBytes != null ? formatBytes(snapshot.totalBytes) : '—'}</strong></div>
        <div><span>${t('Database size', '数据库大小')}</span><strong>${snapshot.databaseBytes != null ? formatBytes(snapshot.databaseBytes) : '—'}</strong></div>
      </div>

      ${!daemonRunning ? (preview.loading && !plan ? html`<${Loading} state=${preview} />` : preview.error ? html`
        <div class="note error" role="alert">${preview.error.message}</div>
      ` : plan ? html`<div class="stack-sm">
        <div class="compact-list-item">
          <div class="small"><strong>${t('Restore preview (dry-run verified)', '恢复预演（校验通过）')}</strong></div>
          <div class="small muted snapshot-detail">
            ${t(
              `${plan.files?.length ?? 0} core file(s) · ${plan.drawings?.count ?? 0} drawing(s) · ${plan.appsData?.instances?.length ?? 0} app instance data folder(s)`,
              `${plan.files?.length ?? 0} 个核心文件 · ${plan.drawings?.count ?? 0} 件画廊文件 · ${plan.appsData?.instances?.length ?? 0} 个应用数据目录`,
            )}
          </div>
          ${plan.missingApps?.length ? html`<div class="small warn-text restore-missing">
            ${t('Missing external apps to install after restore:', '恢复后需安装以下外部应用包：')} <span class="mono">${plan.missingApps.join(', ')}</span>
          </div>` : null}
          ${plan.warnings?.length ? html`<ul class="small muted restore-warnings">
            ${plan.warnings.map((w, idx) => html`<li key=${idx}>${w}</li>`)}
          </ul>` : null}
        </div>
        <label class="check restore-confirm">
          <input type="checkbox" checked=${confirmed} disabled=${busy} onChange=${event => setConfirmed(event.currentTarget.checked)} />
          <span class="small">${t(
            'I confirm the service is stopped and agree to replace the data listed above.',
            '我已确认常驻进程已停止，同意用快照覆盖上述数据。',
          )}</span>
        </label>
      </div>` : null) : null}
    </div>
  <//>`;
}

function LifeSnapshotsCard({ backupsState, daemonRunning, onBackup, onSelectRestore, lastRestore, onDismissRestore }) {
  const items = backupsState.data?.items ?? [];
  const backupsDir = backupsState.data?.backupsDir ?? '';

  return html`<${Card}
    title=${t('Life Snapshots', '生命快照列表')}
    subtitle=${backupsDir ? html`<span class="mono">${backupsDir}</span>` : null}
    actions=${html`
      <${Badge} kind=${items.length ? 'info' : ''}>${t(`${items.length} snapshot(s)`, `共 ${items.length} 份`)}<//>
      <button class="primary tiny" disabled=${!daemonRunning} title=${daemonRunning ? '' : t('Start the daemon to run an online hot backup', '请先启动常驻进程以执行在线热备份')} onClick=${onBackup}>${t('Hot backup…', '在线热备份…')}</button>
      <button type="button" class="ghost tiny" disabled=${backupsState.loading} onClick=${backupsState.reload}>${t('Refresh', '刷新')}</button>
    `}>
    ${lastRestore ? html`<div class="note ok restore-result">
      <div class="row between wrap snapshot-row">
        <strong>${t('Snapshot restored successfully', '生命快照已恢复完成')}</strong>
        <button type="button" class="ghost tiny" onClick=${onDismissRestore}>${t('Dismiss', '收起')}</button>
      </div>
      <div class="small snapshot-detail">
        ${t('Database integrity verified. You can start the service.', '数据库完整性校验通过，可启动常驻进程。')}
        ${lastRestore.safetyBackupDir ? html` <span class="muted">${t('Safety backup:', '恢复前自动备份：')} <span class="mono">${lastRestore.safetyBackupDir}</span></span>` : null}
      </div>
    </div>` : null}

    ${!backupsState.data ? html`<${Loading} state=${backupsState} />` : !items.length ? html`
      <p class="muted small health-empty">${daemonRunning
        ? t('No Life Snapshots in this folder.', '当前目录下暂无生命快照。')
        : t('No Life Snapshots in this folder. Start the service to create a hot backup.', '当前目录下暂无生命快照。启动常驻服务后可创建在线热备份。')}</p>
    ` : html`<div class="compact-list">
      ${items.map(snap => html`<div key=${snap.id} class="compact-list-item">
        <div class="row between wrap snapshot-row">
          <div class="row wrap small snapshot-tags">
            <strong class="mono">${snap.id}</strong>
            ${snap.version ? html`<${Badge} kind="info">v${snap.version}<//>` : null}
            ${snap.kind === 'safety' ? html`<${Badge}>${t('Safety backup', '安全备份')}<//>` : null}
            <${Badge} kind=${snap.valid && snap.integrityOk ? 'ok' : 'bad'}>
              ${snap.valid && snap.integrityOk ? t('Verified', '校验通过') : t('Invalid', '校验失败')}
            <//>
          </div>
          <button type="button" class="ghost tiny"
            disabled=${!snap.valid}
            title=${!snap.valid ? t('This snapshot failed integrity verification and cannot be restored.', '该快照校验未通过，无法恢复。') : daemonRunning ? t('Stop the daemon first to restore this snapshot.', '停机后可恢复此快照（点击查看说明）') : t('Preview and restore this snapshot offline', '预演并恢复此生命快照')}
            onClick=${() => onSelectRestore(snap)}>
            ${t('Restore…', '恢复快照…')}
          </button>
        </div>
        <div class="row wrap small muted snapshot-detail">
          <span class="mono">${fullDate(snap.createdAt)}</span>
          ${snap.totalBytes != null ? html`<span>${t('Total', '总计')} ${formatBytes(snap.totalBytes)}</span>` : null}
          ${snap.databaseBytes != null ? html`<span>${t('DB', '数据库')} ${formatBytes(snap.databaseBytes)}</span>` : null}
          ${snap.drawings ? html`<span>${t(`${snap.drawings.count} drawing(s)`, `${snap.drawings.count} 张画作`)}</span>` : null}
          ${snap.appsData ? html`<span>${t(`${snap.appsData.instances?.length ?? 0} app data`, `${snap.appsData.instances?.length ?? 0} 个应用数据`)}</span>` : null}
        </div>
        ${snap.error ? html`<div class="small error snapshot-detail">${snap.error}</div>` : null}
      </div>`)}
    </div>`}
  <//>`;
}

const restoreScope = overview => JSON.stringify([
  overview?.configPath, overview?.config?.hash, overview?.forgetRevision?.dbId,
]);

// Restoring replaces the database and remounts the snapshot list. Keep just this
// tab's receipt, bound to the refreshed profile, outside that reset.
export function BackupsPage({ overview, refresh, live }) {
  const revision = useForgetRevision(overview, live);
  const [receipt, setReceipt] = useState(null);
  const scope = restoreScope(overview);
  useLayoutEffect(() => {
    setReceipt(current => current?.scope === scope ? current : null);
  }, [scope]);

  const restored = async ({ configPath, targetDatabase, safetyBackupDir }) => {
    setReceipt(null);
    const next = await refresh?.();
    if (!next?.forgetRevision?.dbId || next.configPath !== configPath) return;
    setReceipt({ scope: restoreScope(next), targetDatabase, safetyBackupDir });
  };
  return html`<${PageHeader} title=${t('Backup & restore', '备份与恢复')} />
    <${Snapshots} key=${revision} daemonRunning=${Boolean(overview?.daemon?.running)}
      lastRestore=${receipt?.scope === scope ? receipt : null}
      onRestored=${restored} onDismissRestore=${() => setReceipt(null)} />`;
}

function Snapshots({ daemonRunning, lastRestore, onRestored, onDismissRestore }) {
  const backupsState = useAsync(signal => api('/api/backups', { signal, timeout: 0 }));
  const [backupOpen, setBackupOpen] = useState(false);
  const [lastBackup, setLastBackup] = useState(null);
  const [restoreTarget, setRestoreTarget] = useState(null);
  const backupAppsData = lastBackup?.manifest?.appsData;
  const backupInstalledApps = Array.isArray(lastBackup?.manifest?.installedApps) ? lastBackup.manifest.installedApps : null;
  // Only display a restore receipt after checking the active database.
  const target = useAsync(async signal => lastRestore
    ? (await api('/api/health', { signal })).db?.path : null, [lastRestore]);
  return html`<div class="stack backups-panel">
    <${LifeSnapshotsCard}
      backupsState=${backupsState}
      onBackup=${() => setBackupOpen(true)}
      daemonRunning=${daemonRunning}
      onSelectRestore=${setRestoreTarget}
      lastRestore=${lastRestore?.targetDatabase === target.data ? lastRestore : null}
      onDismissRestore=${onDismissRestore} />

    ${backupOpen ? html`<${HotBackupModal} onClose=${() => setBackupOpen(false)} onDone=${res => { setBackupOpen(false); setLastBackup(res); void backupsState.reload(); }} />` : null}
    ${restoreTarget ? html`<${RestoreSnapshotModal}
      snapshot=${restoreTarget}
      daemonRunning=${daemonRunning}
      onClose=${() => setRestoreTarget(null)}
      onRestored=${res => { setRestoreTarget(null); void backupsState.reload(); void onRestored(res); }} />` : null}
    ${lastBackup ? html`<${Card} title=${t('Latest hot backup manifest', '最近一次热备份清单')}
      subtitle=${html`<span class="mono">${lastBackup.backupDir}</span>`}
      actions=${html`
        ${lastBackup.manifest?.version ? html`<${Badge} kind="info">${t(`Snapshot v${lastBackup.manifest.version}`, `快照 v${lastBackup.manifest.version}`)}<//>` : null}
        <button class="ghost tiny" onClick=${() => setLastBackup(null)}>${t('Dismiss', '收起')}</button>
      `}>
      <div class="mem-facts-grid">
        <div><span>${t('Database snapshot', '数据库快照')}</span><strong>${lastBackup.manifest?.database?.file} · ${formatBytes(lastBackup.manifest?.database?.bytes)}</strong></div>
        <div><span>${t('Gallery drawings', '作品库备份')}</span><strong>${t(`${lastBackup.manifest?.drawings?.count ?? 0} files`, `${lastBackup.manifest?.drawings?.count ?? 0} 个文件`)} · ${formatBytes(lastBackup.manifest?.drawings?.bytes ?? 0)}</strong></div>
        ${backupAppsData ? html`<div>
          <span>${t('App instance data', '应用实例数据')}</span>
          <strong>${t(`${backupAppsData.instances?.length ?? 0} instances · ${backupAppsData.count ?? 0} files`, `${backupAppsData.instances?.length ?? 0} 个实例 · ${backupAppsData.count ?? 0} 个文件`)} · ${formatBytes(backupAppsData.bytes ?? 0)}</strong>
          ${backupAppsData.instances?.length ? html`<span class="mono small muted">${backupAppsData.instances.join(', ')}</span>` : null}
        </div>` : null}
        ${backupInstalledApps ? html`<div>
          <span>${t('Installed apps', '已安装应用清单')}</span>
          <strong>${t(`${backupInstalledApps.length} installed app(s)`, `共 ${backupInstalledApps.length} 个已安装应用`)}</strong>
          ${backupInstalledApps.length ? html`<span class="mono small muted">${backupInstalledApps.map(a => a.version ? `${a.id}@${a.version}` : a.id).join(', ')}</span>` : null}
        </div>` : null}
        <div><span>${t('Operator files included', '包含配置文件')}</span><span class="mono small">${(lastBackup.manifest?.files ?? []).join(', ') || '—'}</span></div>
        <div><span>${t('Excluded', '未备份')}</span><span class="mono small">${(lastBackup.manifest?.excluded ?? []).join(', ') || 'credentialsFile'}</span></div>
      </div>
      ${lastBackup.pruned?.length ? html`<p class="muted small snapshot-pruned">${t(`Rotated & pruned ${lastBackup.pruned.length} older backup(s).`, `已按保留策略清理 ${lastBackup.pruned.length} 份旧备份。`)}</p>` : null}
    <//>` : null}

  </div>`;
}
