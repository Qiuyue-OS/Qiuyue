import { Icon } from './icons.js';
import { api, Badge, failed, getLang, html, setLang, t, toast, useEffect, useMemo, useRef, useState } from './lib.js';

const WIZARD_STEP_KEY = 'qiuyue_wizard_step';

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
const FEATURED_ORDER_ZH = [
  'zai-coding-cn',
  'moonshotai-cn',
  'qwen-token-plan-cn',
  'minimax-cn',
  'deepseek',
  'google',
  'openai',
  'openrouter',
];

const FEATURED_ORDER_EN = [
  'openai',
  'anthropic',
  'google',
  'openrouter',
  'xai',
  'mistral',
];

/** Synchronous bootstrap fallback used only before `GET /api/catalog` resolves. */
const BOOTSTRAP_BUILTIN_PROVIDERS = [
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
const SPECIAL_CUSTOM_PRESETS = [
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
const CUSTOM_ENDPOINT_TEMPLATES = [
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

function toBuiltinPreset(entry) {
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

function defaultPresetForLang(lang) {
  return lang === 'zh' ? 'zai-coding-cn' : 'openai';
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
  const initialLang = useMemo(() => detectInitialLang(overview), []);
  const initialDefaultId = defaultPresetForLang(initialLang);
  const initialBootstrap = BOOTSTRAP_BUILTIN_PROVIDERS.find(item => item.id === initialDefaultId) ?? BOOTSTRAP_BUILTIN_PROVIDERS[0];

  const [step, setStepState] = useState(() => initialStepFor(overview));
  const [lang, setWizardLang] = useState(initialLang);
  const [name, setName] = useState(() => {
    if (overview?.onboarding?.configExists && overview?.identityName) return overview.identityName;
    return initialLang === 'zh' ? '秋月' : 'Qiuyue';
  });
  const [customPersona, setCustomPersona] = useState('');
  const [showPersonaEdit, setShowPersonaEdit] = useState(false);

  // Snapshots loaded before editing so PUT preserves 409 conflict checks and unrelated keys.
  const [configSnap, setConfigSnap] = useState(null);
  const [personaSnap, setPersonaSnap] = useState(null);
  const [secretsSnap, setSecretsSnap] = useState(null);

  // Dynamic vision-capable built-in providers loaded from `GET /api/catalog`.
  const [builtinCatalogProviders, setBuiltinCatalogProviders] = useState(() => BOOTSTRAP_BUILTIN_PROVIDERS.map(toBuiltinPreset));

  // Step 2: vision model & credentials (all effective target fields live in draft state)
  const [presetId, setPresetId] = useState(initialBootstrap.id);
  const [catalogModels, setCatalogModels] = useState([]);
  const [remoteModelList, setRemoteModelList] = useState([]);
  const [fetchingRemoteModels, setFetchingRemoteModels] = useState(false);
  const [modelId, setModelId] = useState(initialBootstrap.defaultModel);
  const [builtinBaseUrl, setBuiltinBaseUrl] = useState('');
  const [customBaseUrl, setCustomBaseUrl] = useState('https://dashscope.aliyuncs.com/compatible-mode/v1');
  const [customProviderName, setCustomProviderName] = useState('custom-vision');
  const [activeApiKeyEnv, setActiveApiKeyEnv] = useState(initialBootstrap.apiKeyEnv);
  const [apiKey, setApiKey] = useState('');
  const [testResult, setTestResult] = useState(null);
  const [modelSnapshotsLoaded, setModelSnapshotsLoaded] = useState(() => !overview?.onboarding?.configExists);
  const [snapshotLoadError, setSnapshotLoadError] = useState('');

  // Expandable Advanced section (Base URL / Provider label / Network proxy)
  const desktopProxy = overview?.desktop?.proxy;
  const [showAdvanced, setShowAdvanced] = useState(false);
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

  const { featuredBuiltinPresets, extraBuiltinPresets } = useMemo(() => {
    const order = lang === 'zh' ? FEATURED_ORDER_ZH : FEATURED_ORDER_EN;
    const byId = new Map(builtinCatalogProviders.map(item => [item.id, item]));
    const featured = [];
    const seen = new Set();
    for (const id of order) {
      const found = byId.get(id);
      if (found) {
        featured.push(found);
        seen.add(id);
      }
    }
    const extra = builtinCatalogProviders.filter(item => !seen.has(item.id));
    return { featuredBuiltinPresets: featured, extraBuiltinPresets: extra };
  }, [builtinCatalogProviders, lang]);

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
  const advancedExpanded = showAdvanced || preset.id === 'custom' || Boolean(testResult && !testResult.ok);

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
      if (!localOllama) setShowAdvanced(true);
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
      if (nextLang === 'zh' && name === 'Qiuyue') setName('秋月');
      if (nextLang === 'en' && name === '秋月') setName('Qiuyue');
      if (draftSeqRef.current === 0) {
        const nextDefault = allPresets.find(item => item.id === defaultPresetForLang(nextLang));
        if (nextDefault) {
          setPresetId(nextDefault.id);
          setModelId(nextDefault.defaultModel);
          setActiveApiKeyEnv(nextDefault.apiKeyEnv);
        }
      }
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
      setShowAdvanced(next.id === 'custom');
    } else {
      setShowAdvanced(false);
    }
    // Clear transient key (auto-fill 'ollama' placeholder for local Ollama), caches & prior test result (R02).
    setApiKey(next.id === 'ollama' ? 'ollama' : '');
    setCatalogModels([]);
    setRemoteModelList([]);
    bumpDraft();
  };

  const handleApplyCustomTemplate = tpl => {
    if (step2Locked) return;
    setCustomBaseUrl(tpl.baseUrl);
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
          ? t('The endpoint or provider changed. Please enter the API key for this endpoint.', '接口地址或服务商已变更，请填写新接口对应的 API Key。')
          : t('Please enter your API key first.', '请先填写 API Key。'));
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
    if (!trimmedId) throw new Error(t('Please enter or select a vision-capable model ID.', '请选择或填写一个支持看图的模型 ID。'));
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
        const snaps = await loadModelSnapshots({ hydrate: false });
        if (!snaps.cfg || !snaps.secrets) {
          setModelSnapshotsLoaded(false);
          await refresh?.();
          throw new Error(t('Failed to load newly initialized configuration. Please retry.', '加载初始化配置失败，请重试。'));
        }
        hydratedOnceRef.current = true;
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
          ? t('The endpoint or provider changed. Please enter the API key for this endpoint.', '接口地址或服务商已变更，请填写新接口对应的 API Key。')
          : t('Please enter your API key first.', '请先填写 API Key。'));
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
        throw new Error(t('The image probe was not confirmed.', '未能确认图片视觉探测结果。'));
      }
      const visionNote = result?.visionProbed
        ? t(' (vision image probe verified)', '（已通过视觉探测）')
        : '';
      setTestResult({
        ok: true,
        seq: reqSeq,
        secretRevision: trimmedKey ? null : (snapSecrets?.revision ?? null),
        reply: `${result?.text || t('Connected successfully!', '连接成功！')}${visionNote}`,
      });
    } catch (err) {
      if (draftSeqRef.current !== reqSeq) return;
      const detail = err?.message ?? String(err);
      const looksLikeNoVision = /image|vision|multimodal|不支持.*图|图片输入|image_url/i.test(detail);
      const error = preset.id === 'ollama' && (apiKey.trim() || currentKeySaved)
        ? t('Make sure Ollama is running with a vision-capable model installed.', '请确认 Ollama 已启动并安装了支持看图的视觉模型。') + ' ' + detail
        : preset.custom && looksLikeNoVision
          ? t('This model appears to be text-only. Choose a vision-capable model.', '该模型似乎仅支持纯文本，请选择支持看图的模型。') + ' ' + detail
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
          '上次连接测试未通过，请更换模型或修正接口后再试。',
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
          ? t('The endpoint or provider changed. Please enter the API key for this endpoint.', '接口地址或服务商已变更，请填写新接口对应的 API Key。')
          : t('Please enter your API key first.', '请先填写 API Key。'));
      }
      if (preset.id === 'ollama' && !currentTest) {
        throw new Error(t(
          'Use Test connection to verify image input before saving this Ollama model.',
          '请先点击「测试连接」，确认该 Ollama 模型支持看图后再保存。',
        ));
      }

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
    [2, t('Model & API key', '模型与密钥')],
    [3, t('Wake & chat', '开始对话')],
  ];

  return html`<div class="wizard-shell">
    <div class="wizard-topbar">
      <div class="brand">
        <span class="brand-moon" aria-hidden="true"></span>
        <span>${t('Qiuyue OS', '秋月 OS')}<small>DIGITAL LIFE OS</small></span>
      </div>
      <div class="row wrap" style="gap:8px">
        ${overview?.desktop?.portable ? html`<${Badge} kind="info">${t('Portable', '便携模式')}<//>` : null}
        <button type="button" class="ghost tiny" onClick=${handleSkip}>${t('Skip to workbench →', '跳过向导 →')}</button>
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
        <p class="muted">${t('Three quick steps and you’re ready to chat.', '三步完成设置，马上就能聊起来。')}</p>

        <div class="wizard-field">
          <label>${t('Language / 界面语言', '界面语言 / Language')}</label>
          <div class="row wrap" style="gap:8px">
            <button type="button" class=${lang === 'zh' ? 'primary' : 'ghost'} onClick=${() => handleSelectLanguage('zh')}>简体中文</button>
            <button type="button" class=${lang === 'en' ? 'primary' : 'ghost'} onClick=${() => handleSelectLanguage('en')}>English</button>
          </div>
        </div>

        <div class="wizard-field">
          <label for="wizard-name">${t('Resident name', '起个名字')}</label>
          <input id="wizard-name" type="text" maxlength="80" value=${name} onInput=${e => setName(e.currentTarget.value)} placeholder=${t('e.g. Qiuyue', '例如：秋月')} />
          <div class="small muted">${t('You can change the name and persona anytime.', '之后随时可修改名字和人设。')}</div>
        </div>

        <div class="wizard-field">
          <button type="button" class="link small" disabled=${Boolean(busy)} onClick=${() => {
            if (!showPersonaEdit && !personaSnap && (configSnap || overview?.onboarding?.configExists)) return loadPersona();
            setShowPersonaEdit(v => !v);
          }}>
            ${showPersonaEdit
              ? t('Skip persona editing', '跳过人设编辑')
              : t('Write a custom persona (optional)', '自定义人设（可选）')}
          </button>
          ${showPersonaEdit ? html`
            <textarea rows="5" disabled=${Boolean(busy)} value=${customPersona} onInput=${e => setCustomPersona(e.currentTarget.value)} placeholder=${t('Personality, interests, and speaking style…', '写下 TA 的性格、兴趣与说话风格……')}></textarea>
            ${configSnap || overview?.onboarding?.configExists ? html`
              <button type="button" class="link small" disabled=${Boolean(busy)} onClick=${loadPersona}>
                ${t('Reload persona and discard draft', '重新加载人设并放弃草稿')}
              </button>` : null}
          ` : null}
        </div>

        <div class="wizard-foot">
          <span></span>
          <button type="button" class="primary" disabled=${Boolean(busy)} onClick=${handleStep1Next}>
            ${busy === 'init' ? t('Preparing…', '正在初始化…') : t('Continue →', '下一步 →')}
          </button>
        </div>
      </div>` : null}

      ${step === 2 ? html`<div class="wizard-body">
        <h1>${t('Choose a vision model', '选择视觉模型')}</h1>
        <p class="muted">${t('Pick a vision-capable model so they can see photos and stickers.', '需要支持看图的模型，TA 才能看懂照片和表情包。')}</p>

        ${step2WaitingForSnapshots ? html`
          <p class=${`note small ${snapshotLoadError ? 'error' : 'info'}`} style="margin:0 0 12px">
            ${snapshotLoadError
              ? html`${t('Failed to load existing model settings:', '加载当前模型配置失败：')} ${snapshotLoadError} <button type="button" class="link small" onClick=${retryLoadModelSnapshots}>${t('Retry', '重试')}</button>`
              : t('Loading current model settings…', '正在加载模型配置…')}
          </p>
        ` : null}

        <div class=${`preset-grid compact-presets ${featuredGridPresets.length <= 8 ? 'cols-4' : ''}`}>
          ${featuredGridPresets.map(item => html`
            <button key=${item.id} type="button" disabled=${step2Locked} class=${`preset-tile ${presetId === item.id ? 'is-selected' : ''}`} onClick=${() => handleSelectPreset(item.id)}>
              <div class="preset-tile-head">
                <strong>${t(item.labelEn, item.labelZh)}</strong>
                ${item.tagEn ? html`<span class="preset-tag">${t(item.tagEn, item.tagZh)}</span>` : null}
              </div>
            </button>
          `)}
        </div>

        ${extraBuiltinPresets.length > 0 ? html`
          <div class=${`wizard-more-row ${selectedExtraBuiltin ? 'is-selected' : ''}`}>
            <label for="wizard-more-provider">${t('More providers', '其他供应商')}</label>
            <select id="wizard-more-provider" disabled=${step2Locked} value=${selectedExtraBuiltin ? selectedExtraBuiltin.id : ''} onChange=${e => { if (e.currentTarget.value) handleSelectPreset(e.currentTarget.value); }}>
              <option value="">${t('Choose another provider…', '选择更多供应商…')}</option>
              ${extraBuiltinPresets.map(item => html`
                <option key=${item.id} value=${item.id} selected=${selectedExtraBuiltin?.id === item.id}>
                  ${t(item.labelEn, item.labelZh)}${item.directCn ? t(' · Direct CN', ' · 直连') : ''}
                </option>
              `)}
            </select>
          </div>
        ` : null}

        <div class="grid2" style="gap:12px;margin-top:16px">
          <div class="wizard-field">
            <label for="wizard-api-key">
              ${t('API Key', 'API Key')} <span class="mono small muted">${activeApiKeyEnv}</span>
              ${currentKeySaved ? html` <${Badge} kind="ok">${t('Saved', '已保存')}<//>` : null}
            </label>
            <input id="wizard-api-key" type="password" autocomplete="off" spellcheck="false" disabled=${step2Locked} value=${apiKey} onInput=${e => handleApiKeyInput(e.currentTarget.value)} placeholder=${currentKeySaved ? t('Leave blank to keep existing key', '留空保持已保存的密钥') : t('Paste API key', '粘贴 API Key')} />
            <div class="small muted">
              ${hasSavedEnvKey && !targetMatchesSavedCredential
                ? t('Provider changed — enter the API key for this endpoint.', '服务商已变更，请填写新接口的 API Key。')
                : (!preset.custom && builtinBaseUrl)
                  ? t(`Gateway: ${builtinBaseUrl}`, `当前网关：${builtinBaseUrl}`)
                  : t('Stored locally on this device.', '仅保存在本机。')}
            </div>
          </div>

          <div class="wizard-field">
            <div class="row between wrap" style="gap:8px">
              <label for="wizard-model-id">${t('Model', '模型')}</label>
              ${preset.custom ? html`
                <button type="button" class="link small" disabled=${step2Locked || fetchingRemoteModels} onClick=${handleFetchRemoteModels}>
                  ${fetchingRemoteModels ? t('Fetching…', '拉取中…') : t('Fetch models', '拉取模型列表')}
                </button>
              ` : null}
            </div>
            ${!preset.custom && catalogModels.length > 0 ? html`
              <select key=${preset.id} id="wizard-model-id" disabled=${step2Locked} value=${modelId} onChange=${e => handleModelIdChange(e.currentTarget.value)}>
                ${catalogModels.map(item => html`<option key=${item.id} value=${item.id} selected=${item.id === modelId}>${item.id}</option>`)}
              </select>
            ` : html`
              <input id="wizard-model-id" type="text" list=${remoteModelList.length > 0 ? 'wizard-remote-models' : undefined} disabled=${step2Locked} value=${modelId} onInput=${e => handleModelIdChange(e.currentTarget.value)} placeholder=${t('Select or enter model ID', '选择或输入模型 ID')} />
              ${remoteModelList.length > 0 ? html`
                <datalist id="wizard-remote-models">
                  ${remoteModelList.map(id => html`<option key=${id} value=${id} />`)}
                </datalist>
              ` : null}
            `}
          </div>
        </div>

        <details class="wizard-advanced" open=${advancedExpanded} onToggle=${e => setShowAdvanced(e.currentTarget.open)}>
          <summary class="small muted">
            ${preset.custom
              ? t('Endpoint & network proxy', '接口地址与网络代理')
              : t('Network proxy settings', '网络代理设置')}
            ${testResult && !testResult.ok ? html` <${Badge} kind="warn">${t('Check connection', '检查连接')}<//>` : null}
          </summary>

          <div class="wizard-advanced-body">
            ${preset.id === 'custom' ? html`
              <div class="wizard-quick-endpoints" style="margin-top:0;margin-bottom:10px">
                <span class="small muted">${t('Quick-fill:', '快捷填入：')}</span>
                <div class="row wrap" style="gap:6px">
                  ${CUSTOM_ENDPOINT_TEMPLATES.map(tpl => html`
                    <button key=${tpl.id} type="button" class="ghost tiny" disabled=${step2Locked} onClick=${() => handleApplyCustomTemplate(tpl)}>
                      ${t(tpl.labelEn, tpl.labelZh)}
                    </button>
                  `)}
                </div>
              </div>
            ` : null}

            ${preset.custom ? html`
              <div class="grid2" style="gap:12px">
                <div class="wizard-field" style="margin-bottom:8px">
                  <label for="wizard-base-url">${t('API Base URL', '接口地址（Base URL）')}</label>
                  <input id="wizard-base-url" type="url" disabled=${step2Locked} value=${customBaseUrl} onInput=${e => handleCustomBaseUrlInput(e.currentTarget.value)} placeholder="https://api.example.com/v1" />
                </div>
                <div class="wizard-field" style="margin-bottom:8px">
                  <label for="wizard-provider-name">${t('Provider label', '服务商标识')}</label>
                  <input id="wizard-provider-name" type="text" disabled=${step2Locked} value=${customProviderName} onInput=${e => handleCustomProviderInput(e.currentTarget.value)} placeholder=${preset.provider} />
                </div>
              </div>
            ` : null}

            <div class="row wrap" style="gap:8px;align-items:center">
              <span class="small muted">${t('Proxy:', '代理：')}</span>
              <select value=${proxyMode} onChange=${e => setProxyMode(e.currentTarget.value)} aria-label=${t('Proxy mode', '代理模式')}>
                <option value="system">${t('Follow system proxy', '跟随系统代理')}</option>
                <option value="manual">${t('Manual proxy URL', '手动填写代理地址')}</option>
                <option value="direct">${t('Direct (no proxy)', '直连（不使用代理）')}</option>
              </select>
              ${proxyMode === 'manual' ? html`
                <input type="text" style="flex:1;min-width:180px" value=${manualProxyUrl} onInput=${e => setManualProxyUrl(e.currentTarget.value)} placeholder="http://127.0.0.1:7890" />
              ` : null}
              <button type="button" class="ghost tiny" disabled=${step2Locked} onClick=${handleSaveProxy}>
                ${savingProxy ? t('Applying…', '应用中…') : t('Apply', '应用')}
              </button>
            </div>
          </div>
        </details>

        ${testResult ? html`
          <p class=${`note small ${testResult.ok ? 'ok' : 'error'}`} style="margin:12px 0 0">
            ${testResult.ok ? `✓ ${testResult.reply}` : testResult.error}
          </p>
        ` : null}

        <div class="wizard-foot">
          <button type="button" class="ghost" disabled=${Boolean(busy) || savingProxy} onClick=${() => { setError(''); setStep(1); }}>← ${t('Back', '上一步')}</button>
          <div class="row wrap" style="gap:8px">
            <button type="button" class="ghost" disabled=${step2Locked} onClick=${handleTestModel}>
              ${busy === 'test' ? t('Testing…', '测试中…') : t('Test connection', '测试连接')}
            </button>
            <button type="button" class="primary" disabled=${step2Locked} onClick=${handleStep2Next}>
              ${busy === 'save-model' ? t('Saving…', '保存中…') : t('Save & continue →', '保存并继续 →')}
            </button>
          </div>
        </div>
      </div>` : null}

      ${step === 3 ? html`<div class="wizard-body">
        <h1>${t('Everything is ready', '一切就绪')}</h1>
        <p class="muted">${t('Ready to chat right away. You can connect Discord, Telegram, QQ, and more anytime.', '现在就可以开始聊天，之后随时可以接入 Discord、Telegram、QQ 等平台。')}</p>

        <div class="wizard-summary">
          <div><span class="muted small">${t('Resident', '数字生命')}</span><strong>${overview?.identityName || name}</strong></div>
          <div>
            <span class="muted small">${t('Vision model', '视觉模型')}</span>
            <strong class="mono">${modelId}</strong>
            ${preset.custom
              ? (testResult?.ok && testResult.seq === draftSeqRef.current && (testResult.secretRevision == null || testResult.secretRevision === secretsSnap?.revision)
                ? html` <${Badge} kind="ok">${t('Vision verified', '视觉已验证')}<//>`
                : html` <${Badge} kind="warn">${t('Unverified endpoint', '尚未实测')}<//>`)
              : null}
          </div>
          <div><span class="muted small">${t('Starter chat', '初始对话')}</span><strong>${t('Local Chat', '本地对话')}</strong></div>
        </div>

        <div class="wizard-foot">
          <button type="button" class="ghost" disabled=${Boolean(busy)} onClick=${() => { setError(''); void refreshSecretsRevisionOnly(); setStep(2); }}>← ${t('Back', '上一步')}</button>
          <button type="button" class="primary" disabled=${Boolean(busy)} onClick=${handleWakeAndChat}>
            <${Icon} name="chat" />
            ${busy === 'wake' ? t('Waking up…', '正在唤醒…') : t('Wake up & start chatting', '唤醒并开始聊天')}
          </button>
        </div>
      </div>` : null}
    </div>
  </div>`;
}
