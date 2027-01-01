import { api, html, t, useAsync, useEffect, useMemo, useState } from './lib.js';
import { Icon } from './icons.js';
import { DEEPSEEK_OAUTH } from './deepseek-session.js';
import { piCredential, piProvider, piProviders } from './pi-providers.js';
import { CHATGPT, SPECIAL_CUSTOM_PRESETS, validEndpoint } from './setup-models.js';
import { ModelIssue } from './model-feedback.js';

export const LOCAL_NO_AUTH = 'QIUYUE_LOCAL_NO_AUTH';
export const localServers = [
  { id: 'ollama', name: 'Ollama', provider: 'ollama-local', baseUrl: 'http://127.0.0.1:11434/v1', apiKeyEnv: 'OLLAMA_API_KEY' },
  { id: 'lmstudio', name: 'LM Studio', provider: 'lmstudio-local', baseUrl: 'http://127.0.0.1:1234/v1', apiKeyEnv: 'LMSTUDIO_API_KEY' },
  { id: 'other', name: 'vLLM / SGLang / Strata', provider: 'local-server', baseUrl: '', apiKeyEnv: 'LOCAL_SERVER_API_KEY' },
];

export function localBase(value) {
  if (!validEndpoint(value) || /[?#]/.test(value)) return '';
  const base = value.trim().replace(/\/+$/, '').replace(/\/v1\/models$/, '/v1');
  return new URL(base).pathname === '/' ? base + '/v1' : base;
}

export function useDiscovery(mode) {
  return useAsync(signal => mode ? api('/api/setup/local-probes', { signal }) : null, [mode]);
}

export function canUseEnvironment(discovery, providers, model, binding) {
  return (binding === 'missing' || binding === 'matched') && !model.api && !model.baseUrl && discovery.data?.env?.[model.apiKeyEnv] === true
    && providers?.some(entry => entry.id === model.provider && entry.apiKeyEnv === model.apiKeyEnv);
}

const deepSeekApi = 'https://api.deepseek.com';

function normalizedTarget({ provider, api, baseUrl }) {
  if (provider === 'deepseek' && api === undefined) {
    api = 'openai-completions';
    baseUrl ??= deepSeekApi;
  }
  return { provider, api, baseUrl: baseUrl ? new URL(baseUrl).href.replace(/\/+$/, '') : '' };
}

// Mirror ProviderProfiles.uniqueBinding. Aliases can share a fully specified
// destination, but cannot establish a new provider or merge implicit catalogs.
export function credentialBinding(targets, model) {
  const references = targets.filter(target => target.apiKeyEnv === model.apiKeyEnv);
  if (!references.length) return 'missing';
  try {
    const [first, ...rest] = references.map(normalizedTarget);
    if (rest.some(item => item.baseUrl !== first.baseUrl || item.api !== first.api
      || ((!first.api || !first.baseUrl) && item.provider !== first.provider))) return 'conflict';
    const selected = normalizedTarget(model);
    return selected.baseUrl === first.baseUrl && selected.api === first.api
      && references.some(item => item.provider === selected.provider) ? 'matched' : 'mismatch';
  } catch { return 'mismatch'; }
}

export const bindingConflict = () => t('This key has conflicting endpoints. Remove the conflict or use a separate key.',
  '此密钥绑定了多个接口，请清理冲突绑定或换用独立密钥。');

export function sameCredentialTarget(saved, model) {
  return Boolean(saved && model.provider && model.apiKeyEnv && credentialBinding(
    [{ provider: 'openai', apiKeyEnv: 'MODEL_API_KEY', ...saved }], model) === 'matched');
}

export function savedModelTargets(raw, profiles) {
  const roles = [raw?.model, raw?.review?.model, raw?.compaction?.model].filter(Boolean);
  return [
    ...roles.map(model => ({ provider: 'openai', apiKeyEnv: 'MODEL_API_KEY', ...model })),
    ...profiles.map(profile => ({ ...profile, provider: profile.name })),
  ];
}

// Checking a model and querying a wallet have different destinations. Never
// infer permission for the fixed wallet endpoint from an editable draft.
export function walletTarget(model, targets, entries) {
  const { apiKeyEnv, provider } = model;
  if (provider !== 'deepseek' || [LOCAL_NO_AUTH, CHATGPT, DEEPSEEK_OAUTH, 'QIUYUE_DSH_GRANT'].includes(apiKeyEnv)) return null;
  if (piCredential(apiKeyEnv) || !entries?.some(item => item.name === apiKeyEnv && item.set)) return null;
  if (credentialBinding(targets, model) !== 'matched') return null;
  const { api, baseUrl } = normalizedTarget(model);
  if (api !== 'openai-completions' || (baseUrl !== deepSeekApi && baseUrl !== deepSeekApi + '/v1')) return null;
  return { apiKeyEnv, provider, api, ...(model.baseUrl && { baseUrl: model.baseUrl }) };
}

// Automatic lookups never borrow a saved key. Keyed lookups remain explicit.
export function useLocalModels(enabled, discovery, value, provider, configHash, secretRevision, review) {
  const baseUrl = enabled && !review.blocked ? localBase(value) : '';
  const fixed = baseUrl && localServers.some(server => server.baseUrl === baseUrl);
  const probe = fixed && discovery.data?.probes?.find(entry => entry.baseUrl === baseUrl);
  const [result, setResult] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const target = useMemo(() => ({ baseUrl, provider }), [baseUrl, provider, refresh, configHash, secretRevision, review.version]);
  useEffect(() => {
    if (!baseUrl || fixed) return;
    const request = new AbortController();
    const timer = setTimeout(async () => {
      const profile = { id: 'local', name: provider, baseUrl, api: 'openai-completions', apiKeyEnv: LOCAL_NO_AUTH };
      try {
        const data = await api('/api/providers/models', {
          method: 'POST', body: { provider: profile, providerId: provider, configHash, secretRevision }, signal: request.signal, timeout: 10_000,
        });
        if (!request.signal.aborted) setResult({ target, models: data.models });
      } catch (error) {
        if (!request.signal.aborted && !review.reject(error)) setResult({ target, error });
      }
    }, 450);
    return () => { clearTimeout(timer); request.abort(); };
  }, [target, fixed]);
  const current = result?.target === target ? result : null;
  return {
    models: probe?.models ?? current?.models ?? [],
    loading: baseUrl && !fixed && !current,
    error: current?.error,
    reload: () => fixed ? discovery.reload() : setRefresh(n => n + 1),
  };
}

export function LocalServers({ discovery, baseUrl, onSelect, keyed, onKeyed, list, disabled, onFix }) {
  const active = localServers.find(server => server.baseUrl === localBase(baseUrl)) ?? localServers[2];
  return html`<div class="local-servers">
    <div class="row between wrap small">
      <span>${t('On the computer running Qiuyue OS', '探测运行秋月 OS 的电脑')}</span>
      <button class="link small" type="button" disabled=${disabled || discovery.loading} onClick=${discovery.reload}>
        ${discovery.loading ? t('Scanning…', '探测中…') : t('Rescan', '重新探测')}</button>
    </div>
    <div class="server-options">${localServers.map(server => {
      const found = discovery.data?.probes?.find(item => item.id === server.id);
      return html`<button type="button" key=${server.id} disabled=${disabled} aria-pressed=${active === server}
        onClick=${() => active !== server && onSelect(server)}>
        <strong>${server.name}</strong>
        <small>${server.baseUrl ? new URL(server.baseUrl).port + ' · ' + (discovery.loading ? '…' : found?.reachable
          ? t(`${found.models.length} ${found.models.length === 1 ? 'model' : 'models'}`, `${found.models.length} 个模型`) : t('Not detected', '未发现'))
          : t('Other address', '其他地址')}</small>
      </button>`;
    })}</div>
    <label class="check small"><input type="checkbox" checked=${keyed} disabled=${disabled}
      onChange=${event => onKeyed(event.currentTarget.checked)} />${t('This server needs an API key', '此服务需要密钥')}</label>
    ${!keyed && active.id === 'other' && localBase(baseUrl) ? html`<div class="small" role="status">
      ${list.loading ? t('Loading models…', '正在获取模型…')
        : list.error?.category ? html`<${ModelIssue} issue=${list.error} onFix=${onFix} />`
          : list.error ? t('Could not load models. Check the address.', '未能获取模型，请检查地址。')
            : list.models.length ? t(`${list.models.length} ${list.models.length === 1 ? 'model' : 'models'} available`, `有 ${list.models.length} 个可选模型`)
              : t('Empty list. Enter a model ID below.', '列表为空，可在下方填写模型 ID。')}
    </div>` : null}
  </div>`;
}

function moveChoice(event) {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
  const buttons = [...event.currentTarget.querySelectorAll('button:enabled')];
  const index = buttons.indexOf(event.target);
  if (index < 0) return;
  event.preventDefault();
  const step = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
  const next = buttons[(index + step + buttons.length) % buttons.length];
  next.focus();
  next.click();
}

// The editor can restore a previous endpoint draft when the parent is picked.
// Selecting the manual form in the second row is always explicit.
export function ModelChoices({ id, source, onSelect, disabled, available, children }) {
  const connection = source === 'deepseek' || source === 'plan' || piProvider(source) ? source : 'endpoints';
  const open = connection === 'endpoints';
  const routesId = id + '-routes';
  const select = value => () => {
    if (value !== connection && value !== source) onSelect(value);
  };
  return html`
    <div class="model-choices" role="group" aria-label=${t('How to connect', '连接方式')} onKeyDown=${moveChoice}>
      <button type="button" value="deepseek" disabled=${disabled || !available} aria-pressed=${source === 'deepseek'} onClick=${select('deepseek')}>
        ${t('Sign in with DeepSeek', 'DeepSeek 登录')}</button>
      <button type="button" value="plan" disabled=${disabled} aria-pressed=${source === 'plan'} onClick=${select('plan')}>
        ${t('Sign in with ChatGPT', 'ChatGPT 登录')}</button>
      ${piProviders.map(({ provider, label }) => html`
        <button key=${provider} type="button" value=${provider} disabled=${disabled} aria-pressed=${source === provider} onClick=${select(provider)}>
          ${t(`Sign in with ${label}`, `${label} 登录`)}</button>`)}
      <button type="button" value="endpoints" disabled=${disabled} aria-pressed=${open} aria-expanded=${open} aria-controls=${routesId}
        onClick=${select('endpoints')}>${t('Custom endpoint', '自定义接口')}</button>
    </div>
    <div id=${routesId} class="model-routes" hidden=${!open}>
      <div class="endpoint-choices" role="group" aria-label=${t('Endpoint type', '接口类型')} onKeyDown=${moveChoice}>
        <button type="button" value="catalog" disabled=${disabled} aria-pressed=${source === 'catalog'} onClick=${select('catalog')}>
          <${Icon} name="social" />${t('Online services', '其他在线服务')}
        </button>
        ${SPECIAL_CUSTOM_PRESETS.map(item => html`
          <button key=${item.id} type="button" value=${item.id} disabled=${disabled}
            aria-pressed=${source === item.id} onClick=${select(item.id)}>
            <${Icon} name=${item.id === 'local' ? 'database' : 'sliders'} />${t(item.labelEn, item.labelZh)}
          </button>`)}
      </div>
      ${children}
    </div>`;
}

export function ModelGuide() {
  return html`<details class="model-guide small">
    <summary>${t('How to choose', '怎么选')}</summary>
    <dl>
      <dt>${t('Economy', '省钱')}</dt><dd>${t('Try DeepSeek Flash for frequent chats.', '日常聊天量大，先试 DeepSeek Flash。')}</dd>
      <dt>${t('Balanced', '均衡')}</dt><dd>${t('Start with a model in your current plan and check response time.', '已有订阅可先用套餐内模型，试试回复速度。')}</dd>
      <dt>${t('High quality', '高质量')}</dt><dd>${t('Compare stronger vision models on the same photo and conversation.', '用同一张照片和一段对话，对比高阶视觉模型的回答。')}</dd>
    </dl>
  </details>`;
}
