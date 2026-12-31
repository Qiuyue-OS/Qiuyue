import { Choice } from './choice.js';
import { getDesktopAutostart, isDesktopShell, openDataDir, openExternalUrl, quitDesktopApp, setDesktopAutostart } from './desktop-bridge.js';
import { canLeavePage, useUnsavedChanges } from './navigation.js';
import { api, Badge, Card, confirmAction, failed, html, Loading, t, toast, Toggle, useAsync, useEffect, useOperation, useState } from './lib.js';

function LaunchAtLogin() {
  const state = useAsync(getDesktopAutostart);
  const [busy, run] = useOperation();
  if (typeof state.data !== 'boolean') return html`<${Loading} state=${state} />`;
  const toggle = enabled => run('toggle', async () => {
    try {
      const result = await setDesktopAutostart(enabled);
      if (result !== enabled) throw new Error(t('Could not confirm the change.', '未确认修改结果。'));
      state.set(result);
    } catch (error) {
      failed(error);
      await state.reload();
    }
  });
  return html`<${Toggle} value=${state.data} disabled=${Boolean(busy)} onChange=${toggle}
    label=${t('Open Qiuyue OS at login', '登录系统时打开秋月 OS')} />`;
}

function KeyFileCheck() {
  const state = useAsync(signal => api('/api/desktop/info', { signal }));
  if (state.loading || state.data?.vaultStartup === 'file') return null;
  return html`<div class="small" role="status">
    ${state.data?.vaultStartup === 'file-unavailable'
      ? t('Restore the original key file before restarting. Automatic startup cannot unlock this vault.',
          '请在重启前恢复原密钥文件，否则自动启动时无法解锁凭据库。')
      : t('Could not verify the vault for the next launch.', '未能确认下次启动时能否解锁凭据库。')}
    <button type="button" class="link" onClick=${state.reload}>${t('Check again', '重新检查')}</button>
  </div>`;
}

function StartupHelp({ desktop, automatic }) {
  const linux = desktop.platform === 'linux';
  const provider = desktop.vaultStartup;
  return html`
    ${automatic && provider === 'password' && html`<div role="status" class="small muted">${t(
      'The service waits for you to enter the vault password at each launch.',
      '每次打开秋月 OS 后，需先输入凭据库密码，常驻服务才会启动。')}</div>`}
    ${automatic && provider === 'system' && linux && html`<div role="status" class="small muted">${t(
      'The service needs an unlocked login keyring. If it stays locked after login, unlock it and retry in Qiuyue OS.',
      '常驻服务需要已解锁的登录钥匙串。若登录系统后钥匙串仍锁定，请先解锁，再回到秋月 OS 重试。')}</div>`}
    ${automatic && provider === 'file' && html`<${KeyFileCheck} />`}
    ${linux && html`<details class="small muted">
      <summary>${t('Start before desktop login', '无需登录桌面，开机即运行')}</summary>
      <p>${t('Turn off launch at login and quit the desktop app. From a built Qiuyue OS checkout, install the Linux service using your configuration path.',
        '关闭登录时启动并退出桌面端。在已构建的秋月 OS 项目目录中安装 Linux 服务，将示例路径换成你的配置文件路径。')}</p>
      <code class="mono">node dist/cli.js service install --autostart --config /path/to/config.json</code>
    </details>`}
  `;
}

function values(desktop) {
  return {
    proxyMode: desktop.proxy?.mode ?? 'system',
    manualProxyUrl: desktop.proxy?.manualProxyDisplay ?? '',
    autoStartDaemon: desktop.settings?.autoStartDaemon !== false,
    openLife: desktop.settings?.openLife !== false,
  };
}

export function DesktopSettings({ desktop, active, refresh }) {
  const [pending, setPending] = useState(null);
  const [saved, setSaved] = useState(null);
  const [error, setError] = useState('');
  const [update, setUpdate] = useState(null);
  const [busy, run] = useOperation();
  const inShell = isDesktopShell();
  const locked = Boolean(busy);
  const current = JSON.stringify(values(desktop));
  // Prefer the acknowledged (masked) value until the overview poll catches up.
  useEffect(() => { setSaved(null); }, [current]);
  const received = saved ?? desktop;
  const baseline = values(received);
  const draft = pending?.draft ?? baseline;
  const dirty = JSON.stringify(draft) !== JSON.stringify(baseline);
  const conflict = dirty && pending.base !== JSON.stringify(baseline);
  useUnsavedChanges(dirty);
  const change = patch => {
    setError('');
    setPending({ base: pending?.base ?? JSON.stringify(baseline), draft: { ...draft, ...patch } });
  };

  const save = () => run('save', async () => {
    setError('');
    try {
      const body = { proxyMode: draft.proxyMode, autoStartDaemon: draft.autoStartDaemon, openLife: draft.openLife, preserveCredentials: true };
      if (draft.proxyMode === 'manual') body.manualProxyUrl = draft.manualProxyUrl.trim();
      const result = await api('/api/desktop/settings', { method: 'PUT', body, timeout: 25_000 });
      if (result?.proxy?.mode !== draft.proxyMode || result.settings?.autoStartDaemon !== draft.autoStartDaemon) {
        throw new Error(t('Settings not confirmed. Reload to check.', '暂时无法确认设置，请刷新后核对。'));
      }
      setSaved(result);
      setPending(null);
      toast(result.proxyRestartScheduled
        ? t('Proxy saved. The service will restart when idle.', '代理已保存，服务将在空闲时重启。')
        : t('Desktop settings saved.', '桌面设置已保存。'), 'ok');
      await refresh?.();
    } catch (err) { setError(err.message); }
  });

  const check = () => run('check', async () => {
    setUpdate(null);
    try {
      const next = await api('/api/desktop/updates?force=1');
      if (typeof next?.updateAvailable !== 'boolean') throw new Error(t('Cannot verify this version.', '未能确认当前版本。'));
      setUpdate(next);
    } catch (err) { setUpdate({ error: err.message }); }
  });
  const quit = () => run('quit', async () => {
    if (!await canLeavePage()) return;
    if (!await confirmAction(t('Quit Qiuyue OS and stop the managed service?', '退出秋月 OS 并停止托管服务？'), t('Quit', '退出'), true)) return;
    try { await quitDesktopApp(); } catch (err) { failed(err); }
  });

  return html`<${Card} class="desktop-settings" title=${t('Desktop settings', '桌面设置')}
    actions=${html`<span class="small muted">v${desktop.version} · ${desktop.portable ? t('Portable', '便携版') : desktop.desktop ? t('Installed', '安装版') : t('Managed', '托管模式')}</span>`}>
    ${desktop.desktop ? html`<div class="stack-sm desktop-switches">
      ${inShell && active ? html`<${LaunchAtLogin} />` : null}
      <${Toggle} value=${draft.autoStartDaemon} disabled=${locked} onChange=${autoStartDaemon => change({ autoStartDaemon })}
        label=${t('Start the runtime service when Qiuyue OS opens', '打开秋月 OS 时自动启动常驻服务')} />
      ${active && html`<${StartupHelp} desktop=${desktop} automatic=${draft.autoStartDaemon} />`}
      <${Toggle} value=${draft.openLife} disabled=${locked} onChange=${openLife => change({ openLife })}
        label=${t('Open Now at launch when local chat is ready', '启动时若本地对话已就绪，打开「此刻」')} />
    </div>` : null}
    <div class="fields">
      <div class="field">
        <label for="desktop-proxy-mode">${t('Network proxy', '网络代理')}</label>
        <${Choice} mode="segments" id="desktop-proxy-mode" disabled=${locked} value=${draft.proxyMode} onChange=${event => change({ proxyMode: event.currentTarget.value })}>
          <option value="system">${t('Follow system proxy', '跟随系统代理')}</option>
          <option value="manual">${t('Manual proxy URL', '手动指定代理')}</option>
          <option value="direct">${t('Direct', '直连')}</option>
        <//>
        <div class="small muted">${t('In use', '当前使用')} · <code class="mono">${received.proxy?.effectiveProxyDisplay || t('Direct', '直连')}</code>
          ${received.proxy?.effectiveProxyHasCredentials ? html`<${Badge} kind="info">${t('Authenticated', '已含认证')}<//>` : null}
        </div>
      </div>
      ${draft.proxyMode === 'manual' ? html`<div class="field">
        <label for="desktop-proxy-url">${t('Proxy URL', '代理地址')}</label>
        <input id="desktop-proxy-url" type="text" autocomplete="off" disabled=${locked} value=${draft.manualProxyUrl}
          onInput=${event => change({ manualProxyUrl: event.currentTarget.value })} placeholder="http://127.0.0.1:7890" />
      </div>` : null}
    </div>
    ${error ? html`<p role="alert" class="note error">${error}</p>` : null}
    ${conflict ? html`<p role="alert" class="note warn">${t('Settings changed elsewhere. Discard this draft to load them.', '桌面设置已在别处更改，放弃草稿可载入新值。')}</p>` : null}
    ${dirty ? html`<div class="row wrap desktop-actions">
      <button class="ghost" disabled=${locked} onClick=${() => { setPending(null); setError(''); }}>${t('Discard', '放弃')}</button>
      <button class="primary" disabled=${locked || conflict} onClick=${save}>${busy === 'save' ? t('Saving…', '保存中…') : t('Save desktop settings', '保存桌面设置')}</button>
    </div>` : null}
    <div class="row wrap desktop-tools">
      ${inShell ? html`<button type="button" onClick=${() => openDataDir().catch(failed)}>${t('Open data folder', '打开数据目录')}</button>` : null}
      <button type="button" disabled=${locked} onClick=${check}>${busy === 'check' ? t('Checking…', '检查中…') : t('Check for updates', '检查更新')}</button>
      ${inShell ? html`<button type="button" class="ghost danger" disabled=${locked} onClick=${quit}>${t('Quit Qiuyue OS…', '退出秋月 OS…')}</button>` : null}
    </div>
    ${update ? html`<div class=${`note ${update.error ? 'warn' : 'ok'}`} role="status">
      ${update.error || (update.updateAvailable ? html`v${update.latestVersion} · <button class="link" onClick=${() => openExternalUrl(update.releaseUrl)}>${t('Download', '下载新版')} ↗</button>`
        : t('This is the latest version.', '当前已是最新版本。'))}
    </div>` : null}
    <details>
      <summary class="small muted">${t('Environment info', '环境信息')}</summary>
      <div class="desktop-meta-grid">
        <div><span class="small muted">${t('System', '系统')}</span><div>${desktop.platform} / ${desktop.arch}</div></div>
        <div><span class="small muted">${t('Data folder', '数据目录')}</span><div class="mono">${desktop.dataDir}</div></div>
        <div><span class="small muted">ffmpeg</span><div>${desktop.ffmpegAvailable ? t('Available', '可用') : t('Not installed', '未安装')}</div></div>
      </div>
    </details>
  <//>`;
}
