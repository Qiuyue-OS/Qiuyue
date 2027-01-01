import { requiresCredentialToEnable } from '../../credential-target.js';
import { Icon } from '../../icons.js';
import { Badge, EmptyState, html, Toggle, t } from '../../lib.js';
import { externalServiceHint, categoryIcon, setupHint, ParticipationLink } from './shared.js';

const stateBadge = (inst, daemonRunning) => {
  if (!daemonRunning) {
    if (inst.state === 'failed') return { kind: 'bad', text: t('Error', '异常') };
    if (!inst.enabled) return { kind: '', text: t('Disabled', '已停用') };
    return { kind: 'warn', text: t('Daemon stopped', '服务未运行') };
  }
  if (inst.state === 'running') {
    if (inst.pending && inst.restartRequired) return { kind: 'warn', text: t('Restart required', '需重启生效') };
    return { kind: 'ok', text: t('Running', '运行中') };
  }
  if (inst.state === 'failed') return { kind: 'bad', text: t('Error', '异常') };
  if (inst.state === 'disabled') {
    if (inst.pending && inst.restartRequired) return { kind: 'warn', text: t('Restart required', '需重启生效') };
    return { kind: '', text: t('Disabled', '已停用') };
  }
  if (inst.state === 'unloaded') {
    return inst.restartRequired
      ? { kind: 'warn', text: t('Restart required', '需重启生效') }
      : { kind: 'info', text: t('Pending load', '待加载') };
  }
  return { kind: '', text: inst.state };
};

export function InstanceList({
  primaryChatId, instances, category, needle, clearFilters, data, templateMap, canHotReload, updates, writePending,
  handleToggleEnabled, setEditing, setViewingInstance, setPermInstance, handleReload, reloadingTarget, setDeleting, runAction,
}) {
  const filteredInstances = instances.filter(inst => {
    // Include disabled instances so they can be enabled again.
    if (category !== 'all' && inst.category !== category) return false;
    if (!needle) return true;
    return [
      inst.instanceId,
      inst.appId,
      inst.name,
      inst.description,
      inst.category,
      inst.account?.alias,
      inst.account?.platform,
      inst.account?.accountId,
      inst.tokenEnv,
      ...(inst.provides ?? []),
      ...(inst.requires ?? []),
    ].some(part => typeof part === 'string' && part.toLowerCase().includes(needle));
  }).sort((a, b) => Number(b.category === 'chat') - Number(a.category === 'chat'));

  return filteredInstances.length ? html`<div class="apps-grid">
    ${filteredInstances.map(inst => {
      const badge = stateBadge(inst, data.daemonRunning);
      const canDelete = Boolean(inst.configured && (inst.traits?.multiInstance || inst.origin === 'unknown'));
      const canHotReloadCard = canHotReload && inst.reloadMode === 'hot' && !inst.removedFromConfig;
      const missingCred = inst.enabled && !inst.tokenStatus?.set && requiresCredentialToEnable({
        traits: inst.traits, effectiveTokenEnv: inst.tokenEnv, effectiveEssential: inst.essential, policy: templateMap.get(inst.appId)?.tokenPolicy,
      });
      const extHint = externalServiceHint(inst.appId, inst.category, inst.management);
      const pkgUpdateVer = updates.get(inst.appId)?.bundledVersion;

      return html`<article key=${inst.instanceId} class=${`app-card ${!inst.enabled ? 'is-disabled' : ''} ${inst.error ? 'has-error' : ''}`.trim()}>
        <div class="app-info">
          <${Icon} name=${categoryIcon(inst.category)} />
          <div>
            <h2 class="app-card-title">${inst.name}</h2>
            <span class="muted mono">${inst.instanceId}${inst.account ? ` · ${inst.account.platform}:${inst.account.accountId}` : ''}</span>
          </div>
        </div>
        <div class="row wrap app-badge-row">
          <${Badge} kind=${badge.kind}>${badge.text}<//>
          ${extHint ? html`<${Badge} kind="warn" title=${extHint}>${t('External service', '需外置服务')}<//>` : null}
          ${pkgUpdateVer ? html`<${Badge} kind="info">${inst.version ?? '?'} → ${pkgUpdateVer}<//>` : null}
          ${inst.pending && !inst.restartRequired ? html`<${Badge} kind="warn">${t('Pending reload', '待热重载')}<//>` : null}
          ${missingCred ? html`<${Badge} kind="warn">${t('Credential missing', '缺少凭据')}: ${inst.tokenEnv}<//>` : null}
        </div>

        <div class="app-enabled">
          ${!inst.removedFromConfig ? html`<${Toggle} value=${inst.enabled} disabled=${writePending}
            accessibleName=${t(`Enable ${inst.name} (${inst.instanceId})`, `启用${inst.name}（${inst.instanceId}）`)}
            onChange=${next => handleToggleEnabled(inst, next)} />` : html`<${Badge} kind="warn">${t('Removed', '已移除')}<//>`}
        </div>

        <div class="row wrap app-card-foot">
          ${inst.appId === 'local-chat' && inst.instanceId === primaryChatId && !inst.removedFromConfig && html`
            <a class="button ghost tiny" href="#/devices"><${Icon} name="access" />${t('Link browser', '浏览器配对')}</a>`}
          ${inst.category === 'chat' && !inst.removedFromConfig && html`<${ParticipationLink} app=${inst} instanceId=${inst.instanceId} />`}
          ${!inst.removedFromConfig ? html`
            <button type="button" class="ghost tiny" disabled=${writePending} onClick=${() => setEditing({ instance: inst })}>
              <${Icon} name="sliders" />${t('Configure', '配置')}
            </button>
          ` : null}
          ${data.daemonRunning && inst.state === 'running' && inst.views?.length && !inst.removedFromConfig ? html`
            <button type="button" class="primary tiny" onClick=${() => setViewingInstance(inst)}>
              <${Icon} name="diary" />${inst.composer || inst.appId === 'local-chat' ? t('Open', '打开') : t('View', '查看内容')}
            </button>
          ` : null}
          ${data.daemonRunning && inst.enabled && inst.state === 'running' && !inst.removedFromConfig && inst.actionRevision
            && templateMap.get(inst.appId)?.manifest.contributes?.actions?.map(action => html`
              <button key=${action.id} type="button" class="ghost tiny app-action"
                disabled=${!runAction || writePending || inst.pending} onClick=${() => runAction(inst, action)}>
                <${Icon} name="play" />${t(action.title.en, action.title.zh)}
              </button>`)}
          ${inst.hasCatalog && !inst.removedFromConfig ? html`
            <button type="button" class="ghost tiny" disabled=${writePending} onClick=${() => setPermInstance(inst)}>
              <${Icon} name="shield" />${t('Permissions', '接口权限')}
            </button>
          ` : null}
          ${canHotReloadCard && inst.pending ? html`
            <button type="button" class="ghost tiny" disabled=${writePending} onClick=${() => handleReload(inst.instanceId)}>
              <${Icon} name="refresh" />${reloadingTarget === inst.instanceId ? t('Reloading…', '重载中…') : t('Hot-reload', '热重载')}
            </button>
          ` : null}
          ${canDelete ? html`
            <button type="button" class="ghost tiny danger" disabled=${writePending} onClick=${() => setDeleting(inst)} title=${t('Delete instance', '删除实例')}>
              <${Icon} name="trash" /><span class="visually-hidden">${t('Delete', '删除')}</span>
            </button>
          ` : null}
        </div>
        ${inst.error ? html`<div class="note error small">${(setupHint(inst.appId, inst.error)) || inst.error}</div>` : null}
        ${inst.description ? html`<p class="app-description">${inst.description}</p>` : null}
      </article>`;
    })}
  </div>` : html`<${EmptyState} icon=${html`<${Icon} name="apps" />`}
    title=${t('No app instances match', '没有匹配的应用实例')}
    action=${html`<div class="row wrap apps-empty-actions">
      ${(needle || category !== 'all') && html`<button onClick=${clearFilters}>${t('Clear filters', '清除筛选')}</button>`}
      <a class="button primary" href="#/apps/catalog">${t('Browse marketplace', '浏览应用市场')}</a>
    </div>`} />`;
}
