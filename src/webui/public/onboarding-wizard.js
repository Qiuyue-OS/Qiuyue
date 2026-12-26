import { Icon } from './icons.js';
import { api, Badge, confirmAction, getLang, html, setLang, t, toast, useEffect, useMemo, useOperation, useRef, useState } from './lib.js';

import { useUnsavedChanges } from './navigation.js';
import { MoonScene } from './moon-scene.js';
import { initialStepFor, openStarterChat, writeSavedWizardStep } from './setup-flow.js';
import {
  BOOTSTRAP_BUILTIN_PROVIDERS, CREDENTIAL_ENV_RE, OPEN_PLATFORM_PRESETS, SPECIAL_CUSTOM_PRESETS, CUSTOM_ENDPOINT_TEMPLATES,
  FEATURED_ORDER_ZH, FEATURED_ORDER_EN, deriveCustomApiKeyEnv, normalizeBaseUrl, toBuiltinPreset, validEndpoint,
} from './setup-models.js';

function detectInitialLang(overview) {
  if (overview?.onboarding?.configExists && overview?.lang) return overview.lang;
  const nav = typeof navigator !== 'undefined' ? (navigator.language || '') : '';
  return nav.toLowerCase().startsWith('zh') ? 'zh' : (overview?.lang || 'en');
}

function defaultPresetForLang(lang) {
  return lang === 'zh' ? 'deepseek' : 'openai';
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
  // Sync before computing any localized labels, including memoized endpoints.
  if (getLang() !== lang) setLang(lang);
  const [name, setName] = useState(() => {
    if (overview?.onboarding?.configExists && overview?.identityName) return overview.identityName;
    return initialLang === 'zh' ? '秋月' : 'Qiuyue';
  });
  const [customPersona, setCustomPersona] = useState('');
  const [showPersonaEdit, setShowPersonaEdit] = useState(false);
  const [starters, setStarters] = useState([]);
  const [selectedStarterId, setSelectedStarterId] = useState(() => (
    overview?.onboarding?.configExists ? '' : 'default'
  ));
  const [starterPersonaApplied, setStarterPersonaApplied] = useState(false);
  const nameBeforeStarter = useRef(null);
  const undoStarterName = () => {
    if (nameBeforeStarter.current !== null) setName(nameBeforeStarter.current);
    nameBeforeStarter.current = null;
  };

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
  const [customBaseUrl, setCustomBaseUrl] = useState('');
  const [customApi, setCustomApi] = useState('openai-completions');
  const [customProviderName, setCustomProviderName] = useState('custom');
  const [customKeyEnvOverride, setCustomKeyEnvOverride] = useState('');
  const [activeApiKeyEnv, setActiveApiKeyEnv] = useState(initialBootstrap.apiKeyEnv);
  const [apiKey, setApiKey] = useState('');
  const [revealKey, setRevealKey] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [modelSnapshotsLoaded, setModelSnapshotsLoaded] = useState(() => !overview?.onboarding?.configExists);
  const [snapshotLoadError, setSnapshotLoadError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [launchStage, setLaunchStage] = useState('idle');
  const [errorField, setErrorField] = useState('');
  const readSeq = useRef(0);
  const createdFiles = useRef(false);

  // Expandable Advanced section (Base URL / Provider label / Network proxy)
  const desktopProxy = overview?.desktop?.proxy;
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [proxyMode, setProxyMode] = useState(desktopProxy?.mode || 'system');
  const [manualProxyUrl, setManualProxyUrl] = useState(desktopProxy?.manualProxyDisplay || '');
  const [busy, perform] = useOperation();
  const savingProxy = busy === 'proxy';
  const [savedProxy, setSavedProxy] = useState({ mode: proxyMode, url: manualProxyUrl });
  const dirtyProxy = proxyMode !== savedProxy.mode || (proxyMode === 'manual' && manualProxyUrl.trim() !== savedProxy.url);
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
    setErrorField('');
  };

  const setStep = next => {
    setError('');
    setErrorField('');
    setRevealKey(false);
    setLaunchStage('idle');
    setStepState(next);
    writeSavedWizardStep(next);
  };

  useEffect(() => {
    window.scrollTo?.(0, 0);
    document.getElementById('wizard-title')?.focus({ preventScroll: true });
  }, [step]);

  useEffect(() => {
    if (busy || !(error || testResult?.error || snapshotLoadError)) return;
    const target = document.getElementById(errorField) || document.querySelector('.wizard-shell [role="alert"]');
    target?.focus?.({ preventScroll: true });
    const field = target?.closest('.wizard-field, .wizard-advanced-body');
    (field ?? target)?.scrollIntoView?.({ block: 'nearest' });
  }, [busy, error, testResult?.error, snapshotLoadError, errorField]);

  useEffect(() => {
    if (busy === 'wake' || (!busy && step === 2 && testResult?.ok && !error)) {
      document.querySelector('.wizard-body .wizard-progress')?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [busy, step, testResult, error]);

  const allPresets = useMemo(
    () => [...builtinCatalogProviders, ...OPEN_PLATFORM_PRESETS, ...SPECIAL_CUSTOM_PRESETS],
    [builtinCatalogProviders],
  );

  const { featuredPresets, extraBuiltinPresets } = useMemo(() => {
    const order = lang === 'zh' ? FEATURED_ORDER_ZH : FEATURED_ORDER_EN;
    const byId = new Map([...builtinCatalogProviders, ...OPEN_PLATFORM_PRESETS].map(item => [item.id, item]));
    const featured = [];
    const seen = new Set();
    for (const id of order) {
      const found = byId.get(id);
      if (found) {
        featured.push(found);
        seen.add(id);
      }
    }
    // Open-platform presets have no fallback entry in the built-in provider menu.
    const selected = OPEN_PLATFORM_PRESETS.find(item => item.id === presetId);
    if (selected && !seen.has(selected.id)) featured.push(selected);
    const extra = builtinCatalogProviders.filter(item => !seen.has(item.id));
    return { featuredPresets: featured, extraBuiltinPresets: extra };
  }, [builtinCatalogProviders, lang, presetId]);

  const featuredGridPresets = useMemo(
    () => [...featuredPresets, ...SPECIAL_CUSTOM_PRESETS],
    [featuredPresets],
  );

  const langStarters = useMemo(() => (
    starters
      .filter(item => item.language === lang)
      .sort((a, b) => Number(b.id === 'default') - Number(a.id === 'default'))
  ), [starters, lang]);

  const selectedStarter = useMemo(
    () => langStarters.find(item => item.id === selectedStarterId) ?? null,
    [langStarters, selectedStarterId],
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

  const usesDerivedKeyEnv = preset.custom && preset.id !== 'ollama';
  const effectiveProvider = preset.custom ? (customProviderName.trim() || preset.provider) : preset.provider;
  const effectiveBaseUrl = preset.custom ? normalizeBaseUrl(customBaseUrl) : normalizeBaseUrl(builtinBaseUrl);
  const effectiveApi = preset.custom ? customApi : '';
  const derivedCustomApiKeyEnv = usesDerivedKeyEnv
    ? deriveCustomApiKeyEnv(customProviderName, customBaseUrl)
    : preset.apiKeyEnv;
  const effectiveApiKeyEnv = usesDerivedKeyEnv
    ? (customKeyEnvOverride.trim() || derivedCustomApiKeyEnv)
    : activeApiKeyEnv;
  const hasSavedEnvKey = Boolean(savedKeyMap.get(effectiveApiKeyEnv));

  // Blank-key reuse is ONLY permitted when the saved model on disk is already bound to this
  // exact (provider, baseUrl, api, apiKeyEnv) target — matching the server's exact invariant (R02).
  const targetMatchesSavedCredential = Boolean(
    savedModel
    && String(savedModel.provider ?? '').trim() === effectiveProvider
    && String(savedModel.apiKeyEnv ?? '').trim() === effectiveApiKeyEnv
    && String(savedModel.api ?? '').trim() === effectiveApi
    && normalizeBaseUrl(savedModel.baseUrl) === effectiveBaseUrl,
  );
  const currentKeySaved = hasSavedEnvKey && targetMatchesSavedCredential;
  const step2WaitingForSnapshots = !modelSnapshotsLoaded && (overview?.onboarding?.configExists || createdFiles.current);
  const step2Locked = Boolean(busy || step2WaitingForSnapshots);
  const locked = Boolean(busy || fetchingRemoteModels);
  const hasExistingInstallation = Boolean(configSnap || overview?.onboarding?.configExists || createdFiles.current);
  const personaDraftUnsaved = Boolean(
    step === 1 && (
      (showPersonaEdit && (
        hasExistingInstallation
          ? customPersona !== (personaSnap?.text ?? '')
          : Boolean(customPersona.trim() && !(selectedStarterId === 'default' && selectedStarter && customPersona.trim() === selectedStarter.persona.trim()))
      ))
      || (starterPersonaApplied && hasExistingInstallation)
    ),
  );
  const unsaved = Boolean(dirtyProxy || (apiKey.trim() && !(preset.id === 'ollama' && apiKey === 'ollama')) || personaDraftUnsaved);
  useUnsavedChanges(unsaved);

  const displayedEndpoint = useMemo(() => {
    if (!preset.custom) {
      const url = builtinBaseUrl.trim() || preset.baseUrl || '';
      if (!url) return null;
      return {
        label: builtinBaseUrl.trim() ? t('Gateway', '自定义网关') : t('Endpoint', '请求地址'),
        value: url,
      };
    }
    const trimmed = customBaseUrl.trim();
    if (!trimmed || !validEndpoint(trimmed)) return null;
    try {
      return { label: t('Request host', '请求域名'), value: new URL(trimmed).host };
    } catch {
      return null;
    }
  }, [preset.custom, preset.baseUrl, builtinBaseUrl, customBaseUrl, lang]);

  const hydrateDraftFromModel = (raw, secrets, builtinList) => {
    const model = raw.model;
    if (!model || typeof model !== 'object') return;
    // init writes an example before the user has chosen a provider. Do not
    // switch presets on restart or reinterpret a real key or gateway.
    const starter = model.id === 'REPLACE_WITH_A_VISION_MODEL_FROM_MODELS_COMMAND'
      && model.provider === 'openai' && model.apiKeyEnv === 'MODEL_API_KEY'
      && Object.keys(model).length === 3
      && !secrets.entries?.some(entry => entry.name === model.apiKeyEnv && entry.set);
    const m = starter ? { provider: defaultPresetForLang(raw.uiLanguage) } : model;
    const savedEnv = typeof m.apiKeyEnv === 'string' && m.apiKeyEnv.trim() ? m.apiKeyEnv.trim() : '';
    const normalizedBase = normalizeBaseUrl(m.baseUrl);
    const localOllama = m.provider === 'ollama-local'
      && /^https?:\/\/(?:127\.0\.0\.1|localhost):11434(?:\/|$)/.test(normalizedBase);
    const openPlatform = OPEN_PLATFORM_PRESETS.find(item =>
      item.provider === m.provider
      && (m.api || item.api) === item.api
      && normalizeBaseUrl(item.baseUrl) === normalizedBase,
    );
    const openPlatformFeatured = Boolean(
      openPlatform && (raw.uiLanguage === 'zh' ? FEATURED_ORDER_ZH : FEATURED_ORDER_EN).includes(openPlatform.id),
    );
    if (localOllama || (m.api && m.baseUrl)) {
      const matched = localOllama
        ? SPECIAL_CUSTOM_PRESETS.find(item => item.id === 'ollama')
        : openPlatformFeatured
          ? openPlatform
          : SPECIAL_CUSTOM_PRESETS.find(item => item.id === 'custom');
      const hydratedProvider = String(m.provider || matched.provider);
      const hydratedBaseUrl = String(m.baseUrl);
      setPresetId(matched.id);
      setBuiltinBaseUrl('');
      setCustomBaseUrl(hydratedBaseUrl);
      setCustomProviderName(hydratedProvider);
      setCustomApi(m.api || matched.api);
      if (localOllama) {
        setCustomKeyEnvOverride('');
        setActiveApiKeyEnv(matched.apiKeyEnv);
      } else {
        const derived = deriveCustomApiKeyEnv(hydratedProvider, hydratedBaseUrl);
        setCustomKeyEnvOverride(savedEnv && savedEnv !== derived ? savedEnv : '');
        setActiveApiKeyEnv(savedEnv || derived);
      }
      setModelId(m.id && !String(m.id).startsWith('REPLACE_WITH_') ? String(m.id) : matched.defaultModel);
    } else {
      const matched = builtinList.find(item => item.provider === m.provider);
      if (matched) {
        setPresetId(matched.id);
        setBuiltinBaseUrl(typeof m.baseUrl === 'string' && m.baseUrl.trim() ? m.baseUrl.trim() : '');
        setCustomKeyEnvOverride('');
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

  const loadModelSnapshots = async ({ hydrate = false, replace = false } = {}) => {
    const request = ++readSeq.current;
    const reqSeq = draftSeqRef.current;
    setModelSnapshotsLoaded(false);
    setSnapshotLoadError('');
    try {
      const [cfg, secrets, builtinList] = await Promise.all([
        api('/api/config'),
        api('/api/secrets'),
        fetchBuiltinVisionProviders(),
      ]);
      if (request !== readSeq.current) return {};
      if (!cfg?.raw || !cfg.hash || !secrets?.revision) {
        throw new Error(t('Repair the configuration in the panel first.', '请先进入面板修复配置文件。'));
      }
      setConfigSnap(cfg);
      applyFreshSecrets(secrets);
      setConflict(false);
      if (replace) {
        nameBeforeStarter.current = null;
        setName(cfg.identityName || cfg.raw.identity?.name || name);
        setWizardLang(cfg.raw.uiLanguage === 'zh' ? 'zh' : 'en');
        hydrateDraftFromModel(cfg.raw, secrets, builtinList);
        setError('');
        if (step === 3) setStep(2);
        hydratedOnceRef.current = true;
        draftSeqRef.current++;
      }
      if (hydrate && !hydratedOnceRef.current && draftSeqRef.current === reqSeq && !modelActivityRef.current) {
        hydrateDraftFromModel(cfg.raw, secrets, builtinList);
        hydratedOnceRef.current = true;
      }
      setModelSnapshotsLoaded(true);
      return { cfg, secrets };
    } catch (err) {
      if (request === readSeq.current) setSnapshotLoadError(err?.message ?? String(err));
      return { cfg: null, secrets: null };
    }
  };

  // Advance the version only together with the visible text, never on a save retry.
  const loadPersona = () => perform('persona', async () => {
    setError('');
    try {
      const persona = await api('/api/persona');
      setPersonaSnap(persona);
      setCustomPersona(persona.text);
      undoStarterName();
      setSelectedStarterId('');
      setStarterPersonaApplied(false);
      setShowPersonaEdit(true);
    } catch (err) {
      setError(err.message);
    }
  });

  const retryLoadModelSnapshots = () => perform('reload', async () => {
    if (conflict && !await confirmAction(t('Load the latest settings and clear the unsaved model key?', '加载最新配置并清空未保存的模型密钥？'), t('Reload', '加载最新设置'), true)) return;
    await loadModelSnapshots({ hydrate: !hydratedOnceRef.current && draftSeqRef.current === 0, replace: conflict });
  });

  const fetchStarterPersonas = async () => {
    try {
      const data = await api('/api/persona/starters');
      if (Array.isArray(data?.starters)) setStarters(data.starters);
    } catch { /* starter picker degrades gracefully if unavailable */ }
  };

  useEffect(() => {
    void fetchStarterPersonas();
    if (overview?.onboarding?.configExists) {
      void loadModelSnapshots({ hydrate: true });
    } else {
      void fetchBuiltinVisionProviders();
    }
    return () => { readSeq.current++; };
  }, []);

  // Prefer catalog defaults once loaded, without resetting an edited endpoint.
  useEffect(() => {
    if (step !== 1 || configSnap || draftSeqRef.current || preset.custom) return;
    setActiveApiKeyEnv(preset.apiKeyEnv);
    setModelId(preset.defaultModel);
  }, [preset.apiKeyEnv, preset.defaultModel, step]);

  useEffect(() => {
    if (step !== 2 || !modelSnapshotsLoaded || preset.custom) {
      setCatalogModels([]);
      return;
    }
    let cancelled = false;
    const reqSeq = draftSeqRef.current;
    api(`/api/catalog?provider=${encodeURIComponent(preset.provider)}`)
      .then(data => {
        if (cancelled) return;
        const visionOnly = (data?.models ?? []).filter(item => Array.isArray(item.input) && item.input.includes('image'));
        setCatalogModels(visionOnly);
        const keepExisting = savedModel?.provider === preset.provider && savedModel.id === modelId;
        if (!keepExisting && draftSeqRef.current === reqSeq && visionOnly.length && !visionOnly.some(item => item.id === modelId)) {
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
  }, [step, preset.id, modelSnapshotsLoaded]);

  const changeApi = api => {
    if (customApi === api) return;
    setCustomApi(api);
    setRevealKey(false);
    setApiKey('');
    setRemoteModelList([]);
    bumpDraft();
  };

  const handleSelectLanguage = nextLang => {
    if (locked || nextLang === lang) return;
    const prevStarter = starters.find(item => item.language === lang && item.id === selectedStarterId);
    const nextStarter = starters.find(item => item.language === nextLang && item.id === selectedStarterId);
    setWizardLang(nextLang);
    if (!overview?.onboarding?.configExists && !createdFiles.current) {
      if (prevStarter && nextStarter && name === prevStarter.name) {
        setName(nextStarter.name);
      } else {
        if (nextLang === 'zh' && name === 'Qiuyue') setName('秋月');
        if (nextLang === 'en' && name === '秋月') setName('Qiuyue');
      }
      if (prevStarter && nextStarter && customPersona === prevStarter.persona) {
        setCustomPersona(nextStarter.persona);
      }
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

  const handleSelectStarter = item => {
    if (locked) return;
    const apply = () => {
      setError('');
      setErrorField('');
      setSelectedStarterId(item.id);
      nameBeforeStarter.current ??= name;
      setName(item.name);
      if (!hasExistingInstallation && item.id === 'default') {
        setStarterPersonaApplied(false);
        setCustomPersona(showPersonaEdit ? item.persona : '');
      } else {
        setStarterPersonaApplied(true);
        setCustomPersona(item.persona);
      }
    };
    if (hasExistingInstallation && !personaSnap) {
      void perform('persona', async () => {
        setError('');
        try {
          const persona = await api('/api/persona');
          setPersonaSnap(persona);
          apply();
        } catch (err) {
          setError(err.message);
        }
      });
      return;
    }
    apply();
  };

  const handleKeepExistingPersona = () => {
    if (locked) return;
    setSelectedStarterId('');
    setStarterPersonaApplied(false);
    undoStarterName();
    if (personaSnap) setCustomPersona(personaSnap.text);
    setError('');
    setErrorField('');
  };

  const handleSelectPreset = nextId => {
    if (fetchingRemoteModels) return;
    if (step2Locked || nextId === preset.id) return;
    const next = allPresets.find(item => item.id === nextId);
    if (!next) return;
    setRevealKey(false);
    setPresetId(next.id);
    setModelId(next.defaultModel);
    // Explicitly clear any preserved gateway URL and reset to the chosen preset's standard credential name.
    setBuiltinBaseUrl('');
    setCustomKeyEnvOverride('');
    setActiveApiKeyEnv(next.apiKeyEnv);
    if (next.custom) {
      setCustomBaseUrl(next.baseUrl);
      setCustomProviderName(next.provider);
      setCustomApi(next.api);
      setShowAdvanced(false);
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
    if (tpl.baseUrl === customBaseUrl && tpl.provider === customProviderName && customApi === 'openai-completions' && !customKeyEnvOverride) return;
    setRevealKey(false);
    setCustomBaseUrl(tpl.baseUrl);
    setCustomProviderName(tpl.provider || 'custom');
    setCustomApi('openai-completions');
    setCustomKeyEnvOverride('');
    setApiKey('');
    setRemoteModelList([]);
    bumpDraft();
  };

  const handleCustomBaseUrlInput = value => {
    if (value === customBaseUrl) return;
    setRevealKey(false);
    setCustomBaseUrl(value);
    setApiKey('');
    setRemoteModelList([]);
    bumpDraft();
  };

  const handleCustomProviderInput = value => {
    if (value === customProviderName) return;
    setRevealKey(false);
    setCustomProviderName(value);
    setApiKey('');
    setRemoteModelList([]);
    bumpDraft();
  };

  const handleCustomKeyEnvInput = value => {
    if (value === customKeyEnvOverride) return;
    setRevealKey(false);
    setCustomKeyEnvOverride(value);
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

  const validateTarget = ({ requireModel = true } = {}) => {
    if (preset.custom && !validEndpoint(customBaseUrl.trim())) {
      setErrorField('wizard-base-url');
      throw new Error(t('Enter an HTTP or HTTPS endpoint without login details.', '请填写以 http:// 或 https:// 开头、且不含登录信息的接口地址。'));
    }
    if (usesDerivedKeyEnv && !CREDENTIAL_ENV_RE.test(effectiveApiKeyEnv)) {
      setErrorField('wizard-api-key-env');
      throw new Error(t('Credential name must use environment variable syntax (e.g. COMPUTRIX_API_KEY).', '凭据名称须使用环境变量格式（例如 COMPUTRIX_API_KEY）。'));
    }
    if (requireModel && !modelId.trim()) {
      setErrorField('wizard-model-id');
      throw new Error(t('Select or enter a model ID.', '请选择或填写模型 ID。'));
    }
    if (!apiKey.trim() && !currentKeySaved) {
      setErrorField('wizard-api-key');
      throw new Error(hasSavedEnvKey && !targetMatchesSavedCredential
        ? t('The endpoint or provider changed. Please enter the API key for this endpoint.', '服务商或接口已改变，请填写对应的密钥。')
        : t('Please enter your API key first.', '请先填写 API Key。'));
    }
    if (dirtyProxy) {
      setShowAdvanced(true);
      setErrorField('wizard-proxy');
      throw new Error(t('Apply or undo the proxy change first.', '请先应用或撤销代理修改。'));
    }
    setErrorField('');
  };

  const handleFetchRemoteModels = async () => {
    if (!preset.custom || step2Locked || fetchingRemoteModels) return;
    const reqSeq = draftSeqRef.current;
    setFetchingRemoteModels(true);
    setError('');
    try {
      const base = customBaseUrl.trim();
      validateTarget({ requireModel: false });
      const snaps = (!configSnap || !secretsSnap) ? await loadModelSnapshots() : { cfg: configSnap, secrets: secretsSnap };
      const trimmedKey = apiKey.trim();
      const res = await api('/api/providers/models', {
        method: 'POST', timeout: 65_000,
        body: {
          provider: {
            id: 'wizard-custom',
            name: effectiveProvider,
            api: effectiveApi,
            baseUrl: base,
            apiKeyEnv: effectiveApiKeyEnv,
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
        input: sameCustomEndpoint && Array.isArray(preserved.input) ? [...new Set([...preserved.input, 'text', 'image'])] : ['text', 'image'],
        contextWindow: preserved.contextWindow ?? 128000,
        maxTokens: preserved.maxTokens ?? 8192,
        apiKeyEnv: effectiveApiKeyEnv,
      };
    }
    const visibleGatewayUrl = builtinBaseUrl.trim();
    if (!preserved.api && preserved.provider === preset.provider && normalizeBaseUrl(preserved.baseUrl) === effectiveBaseUrl) {
      return { ...preserved, id: trimmedId, apiKeyEnv: effectiveApiKeyEnv };
    }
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
      apiKeyEnv: effectiveApiKeyEnv,
    };
  };

  const handleStep1Next = () => perform('init', async () => {
    setError('');
    try {
      const trimmedName = name.trim();
      if (!trimmedName || [...trimmedName].length > 80) {
        setErrorField('wizard-name');
        throw new Error(t('Enter a name of 1–80 characters.', '请填写 1 至 80 个字的名字。'));
      }
      setErrorField('');
      const freshInit = !overview?.onboarding?.configExists && !configSnap && !createdFiles.current;
      let personaBase = personaSnap;
      const wantsPersonaWrite = Boolean(
        (showPersonaEdit || starterPersonaApplied)
        && customPersona.trim()
        && customPersona !== personaBase?.text
        && (customPersona.trim() + '\n') !== personaBase?.text
        && !(freshInit && selectedStarterId === 'default' && selectedStarter && customPersona.trim() === selectedStarter.persona.trim()),
      );
      if (freshInit) {
        const initialized = await api('/api/onboarding/init', {
          method: 'POST', timeout: 60_000,
          body: {
            lang,
            ...(trimmedName ? { name: trimmedName } : {}),
            installLocalChat: true,
          },
        });
        createdFiles.current = true;
        if (wantsPersonaWrite && initialized?.createdPersonaHash) {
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
          setModelSnapshotsLoaded(false);
          setSnapshotLoadError(t('Load the current settings before saving.', '请先读取当前配置。'));
          return;
        }
        const renamed = trimmedName !== (configSnap.raw.identity?.name ?? configSnap.identityName);
        const nextRaw = {
          ...configSnap.raw,
          uiLanguage: lang,
          ...(renamed ? { identity: { ...(configSnap.raw.identity ?? {}), name: trimmedName } } : {}),
        };
        if ((configSnap.raw.uiLanguage ?? 'en') !== lang || renamed) {
          const saved = await api('/api/config', { method: 'PUT', timeout: 30_000, body: { raw: nextRaw, hash: configSnap.hash } });
          if (!saved?.hash) throw new Error(t('Check your saved settings in the panel.', '请在面板中核对已保存的设置。'));
          setConfigSnap({ ...configSnap, raw: nextRaw, hash: saved.hash, identityName: saved.identityName });
        }
      }
      if (wantsPersonaWrite) {
        if (!personaBase?.hash) {
          throw new Error(t('A persona already exists. Reload it before editing.', '已有人设文件，请先重新加载再编辑。'));
        }
        const text = customPersona.trim() + '\n';
        const saved = await api('/api/persona', {
          method: 'PUT', timeout: 30_000,
          body: { text, hash: personaBase.hash },
        });
        if (!saved?.hash) throw new Error(t('Check the saved persona in the panel.', '请在面板中核对已保存的人设。'));
        setPersonaSnap({ text, hash: saved.hash });
        setCustomPersona(text);
        setStarterPersonaApplied(false);
      }
      nameBeforeStarter.current = null;
      await refresh?.();
      setStep(2);
    } catch (err) {
      if (err.status === 409 && !showPersonaEdit && !starterPersonaApplied) setConflict(true);
      if (!configSnap) {
        const latest = await refresh?.();
        if (!createdFiles.current && latest?.onboarding?.configExists) {
          setModelSnapshotsLoaded(false);
          setSnapshotLoadError(t('Files already exist. Load them to continue.', '已有配置文件，读取后可以继续。'));
        }
      }
      setError(err?.message ?? String(err));
    }
  });

  /**
   * Purely read-only connection & vision test: sends any unsaved key only for this single
   * in-memory test call without overwriting credentials.json or config.json.
   */
  const handleTestModel = () => perform('test', async () => {
    modelActivityRef.current = true;
    const reqSeq = draftSeqRef.current;
    setError('');
    setTestResult(null);
    try {
      validateTarget();
      const snaps = (!configSnap || !secretsSnap) ? await loadModelSnapshots() : { cfg: configSnap, secrets: secretsSnap };
      const snapCfg = snaps.cfg;
      const snapSecrets = snaps.secrets;
      const model = buildSelectedModelConfig(snapCfg?.raw?.model);
      const trimmedKey = apiKey.trim();
      const result = await api('/api/test/model', {
        method: 'POST', timeout: 65_000,
        body: {
          model,
          requireVision: true,
          ...(trimmedKey
            ? { apiKey: trimmedKey }
            : { configHash: snapCfg?.hash, secretRevision: snapSecrets?.revision }),
        },
      });
      if (draftSeqRef.current !== reqSeq) return;
      if (!result || result.error || result.ok === false) {
        throw new Error(result?.error || t('The connection could not be confirmed.', '暂时无法确认连接结果。'));
      }
      if (preset.id === 'ollama' && !result.visionProbed) {
        throw new Error(t('The image probe was not confirmed.', '未能确认图片视觉探测结果。'));
      }
      const visionNote = result?.visionProbed
        ? t(' (vision image probe verified)', '（已通过视觉探测）')
        : '';
      setTestResult({
        ok: true,
        vision: Boolean(result.visionProbed),
        seq: reqSeq,
        secretRevision: trimmedKey ? null : (snapSecrets?.revision ?? null),
        reply: `${result?.text || t('Connected successfully!', '连接成功！')}${visionNote}`,
      });
    } catch (err) {
      if (draftSeqRef.current !== reqSeq) return;
      const detail = err?.message ?? String(err);
      if (err.status === 409) setConflict(true);
      const looksLikeNoVision = /image|vision|multimodal|不支持.*图|图片输入|image_url/i.test(detail);
      const error = preset.id === 'ollama' && (apiKey.trim() || currentKeySaved)
        ? t('Make sure Ollama is running with a vision-capable model installed.', '请确认 Ollama 已启动并安装了支持看图的视觉模型。') + ' ' + detail
        : preset.custom && looksLikeNoVision
          ? t('This model appears to be text-only. Choose a vision-capable model.', '该模型似乎仅支持纯文本，请选择支持看图的模型。') + ' ' + detail
          : detail;
      setTestResult({ ok: false, seq: reqSeq, secretRevision: null, error });
    }
  });

  const handleStep2Next = () => perform('save-model', async () => {
    modelActivityRef.current = true;
    setError('');
    try {
      validateTarget();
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
      if (preset.id === 'ollama' && !currentTest) {
        throw new Error(t(
          'Use Test connection to verify image input before saving this Ollama model.',
          '请先点击「测试连接」，确认该 Ollama 模型支持看图后再保存。',
        ));
      }

      const saved = await api('/api/onboarding/model', {
        method: 'POST', timeout: 30_000,
        body: {
          model,
          hash: snapCfg.hash,
          secretRevision: snapSecrets?.revision,
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        },
      });
      if (!saved?.config?.hash || !saved.config.raw || !saved.secrets?.revision) {
        throw new Error(t('Save not confirmed. Check the saved settings before retrying.', '尚未确认保存结果，请先核对面板中的配置。'));
      }
      setConfigSnap(saved.config);
      setSecretsSnap(saved.secrets);
      setTestResult(prev => (
        prev && prev.ok && prev.seq === draftSeqRef.current
          ? { ...prev, secretRevision: saved?.secrets?.revision ?? prev.secretRevision }
          : prev
      ));
      if (trimmedKey) setApiKey('');
      setRevealKey(false);
      const latest = await refresh?.();
      if (latest?.onboarding?.modelReady === false) {
        throw new Error(latest.onboarding.modelProblem || t('The model was saved but is not ready. Check all model roles in the panel.', '已保存，但模型尚未就绪。请在面板中核对各模型和密钥。'));
      }
      setStep(3);
    } catch (err) {
      if (err.status === 409) setConflict(true);
      setError(err?.message ?? String(err));
    }
  });

  const handleSaveProxy = () => perform('proxy', async () => {
    setError('');
    try {
      const res = await api('/api/desktop/settings', {
        method: 'PUT', timeout: 25_000,
        body: { proxyMode, manualProxyUrl: manualProxyUrl.trim(), preserveCredentials: true },
      });
      if (res?.proxy?.mode !== proxyMode) throw new Error(t('Proxy setting not confirmed.', '未能确认代理设置。'));
      setSavedProxy({ mode: proxyMode, url: res.proxy.manualProxyDisplay || '' });
      setManualProxyUrl(res.proxy.manualProxyDisplay || '');
      if (res.proxyChanged) bumpDraft();
      toast(res.proxyRestartScheduled
        ? t('Proxy saved. The daemon will restart when idle.', '代理已保存，常驻进程将在空闲后重启。')
        : t('Proxy setting saved.', '代理设置已保存。'), 'ok');
      await refresh?.();
    } catch (err) {
      setErrorField('wizard-proxy');
      setError(err.message);
    }
  });

  const handleWakeAndChat = () => perform('wake', async () => {
    setError('');
    try {
      await openStarterChat({
        refresh,
        progress: setLaunchStage,
        expectedHash: configSnap?.hash,
        secretRevision: secretsSnap?.revision,
        onInstalled: async hash => {
          const next = await api('/api/config');
          if (next.hash !== hash || JSON.stringify(next.raw?.model) !== JSON.stringify(configSnap.raw.model)) {
            throw new Error(t('Review the latest model settings in the panel.', '请在面板中核对最新模型配置。'));
          }
          setConfigSnap(next);
        },
      });
      clearWizardProgress();
      onComplete?.({ openLocalChat: true });
    } catch (err) {
      if (err.status === 409 && err.changed) setConflict(true);
      setError(err?.message ?? String(err));
    }
  });

  const handleFinishExternal = () => perform('wake', async () => {
    setError('');
    try {
      if (!overview.onboarding?.hasEnabledLocalChat) {
        setLaunchStage('install');
        const result = await api('/api/onboarding/local-chat', {
          method: 'POST', timeout: 60_000,
          body: { hash: configSnap?.hash ?? overview.config?.hash },
        });
        if (!result?.instanceId) {
          throw new Error(t('Local Chat is not enabled. Check Apps in the panel.', '本地对话尚未启用，请到面板的「应用与账号」检查。'));
        }
        await refresh?.();
      }
      clearWizardProgress();
      onComplete?.({ openLocalChat: false });
    } catch (err) {
      if (err.status === 409) setConflict(true);
      setError(err?.message ?? String(err));
    }
  });

  const handleSkip = async () => {
    if (locked) return;
    if (unsaved && !await confirmAction(t('Leave setup and discard unsaved input?', '离开向导并放弃未保存的输入？'), t('Discard and leave', '放弃并离开'), true)) return;
    clearWizardProgress();
    onSkip?.();
  };

  const steps = [
    [t('Identity', '语言与角色'), t('Language, name and persona', '选择语言和名字')],
    [t('Model', '模型与密钥'), t('Provider and connection', '选择模型，检查连接')],
    [t('Start', '启动与对话'), t('Service and Local Chat', '连接本地对话')],
  ];
  const launchLabels = {
    check: t('Checking the saved settings…', '正在检查已保存的配置…'),
    install: t('Enabling Local Chat…', '正在启用本地对话…'),
    start: t('Starting the service…', '正在启动服务…'),
    verify: t('Opening Local Chat…', '正在连接本地对话…'),
  };
  const currentTest = testResult?.seq === draftSeqRef.current ? testResult : null;
  const problem = error || currentTest?.error;
  const fieldError = id => errorField === id && problem ? html`<p class="error small" role="alert" id=${id + '-error'}>${problem}</p>` : null;
  const feedback = html`
    ${problem && !errorField ? html`<div class="note error wizard-error" role="alert" tabIndex="-1">
      <${Icon} name="alert" />
      <div>
        ${step === 3 ? html`<strong>${launchStage === 'verify' ? t('Local Chat did not open', '暂时无法打开本地对话') : t('Setup is not complete', '还未完成启动')}</strong>` : null}
        <p>${problem}</p>
      </div>
    </div>` : null}
    ${conflict ? html`<button type="button" class="ghost" disabled=${locked} onClick=${retryLoadModelSnapshots}>
      <${Icon} name="refresh" />${t('Review the latest settings', '加载最新设置')}</button>` : null}
  `;
  const snapshotNote = step2WaitingForSnapshots ? html`
    <div class=${`note small ${snapshotLoadError ? 'error' : 'info'}`} role=${snapshotLoadError ? 'alert' : 'status'} tabIndex="-1">
      ${snapshotLoadError
        ? html`${t('Unable to load your settings. ', '暂时无法读取现有设置。')}${snapshotLoadError}
          <button type="button" class="link" onClick=${retryLoadModelSnapshots} disabled=${locked}>${t('Retry', '重试读取')}</button>`
        : t('Reading your settings…', '正在读取现有设置…')}
    </div>` : null;
  const back = html`<button type="button" class="ghost wizard-back" disabled=${locked} onClick=${() => setStep(step - 1)}>
    <${Icon} name="previous" />${t('Back', '上一步')}</button>`;
  const stepOne = () => html`
    <div class="wizard-body">
      <h1 tabIndex="-1" id="wizard-title">${t('Welcome to Qiuyue OS', '欢迎来到秋月 OS')}</h1>
      ${snapshotNote}
      <div class="wizard-field">
        <span id="language-label">${t('Language', '界面语言')}</span>
        <div class="wizard-language" role="group" aria-labelledby="language-label">
          ${[['zh', '简体中文'], ['en', 'English']].map(([code, title]) => html`
            <button key=${code} type="button" aria-pressed=${lang === code} disabled=${locked} onClick=${() => handleSelectLanguage(code)}>
              ${title}${lang === code ? html`<span aria-hidden="true">✓</span>` : null}
            </button>`)}
        </div>
      </div>
      ${langStarters.length ? html`
        <div class="wizard-field">
          <div class="row between wrap">
            <span id="starter-label">${t('Starter persona (optional)', '预设人设（可选）')}</span>
            ${hasExistingInstallation && selectedStarterId ? html`
              <button type="button" class="link small" disabled=${locked} onClick=${handleKeepExistingPersona}>
                ${t('Keep existing persona', '保留现有人设')}
              </button>` : null}
          </div>
          <div class="wizard-starters" role="group" aria-labelledby="starter-label">
            ${langStarters.map(item => html`
              <button key=${item.id} type="button" class=${`wizard-starter-tile ${selectedStarterId === item.id ? 'is-selected' : ''}`}
                aria-pressed=${selectedStarterId === item.id} disabled=${locked} onClick=${() => handleSelectStarter(item)}>
                <strong>${item.name}${item.id === 'default' ? html` <small>${t('Default', '默认')}</small>` : null}</strong>
                ${item.tagline ? html`<span>${item.tagline}</span>` : null}
              </button>`)}
          </div>
        </div>` : null}
      <div class="wizard-field">
        <label for="wizard-name">${t('Name', '名字')}</label>
        <input id="wizard-name" type="text" maxlength="80" autocomplete="off" disabled=${locked}
          value=${name} aria-invalid=${errorField === 'wizard-name'} aria-describedby=${errorField === 'wizard-name' ? 'wizard-name-error' : undefined}
          onInput=${event => { nameBeforeStarter.current = null; setName(event.currentTarget.value); setErrorField(''); setError(''); }}
          onKeyDown=${event => { if (event.key === 'Enter' && !event.isComposing && !locked && !step2WaitingForSnapshots) handleStep1Next(); }}
          placeholder=${t('e.g. Qiuyue', '例如：秋月')} />
        ${fieldError('wizard-name')}
      </div>
      <div class="wizard-field persona-option">
        <button type="button" class="link" disabled=${locked} aria-expanded=${showPersonaEdit} onClick=${() => {
          if (!showPersonaEdit && !personaSnap && (configSnap || overview?.onboarding?.configExists)) return loadPersona();
          if (!showPersonaEdit && !customPersona.trim() && selectedStarter?.persona) setCustomPersona(selectedStarter.persona);
          setShowPersonaEdit(v => !v);
        }}>
          <${Icon} name="writing" />
          ${busy === 'persona' ? t('Reading persona…', '正在读取人设…') : showPersonaEdit
            ? t('Hide persona editor', '收起人设编辑') : t('Write or edit custom persona (optional)', '自定义人设（可选）')}
        </button>
        ${showPersonaEdit ? html`
          <textarea rows="5" aria-label=${t('Persona', '人设')} disabled=${locked} value=${customPersona}
            onInput=${e => setCustomPersona(e.currentTarget.value)} placeholder=${t('Interests, personality, speaking style…', '性格、兴趣、说话方式……')}></textarea>
          ${configSnap || overview?.onboarding?.configExists ? html`
            <button type="button" class="link small" disabled=${locked} onClick=${loadPersona}>
              ${t('Reload persona and discard draft', '重新加载人设并放弃草稿')}
            </button>` : null}`
          : html`<span class="muted small">${starterPersonaApplied && selectedStarter
            ? t(`Using starter “${selectedStarter.name}”.`, `已选用「${selectedStarter.name}」预设人设。`)
            : overview?.onboarding?.configExists
              ? t('Your existing persona will be kept.', '保留现有人设。')
              : t('Start with the selected preset, or customize it here or later in the panel.', '将使用所选预设，也可在此或稍后在面板中修改。')}</span>`}
      </div>
      ${feedback}
    </div>
    <footer class="wizard-foot">
      <span class="small muted">${overview?.onboarding?.configExists ? t('Editing this installation', '使用现有配置') : t('Saved on this device', '配置保存在本机')}</span>
      <button type="button" class="primary" disabled=${locked || step2WaitingForSnapshots} onClick=${handleStep1Next}>
        ${busy === 'init' ? t('Preparing…', '正在准备…') : t('Continue', '下一步')} <${Icon} name="arrow" />
      </button>
    </footer>`;

  const customEndpoint = () => html`
    <div class="wizard-custom">
      ${preset.id === 'custom' ? html`<div class="wizard-quick-endpoints">
        <span class="small muted">${t('Quick fill', '快捷填入')}</span>
        ${CUSTOM_ENDPOINT_TEMPLATES.map(tpl => html`
          <button key=${tpl.id} type="button" class="ghost tiny" disabled=${step2Locked} onClick=${() => handleApplyCustomTemplate(tpl)}>
            ${t(tpl.labelEn, tpl.labelZh)}
          </button>`)}
      </div>` : null}
      <div class="wizard-field">
        <label for="wizard-base-url">${t('API base URL', '接口地址（Base URL）')}</label>
        <input id="wizard-base-url" type="url" disabled=${step2Locked} value=${customBaseUrl} aria-invalid=${errorField === 'wizard-base-url'}
          aria-describedby=${errorField === 'wizard-base-url' ? 'wizard-base-url-error' : undefined}
          onInput=${e => handleCustomBaseUrlInput(e.currentTarget.value)} placeholder="https://api.example.com/v1" />
        ${fieldError('wizard-base-url')}
      </div>
      <details class="endpoint-options" open=${customApi !== preset.api || Boolean(customKeyEnvOverride) || errorField === 'wizard-api-key-env'}>
        <summary>${usesDerivedKeyEnv
          ? t('Provider label, API format & key name', '服务商标识、接口格式与凭据名')
          : t('Provider label and API format', '服务商标识与接口格式')} · ${customProviderName || preset.provider}</summary>
        <div class="wizard-pair">
          <div class="wizard-field">
            <label for="wizard-provider-name">${t('Provider label', '服务商标识')}</label>
            <input id="wizard-provider-name" disabled=${step2Locked} value=${customProviderName}
              onInput=${e => handleCustomProviderInput(e.currentTarget.value)} placeholder=${preset.provider} />
          </div>
          <div class="wizard-field">
            <label for="wizard-api">${t('API format', '接口格式')}</label>
            <select id="wizard-api" value=${customApi} disabled=${step2Locked || preset.id === 'ollama'} onChange=${e => changeApi(e.currentTarget.value)}>
              ${[...new Set(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai', 'google-interactions', customApi])].map(api =>
                html`<option key=${api} value=${api}>${api}</option>`)}
            </select>
          </div>
        </div>
        ${usesDerivedKeyEnv ? html`
          <div class="wizard-field">
            <label for="wizard-api-key-env">${t('Credential name (optional)', '凭据名称（可选）')}</label>
            <input id="wizard-api-key-env" class="mono" spellcheck="false" disabled=${step2Locked}
              value=${customKeyEnvOverride} placeholder=${derivedCustomApiKeyEnv}
              aria-invalid=${errorField === 'wizard-api-key-env'}
              aria-describedby=${errorField === 'wizard-api-key-env' ? 'wizard-api-key-env-error' : undefined}
              onInput=${e => handleCustomKeyEnvInput(e.currentTarget.value)} />
            ${fieldError('wizard-api-key-env')}
          </div>` : null}
      </details>
    </div>`;

  const proxyFields = () => html`
    <details class="wizard-advanced" open=${showAdvanced} onToggle=${e => setShowAdvanced(e.currentTarget.open)}>
      <summary>${t('Network proxy', '网络代理')} <span>${dirtyProxy ? t('Not applied', '未应用')
        : proxyMode === 'system' ? t('Follow system', '跟随系统') : proxyMode === 'manual' ? t('Manual', '手动') : t('Direct', '直连')}</span></summary>
      <div class="wizard-advanced-body">
        <div class="row wrap">
          <select id="wizard-proxy" value=${proxyMode} disabled=${step2Locked} onChange=${e => { setProxyMode(e.currentTarget.value); setError(''); setErrorField(''); }} aria-label=${t('Proxy mode', '代理模式')}
            aria-invalid=${errorField === 'wizard-proxy'} aria-describedby=${errorField === 'wizard-proxy' ? 'wizard-proxy-error' : undefined}>
            <option value="system">${t('System proxy', '跟随系统代理')}</option>
            <option value="manual">${t('Manual proxy URL', '手动指定代理')}</option>
            <option value="direct">${t('Direct', '直连')}</option>
          </select>
          ${proxyMode === 'manual' ? html`
            <input type="text" autocomplete="off" aria-label=${t('Manual proxy URL', '代理地址')} disabled=${step2Locked} value=${manualProxyUrl}
              onInput=${e => setManualProxyUrl(e.currentTarget.value)} placeholder="http://127.0.0.1:7890" />` : null}
          ${dirtyProxy ? html`<button type="button" class="ghost tiny" disabled=${step2Locked}
            onClick=${() => { setProxyMode(savedProxy.mode); setManualProxyUrl(savedProxy.url); setError(''); setErrorField(''); }}>${t('Undo', '撤销')}</button>` : null}
          <button type="button" class="tiny" disabled=${step2Locked || !dirtyProxy} onClick=${handleSaveProxy}>
            ${savingProxy ? t('Applying…', '应用中…') : t('Apply', '应用')}
          </button>
        </div>
        ${fieldError('wizard-proxy')}
      </div>
    </details>`;

  const stepTwo = () => html`
    <div class="wizard-body">
      <h1 tabIndex="-1" id="wizard-title">${t('Choose a vision model', '选择视觉模型')}</h1>
      <p class="muted">${t('Choose a model that can read photos and stickers. Testing the connection calls the model and may incur charges.', '选择能看懂照片和表情包的模型。测试连接会调用模型，可能产生费用。')}</p>
      ${snapshotNote}
      <div class="wizard-field">
        <span id="provider-label">${t('Model provider', '模型服务商')}</span>
        <div class=${`preset-grid ${featuredGridPresets.length <= 8 ? 'cols-4' : ''}`} role="group" aria-labelledby="provider-label">
          ${featuredGridPresets.map(item => html`
            <button key=${item.id} type="button" disabled=${step2Locked || fetchingRemoteModels}
              class=${`preset-tile ${presetId === item.id ? 'is-selected' : ''}`} aria-pressed=${presetId === item.id}
              title=${item.tagEn ? t(item.tagEn, item.tagZh) : undefined} onClick=${() => handleSelectPreset(item.id)}>
              <strong>${t(item.labelEn, item.labelZh)}</strong>
              ${item.id === 'ollama' ? html`<small>${t('Local', '本地')}</small>` : null}
            </button>`)}
        </div>
        ${extraBuiltinPresets.length ? html`
          <div class=${`wizard-more-row ${selectedExtraBuiltin ? 'is-selected' : ''}`}>
            <select id="wizard-more-provider" aria-label=${t('More providers', '其他服务商')} disabled=${step2Locked || fetchingRemoteModels}
              value=${selectedExtraBuiltin?.id || ''} onChange=${e => { if (e.currentTarget.value) handleSelectPreset(e.currentTarget.value); }}>
              <option value="">${t('More providers…', '其他服务商…')}</option>
              ${extraBuiltinPresets.map(item => html`<option key=${item.id} value=${item.id} selected=${selectedExtraBuiltin?.id === item.id}>
                ${t(item.labelEn, item.labelZh)}${item.directCn ? t(' · Direct CN', ' · 直连') : ''}
              </option>`)}
            </select>
          </div>` : null}
        ${displayedEndpoint ? html`
          <span class="wizard-endpoint-hint small muted" id="wizard-endpoint-hint">
            ${displayedEndpoint.label} · <code>${displayedEndpoint.value}</code>
          </span>` : null}
      </div>
      ${preset.custom ? customEndpoint() : null}
      <div class="wizard-pair">
        <div class="wizard-field">
          <label for="wizard-api-key">API Key
            ${currentKeySaved ? html`<${Badge} kind="ok">${t('Saved', '已保存')}<//>` : null}
          </label>
          <div class="key-entry">
            <input id="wizard-api-key" type=${revealKey ? 'text' : 'password'} autocomplete="off" spellcheck="false"
              disabled=${step2Locked} value=${apiKey} onInput=${e => handleApiKeyInput(e.currentTarget.value)}
              aria-invalid=${errorField === 'wizard-api-key'} aria-describedby=${errorField === 'wizard-api-key' ? 'wizard-api-key-error wizard-key-hint' : 'wizard-key-hint'}
              placeholder=${currentKeySaved ? t('Leave blank to keep existing key', '留空沿用已保存的密钥') : t('Paste API key', '粘贴 API Key')} />
            <button type="button" class="ghost tiny" disabled=${!apiKey || step2Locked} aria-pressed=${revealKey}
              onClick=${() => setRevealKey(v => !v)}>${revealKey ? t('Hide', '隐藏') : t('Show', '显示')}</button>
          </div>
          <span class="muted small" id="wizard-key-hint">
            ${hasSavedEnvKey && !targetMatchesSavedCredential ? t('Endpoint changed. Enter the new key.', '接口已改变，请填写对应密钥。')
              : preset.id === 'ollama' ? t('For local Ollama, keep the default.', '本机 Ollama 可保留默认值。') : null}
            <code>${effectiveApiKeyEnv}</code>
          </span>
          ${fieldError('wizard-api-key')}
        </div>
        <div class="wizard-field">
          <div class="row between">
            <label for="wizard-model-id">${t('Model', '模型')}</label>
            ${preset.custom ? html`
              <button type="button" class="link small" disabled=${step2Locked || fetchingRemoteModels} onClick=${handleFetchRemoteModels}>
                ${fetchingRemoteModels ? t('Fetching…', '获取中…') : t('Fetch models', '获取模型列表')}
              </button>` : null}
          </div>
          ${!preset.custom && catalogModels.length ? html`
            <select key=${preset.id} id="wizard-model-id" disabled=${step2Locked} value=${modelId} onChange=${e => handleModelIdChange(e.currentTarget.value)}>
              ${!catalogModels.some(item => item.id === modelId) ? html`<option value=${modelId}>${modelId} · ${t('Not listed', '目录外')}</option>` : null}
              ${catalogModels.map(item => html`<option key=${item.id} value=${item.id} selected=${item.id === modelId}>${item.id}</option>`)}
            </select>` : html`
            <input id="wizard-model-id" type="text" list=${remoteModelList.length ? 'wizard-remote-models' : undefined} disabled=${step2Locked}
              aria-describedby=${errorField === 'wizard-model-id' ? 'wizard-model-id-error' : undefined}
              aria-invalid=${errorField === 'wizard-model-id'} value=${modelId} onInput=${e => handleModelIdChange(e.currentTarget.value)} placeholder=${t('Enter model ID', '输入模型 ID')} />
            ${remoteModelList.length ? html`<datalist id="wizard-remote-models">${remoteModelList.map(id => html`<option key=${id} value=${id} />`)}</datalist>` : null}
          `}
          ${fieldError('wizard-model-id')}
        </div>
      </div>
      ${overview?.desktop?.desktop ? proxyFields() : null}
      ${currentTest?.ok ? html`<p role="status" class="wizard-progress note ok">✓ ${currentTest.reply}</p>` : null}
      ${feedback}
    </div>
    <footer class="wizard-foot">
      ${back}
      <div class="row wrap">
        <button type="button" disabled=${step2Locked || fetchingRemoteModels} onClick=${handleTestModel}>
          ${busy === 'test' ? t('Testing…', '测试中…') : t('Test connection', '测试连接')}
        </button>
        <button type="button" class="primary" disabled=${step2Locked || fetchingRemoteModels} onClick=${handleStep2Next}>
          ${busy === 'save-model' ? t('Saving…', '保存中…') : t('Save & continue', '保存并继续')} <${Icon} name="arrow" />
        </button>
      </div>
    </footer>`;

  const stepThree = () => {
    const model = configSnap?.raw?.model;
    const verified = currentTest?.ok && currentTest.vision && currentTest.secretRevision === secretsSnap?.revision;
    const running = overview.daemon?.running && overview.status?.ready;
    const externalService = overview.service === null && !overview.daemon?.running;
    return html`
      <div class="wizard-body">
        <h1 tabIndex="-1" id="wizard-title">${t('Start your digital life', '启动数字生命')}</h1>
        ${externalService ? html`<p class="muted">${t('Settings saved. Start the service before chatting.', '配置已保存，启动服务后即可对话。')}</p>` : null}
        ${snapshotNote}
        <dl class="wizard-summary">
          <div><dt><${Icon} name="persona" />${t('Name', '名字')}</dt><dd>${overview.identityName || name}</dd></div>
          <div><dt><${Icon} name="models" />${t('Vision model', '视觉模型')}</dt>
            <dd>${model?.id || '—'}
              ${verified ? html`<${Badge} kind="ok">${t('Vision verified', '视觉已验证')}<//>`
                : model && !currentTest?.ok ? html`<${Badge}>${t('Not tested', '未实测')}<//>` : null}
            </dd>
          </div>
          <div><dt><${Icon} name="chat" />${t('Local Chat', '本地对话')}</dt>
            <dd>${overview.onboarding?.hasEnabledLocalChat ? t('Enabled', '已启用') : t('Enable during startup', '启动时启用')}</dd></div>
          <div><dt><${Icon} name="pulse" />${t('Runtime service', '常驻服务')}</dt>
            <dd>${running ? t('Running', '运行中') : overview.daemon?.running ? t('Starting', '正在启动') : externalService ? t('Managed externally', '由外部命令启动') : t('Not started', '尚未启动')}</dd></div>
        </dl>
        ${externalService ? html`<p class="note info small">
          ${t('Run ', '请运行 ')}<code>docker compose up -d</code>${t(' or ', ' 或 ')}<code>npm run dev -- run</code>${t(' to start the daemon.', ' 启动常驻进程。')}
        </p>` : null}
        ${busy === 'wake' ? html`<p class="wizard-progress launch-progress" role="status">${launchLabels[launchStage]}</p>` : null}
        ${feedback}
        ${error ? html`<button type="button" class="link small" disabled=${locked} onClick=${handleSkip}>
          ${t('Check settings and logs in the panel', '进入面板检查设置与运行日志')}</button>` : null}
      </div>
      <footer class="wizard-foot">
        ${back}
        ${externalService ? html`
          <button type="button" class="primary" disabled=${locked || step2WaitingForSnapshots} onClick=${handleFinishExternal}>
            <${Icon} name="next" />
            ${busy === 'wake' ? t('Preparing…', '正在准备…') : overview.onboarding?.hasEnabledLocalChat
              ? t('Open control panel', '进入控制面板') : t('Enable Local Chat & open panel', '启用本地对话并进入面板')}
          </button>` : html`
          <button type="button" class="primary" disabled=${locked || step2WaitingForSnapshots} onClick=${handleWakeAndChat}>
            <${Icon} name=${error ? 'refresh' : 'chat'} />
            ${busy === 'wake' ? t('Checking…', '正在连接…') : error ? t('Retry', '重试启动')
              : running ? t('Open Local Chat', '打开本地对话') : t('Wake up & start chatting', '启动并打开本地对话')}
          </button>`}
      </footer>`;
  };

  return html`<div class="wizard-shell">
    <div class="wizard-card">
      <aside class="wizard-sidebar">
        <div class="brand">
          <span class="brand-moon" aria-hidden="true"></span>
          <span>${t('Qiuyue OS', '秋月 OS')}<small>DIGITAL LIFE OS</small></span>
        </div>
        <ol class="wizard-steps" aria-label=${t('Setup steps', '设置步骤')}>
          ${steps.map(([label, hint], i) => html`
            <li key=${i} aria-current=${step === i + 1 ? 'step' : undefined}
              class=${step === i + 1 ? 'is-active' : step > i + 1 ? 'is-done' : ''}>
              <span class="wizard-step-dot">${step > i + 1 ? '✓' : i + 1}</span>
              <div><strong>${label}</strong><small>${hint}</small></div>
            </li>`)}
        </ol>
        <${MoonScene} />
      </aside>
      <main class="wizard-content" aria-labelledby="wizard-title" aria-busy=${Boolean(busy)}>
        <header class="wizard-topbar">
          <span>${t(`Step ${step} of 3`, `第 ${step} 步，共 3 步`)}
            ${overview?.desktop?.portable ? html`<${Badge} kind="info">${t('Portable', '便携模式')}<//>` : null}
          </span>
          <button type="button" class="ghost" disabled=${locked} onClick=${handleSkip}>
            ${step === 3 ? t('Open panel', '进入控制面板') : t('Set up later', '稍后设置')} <${Icon} name="next" />
          </button>
        </header>
        ${step === 1 ? stepOne() : step === 2 ? stepTwo() : stepThree()}
      </main>
    </div>
  </div>`;
}
