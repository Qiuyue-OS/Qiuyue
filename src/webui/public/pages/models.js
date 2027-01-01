import { Choice } from '../choice.js';
import { CHATGPT, isPlan, planModel, needsIndependentKey } from '../setup-models.js';
import { ModelIssue, ModelResult } from '../model-feedback.js';
import { bindingConflict, credentialBinding, canUseEnvironment, localBase, localServers, LocalServers, LOCAL_NO_AUTH, ModelChoices, ModelGuide, sameCredentialTarget, savedModelTargets, walletTarget, useDiscovery, useLocalModels } from '../model-setup.js';
import { ChatGPTPanel, PlanModels, UsageLink, independentKeyMessage } from '../chatgpt.js';
import { useChatGPT } from '../chatgpt-session.js';
import { PiPanel, usePiAccounts } from '../pi-login.js';
import { piCredential, piForModel, piModel, piProvider, piProviders } from '../pi-providers.js';
import { DeepSeekPanel } from '../deepseek-oauth.js';
import { DEEPSEEK_KEY, DEEPSEEK_OAUTH, deepSeekModel, isDeepSeekOAuth, useDeepSeek } from '../deepseek-session.js';
import { addsModelCredentialUse, appModelEndpoint, searchRerankFormat } from '../credential-target.js';
import { ContributedFields } from './apps/contributed-fields.js';
import { useSection, useUnsavedChanges } from '../navigation.js';
import { Icon } from '../icons.js';
import { api, Badge, Card, confirmAction, ConfigField, failed, FieldLabel, getPath, html, jsonError, Loading, PageHeader, Modal, SaveBar, setPath, Tabs, t, toast, Toggle, useAsync, useConfigDraft, useEffect, useMemo, useOperation, useRef, useState } from '../lib.js';

const apis = [['openai-completions', 'OpenAI Chat Completions'], ['openai-responses', 'OpenAI Responses'], ['anthropic-messages', 'Anthropic Messages'], ['google-generative-ai', 'Gemini (native)'], ['google-interactions', 'Gemini (Interactions)']];
const gemini = api => api === 'google-generative-ai' || api === 'google-interactions';
const geminiBaseHelp = () => t('Include the API version, e.g. https://generativelanguage.googleapis.com/v1beta, or your gateway’s equivalent path.', '地址须包含 API 版本，例如 https://generativelanguage.googleapis.com/v1beta，或网关对应的路径。');
const thinking = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const thinkingLabel = level => t(level, {
  off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高',
}[level] ?? level);
const cacheRetentions = () => [['', t('short (default)', 'short（默认）')], ['short', 'short'], ['long', 'long'], ['none', 'none']];
const deferredModes = () => [['', t('auto (default)', 'auto（默认）')], ['auto', 'auto'], ['in-place-only', 'in-place-only'], ['never', 'never']];
const sameEndpoint = (profile, section) => section?.baseUrl && profile.apiKeyEnv === section.apiKeyEnv && (!section.api || profile.api === section.api) && new URL(profile.baseUrl).href.replace(/\/+$/, '') === new URL(section.baseUrl).href.replace(/\/+$/, '');
const safeSame = (profile, section) => { try { return sameEndpoint(profile, section); } catch { return false; } };
const modelPaths = ['model', 'review.model', 'compaction.model'];

function withoutSampling({ samplingParams, ...model }) { return model; }

const samplingFields = () => [
  { key: 'temperature', min: 0, max: 2, label: t('Temperature', '温度（Temperature）'),
    help: t('Lower values make replies more predictable. Higher values add variety.', '调低后回答更稳定，调高后表达更多样。') },
  { key: 'top_p', min: 0, max: 1, label: 'Top P',
    help: t('Lower values narrow the choice of words. Try adjusting this or temperature first.', '调低后用词范围更窄。建议先只调温度或 Top P 其中一项。') },
  { key: 'frequency_penalty', min: -2, max: 2, label: t('Frequency penalty', '频率惩罚'),
    help: t('Positive values make frequently used words less likely to recur.', '设为正值时，一个词出现得越多，再次使用它的概率就越低。') },
  { key: 'presence_penalty', min: -2, max: 2, label: t('Presence penalty', '存在惩罚'),
    help: t('Positive values discourage reusing a word even if it appeared only once.', '设为正值时，只要一个词出现过，就会降低再次使用它的概率。') },
];

// These ranges guide edits here. Existing gateway-specific values remain portable in config.json.
function samplingIssue(model, saved) {
  if (!model?.samplingParams) return;
  for (const { key, label, min, max } of samplingFields()) {
    const value = model.samplingParams[key];
    if (value === undefined || value === saved?.samplingParams?.[key]) continue;
    if (!Number.isFinite(value) || value < min || value > max) {
      return t(`${label} must be between ${min} and ${max}.`, `${label}的范围为 ${min} 到 ${max}。`);
    }
  }
}

function SamplingFields({ form, path, api, temperatureOmitted }) {
  const chat = api === 'openai-completions';
  const responses = api === 'openai-responses' || api === 'azure-openai-responses';
  const group = path + '.samplingParams';
  const fields = samplingFields().filter(({ key }) => key === 'temperature' || chat || (responses && key === 'top_p'));
  const samplingForm = { ...form, set(field, value) {
    const next = setPath(form.get(group), field.slice(group.length + 1), value);
    form.set(group, Object.keys(next).length ? next : undefined);
  } };
  return html`<div class="fields">
    ${fields.map(({ key, label, min, max, help }) => html`<${ConfigField} key=${key} form=${samplingForm} path=${group + '.' + key}
      type="number" min=${min} max=${max} label=${label} wide=${fields.length === 1}
      placeholder=${t('Model default', '模型默认')} help=${`${min} – ${max} · ${help}`} />`)}
    <div class=${'field wide field-help' + (temperatureOmitted ? ' warn' : '')}>${temperatureOmitted === 'model'
      ? t('This model does not accept temperature. Requests omit it.', '当前模型不支持温度，发送请求时会省略此项。')
      : temperatureOmitted === 'thinking'
      ? t('Requests omit temperature while extended thinking is on.', '当前已开启扩展思考，发送请求时会省略温度。')
      : t('Leave blank to use model defaults. Send a test request to check compatibility.', '留空沿用模型默认值。可发送测试请求检查兼容性。')}</div>
  </div>`;
}

const isLocalModel = model => model?.api === 'openai-completions'
  && (model.apiKeyEnv === LOCAL_NO_AUTH || localServers.some(item => item.provider === model.provider));

function modelSource(model) {
  const pi = piForModel(model);
  if (pi) return pi.provider;
  if (isPlan(model)) return 'plan';
  if (model.provider === 'deepseek' && !model.api && isDeepSeekOAuth(model)) return 'deepseek';
  if (isLocalModel(model)) return 'local';
  return model.api ? 'custom' : 'catalog';
}

function localModel(item, requireVision) {
  return { provider: item.provider, api: 'openai-completions', baseUrl: item.baseUrl,
    id: '', apiKeyEnv: LOCAL_NO_AUTH, input: requireVision ? ['text', 'image'] : ['text'], contextWindow: 128000, maxTokens: 8192 };
}

// An omitted apiKeyEnv would fall back to MODEL_API_KEY when the draft is
// resolved. Keep a cleared binding explicitly empty until the operator picks one.
function editRoute(model, changes) {
  const next = { ...model, ...changes };
  if (next.apiKeyEnv === LOCAL_NO_AUTH && next.api === 'openai-completions') return next;
  if (!sameCredentialTarget(model, next)) next.apiKeyEnv = '';
  return next;
}

function filterCompat(apiName, compat, compatKeysByApi) {
  if (!compat || typeof compat !== 'object' || Array.isArray(compat)) return undefined;
  const allowed = compatKeysByApi?.[apiName];
  if (!Array.isArray(allowed)) return gemini(apiName) ? undefined : compat;
  const set = new Set(allowed);
  const kept = Object.fromEntries(Object.entries(compat).filter(([key]) => set.has(key)));
  return Object.keys(kept).length ? kept : undefined;
}

/** Results belong to one model, endpoint and credential revision, even if
 * the operator switches away and back before an earlier request returns. */
function useTargetResult(target) {
  const version = useMemo(() => ({ busy: false }), [JSON.stringify(target)]);
  const current = useRef(version);
  current.current = version;
  const [result, setResult] = useState(null);
  useEffect(() => () => { current.current = null; }, []);
  const set = data => {
    if (current.current !== version) return false;
    setResult({ version, data });
    return true;
  };
  // The synchronous double-click guard must expire with the result it guards.
  // An older completion can only release its own target's lock.
  const execute = async work => {
    const active = () => current.current === version;
    if (!active() || version.busy) return;
    version.busy = true;
    try { await work(active); }
    finally { version.busy = false; }
  };
  return [result?.version === version ? result.data : null, set, execute];
}

function ModelList({ models, id, value }) {
  if (models?.category) return html`<${ModelIssue} issue=${models} />`;
  // Keep candidates in sync with the input instead of relying on native popup filtering.
  const query = (value ?? '').trim().toLowerCase();
  const matches = (models ?? []).filter(model => model.toLowerCase().includes(query));
  return html`<datalist id=${id}>${matches.map(model => html`<option key=${model} value=${model} />`)}</datalist>`;
}
async function listModels(form, profile, set) {
  if (form.revisionReview.blocked || isPlan(profile) || isDeepSeekOAuth(profile) || piCredential(profile.apiKeyEnv)) return;
  try {
    const { models } = await api('/api/providers/models', { method: 'POST', sensitive: true, timeout: 65_000,
      body: { provider: profile, providerId: profile.name, configHash: form.hash, secretRevision: form.credentialRevision } });
    if (set(models)) toast(t(`${models.length} models`, `${models.length} 个模型`), 'ok');
  } catch (error) {
    if (!set(null) || form.revisionReview.reject(error)) return;
    if (error.category) set(error);
    else failed(error);
  }
}

function ProbePanel({ probe, onApply }) {
  if (!probe || probe.running) return null;
  if (probe.category && !probe.checks) return html`<${ModelResult} result=${probe} />`;
  if (probe.error) return html`<p class="note error">${probe.error}</p>`;
  const subscription = probe.billingMode === 'subscription';
  const labels = {
    basic: t('Connectivity', '基础连通'),
    compactionOff: t('Compaction (off)', '压缩（关闭思考）'),
    consecutiveUsers: t('Consecutive users', '连续用户消息'),
    vision: t('Vision', '图像理解'),
    tools: t('Tool replay', '工具调用回放'),
    strictTools: t('Strict schemas', '严格 Schema'),
    midConvoTools: t('In-place tools', '对话中增量工具'),
  };
  const hasSuggestions = Boolean(
    Object.keys(probe.suggestedCompat ?? {}).length ||
    Object.keys(probe.suggestedOptions ?? {}).length,
  );
  return html`<div class=${`note ${probe.ok ? 'ok' : 'warn'}`}>
    <div class="row wrap">
      <strong>${probe.ok ? t('Capability probe passed', '能力探测通过') : t('Capability probe found issues', '能力探测发现兼容问题')}</strong>
      ${subscription ? html`<${Badge} kind="info">${piProvider(probe.provider)?.label ?? t('ChatGPT plan', 'ChatGPT 订阅')}<//>` : null}
      ${probe.inheritedFrom ? html`<${Badge} kind="info">${t('Template', '模板')}: ${probe.inheritedFrom}<//>` : null}
      ${hasSuggestions && onApply ? html`<button class="primary tiny" onClick=${() => onApply(probe)}>${t('Apply suggested settings', '一键应用建议配置')}</button>` : null}
    </div>
    ${probe.category ? html`<${ModelIssue} issue=${probe} />` : null}
    <div class="stack small">
      ${Object.entries(probe.checks ?? {}).map(([key, check]) => html`<div class="row wrap">
        <${Badge} kind=${check.status === 'pass' ? 'ok' : check.status === 'fail' ? 'warn' : ''}>${labels[key] ?? key}: ${check.status}<//>
        <span class="muted">${check.ms ? `${check.ms} ms · ` : ''}${probe.category && check.error ? '' : subscription && check.error ? t('Check model and tool support.', '请检查模型与工具支持情况。') : check.error ?? check.detail ?? ''}</span>
      </div>`)}
    </div>
    ${(probe.notes ?? []).length ? html`<div class="stack small">${probe.notes.map(note => html`<div>• ${note}</div>`)}</div>` : null}
    ${hasSuggestions ? html`<div class="small mono">${t('Suggested', '建议设置')}: ${JSON.stringify({ ...(Object.keys(probe.suggestedCompat ?? {}).length ? { compat: probe.suggestedCompat } : {}), ...(probe.suggestedOptions ?? {}) })}</div>` : null}
  </div>`;
}

function ProviderEditor({ profile, form, secrets, compatKeysByApi, onSave, onClose, busy }) {
  const [draft, setDraft] = useState(profile);
  const [compat, setCompat] = useState(profile.compat ? JSON.stringify(profile.compat, null, 2) : '');
  const [models, setModels] = useTargetResult([draft, form.requestVersion]);
  const field = (key, value) => setDraft(current => {
    const next = { ...current, [key]: value };
    if (key !== 'apiKeyEnv' && current[key] !== value && current.apiKeyEnv !== LOCAL_NO_AUTH) next.apiKeyEnv = '';
    return next;
  });
  const target = { ...draft, provider: draft.name };
  const reviewed = useRef(null);
  if (form.revisionReview.blocked) {
    reviewed.current = null;
    return null;
  }
  reviewed.current ??= { hash: form.hash, credentialRevision: form.credentialRevision };
  const frozen = { ...form, ...reviewed.current };
  const canCheck = form.canCheck(target) && !isPlan(draft);
  const changeApi = nextApi => {
    field('api', nextApi);
    if (!compat.trim()) return;
    try {
      const cleaned = filterCompat(nextApi, JSON.parse(compat), compatKeysByApi);
      setCompat(cleaned ? JSON.stringify(cleaned, null, 2) : '');
    } catch { /* leave invalid JSON for user to edit */ }
  };
  const parsed = () => {
    if (!compat.trim()) return undefined;
    try { return JSON.parse(compat); }
    catch (error) { throw new Error(jsonError(error)); }
  };
  const save = () => { try { const { compat: _old, ...rest } = draft; const value = parsed(); onSave({ ...rest, ...(value ? { compat: value } : {}) }, frozen.credentialRevision); } catch (error) { failed(error); } };
  return html`<${Modal} busy=${busy} title=${profile.name ? t(`Provider: ${profile.name}`, `供应商：${profile.name}`) : t('New provider', '新供应商')} onClose=${onClose}
    footer=${html`<button class="ghost" disabled=${busy || !canCheck} onClick=${() => canCheck && listModels(frozen, draft, setModels)}>${t('Test: list models', '测试：获取模型列表')}</button><button class="primary" disabled=${busy || !form.canSave(target)} onClick=${save}>${busy ? t('Saving…', '保存中…') : t('Save provider', '保存供应商')}</button>`}>
    <fieldset disabled=${busy} class="fields form-group">
      <div class="field"><div class="field-label"><label>${t('Name', '名称')}</label></div><input value=${draft.name} onInput=${event => field('name', event.currentTarget.value)} /></div>
      <div class="field"><div class="field-label"><label>API</label></div><${Choice} mode="search" aria-label="API" value=${draft.api} onChange=${event => changeApi(event.currentTarget.value)}>${apis.map(([id, name]) => html`<option value=${id}>${name}</option>`)}<//></div>
      <div class="field"><div class="field-label"><label>${t('Base URL', '接口地址')}</label></div><input value=${draft.baseUrl} placeholder=${gemini(draft.api) ? 'https://generativelanguage.googleapis.com/v1beta' : 'https://api.example.com/v1'} onInput=${event => field('baseUrl', event.currentTarget.value)} spellcheck="false" />
        ${gemini(draft.api) ? html`<div class="field-help">${geminiBaseHelp()}</div>` : null}</div>
      <div class="field"><div class="field-label"><label>${t('Credential name', '凭据名称')}</label></div><input list="secret-names" value=${draft.apiKeyEnv} onInput=${event => field('apiKeyEnv', event.currentTarget.value)} spellcheck="false" />
        <datalist id="secret-names">${secrets.map(secret => html`<option value=${secret.name} />`)}</datalist>
        <div class="field-help">${draft.apiKeyEnv === LOCAL_NO_AUTH ? t('No key needed', '无需密钥') : isPlan(draft) ? 'ChatGPT' : form.binding(target) === 'conflict' ? bindingConflict() : secrets.find(secret => secret.name === draft.apiKeyEnv)?.set ? html`<${Badge} kind="ok">${t('set', '已设置')}<//>` : html`<${Badge} kind="warn">${t('not set — add it under credentials', '未设置——请在下方凭据中添加')}<//>`}</div></div>
      <div class="field wide"><div class="field-label"><label>compat</label></div><textarea class="mono" rows="5" value=${compat} placeholder=${'{ "supportsDeveloperRole": false }'} onInput=${event => setCompat(event.currentTarget.value)}></textarea>
        <div class="field-help">${gemini(draft.api) ? t('Leave empty for Gemini native.', 'Gemini 原生格式请留空。') : t('Options for gateways that differ from the reference API, copied into a custom model with the endpoint.', '用于与标准接口有差异的网关，选用此供应商时会随地址一起填入自定义模型。')}</div></div>
    </fieldset>
    ${models?.category ? html`<${ModelIssue} issue=${models} />`
      : models ? html`<div class="chips">${models.map(model => html`<span class="chip mono">${model}</span>`)}</div>` : null}
  <//>`;
}

function Providers({ profiles, secrets, form, assignments, compatKeysByApi }) {
  const [editing, setEditing] = useState(null);
  const [busy, run] = useOperation();
  const save = (next, secretRevision = form.credentialRevision) => run('save', async () => {
    if (!form.revisionReview.active() || form.revisionReview.blocked) return;
    try {
      const result = await api('/api/providers', { method: 'PUT', timeout: 30_000, body: { providers: next, secretRevision } });
      if (!form.revisionReview.active()) return;
      profiles.set(result);
      setEditing(null);
      toast(t('Providers saved.', '供应商已保存。'), 'ok');
    } catch (error) { if (!form.revisionReview.reject(error)) failed(error); }
  });
  const list = profiles.data.providers;
  const appEndpoints = form.appModels.map(item => [appModelTitle(item), appModelEndpoint(form.draft, item)])
    .filter(([, endpoint]) => endpoint.enabled);
  const uses = profile => [
    ['model', form.draft?.model], ['review.model', assignments?.review.thinking ?? form.draft?.review?.model],
    ['compaction:main', assignments?.main.compaction ?? form.draft?.compaction?.model], ['compaction:review', assignments?.review.compaction],
    ['embedding', form.draft?.embedding], ...appEndpoints,
  ].filter(([, section]) => safeSame(profile, section)).map(([name]) => name);
  return html`<${Card} title=${t('Providers', '模型供应商')} actions=${html`<button onClick=${() => setEditing({ id: crypto.randomUUID(), name: '', api: 'openai-completions', baseUrl: '', apiKeyEnv: '' })}>${t('Add provider', '添加供应商')}</button>`}>
    <p class="muted small">${t('Save reusable API endpoints to quick-fill model settings.', '保存常用中转站或自定义端点，配置模型时可一键填入。')}</p>
    ${list.length ? html`<div class="table-wrap"><table class="table"><thead><tr><th>${t('Name', '名称')}</th><th>API</th><th>${t('Base URL', '接口地址')}</th><th>${t('Key', '密钥')}</th><th>${t('Used by', '使用中')}</th><th></th></tr></thead><tbody>
      ${list.map(profile => html`<tr><td class="nowrap"><strong>${profile.name}</strong></td><td class="small nowrap">${profile.api}</td><td class="mono small">${profile.baseUrl}</td>
        <td class="mono small"><div class="row wrap badge-group"><span>${profile.apiKeyEnv === LOCAL_NO_AUTH ? t('No key needed', '无需密钥') : profile.apiKeyEnv}</span>${profile.apiKeyEnv === LOCAL_NO_AUTH ? null : isPlan(profile) ? 'ChatGPT' : secrets.find(secret => secret.name === profile.apiKeyEnv)?.set ? html`<${Badge} kind="ok">✓<//>` : html`<${Badge} kind="warn">${t('missing', '缺失')}<//>`}</div></td>
        <td><div class="row wrap badge-group">${uses(profile).map(name => html`<${Badge} kind="info">${name}<//>`)}</div></td>
        <td class="nowrap"><button class="ghost tiny" onClick=${() => setEditing(profile)}>${t('Edit', '编辑')}</button><button class="ghost tiny danger" onClick=${async () => await confirmAction(t(`Remove ${profile.name}?`, `删除 ${profile.name}？`), t('Remove', '删除'), true) && save(list.filter(item => item.id !== profile.id))}>${t('Remove', '删除')}</button></td></tr>`)}
    </tbody></table></div>` : html`<p class="muted">${t('No providers yet.', '还没有供应商。')}</p>`}
    ${editing ? html`<${ProviderEditor} form=${form} busy=${Boolean(busy)} profile=${editing} secrets=${secrets} compatKeysByApi=${compatKeysByApi} onClose=${() => setEditing(null)} onSave=${(profile, revision) => save(list.some(item => item.id === profile.id) ? list.map(item => item.id === profile.id ? profile : item) : [...list, profile], revision)} />` : null}
  <//>`;
}

function FromProvider({ profiles, onPick, label }) {
  return html`<${Choice} mode="search" compact aria-label=${label ?? t('Fill from provider', '从供应商填入')} value="" onChange=${event => { const profile = profiles.find(item => item.id === event.currentTarget.value); if (profile) onPick(profile); }}>
    <option value="">${label ?? t('Fill from a provider…', '从供应商填入…')}</option>${profiles.map(profile => html`<option value=${profile.id}>${profile.name}</option>`)}<//>`;
}

/** Resolve draft inheritance on the server through the same module used by the daemon. Ignore stale replies. */
function useModelAssignments(draft, credentialRevision) {
  const key = JSON.stringify([draft, credentialRevision]);
  const [result, setResult] = useState({});
  useEffect(() => {
    // Switching providers temporarily leaves an incomplete draft, especially
    // while the local model list is loading. Don't submit it for validation.
    if (!draft || !draft.model?.id || (draft.model.api && !draft.model.baseUrl)
      || modelPaths.some(path => getPath(draft, path)?.apiKeyEnv === '')) return;
    let active = true;
    const timer = setTimeout(() => {
      api('/api/models/resolve', { method: 'POST', body: { raw: draft } }).then(
        data => { if (active) setResult({ key, data }); },
        error => { if (active) setResult({ key, error }); },
      );
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [key]);
  return result.key === key ? result : {};
}

function modelRequest(form, model, requireVision, active, probe = false) {
  if (!form.canCheck(model, requireVision)) throw new Error(t('Save this endpoint and credential first.', '请先保存此接口与凭据的绑定。'));
  const path = probe ? '/api/probe/model' : '/api/test/model';
  const pi = piForModel(model);
  const body = { model: pi ? piModel(pi, model.id) : model, requireVision, configHash: form.hash, secretRevision: form.credentialRevision };
  if (!pi && form.environment(model)) body.useEnvironment = true;
  if (!isPlan(model)) return api(path, { method: 'POST', timeout: probe ? 0 : 65_000, body, sensitive: true });
  return form.session.run(path, body, form.version, probe ? 180_000 : 65_000, active);
}

function ModelRole({ form, profiles, path, title, help, targets = [], resolvedUse, compatKeysByApi }) {
  const independent = form.get(path) !== undefined;
  const requireVision = path !== 'compaction.model';
  const [test, setTest, execute] = useTargetResult([targets, independent, form.requestVersion]);
  const run = target => execute(async active => {
    setTest({ running: true });
    try { setTest(await modelRequest(form, target.model, requireVision, active)); }
    catch (error) { if (active() && !form.revisionReview.reject(error)) setTest(error.category ? error : { error: error.message }); }
  });
  const configure = event => {
    setTest(null);
    const model = targets[0]?.model;
    const pi = piForModel(model);
    form.set(path, !event.currentTarget.checked ? undefined : pi ? piModel(pi, model.id) : structuredClone(model));
  };
  return html`<div class="stack">
    <${Card} title=${title}>
      <p class="muted small">${help}</p>
      <label class="check"><input type="checkbox" checked=${independent} disabled=${!independent && !targets.length} onChange=${configure} />${t('Configure independently', '独立配置')}</label>
      ${!independent ? targets.length ? html`<div class="stack">${targets.map(target => html`<div class="row wrap">
        <span>${target.label} · ${t('following', '跟随')} <code>${target.source}</code>: <strong>${target.model.provider}/${target.model.id}</strong> ·
          ${isPlan(target.model) ? html`<${Badge}>${t('ChatGPT plan', 'ChatGPT 订阅')}<//> <${UsageLink} />`
            : isDeepSeekOAuth(target.model) ? t('DeepSeek sign-in', 'DeepSeek 登录')
            : piForModel(target.model)?.label ?? html`<code>${target.model.apiKeyEnv === LOCAL_NO_AUTH ? t('No key needed', '无需密钥') : target.model.apiKeyEnv}</code>`}</span>
        <button class="ghost tiny" disabled=${test?.running || !form.canCheck(target.model, requireVision) || isPlan(target.model) && !form.available(target.model.id)} onClick=${() => run(target)}>${t('Test connection', '测试连接')}</button>
      </div>`)}</div>` : html`<p class="muted small">${t('Effective models appear after the configuration is valid.', '配置有效后会显示实际使用的模型。')}</p>` : null}
      <${ModelResult} result=${test} desktop=${form.overview?.desktop?.desktop} />
    <//>
    ${independent ? html`<${ModelEditor} form=${form} profiles=${profiles} path=${path} title=${title} requireVision=${requireVision} resolvedUse=${resolvedUse} compatKeysByApi=${compatKeysByApi} help=${requireVision
      ? t('Set a separate model, endpoint, key and reasoning level. Restarting keeps the primary working context.', '单独设置模型、端点、凭据和推理强度。重启后保留主思考的工作上下文。')
      : t('Text-only models receive placeholders for images.', '纯文本模型会收到图片的占位说明。')} />` : null}
  </div>`;
}

function subscriptionRoles(raw) {
  const main = isPlan(raw.model);
  const review = isPlan(raw.review?.model ?? raw.model);
  const summary = raw.compaction?.model;
  const mainSummary = summary ? isPlan(summary) : main;
  const reviewSummary = summary ? isPlan(summary) : review;
  return [
    main && t('Primary', '主对话'),
    review && t('Review', '复盘'),
    mainSummary && reviewSummary ? t('Compaction', '压缩')
      : mainSummary ? t('Primary compaction', '主对话压缩') : reviewSummary && t('Review compaction', '复盘压缩'),
  ].filter(Boolean).join(t(', ', '、'));
}

function planRoleLabel(form) {
  const roles = subscriptionRoles(form.draft);
  const { daemon, status, config } = form.overview ?? {};
  // Readiness of the selected account alone says nothing about the running
  // service. Its billing marker describes the primary model only.
  const saved = !form.dirty && !form.stale && config?.valid && config.hash === form.hash;
  if (saved && daemon?.running && daemon.changed?.includes('config')) {
    return t(`Pending restart · ChatGPT plan for ${roles}`, `待重启 · ${roles}将使用 ChatGPT 订阅`);
  }
  if (saved && daemon?.running && daemon.startedAt && daemon.changed?.length === 0
    && status?.ready && (status.billingMode === 'subscription') === (isPlan(form.raw.model) || !!piForModel(form.raw.model))
    && form.session?.ready()) {
    return t(`Using ChatGPT plan for ${roles}`, `正在使用 ChatGPT 订阅 · ${roles}`);
  }
  return t(`Selected for ${roles}. Restart to apply saved changes.`, `已为${roles}选择订阅，保存后重启生效。`);
}

function ModelEditor({ form, profiles, path = 'model', title = t('Primary model', '主模型'), help = t('For everyday conversation and thinking. Choose a model that supports images.', '负责日常对话与思考，需要支持看图。'), requireVision = true, resolvedUse, compatKeysByApi }) {
  const draft = form.get(path) ?? {};
  const preview = form.activePath === path ? form.preview : null;
  const model = preview ?? draft;
  if (preview) resolvedUse = undefined;
  const listId = `${path.replaceAll('.', '-')}-models`;
  const source = modelSource(model);
  const custom = Boolean(model.api);
  const plan = source === 'plan';
  const pi = piProvider(source);
  const piAccount = form.piAccounts.get(pi);
  const piKey = pi && form.visionProviders?.find(item => item.id === pi.provider);
  const subscription = plan && !preview;
  const main = path === 'model';
  const keyless = model.apiKeyEnv === LOCAL_NO_AUTH;
  const server = localServers.find(item => item.provider === model.provider);
  const builtinDeepSeek = !custom && model.provider === 'deepseek';
  const oauth = source === 'deepseek';
  const local = source === 'local';
  const discovery = form.discovery;
  const localList = useLocalModels(local && keyless && form.activePath === path, discovery, model.baseUrl, model.provider,
    form.hash, form.credentialRevision, form.revisionReview);
  const deepseek = form.visionProviders?.find(entry => entry.id === 'deepseek');
  const environment = !plan && form.environment(model);
  const priorApi = useRef(null);
  const target = [model, form.requestVersion, plan];
  const [models, setModels] = useTargetResult([model.provider, model.baseUrl, model.apiKeyEnv, model.api, form.requestVersion]);
  const [test, setTest, execute] = useTargetResult(target);
  const [probe, setProbe] = useTargetResult(target);
  const providers = useAsync(() => pi || custom && !subscription ? Promise.resolve(null) : api('/api/catalog'), [custom, subscription, pi]);
  const catalogProvider = plan ? 'openai' : custom || pi ? null : model.provider;
  const catalog = useAsync(async () => catalogProvider
    ? { ...await api(`/api/catalog?provider=${encodeURIComponent(catalogProvider)}`), provider: catalogProvider }
    : null, [catalogProvider]);
  const entries = catalog.data?.provider === catalogProvider ? catalog.data?.models : undefined;
  const draftSource = modelSource(draft);
  const isEndpoint = draftSource !== 'plan' && draftSource !== 'deepseek' && !piProvider(draftSource);
  const apiDraft = isEndpoint ? draft : priorApi.current?.hash === form.hash ? priorApi.current.model : null;
  const setModel = next => {
    const signIn = isPlan(next) || isDeepSeekOAuth(next);
    if (isEndpoint && (signIn || piForModel(next))) priorApi.current = { hash: form.hash, model: draft };
    form.set(path, signIn ? withoutSampling(next) : next);
  };
  const chooseLocal = item => setModel(localModel(item, requireVision));
  const changeKey = keyed => {
    const next = { ...model, apiKeyEnv: keyed ? (server ?? localServers[2]).apiKeyEnv : LOCAL_NO_AUTH };
    if (keyed && !form.canCheck(next)) next.apiKeyEnv = '';
    setModel(next);
  };
  const useProviderKey = provider => {
    const saved = apiDraft?.provider === provider && !apiDraft.api ? apiDraft : null;
    if (piKey && provider === piKey.id) {
      setModel(saved ?? { provider, id: piKey.defaultModel, apiKeyEnv: piKey.apiKeyEnv });
    } else if (provider === 'deepseek') {
      setModel({ ...(saved ?? { provider, apiKeyEnv: DEEPSEEK_KEY }), id: model.id });
    } else {
      setModel(saved ?? { provider, id: '', apiKeyEnv: 'OPENAI_API_KEY' });
    }
  };
  const localAddress = value => {
    if (value !== model.baseUrl) setModel(editRoute(model, { baseUrl: value }));
  };
  // ConfigField must display and edit the visible model, including when the
  // first change is an advanced field. Never borrow defaults from another route.
  const fields = preview ? {
    ...form, effective: {}, buffers: {},
    get: field => getPath(model, field.slice(path.length + 1)),
    set: (field, value) => setModel(setPath(model, field.slice(path.length + 1), value)),
    buffer(field, entry) {
      if (entry?.error) setModel(model);
      if (entry) form.buffer(field, entry);
    },
  } : form;
  const routeForm = { ...fields, set(field, value) {
    const key = field.slice(path.length + 1);
    if (key !== 'apiKeyEnv') return setModel(editRoute(model, { [key]: value }));
    const next = { ...model, apiKeyEnv: value ?? '' };
    const account = piForModel(next);
    setModel(account ? piModel(account, next.id) : next);
  } };
  const fixModel = action => {
    if (action === 'auth') {
      if (keyless) changeKey(true);
      else if (pi) document.querySelector('.pi-account button')?.focus();
      else if (oauth) document.querySelector('.deepseek-account button')?.focus();
      else if (plan) document.querySelector('.chatgpt-panel .plan-status')?.focus();
      else if (environment || credential?.writable === false) location.hash = '#/models/credentials';
      else form.editKey(credential ?? { name: keyName });
    } else if (action === 'proxy') location.hash = '#/config/desktop';
    else document.getElementById(listId + (local ? '-base' : '-id'))?.focus();
  };
  const selectPlanModel = id => setModel(planModel(id, entries, model, requireVision));
  const canCheck = form.canCheck(model, requireVision);
  const unavailable = plan ? !subscription || !form.available(model.id)
    : !canCheck || oauth && !model.id || (local && (!model.id?.trim() || !localBase(model.baseUrl)))
      || Boolean(samplingIssue(model, getPath(form.raw, path)));
  const selectSource = next => {
    if (next === draftSource || (next === 'endpoints' && isEndpoint)) return form.previewSource(null);
    const selectedPi = piProvider(next);
    if (selectedPi) return form.previewSource(piModel(selectedPi, ''));
    if (next === 'plan') return form.previewSource({ provider: 'openai', id: '', apiKeyEnv: CHATGPT });
    if (next === 'deepseek') {
      const candidates = catalogProvider === 'deepseek' ? entries : null;
      const selected = candidates?.find(item => item.id === model.id && (!requireVision || item.input.includes('image')));
      const preferred = candidates?.find(item => item.input.includes('image'));
      return form.previewSource(deepSeekModel(selected?.id || deepseek?.defaultModel || preferred?.id || (builtinDeepSeek ? model.id : '')));
    }
    if (next === 'endpoints' && apiDraft) return form.previewSource(apiDraft);
    if (next === 'local') return form.previewSource(localModel(localServers[0], requireVision));
    if (next === 'custom' || next === 'endpoints') return form.previewSource({
      ...(next === 'endpoints' || local ? { provider: 'custom', id: '' } : withoutSampling(model)),
      api: 'openai-completions', baseUrl: '', apiKeyEnv: '',
      input: requireVision ? ['text', 'image'] : ['text'],
      contextWindow: model.contextWindow ?? 131072, maxTokens: model.maxTokens ?? 32768,
    });
    if (local) return form.previewSource({ provider: 'openai', id: '', apiKeyEnv: 'OPENAI_API_KEY' });
    const { api: _a, baseModel: _bm, input: _i, contextWindow: _c, maxTokens: _m, reasoning: _r, compat: _p, baseUrl: _b, ...rest } = withoutSampling(model);
    form.previewSource({ ...rest, apiKeyEnv: form.visionProviders?.find(entry => entry.id === model.provider)?.apiKeyEnv ?? '' });
  };
  const pick = profile => {
    const { compat: _old, ...rest } = safeSame(profile, model) ? model : withoutSampling(model);
    const cleaned = filterCompat(profile.api, profile.compat, compatKeysByApi);
    setModel({ ...rest, provider: profile.name, api: profile.api, baseUrl: profile.baseUrl, apiKeyEnv: profile.apiKeyEnv, ...(cleaned ? { compat: cleaned } : {}) });
  };
  const changeCustomApi = nextApi => {
    if (nextApi === model.api) return;
    const cleaned = filterCompat(nextApi, model.compat, compatKeysByApi);
    const { compat: _old, ...rest } = withoutSampling(model);
    setModel(editRoute(rest, { api: nextApi, ...(cleaned ? { compat: cleaned } : {}) }));
  };
  const run = (probe = false) => execute(async active => {
    if (unavailable) return;
    const set = probe ? setProbe : setTest;
    set({ running: true });
    try { set(await modelRequest(form, model, requireVision, active, probe)); }
    catch (error) { if (active() && !form.revisionReview.reject(error)) set(error.category ? error : { error: error.message }); }
  });
  const applyProbe = report => {
    const next = { ...model };
    const suggestedCompat = filterCompat(report.api, { ...(model.compat ?? {}), ...(report.suggestedCompat ?? {}) }, compatKeysByApi);
    if (suggestedCompat) next.compat = suggestedCompat;
    for (const [key, value] of Object.entries(report.suggestedOptions ?? {})) next[key] = value;
    setModel(next);
    toast(t('Applied suggested compatibility settings to the draft. Save to persist.', '已将建议的兼容设置填入草稿，请点击保存生效。'), 'ok');
  };
  const input = model.input ?? [];
  const selectedCatalog = !custom ? entries?.find(item => item.id === model.id) : undefined;
  const selectCatalogModel = id => {
    // A single catalog provider can serve both Chat Completions and Messages.
    const nextApi = entries?.find(item => item.id === id)?.api;
    const changedApi = selectedCatalog && nextApi && selectedCatalog.api !== nextApi;
    setModel({ ...(changedApi ? withoutSampling(model) : model), id });
  };
  // The picker cannot dispatch a change for an already selected default.
  const canAdopt = preview && model.id && (oauth || model === apiDraft
    || selectedCatalog && (!requireVision || selectedCatalog.input.includes('image')));
  const supportedLevels = resolvedUse?.supportedThinkingLevels ?? selectedCatalog?.supportedThinkingLevels;
  const supportedSet = supportedLevels ? new Set(supportedLevels) : null;
  const currentThinking = model.thinkingLevel ?? '';
  const keyName = model.apiKeyEnv ?? resolvedUse?.apiKeyEnv ?? 'MODEL_API_KEY';
  const credential = form.credentials.find(entry => entry.name === keyName);
  const needsAddress = custom && !model.baseUrl?.trim();
  const matchingKeys = keyName || needsAddress ? [] : form.credentials.filter(entry =>
    entry.set && entry.name !== CHATGPT && entry.name !== LOCAL_NO_AUTH && form.canCheck({ ...model, apiKeyEnv: entry.name }));
  const focusCredentialName = () => {
    const input = document.getElementById('field-' + path + '.apiKeyEnv');
    input.closest('details').open = true;
    input.focus();
  };
  return html`<${Card} class="model-editor" title=${title} subtitle=${help} actions=${html`
    <button class="ghost" onClick=${() => run(true)} disabled=${unavailable || probe?.running || test?.running}>${probe?.running ? t('Probing…', '探测中…') : t('Probe capabilities', '探测能力')}</button>
    <button class="primary" onClick=${() => run()} disabled=${unavailable || test?.running || probe?.running}>${test?.running ? t('Testing…', '测试中…') : t('Send a test request', '发送测试请求')}</button>`}>
    <div class="model-choice">
      <${ModelChoices} id=${listId} source=${source} onSelect=${selectSource} available=${!!deepseek || oauth}>
        ${source === 'custom' && profiles.length ? html`<${FromProvider} profiles=${profiles} onPick=${pick} />` : null}
      <//>
      ${preview && form.dirty ? html`<button type="button" class="link small" onClick=${() => form.previewSource(null)}>${t('Back to draft', '返回草稿')}</button>` : null}
    </div>
    ${resolvedUse?.inheritedFrom ? html`<div class="row wrap small"><${Badge} kind="info">${t('Inherited catalog template', '自动继承内置目录模板')}: ${resolvedUse.inheritedFrom}<//>
      ${resolvedUse.effectiveThinkingLevel && resolvedUse.thinkingLevel !== resolvedUse.effectiveThinkingLevel ? html`<${Badge} kind="warn">${t(`Effective thinking: ${resolvedUse.effectiveThinkingLevel}`, `实际思考强度：${resolvedUse.effectiveThinkingLevel}`)}<//>` : null}
    </div>` : null}
    <${ModelResult} result=${test} desktop=${form.overview?.desktop?.desktop} onFix=${fixModel} />
    <${ProbePanel} probe=${probe} onApply=${subscription || oauth || pi ? null : applyProbe} />
    ${pi ? html`
      ${form.activePath === path ? html`<${PiPanel} account=${piAccount} id=${listId + '-id'} requireVision=${requireVision}
        value=${model.id} onChange=${id => setModel(piModel(pi, id))} disabled=${test?.running || probe?.running} />` : null}
      ${piKey ? html`<div><button type="button" class="link small" onClick=${() => useProviderKey(pi.provider)}>
        ${t(`Use ${piKey.name} API key`, `改用 ${piKey.name} API Key`)}</button></div>` : null}
      ${preview ? html`<div class="small muted">${t('Choosing a model changes this role’s draft.', '选择订阅模型后才会修改此角色的草稿。')}</div>` : null}
    ` : plan ? html`
      ${form.activePath === path ? html`<${ChatGPTPanel} session=${form.session} />` : null}
      <button type="button" class="link small" onClick=${() => useProviderKey('openai')}>
        ${t('Use OpenAI API key', '改用 OpenAI API Key')}</button>
      <${PlanModels} id=${listId + '-id'} session=${form.session} catalog=${entries} value=${subscription ? model.id : ''}
        onChange=${selectPlanModel} disabled=${catalog.loading} requireVision=${requireVision} />
      <div class="small muted plan-roles">${subscription ? planRoleLabel(form)
        : t('Choosing a model changes this role’s draft.', '选择订阅模型后才会修改此角色的草稿。')}</div>
    ` : html`
    <div class="fields">
      ${source === 'custom' ? html`
        <${ConfigField} form=${routeForm} path=${`${path}.baseUrl`} label=${t('Base URL', '接口地址')} help=${gemini(model.api) ? geminiBaseHelp() : undefined} />
        <div class="field"><div class="field-label"><label for=${listId + '-api'}>${t('API format', '接口格式')}</label></div><${Choice} mode="search" id=${listId + '-api'} value=${model.api ?? ''} onChange=${event => changeCustomApi(event.currentTarget.value)}>${apis.map(([id, name]) => html`<option value=${id}>${name}</option>`)}<//></div>` : null}
      ${local ? html`<div class="local-config">
        <${LocalServers} discovery=${discovery} baseUrl=${model.baseUrl} onSelect=${chooseLocal}
          keyed=${!keyless} onKeyed=${changeKey} list=${localList} onFix=${fixModel} />
      </div><div class="field"><label for=${listId + '-base'}>${t('Base URL', '接口地址')}</label>
        <input id=${listId + '-base'} value=${model.baseUrl} type="url" placeholder="http://127.0.0.1:8000/v1"
          onInput=${event => localAddress(event.currentTarget.value)}
          onChange=${event => { const base = localBase(event.currentTarget.value); if (base) localAddress(base); }} />
      </div>` : oauth ? form.activePath === path ? html`
        <${DeepSeekPanel} session=${form.deepSeek} oauth onUseKey=${() => useProviderKey('deepseek')} />` : null
      : custom ? html`<${ConfigField} form=${routeForm} path=${`${path}.provider`} label=${t('Provider name', '供应商名称')} help=${t('Any name for a custom endpoint.', '自定义端点可以任意命名。')} />`
        : html`<div class="field"><div class="field-label"><label for=${listId + '-provider'}>${t('Provider', '供应商')}</label></div><${Choice} mode="search" icon="social" id=${listId + '-provider'} value=${model.provider ?? ''} onChange=${event => {
          const provider = event.currentTarget.value;
          if (provider === 'deepseek' && deepseek) return setModel({ provider, id: deepseek.defaultModel, apiKeyEnv: deepseek.apiKeyEnv });
          setModel({ ...withoutSampling(model), provider, id: '', baseUrl: undefined,
            apiKeyEnv: form.visionProviders?.find(entry => entry.id === provider)?.apiKeyEnv ?? '' });
        }}>
          <option value="">—</option>${(providers.data?.providers ?? []).map(id => html`<option value=${id}>${id}</option>`)}<//></div>`}
      ${custom ? html`<div class="field"><div class="field-label"><label for=${listId + '-id'}>${t('Model ID', '模型 ID')}</label></div>
          <div class="row"><input id=${listId + '-id'} list=${listId} value=${model.id ?? ''} placeholder=${t('Select or enter model ID', '选择或输入模型 ID')} onInput=${event => setModel({ ...model, id: event.currentTarget.value })} spellcheck="false" />
          <button class="ghost tiny" disabled=${!canCheck} onClick=${local && keyless ? localList.reload : () => canCheck && listModels(form, { id: path, name: model.provider || 'model', api: model.api, baseUrl: model.baseUrl, apiKeyEnv: keyName }, setModels)}>${t('List', '获取列表')}</button></div>
          <${ModelList} id=${listId} models=${local && keyless ? localList.models : models} value=${model.id} /></div>`
        : html`<div class="field"><div class="field-label"><label for=${listId + '-id'}>${t('Model', '模型')}</label></div><${Choice} mode="search" icon="models" id=${listId + '-id'} value=${model.id ?? ''} onChange=${event => selectCatalogModel(event.currentTarget.value)}>
          <option value="">—</option>${(entries ?? []).map(item => html`<option value=${item.id} selected=${item.id === model.id} disabled=${requireVision && !item.input.includes('image')}>${model.provider === 'deepseek' && item.name ? item.name : item.id}${item.input.includes('image') ? '' : t(' (text only)', '（纯文本）')}${item.reasoning ? t(' · reasoning', ' · 推理') : ''}</option>`)}<//></div>`}
      ${builtinDeepSeek && !oauth && form.activePath === path ? html`
        <${DeepSeekPanel} session=${form.deepSeek} binding=${!form.editingKey && form.wallet(model)} />` : null}
      ${!custom && !oauth ? html`<${ConfigField} form=${routeForm} path=${`${path}.baseUrl`} label=${t('Base URL override', '覆盖接口地址')} help=${t('Optional; leave empty for the provider default.', '可选；留空使用供应商默认地址。')} />` : null}
      ${keyless && !local ? html`<label class="check"><input type="checkbox" checked=${false} onChange=${() => changeKey(true)} />
        ${t('This server needs an API key', '此服务需要密钥')}</label>` : null}
      ${!keyless && !oauth ? html`<div class="field">
        <div class="field-label"><label for=${listId + '-key'}>${t('Model credential', '模型凭据')}</label>
          <${Badge} kind=${canCheck && (environment || credential?.set) ? 'ok' : 'warn'}>${!canCheck ? t('Not linked', '未绑定')
            : environment || credential?.set ? t('Set', '已设置') : t('Missing', '待设置')}<//>
        </div>
        ${!keyName ? html`<${Choice} mode="search" icon="key" id=${listId + '-key'} value="" disabled=${!matchingKeys.length}
          onChange=${event => setModel({ ...model, apiKeyEnv: event.currentTarget.value })}>
          <option value="" selected disabled>${needsAddress ? t('Enter the base URL first', '请先填写接口地址')
            : matchingKeys.length ? t('Choose a credential for this endpoint', '为此接口选择凭据')
              : t('No matching credentials', '暂无匹配的凭据')}</option>
          ${matchingKeys.map(entry => html`<option value=${entry.name}>${entry.name}</option>`)}
        <//>` : html`<div class="row credential-field"><input id=${listId + '-key'} type="text" class="mono" value=${keyName} readOnly />
          ${!canCheck ? null : environment || credential?.writable === false ? html`<span class="small muted">${t('External', '外部管理')}</span>`
            : html`<button type="button" onClick=${() => form.editKey(credential ?? { name: keyName })}>${credential?.set ? t('Replace key', '更换密钥') : t('Set key', '填写密钥')}</button>`}
        </div>`}
        ${!keyName && custom ? html`<div><button type="button" class="link small" onClick=${focusCredentialName}>${t('Enter a new credential name', '填写新凭据名称')}</button></div>`
          : !canCheck ? html`<div class="field-help">${form.binding(model) === 'conflict' ? bindingConflict() : keyName && form.canSave(model)
          ? t('Save this endpoint and credential before testing.', '请先保存此接口与凭据的绑定，再测试。')
          : t('Choose a matching provider or enter a new credential name under Advanced settings.', '请选择匹配的供应商，或在高级设置中填写新的凭据名称。')}</div>` : null}
      </div>` : null}
    </div>`}
    ${canAdopt ? html`
      <div><button type="button" onClick=${() => setModel(model)}>${t('Use this model', '使用此模型')}</button></div>` : null}
    ${!pi ? html`<div class="fields">
      <div class="field wide"><div class="field-label"><label for=${listId + '-thinking'}>${t('Thinking level', '思考强度')}</label></div>
        <${Choice} class="thinking-level" mode="segments" id=${listId + '-thinking'} disabled=${plan && !subscription} value=${currentThinking} onChange=${event => { const value = event.currentTarget.value; const next = { ...model }; if (value) next.thinkingLevel = value; else delete next.thinkingLevel; setModel(next); }}>
          <option value="">${t('Model default', '模型默认')}</option>
          ${thinking.map(level => {
            const unsupported = supportedSet && !supportedSet.has(level);
            return html`<option value=${level} disabled=${Boolean(unsupported && currentThinking !== level)}>${thinkingLabel(level)}${unsupported ? t(' (unsupported)', '（不支持）') : ''}</option>`;
          })}
        <//>
        <div class="field-help">${supportedLevels
          ? t(`Supported by this model: ${supportedLevels.join(', ')}.`, `当前模型支持：${supportedLevels.map(thinkingLabel).join('、')}。`)
          : t('Reasoning models use the nearest supported level.', '推理模型会使用最接近的可用档位。')}</div>
      </div>
    </div>` : null}
    ${main ? html`<${ModelGuide} />` : null}
    ${!pi && (providers.error || catalog.error) ? html`<${Loading} state=${providers.error ? providers : catalog} />` : null}
    ${!pi && !oauth && (!plan || subscription && custom) ? html`<details class="advanced-model">
      <summary>${t('Advanced settings', '高级设置')}<span>${subscription ? t('Model capabilities', '模型能力') : t('Sampling, key name, limits & compatibility', '采样参数、凭据名称、用量限制与兼容性')}</span></summary>
      ${!subscription ? html`<${SamplingFields} form=${fields} path=${path} api=${model.api ?? selectedCatalog?.api ?? resolvedUse?.api} temperatureOmitted=${resolvedUse?.temperatureOmitted} />` : null}
      <div class="fields">
        ${!subscription && (!keyless || !local) ? html`<${ConfigField} form=${routeForm} path=${`${path}.apiKeyEnv`} label=${t('Credential name', '凭据名称')} help=${t('Enter the name only. Save the value with Set key.', '这里只填名称，密钥值请通过「填写密钥」保存。')} />` : null}
      ${custom ? html`
        <div class="field"><div class="field-label"><label>${t('Input', '输入能力')}</label></div><div class="row">
          ${['text', 'image', 'audio', 'video', 'pdf'].map(kind => html`<label class="check"><input type="checkbox" checked=${input.includes(kind)} onChange=${event => setModel({ ...model, input: event.currentTarget.checked ? [...new Set([...input, kind])] : input.filter(item => item !== kind) })} />${kind}</label>`)}</div></div>
        <${ConfigField} form=${fields} path=${`${path}.contextWindow`} type="int" label=${t('Context window (tokens)', '上下文窗口（tokens）')} />
        <${ConfigField} form=${fields} path=${`${path}.maxTokens`} type="int" label=${t('Largest output (tokens)', '最大输出（tokens）')} />
        <${ConfigField} form=${fields} path=${`${path}.reasoning`} type="bool" label=${t('Reasoning model', '推理模型')} />` : null}
        ${!subscription ? html`${custom ? html`<${ConfigField} form=${fields} path=${`${path}.baseModel`} label=${t('Catalog template (optional)', '内置目录模板（可选）')} placeholder=${t('provider/model-id', '供应商/模型 ID')} help=${t('Override automatic catalog template matching.', '覆盖自动匹配的内置目录模板。')} />` : null}
        <${ConfigField} form=${fields} path=${`${path}.cacheRetention`} type="select" options=${cacheRetentions()} label=${t('Prompt cache retention', '提示词缓存策略')} help=${t('Controls provider prompt caching (default: short).', '控制供应商提示词缓存（默认 short）。')} />
        ${path !== 'compaction.model' ? html`<${ConfigField} form=${fields} path=${`${path}.deferredTools`} type="select" options=${deferredModes()} label=${t('Deferred tools', '低频工具按需加载')} help=${t('Auto loads seldom-used tools on demand. In-place-only requires a gateway that supports adding tools mid-conversation. Choose never to declare all tools up front.', 'auto 按需加载低频工具。in-place-only 仅用于支持对话中增量声明的网关。never 在启动时声明全部工具。')} />` : null}
        <${ConfigField} form=${fields} path=${`${path}.maxRetries`} type="int" placeholder="2" label=${t('Transient retries', '瞬时错误重试次数')} help=${t('Automatic retries on 429/5xx/network errors (0–10, default 2).', '遇到 429/5xx/网络波动时的自动重试次数（0–10，默认 2）。')} />
        <${ConfigField} form=${fields} path=${`${path}.maxRetryDelayMs`} type="ms" min=${0} max=${600000} label=${t('Maximum retry delay', '最长重试等待时间')} help=${t('Caps the wait requested by the provider. Defaults to 60 seconds.', '限制按供应商要求等待重试的时间，默认 60 秒。')} />
        <${ConfigField} form=${fields} path=${`${path}.mergeConsecutiveUsers`} type="bool" label=${t('Merge consecutive user turns', '合并连续用户消息')} help=${t('Enable for gateways that reject back-to-back user messages.', '当网关拒绝连续 user 消息时开启。')} />
        <${ConfigField} form=${fields} path=${`${path}.compat`} type="json" label="compat" help=${custom && gemini(model.api) ? t('Leave empty for Gemini native.', 'Gemini 原生格式请留空。') : t('Optional gateway compatibility overrides.', '可选的网关兼容参数覆盖。')} />` : null}
      </div>
      ${!subscription && (model.reasoning || selectedCatalog?.reasoning || model.thinkingBudgets || model.thinkingLevelMap
        || fields.buffers[path + '.thinkingBudgets'] || fields.buffers[path + '.thinkingLevelMap']) ? html`
        <details class="advanced-model">
          <summary>${t('Reasoning overrides', '推理参数覆盖')}<span>${t('Token budgets & level mapping', '思考预算与档位映射')}</span></summary>
          <div class="fields">
            <${ConfigField} form=${fields} path=${path + '.thinkingBudgets'} type="json" label=${t('Thinking budgets (tokens)', '各档思考预算（tokens）')}
              help=${t('For budget-based models. Use positive integers for minimal, low, medium or high. Example: {"low": 1024}', '仅适用于按 token 分配思考预算的模型。可设置 minimal、low、medium、high，值为正整数，例如 {"low": 1024}。')} />
            <${ConfigField} form=${fields} path=${path + '.thinkingLevelMap'} type="json" label=${t('Thinking level mapping', '思考档位映射')}
              help=${t('Map a level to the provider’s name. Use null for unsupported levels, e.g. {"max": null}.', '将档位映射到供应商使用的名称。不支持的档位填 null，例如 {"max": null}。')} />
          </div>
        </details>` : null}
    </details>` : null}
  <//>`;
}

function Endpoint({ form, profiles, section, title, help, fields, testable }) {
  // A disabled embedding has no effective key. A draft with its key cleared
  // will use the enabled default on save, even when the old file named a key.
  const { baseUrl, model, dimensions, timeoutMs, apiKeyEnv } = form.draft[section] ?? {};
  const current = { baseUrl, model, dimensions, timeoutMs, apiKeyEnv: apiKeyEnv || 'MODEL_API_KEY' };
  const conflict = form.binding(current) === 'conflict';
  const reserved = isPlan(current) || !!piCredential(current.apiKeyEnv);
  const [models, setModels] = useTargetResult([current.baseUrl, current.apiKeyEnv, form.requestVersion]);
  const [test, setTest] = useTargetResult([current, form.requestVersion]);
  const pick = profile => form.set(section, { ...form.draft[section], baseUrl: profile.baseUrl, apiKeyEnv: profile.apiKeyEnv });
  const run = async () => {
    if (reserved || conflict) return;
    setTest({ running: true });
    try { setTest(await api(`/api/test/${section}`, { method: 'POST', body: { [section]: current } })); } catch (error) { setTest({ error: error.message }); }
  };
  return html`<${Card} title=${title} actions=${html`<${FromProvider} profiles=${profiles.filter(profile => profile.api !== 'google-generative-ai')} onPick=${pick} />
      <button class="ghost" disabled=${reserved || conflict} onClick=${() => listModels(form, { id: section, name: section, api: 'openai-completions', baseUrl: current.baseUrl, apiKeyEnv: current.apiKeyEnv }, setModels)}>${t('List models', '获取模型列表')}</button>
      ${testable ? html`<button disabled=${reserved || conflict || test?.running} onClick=${run}>${t('Test', '测试')}</button>` : null}`}>
    <p class="muted small">${conflict ? bindingConflict() : help}</p>
    ${test && !test.running ? test.error ? html`<p class="note error">${test.error}</p>` : html`<p class="note ok">${t(`${test.dimensions} dimensions in ${test.ms} ms`, `${test.ms} 毫秒，${test.dimensions} 维`)}</p>` : null}
    <div class="fields">
      <${ConfigField} form=${form} path=${`${section}.enabled`} type="bool" label=${t('On', '启用')} />
      <${ConfigField} form=${form} path=${`${section}.baseUrl`} label=${t('Base URL', '接口地址')} />
      <div class="field"><div class="field-label"><label>${t('Model', '模型')}</label></div><input list=${`${section}-models`} value=${form.get(`${section}.model`) ?? ''} placeholder=${form.effective[section]?.model ?? ''} onInput=${event => form.set(`${section}.model`, event.currentTarget.value || undefined)} spellcheck="false" /><${ModelList} id=${`${section}-models`} models=${models} value=${form.get(`${section}.model`)} /></div>
      <${ConfigField} form=${form} path=${`${section}.apiKeyEnv`} placeholder="MODEL_API_KEY" label=${t('Credential name', '凭据名称')}
        help=${t(`Listing and testing use ${current.apiKeyEnv}.`, `获取列表和测试将使用 ${current.apiKeyEnv}。`)} />
      ${fields.map(field => html`<${ConfigField} form=${form} ...${{ ...field, path: `${section}.${field.path}` }} />`)}
    </div>
  <//>`;
}

function RerankSettings({ form, profiles, role }) {
  const chat = role === 'rerank';
  const path = 'embedding.' + role;
  const embedding = form.draft.embedding ?? {};
  const settings = embedding[role] ?? {};
  // Inheritance is from the current draft, even after clearing a saved override.
  const defaults = chat ? {
    baseUrl: embedding.baseUrl ?? '', apiKeyEnv: embedding.apiKeyEnv || 'MODEL_API_KEY',
    timeoutMs: 2000, candidates: 18, temperature: 0, maxTokens: 200, disableThinking: true,
    generateDescriptions: true, descriptionMaxTokens: 1800, descriptionTimeoutMs: Math.max(15000, 5 * (settings.timeoutMs ?? 2000)),
  } : { api: 'flat', timeoutMs: 2000 };
  const [test, setTest, execute] = useTargetResult([form.hash, form.credentialRevision, embedding]);
  const saved = !form.revisionReview.blocked && embedding.enabled && settings.enabled
    && JSON.stringify(embedding) === JSON.stringify(form.raw.embedding);
  const run = () => execute(async () => {
    if (!saved) return;
    setTest({ running: true });
    try {
      setTest(await api('/api/test/rerank', { method: 'POST', sensitive: true, timeout: (settings.timeoutMs ?? 2000) + 5000,
        body: { role, configHash: form.hash, secretRevision: form.credentialRevision } }));
    } catch (error) { if (setTest({ error: error.message })) form.revisionReview.reject(error); }
  });
  const pick = profile => form.set(path, { ...settings, baseUrl: profile.baseUrl, apiKeyEnv: profile.apiKeyEnv });
  const field = (key, label, props = {}) => html`<${ConfigField} key=${key} form=${form} path=${path + '.' + key} defaultValue=${defaults[key]} label=${label} ...${props} />`;
  return html`<${Card} class="recall-editor" title=${chat ? t('Spontaneous recall · Chat reranker', '自动回忆精排（聊天模型）') : t('Deliberate recall · Rerank API', '主动检索重排（Rerank API）')}
    actions=${settings.enabled ? html`
      ${chat ? html`<${FromProvider} profiles=${profiles.filter(p => p.api === 'openai-completions')} onPick=${pick} />` : null}
      <button disabled=${!saved || test?.running} onClick=${run}>${test?.running ? t('Testing…', '测试中…') : t('Test saved settings', '测试已保存配置')}</button>` : null}>
    <p class="muted small">${chat
      ? t('A chat model selects memories from recent conversation and candidate excerpts. On failure, recall uses vector matches.', '把近期对话和候选记忆片段交给聊天模型筛选。请求失败时沿用向量匹配结果。')
      : t('A reranker receives a search query and matching memory excerpts. It only changes the order. On failure, local ordering is kept.', '主动搜索时，把查询和命中的记忆片段交给重排服务调整顺序。请求失败时保留本地排序。')}</p>
    ${field('enabled', chat ? t('Enable chat reranking', '启用自动精排') : t('Enable search reranking', '启用检索重排'), { type: 'bool' })}
    ${settings.enabled ? html`
      ${!embedding.enabled ? html`<p class="note warn">${t('Enable embeddings above to use this reranker.', '需开启上方的 Embedding 才能使用此重排服务。')}</p>` : null}
      ${test?.error ? html`<p class="note error">${test.error}</p>` : test?.ms != null ? html`<p class="note ok">${t(`Test passed in ${test.ms} ms.`, `测试通过，耗时 ${test.ms} 毫秒。`)}</p>` : null}
      <div class="fields">
        ${field('model', t('Model ID', '模型 ID'))}
        ${chat ? field('baseUrl', t('Base URL', '接口地址'), { help: t('Leave blank to use the embedding URL.', '留空沿用 Embedding 的接口地址。') })
          : field('url', t('Full rerank URL', '完整重排地址'), { placeholder: 'https://api.example.com/v1/rerank' })}
        ${field('apiKeyEnv', t('Credential name', '凭据名称'), { help: chat
          ? t('Leave blank to use the embedding key. Set a separate name for a different service.', '留空沿用 Embedding 的凭据。使用其他服务时请单独填写凭据名称。')
          : t('Required. This endpoint does not inherit the embedding key.', '必填，此接口不会继承 Embedding 凭据。') })}
        ${chat ? field('candidates', t('Candidate memories', '候选记忆数'), { type: 'int', min: 4, max: 40, help: t('4–40 before selection.', '筛选前的候选数量，范围 4～40。') })
          : field('api', t('API format', '接口格式'), {
            form: { ...form, get: key => searchRerankFormat(form.get(key)) },
            type: 'select', options: [['flat', t('Flat', '扁平格式')], ['nested', t('Nested', '嵌套格式')]],
            help: t('Flat uses query, documents and results at the top level. Nested uses input, parameters and output.results.',
              '扁平格式把 query、documents 和返回的 results 放在顶层。嵌套格式使用 input、parameters 和 output.results。'),
          })}
        ${field('timeoutMs', t('Timeout', '超时'), { type: 'ms', min: 1 })}
        ${chat ? field('temperature', t('Temperature', '温度（Temperature）'), { type: 'number', min: 0, max: 2, help: t('0–2 for both selection and descriptions.', '范围 0～2，精排与后台摘要共用。') }) : null}
        ${chat ? field('generateDescriptions', t('Backfill descriptions', '后台补写摘要'), { type: 'bool', wide: true, help: t('Sends the text of memories missing descriptions to this model.', '会把缺少摘要的记忆正文发送给这个模型。') }) : null}
      </div>
      ${chat ? html`<details class="advanced-model">
        <summary>${t('Advanced settings', '高级设置')}<span>${t('Reasoning, output & descriptions', '思考、输出与后台摘要')}</span></summary>
        <div class="fields">
          ${field('maxTokens', t('Selection output limit (tokens)', '精排输出上限（tokens）'), { type: 'int', min: 1 })}
          ${field('disableThinking', t('Disable thinking', '关闭思考'), { type: 'bool' })}
          ${field('thinkingFormat', t('Thinking switch format', '关闭思考的字段'), { type: 'select', options: [['', t('Auto', '自动')], ['enable_thinking', 'enable_thinking'], ['thinking', 'thinking']], help: t('Used only when thinking is disabled.', '仅在关闭思考时使用。') })}
          ${field('allowed_openai_params', t('Gateway passthrough parameters', '网关透传参数'), { type: 'list', help: t('One name per line, e.g. thinking. Leave blank to omit allowed_openai_params.', '每行一个参数名，例如 thinking。留空不发送 allowed_openai_params。') })}
          ${field('descriptionMaxTokens', t('Description output limit (tokens)', '摘要输出上限（tokens）'), { type: 'int', min: 1 })}
          ${field('descriptionTimeoutMs', t('Description timeout', '摘要超时'), { type: 'ms', min: 1 })}
        </div>
      </details>` : null}
    ` : null}
  <//>`;
}

function Secrets({ secrets, refresh, active, editing, setOpen, review }) {
  const [value, setValue] = useState('');
  const [reveal, setReveal] = useState(false);
  const [busy, run] = useOperation();
  const [error, setError] = useState(null);
  useUnsavedChanges(Boolean(value));
  const frozen = useRef(null);
  if (review.blocked || !editing) frozen.current = null;
  else frozen.current ??= secrets.data.revision;
  if (review.blocked) return null;
  const setEditing = next => { setError(null); setValue(''); setReveal(false); setOpen(next); };
  // Typing a new variable's name keeps the value already entered.
  const rename = name => setOpen({ ...editing, name });
  const write = (name, next) => run('save', async () => {
    setError(null);
    const pi = piCredential(name);
    if (pi) { setError(new Error(t(`Use ${pi.label} sign-in instead.`, `请使用 ${pi.label} 登录。`))); return; }
    if (name?.trim() === CHATGPT) { setError(new Error(t('Use ChatGPT sign-in instead.', '请使用 ChatGPT 登录。'))); return; }
    if (name?.trim() === DEEPSEEK_OAUTH) { setError(new Error(t('Use DeepSeek sign-in instead.', '请使用 DeepSeek 登录。'))); return; }
    try {
      const saved = await api('/api/secrets', { method: 'PUT', timeout: 30_000, sensitive: name === DEEPSEEK_KEY, body: { name, value: next, revision: frozen.current ?? secrets.data.revision } });
      secrets.set(saved);
      setEditing(null);
      refresh?.();
      toast(next === null
        ? t(`Disabled ${name}. Restart to apply.`, `已停用 ${name}，重启后生效。`)
        : t(`Saved ${name}. Restart to apply.`, `已保存 ${name}，重启后生效。`), 'ok');
    } catch (err) { setReveal(false); if (!review.reject(err)) setError(err); }
  });
  const remove = name => run('remove', async () => {
    setError(null);
    try {
      const saved = await api('/api/secrets', { method: 'DELETE', timeout: 30_000, body: { name, revision: secrets.data.revision } });
      secrets.set(saved);
      if (editing?.name === name) setEditing(null);
      refresh?.();
      toast(t(`Removed ${name} from the credential file.`, `已从凭据文件中移除 ${name}。`), 'ok');
    } catch (err) { setReveal(false); if (!review.reject(err)) setError(err); }
  });
  const warning = error ? html`<div role="alert" class="note error">${error.message}</div>` : null;
  const storage = {
    system: t('Encrypted locally with your system account.', '已加密保存在本地，由系统账号解锁。'),
    password: t('Encrypted locally with your vault password.', '已加密保存在本地，由凭据库密码解锁。'),
    file: t('Encrypted locally with an external key file.', '已加密保存在本地，由外部密钥文件解锁。'),
  }[secrets.data.vaultProvider] ?? t('Saved in a local plaintext file.', '保存在本地明文文件中。');
  return html`${active ? html`<${Card} title=${t('Credentials', '凭据')} actions=${html`<button onClick=${() => setEditing({ name: '', fresh: true })}>${t('Add credential', '添加凭据')}</button>`}>
    <p class="muted small">${storage} ${t('Tests use new keys as soon as you save them.', '测试会立即使用新保存的密钥。')}</p>
    <details class="file-location"><summary>${t('Credential file', '凭据文件')}</summary><code>${secrets.data.file}</code></details>
    ${!editing ? warning : null}
    <div class="table-wrap credential-table-wrap"><table class="table credential-table"><thead><tr><th>${t('Name', '名称')}</th><th>${t('Used by', '用于')}</th><th>${t('Status', '状态')}</th><th>${t('Source', '来源')}</th><th></th></tr></thead><tbody>
      ${secrets.data.entries.filter(secret => secret.name !== CHATGPT && secret.name !== DEEPSEEK_OAUTH && !piCredential(secret.name)).map(secret => html`<tr><td class="mono nowrap">${secret.name}</td><td><div class="row wrap badge-group">${secret.usedBy.map(use => html`<${Badge}>${use}<//>`)}</div></td>
        <td class="nowrap">${secret.set ? html`<span class="mono">${secret.value}</span>`
          : secret.source === 'file'
            ? html`<${Badge} kind="warn">${t('disabled', '已停用')}<//>`
            : html`<${Badge}>${t('not set', '未设置')}<//>`}</td>
        <td class="nowrap">${({ environment: t('External environment', '外部环境'), file: t('Credential file', '凭据文件'), missing: '—' })[secret.source]}</td>
        <td class="nowrap">${secret.writable ? html`<button class="ghost tiny" disabled=${Boolean(busy)} onClick=${() => setEditing(secret)}>${secret.set ? t('Replace', '更换') : t('Set', '设置')}</button>
          ${secret.set ? html`<button class="ghost tiny danger" disabled=${Boolean(busy)} onClick=${async () => await confirmAction(t(`Disable ${secret.name}?`, `停用 ${secret.name}？`), t('Disable', '停用'), true) && write(secret.name, null)}>${t('Disable', '停用')}</button>` : null}
          ${secret.source === 'file' && (!secret.set || secret.usedBy.length === 0) ? html`<button class="ghost tiny danger" disabled=${Boolean(busy)} onClick=${async () => await confirmAction(t(`Remove ${secret.name} from the credential file?`, `从凭据文件中移除 ${secret.name}？`), t('Remove', '移除'), true) && remove(secret.name)}>${t('Remove', '移除')}</button>` : null}` : html`<span class="muted small">${t('Read-only', '只读')}</span>`}</td></tr>`)}
    </tbody></table></div>
  <//>` : null}
    ${editing ? html`<${Modal} busy=${Boolean(busy)} title=${editing.fresh ? t('Add a credential', '添加凭据') : editing.name} onClose=${() => setEditing(null)}
      footer=${html`<button class="ghost" disabled=${Boolean(busy)} onClick=${() => setEditing(null)}>${t('Cancel', '取消')}</button><button class="primary" disabled=${Boolean(busy) || !editing.name || !value.trim()} onClick=${() => write(editing.name, value)}>${busy === 'save' ? t('Saving…', '保存中…') : t('Save', '保存')}</button>`}>
      ${warning}
      ${!editing.fresh ? html`<p class="muted small">${t('Saving replaces this credential for every use. Restart the service to apply it.', '保存后，使用此凭据的功能会在服务重启后改用新值。')}</p>` : null}
      ${editing.fresh ? html`<div class="field"><div class="field-label"><label>${t('Name', '名称')}</label></div><input class="mono" aria-label=${t('Credential name','凭据名称')} disabled=${Boolean(busy)} value=${editing.name} onInput=${event => rename(event.currentTarget.value.trim())} placeholder="MY_API_KEY" /></div>` : null}
      <div class="field"><div class="field-label"><label>${t('Value', '值')}</label></div><div class="row"><input class="mono" aria-label=${t('Value','值')} disabled=${Boolean(busy)} type=${reveal ? 'text' : 'password'} autocomplete="off" value=${value} onInput=${event => setValue(event.currentTarget.value)} />
        <button class="ghost tiny" onClick=${() => setReveal(!reveal)}>${reveal ? t('Hide', '隐藏') : t('Show', '显示')}</button></div></div>
    <//>` : null}`;
}

function appModelTitle({ instanceId, manifest, model }) {
  const title = t(model.title.en, model.title.zh);
  return manifest.traits?.multiInstance ? `${title} · ${instanceId}` : title;
}

function AppModelEditor({ form, profiles, item }) {
  const { appId, instanceId, role, manifest, model } = item;
  const { bindings } = model;
  const current = appModelEndpoint(form.draft, item);
  const saved = appModelEndpoint(form.raw, item);
  const raw = form.draft.apps?.[instanceId];
  const entry = raw && typeof raw === 'object' ? raw : { app: appId, enabled: current.enabled };
  const defaults = { settings: manifest.defaults };
  const compatible = model.protocol === 'openai-compatible';
  const target = { provider: role, api: 'openai-completions', baseUrl: current.baseUrl, apiKeyEnv: current.apiKeyEnv };
  const listing = compatible && saved.explicitBinding && { ...saved, provider: role, api: target.api };
  const binding = form.binding(target, listing);
  const canList = listing && current.explicitBinding && safeSame(saved, current) && binding === 'matched';
  const [models, setModels] = useTargetResult([canList, current.baseUrl, current.apiKeyEnv, form.requestVersion]);
  // Only schema-checked paths relative to this instance can be contributed.
  // Preserve permissions, unspecified settings and the distinction between defaults and overrides.
  const update = changes => {
    let next = entry;
    for (const [path, value] of Object.entries(changes)) next = setPath(next, path, value);
    form.set('apps.' + instanceId, next);
  };
  const pick = profile => update({ [bindings.baseUrl]: profile.baseUrl, [bindings.credential]: profile.apiKeyEnv });
  const list = () => canList && listModels(form, {
    id: role, name: role, api: target.api, baseUrl: target.baseUrl, apiKeyEnv: target.apiKeyEnv,
  }, setModels);
  const id = role + '-app-';
  const value = getPath(entry, bindings.model) ?? '';
  return html`<${Card} title=${appModelTitle(item)} actions=${html`
    ${compatible && html`<${FromProvider} profiles=${profiles.filter(p => p.api === 'openai-completions')} onPick=${pick} />
      <button class="ghost" disabled=${!canList} onClick=${list}>${t('List models', '获取模型列表')}</button>`}
    <a class="button ghost tiny" href=${form.raw?.apps?.[instanceId] != null
      ? '#/apps/active/' + encodeURIComponent(instanceId) : '#/apps/catalog/' + encodeURIComponent(appId)}>${t('Manage in Apps', '在应用页管理')}</a>`}>
    <p class="muted small">${appId} · ${model.capability}</p>
    ${binding === 'conflict' ? html`<p class="note warn">${bindingConflict()}</p>` : compatible && !canList && html`
      <p class="muted small">${t('To list models, enable the app and save its base URL and credential name.', '如需获取模型列表，请启用应用并保存接口地址和凭据名称。')}</p>`}
    <div class="fields">
      <div class="field field-bool">
        <div class="field-label"><${FieldLabel} id=${id + 'enabled'} toggle>${t('Enabled', '启用应用')}<//></div>
        <div class="field-control"><${Toggle} id=${id + 'enabled'} value=${current.enabled} onChange=${enabled => update({ enabled })} /></div>
      </div>
      <div class="field">
        <div class="field-label"><label for=${id + 'url'}>${t('Base URL', '接口地址')}</label></div>
        <input id=${id + 'url'} value=${getPath(entry, bindings.baseUrl) ?? ''} placeholder=${getPath(defaults, bindings.baseUrl) ?? ''} spellcheck="false"
          onInput=${event => update({ [bindings.baseUrl]: event.currentTarget.value || undefined })} />
      </div>
      <div class="field">
        <div class="field-label"><label for=${id + 'model'}>${t('Model ID', '模型 ID')}</label></div>
        <input id=${id + 'model'} list=${compatible ? role + '-models' : undefined} value=${value} placeholder=${getPath(defaults, bindings.model) ?? ''} spellcheck="false"
          onInput=${event => update({ [bindings.model]: event.currentTarget.value || undefined })} />
        ${compatible && html`<${ModelList} id=${role + '-models'} models=${models} value=${String(value)} />`}
      </div>
      <div class="field">
        <div class="field-label"><label for=${id + 'token'}>${t('Credential env var (tokenEnv)', '凭据环境变量名（tokenEnv）')}</label></div>
        <input id=${id + 'token'} class="mono" value=${entry.tokenEnv ?? ''} placeholder=${current.fallback} spellcheck="false"
          onInput=${event => update({ [bindings.credential]: event.currentTarget.value.trim() || undefined })} />
      </div>
    </div>
    ${model.fields?.length > 0 && html`<${ContributedFields} form=${form} instanceId=${instanceId} appId=${appId}
      manifest=${manifest} contribution=${model} kind="model" />`}
  <//>`;
}

// Tabs handles selection, deep links and the arrow/Home/End keys. These
// controls expose overflow even on devices with invisible scrollbars.
function ModelRoleTabs({ value, onChange, tabs }) {
  const row = useRef(null);
  const [overflow, setOverflow] = useState(false);
  const [start, setStart] = useState(true);
  const [end, setEnd] = useState(false);
  useEffect(() => {
    const container = row.current;
    const bar = container.querySelector('.tabs');
    const update = () => {
      setStart(bar.scrollLeft <= 1);
      setEnd(bar.scrollLeft + bar.clientWidth >= bar.scrollWidth - 1);
    };
    const resize = () => {
      setOverflow(bar.scrollWidth > container.clientWidth);
      const selected = bar.querySelector('[aria-selected="true"]');
      if (selected && bar.scrollWidth > bar.clientWidth) {
        const item = selected.getBoundingClientRect(), view = bar.getBoundingClientRect();
        if (item.left < view.left || item.right > view.right) bar.scrollLeft += item.left - view.left;
      }
      update();
    };
    resize();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
    observer?.observe(bar);
    bar.addEventListener('scroll', update);
    return () => { observer?.disconnect(); bar.removeEventListener('scroll', update); };
  }, []);
  const scroll = direction => {
    const bar = row.current.querySelector('.tabs');
    bar.scrollBy(direction * bar.clientWidth * 0.75, 0);
  };
  return html`<div class="model-tabs" ref=${row}>
    ${overflow && html`<button type="button" class="icon ghost" disabled=${start} onClick=${() => scroll(-1)}
      aria-label=${t('Scroll tabs left', '向左滚动标签')}><${Icon} name="previous" /></button>`}
    <${Tabs} ariaLabel=${t('Model roles', '模型用途')} value=${value} onChange=${onChange} tabs=${tabs} />
    ${overflow && html`<button type="button" class="icon ghost" disabled=${end} onClick=${() => scroll(1)}
      aria-label=${t('Scroll tabs right', '向右滚动标签')}><${Icon} name="next" /></button>`}
  </div>`;
}

function SetupSignIn({ overview }) {
  const [provider, setProvider] = useState('openai');
  const pi = piProvider(provider);
  const account = usePiAccounts(pi).get(pi);
  const session = useChatGPT({ enabled: !pi, setup: true, directory: false, overview });
  return html`<${Card} title=${t('Sign in to a plan', '登录订阅账号')}>
    <${Choice} mode="search" id="setup-account" aria-label=${t('Account provider', '账号服务商')} value=${provider}
      onChange=${event => setProvider(event.currentTarget.value)}>
      <option value="openai">ChatGPT</option>
      ${piProviders.map(item => html`<option key=${item.provider} value=${item.provider}>${item.label}</option>`)}
    <//>
    ${pi ? html`<${PiPanel} account=${account} />` : html`<${ChatGPTPanel} session=${session} />`}
    <a href="#/overview">${t('Initialize from Overview first', '先到总览创建配置')}</a>
  <//>`;
}

export function ModelsPage(props) {
  // Never drop an existing draft or silently enter initial setup after file loss.
  const configured = useRef(false);
  if (props.overview?.onboarding?.configExists !== false) configured.current = true;
  const title = t('Models & credentials', '模型与凭据');
  if (!configured.current) return html`<${PageHeader} title=${title} /><${SetupSignIn} overview=${props.overview} />`;
  return html`
    <${PageHeader} title=${title}
      description=${t('Tests use the selected credential. Restart to apply saved changes.', '测试使用所选凭据。保存后重启生效。')}>
      ${(!props.subtab || ['main', 'review'].includes(props.subtab)) && html`<a class="button ghost"
        href=${props.subtab === 'review' ? '#/workbench/eval/review' : '#/workbench/eval'}>${t('Evaluate model', '模型评测')}</a>`}
    <//>
    <${ConfiguredModels} ...${props} />`;
}

function ConfiguredModels({ subtab, refresh, overview, stale }) {
  const profiles = useAsync(signal => api('/api/providers', { signal }), [], { retainOnError: true });
  const form = useConfigDraft(profiles);
  const appModels = form.state.data?.appModels ?? [];
  form.appModels = appModels;
  const roles = [
    ['main', t('Primary', '主模型')], ['review', t('Review', '记忆复盘')], ['compaction', t('Compaction', '上下文压缩')],
    ['embedding', t('Embeddings', '向量检索')],
    ...appModels.map(item => [item.role, appModelTitle(item)]),
  ];
  const [tab, setTab] = useSection('models', subtab, [...roles.map(([id]) => id), 'providers', 'credentials']);
  // Keep existing deep links and return to the same role after managing shared settings.
  const section = tab === 'providers' || tab === 'credentials' ? tab : 'models';
  const lastRole = useRef('main');
  useEffect(() => { if (section === 'models') lastRole.current = tab; }, [section, tab]);
  const { secrets, revisionReview } = form;
  const [editing, editKey] = useState(null);
  const [preview, setPreview] = useState(null);
  Object.assign(form, { credentials: secrets.data?.entries ?? [], editKey, editingKey: Boolean(editing) });
  useUnsavedChanges(form.dirty);
  const catalogMeta = useAsync(() => api('/api/catalog'));
  const paths = modelPaths;
  const activePath = { main: 'model', review: 'review.model', compaction: 'compaction.model' }[tab];
  // Browsing affects only the active editor and its connection checks. An edit,
  // discard or role change returns the view to the actual configuration draft.
  const previewModel = preview && preview.path === activePath && preview.draft === form.draft ? preview.model : null;
  const activeModel = previewModel ?? (activePath && form.get(activePath));
  const discovery = useDiscovery(isLocalModel(activeModel) ? 'local' : activePath || form.dirty ? 'catalog' : null);
  const showingDeepSeek = activeModel?.provider === 'deepseek' && !activeModel.api;
  const changedDeepSeek = paths.filter(path => isDeepSeekOAuth(form.get(path))
    && JSON.stringify(form.get(path)) !== JSON.stringify(getPath(form.raw, path)));
  const deepSeek = useDeepSeek({
    enabled: Boolean(showingDeepSeek || paths.some(path => isDeepSeekOAuth(form.get(path)))),
    configHash: form.hash, secretRevision: form.credentialRevision, onSecrets: secrets.set, review: revisionReview,
  });
  const plans = paths.filter(path => isPlan(form.get(path)));
  const changedPlans = plans.filter(path => JSON.stringify(form.get(path)) !== JSON.stringify(getPath(form.raw, path)));
  const inheritsPlan = activePath && !form.get(activePath) && (tab === 'review'
    ? isPlan(form.get('model')) : isPlan(form.get('model')) || isPlan(form.get('review.model')));
  const showingPlan = Boolean(isPlan(activeModel) || inheritsPlan);
  const session = useChatGPT({ enabled: Boolean(!revisionReview.blocked && form.raw && form.credentialRevision && (showingPlan || changedPlans.length)),
    review: revisionReview, configHash: form.hash, secretRevision: form.credentialRevision, scope: showingPlan ? tab : 'draft', overview });
  const version = session?.view.version;
  const changedPi = paths.filter(path => piForModel(form.get(path))
    && JSON.stringify(form.get(path)) !== JSON.stringify(getPath(form.raw, path)));
  const inheritedPi = activePath && !activeModel ? [...new Set([
    piForModel(form.get('model')), tab === 'compaction' && piForModel(form.get('review.model')),
  ].filter(Boolean))] : [];
  const requiredPi = revisionReview.blocked ? [] : [piForModel(activeModel), ...inheritedPi, ...changedPi.map(path => piForModel(form.get(path)))];
  const piAccounts = usePiAccounts(...requiredPi);
  const piVersions = [...piAccounts.values()].map(account => [account.pi.provider, account.view.version]);
  form.piAccounts = piAccounts;
  form.deepSeek = deepSeek;
  form.requestVersion = [form.hash, form.credentialRevision, revisionReview.version, version, deepSeek.view.version, piVersions];
  const resolved = useModelAssignments(form.draft, [secrets.data?.revision, version, session?.view.status?.status, piVersions]);
  useEffect(() => { setPreview(null); }, [tab, form.hash, form.draft]);
  if (form.state.error || profiles.error && !profiles.data || secrets.error && !secrets.data) return html`
    <${Loading} state=${form.state.error ? form.state : profiles.error ? profiles : secrets} />
    <a href="#/config/raw">${t('Open configuration', '打开配置')}</a>`;
  if (form.state.data && !form.raw) return html`<p class="note error">${t('The configuration file needs repair.', '请先修复配置文件。')} <a href="#/config/raw">${t('Open configuration', '打开配置')}</a></p>`;
  if (!form.state.data || !profiles.data || !secrets.data) return html`<${Loading} state=${!form.state.data ? form.state : !profiles.data ? profiles : secrets} />`;
  if (!form.draft) return html`<${Loading} state=${form.state} />`;
  // Saved subscription profiles are never quick-fill API credentials (including
  // those synthesized by the server for a custom subscription model).
  const list = profiles.data.providers.filter(profile => !isPlan(profile) && !isDeepSeekOAuth(profile) && !piCredential(profile.apiKeyEnv));
  const keyed = list.filter(profile => profile.apiKeyEnv !== LOCAL_NO_AUTH);
  const savedTargets = savedModelTargets(form.raw, profiles.data.providers);
  form.discovery = discovery;
  form.wallet = model => walletTarget(model, savedTargets, form.credentials);
  const modelTarget = model => ({ apiKeyEnv: 'MODEL_API_KEY', provider: 'openai', ...model });
  // A listing may add its own saved endpoint, scoped to that role just like ProviderProfiles.
  form.binding = (model, listing) => credentialBinding(listing ? [...savedTargets, listing] : savedTargets, modelTarget(model));
  form.environment = model => canUseEnvironment(discovery, catalogMeta.data?.visionProviders, model, form.binding(model));
  const bound = model => {
    if (piCredential(model.apiKeyEnv)) return !!piForModel(model);
    if (isDeepSeekOAuth(model)) return model.provider === 'deepseek' && !model.api && !model.baseUrl;
    if (isPlan(model) || model.apiKeyEnv === LOCAL_NO_AUTH || form.environment(model)) return true;
    return form.binding(model) === 'matched';
  };
  form.canCheck = (model, requireVision = true) => {
    if (revisionReview.blocked || !bound(model)) return false;
    const pi = piForModel(model);
    return pi ? piAccounts.get(pi)?.available(model.id, requireVision) : !isDeepSeekOAuth(model) || deepSeek.ready();
  };
  // A new name can be bound before its key is set. An existing key may only
  // be used with its persisted target, including when saving without a test.
  form.canSave = model => !revisionReview.blocked && (bound(model) || (!isDeepSeekOAuth(model) && !piCredential(model.apiKeyEnv) && !!model.apiKeyEnv?.trim()
    && form.binding(model) !== 'conflict' && !form.credentials.some(entry => entry.name === model.apiKeyEnv && entry.set)));
  // Retaining a role in a whole-file save does not authorize its key for tests or new selections.
  const blockedPath = paths.find(path => {
    const model = form.get(path);
    if (!model || form.canSave(model)) return false;
    if (form.binding(model) !== 'conflict' || JSON.stringify(model) !== JSON.stringify(getPath(form.raw, path))) return true;
    const target = modelTarget(model);
    return addsModelCredentialUse(form.raw, form.draft, target.apiKeyEnv, appModels)
      && credentialBinding(savedModelTargets(form.draft, profiles.data.providers), target) !== 'matched';
  });
  for (const path of paths) form.blocked ||= samplingIssue(form.get(path), getPath(form.raw, path));
  if (blockedPath) {
    const model = modelTarget(form.get(blockedPath));
    const role = {
      model: t('Primary', '主模型'), 'review.model': t('Review', '记忆复盘'), 'compaction.model': t('Compaction', '上下文压缩'),
    }[blockedPath];
    form.blocked ||= form.binding(model) === 'conflict' ? `${role} · ${model.apiKeyEnv} · ${bindingConflict()}`
      : t('Choose a matching credential or a new name for the endpoint.', '请为此接口选择匹配的凭据或指定新凭据名。');
  }
  const assignments = resolved.data;
  const available = id => session?.ready() && session.view.entries?.some(entry => entry.slug === id);
  Object.assign(form, { session, version, activePath, visionProviders: catalogMeta.data?.visionProviders, overview, stale, available,
    preview: previewModel, previewSource: model => setPreview(model && { path: activePath, draft: form.draft, model }) });
  const independentKeyRequired = needsIndependentKey(form.draft, appModels);
  if (independentKeyRequired) form.blocked ||= independentKeyMessage();
  if (overview?.onboarding?.configExists === false) form.blocked ||= t('Check configuration.', '请修复配置。');
  if (changedPlans.length) {
    form.saveTarget = version;
    form.beforeSave = () => session.ensure(version);
    if (!changedPlans.every(path => available(form.get(path).id))) {
      form.blocked ||= t('Check the selected ChatGPT models.', '请核对所选的 ChatGPT 模型。');
    }
  }
  if (previewModel) form.blocked ||= t('Return to the draft or choose a model before saving.', '请先返回草稿或选择模型，再保存。');
  if (changedDeepSeek.length) {
    form.saveTarget = JSON.stringify([version, deepSeek.view.version, form.credentialRevision]);
    if (!deepSeek.ready() || changedDeepSeek.some(path => !form.get(path).id)) {
      form.blocked ||= t('Check the DeepSeek account and model.', '请核对 DeepSeek 账号和模型。');
    }
  }
  if (changedPi.length) {
    form.saveTarget = JSON.stringify([form.saveTarget, piVersions]);
    for (const path of changedPi) {
      const model = form.get(path);
      const pi = piForModel(model);
      if (!piAccounts.get(pi)?.available(model.id, path !== 'compaction.model')) {
        form.blocked ||= t(`Check your ${pi.label} sign-in and model.`, `请核对 ${pi.label} 登录状态和模型。`);
      }
    }
  }
  const compatKeysByApi = catalogMeta.data?.compatKeysByApi;
  const uses = assignments?.readiness?.uses ?? [];
  const mainUse = uses.find(item => item.owner === 'main' && item.purpose === 'thought');
  const reviewUse = uses.find(item => item.owner === 'review' && item.purpose === 'review');
  const compactionUse = uses.find(item => item.owner === 'main' && item.purpose === 'compaction');
  const reviewTargets = assignments ? [{ label: t('Review', '复盘'), model: assignments.review.thinking, source: assignments.review.thinkingSource }] : [];
  const summaryTargets = assignments ? ['main', 'review'].map(owner => ({ label: owner === 'main' ? t('Primary context', '主思考上下文') : t('Review context', '复盘上下文'), model: { ...assignments[owner].compaction, thinkingLevel: assignments[owner].compactionThinkingLevel }, source: assignments[owner].compactionSource })) : [];
  return html`
    <${Tabs} value=${section} onChange=${next => setTab(next === 'models' ? lastRole.current : next)} tabs=${[
      ['models', t('Models', '模型配置')], ['providers', t('Providers', '供应商')],
      ['credentials', t('Credentials', '凭据'), secrets.data.entries.length],
    ]} />
    ${section === 'models' && html`<${ModelRoleTabs} value=${tab} onChange=${setTab} tabs=${roles} />`}
    ${[profiles, secrets].map(state => state.error ? html`<${Loading} state=${state} />` : null)}
    ${inheritsPlan ? html`<${ChatGPTPanel} session=${session} />` : null}
    ${inheritedPi.map(pi => html`<${PiPanel} key=${pi.provider} account=${piAccounts.get(pi)} />`)}
    ${!showingDeepSeek ? html`<${DeepSeekPanel} session=${deepSeek} />` : null}
    ${independentKeyRequired ? html`<p class="note warn">${independentKeyMessage()} <a href="#/config/raw">${t('Open configuration', '打开配置')}</a></p>` : null}
    ${resolved.error ? html`<p class="note error">${resolved.error.message}</p>` : assignments?.readiness.problems.length
      ? html`<div class="note warn">${plans.length && session?.view.status?.status !== 'ok'
        ? t('Check the ChatGPT account and model settings before starting.', '启动前请检查 ChatGPT 账号和模型配置。')
        : assignments.readiness.problems.map(problem => html`<div>${problem}</div>`)}</div>` : null}
    ${assignments?.readiness.warnings?.length ? html`<div class="note warn">${assignments.readiness.warnings.map(warning => html`<div>${warning}</div>`)}</div>` : null}
    <div hidden=${tab !== 'providers'}><${Providers} profiles=${profiles} secrets=${secrets.data.entries} form=${form} assignments=${assignments} compatKeysByApi=${compatKeysByApi} /></div>
    <div hidden=${tab !== 'main'}><${ModelEditor} form=${form} profiles=${list} resolvedUse=${mainUse} compatKeysByApi=${compatKeysByApi} /></div>
    <div hidden=${tab !== 'review'} class="stack">
      <${ModelRole} form=${form} profiles=${list} path="review.model" title=${t('Memory review', '记忆复盘')} help=${t('Follows the primary model unless configured independently. Reviews share their persona and memory and cannot send messages.', '默认跟随主模型，也可以独立配置。复盘共享 TA 的人格与记忆，不能发送消息。')} targets=${reviewTargets} resolvedUse=${reviewUse} compatKeysByApi=${compatKeysByApi} />
      <${Card} title=${t('Review context', '复盘上下文')}><div class="fields">
        <${ConfigField} form=${form} path="review.limits.contextTokens" type="int" label=${t('Context window used (tokens)', '使用的上下文窗口（tokens）')} placeholder=${form.get('limits.contextTokens') ?? form.effective.limits?.contextTokens} help=${t('Unset follows the primary context cap.', '不设置则跟随主思考窗口上限。')} />
        <${ConfigField} form=${form} path="review.limits.outputReserveTokens" type="int" label=${t('Output reserve (tokens)', '输出预留（tokens）')} placeholder=${form.get('limits.outputReserveTokens') ?? form.effective.limits?.outputReserveTokens} help=${t('Unset follows the primary output reserve.', '不设置则跟随主思考输出预留。')} />
      </div><//>
    </div>
    <div hidden=${tab !== 'compaction'} class="stack">
      <${ModelRole} form=${form} profiles=${list} path="compaction.model" title=${t('Context compaction', '上下文压缩')} help=${t('By default, each context uses its own model for summaries. An independent model summarizes both contexts and may be text-only.', '默认各自使用所属上下文的模型。独立配置后，主思考和复盘都由指定模型生成摘要，支持纯文本模型。')} targets=${summaryTargets} resolvedUse=${compactionUse} compatKeysByApi=${compatKeysByApi} />
      <${Card} title=${t('Summary budget', '摘要预算')}><div class="fields">
        <${ConfigField} form=${form} path="compaction.strategy" type="select" label=${t('Primary context compaction', '主会话压缩方式')}
          options=${[['auto', t('Automatic', '自动')], ['summary', t('Text summary', '文本摘要')]]}
          help=${t('Automatic uses native compaction on the Astra ChatGPT subscription. Other models and explicit summary models use text.', '自动模式下，Astra 的 ChatGPT 订阅使用原生压缩。其他模型或单独指定压缩模型时使用文本摘要。')} />
        <${ConfigField} form=${form} path="compaction.contextTokens" type="int" label=${t('Summary request window (tokens)', '摘要请求窗口（tokens）')} help=${t('Unset follows each owner. The generated summary must still fit that owner’s context.', '不设置则跟随各自上下文。生成结果仍须符合原上下文的预算。')} />
        <${ConfigField} form=${form} path="compaction.summaryMaxTokens" type="int" label=${t('Summary length limit (tokens)', '摘要长度上限（tokens）')} />
      </div><//>
    </div>
    <div hidden=${tab !== 'embedding'} class="stack">
    <${Endpoint} form=${form} profiles=${keyed} section="embedding" testable title=${t('Embedding (recall by meaning)', 'Embedding（按语义想起）')}
      help=${t('OpenAI-compatible embeddings endpoint for semantic recall. Thresholds depend on the chosen embedding model.', '兼容 OpenAI 格式的向量嵌入接口，用于按语义回忆。阈值需与所选模型匹配。')}
      fields=${[
        { path: 'dimensions', type: 'int', min: 1, label: t('Vector dimensions', '向量维度'), placeholder: t('Model default', '模型默认'), help: t('Only for models that support dimensions. Changing this rebuilds the index on restart.', '仅适用于支持指定维度的模型。更改后重启会重建向量索引。') },
        { path: 'indexBatchSize', type: 'int', min: 1, max: 64, placeholder: '10', label: t('Indexing batch size', '索引批量大小'), help: t('1–64 texts per batch for messages and active memories.', '日常消息与活跃记忆每批处理的文本数，范围 1～64。') },
        { path: 'threshold', type: 'number', step: 0.01, label: t('Spontaneous recall threshold', '自动想起阈值') },
        { path: 'searchThreshold', type: 'number', step: 0.01, label: t('Deliberate recall threshold', '主动回忆阈值') },
        { path: 'limit', type: 'int', label: t('Memories per thought', '每次想起的记忆数') },
        { path: 'timeoutMs', type: 'ms', label: t('Timeout (ms)', '超时（毫秒）') },
        { path: 'selfNames', type: 'list', label: t('Names people call them', '别人对 TA 的称呼'), help: t('One per line; ignored during matching so being named does not match every memory.', '每行一个；匹配时会忽略这些称呼，避免消息因为提到 TA 就命中所有记忆。') },
      ]} />
    <${RerankSettings} form=${form} profiles=${keyed} role="rerank" />
    <${RerankSettings} form=${form} profiles=${keyed} role="searchRerank" />
    </div>
    ${appModels.map(item => html`<div key=${item.role} hidden=${tab !== item.role}>
      <${AppModelEditor} form=${form} profiles=${keyed} item=${item} />
    </div>`)}
    <${Secrets} review=${revisionReview} secrets=${secrets} refresh=${refresh} active=${tab === 'credentials'} editing=${editing} setOpen=${editKey} />
    <${SaveBar} form=${form} onSaved=${() => { refresh?.(); profiles.reload(); secrets.reload(); }} />`;
}
