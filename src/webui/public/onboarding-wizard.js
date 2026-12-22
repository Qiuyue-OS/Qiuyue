import { Icon } from './icons.js';
import { api, Badge, failed, getLang, html, setLang, t, toast, useEffect, useMemo, useRef, useState } from './lib.js';

const WIZARD_STEP_KEY = 'qiuyue_wizard_step';
const FEATURED_BUILTIN_LIMIT = 7;

/**
 * Optional friendly display labels & hints for well-known built-in Pi providers.
 * The actual provider list, default models, and standard credential env names come dynamically
 * from `GET /api/catalog` (backed by `@earendil-works/pi-ai`) so upgrading Pi updates them automatically.
 */
const PROVIDER_COPY = {
  google: {
    labelEn: 'Google Gemini',
    labelZh: 'Google Gemini',
    hintEn: 'Native multimodal vision, audio & video',
    hintZh: '原生多模态（支持看图、听语音与看视频）',
    keyPlaceholder: 'AIza...',
  },
  openai: {
    labelEn: 'OpenAI',
    labelZh: 'OpenAI',
    hintEn: 'GPT-4.1 / GPT-4o vision models',
    hintZh: 'GPT-4.1 / GPT-4o 系列视觉模型',
    keyPlaceholder: 'sk-...',
  },
  anthropic: {
    labelEn: 'Anthropic Claude',
    labelZh: 'Anthropic Claude',
    hintEn: 'Claude Sonnet / Haiku with image input',
    hintZh: 'Claude 系列视觉模型',
    keyPlaceholder: 'sk-ant-...',
  },
  openrouter: {
    labelEn: 'OpenRouter',
    labelZh: 'OpenRouter 聚合网关',
    hintEn: 'One API key across Gemini, Claude, GPT & Qwen',
    hintZh: '一个密钥切换多家视觉模型（Gemini / Claude / GPT / Qwen）',
    keyPlaceholder: 'sk-or-...',
  },
  deepseek: {
    labelEn: 'DeepSeek',
    labelZh: 'DeepSeek 官方',
    hintEn: 'Direct mainland access · multimodal flash models',
    hintZh: '国内免代理直连 · 支持官方视觉模型',
    keyPlaceholder: 'sk-...',
  },
  'moonshotai-cn': {
    labelEn: 'Moonshot AI (Kimi CN)',
    labelZh: '月之暗面 Kimi（国内）',
    hintEn: 'Direct mainland access · Kimi vision models',
    hintZh: '国内免代理直连 · Kimi 多模态视觉模型',
    keyPlaceholder: 'sk-...',
  },
  'qwen-token-plan-cn': {
    labelEn: 'Qwen Token Plan CN',
    labelZh: '通义千问（国内直连）',
    hintEn: 'Direct mainland access · Alibaba Qwen & partner vision models',
    hintZh: '国内免代理直连 · 阿里云通义多模态视觉模型',
    keyPlaceholder: 'sk-...',
  },
  'zai-coding-cn': {
    labelEn: 'Z.AI / Zhipu GLM (CN)',
    labelZh: '智谱 Z.AI（国内直连）',
    hintEn: 'Direct mainland access · GLM vision models',
    hintZh: '国内免代理直连 · GLM 多模态视觉模型',
    keyPlaceholder: 'id.secret',
  },
  'minimax-cn': {
    labelEn: 'MiniMax CN',
    labelZh: 'MiniMax（国内直连）',
    hintEn: 'Direct mainland access · MiniMax vision models',
    hintZh: '国内免代理直连 · MiniMax 多模态视觉模型',
    keyPlaceholder: 'sk-...',
  },
  opencode: {
    labelEn: 'OpenCode Zen',
    labelZh: 'OpenCode Zen',
    hintEn: 'Unified multi-vendor gateway from OpenCode',
    hintZh: 'OpenCode 多厂商统一网关',
    keyPlaceholder: 'sk-...',
  },
  xai: {
    labelEn: 'xAI (Grok)',
    labelZh: 'xAI（Grok）',
    hintEn: 'Grok multimodal vision models',
    hintZh: 'Grok 多模态视觉模型',
    keyPlaceholder: 'xai-...',
  },
};

/** Synchronous bootstrap fallback used only before `GET /api/catalog` resolves. */
const BOOTSTRAP_BUILTIN_PROVIDERS = [
  { id: 'google', name: 'Google', apiKeyEnv: 'GEMINI_API_KEY', visionCount: 24, defaultModel: 'gemini-2.5-flash', directCn: false, featuredRank: 0 },
  { id: 'openai', name: 'OpenAI', apiKeyEnv: 'OPENAI_API_KEY', visionCount: 40, defaultModel: 'gpt-4.1-mini', directCn: false, featuredRank: 1 },
  { id: 'anthropic', name: 'Anthropic', apiKeyEnv: 'ANTHROPIC_API_KEY', visionCount: 17, defaultModel: 'claude-sonnet-4-5', directCn: false, featuredRank: 2 },
  { id: 'openrouter', name: 'OpenRouter', apiKeyEnv: 'OPENROUTER_API_KEY', visionCount: 279, defaultModel: 'google/gemini-2.5-flash', directCn: false, featuredRank: 3 },
];

/** Non-catalog local & arbitrary OpenAI-compatible presets kept alongside dynamic Pi providers. */
const SPECIAL_CUSTOM_PRESETS = [
  {
    id: 'ollama',
    labelEn: 'Ollama (Local Vision)',
    labelZh: 'Ollama（本地免费视觉模型）',
    tagEn: 'Local · Free',
    tagZh: '本地免费',
    hintEn: 'Run locally with qwen2.5vl / gemma3 — zero API cost, full privacy',
    hintZh: '本地免费运行 qwen2.5vl / gemma3，零接口费用、数据不出本机',
    provider: 'ollama-local',
    api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5vl:7b',
    apiKeyEnv: 'OLLAMA_API_KEY',
    keyPlaceholder: 'ollama',
    custom: true,
  },
  {
    id: 'custom',
    labelEn: 'Custom OpenAI-Compatible (Vision)',
    labelZh: '自定义兼容接口（视觉模型）',
    hintEn: 'Relays, DashScope, SiliconFlow, or any OpenAI-compatible vision API',
    hintZh: '中转站、阿里云百炼标准接口、硅基流动或任意 OpenAI 兼容视觉接口',
    provider: 'custom-vision',
    api: 'openai-completions',
    defaultModel: 'qwen-vl-max',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyEnv: 'CUSTOM_VISION_API_KEY',
    keyPlaceholder: 'sk-...',
    custom: true,
  },
];

/** One-click endpoint templates inside the Custom OpenAI-Compatible preset. */
const CUSTOM_ENDPOINT_TEMPLATES = [
  {
    id: 'dashscope',
    labelEn: 'Alibaba DashScope',
    labelZh: '阿里云百炼标准接口',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    modelId: 'qwen-vl-max',
  },
  {
    id: 'zhipu',
    labelEn: 'Zhipu BigModel',
    labelZh: '智谱开放平台标准接口',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    modelId: 'glm-4v-plus',
  },
  {
    id: 'siliconflow',
    labelEn: 'SiliconFlow',
    labelZh: '硅基流动',
    baseUrl: 'https://api.siliconflow.cn/v1',
    modelId: 'Qwen/Qwen2.5-VL-72B-Instruct',
  },
];

function toBuiltinPreset(entry) {
  const copy = PROVIDER_COPY[entry.id];
  return {
    id: entry.id,
    labelEn: copy?.labelEn ?? entry.name ?? entry.id,
    labelZh: copy?.labelZh ?? entry.name ?? entry.id,
    tagEn: entry.directCn ? 'Direct CN' : undefined,
    tagZh: entry.directCn ? '国内直连' : undefined,
    hintEn: copy?.hintEn ?? `${entry.visionCount} built-in vision models`,
    hintZh: copy?.hintZh ?? `内置 ${entry.visionCount} 个视觉模型`,
    provider: entry.id,
    defaultModel: entry.defaultModel,
    apiKeyEnv: entry.apiKeyEnv,
    keyPlaceholder: copy?.keyPlaceholder ?? 'sk-...',
    visionCount: entry.visionCount,
    featuredRank: entry.featuredRank ?? null,
    directCn: Boolean(entry.directCn),
    custom: false,
  };
}

function normalizeBaseUrl(url) {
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

function detectInitialLang(overview) {
  if (overview?.onboarding?.configExists && overview?.lang) return overview.lang;
  const nav = typeof navigator !== 'undefined' ? (navigator.language || '') : '';
  return nav.toLowerCase().startsWith('zh') ? 'zh' : (overview?.lang || 'en');
}

function readSavedWizardStep() {
  try {
    const raw = sessionStorage.getItem(WIZARD_STEP_KEY);
    const num = Number(raw);
    if (num === 1 || num === 2 || num === 3) return num;
  } catch { /* ignore */ }
  return null;
}

function writeSavedWizardStep(step) {
  try {
    if (step == null) sessionStorage.removeItem(WIZARD_STEP_KEY);
    else sessionStorage.setItem(WIZARD_STEP_KEY, String(step));
  } catch { /* ignore */ }
}

function initialStepFor(overview) {
  const saved = readSavedWizardStep();
  const ob = overview?.onboarding;
  if (!ob?.configExists) return 1;
  if (saved === 2 || saved === 3) return saved;
  if (!ob?.modelReady) return 2;
  return 3;
}

export function clearWizardProgress() {
  writeSavedWizardStep(null);
}

export function OnboardingWizard({ overview, refresh, onComplete, onSkip }) {
  const [step, setStepState] = useState(() => initialStepFor(overview));
  const [lang, setWizardLang] = useState(() => detectInitialLang(overview));
  const [name, setName] = useState(() => {
    if (overview?.onboarding?.configExists && overview?.identityName) return overview.identityName;
    return detectInitialLang(overview) === 'zh' ? '林澄' : 'Lin Cheng';
  });
  const [customPersona, setCustomPersona] = useState('');
  const [showPersonaEdit, setShowPersonaEdit] = useState(false);

  // Snapshots loaded before editing so PUT preserves ADR-0020 409 conflict checks and unrelated keys.
  const [configSnap, setConfigSnap] = useState(null);
  const [personaSnap, setPersonaSnap] = useState(null);
  const [secretsSnap, setSecretsSnap] = useState(null);

  // Dynamic vision-capable built-in providers loaded from `GET /api/catalog` (`@earendil-works/pi-ai`).
  const [builtinCatalogProviders, setBuiltinCatalogProviders] = useState(() => BOOTSTRAP_BUILTIN_PROVIDERS.map(toBuiltinPreset));

  // Step 2: vision model & credentials (all effective target fields live in visible draft state)
  const [presetId, setPresetId] = useState('google');
  const [catalogModels, setCatalogModels] = useState([]);
  const [remoteModelList, setRemoteModelList] = useState([]);
  const [fetchingRemoteModels, setFetchingRemoteModels] = useState(false);
  const [modelId, setModelId] = useState('gemini-2.5-flash');
  const [builtinBaseUrl, setBuiltinBaseUrl] = useState('');
  const [customBaseUrl, setCustomBaseUrl] = useState('https://dashscope.aliyuncs.com/compatible-mode/v1');
  const [customProviderName, setCustomProviderName] = useState('custom-vision');
  const [activeApiKeyEnv, setActiveApiKeyEnv] = useState('GEMINI_API_KEY');
  const [apiKey, setApiKey] = useState('');
  const [testResult, setTestResult] = useState(null);
  const [modelSnapshotsLoaded, setModelSnapshotsLoaded] = useState(() => !overview?.onboarding?.configExists);
  const [snapshotLoadError, setSnapshotLoadError] = useState('');

  // Proxy helper inside Step 2 (reads sanitized display fields only)
  const desktopProxy = overview?.desktop?.proxy;
  const [showProxy, setShowProxy] = useState(false);
  const [proxyMode, setProxyMode] = useState(desktopProxy?.mode || 'system');
  const [manualProxyUrl, setManualProxyUrl] = useState(desktopProxy?.manualProxyDisplay || '');
  const [savingProxy, setSavingProxy] = useState(false);

  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  // Monotonic draft version + active-request + single-hydration guards prevent stale async
  // hydration or in-flight test/catalog responses from overwriting newer edits or leaking keys (R02/R07).
  const draftSeqRef = useRef(0);
  const modelActivityRef = useRef(false);
  const hydratedOnceRef = useRef(false);
  const bumpDraft = () => {
    draftSeqRef.current += 1;
    setTestResult(null);
    setError('');
  };

  const setStep = next => {
    setStepState(next);
    writeSavedWizardStep(next);
  };

  const allPresets = useMemo(
    () => [...builtinCatalogProviders, ...SPECIAL_CUSTOM_PRESETS],
    [builtinCatalogProviders],
  );

  const featuredBuiltinPresets = useMemo(
    () => builtinCatalogProviders.slice(0, FEATURED_BUILTIN_LIMIT),
    [builtinCatalogProviders],
  );

  const extraBuiltinPresets = useMemo(
    () => builtinCatalogProviders.slice(FEATURED_BUILTIN_LIMIT),
    [builtinCatalogProviders],
  );

  const featuredGridPresets = useMemo(
    () => [...featuredBuiltinPresets, ...SPECIAL_CUSTOM_PRESETS],
    [featuredBuiltinPresets],
  );

  const preset = useMemo(
    () => allPresets.find(item => item.id === presetId) ?? allPresets[0],
    [allPresets, presetId],
  );

  const selectedExtraBuiltin = useMemo(
    () => extraBuiltinPresets.find(item => item.id === presetId) ?? null,
    [extraBuiltinPresets, presetId],
  );

  const savedKeyMap = useMemo(() => {
    const map = new Map();
    for (const entry of secretsSnap?.entries ?? []) {
      map.set(entry.name, Boolean(entry.set));
    }
    return map;
  }, [secretsSnap]);

  const savedModel = configSnap?.raw?.model && typeof configSnap.raw.model === 'object'
    ? configSnap.raw.model
    : null;

  const effectiveProvider = preset.custom ? (customProviderName.trim() || preset.provider) : preset.provider;
  const effectiveBaseUrl = preset.custom ? normalizeBaseUrl(customBaseUrl) : normalizeBaseUrl(builtinBaseUrl);
  const effectiveApi = preset.api ?? '';
  const hasSavedEnvKey = Boolean(savedKeyMap.get(activeApiKeyEnv));

  // Blank-key reuse is ONLY permitted when the saved model on disk is already bound to this
  // exact (provider, baseUrl, api, apiKeyEnv) target — matching the server's exact invariant (R02).
  const targetMatchesSavedCredential = Boolean(
    savedModel
    && String(savedModel.provider ?? '').trim() === effectiveProvider
    && String(savedModel.apiKeyEnv ?? '').trim() === activeApiKeyEnv
    && String(savedModel.api ?? '').trim() === effectiveApi
    && normalizeBaseUrl(savedModel.baseUrl) === effectiveBaseUrl,
  );
  const currentKeySaved = hasSavedEnvKey && targetMatchesSavedCredential;
  const step2WaitingForSnapshots = Boolean(overview?.onboarding?.configExists) && !modelSnapshotsLoaded;
  const step2Locked = savingProxy || busy === 'test' || busy === 'save-model' || step2WaitingForSnapshots;

  if (getLang() !== lang) setLang(lang);

  const hydrateDraftFromModel = (m, builtinList = builtinCatalogProviders) => {
    if (!m || typeof m !== 'object') return;
    const savedEnv = typeof m.apiKeyEnv === 'string' && m.apiKeyEnv.trim() ? m.apiKeyEnv.trim() : '';
    const normalizedBase = normalizeBaseUrl(m.baseUrl);
    const localOllama = m.provider === 'ollama-local'
      && /^https?:\/\/(?:127\.0\.0\.1|localhost):11434(?:\/|$)/.test(normalizedBase);
    if (localOllama || (m.api && m.baseUrl)) {
      const matched = SPECIAL_CUSTOM_PRESETS.find(item => item.id === (localOllama ? 'ollama' : 'custom'));
      setPresetId(matched.id);
      setBuiltinBaseUrl('');
      setCustomBaseUrl(String(m.baseUrl));
      setCustomProviderName(String(m.provider || matched.provider));
      setActiveApiKeyEnv(localOllama ? matched.apiKeyEnv : savedEnv || matched.apiKeyEnv);
      setModelId(m.id && !String(m.id).startsWith('REPLACE_WITH_') ? String(m.id) : matched.defaultModel);
    } else {
      const matched = builtinList.find(item => item.provider === m.provider);
      if (matched) {
        setPresetId(matched.id);
        setBuiltinBaseUrl(typeof m.baseUrl === 'string' && m.baseUrl.trim() ? m.baseUrl.trim() : '');
        setActiveApiKeyEnv(savedEnv || matched.apiKeyEnv);
        setModelId(m.id && !String(m.id).startsWith('REPLACE_WITH_') ? String(m.id) : matched.defaultModel);
      }
    }
    // Never carry an unsaved key or prior verification across a programmatic target switch.
    setApiKey('');
    setRemoteModelList([]);
    setTestResult(null);
  };

  const applyFreshSecrets = secrets => {
    setSecretsSnap(secrets);
    // If credentials rotated in another session, invalidate any prior verified badge (R07).
    setTestResult(prev => (
      prev && prev.secretRevision != null && prev.secretRevision !== secrets.revision ? null : prev
    ));
  };

  const refreshSecretsRevisionOnly = async () => {
    try {
      const secrets = await api('/api/secrets');
      applyFreshSecrets(secrets);
      return secrets;
    } catch {
      return null;
    }
  };

  const fetchBuiltinVisionProviders = async () => {
    try {
      const data = await api('/api/catalog');
      if (Array.isArray(data?.visionProviders) && data.visionProviders.length > 0) {
        const mapped = data.visionProviders.map(toBuiltinPreset);
        setBuiltinCatalogProviders(mapped);
        return mapped;
      }
    } catch { /* fall back to bootstrap list */ }
    return builtinCatalogProviders;
  };

  const loadModelSnapshots = async ({ hydrate = false } = {}) => {
    const reqSeq = draftSeqRef.current;
    setSnapshotLoadError('');
    try {
      const [cfg, secrets, builtinList] = await Promise.all([
        api('/api/config'),
        api('/api/secrets'),
        fetchBuiltinVisionProviders(),
      ]);
      setConfigSnap(cfg);
      applyFreshSecrets(secrets);
      if (hydrate && !hydratedOnceRef.current && draftSeqRef.current === reqSeq && !modelActivityRef.current) {
        hydrateDraftFromModel(cfg?.raw?.model, builtinList);
        hydratedOnceRef.current = true;
      }
      setModelSnapshotsLoaded(true);
      return { cfg, secrets };
    } catch (err) {
      setSnapshotLoadError(err?.message ?? String(err));
      return { cfg: null, secrets: null };
    }
  };

  // Advance the version only together with the visible text, never on a save retry.
  const loadPersona = async () => {
    setBusy('persona');
    setError('');
    try {
      const persona = await api('/api/persona');
      setPersonaSnap(persona);
      setCustomPersona(persona.text);
      setShowPersonaEdit(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  };

  const retryLoadModelSnapshots = () => {
    void loadModelSnapshots({ hydrate: !hydratedOnceRef.current && draftSeqRef.current === 0 });
  };

  useEffect(() => {
    if (overview?.onboarding?.configExists) {
      if (!hydratedOnceRef.current) void loadModelSnapshots({ hydrate: true });
    } else {
      void fetchBuiltinVisionProviders();
    }
  }, [overview?.onboarding?.configExists]);

  useEffect(() => {
    if (preset.custom) {
      setCatalogModels([]);
      return;
    }
    let cancelled = false;
    const reqSeq = draftSeqRef.current;
    api(`/api/catalog?provider=${encodeURIComponent(preset.provider)}`)
      .then(data => {
        if (cancelled || draftSeqRef.current !== reqSeq) return;
        const visionOnly = (data?.models ?? []).filter(item => Array.isArray(item.input) && item.input.includes('image'));
        setCatalogModels(visionOnly);
        if (visionOnly.length > 0 && !visionOnly.some(item => item.id === modelId)) {
          const preferred = visionOnly.find(item => item.id === preset.defaultModel) ?? visionOnly[0];
          draftSeqRef.current += 1;
          setModelId(preferred.id);
          setTestResult(null);
        }
      })
      .catch(() => {
        if (!cancelled && draftSeqRef.current === reqSeq) setCatalogModels([]);
      });
    return () => { cancelled = true; };
  }, [preset.id]);

  const handleSelectLanguage = nextLang => {
    setWizardLang(nextLang);
    if (!overview?.onboarding?.configExists) {
      if (nextLang === 'zh' && name === 'Lin Cheng') setName('林澄');
      if (nextLang === 'en' && name === '林澄') setName('Lin Cheng');
    }
  };

  const handleSelectPreset = nextId => {
    if (step2Locked) return;
    const next = allPresets.find(item => item.id === nextId);
    if (!next) return;
    setPresetId(next.id);
    setModelId(next.defaultModel);
    // Explicitly clear any preserved gateway URL and reset to the chosen preset's standard credential name.
    setBuiltinBaseUrl('');
    setActiveApiKeyEnv(next.apiKeyEnv);
    if (next.custom) {
      setCustomBaseUrl(next.baseUrl);
      setCustomProviderName(next.provider);
    }
    // Clear transient key, catalog/remote model caches & prior test result so one provider's key is never sent to another.
    setApiKey('');
    setCatalogModels([]);
    setRemoteModelList([]);
    bumpDraft();
  };

  const handleApplyCustomTemplate = tpl => {
    if (step2Locked) return;
    setCustomBaseUrl(tpl.baseUrl);
    setModelId(tpl.modelId);
    setActiveApiKeyEnv('CUSTOM_VISION_API_KEY');
    setApiKey('');
    setRemoteModelList([]);
    bumpDraft();
  };

  const handleCustomBaseUrlInput = value => {
    setCustomBaseUrl(value);
    setActiveApiKeyEnv(preset.apiKeyEnv);
    setApiKey('');
    setRemoteModelList([]);
    bumpDraft();
  };

  const handleCustomProviderInput = value => {
    setCustomProviderName(value);
    setActiveApiKeyEnv(preset.apiKeyEnv);
    setApiKey('');
    setRemoteModelList([]);
    bumpDraft();
  };

  const handleModelIdChange = value => {
    setModelId(value);
    bumpDraft();
  };

  const handleApiKeyInput = value => {
    setApiKey(value);
    bumpDraft();
  };

  const handleFetchRemoteModels = async () => {
    if (!preset.custom || step2Locked || fetchingRemoteModels) return;
    const reqSeq = draftSeqRef.current;
    setFetchingRemoteModels(true);
    setError('');
    try {
      const base = customBaseUrl.trim();
      if (!base) throw new Error(t('Please enter the API Base URL first.', '请先填写接口地址（Base URL）。'));
      const snaps = (!configSnap || !secretsSnap) ? await loadModelSnapshots() : { cfg: configSnap, secrets: secretsSnap };
      const trimmedKey = apiKey.trim();
      if (!trimmedKey && !currentKeySaved) {
        throw new Error(hasSavedEnvKey && !targetMatchesSavedCredential
          ? t('The endpoint or provider changed. Please enter the API key for this endpoint.', '接口地址或服务商已变更，请填写新接口对应的 API 密钥。')
          : t('Please enter your API key first (use “ollama” for local Ollama).', '请先填写 API 密钥（本地 Ollama 填写 ollama 即可）。'));
      }
      const res = await api('/api/providers/models', {
        method: 'POST',
        body: {
          provider: {
            id: 'wizard-custom',
            name: effectiveProvider,
            api: effectiveApi,
            baseUrl: base,
            apiKeyEnv: activeApiKeyEnv,
          },
          providerId: effectiveProvider,
          ...(trimmedKey
            ? { apiKey: trimmedKey }
            : { configHash: snaps.cfg?.hash, secretRevision: snaps.secrets?.revision }),
        },
      });
      if (draftSeqRef.current !== reqSeq) return;
      const list = Array.isArray(res?.models) ? res.models : [];
      setRemoteModelList(list);
      toast(
        list.length > 0
          ? t(`Loaded ${list.length} models from endpoint.`, `已从接口拉取 ${list.length} 个模型。`)
          : t('Endpoint returned an empty model list.', '接口返回了空的模型列表。'),
        list.length > 0 ? 'ok' : 'info',
      );
    } catch (err) {
      if (draftSeqRef.current !== reqSeq) return;
      setError(err?.message ?? String(err));
    } finally {
      setFetchingRemoteModels(false);
    }
  };

  const buildSelectedModelConfig = (existingModel = {}) => {
    const trimmedId = modelId.trim();
    if (!trimmedId) throw new Error(t('Please enter or select a vision-capable model ID.', '请选择或填写一个支持图片输入的模型 ID。'));
    const preserved = existingModel && typeof existingModel === 'object' ? { ...existingModel } : {};
    // A cloud model's reasoning level can prevent a non-reasoning vision model from even being probed.
    if (preserved.provider !== effectiveProvider) {
      delete preserved.thinkingLevel;
      delete preserved.thinkingBudgets;
      delete preserved.contextWindow;
      delete preserved.maxTokens;
    }
    if (preset.custom) {
      const base = customBaseUrl.trim();
      if (!base) throw new Error(t('Please enter the API Base URL.', '请填写接口地址（Base URL）。'));
      const sameCustomEndpoint =
        preserved.provider === effectiveProvider
        && preserved.api === effectiveApi
        && Boolean(preserved.baseUrl)
        && normalizeBaseUrl(preserved.baseUrl) === normalizeBaseUrl(base);
      if (!sameCustomEndpoint) {
        delete preserved.compat;
        delete preserved.headers;
        delete preserved.baseModel;
        delete preserved.reasoning;
        delete preserved.thinkingLevelMap;
      }
      return {
        ...preserved,
        provider: effectiveProvider,
        id: trimmedId,
        api: effectiveApi,
        baseUrl: base,
        input: ['text', 'image'],
        contextWindow: preserved.contextWindow ?? 128000,
        maxTokens: preserved.maxTokens ?? 8192,
        apiKeyEnv: activeApiKeyEnv,
      };
    }
    // Strip custom-model-only capabilities & provider-specific overrides so switching
    // from a custom model (e.g. with `reasoning: false`) to a built-in catalog model always validates cleanly (R06).
    // Only keep a gateway baseUrl when it is explicitly in the visible draft state (`builtinBaseUrl`).
    const visibleGatewayUrl = builtinBaseUrl.trim();
    delete preserved.api;
    delete preserved.baseUrl;
    delete preserved.input;
    delete preserved.contextWindow;
    delete preserved.maxTokens;
    delete preserved.reasoning;
    delete preserved.compat;
    delete preserved.headers;
    delete preserved.baseModel;
    delete preserved.thinkingLevelMap;
    return {
      ...preserved,
      provider: preset.provider,
      id: trimmedId,
      ...(visibleGatewayUrl ? { baseUrl: visibleGatewayUrl } : {}),
      apiKeyEnv: activeApiKeyEnv,
    };
  };

  const handleStep1Next = async () => {
    setBusy('init');
    setError('');
    try {
      const trimmedName = name.trim();
      const freshInit = !overview?.onboarding?.configExists && !configSnap;
      let personaBase = personaSnap;
      if (freshInit) {
        const initialized = await api('/api/onboarding/init', {
          method: 'POST',
          body: {
            lang,
            ...(trimmedName ? { name: trimmedName } : {}),
            installLocalChat: true,
          },
        });
        if (showPersonaEdit && initialized.createdPersonaHash) {
          personaBase = { hash: initialized.createdPersonaHash };
          setPersonaSnap(personaBase);
        }
        const snaps = await loadModelSnapshots({ hydrate: true });
        if (!snaps.cfg || !snaps.secrets) {
          setModelSnapshotsLoaded(false);
          await refresh?.();
          throw new Error(t('Failed to load newly initialized configuration. Please retry.', '加载初始化配置失败，请重试。'));
        }
      } else {
        if (!configSnap?.raw || !modelSnapshotsLoaded) {
          throw new Error(t('Reload the configuration before saving.', '请重新加载配置后再保存。'));
        }
        const nextRaw = {
          ...configSnap.raw,
          uiLanguage: lang,
          identity: { ...(configSnap.raw.identity ?? {}), ...(trimmedName ? { name: trimmedName } : {}) },
        };
        const saved = await api('/api/config', { method: 'PUT', body: { raw: nextRaw, hash: configSnap.hash } });
        setConfigSnap({ raw: nextRaw, hash: saved.hash });
      }
      if (showPersonaEdit && customPersona.trim() && customPersona !== personaBase?.text) {
        if (!personaBase?.hash) {
          throw new Error(t('A persona already exists. Reload it before editing.', '已有人设文件，请先重新加载再编辑。'));
        }
        const text = customPersona.trim() + '\n';
        const saved = await api('/api/persona', {
          method: 'PUT',
          body: { text, hash: personaBase.hash },
        });
        setPersonaSnap({ text, hash: saved.hash });
        setCustomPersona(text);
      }
      await refresh?.();
      setStep(2);
    } catch (err) {
      setError(err?.message ?? String(err));
    } finally {
      setBusy('');
    }
  };

  /**
   * Purely read-only connection & vision test: sends any unsaved key only for this single
   * in-memory test call without overwriting credentials.json or config.json.
   * When reusing a saved key, forwards configHash + secretRevision so stale tabs fail with 409
   * before any outbound request leaves the server (R02).
   */
  const handleTestModel = async () => {
    modelActivityRef.current = true;
    const reqSeq = draftSeqRef.current;
    setBusy('test');
    setError('');
    setTestResult(null);
    try {
      const snaps = (!configSnap || !secretsSnap) ? await loadModelSnapshots() : { cfg: configSnap, secrets: secretsSnap };
      const snapCfg = snaps.cfg;
      const snapSecrets = snaps.secrets;
      const model = buildSelectedModelConfig(snapCfg?.raw?.model);
      const trimmedKey = apiKey.trim();
      if (!trimmedKey && !currentKeySaved) {
        throw new Error(hasSavedEnvKey && !targetMatchesSavedCredential
          ? t('The endpoint or provider changed. Please enter the API key for this endpoint.', '接口地址或服务商已变更，请填写新接口对应的 API 密钥。')
          : t('Please enter your API key first.', '请先填写 API 密钥。'));
      }
      const result = await api('/api/test/model', {
        method: 'POST',
        body: {
          model,
          requireVision: true,
          ...(trimmedKey
            ? { apiKey: trimmedKey }
            : { configHash: snapCfg?.hash, secretRevision: snapSecrets?.revision }),
        },
      });
      if (draftSeqRef.current !== reqSeq) return;
      if (preset.id === 'ollama' && !result?.visionProbed) {
        throw new Error(t('The image probe was not confirmed.', '未能确认真实图片探测结果。'));
      }
      const visionNote = result?.visionProbed
        ? t(' (vision image probe verified)', '（已通过真实图片视觉探测）')
        : '';
      setTestResult({
        ok: true,
        seq: reqSeq,
        secretRevision: trimmedKey ? null : (snapSecrets?.revision ?? null),
        reply: `${result?.text || t('Connected successfully!', '连接测试成功！')}${visionNote}`,
      });
    } catch (err) {
      if (draftSeqRef.current !== reqSeq) return;
      const detail = err?.message ?? String(err);
      const looksLikeNoVision = /image|vision|multimodal|不支持.*图|图片输入|image_url/i.test(detail);
      const error = preset.id === 'ollama' && (apiKey.trim() || currentKeySaved)
        ? t('Check that Ollama is running and a vision model such as qwen2.5vl:7b or gemma3:12b is installed.',
          '请确认 Ollama 已启动，并已安装支持图片输入的视觉模型，例如 qwen2.5vl:7b 或 gemma3:12b。') + ' ' + detail
        : preset.custom && looksLikeNoVision
          ? t('This model appears to be text-only. Qiuyue OS requires a vision-capable model (for example qwen-vl-max, glm-4v-plus, or Qwen/Qwen2.5-VL-72B-Instruct).',
            '该模型似乎仅支持纯文本输入。秋月 OS 主模型需要支持看图（例如 qwen-vl-max、glm-4v-plus 或 Qwen/Qwen2.5-VL-72B-Instruct）。') + ' ' + detail
          : detail;
      setTestResult({ ok: false, seq: reqSeq, secretRevision: null, error });
    } finally {
      setBusy(prev => (prev === 'test' ? '' : prev));
    }
  };

  const handleStep2Next = async () => {
    modelActivityRef.current = true;
    setBusy('save-model');
    setError('');
    try {
      const currentTest = testResult?.seq === draftSeqRef.current ? testResult : null;
      if (currentTest && !currentTest.ok) {
        throw new Error(t(
          'The last connection/vision test failed. Please choose a vision-capable model or fix the endpoint and test again.',
          '上次连接/视觉探测未通过，请更换支持图片输入的模型或修正接口配置后再测试保存。',
        ));
      }
      const snaps = (!configSnap || !secretsSnap) ? await loadModelSnapshots() : { cfg: configSnap, secrets: secretsSnap };
      const snapCfg = snaps.cfg;
      const snapSecrets = snaps.secrets;
      if (!snapCfg?.raw) throw new Error(t('Configuration is not ready yet.', '配置文件尚未初始化完成。'));

      const model = buildSelectedModelConfig(snapCfg.raw.model);
      const trimmedKey = apiKey.trim();
      if (!trimmedKey && !currentKeySaved) {
        throw new Error(hasSavedEnvKey && !targetMatchesSavedCredential
          ? t('The endpoint or provider changed. Please enter the API key for this endpoint.', '接口地址或服务商已变更，请填写新接口对应的 API 密钥。')
          : t('Please enter your API key first.', '请先填写 API 密钥。'));
      }
      if (preset.id === 'ollama' && !currentTest) {
        throw new Error(t(
          'Use Test connection to verify image input before saving this Ollama model.',
          '请先点击「测试连接」，确认这个 Ollama 模型支持图片输入后再保存。',
        ));
      }

      // Single backend endpoint checks BOTH config hash/schema and secrets revision (including on blank-key reuse) before touching either file (R05).
      const saved = await api('/api/onboarding/model', {
        method: 'POST',
        body: {
          model,
          hash: snapCfg.hash,
          secretRevision: snapSecrets?.revision,
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        },
      });
      if (saved?.config) setConfigSnap(saved.config);
      if (saved?.secrets) setSecretsSnap(saved.secrets);
      // Bind any inline-key verification on this draft to the newly saved credential revision so
      // subsequent external credential rotations automatically invalidate the verified badge (R07).
      setTestResult(prev => (
        prev && prev.ok && prev.seq === draftSeqRef.current
          ? { ...prev, secretRevision: saved?.secrets?.revision ?? prev.secretRevision }
          : prev
      ));
      if (trimmedKey) setApiKey('');
      await refresh?.();
      setStep(3);
    } catch (err) {
      setError(err?.message ?? String(err));
    } finally {
      setBusy('');
    }
  };

  const handleSaveProxy = async () => {
    setSavingProxy(true);
    setError('');
    try {
      const res = await api('/api/desktop/settings', {
        method: 'PUT',
        body: { proxyMode, manualProxyUrl: manualProxyUrl.trim(), preserveCredentials: true },
      });
      if (res.proxyChanged) bumpDraft();
      toast(res.proxyRestartScheduled
        ? t('Proxy saved. The daemon will restart when idle.', '代理已保存，常驻进程将在空闲后重启。')
        : t('Proxy setting saved.', '代理设置已保存。'), 'ok');
      await refresh?.();
    } catch (err) {
      failed(err);
    } finally {
      setSavingProxy(false);
    }
  };

  const handleWakeAndChat = async () => {
    setBusy('wake');
    setError('');
    try {
      if (!overview?.onboarding?.hasEnabledLocalChat) {
        await api('/api/onboarding/local-chat', { method: 'POST', body: { hash: overview?.config?.hash } });
      }
      if (!overview?.daemon?.running) {
        await api('/api/service', { method: 'POST', body: { action: 'start' } });
      }
      await refresh?.();
      clearWizardProgress();
      toast(t('Your digital life is awake!', '已成功唤醒，开始聊天吧！'), 'ok');
      onComplete?.({ openLocalChat: true });
    } catch (err) {
      setError(err?.message ?? String(err));
    } finally {
      setBusy('');
    }
  };

  const handleSkip = () => {
    clearWizardProgress();
    onSkip?.();
  };

  const stepLabels = [
    [1, t('Identity & language', '语言与角色')],
    [2, t('Vision model & key', '视觉模型与密钥')],
    [3, t('Wake & chat', '唤醒并对话')],
  ];

  return html`<div class="wizard-shell">
    <div class="wizard-topbar">
      <div class="brand">
        <span class="brand-moon" aria-hidden="true"></span>
        <span>${t('Qiuyue OS', '秋月 OS')}<small>DIGITAL LIFE OS</small></span>
      </div>
      <div class="row wrap" style="gap:8px">
        ${overview?.desktop?.portable ? html`<${Badge} kind="info">${t('Portable', '便携模式')}<//>` : null}
        <button type="button" class="ghost tiny" onClick=${handleSkip}>${t('Skip to full workbench →', '跳过向导，进入工作台 →')}</button>
      </div>
    </div>

    <div class="wizard-card">
      <div class="wizard-steps" role="list" aria-label=${t('Setup steps', '初始化步骤')}>
        ${stepLabels.map(([num, label]) => html`
          <div key=${num} role="listitem" class=${`wizard-step-pill ${step === num ? 'is-active' : step > num ? 'is-done' : ''}`}>
            <span class="wizard-step-dot">${step > num ? '✓' : num}</span>
            <span>${label}</span>
          </div>
        `)}
      </div>

      ${error ? html`<p class="note error small" style="margin:0 0 14px">${error}</p>` : null}

      ${step === 1 ? html`<div class="wizard-body">
        <h1>${t('Welcome to Qiuyue OS', '欢迎来到秋月 OS')}</h1>
        <p class="muted">${t('Set up your local digital life in three quick steps — no terminal or chat bot accounts required.', '只需三步，无需命令行和外部聊天机器人账号，立刻在本地唤醒你的数字生命。')}</p>

        <div class="wizard-field">
          <label>${t('Language / 界面语言', '界面语言 / Language')}</label>
          <div class="row wrap" style="gap:8px">
            <button type="button" class=${lang === 'zh' ? 'primary' : 'ghost'} onClick=${() => handleSelectLanguage('zh')}>简体中文</button>
            <button type="button" class=${lang === 'en' ? 'primary' : 'ghost'} onClick=${() => handleSelectLanguage('en')}>English</button>
          </div>
        </div>

        <div class="wizard-field">
          <label for="wizard-name">${t('Resident name', '给你的数字生命起个名字')}</label>
          <input id="wizard-name" type="text" maxlength="80" value=${name} onInput=${e => setName(e.currentTarget.value)} placeholder=${t('e.g. Lin Cheng', '例如：林澄')} />
          <div class="small muted">${t('You can change the name and full persona file anytime later.', '随时可以在「人格与提示词」页面里继续润色。')}</div>
        </div>

        <div class="wizard-field">
          <button type="button" class="link small" disabled=${Boolean(busy)} onClick=${() => {
            if (!showPersonaEdit && !personaSnap && (configSnap || overview?.onboarding?.configExists)) return loadPersona();
            setShowPersonaEdit(v => !v);
          }}>
            ${showPersonaEdit
              ? t('Skip persona editing', '跳过人设编辑')
              : t('Optionally write a quick custom persona now', '（可选）现在先写几句自定义人设')}
          </button>
          ${showPersonaEdit ? html`
            <textarea rows="5" disabled=${Boolean(busy)} value=${customPersona} onInput=${e => setCustomPersona(e.currentTarget.value)} placeholder=${t('Describe who they are, their personality, interests, and speaking style…', '写下 TA 的性格、兴趣爱好、说话风格与日常背景……')}></textarea>
            ${configSnap || overview?.onboarding?.configExists ? html`
              <button type="button" class="link small" disabled=${Boolean(busy)} onClick=${loadPersona}>
                ${t('Reload persona and discard draft', '重新加载人设并放弃草稿')}
              </button>` : null}
          ` : html`
            <div class="small muted">${t('A polished starter persona and local chat room will be prepared automatically.', '会自动为你准备好示例人设与开箱即用的本地双房间聊天环境。')}</div>
          `}
        </div>

        <div class="wizard-foot">
          <span></span>
          <button type="button" class="primary" disabled=${Boolean(busy)} onClick=${handleStep1Next}>
            ${busy === 'init' ? t('Preparing…', '正在初始化…') : t('Continue →', '下一步 →')}
          </button>
        </div>
      </div>` : null}

      ${step === 2 ? html`<div class="wizard-body">
        <h1>${t('Connect a vision-capable model', '连接支持视觉的模型')}</h1>
        <p class="muted">${t('Qiuyue OS requires a model that supports image input so your digital life can see photos, stickers, and its own drawings.', '秋月 OS 需要支持图片输入的模型，这样数字生命才能看懂照片、表情包和自己画的画。')}</p>
        <p class="note info small" style="margin:0 0 14px">
          ${t(
            `Built-in providers and vision models are loaded live from the embedded Pi catalog (${builtinCatalogProviders.length} vision providers, including DeepSeek, Kimi, Qwen, Z.AI, MiniMax, OpenCode, Gemini, OpenAI, and Claude). Text-only models are not supported as the main model.`,
            `内置供应商与模型列表动态读取自底层 Pi 目录（共 ${builtinCatalogProviders.length} 家支持视觉的供应商，含 DeepSeek、Kimi、通义千问、智谱 Z.AI、MiniMax、OpenCode、Gemini、OpenAI、Claude 等）。主模型须支持图片输入，纯文本模型不可直接作为主模型。`,
          )}
        </p>

        ${step2WaitingForSnapshots ? html`
          <p class=${`note small ${snapshotLoadError ? 'error' : 'info'}`} style="margin:0 0 12px">
            ${snapshotLoadError
              ? html`${t('Failed to load existing model settings:', '加载当前模型配置失败：')} ${snapshotLoadError} <button type="button" class="link small" onClick=${retryLoadModelSnapshots}>${t('Retry', '重试')}</button>`
              : t('Loading current model and credential settings…', '正在加载当前模型与凭据配置…')}
          </p>
        ` : null}

        <div class="preset-grid">
          ${featuredGridPresets.map(item => html`
            <button key=${item.id} type="button" disabled=${step2Locked} class=${`preset-tile ${presetId === item.id ? 'is-selected' : ''}`} onClick=${() => handleSelectPreset(item.id)}>
              <div class="preset-tile-head">
                <strong>${t(item.labelEn, item.labelZh)}</strong>
                ${item.tagEn ? html`<span class="preset-tag">${t(item.tagEn, item.tagZh)}</span>` : null}
              </div>
              <span class="small muted">${t(item.hintEn, item.hintZh)}</span>
            </button>
          `)}
        </div>

        ${extraBuiltinPresets.length > 0 ? html`
          <div class=${`wizard-more-providers ${selectedExtraBuiltin ? 'is-selected' : ''}`}>
            <label for="wizard-more-provider">
              ${t(`More built-in Pi providers (${extraBuiltinPresets.length})`, `更多内置供应商（Pi 目录另外 ${extraBuiltinPresets.length} 家）`)}
              ${selectedExtraBuiltin?.tagEn ? html` <span class="preset-tag">${t(selectedExtraBuiltin.tagEn, selectedExtraBuiltin.tagZh)}</span>` : null}
            </label>
            <select id="wizard-more-provider" disabled=${step2Locked} value=${selectedExtraBuiltin ? selectedExtraBuiltin.id : ''} onChange=${e => { if (e.currentTarget.value) handleSelectPreset(e.currentTarget.value); }}>
              <option value="">${t('Choose another built-in provider (Z.AI, MiniMax, OpenCode, xAI, Mistral, Groq, NVIDIA…)', '选择其他内置供应商（智谱 Z.AI、MiniMax、OpenCode、xAI、Mistral、Groq、小米等…）')}</option>
              ${extraBuiltinPresets.map(item => html`
                <option key=${item.id} value=${item.id} selected=${selectedExtraBuiltin?.id === item.id}>
                  ${t(item.labelEn, item.labelZh)}${item.directCn ? t(' · Direct CN', ' · 国内直连') : ''} (${item.visionCount} ${t('vision models', '个视觉模型')})
                </option>
              `)}
            </select>
          </div>
        ` : null}

        ${preset.id === 'custom' ? html`
          <div class="wizard-quick-endpoints">
            <span class="small muted">${t('Quick-fill common endpoints:', '常用兼容接口一键填入：')}</span>
            <div class="row wrap" style="gap:6px">
              ${CUSTOM_ENDPOINT_TEMPLATES.map(tpl => html`
                <button key=${tpl.id} type="button" class="ghost tiny" disabled=${step2Locked} onClick=${() => handleApplyCustomTemplate(tpl)}>
                  ${t(tpl.labelEn, tpl.labelZh)}
                </button>
              `)}
            </div>
          </div>
        ` : null}

        <div class="grid2" style="gap:12px;margin-top:14px">
          ${preset.custom ? html`
            <div class="wizard-field">
              <label for="wizard-base-url">${t('API Base URL', '接口地址（Base URL）')}</label>
              <input id="wizard-base-url" type="url" disabled=${step2Locked} value=${customBaseUrl} onInput=${e => handleCustomBaseUrlInput(e.currentTarget.value)} placeholder="https://api.example.com/v1" />
            </div>
            <div class="wizard-field">
              <label for="wizard-provider-name">${t('Provider label', '服务商标识')}</label>
              <input id="wizard-provider-name" type="text" disabled=${step2Locked} value=${customProviderName} onInput=${e => handleCustomProviderInput(e.currentTarget.value)} placeholder=${preset.provider} />
            </div>
          ` : null}

          <div class="wizard-field">
            <div class="row between wrap" style="gap:8px">
              <label for="wizard-model-id">${t('Vision model ID', '视觉模型 ID')}</label>
              ${preset.custom ? html`
                <button type="button" class="link small" disabled=${step2Locked || fetchingRemoteModels} onClick=${handleFetchRemoteModels}>
                  ${fetchingRemoteModels ? t('Fetching /models…', '正在拉取模型…') : t('Fetch /models list', '拉取接口模型列表')}
                </button>
              ` : null}
            </div>
            ${!preset.custom && catalogModels.length > 0 ? html`
              <select key=${preset.id} id="wizard-model-id" disabled=${step2Locked} value=${modelId} onChange=${e => handleModelIdChange(e.currentTarget.value)}>
                ${catalogModels.map(item => html`<option key=${item.id} value=${item.id} selected=${item.id === modelId}>${item.id}${item.reasoning ? ' · reasoning' : ''}</option>`)}
              </select>
            ` : html`
              <input id="wizard-model-id" type="text" list=${remoteModelList.length > 0 ? 'wizard-remote-models' : undefined} disabled=${step2Locked} value=${modelId} onInput=${e => handleModelIdChange(e.currentTarget.value)} placeholder=${preset.defaultModel} />
              ${remoteModelList.length > 0 ? html`
                <datalist id="wizard-remote-models">
                  ${remoteModelList.map(id => html`<option key=${id} value=${id} />`)}
                </datalist>
              ` : null}
            `}
          </div>

          <div class="wizard-field">
            <label for="wizard-api-key">
              ${t('API key', 'API 密钥')} <span class="mono small muted">(${activeApiKeyEnv})</span>
              ${currentKeySaved ? html` <${Badge} kind="ok">${t('Saved', '已保存')}<//>` : null}
            </label>
            <input id="wizard-api-key" type="password" autocomplete="off" spellcheck="false" disabled=${step2Locked} value=${apiKey} onInput=${e => handleApiKeyInput(e.currentTarget.value)} placeholder=${currentKeySaved ? t('Leave blank to keep existing key', '留空保持已保存的密钥不变') : preset.keyPlaceholder} />
            ${preset.id === 'ollama' ? html`<div class="small muted">${t(
              'Local Ollama needs no real API key by default. Enter a placeholder such as “ollama”, then use Test connection to verify image input before saving.',
              '本地 Ollama 默认无需真实密钥，填写任意占位符（如 ollama）即可。保存前请点击「测试连接」，用真实图片验证视觉能力。',
            )}</div>` : null}
            <div class="small muted">
              ${hasSavedEnvKey && !targetMatchesSavedCredential
                ? t('Endpoint or provider changed — enter the API key for this endpoint (existing key will not be reused).', '接口地址或服务商已变更，请填写新接口的 API 密钥（不会自动复用旧密钥）。')
                : (!preset.custom && builtinBaseUrl)
                  ? t(`Keeping existing gateway URL: ${builtinBaseUrl}`, `已保留当前网关地址：${builtinBaseUrl}`)
                  : t('Stored locally in credentials.json with restricted permissions; never included in backups.', '以受限权限本地保存在 credentials.json 中，绝不会被打包进备份快照。')}
            </div>
          </div>
        </div>

        <div class="wizard-proxy-box">
          <div class="row between wrap">
            <span class="small muted">
              ${t('Network proxy:', '网络代理：')}
              <strong>${desktopProxy?.mode === 'direct' ? t('Direct', '直连') : desktopProxy?.effectiveProxyDisplay ? desktopProxy.effectiveProxyDisplay : t('Follow system (none detected)', '跟随系统（当前未检测到系统代理）')}</strong>
            </span>
            <button type="button" class="link small" onClick=${() => setShowProxy(v => !v)}>
              ${showProxy ? t('Hide proxy settings', '收起代理设置') : t('Connection timed out? Configure proxy', '连不上海外接口？调整代理')}
            </button>
          </div>
          ${showProxy ? html`<div class="row wrap" style="gap:8px;margin-top:10px">
            <select value=${proxyMode} onChange=${e => setProxyMode(e.currentTarget.value)} aria-label=${t('Proxy mode', '代理模式')}>
              <option value="system">${t('Follow OS system proxy', '跟随系统代理（Clash/v2rayN 等）')}</option>
              <option value="manual">${t('Manual proxy URL (http/https/socks5)', '手动填写代理地址（http/https/socks5）')}</option>
              <option value="direct">${t('Direct (no proxy)', '直连（不使用代理）')}</option>
            </select>
            ${proxyMode === 'manual' ? html`
              <input type="text" style="flex:1;min-width:200px" value=${manualProxyUrl} onInput=${e => setManualProxyUrl(e.currentTarget.value)} placeholder="http://127.0.0.1:7890" />
            ` : null}
            <button type="button" class="ghost tiny" disabled=${step2Locked} onClick=${handleSaveProxy}>
              ${savingProxy ? t('Applying…', '应用中…') : t('Apply proxy', '应用代理')}
            </button>
          </div>` : null}
        </div>

        ${testResult ? html`
          <p class=${`note small ${testResult.ok ? 'ok' : 'error'}`} style="margin:12px 0 0">
            ${testResult.ok ? `✓ ${testResult.reply}` : testResult.error}
          </p>
        ` : null}

        <div class="wizard-foot">
          <button type="button" class="ghost" disabled=${Boolean(busy) || savingProxy} onClick=${() => { setError(''); setStep(1); }}>← ${t('Back', '上一步')}</button>
          <div class="row wrap" style="gap:8px">
            <button type="button" class="ghost" disabled=${step2Locked} onClick=${handleTestModel}>
              ${busy === 'test' ? t('Testing…', '正在测试连接…') : t('Test connection', '测试连接')}
            </button>
            <button type="button" class="primary" disabled=${step2Locked} onClick=${handleStep2Next}>
              ${busy === 'save-model' ? t('Saving…', '保存中…') : t('Save & continue →', '保存并继续 →')}
            </button>
          </div>
        </div>
      </div>` : null}

      ${step === 3 ? html`<div class="wizard-body">
        <h1>${t('Everything is ready', '一切就绪，准备唤醒')}</h1>
        <p class="muted">${t('Start the background runtime and jump straight into Local Chat. You can connect Discord, Telegram, Bilibili, or other apps anytime later.', '点击下方按钮启动后台进程并直接打开本地对话。之后随时可以在「应用与账号」中一键扩展 Discord、Telegram、B 站等更多世界。')}</p>

        <div class="wizard-summary">
          <div><span class="muted small">${t('Resident', '数字生命')}</span><strong>${overview?.identityName || name}</strong></div>
          <div>
            <span class="muted small">${t('Vision model', '视觉模型')}</span>
            <strong class="mono">${modelId}</strong>
            ${preset.custom
              ? (testResult?.ok && testResult.seq === draftSeqRef.current && (testResult.secretRevision == null || testResult.secretRevision === secretsSnap?.revision)
                ? html` <${Badge} kind="ok">${t('Vision verified', '视觉探测已通过')}<//>`
                : html` <${Badge} kind="warn">${t('Unverified custom endpoint', '自定义接口尚未实测')}<//>`)
              : null}
          </div>
          <div><span class="muted small">${t('Starter chat', '初始对话通道')}</span><strong>${t('Local Chat (main & lounge rooms)', '本地对话（含 main / lounge 双房间）')}</strong></div>
          <div><span class="muted small">${t('Data directory', '数据保存位置')}</span><strong class="mono small">${overview?.desktop?.dataDir || ''}</strong></div>
        </div>

        <div class="wizard-foot">
          <button type="button" class="ghost" disabled=${Boolean(busy)} onClick=${() => { setError(''); void refreshSecretsRevisionOnly(); setStep(2); }}>← ${t('Back', '上一步')}</button>
          <button type="button" class="primary" disabled=${Boolean(busy)} onClick=${handleWakeAndChat}>
            <${Icon} name="chat" />
            ${busy === 'wake' ? t('Waking up…', '正在唤醒…') : t('Wake up & start chatting', '唤醒 TA 并开始对话')}
          </button>
        </div>
      </div>` : null}
    </div>
  </div>`;
}
