import { CHATGPT } from '../../setup-models.js';
import { CREDENTIAL_ENV_RE, trimCredentialName } from '../../credential-target.js';
import { Icon } from '../../icons.js';
import { api, Badge, confirmAction, html, t, toast, useEffect, useOperation, useRef, useState } from '../../lib.js';

const { BotChecks } = await import('../../bot-checks.js' + new URL(import.meta.url).search);

const TELEGRAM_TOKEN_RE = /^[0-9]+:[A-Za-z0-9_-]+$/;

function secretPlaceholder(envName, tokenFormat) {
  if (tokenFormat === 'id-token') return t('e.g. 123456789:AAH… (from @BotFather)', '例如 123456789:AAH…（从 @BotFather 获取）');
  if (envName === 'QQ_BOT_SECRET') return t('Paste QQ Bot AppSecret…', '粘贴 QQ 机器人 AppSecret…');
  if (envName === 'DISCORD_BOT_TOKEN') return t('Paste Discord Bot Token…', '粘贴 Discord Bot Token…');
  return t('Paste secret value…', '粘贴密钥…');
}

export function credentialHint(target, tokenEnv) {
  if (target.legacySettingsOnly) return t(
    'This version uses settings.apiKeyEnv. Upgrade to use tokenEnv.',
    '当前版本只读 settings.apiKeyEnv，升级后才使用顶层名称。',
  );
  const trimmed = trimCredentialName(tokenEnv);
  if (trimmed && target.effective && trimmed !== target.effective) {
    return t(`App settings take priority. Saving the key updates ${target.effective}.`, `应用设置优先，保存密钥时将写入 ${target.effective}。`);
  }
  return '';
}

export function hasCredentialFields({ traits, manifest, target, instance }) {
  return Boolean(
    traits?.account
    || instance?.tokenEnv
    || instance?.rawTokenEnv
    || manifest?.traits?.credential
    || target?.field
    || target?.fallback
    || Object.values(manifest?.configSchema?.properties ?? {}).some(p => p?.credential),
  );
}

export function applySecretSaveSideEffects({ saved, meta, onSecretSaved, effectiveTokenEnv, error, setError, accountTrait, accountId, setAccountId }) {
  onSecretSaved?.(saved);
  if (error && meta?.name === effectiveTokenEnv) setError('');
  if (accountTrait?.platform === 'telegram' && !accountId.trim() && meta?.name === effectiveTokenEnv && typeof meta?.value === 'string') {
    const match = /^([1-9][0-9]{0,19}):/.exec(meta.value.trim());
    if (match?.[1]) setAccountId(match[1]);
  }
}

export function MissingCredentialGuard({ envName, onEnterSecret, onSwitchToDraft }) {
  return html`<div class="note warn app-cred-guard" role="alert">
    <div>${t(
      `Enter ${envName} to enable this instance, or save a disabled draft.`,
      `启用前请填写 ${envName}，也可先保存为停用草稿。`,
    )}</div>
    <div class="row wrap app-row-compact app-credential-actions">
      <button type="button" class="primary tiny" onClick=${onEnterSecret}>
        <${Icon} name="key" />${t(`Enter ${envName}`, `填写 ${envName}`)}
      </button>
      <button type="button" class="ghost tiny" onClick=${onSwitchToDraft}>
        ${t('Switch to disabled draft', '改为停用草稿')}
      </button>
    </div>
  </div>`;
}

export function InstanceAccountField({ id, label, accountTrait, accountId, setAccountId, accountError, accountGuide, onClearError }) {
  if (!accountTrait) return null;
  const required = accountTrait.required !== false;
  return html`<div class="field">
    <div class="field-label">
      <label for=${id}>${label} (${accountTrait.platform})${required ? html` <span class="error">*</span>` : ''}</label>
      <${Badge}>${required ? t('required', '必填') : t('optional', '可选')}<//>
    </div>
    <input id=${id} class=${`mono ${accountError ? 'invalid' : ''}`} spellcheck="false" value=${accountId}
      placeholder=${accountGuide.placeholder}
      onInput=${event => { setAccountId(event.currentTarget.value); onClearError?.(); }} />
    ${accountError
      ? html`<div class="field-help warn">${accountError}</div>`
      : html`<div class="field-help">${accountGuide.help}</div>`}
  </div>`;
}

export function InstanceCredentialField({
  id,
  idPrefix,
  tokenEnv,
  setTokenEnv,
  target,
  hint,
  showDefaultBadge = false,
  tokenFormat = '',
  required = false,
  openTrigger = 0,
  secretCtx,
  onSecretSaved,
  draft,
}) {
  const effectiveTokenEnv = target.effective;
  return html`<div class="field">
    <div class="field-label">
      <label for=${id}>${t('Credential env var (tokenEnv)', '凭据环境变量名（tokenEnv）')}</label>
      ${showDefaultBadge && !trimCredentialName(tokenEnv) && target.fallback ? html`<${Badge}>${t('default', '默认')}<//>` : null}
    </div>
    <input id=${id} class="mono" list="apps-secret-names" spellcheck="false" value=${tokenEnv}
      readOnly=${target.legacySettingsOnly} placeholder=${target.fallback || 'APP_TOKEN'}
      onInput=${event => { draft?.account.clearAuto(); setTokenEnv(event.currentTarget.value); }} />
    ${hint ? html`<div class="field-help warn">${hint}</div>` : null}
    ${effectiveTokenEnv ? html`<${InlineSecretControl}
      key=${target.key}
      envName=${effectiveTokenEnv}
      draft=${['discord', 'telegram'].includes(draft?.platform) ? draft : null}
      secretCtx=${{ ...secretCtx, onSecretSaved: onSecretSaved ?? secretCtx?.onSecretSaved }}
      tokenFormat=${tokenFormat}
      required=${required}
      openTrigger=${openTrigger}
      idPrefix=${idPrefix} />` : null}
    <div class="field-help">${t('Only the name goes in config.json. Save the value separately.', 'config.json 只记录凭据名称，密钥值需单独保存。')}</div>
  </div>`;
}

export function StartupPolicyField({ id, essentialMode, setEssentialMode, defaultEssential, showHelp = false }) {
  return html`<div class="field">
    <div class="field-label"><label for=${id}>${t('Startup policy', '启动策略')}</label></div>
    <select id=${id} value=${essentialMode} onChange=${event => setEssentialMode(event.currentTarget.value)}>
      <option value="default">${t(`Default (${defaultEssential ? 'essential' : 'isolated'})`, `默认（${defaultEssential ? '核心必需' : '故障隔离'}）`)}</option>
      <option value="true">${t('Essential (abort boot on failure)', '核心必需（启动失败则中止进程）')}</option>
      <option value="false">${t('Isolated (keep daemon running on failure)', '故障隔离（失败时服务继续运行）')}</option>
    </select>
    ${showHelp ? html`<div class="field-help">${t('Starting without an app’s tools can reset the working context.', '若启动时缺少此应用的工具，工作上下文可能重置。')}</div>` : null}
  </div>`;
}

/** Inline local credential setter backed by `PUT /api/secrets` (never echoes plaintext after save). */
export function InlineSecretControl({
  envName,
  secretCtx,
  draft,
  tokenFormat = '',
  required = false,
  openTrigger = 0,
  idPrefix = 'secret',
}) {
  const secretMap = secretCtx?.secretMap;
  const secretRevision = secretCtx?.secretRevision ?? '';
  const onSecretSaved = secretCtx?.onSecretSaved;
  const onReloadSecrets = secretCtx?.onReloadSecrets;
  const trimmedName = trimCredentialName(envName);
  const validName = Boolean(trimmedName && trimmedName !== CHATGPT && CREDENTIAL_ENV_RE.test(trimmedName));
  const credInfo = validName ? secretMap?.get(trimmedName) : null;
  const isSet = Boolean(credInfo?.set);
  const users = [...new Set(credInfo?.usedBy ?? [])].join(', ');
  const isReadOnly = credInfo?.writable === false || credInfo?.source === 'environment';

  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [reveal, setReveal] = useState(false);
  const [err, setErr] = useState('');
  const [conflict, setConflict] = useState(false);
  const [busy, run] = useOperation();
  const inputRef = useRef(null);

  useEffect(() => {
    setValue('');
    setReveal(false);
    setErr('');
    setConflict(false);
  }, [trimmedName]);

  useEffect(() => {
    if (openTrigger > 0 && validName && !isReadOnly) {
      setOpen(true);
      setTimeout(() => inputRef.current?.focus?.(), 0);
    }
  }, [openTrigger, validName, isReadOnly]);

  if (!validName) return null;

  const saveSecret = () => run('save-secret', async () => {
    const trimmedVal = value.trim();
    if (!trimmedVal) {
      setErr(t('Enter a secret value first.', '请先输入密钥值。'));
      return;
    }
    if (tokenFormat === 'id-token' && !TELEGRAM_TOKEN_RE.test(trimmedVal)) {
      setErr(t(
        'Telegram bot token must use the "id:token" format (e.g. 123456789:AAH…).',
        'Telegram 机器人令牌须为 id:token 格式（例如 123456789:AAH…）。',
      ));
      return;
    }
    if (isSet && users && !await confirmAction(t(
      `Replacing ${trimmedName} affects all its users: ${users}.`,
      `更换 ${trimmedName} 将影响所有使用方：${users}。`,
    ), t('Replace secret', '更换密钥'), true)) return;
    setErr('');
    setConflict(false);
    try {
      const revision = secretRevision;
      if (!revision) {
        const latest = await api('/api/secrets');
        if (latest?.revision && Array.isArray(latest.entries)) onSecretSaved?.(latest);
        throw new Error(t('Review the latest credential status before saving.', '请核对最新凭据状态再保存。'));
      }
      const saved = await api('/api/secrets', {
        method: 'PUT',
        sensitive: Boolean(draft),
        timeout: 30_000,
        body: { name: trimmedName, value: trimmedVal, revision },
      });
      if (!saved?.revision || !Array.isArray(saved.entries)) {
        throw new Error(t('Check the saved credential before trying again.', '请核对凭据状态后再决定是否重试。'));
      }
      onSecretSaved?.(saved, { name: trimmedName, value: trimmedVal });
      setValue('');
      setReveal(false);
      setOpen(false);
      toast(t(`Saved ${trimmedName} locally.`, `已在本地保存凭据 ${trimmedName}。`), 'ok');
    } catch (error) {
      if (error.status === 409) {
        setConflict(true);
        setErr(t(
          'Credentials changed elsewhere. Load the latest status before saving.',
          '凭据已在别处修改，请先加载最新状态后再保存。',
        ));
      } else {
        setErr(error.message);
      }
    }
  });

  const reloadLatest = () => run('reload-secrets', async () => {
    setErr('');
    setConflict(false);
    try {
      const latest = await api('/api/secrets');
      if (latest?.revision && Array.isArray(latest.entries)) onSecretSaved?.(latest);
      await onReloadSecrets?.();
    } catch (error) {
      setErr(error.message);
    }
  });

  const inputId = `${idPrefix}-inline-secret-${trimmedName}`;

  return html`<div class="inline-secret-wrap" data-secret-env=${trimmedName}>
    <div class="row wrap small inline-secret-row">
      <code>${trimmedName}</code>
      ${isSet
        ? html`<${Badge} kind="ok">${t('Set', '已设置')}${credInfo?.source ? ` (${credInfo.source === 'environment' ? t('env', '环境变量') : t('file', '凭据文件')})` : ''}<//>
          ${credInfo?.value ? html`<span class="mono muted">${credInfo.value}</span>` : null}`
        : html`<${Badge} kind="warn">${t('Not set', '未设置')}<//>`}
      ${!isReadOnly ? html`<button type="button" class=${`${!isSet && required ? 'primary' : 'ghost'} tiny inline-secret-trigger`}
        disabled=${Boolean(busy)}
        onClick=${event => {
          event.stopPropagation();
          const nextOpen = !open;
          setOpen(nextOpen);
          setErr('');
          setConflict(false);
          if (nextOpen) setTimeout(() => inputRef.current?.focus?.(), 0);
        }}>
        <${Icon} name="key" />${open ? t('Hide input', '收起') : isSet ? t('Replace secret', '更换密钥') : t('Enter secret', '填写密钥')}
      </button>` : html`<span class="muted">${t('Managed by environment', '由外部环境变量托管')}</span>`}
      <a href="#/models/credentials" class="small">${t('Manage credentials ↗', '凭据管理 ↗')}</a>
    </div>
    ${open && !isReadOnly ? html`<div class="inline-secret-box">
      ${isSet && users ? html`<div class="small warn">${t(`Used by ${users}. Replacing this key affects every user.`, `用于 ${users}。更换将影响所有使用方。`)}</div>` : null}
      <div class="row wrap app-row-tight">
        <input ref=${inputRef} id=${inputId} type=${reveal ? 'text' : 'password'}
          class="mono inline-secret-input"
          autocomplete="off" spellcheck="false"
          aria-label=${t(`Secret value for ${trimmedName}`, `${trimmedName} 密钥值`)}
          placeholder=${secretPlaceholder(trimmedName, tokenFormat)}
          value=${value}
          disabled=${Boolean(busy)}
          onInput=${event => {
            draft?.account.clearAuto();
            setValue(event.currentTarget.value);
            if (err) setErr('');
          }}
          onKeyDown=${event => {
            if (event.key === 'Enter') {
              event.preventDefault();
              saveSecret();
            }
          }} />
        ${!draft && html`<button type="button" class="ghost tiny" disabled=${Boolean(busy)} onClick=${event => { event.stopPropagation(); setReveal(!reveal); }}>
          ${reveal ? t('Hide', '隐藏') : t('Show', '显示')}
        </button>`}
        <button type="button" class="primary tiny" disabled=${Boolean(busy) || !value.trim()} onClick=${event => { event.stopPropagation(); saveSecret(); }}>
          ${busy === 'save-secret' ? t('Saving…', '保存中…') : t('Save secret', '保存密钥')}
        </button>
        <button type="button" class="ghost tiny" disabled=${Boolean(busy)} onClick=${event => { event.stopPropagation(); draft?.account.clearAuto(); setOpen(false); setValue(''); setReveal(false); setErr(''); setConflict(false); }}>
          ${t('Cancel', '取消')}
        </button>
      </div>
      ${draft && html`<${BotChecks} draft=${draft} token=${value} disabled=${Boolean(busy)} paused=${secretCtx.paused} />`}
      ${tokenFormat === 'id-token' ? html`<div class="small muted">${t('Use <bot_id>:<token> from @BotFather. Saved in the local credential file and masked after saving.', '使用 @BotFather 提供的 <机器人数字ID>:<密钥>。存入本地凭据文件，保存后不显示完整密钥。')}</div>`
        : html`<div class="small muted">${t(`Stored as ${trimmedName} in the local credential file and masked in the panel.`, `以 ${trimmedName} 存入本地凭据文件，保存后不显示完整密钥。`)}</div>`}
      ${err ? html`<div class="row wrap small error app-row-compact" role="alert">
        <span>${err}</span>
        ${conflict ? html`<button type="button" class="ghost tiny" disabled=${Boolean(busy)} onClick=${event => { event.stopPropagation(); reloadLatest(); }}>${t('Load latest', '加载最新状态')}</button>` : null}
      </div>` : null}
    </div>` : null}
  </div>`;
}
