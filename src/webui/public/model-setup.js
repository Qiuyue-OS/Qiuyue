import { api, html, t, useAsync, useEffect, useMemo, useState } from './lib.js';
import { validEndpoint } from './setup-models.js';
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

export function canUseEnvironment(discovery, providers, model) {
  return !model.api && !model.baseUrl && discovery.data?.env?.[model.apiKeyEnv] === true
    && providers?.some(entry => entry.id === model.provider && entry.apiKeyEnv === model.apiKeyEnv);
}

// A credential belongs to a route, not to a model ID or a provider name alone.
// Match persisted routes in the same way as the server, including URL paths.
export function sameCredentialTarget(saved, model) {
  if (!saved) return false;
  const explicit = value => value.provider === 'deepseek' && !value.api && !value.baseUrl
    ? { ...value, api: 'openai-completions', baseUrl: 'https://api.deepseek.com' } : value;
  saved = explicit(saved);
  model = explicit(model);
  if (!model.apiKeyEnv || !model.provider
    || (saved.provider ?? 'openai') !== model.provider
    || (saved.apiKeyEnv ?? 'MODEL_API_KEY') !== model.apiKeyEnv
    || (saved.api || '') !== (model.api || '')) return false;
  if (!saved.baseUrl || !model.baseUrl) return !saved.baseUrl && !model.baseUrl;
  try {
    return new URL(saved.baseUrl).href.replace(/\/+$/, '') === new URL(model.baseUrl).href.replace(/\/+$/, '');
  } catch { return false; }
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
  if (provider !== 'deepseek' || !entries?.some(item => item.name === apiKeyEnv && item.set)) return null;
  const bound = targets.filter(target => target.apiKeyEnv === apiKeyEnv);
  if (!bound.some(target => sameCredentialTarget(target, model))) return null;
  const official = target => {
    if (!target.api && target.provider !== 'deepseek') return false;
    if (target.api && target.api !== 'openai-completions') return false;
    if (!target.baseUrl) return !target.api;
    try { return /^https:\/\/api\.deepseek\.com(?:\/v1)?$/.test(new URL(target.baseUrl).href.replace(/\/+$/, '')); }
    catch { return false; }
  };
  if (!official(model) || !bound.every(official)) return null;
  return { apiKeyEnv, provider, api: 'openai-completions', ...(model.baseUrl && { baseUrl: model.baseUrl }) };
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

export function ModelChoices({ deepseek, plan, onDeepSeek, onPlan, disabled, available }) {
  return html`<div class="plan-method model-choices" role="group" aria-label=${t('Quick setup', '快速设置')}>
    <button type="button" disabled=${disabled || !available} aria-pressed=${deepseek && !plan} onClick=${onDeepSeek}>
      ${t('DeepSeek official API', 'DeepSeek 官方 API')}</button>
    <button type="button" disabled=${disabled} aria-pressed=${plan} onClick=${() => !plan && onPlan()}>
      <img alt="" src="/app/chatgpt-logo-white.svg" />${t('Sign in with ChatGPT', '使用 ChatGPT 订阅登录')}</button>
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
