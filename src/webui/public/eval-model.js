import { Choice } from './choice.js';
import { PlanModels, PlanStatus } from './chatgpt.js';
import { useChatGPT } from './chatgpt-session.js';
import { PiPanel, usePiAccounts } from './pi-login.js';
import { piCredential, piForModel, piModel, piProviders } from './pi-providers.js';
import { deepSeekModel, isDeepSeekOAuth, useDeepSeek } from './deepseek-session.js';
import { credentialBinding, LOCAL_NO_AUTH, savedModelTargets } from './model-setup.js';
import { CHATGPT, isPlan, planModel } from './setup-models.js';
import { api, ConfigField, getPath, html, Loading, Modal, RevisionNotice, setPath, t, useAsync, useState } from './lib.js';

const levels = { off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' };
const levelLabel = level => level ? t(level, levels[level] ?? level) : t('Model default', '模型默认');
export const evalThinking = level => t(`Thinking · ${levelLabel(level)}`, `思考强度 · ${levelLabel(level)}`);

export function evalCredentialIssue(model, config, profiles, secrets) {
  if (isPlan(model) || isDeepSeekOAuth(model) || piForModel(model) || model.apiKeyEnv === LOCAL_NO_AUTH) return;
  if (credentialBinding(savedModelTargets(config, profiles), model) !== 'matched') {
    return t('Choose a saved provider with a matching credential.', '请选择已绑定匹配凭据的供应商。');
  }
  if (!secrets.entries.some(item => item.name === model.apiKeyEnv && item.set)) {
    return t(`Set ${model.apiKeyEnv} before evaluating.`, `请先设置凭据 ${model.apiKeyEnv}。`);
  }
}

function fromProfile({ name, api, apiKeyEnv, baseUrl, compat }) {
  return { provider: name, api, apiKeyEnv, baseUrl, compat, id: '', input: ['text', 'image'], contextWindow: 131072, maxTokens: 32768 };
}

function settingsIssue(model, selected, sampling) {
  const input = model.input ?? selected?.input;
  if (input && !input.includes('image')) {
    return t('Evaluation requires a model with image input.', '评测需要支持图片输入的模型。');
  }
  if (model.api && (!(model.contextWindow > 0) || !(model.maxTokens > 0) || model.maxTokens > model.contextWindow)) {
    return t('Set a positive output limit within the context window.', '最大输出必须为正数，且不能超过上下文窗口。');
  }
  if (model.maxRetries !== undefined && !(model.maxRetries >= 0 && model.maxRetries <= 10)) {
    return t('Retries must be between 0 and 10.', '重试次数须在 0 到 10 之间。');
  }
  if (sampling) {
    const { temperature, top_p } = model.samplingParams ?? {};
    if (temperature < 0 || top_p < 0 || top_p > 1) {
      return t('Temperature must be nonnegative and top_p must be between 0 and 1.', '温度不能为负数，top_p 须在 0 到 1 之间。');
    }
  }
}

// Listing a gateway can contact a remote service. Only do so on request, and
// discard both its options and any pending response when the source changes.
function EndpointModel({ model, onChange, configHash, secretRevision, review, disabled }) {
  const [requested, request] = useState(false);
  const list = useAsync(async signal => {
    if (!requested) return null;
    const { provider: name, api: format, apiKeyEnv, baseUrl } = model;
    try {
      const result = await api('/api/providers/models', { method: 'POST', signal, sensitive: true, timeout: 65_000,
        body: { provider: { id: 'eval', name, api: format, apiKeyEnv, baseUrl }, providerId: name, configHash, secretRevision } });
      return result.models;
    } catch (error) {
      if (!signal.aborted) review.reject(error);
      throw error;
    }
  }, [requested]);
  return html`<div class="field">
    <label for="eval-model-id">${t('Model ID', '模型 ID')}</label>
    <div class="row">
      <input id="eval-model-id" value=${model.id} spellcheck="false"
        placeholder=${t('Select or enter a model ID', '选择或输入模型 ID')} onInput=${event => onChange(event.currentTarget.value)} />
      ${list.data?.length ? html`<${Choice} mode="search" compact id="eval-endpoint-models" value=""
        aria-label=${t('Available models', '可用模型')} onChange=${event => onChange(event.currentTarget.value)}>
        <option value="" disabled>${t('Choose', '选择模型')}</option>
        ${list.data.map(id => html`<option key=${id} value=${id}>${id}</option>`)}
      <//>` : html`<button type="button" disabled=${disabled || requested && list.loading} onClick=${() => requested ? list.reload() : request(true)}>
        ${requested && list.loading ? t('Loading…', '获取中…') : t('List models', '获取列表')}
      </button>`}
    </div>
    ${list.error || list.data?.length === 0 ? html`<span class="field-help">${t('No models returned. Enter a model ID.', '未获取到模型，请输入模型 ID。')}</span>` : null}
  </div>`;
}

export function EvalModelDialog({ config, configHash, profiles, secrets, review, overview, role, override, onApply, onClose }) {
  const choices = [
    override && ['current', t('Current evaluation', '当前评测'), override],
    ['main', t('Primary', '主思考'), config.model],
    config.review?.model && ['review', t('Memory review', '记忆复盘'), config.review.model],
    config.compaction?.model && ['compaction', t('Compaction', '上下文压缩'), config.compaction.model],
    ['chatgpt', t('ChatGPT plan', 'ChatGPT 订阅'), { provider: 'openai', apiKeyEnv: CHATGPT, id: '' }],
    ['deepseek', t('DeepSeek sign-in', 'DeepSeek 登录'), deepSeekModel('')],
    ...piProviders.map(pi => [pi.provider, t(`${pi.label} plan`, `${pi.label} 订阅`), piModel(pi, '')]),
    ...profiles.filter(item => !isPlan(item) && !isDeepSeekOAuth(item) && !piCredential(item.apiKeyEnv)).map(item =>
      ['provider-' + item.id, t('Provider', '供应商') + ' · ' + item.name, fromProfile(item)]),
  ].filter(Boolean);
  const initial = override ? 'current' : role === 'review' && config.review?.model ? 'review' : 'main';
  const [source, setSource] = useState(initial);
  const [model, setModel] = useState(() => choices.find(([key]) => key === initial)[2]);
  const plan = isPlan(model);
  const deepSeek = isDeepSeekOAuth(model);
  const pi = piForModel(model);
  const piAccount = usePiAccounts(!review.blocked && pi).get(pi);
  const secretRevision = secrets.revision;
  const session = useChatGPT({ enabled: plan && !review.blocked, configHash, secretRevision, review, overview });
  const account = useDeepSeek({ enabled: deepSeek, configHash, secretRevision, review });
  const provider = pi || !plan && model.api ? null : model.provider;
  const catalog = useAsync(async signal => provider
    ? { provider, ...await api('/api/catalog?provider=' + encodeURIComponent(provider), { signal }) } : null, [provider]);
  const entries = catalog.data?.provider === provider ? catalog.data.models : undefined;
  const selected = entries?.find(entry => entry.id === model.id);
  const allowed = !model.api && selected?.supportedThinkingLevels;
  const sampling = !plan && !deepSeek && ['openai-completions', 'openai-responses'].includes(model.api ?? selected?.api);
  const issue = evalCredentialIssue(model, config, profiles, secrets);
  const available = pi ? piAccount?.available(model.id)
    : plan ? entries && session?.ready() && session.view.entries?.some(entry => entry.slug === model.id)
    : model.api || selected && (!deepSeek || account.ready());
  const checkAccount = plan ? session?.view.status && !session.ready()
    : deepSeek && (account.view.status || account.view.fault) && !account.ready();
  const error = issue || settingsIssue(model, selected, sampling);
  const chooseSource = event => {
    const key = event.currentTarget.value;
    setSource(key);
    setModel(choices.find(([id]) => id === key)[2]);
  };
  const changeId = id => {
    if (pi) return setModel(piModel(pi, id));
    if (plan) return setModel(planModel(id, entries, model));
    const next = { ...model, id };
    if (!model.api && !entries.find(item => item.id === id)?.supportedThinkingLevels?.includes(next.thinkingLevel)) delete next.thinkingLevel;
    setModel(next);
  };
  const canApply = !review.blocked && available && model.id?.trim() && !error;
  return html`<${Modal} title=${t('Evaluation model & settings', '评测模型与配置')} onClose=${onClose} class="eval-model-dialog"
    footer=${html`
      <button type="button" class="ghost" onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button type="button" class="primary" disabled=${!canApply}
        onClick=${() => onApply(pi ? piModel(pi, model.id) : { ...model, id: model.id.trim() })}>${t('Use for evaluation', '用于评测')}</button>`}>
    <p class="muted small">${t('These settings stay on this page and apply to both suites.', '仅在当前评测页生效，切换用例时保留选择。')}</p>
    <${RevisionNotice} review=${review} />
    <div class="field">
      <div class="row between wrap">
        <label for="eval-model-source">${t('Start from a configuration or provider', '选择配置或供应商')}</label>
        <a class="small" href="#/models/providers">${t('Manage providers', '管理供应商')}</a>
      </div>
      <${Choice} id="eval-model-source" mode="search" value=${source} onChange=${chooseSource}>
        ${choices.map(([key, label, item]) => html`<option key=${key} value=${key}>${label}${item.id ? ' · ' + item.provider + '/' + item.id : ''}</option>`)}
      <//>
      ${!pi && !plan && !deepSeek ? html`<div class="field-help">${model.baseUrl || model.provider} · ${model.apiKeyEnv === LOCAL_NO_AUTH ? t('No key needed', '无需密钥') : model.apiKeyEnv}</div>` : null}
    </div>
    ${pi ? html`<${PiPanel} account=${piAccount} id="eval-model-id" value=${model.id} onChange=${changeId} />`
      : plan ? html`<${PlanStatus} session=${session} />
      <${PlanModels} id="eval-model-id" session=${session} catalog=${entries} value=${model.id} onChange=${changeId} disabled=${!entries} />`
      : model.api ? html`<${EndpointModel} key=${source + ':' + review.version} model=${model} configHash=${configHash} secretRevision=${secretRevision}
          review=${review} disabled=${issue || review.blocked} onChange=${changeId} />`
      : html`<div class="field"><label for="eval-model-id">${t('Model', '模型')}</label>
        <${Choice} id="eval-model-id" mode="search" icon="models" value=${model.id} onChange=${event => changeId(event.currentTarget.value)}>
          <option value="" disabled>${t('Choose a model', '选择模型')}</option>
          ${entries?.map(item => html`<option key=${item.id} value=${item.id} disabled=${!item.input.includes('image')}>${item.id}${item.input.includes('image') ? '' : t(' (text only)', '（纯文本）')}</option>`)}
        <//></div>`}
    ${!pi && catalog.error ? html`<${Loading} state=${catalog} />` : null}
    ${deepSeek && account.view.fault === 'local' ? html`<p class="small warn-text" role="alert">${account.view.reason}</p>`
      : checkAccount ? html`<a class="small" href="#/models">${t('Check sign-in and account access', '检查登录状态和账号权限')}</a>` : null}
    ${!pi ? html`<${EvalOptions} model=${model} setModel=${setModel} allowed=${allowed} sampling=${sampling} />` : null}
    ${error ? html`<div role="alert" class="note warn small">${error} ${issue ? html`<a href="#/models/credentials">${t('Credentials', '凭据')}</a>` : null}</div>` : null}
  <//>`;
}

function EvalOptions({ model, setModel, allowed, sampling }) {
  // Only edit the evaluation copy. Switching sources replaces the whole
  // object so headers and gateway options never follow a different endpoint.
  const form = {
    buffers: {},
    get: path => getPath({ model }, path),
    set: (path, value) => setModel(setPath({ model }, path, value).model),
  };
  return html`
    <div class="field">
      <label for="eval-thinking">${t('Thinking level', '思考强度')}</label>
      <${Choice} mode="segments" class="thinking-level" id="eval-thinking" value=${model.thinkingLevel ?? ''} onChange=${event => {
        const level = event.currentTarget.value;
        setModel({ ...model, thinkingLevel: level || undefined, ...(model.api && level && level !== 'off' && { reasoning: true }) });
      }}>
        <option value="">${levelLabel()}</option>
        ${Object.keys(levels).filter(level => !allowed || allowed.includes(level) || level === model.thinkingLevel)
          .map(level => html`<option value=${level}>${levelLabel(level)}</option>`)}
      <//>
    </div>
    <details class="advanced-model">
      <summary>${t('Advanced settings', '高级设置')}</summary>
      <div class="fields">
        ${sampling ? html`
          <${ConfigField} form=${form} path="model.samplingParams.temperature" type="number" min=${0} label=${t('Temperature', '温度')} />
          <${ConfigField} form=${form} path="model.samplingParams.top_p" type="number" min=${0} max=${1} label="top_p" />` : null}
        ${model.api ? html`
          <${ConfigField} form=${form} path="model.contextWindow" type="int" min=${1} label=${t('Context window (tokens)', '上下文窗口（tokens）')} />
          <${ConfigField} form=${form} path="model.maxTokens" type="int" min=${1} label=${t('Largest output (tokens)', '最大输出（tokens）')} />` : null}
        <${ConfigField} form=${form} path="model.cacheRetention" type="select" wide label=${t('Prompt cache retention', '提示词缓存策略')}
          options=${[['', t('Default', '默认')], ['short', 'short'], ['long', 'long'], ['none', 'none']]} />
        <${ConfigField} form=${form} path="model.deferredTools" type="select" wide label=${t('Deferred tools', '低频工具按需加载')}
          options=${[['', t('Default', '默认')], ['auto', 'auto'], ['in-place-only', 'in-place-only'], ['never', 'never']]} />
        <${ConfigField} form=${form} path="model.maxRetries" type="int" min=${0} max=${10} placeholder="2" label=${t('Transient retries', '瞬时错误重试次数')} />
        <${ConfigField} form=${form} path="model.mergeConsecutiveUsers" type="bool" label=${t('Merge consecutive user turns', '合并连续用户消息')} />
      </div>
    </details>`;
}
