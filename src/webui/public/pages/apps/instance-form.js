import { forms, bundled } from '#app-management';
import { credentialTarget, requiresCredentialToEnable, trimCredentialName } from '../../credential-target.js';
import { useUnsavedChanges } from '../../navigation.js';
import { Icon } from '../../icons.js';
import {
  api, Badge, confirmAction, EmptyState, FieldLabel, html, Modal, Toggle, t, time, toast, useMemo, useOperation, useState,
} from '../../lib.js';
import { externalServiceHint, accountIdGuidance, categoryLabel, ParticipationLink } from './shared.js';
import { PermissionsModal } from './dialog.js';

// A failed module fetch is cached by URL. Retry the form's dependencies
// with the same fresh URL suffix as the dialog.
const retry = new URL(import.meta.url).search;
const [
  { useAccountDraft },
  { credentialHint, hasCredentialFields, applySecretSaveSideEffects, MissingCredentialGuard,
    InstanceAccountField, InstanceCredentialField, StartupPolicyField, InlineSecretControl },
  { useJsonValidation, SchemaFields },
] = await Promise.all([
  import('../../bot-checks.js' + retry),
  import('./account-fields.js' + retry),
  import('./schema.js' + retry),
]);

const INSTANCE_ID_RE = /^[a-z][a-z0-9_]{0,23}$/;

function suggestInstanceId(appId, takenSet, manifest) {
  const rawPrefix = manifest?.defaultInstancePrefix ?? bundled[appId]?.defaultInstancePrefix ?? appId.replace(/[^a-z0-9]/g, '_');
  const prefix = rawPrefix.replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 16) || 'app';
  const main = `${prefix}_main`;
  if (!takenSet.has(main) && INSTANCE_ID_RE.test(main) && !main.includes('__')) return main;
  for (let i = 2; i < 100; i++) {
    const candidate = `${prefix}_${i}`;
    if (!takenSet.has(candidate) && INSTANCE_ID_RE.test(candidate) && !candidate.includes('__')) return candidate;
  }
  return '';
}

function validateInstanceIdInput(id, takenSet) {
  if (!id) return t('Instance ID is required.', '请填写实例 ID。');
  if (id === 'all') return t('"all" is reserved.', '“all”为保留字，不能作为实例 ID。');
  if (id.includes('__')) return t('Instance ID cannot contain "__".', '实例 ID 不能包含双下划线“__”。');
  if (!INSTANCE_ID_RE.test(id)) return t('Use 1–24 lowercase letters, digits, or single underscores, starting with a letter.', '须以小写字母开头，1–24 位小写字母、数字或单下划线。');
  if (takenSet.has(id)) return t(`Instance "${id}" already exists.`, `实例“${id}”已存在。`);
  return '';
}

function validateAccountIdInput(accountId, accountTrait, enabled, guide) {
  if (!accountTrait) return '';
  const trimmed = (accountId ?? '').trim();
  if (!trimmed) {
    return enabled && accountTrait.required !== false
      ? t(`Account ID is required for platform "${accountTrait.platform}" when enabled.`, `启用时必须填写 ${accountTrait.platform} 平台账号 ID。`)
      : '';
  }
  if (accountTrait.accountIdPattern) {
    try {
      if (!new RegExp(accountTrait.accountIdPattern).test(trimmed)) {
        return guide.invalidError;
      }
    } catch { /* ignore invalid regex */ }
  }
  return '';
}

function formatPermissionSummary(permissions) {
  if (!permissions || typeof permissions !== 'object') return [];
  const items = [];
  if (Array.isArray(permissions.network)) {
    const text = permissions.network.length ? permissions.network.join(', ') : t('none', '无');
    items.push({ key: 'network', label: t('network', '网络'), value: text, strict: permissions.network.length === 0 });
  }
  if (typeof permissions.history === 'string') {
    const labelVal = permissions.history === 'none' ? t('none', '禁止') : permissions.history;
    items.push({ key: 'history', label: t('history', '历史'), value: labelVal, strict: permissions.history === 'none' });
  }
  if (Array.isArray(permissions.peerCapabilities)) {
    const text = permissions.peerCapabilities.length ? permissions.peerCapabilities.join(', ') : t('none', '无');
    items.push({ key: 'peers', label: t('peers', '跨应用'), value: text, strict: permissions.peerCapabilities.length === 0 });
  }
  if (Array.isArray(permissions.credentials)) {
    const text = permissions.credentials.length ? permissions.credentials.join(', ') : t('self only', '仅自身');
    items.push({ key: 'credentials', label: t('creds', '凭据'), value: text, strict: permissions.credentials.length === 0 });
  }
  return items;
}

/** Compact scannable Capabilities (`provides` / `requires`) & Permissions audit strip (static manifest metadata). */
function CapabilityPermissionBadges({ provides = [], requires = [], permissions = null, compact = false }) {
  const permItems = formatPermissionSummary(permissions);
  if (!provides.length && !requires.length && !permItems.length) return null;

  return html`<div class=${`app-audit-strip ${compact ? 'is-compact' : ''}`}>
    ${provides.length ? html`<div class="app-audit-row">
      <span class="app-audit-label">${t('Provides', '提供能力')}</span>
      <div class="app-audit-chips">
        ${provides.map(cap => html`<span key=${cap} class="os-chip provide mono" title=${cap}>${cap}</span>`)}
      </div>
    </div>` : null}
    ${requires.length ? html`<div class="app-audit-row">
      <span class="app-audit-label">${t('Requires', '依赖能力')}</span>
      <div class="app-audit-chips">
        ${requires.map(cap => html`<span key=${cap} class="os-chip require mono" title=${cap}>${cap}</span>`)}
      </div>
    </div>` : null}
    ${permItems.length ? html`<div class="app-audit-row">
      <span class="app-audit-label">${t('Permissions', '权限边界')}</span>
      <div class="app-audit-chips">
        ${permItems.map(item => html`<span key=${item.key} class=${`os-chip perm ${item.strict ? 'perm-strict' : ''}`} title=${`${item.label}: ${item.value}`}>
          <strong>${item.label}:</strong> ${item.value}
        </span>`)}
      </div>
    </div>` : null}
  </div>`;
}

/** Edit settings modal for any configured or auto-enabled App Instance. */
export function InstanceEditorModal({
  instance,
  initialEnabled,
  template,
  secretCtx,
  configHash: initialHash,
  initialError = '',
  onClose,
  onSaved,
  onPermissionsSaved,
}) {
  const secretMap = secretCtx?.secretMap;
  const [configHash, setConfigHash] = useState(initialHash);
  const [tools, setTools] = useState(instance.tools);
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const traits = template?.traits ?? instance.traits ?? {};
  const manifest = template?.manifest;
  const [enabled, setEnabled] = useState(initialEnabled !== undefined ? Boolean(initialEnabled) : Boolean(instance.enabled));
  const account = useAccountDraft(instance.accountId ?? '');
  const { accountId, setAccountId } = account;
  const [tokenEnv, setTokenEnv] = useState(instance.rawTokenEnv ?? '');
  const [essentialMode, setEssentialMode] = useState(
    instance.essentialOverride === null || instance.essentialOverride === undefined
      ? 'default'
      : instance.essentialOverride ? 'true' : 'false',
  );
  const validation = useJsonValidation();
  const [settings, setSettings] = useState(() => structuredClone(instance.rawSettings ?? {}));
  const [secretOpenTrigger, setSecretOpenTrigger] = useState(0);
  const [operation, perform] = useOperation();
  const saving = Boolean(operation);
  const [error, setError] = useState(initialError);
  const dirty = validation.invalid || enabled !== Boolean(instance.enabled) || accountId !== (instance.accountId ?? '')
    || tokenEnv !== (instance.rawTokenEnv ?? '') || essentialMode !== String(instance.essentialOverride ?? 'default')
    || JSON.stringify(settings) !== JSON.stringify(instance.rawSettings ?? {});
  useUnsavedChanges(dirty);
  const dismiss = async () => {
    if (!dirty || await confirmAction(t('Discard unsaved settings?', '放弃未保存的设置？'), t('Discard', '放弃'), true)) onClose();
  };

  const accountGuide = accountIdGuidance(traits.account, manifest?.management);
  const accountError = validateAccountIdInput(accountId, traits.account, enabled, accountGuide);
  const target = credentialTarget(instance.appId, manifest, tokenEnv, settings, template?.providerTokenEnvs);
  const { effective: effectiveTokenEnv } = target;
  const hint = credentialHint(target, tokenEnv);
  const credInfo = effectiveTokenEnv ? secretMap?.get(effectiveTokenEnv) : null;
  const effectiveCredSet = Boolean(credInfo?.set ?? (secretMap?.size === 0 && instance.tokenEnv === effectiveTokenEnv && instance.tokenStatus?.set));
  const effectiveEssential = essentialMode === 'default' ? Boolean(traits.essential) : essentialMode === 'true';
  const needsRequiredCred = requiresCredentialToEnable({ traits, manifest, appId: instance.appId, effectiveEssential, effectiveTokenEnv, policy: template?.tokenPolicy });
  const missingRequiredCred = Boolean(needsRequiredCred && !effectiveCredSet);
  const showTokenEnv = hasCredentialFields({ traits, manifest, target, instance });
  const extServiceHint = externalServiceHint(instance.appId, instance.category, manifest?.management);

  const handleSecretSaved = (saved, meta) => applySecretSaveSideEffects({
    saved, meta, onSecretSaved: secretCtx?.onSecretSaved, effectiveTokenEnv, error, setError, accountTrait: traits.account, accountId, setAccountId,
  });

  const save = () => perform('save', async () => {
    if (validation.invalid) return;
    if (accountError) { setError(accountError); return; }
    if (enabled && missingRequiredCred) {
      setError(t(
        `Set ${effectiveTokenEnv} first to enable this instance, or turn off "Enabled" to save as a disabled draft.`,
        `需先填入密钥 ${effectiveTokenEnv} 才能启用，或关闭「启用实例」先保存为停用草稿。`,
      ));
      return;
    }
    setError('');
    try {
      const payload = {
        enabled,
        essential: essentialMode === 'default' ? null : essentialMode === 'true',
        ...(traits.account ? { accountId: accountId.trim() || null } : {}),
        ...(showTokenEnv ? { tokenEnv: trimCredentialName(tokenEnv) || null } : {}),
        settings,
        hash: configHash,
      };
      const result = await api(`/api/apps/instances/${encodeURIComponent(instance.instanceId)}`, {
        method: 'PUT', timeout: 30_000,
        body: payload,
      });
      const savedDisabledDraft = !enabled && !instance.enabled;
      toast(
        savedDisabledDraft
          ? t(`Saved ${instance.instanceId} as a disabled draft.`, `已保存停用草稿 ${instance.instanceId}。`)
          : result.restartRequired
            ? t(`Saved ${instance.instanceId}. Restart the daemon to apply changes.`, `已保存 ${instance.instanceId}，重启常驻进程后生效。`)
            : t(`Saved ${instance.instanceId}. Click Hot-reload to apply now.`, `已保存 ${instance.instanceId}，可点击热重载立即生效。`),
        'ok',
      );
      await onSaved();
      onClose();
    } catch (err) {
      setError(err.message);
    }
  });

  return html`<${Modal} class="app-instance" wide busy=${saving}
    title=${`${instance.name} · ${instance.instanceId}`}
    onClose=${dismiss}
    footer=${html`
      ${instance.hasCatalog ? html`<button class="ghost" disabled=${saving} onClick=${() => setPermissionsOpen(true)}><${Icon} name="shield" />${t('Tool permissions…', '接口权限…')}</button>` : null}
      <span class="spacer"></span>
      <button class="ghost" disabled=${saving} onClick=${dismiss}>${t('Cancel', '取消')}</button>
      <button class="primary" disabled=${saving || validation.invalid || Boolean(accountError) || (enabled && missingRequiredCred)} onClick=${save}>
        ${saving ? t('Saving…', '保存中…') : !enabled && !instance.enabled ? t('Save draft', '保存草稿') : t('Save settings', '保存设置')}
      </button>
    `}>
    <div class="row wrap small">
      <${Badge} kind=${instance.origin === 'builtin' ? 'info' : 'accent'}>${instance.origin === 'builtin' ? t('Built-in', '内置') : t('External', '外部')}<//>
      <${Badge}>${categoryLabel(instance.category)}<//>
      <${Badge} kind=${instance.reloadMode === 'hot' ? 'ok' : 'warn'}>${instance.reloadMode === 'hot' ? t('Hot-reload', '可热重载') : t('Restart required', '需重启生效')}<//>
      ${instance.essential ? html`<${Badge} kind="info">${t('Essential', '核心')}<//>` : null}
      ${extServiceHint ? html`<${Badge} kind="warn" title=${extServiceHint}>${t('External service', '需外置服务')}<//>` : null}
      <span class="mono muted">${t('App:', '应用模板:')} ${instance.appId}</span>
      ${instance.loadedAt ? html`<span class="muted">· ${t('Loaded ', '加载于 ')}${time(instance.loadedAt, false)}</span>` : null}
    </div>
    ${manifest?.description ? html`<p class="muted small">${manifest.description}</p>` : null}
    ${instance.category === 'chat' && html`<div class="row wrap small">
      <${ParticipationLink} app=${instance} instanceId=${instance.instanceId} />
      ${t('Set group rules before inviting this account. Save any account changes first.', '邀请此账号入群前，可先设置参与方式。若修改了账号，请先保存。')}
    </div>`}
    ${extServiceHint ? html`<p class="note info small">${extServiceHint}</p>` : null}
    <${CapabilityPermissionBadges} compact provides=${instance.provides ?? template?.provides ?? manifest?.provides} requires=${instance.requires ?? template?.requires ?? manifest?.requires} permissions=${instance.permissions ?? template?.permissions ?? manifest?.permissions} />
    ${error ? html`<p class="note error">${error}</p>` : null}
    ${enabled && missingRequiredCred ? html`<${MissingCredentialGuard}
      envName=${effectiveTokenEnv}
      onEnterSecret=${() => setSecretOpenTrigger(n => n + 1)}
      onSwitchToDraft=${() => { setEnabled(false); setError(''); }} />` : null}

    <div class="fields">
      <div class="field field-bool">
        <div class="field-label"><${FieldLabel} id="edit-enabled" toggle>${t('Enabled', '启用实例')}<//></div>
        <div class="field-control"><${Toggle} id="edit-enabled" value=${enabled} onChange=${next => { setEnabled(next); setError(''); }} /></div>
        <div class="field-help">${t('Disabled instances keep their settings and historical data without exposing tools.', '停用后保留配置与历史数据，不再提供工具或接收推送。')}</div>
      </div>

      <${InstanceAccountField}
        id="edit-account"
        label=${t('Platform account ID', '平台账号 ID')}
        accountTrait=${traits.account}
        accountId=${accountId}
        setAccountId=${setAccountId}
        accountError=${accountError}
        accountGuide=${accountGuide}
        onClearError=${() => setError('')} />

      ${showTokenEnv ? html`<${InstanceCredentialField}
        id="edit-token-env"
        draft=${{ platform: instance.appId, help: manifest?.management?.account, instanceId: instance.instanceId, account, settings, enabled, essentialMode, configHash }}
        idPrefix=${`edit-${instance.instanceId}`}
        tokenEnv=${tokenEnv}
        setTokenEnv=${setTokenEnv}
        target=${target}
        hint=${hint}
        showDefaultBadge=${true}
        tokenFormat=${traits.account?.tokenFormat ?? ''}
        required=${needsRequiredCred}
        openTrigger=${secretOpenTrigger}
        secretCtx=${secretCtx}
        onSecretSaved=${handleSecretSaved} />` : null}

      <${StartupPolicyField}
        id="edit-essential"
        essentialMode=${essentialMode}
        setEssentialMode=${setEssentialMode}
        defaultEssential=${Boolean(traits.essential)}
        showHelp=${true} />
    </div>

    ${manifest?.configSchema ? html`
      <div class="app-modal-section">
        <h3>${t('App settings', '应用参数设置')}</h3>
        <${SchemaFields} validation=${validation} primaryCredential=${target.field} InlineSecretControl=${InlineSecretControl}
          fieldsZh=${manifest.management?.fieldsZh}
          schema=${manifest.configSchema}
          defaults=${manifest.defaults ?? {}}
          value=${settings}
          onChange=${setSettings}
          secretCtx=${secretCtx}
          prefix=${`edit-${instance.instanceId}`} />
      </div>
    ` : null}
  <//>
  ${permissionsOpen ? html`<${PermissionsModal}
    instance=${{ ...instance, tools }} configHash=${configHash}
    onClose=${() => setPermissionsOpen(false)}
    onSaved=${async (hash, savedTools) => {
      // Advance only to our own write receipt. Reloading unrelated versions
      // could let an older settings or credential draft overwrite a newer one.
      if (hash) setConfigHash(hash);
      setTools(savedTools);
      await onPermissionsSaved();
    }} />` : null}`;
}

/** "+ Add Instance" wizard modal for instantiating any `multiInstance: true` App template. */
export function AddInstanceModal({
  templates,
  takenIds,
  initialAppId,
  secretCtx,
  configHash: initialHash,
  onClose,
  onCreated,
  onScan,
}) {
  const secretMap = secretCtx?.secretMap;
  const [configHash] = useState(initialHash);
  const multiTemplates = useMemo(() => templates.filter(tpl => tpl.traits?.multiInstance), [templates]);
  const [selectedAppId, setSelectedAppId] = useState(() => initialAppId && multiTemplates.some(x => x.id === initialAppId) ? initialAppId : (multiTemplates[0]?.id ?? ''));
  const template = multiTemplates.find(tpl => tpl.id === selectedAppId) ?? multiTemplates[0];

  const [instanceId, setInstanceId] = useState(() => template ? suggestInstanceId(template.id, takenIds, template.manifest) : '');
  const [enabled, setEnabled] = useState(true);
  const account = useAccountDraft();
  const { accountId, setAccountId } = account;
  const [tokenEnv, setTokenEnv] = useState(() => template?.traits?.account?.defaultTokenEnv ?? '');
  const [essentialMode, setEssentialMode] = useState('default');
  const validation = useJsonValidation();
  const [settings, setSettings] = useState(() => structuredClone(template?.manifest?.defaults ?? {}));
  const [secretOpenTrigger, setSecretOpenTrigger] = useState(0);
  const [operation, perform] = useOperation();
  const saving = Boolean(operation);
  const [error, setError] = useState('');

  const pickTemplate = nextAppId => {
    if (nextAppId === selectedAppId) return;
    const next = multiTemplates.find(tpl => tpl.id === nextAppId);
    validation.clear();
    setSelectedAppId(nextAppId);
    setInstanceId(next ? suggestInstanceId(next.id, takenIds, next.manifest) : '');
    setAccountId('');
    setTokenEnv(next?.traits?.account?.defaultTokenEnv ?? '');
    setEssentialMode('default');
    setSettings(structuredClone(next?.manifest?.defaults ?? {}));
    setError('');
  };

  const idError = validateInstanceIdInput(instanceId.trim(), takenIds);
  const accountGuide = accountIdGuidance(template?.traits?.account, template?.manifest?.management);
  const accountError = validateAccountIdInput(accountId, template?.traits?.account, enabled, accountGuide);
  const target = credentialTarget(template?.id, template?.manifest, tokenEnv, settings, template?.providerTokenEnvs);
  const effectiveTokenEnv = target.effective;
  const hint = credentialHint(target, tokenEnv);
  const credInfo = effectiveTokenEnv ? secretMap?.get(effectiveTokenEnv) : null;
  const effectiveEssential = essentialMode === 'default' ? Boolean(template?.traits?.essential) : essentialMode === 'true';
  const needsRequiredCred = requiresCredentialToEnable({ traits: template?.traits, manifest: template?.manifest, appId: template?.id, effectiveEssential, effectiveTokenEnv, policy: template?.tokenPolicy });
  const missingRequiredCred = Boolean(needsRequiredCred && !credInfo?.set);
  const showTokenEnv = hasCredentialFields({ traits: template?.traits, manifest: template?.manifest, target });
  const extServiceHint = template ? externalServiceHint(template.id, template.category, template.manifest.management) : '';

  const handleSecretSaved = (saved, meta) => applySecretSaveSideEffects({
    saved, meta, onSecretSaved: secretCtx?.onSecretSaved, effectiveTokenEnv, error, setError, accountTrait: template?.traits?.account, accountId, setAccountId,
  });

  const submit = () => perform('save', async () => {
    if (validation.invalid || !template || idError || accountError) return;
    if (enabled && missingRequiredCred) {
      setError(t(
        `Set ${effectiveTokenEnv} first to enable this instance, or turn off "Enable immediately" to save as a disabled draft.`,
        `需先填入密钥 ${effectiveTokenEnv} 才能启用，或关闭「立即启用」先保存为停用草稿。`,
      ));
      return;
    }
    setError('');
    try {
      const payload = {
        instanceId: instanceId.trim(),
        app: template.id,
        enabled,
        ...(essentialMode !== 'default' ? { essential: essentialMode === 'true' } : {}),
        ...(template.traits?.account && accountId.trim() ? { accountId: accountId.trim() } : {}),
        ...(showTokenEnv && trimCredentialName(tokenEnv) ? { tokenEnv: trimCredentialName(tokenEnv) } : {}),
        ...(template.hasCatalog ? { tools: { allow: '*', deny: [] } } : {}),
        settings,
        hash: configHash,
      };
      const result = await api('/api/apps/instances', { method: 'POST', timeout: 30_000, body: payload });
      toast(
        !enabled
          ? t(`Saved ${payload.instanceId} as a disabled draft.`, `已保存停用草稿 ${payload.instanceId}。`)
          : result.restartRequired
            ? t(`Created ${payload.instanceId}. Restart the daemon to activate.`, `已创建实例 ${payload.instanceId}，重启常驻进程后生效。`)
            : t(`Created ${payload.instanceId}. Click Hot-reload to activate now.`, `已创建实例 ${payload.instanceId}，可点击热重载立即生效。`),
        'ok',
      );
      await onCreated();
      onClose();
    } catch (err) {
      setError(err.message);
    }
  });

  return html`<${Modal} class="app-instance" wide busy=${saving}
    title=${t('Add app instance', '添加应用实例')}
    onClose=${onClose}
    footer=${html`
      <button class="ghost" disabled=${saving} onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button class="primary" disabled=${saving || validation.invalid || !template || Boolean(idError) || Boolean(accountError) || (enabled && missingRequiredCred)} onClick=${submit}>
        ${saving ? t('Creating…', '创建中…') : !enabled ? t('Save as draft', '保存为草稿') : t('Create instance', '创建实例')}
      </button>
    `}>
    ${!multiTemplates.length ? html`<${EmptyState} compact title=${t('No multi-instance app templates available', '没有可用的多实例应用模板')}
      description=${t('Install an external app under appsDirectory or check built-in apps.', '请确认内置应用正常或在 appsDirectory 中安装外部应用。')} />` : html`
      <div>
        <div class="field-label app-picker-label"><label>${t('1. Choose an app template', '1. 选择应用模板')}</label></div>
        <div class="app-picker-grid">
          ${multiTemplates.map(tpl => {
            const tplExtHint = externalServiceHint(tpl.id, tpl.category, tpl.manifest.management);
            return html`
              <button key=${tpl.id} type="button"
                class=${`app-picker-tile ${tpl.id === template?.id ? 'selected' : ''}`}
                aria-pressed=${tpl.id === template?.id}
                onClick=${() => pickTemplate(tpl.id)}>
                <div class="row between wrap app-row-tight app-picker-heading">
                  <strong>${tpl.manifest.name ?? tpl.id}</strong>
                  <div class="row wrap app-tile-badges">
                    ${tplExtHint ? html`<${Badge} kind="warn" title=${tplExtHint}>${t('External service', '需外置服务')}<//>` : null}
                    <${Badge} kind=${tpl.origin === 'builtin' ? 'info' : 'accent'}>${tpl.origin === 'builtin' ? t('Built-in', '内置') : t('External', '外部')}<//>
                  </div>
                </div>
                <div class="row wrap small muted">
                  <span class="mono">${tpl.id}</span>
                  <span>· ${categoryLabel(tpl.category)}</span>
                  <span>· ${tpl.traits.reload === 'hot' ? t('Hot-reload', '热重载') : t('Restart', '需重启')}</span>
                </div>
                ${tpl.manifest.description ? html`<p class="small muted clamp app-picker-description">${tpl.manifest.description}</p>` : null}
              </button>
            `;
          })}
        </div>
      </div>

      ${template ? html`
        <div class="app-modal-section app-instance-identity">
          <h3>${t('2. Instance identity & credentials', '2. 实例标识与凭据')}</h3>
          ${forms[template.id]?.scan && html`<div class="row wrap scan-entry small">
            <button type="button" class="primary" disabled=${saving || Boolean(idError)}
              onClick=${() => onScan(template.id, instanceId.trim(), configHash)}>${t('Scan QR', '扫码接入')}</button>
            <span class="muted">${t('Use defaults, or configure manually below.', '扫码使用默认设置，也可在下方手动配置。')}</span>
          </div>`}
          ${template.category === 'chat' && html`<div class="row wrap small">
            <${ParticipationLink} app=${template} beforeCreate />
            ${t('You can set group rules before creating this instance.', '可以在创建实例之前设置群聊参与方式。')}
          </div>`}
          ${error ? html`<p class="note error">${error}</p>` : null}
          ${extServiceHint ? html`<p class="note warn"><strong>${t('External service required:', '需外置服务：')}</strong> ${extServiceHint}</p>` : null}
          ${enabled && missingRequiredCred ? html`<${MissingCredentialGuard}
            envName=${effectiveTokenEnv}
            onEnterSecret=${() => setSecretOpenTrigger(n => n + 1)}
            onSwitchToDraft=${() => { setEnabled(false); setError(''); }} />` : null}
          ${enabled ? html`<p class=${`note ${template.traits.reload === 'hot' ? 'info' : 'warn'}`}>
            ${template.traits.reload === 'hot'
              ? t('Hot-reload after saving to apply changes.', '保存后可热重载生效。')
              : t('Restart the daemon after saving to apply changes.', '保存后需重启常驻进程生效。')}
          </p>` : null}

          <div class="fields">
            <div class="field">
              <div class="field-label"><label for="add-instance-id">${t('Instance ID', '实例 ID')} <span class="error">*</span></label></div>
              <input id="add-instance-id" class=${`mono ${idError ? 'invalid' : ''}`} spellcheck="false"
                value=${instanceId} placeholder=${suggestInstanceId(template.id, takenIds, template.manifest)}
                onInput=${event => { setInstanceId(event.currentTarget.value.trim()); setError(''); }} />
              ${idError
                ? html`<div class="field-help warn">${idError}</div>`
                : html`<div class="field-help">${t('Tool name prefix. Use 1–24 lowercase letters, digits or single underscores, starting with a letter.', '用作工具名前缀。以小写字母开头，限 1–24 位小写字母、数字或单下划线。')}</div>`}
            </div>

            <div class="field field-bool">
              <div class="field-label"><${FieldLabel} id="add-enabled" toggle>${t('Enable immediately', '立即启用')}<//></div>
              <div class="field-control"><${Toggle} id="add-enabled" value=${enabled} onChange=${next => { setEnabled(next); setError(''); }} /></div>
            </div>

            <${InstanceAccountField}
              id="add-account-id"
              label=${t('Account ID', '平台账号 ID')}
              accountTrait=${template.traits.account}
              accountId=${accountId}
              setAccountId=${setAccountId}
              accountError=${accountError}
              accountGuide=${accountGuide}
              onClearError=${() => setError('')} />

            ${showTokenEnv ? html`<${InstanceCredentialField}
              id="add-token-env"
              draft=${{ platform: template.id, help: template.manifest.management?.account, instanceId, account, settings, enabled, essentialMode, configHash }}
              idPrefix=${`add-${template.id}`}
              tokenEnv=${tokenEnv}
              setTokenEnv=${setTokenEnv}
              target=${target}
              hint=${hint}
              tokenFormat=${template.traits.account?.tokenFormat ?? ''}
              required=${needsRequiredCred}
              openTrigger=${secretOpenTrigger}
              secretCtx=${secretCtx}
              onSecretSaved=${handleSecretSaved} />` : null}

            <${StartupPolicyField}
              id="add-essential"
              essentialMode=${essentialMode}
              setEssentialMode=${setEssentialMode}
              defaultEssential=${Boolean(template.traits.essential)} />
          </div>
        </div>

        ${template.manifest.configSchema ? html`
          <div class="app-modal-section">
            <h3>${t('3. Settings', '3. 应用参数设置')}</h3>
            <${SchemaFields} key=${template.id} validation=${validation} primaryCredential=${target.field} InlineSecretControl=${InlineSecretControl}
              fieldsZh=${template.manifest.management?.fieldsZh}
              schema=${template.manifest.configSchema}
              defaults=${template.manifest.defaults ?? {}}
              value=${settings}
              onChange=${setSettings}
              secretCtx=${secretCtx}
              prefix=${`add-${template.id}`} />
          </div>
        ` : null}
      ` : null}
    `}
  <//>`;
}
