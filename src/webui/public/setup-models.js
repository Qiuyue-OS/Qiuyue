import { appModelEndpoint, CREDENTIAL_ENV_RE } from './credential-target.js';
import { piCredential } from './pi-providers.js';

export const CHATGPT = 'OPENAI_CHATGPT_OAUTH';
export const planProvider = {
  id: 'openai-plan', name: 'OpenAI', api: 'openai-responses',
  baseUrl: 'https://api.openai.com/v1', apiKeyEnv: CHATGPT,
};
export const isPlan = model => typeof model?.apiKeyEnv === 'string' && model.apiKeyEnv.trim() === CHATGPT;

// The account directory controls availability. The built-in catalog only supplies
// capabilities. An unfamiliar slug needs a full custom Responses configuration.
export function planModel(id, catalog, previous, requireVision = true) {
  const model = { provider: 'openai', id, apiKeyEnv: CHATGPT };
  const builtin = catalog?.find(entry => entry.id === id);
  if (isPlan(previous) && previous.id === id) {
    const { samplingParams, ...saved } = previous;
    if (saved.api) return { ...saved, ...model, api: planProvider.api, baseUrl: planProvider.baseUrl };
    if (builtin) return { ...saved, ...model };
  }
  if (builtin) return model;
  return { ...model, api: planProvider.api, baseUrl: planProvider.baseUrl,
    input: requireVision ? ['text', 'image'] : ['text'], contextWindow: 131072, maxTokens: 32768, reasoning: false };
}

export function needsIndependentKey(raw, appModels = []) {
  const embedding = raw?.embedding;
  const subscription = item => isPlan(item) || piCredential(item?.apiKeyEnv);
  return [embedding, embedding?.rerank, embedding?.searchRerank].some(item => item?.enabled && subscription(item))
    || appModels.some(item => {
      const target = appModelEndpoint(raw, item);
      return target.enabled && subscription(target);
    });
}

/**
 * Concise display labels for well-known built-in catalog providers.
 * Actual provider list, fresh default vision models, and credential env names
 * come dynamically from `GET /api/catalog`.
 */
const PROVIDER_COPY = {
  'zai-coding-cn': { labelEn: 'Z.AI Coding Plan', labelZh: '智谱 Coding 套餐' },
  'moonshotai-cn': { labelEn: 'Moonshot Kimi', labelZh: 'Kimi' },
  'qwen-token-plan-cn': { labelEn: 'Qwen Token Plan Team', labelZh: '通义 Token Plan（团队）' },
  'qwen-token-plan-individual-cn': { labelEn: 'Qwen Token Plan Individual', labelZh: '通义 Token Plan（个人）' },
  'kimi-coding': { labelEn: 'Kimi For Coding', labelZh: 'Kimi Coding 套餐' },
  'minimax-cn': { labelEn: 'MiniMax', labelZh: 'MiniMax' },
  deepseek: { labelEn: 'DeepSeek', labelZh: 'DeepSeek' },
  google: { labelEn: 'Google Gemini', labelZh: 'Gemini' },
  openai: { labelEn: 'OpenAI', labelZh: 'OpenAI' },
  anthropic: { labelEn: 'Anthropic Claude', labelZh: 'Claude' },
  openrouter: { labelEn: 'OpenRouter', labelZh: 'OpenRouter' },
  opencode: { labelEn: 'OpenCode', labelZh: 'OpenCode' },
  xai: { labelEn: 'xAI (Grok)', labelZh: 'xAI (Grok)' },
  mistral: { labelEn: 'Mistral', labelZh: 'Mistral' },
  groq: { labelEn: 'Groq', labelZh: 'Groq' },
};

/** Locale-aware featured provider order (built-in catalog + open-platform preset IDs). */
export const FEATURED_ORDER_ZH = [
  'deepseek',
  'moonshotai-cn',
  'dashscope',
  'zhipu',
  'siliconflow',
  'minimax-cn',
  'openai',
  'google',
];

export const FEATURED_ORDER_EN = [
  'openai',
  'anthropic',
  'google',
  'openrouter',
  'xai',
  'mistral',
];

/** Synchronous bootstrap fallback used only before `GET /api/catalog` resolves. */
export const BOOTSTRAP_BUILTIN_PROVIDERS = [
  { id: 'zai-coding-cn', name: 'Z.AI Coding CN', baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', apiKeyEnv: 'ZAI_CODING_CN_API_KEY', visionCount: 2, defaultModel: 'glm-5.4', directCn: true, featuredRank: 7 },
  { id: 'moonshotai-cn', name: 'Moonshot AI CN', baseUrl: 'https://api.moonshot.cn/v1', apiKeyEnv: 'MOONSHOT_API_KEY', visionCount: 6, defaultModel: 'kimi-k3.1-pro', directCn: true, featuredRank: 5 },
  { id: 'qwen-token-plan-cn', name: 'Qwen Token Plan Team CN', baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1', apiKeyEnv: 'QWEN_TOKEN_PLAN_TEAM_CN_API_KEY', visionCount: 13, defaultModel: 'qwen4-max', directCn: true, featuredRank: 6 },
  { id: 'minimax-cn', name: 'MiniMax CN', baseUrl: 'https://api.minimaxi.com/anthropic', apiKeyEnv: 'MINIMAX_CN_API_KEY', visionCount: 5, defaultModel: 'MiniMax-M4', directCn: true, featuredRank: 8 },
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY', visionCount: 1, defaultModel: 'deepseek-flash', directCn: true, featuredRank: 4 },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY', visionCount: 39, defaultModel: 'gpt-6.1-terra', directCn: false, featuredRank: 1 },
  { id: 'anthropic', name: 'Anthropic', baseUrl: 'https://api.anthropic.com', apiKeyEnv: 'ANTHROPIC_API_KEY', visionCount: 18, defaultModel: 'claude-sonnet-5-6', directCn: false, featuredRank: 2 },
  { id: 'google', name: 'Google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKeyEnv: 'GEMINI_API_KEY', visionCount: 25, defaultModel: 'gemini-helium', directCn: false, featuredRank: 0 },
  { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY', visionCount: 331, defaultModel: 'deepseek/deepseek-v4.1-flash', directCn: false, featuredRank: 3 },
  { id: 'xai', name: 'xAI', baseUrl: 'https://api.x.ai/v1', apiKeyEnv: 'XAI_API_KEY', visionCount: 4, defaultModel: 'grok-4.7', directCn: false, featuredRank: 10 },
  { id: 'mistral', name: 'Mistral', baseUrl: 'https://api.mistral.ai', apiKeyEnv: 'MISTRAL_API_KEY', visionCount: 19, defaultModel: 'mistral-5-flash', directCn: false, featuredRank: null },
];

export { CREDENTIAL_ENV_RE };

const GENERIC_CUSTOM_PROVIDERS = new Set(['custom', 'custom-vision', 'openai-compatible', 'default']);
const GENERIC_HOST_PREFIXES = new Set(['www', 'api', 'open', 'gateway', 'proxy', 'relay', 'router', 'llm', 'ai', 'chat', 'models', 'v1', 'v2']);
const MULTI_PART_TLDS = new Set(['co.uk', 'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'com.hk', 'co.jp', 'com.tw', 'com.au']);

/** Non-catalog local & arbitrary OpenAI-compatible presets kept alongside dynamic providers. */
export const SPECIAL_CUSTOM_PRESETS = [
  {
    id: 'local',
    labelEn: 'Local models',
    labelZh: '本地模型',
    tagEn: 'Local',
    tagZh: '本地',
    provider: 'ollama-local',
    api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: '',
    apiKeyEnv: 'OLLAMA_API_KEY',
    custom: true,
  },
  {
    id: 'custom',
    labelEn: 'Custom',
    labelZh: '自定义接口',
    provider: 'custom',
    api: 'openai-completions',
    defaultModel: '',
    baseUrl: '',
    apiKeyEnv: 'CUSTOM_API_KEY',
    custom: true,
  },
];

/** One-click endpoint templates inside the Custom OpenAI-Compatible preset (also promoted to top-level Chinese cards). */
export const CUSTOM_ENDPOINT_TEMPLATES = [
  {
    id: 'dashscope',
    labelEn: 'Alibaba DashScope',
    labelZh: '阿里云百炼',
    provider: 'dashscope',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  },
  {
    id: 'zhipu',
    labelEn: 'Zhipu BigModel',
    labelZh: '智谱开放平台',
    provider: 'zhipu',
    apiKeyEnv: 'ZHIPU_API_KEY',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
  },
  {
    id: 'siliconflow',
    labelEn: 'SiliconFlow',
    labelZh: '硅基流动',
    provider: 'siliconflow',
    apiKeyEnv: 'SILICONFLOW_API_KEY',
    baseUrl: 'https://api.siliconflow.cn/v1',
  },
];

/** Standard OpenAI-compatible open-platform presets promoted alongside built-in catalog cards. */
export const OPEN_PLATFORM_PRESETS = CUSTOM_ENDPOINT_TEMPLATES.map(tpl => ({
  id: tpl.id,
  labelEn: tpl.labelEn,
  labelZh: tpl.labelZh,
  tagEn: 'CN',
  tagZh: '直连',
  provider: tpl.provider,
  api: 'openai-completions',
  baseUrl: tpl.baseUrl,
  defaultModel: '',
  apiKeyEnv: tpl.apiKeyEnv,
  directCn: true,
  custom: true,
}));

function formatEnvFromStem(raw) {
  const stem = String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!stem) return null;
  const normalized = /^[0-9]/.test(stem) ? `CUSTOM_${stem}` : stem;
  if (!CREDENTIAL_ENV_RE.test(normalized)) return null;
  return normalized.endsWith('_API_KEY') ? normalized : `${normalized}_API_KEY`;
}

function hostStem(baseUrl) {
  const trimmed = String(baseUrl ?? '').trim();
  if (!trimmed) return null;
  let parsed;
  try { parsed = new URL(trimmed); } catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || /^\d+(?:\.\d+){3}$/.test(host) || host.includes(':')) return null;
  const labels = host.split('.').filter(Boolean);
  if (labels.length === 0) return null;
  let core = labels;
  if (labels.length >= 3 && MULTI_PART_TLDS.has(labels.slice(-2).join('.'))) {
    core = labels.slice(0, -2);
  } else if (labels.length >= 2) {
    core = labels.slice(0, -1);
  }
  const meaningful = core.filter(label => !GENERIC_HOST_PREFIXES.has(label));
  const picked = meaningful[0] ?? core[core.length - 1];
  if (!picked || GENERIC_HOST_PREFIXES.has(picked) || GENERIC_CUSTOM_PROVIDERS.has(picked)) return null;
  return picked;
}

/** Derive a valid credential env var name from a custom provider label or endpoint hostname. */
export function deriveCustomApiKeyEnv(providerName, baseUrl) {
  const provider = String(providerName ?? '').trim();
  if (provider && !GENERIC_CUSTOM_PROVIDERS.has(provider.toLowerCase())) {
    const fromProvider = formatEnvFromStem(provider);
    if (fromProvider) return fromProvider;
  }
  const normalizedBase = normalizeBaseUrl(baseUrl);
  if (normalizedBase) {
    const tpl = CUSTOM_ENDPOINT_TEMPLATES.find(item => normalizeBaseUrl(item.baseUrl) === normalizedBase);
    if (tpl?.apiKeyEnv) return tpl.apiKeyEnv;
    const fromHost = hostStem(baseUrl);
    if (fromHost) {
      const formatted = formatEnvFromStem(fromHost);
      if (formatted) return formatted;
    }
  }
  return 'CUSTOM_API_KEY';
}

export function toBuiltinPreset(entry) {
  const copy = PROVIDER_COPY[entry.id];
  return {
    id: entry.id,
    labelEn: copy?.labelEn ?? entry.name ?? entry.id,
    labelZh: copy?.labelZh ?? entry.name ?? entry.id,
    tagEn: entry.directCn ? 'CN' : undefined,
    tagZh: entry.directCn ? '直连' : undefined,
    provider: entry.id,
    baseUrl: entry.baseUrl || '',
    defaultModel: entry.defaultModel,
    apiKeyEnv: entry.apiKeyEnv,
    visionCount: entry.visionCount,
    featuredRank: entry.featuredRank ?? null,
    directCn: Boolean(entry.directCn),
    custom: false,
  };
}

export function normalizeBaseUrl(url) {
  const trimmed = String(url ?? '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const path = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${path}`;
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

export function validEndpoint(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}

// This describes only the first hop. A local gateway may still forward requests.
export function isLocalEndpoint(value) {
  return validEndpoint(value) && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname);
}
