/**
 * Concise display labels for well-known built-in catalog providers.
 * Actual provider list, fresh default vision models, and credential env names
 * come dynamically from `GET /api/catalog`.
 */
const PROVIDER_COPY = {
  'zai-coding-cn': { labelEn: 'Z.AI (GLM)', labelZh: '智谱 Z.AI' },
  'moonshotai-cn': { labelEn: 'Moonshot Kimi', labelZh: 'Kimi' },
  'qwen-token-plan-cn': { labelEn: 'Qwen (CN)', labelZh: '通义千问' },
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

/** Locale-aware featured provider order (built-in catalog IDs). */
export const FEATURED_ORDER_ZH = [
  'zai-coding-cn',
  'moonshotai-cn',
  'qwen-token-plan-cn',
  'minimax-cn',
  'deepseek',
  'google',
  'openai',
  'openrouter',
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
  { id: 'zai-coding-cn', name: 'Z.AI', apiKeyEnv: 'ZAI_API_KEY', visionCount: 2, defaultModel: 'glm-5.4', directCn: true, featuredRank: 7 },
  { id: 'moonshotai-cn', name: 'Moonshot AI', apiKeyEnv: 'MOONSHOT_API_KEY', visionCount: 6, defaultModel: 'kimi-k2.6', directCn: true, featuredRank: 5 },
  { id: 'qwen-token-plan-cn', name: 'Qwen', apiKeyEnv: 'DASHSCOPE_API_KEY', visionCount: 13, defaultModel: 'qwen3.7-plus', directCn: true, featuredRank: 6 },
  { id: 'minimax-cn', name: 'MiniMax', apiKeyEnv: 'MINIMAX_API_KEY', visionCount: 5, defaultModel: 'MiniMax-M3.1-Flash', directCn: true, featuredRank: 8 },
  { id: 'deepseek', name: 'DeepSeek', apiKeyEnv: 'DEEPSEEK_API_KEY', visionCount: 1, defaultModel: 'deepseek-flash', directCn: true, featuredRank: 4 },
  { id: 'openai', name: 'OpenAI', apiKeyEnv: 'OPENAI_API_KEY', visionCount: 39, defaultModel: 'gpt-4.1-mini', directCn: false, featuredRank: 1 },
  { id: 'anthropic', name: 'Anthropic', apiKeyEnv: 'ANTHROPIC_API_KEY', visionCount: 18, defaultModel: 'claude-sonnet-4-5', directCn: false, featuredRank: 2 },
  { id: 'google', name: 'Google', apiKeyEnv: 'GEMINI_API_KEY', visionCount: 25, defaultModel: 'gemini-2.5-flash', directCn: false, featuredRank: 0 },
  { id: 'openrouter', name: 'OpenRouter', apiKeyEnv: 'OPENROUTER_API_KEY', visionCount: 331, defaultModel: 'google/gemini-2.5-flash', directCn: false, featuredRank: 3 },
  { id: 'xai', name: 'xAI', apiKeyEnv: 'XAI_API_KEY', visionCount: 4, defaultModel: 'grok-4.3', directCn: false, featuredRank: 10 },
  { id: 'mistral', name: 'Mistral', apiKeyEnv: 'MISTRAL_API_KEY', visionCount: 19, defaultModel: 'ministral-14b-latest', directCn: false, featuredRank: null },
];

/** Non-catalog local & arbitrary OpenAI-compatible presets kept alongside dynamic providers. */
export const SPECIAL_CUSTOM_PRESETS = [
  {
    id: 'ollama',
    labelEn: 'Ollama',
    labelZh: 'Ollama',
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
    provider: 'custom-vision',
    api: 'openai-completions',
    defaultModel: '',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyEnv: 'CUSTOM_VISION_API_KEY',
    custom: true,
  },
];

/** One-click endpoint templates inside the Custom OpenAI-Compatible preset. */
export const CUSTOM_ENDPOINT_TEMPLATES = [
  {
    id: 'dashscope',
    labelEn: 'Alibaba DashScope',
    labelZh: '阿里云百炼',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  },
  {
    id: 'zhipu',
    labelEn: 'Zhipu BigModel',
    labelZh: '智谱开放平台',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
  },
  {
    id: 'siliconflow',
    labelEn: 'SiliconFlow',
    labelZh: '硅基流动',
    baseUrl: 'https://api.siliconflow.cn/v1',
  },
];

export function toBuiltinPreset(entry) {
  const copy = PROVIDER_COPY[entry.id];
  return {
    id: entry.id,
    labelEn: copy?.labelEn ?? entry.name ?? entry.id,
    labelZh: copy?.labelZh ?? entry.name ?? entry.id,
    tagEn: entry.directCn ? 'CN' : undefined,
    tagZh: entry.directCn ? '直连' : undefined,
    provider: entry.id,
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
