import { Choice } from './choice.js';
import { Icon } from './icons.js';
import { ModelCheck, ModelIssue } from './model-feedback.js';
import { bindingConflict, credentialBinding, canUseEnvironment, localBase, localServers, LocalServers, LOCAL_NO_AUTH, ModelChoices, ModelGuide, sameCredentialTarget, savedModelTargets, walletTarget, useDiscovery, useLocalModels } from './model-setup.js';
import { ChatGPTPanel, PlanModels, independentKeyMessage } from './chatgpt.js';
import { useChatGPT } from './chatgpt-session.js';
import { PiPanel, usePiAccounts } from './pi-login.js';
import { piCredential, piForModel, piModel, piProvider, piProviders } from './pi-providers.js';
import { DeepSeekPanel } from './deepseek-oauth.js';
import { DEEPSEEK_KEY, DEEPSEEK_OAUTH, deepSeekModel, isDeepSeekOAuth, useDeepSeek } from './deepseek-session.js';
import { api, RevisionNotice, useRevisionReview, Badge, confirmAction, getLang, html, setLang, t, toast, useEffect, useMemo, useOperation, useRef, useState } from './lib.js';

import { useUnsavedChanges } from './navigation.js';
import { Portrait, savePersona } from './persona-portrait.js';
import { ImportPersona, ProfileMotif } from './onboarding-persona.js';
import { BACKUPS_ROUTE, initialStepFor, openStarterChat, setupLanguage, writeSavedWizardStep } from './setup-flow.js';
import {
  CHATGPT, isPlan, needsIndependentKey, planModel, BOOTSTRAP_BUILTIN_PROVIDERS, CREDENTIAL_ENV_RE, OPEN_PLATFORM_PRESETS, SPECIAL_CUSTOM_PRESETS, CUSTOM_ENDPOINT_TEMPLATES,
  FEATURED_ORDER_ZH, FEATURED_ORDER_EN, deriveCustomApiKeyEnv, isLocalEndpoint, normalizeBaseUrl, toBuiltinPreset, validEndpoint,
} from './setup-models.js';

// Keep account presets out of the API-key directory, even when IDs overlap.
const piPresets = piProviders.map(pi => ({ ...pi, id: 'pi:' + pi.provider, defaultModel: '', pi }));

function defaultPresetForLang(lang) {
  return lang === 'zh' ? 'deepseek' : 'openai';
}

export function clearWizardProgress() {
  writeSavedWizardStep(null);
}

export function OnboardingWizard({ overview, refresh, onComplete, onSkip }) {
  const initialLang = useMemo(() => setupLanguage(overview), []);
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
  const [startersUnavailable, setStartersUnavailable] = useState(false);
  const [importing, setImporting] = useState(false);
  const [selectedStarterId, setSelectedStarterId] = useState(() => (
    overview?.onboarding?.configExists ? '' : 'default'
  ));
  // Visibility and edits are independent. Folding the editor must never drop a draft.
  const [portrait, setPortrait] = useState();
  const [personaEdited, setPersonaEdited] = useState(false);
  const nameEdited = useRef(false);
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
  const [capabilities, setCapabilities] = useState(null);
  const catalogModels = (capabilities ?? []).filter(item => item.input?.includes('image'));
  const [signIn, setSignIn] = useState(!overview?.onboarding?.configExists);
  const [planPick, pickPlan] = useState(null);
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
  const [localKeyed, setLocalKeyed] = useState(false);
  const [catalogLoaded, setCatalogLoaded] = useState(false);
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
    if (showPersonaEdit && step === 1) document.getElementById('wizard-persona')?.scrollIntoView?.({ block: 'nearest' });
  }, [showPersonaEdit, step]);

  useEffect(() => {
    if (busy || !(error || testResult?.error || snapshotLoadError)) return;
    const target = document.getElementById(errorField) || document.querySelector('.wizard-shell [role="alert"]');
    const folded = target?.closest('details:not([open])');
    if (folded) folded.open = true;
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
    () => [...builtinCatalogProviders, ...OPEN_PLATFORM_PRESETS, ...SPECIAL_CUSTOM_PRESETS, ...piPresets],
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

  const openAI = preset.id === 'openai';
  const deepSeek = preset.id === 'deepseek';
  const oauth = deepSeek && signIn;
  const [profiles, setProfiles] = useState(null);
  const clearChecks = () => { bumpDraft(); setRemoteModelList([]); };
  const review = useRevisionReview(snapshot => {
    setConfigSnap(snapshot.config);
    setSecretsSnap(snapshot.secrets);
    setProfiles(snapshot.profiles.providers);
    setConflict(false);
  }, { providers: true, invalidate: clearChecks });
  const account = useDeepSeek({
    review,
    enabled: step === 2 && deepSeek && modelSnapshotsLoaded && !conflict,
    configHash: configSnap?.hash, secretRevision: secretsSnap?.revision,
    onSecrets: secrets => { clearChecks(); setSecretsSnap(secrets); },
  });
  const oauthReady = account.ready() && catalogModels.some(item => item.id === modelId);
  const pi = preset.pi;
  const piAccount = usePiAccounts(step === 2 && modelSnapshotsLoaded && !conflict && !review.blocked && pi).get(pi);
  const piReady = piAccount?.available(modelId);
  const piKey = pi && builtinCatalogProviders.find(item => item.provider === pi.provider);
  const subscription = openAI && signIn;
  const session = useChatGPT({ enabled: step === 2 && subscription && modelSnapshotsLoaded && !conflict && !review.blocked, review,
    configHash: configSnap?.hash, secretRevision: secretsSnap?.revision, overview });
  const planVersion = session?.view.version;
  const planId = planPick ? (planPick.version === planVersion ? planPick.id : '') : isPlan(savedModel) ? savedModel.id : '';
  const planReady = session?.ready() && capabilities && session.view.entries?.some(entry => entry.slug === planId)
    && !capabilities.some(item => item.id === planId && !item.input?.includes('image'));
  const currentResult = !review.blocked && testResult?.seq === draftSeqRef.current
    && (!oauth || testResult.accountVersion === account.view.version)
    && (!pi || step === 3 || testResult.piVersion === piAccount?.view.version)
    && (!subscription || testResult.version === planVersion) ? testResult : null;
  const localMode = preset.id === 'local';
  const keyless = localMode && !localKeyed;
  const discovery = useDiscovery(step !== 2 ? null : localMode ? 'local' : 'catalog');
  const usesDerivedKeyEnv = preset.custom && !localMode;
  const effectiveProvider = preset.custom ? (customProviderName.trim() || preset.provider) : preset.provider;
  const effectiveBaseUrl = preset.custom ? normalizeBaseUrl(customBaseUrl) : normalizeBaseUrl(builtinBaseUrl);
  const effectiveApi = preset.custom ? customApi : '';
  const derivedCustomApiKeyEnv = usesDerivedKeyEnv
    ? deriveCustomApiKeyEnv(customProviderName, customBaseUrl)
    : preset.apiKeyEnv;
  const localList = useLocalModels(step === 2 && keyless && !dirtyProxy, discovery, customBaseUrl, effectiveProvider,
    configSnap?.hash, secretsSnap?.revision, review);
  const choices = keyless ? localList.models : remoteModelList;
  const effectiveApiKeyEnv = keyless ? LOCAL_NO_AUTH : usesDerivedKeyEnv
    ? (customKeyEnvOverride.trim() || derivedCustomApiKeyEnv)
    : activeApiKeyEnv;
  const targets = savedModelTargets(configSnap?.raw, profiles ?? []);
  const keyTarget = { provider: effectiveProvider, apiKeyEnv: effectiveApiKeyEnv,
    ...(effectiveApi && { api: effectiveApi }),
    baseUrl: localMode ? localBase(customBaseUrl) : preset.custom ? customBaseUrl : builtinBaseUrl || undefined };
  const binding = profiles && credentialBinding(targets, keyTarget);
  const targetMatchesSavedCredential = binding === 'matched';
  const keyConflict = !pi && !subscription && !oauth && !keyless && !apiKey.trim() && binding === 'conflict';
  const hasSavedEnvKey = Boolean(savedKeyMap.get(effectiveApiKeyEnv));
  const useEnvironment = catalogLoaded && profiles && !preset.custom && !pi && !subscription && !oauth && !apiKey.trim()
    && canUseEnvironment(discovery, builtinCatalogProviders, keyTarget, binding);
  const currentKeySaved = hasSavedEnvKey && targetMatchesSavedCredential;
  const local = !oauth && isLocalEndpoint(preset.custom ? customBaseUrl : (builtinBaseUrl || preset.baseUrl));
  const source = pi ? pi.provider : oauth ? 'deepseek' : subscription ? 'plan'
    : localMode || preset.id === 'custom' ? preset.id : 'catalog';
  const providersOpen = source === 'catalog';
  const step2WaitingForSnapshots = !modelSnapshotsLoaded && (overview?.onboarding?.configExists || createdFiles.current);
  const step2Locked = Boolean(busy || step2WaitingForSnapshots);
  const modelLocked = keyConflict || review.blocked || step2Locked || fetchingRemoteModels || (subscription && !planReady) || (oauth && !oauthReady)
    || (pi && !piReady) || account.view.busy || account.view.pending || account.view.fault === 'secrets';
  const locked = Boolean(busy || fetchingRemoteModels);
  const hasExistingInstallation = Boolean(configSnap || overview?.onboarding?.configExists || createdFiles.current);
  const personaDraftUnsaved = step === 1 && personaEdited && (portrait !== undefined || customPersona !== personaSnap?.text);
  const unsaved = Boolean(dirtyProxy || apiKey.trim() || personaDraftUnsaved
    || (step === 1 && nameEdited.current && name !== configSnap?.raw?.identity?.name));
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
    const localServer = localServers.find(server => server.provider === m.provider);
    const isLocalModel = localOllama || savedEnv === LOCAL_NO_AUTH
      || (localServer && localServer.id !== 'ollama' && m.api === 'openai-completions');
    const openPlatform = OPEN_PLATFORM_PRESETS.find(item =>
      item.provider === m.provider
      && (m.api || item.api) === item.api
      && normalizeBaseUrl(item.baseUrl) === normalizedBase,
    );
    const openPlatformFeatured = Boolean(
      openPlatform && (raw.uiLanguage === 'zh' ? FEATURED_ORDER_ZH : FEATURED_ORDER_EN).includes(openPlatform.id),
    );
    const savedPi = piForModel(m);
    setSignIn(starter || isPlan(m) || isDeepSeekOAuth(m) || !!savedPi);
    pickPlan(null);
    if (savedPi) {
      setPresetId('pi:' + savedPi.provider);
      setActiveApiKeyEnv(savedPi.apiKeyEnv);
      setBuiltinBaseUrl('');
      setModelId(m.id);
    } else if (isPlan(m)) {
      const matched = builtinList.find(item => item.provider === 'openai') ?? toBuiltinPreset(initialBootstrap);
      setPresetId('openai');
      setActiveApiKeyEnv('OPENAI_API_KEY');
      setBuiltinBaseUrl('');
      setModelId(matched.defaultModel);
    } else if (localOllama || (m.api && m.baseUrl)) {
      const matched = isLocalModel
        ? SPECIAL_CUSTOM_PRESETS.find(item => item.id === 'local')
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
      if (isLocalModel) {
        setLocalKeyed(savedEnv !== LOCAL_NO_AUTH);
        setCustomKeyEnvOverride('');
        setActiveApiKeyEnv(localOllama ? matched.apiKeyEnv
          : savedEnv && savedEnv !== LOCAL_NO_AUTH ? savedEnv : localServer?.apiKeyEnv ?? 'LOCAL_SERVER_API_KEY');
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
        setActiveApiKeyEnv(isDeepSeekOAuth(m) ? DEEPSEEK_KEY : savedEnv || matched.apiKeyEnv);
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
        setCatalogLoaded(true);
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
      const [cfg, secrets, builtinList, providers] = await Promise.all([
        api('/api/config'),
        api('/api/secrets', { sensitive: true }),
        fetchBuiltinVisionProviders(),
        api('/api/providers').catch(() => null),
      ]);
      if (request !== readSeq.current) return {};
      if (!cfg?.raw || !cfg.hash || !secrets?.revision) {
        throw new Error(t('Repair the configuration in the panel first.', '请先进入面板修复配置文件。'));
      }
      setConfigSnap(cfg);
      setProfiles(providers?.providers ?? null);
      if (!nameEdited.current && nameBeforeStarter.current == null) setName(cfg.raw.identity?.name || cfg.identityName || name);
      applyFreshSecrets(secrets);
      setConflict(false);
      if (replace) {
        nameBeforeStarter.current = null;
        nameEdited.current = false;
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
      setPortrait(undefined);
      setCustomPersona(persona.text);
      undoStarterName();
      setSelectedStarterId('');
      setPersonaEdited(false);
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
      const list = Array.isArray(data?.starters) ? data.starters : [];
      setStarters(list);
      setStartersUnavailable(!list.length);
    } catch { setStartersUnavailable(true); }
  };

  useEffect(() => {
    void fetchStarterPersonas();
    if (overview?.onboarding?.configExists) {
      void loadModelSnapshots({ hydrate: true });
    } else {
      void fetchBuiltinVisionProviders();
    }
    return () => { readSeq.current++; draftSeqRef.current++; };
  }, []);

  // Prefer catalog defaults once loaded, without resetting an edited endpoint.
  useEffect(() => {
    if (step !== 1 || configSnap || draftSeqRef.current || preset.custom) return;
    setActiveApiKeyEnv(preset.apiKeyEnv);
    setModelId(preset.defaultModel);
  }, [preset.apiKeyEnv, preset.defaultModel, step]);

  useEffect(() => {
    if (step !== 2 || !modelSnapshotsLoaded || preset.custom || pi) {
      setCapabilities(null);
      return;
    }
    let cancelled = false;
    const reqSeq = draftSeqRef.current;
    api(`/api/catalog?provider=${encodeURIComponent(preset.provider)}`)
      .then(data => {
        if (cancelled) return;
        const visionOnly = (data?.models ?? []).filter(item => Array.isArray(item.input) && item.input.includes('image'));
        setCapabilities(data?.models ?? []);
        const keepExisting = savedModel?.provider === preset.provider && savedModel.id === modelId;
        if (!keepExisting && draftSeqRef.current === reqSeq && visionOnly.length && !visionOnly.some(item => item.id === modelId)) {
          const preferred = visionOnly.find(item => item.id === preset.defaultModel) ?? visionOnly[0];
          draftSeqRef.current += 1;
          setModelId(preferred.id);
          setTestResult(null);
        }
      })
      .catch(() => {
        if (!cancelled) setCapabilities([]);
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
      if (prevStarter && nextStarter && !nameEdited.current && name === prevStarter.name) {
        setName(nextStarter.name);
      } else if (!nameEdited.current && selectedStarterId === 'default') {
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

  // Capture the revision before presenting a replacement. Never refresh it on save or retry.
  const preparePersona = async () => {
    if (hasExistingInstallation && !personaSnap) {
      const current = await api('/api/persona');
      setPersonaSnap(current);
    }
  };

  const selectPersona = ({ id, name: nextName, persona, avatarDataUrl }) => {
    setError('');
    setErrorField('');
    setSelectedStarterId(id);
    nameBeforeStarter.current ??= name;
    setName(nextName);
    setCustomPersona(persona);
    setPortrait(avatarDataUrl ?? null);
    setPersonaEdited(hasExistingInstallation || id !== 'default');
    if (id === null) setShowPersonaEdit(true);
  };

  const handleSelectStarter = async item => {
    if (locked) return;
    if (item.id !== null && item.id === selectedStarterId) return;
    if (personaDraftUnsaved && customPersona.trim() && customPersona !== selectedStarter?.persona
      && !await confirmAction(t('Replace your unsaved persona draft?', '替换尚未保存的人设草稿？'), t('Replace draft', '替换草稿'), true)) return;
    if (!hasExistingInstallation || personaSnap) return selectPersona(item);
    return perform('persona', async () => {
      try {
        await preparePersona();
        selectPersona(item);
      } catch (err) { setError(err.message); }
    });
  };

  const handleKeepExistingPersona = () => {
    if (locked) return;
    setSelectedStarterId('');
    setPersonaEdited(false);
    setPortrait(undefined);
    undoStarterName();
    setCustomPersona(personaSnap?.text ?? '');
    if (!personaSnap?.text) setShowPersonaEdit(false);
    setError('');
    setErrorField('');
  };

  const handleSelectPreset = (nextId, login = false) => {
    if (fetchingRemoteModels || step2Locked) return;
    // A DeepSeek account always uses the official endpoint. Never keep a
    // gateway's unsaved key when switching to that endpoint.
    const resetTarget = login && nextId === 'deepseek' && (builtinBaseUrl || activeApiKeyEnv !== preset.apiKeyEnv);
    if (nextId === preset.id && !resetTarget) {
      if (login !== signIn) {
        setSignIn(login);
        pickPlan(null);
        setRevealKey(false);
        clearChecks();
      }
      return;
    }
    const next = allPresets.find(item => item.id === nextId);
    if (!next) return;
    setRevealKey(false);
    setSignIn(login);
    pickPlan(null);
    setPresetId(next.id);
    setLocalKeyed(next.id === 'local' && sameCredentialTarget(savedModel, next) && savedKeyMap.get(next.apiKeyEnv));
    setModelId(next.pi && next.pi === piForModel(savedModel) ? savedModel.id : next.defaultModel);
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
    setApiKey('');
    setCapabilities(null);
    setRemoteModelList([]);
    bumpDraft();
  };

  const selectSource = next => {
    if (piProvider(next)) return handleSelectPreset('pi:' + next, true);
    if (next === 'deepseek') return handleSelectPreset('deepseek', true);
    if (next === 'plan') return handleSelectPreset('openai', true);
    if (next === 'catalog') return handleSelectPreset(featuredPresets.find(item => item.id !== 'deepseek')?.id ?? 'openai');
    handleSelectPreset(next === 'endpoints' ? 'custom' : next);
  };

  const changeLocalKey = keyed => {
    setLocalKeyed(keyed);
    setRevealKey(false);
    setApiKey('');
    setRemoteModelList([]);
    bumpDraft();
  };

  const chooseLocal = server => {
    setCustomBaseUrl(server.baseUrl);
    setCustomProviderName(server.provider);
    setActiveApiKeyEnv(server.apiKeyEnv);
    setModelId('');
    changeLocalKey(sameCredentialTarget(savedModel, { ...server, api: 'openai-completions' }) && savedKeyMap.get(server.apiKeyEnv));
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
    if (dirtyProxy) {
      setShowAdvanced(true);
      setErrorField('wizard-proxy');
      throw new Error(t('Apply or undo the proxy change first.', '请先应用或撤销代理修改。'));
    }
    setErrorField('');
    if (pi || subscription) {
      if (needsIndependentKey(configSnap?.raw, configSnap?.appModels)) throw new Error(independentKeyMessage());
      if (pi) {
        if (!piReady) throw new Error(t('Sign in and choose a vision model.', '请登录并选择视觉模型。'));
        return;
      }
      if (!planReady) throw new Error(t('Choose an available ChatGPT model.', '请选择可用的 ChatGPT 模型。'));
      return;
    }
    if (oauth) {
      if (!oauthReady) throw new Error(t('Sign in and choose a vision model.', '请登录并选择视觉模型。'));
      return;
    }
    const reserved = piCredential(effectiveApiKeyEnv);
    if (reserved) throw new Error(t(`Use ${reserved.label} sign-in instead.`, `请使用 ${reserved.label} 登录。`));
    if (effectiveApiKeyEnv === DEEPSEEK_OAUTH) throw new Error(t('Use DeepSeek sign-in instead.', '请使用 DeepSeek 登录。'));
    if (effectiveApiKeyEnv === CHATGPT) throw new Error(t('Choose Sign in with ChatGPT to use a subscription.', '请选择「ChatGPT 登录」使用订阅。'));
    if (preset.custom && (!validEndpoint(customBaseUrl.trim()) || (localMode && !localBase(customBaseUrl)))) {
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
    if (!keyless && !useEnvironment && !apiKey.trim() && !currentKeySaved) {
      setErrorField('wizard-api-key');
      throw new Error(hasSavedEnvKey && !targetMatchesSavedCredential
        ? t('The endpoint or provider changed. Please enter the API key for this endpoint.', '服务商或接口已改变，请填写对应的密钥。')
        : t('Please enter your API key first.', '请先填写 API Key。'));
    }
  };

  const handleFetchRemoteModels = async () => {
    if (!preset.custom || step2Locked || review.blocked || fetchingRemoteModels) return;
    const reqSeq = draftSeqRef.current;
    setFetchingRemoteModels(true);
    setError('');
    try {
      const base = localMode ? localBase(customBaseUrl) : customBaseUrl.trim();
      validateTarget({ requireModel: false });
      const snaps = (!configSnap || !secretsSnap) ? await loadModelSnapshots() : { cfg: configSnap, secrets: secretsSnap };
      const trimmedKey = apiKey.trim();
      const res = await api('/api/providers/models', {
        method: 'POST', timeout: 65_000, sensitive: true,
        body: {
          provider: {
            id: 'wizard-custom',
            name: effectiveProvider,
            api: effectiveApi,
            baseUrl: base,
            apiKeyEnv: effectiveApiKeyEnv,
          },
          providerId: effectiveProvider,
          configHash: snaps.cfg?.hash, secretRevision: snaps.secrets?.revision,
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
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
      if (review.reject(err)) return;
      setError(err.category ? err : err.message);
    } finally {
      setFetchingRemoteModels(false);
    }
  };

  const buildSelectedModelConfig = (existingModel = {}) => {
    if (pi) return piModel(pi, modelId);
    if (oauth) return deepSeekModel(modelId);
    if (subscription) return planModel(planId, capabilities, existingModel);
    if (isPlan(existingModel) || piForModel(existingModel)) existingModel = {};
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
      const base = localMode ? localBase(customBaseUrl) : customBaseUrl.trim();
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
    if (review.blocked) return;
    setError('');
    let savingPersona = false;
    try {
      const trimmedName = name.trim();
      if (!trimmedName || [...trimmedName].length > 80) {
        setErrorField('wizard-name');
        throw new Error(t('Enter a name of 1–80 characters.', '请填写 1 至 80 个字的名字。'));
      }
      setErrorField('');
      if (personaEdited && !customPersona.trim()) {
        setShowPersonaEdit(true);
        setErrorField('wizard-persona');
        throw new Error(t('Describe this personality or pick a starting profile.', '请写下人设，或选择一个初始角色。'));
      }
      const freshInit = !overview?.onboarding?.configExists && !configSnap && !createdFiles.current;
      let personaBase = personaSnap;
      const wantsPersonaWrite = Boolean(
        personaEdited
        && customPersona.trim()
        && (portrait !== undefined || (customPersona !== personaBase?.text && (customPersona.trim() + '\n') !== personaBase?.text))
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
          const saved = await api('/api/config', { method: 'PUT', timeout: 30_000, body: { raw: nextRaw, hash: configSnap.hash, secretRevision: secretsSnap?.revision } });
          setConfigSnap({ ...configSnap, raw: nextRaw, hash: saved.hash, identityName: saved.identityName });
        }
      }
      if (wantsPersonaWrite) {
        if (!personaBase?.hash) {
          throw new Error(t('A persona already exists. Reload it before editing.', '已有人设文件，请先重新加载再编辑。'));
        }
        const text = customPersona === personaBase.text ? customPersona : customPersona.trim() + '\n';
        savingPersona = true;
        const saved = await savePersona(text, personaBase.hash, portrait);
        setPersonaSnap({ text, hash: saved.hash, avatarUrl: saved.avatarUrl });
        setPortrait(undefined);
        setCustomPersona(text);
      }
      nameBeforeStarter.current = null;
      nameEdited.current = false;
      setPersonaEdited(false);
      await refresh?.();
      setStep(2);
    } catch (err) {
      if (!savingPersona && configSnap && review.reject(err)) return;
      if (personaEdited) setShowPersonaEdit(true);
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
    try {
      validateTarget();
      setTestResult(null);
      const snaps = (!configSnap || !secretsSnap) ? await loadModelSnapshots() : { cfg: configSnap, secrets: secretsSnap };
      const snapCfg = snaps.cfg;
      const snapSecrets = snaps.secrets;
      const model = buildSelectedModelConfig(snapCfg?.raw?.model);
      const trimmedKey = pi || subscription || oauth ? '' : apiKey.trim();
      const result = subscription
        ? await session.run('/api/test/model', { model, requireVision: true, configHash: snapCfg.hash, secretRevision: snapSecrets.revision }, planVersion)
        : await api('/api/test/model', {
        method: 'POST', timeout: 65_000, sensitive: deepSeek || !!pi,
        body: {
          model,
          requireVision: true,
          ...(useEnvironment ? { useEnvironment: true } : {}),
          configHash: snapCfg?.hash, secretRevision: snapSecrets?.revision,
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        },
      });
      if (draftSeqRef.current !== reqSeq) return;
      if (!result || result.error || result.ok === false || ((subscription || pi) && result.billingMode !== 'subscription')) {
        throw new Error((!subscription && !pi && !deepSeek && result?.error) || t('The connection could not be confirmed.', '暂时无法确认连接结果。'));
      }
      if (localMode && result.vision !== 'accepted' && !result.visionProbed) {
        throw new Error(t('The image probe was not confirmed.', '未能确认图片视觉探测结果。'));
      }
      setTestResult({
        ok: true, vision: result.vision === 'accepted' || result.visionProbed, version: planVersion, accountVersion: account.view.version,
        seq: reqSeq, piVersion: piAccount?.view.version, secretRevision: trimmedKey ? null : snapSecrets?.revision, result,
      });
    } catch (err) {
      if (draftSeqRef.current !== reqSeq) return;
      const detail = err?.message ?? String(err);
      // A pending proxy edit prevented the request. It is not a failed model test.
      if (dirtyProxy) { setError(detail); return; }
      if (review.reject(err)) return;
      const looksLikeNoVision = /image|vision|multimodal|不支持.*图|图片输入|image_url/i.test(detail);
      const error = err.category ? err : preset.custom && looksLikeNoVision
        ? t('This model appears to be text-only. Choose a vision-capable model.', '请选择支持看图的模型。') : detail;
      setTestResult({ ok: false, seq: reqSeq, version: planVersion, accountVersion: account.view.version, piVersion: piAccount?.view.version, secretRevision: null, error });
    }
  });

  const handleStep2Next = () => perform('save-model', async () => {
    modelActivityRef.current = true;
    setError('');
    try {
      validateTarget();
      const currentTest = currentResult;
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
      const trimmedKey = pi || subscription || oauth ? '' : apiKey.trim();
      if (localMode && !currentTest) {
        throw new Error(t(
          'Use Test connection to verify image input before saving this local model.',
          '请先点击「测试连接」，确认本地模型支持看图后再保存。',
        ));
      }

      const saved = subscription
        ? await session.run('/api/onboarding/model', { model, hash: snapCfg.hash, secretRevision: snapSecrets.revision }, planVersion, 30_000)
        : await api('/api/onboarding/model', {
        method: 'POST', timeout: 30_000, sensitive: deepSeek || !!pi,
        body: {
          model,
          hash: snapCfg.hash,
          secretRevision: snapSecrets?.revision,
          ...(useEnvironment ? { useEnvironment: true } : {}),
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        },
      });
      if (!review.active()) return;
      setConfigSnap(saved.config);
      setSecretsSnap(saved.secrets);
      setTestResult(prev => (
        prev && prev.ok && prev.seq === draftSeqRef.current
          ? { ...prev, secretRevision: saved?.secrets?.revision ?? prev.secretRevision }
          : prev
      ));
      if (trimmedKey || oauth) setApiKey('');
      setRevealKey(false);
      const latest = await refresh?.();
      if (latest?.onboarding?.modelReady === false) {
        throw new Error(latest.onboarding.modelProblem || t('The model was saved but is not ready. Check all model roles in the panel.', '已保存，但模型尚未就绪。请在面板中核对各模型和密钥。'));
      }
      setStep(3);
    } catch (err) {
      if (!review.reject(err)) setError(err?.message ?? String(err));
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
      onComplete?.({ openLife: true });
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

  const handleSkip = async (backups = false, repair = false) => {
    if (locked) return;
    if (unsaved && !await confirmAction(t('Leave setup and discard unsaved input?', '离开向导并放弃未保存的输入？'), t('Discard and leave', '放弃并离开'), true)) return;
    clearWizardProgress();
    onSkip?.();
    if (backups) location.hash = BACKUPS_ROUTE;
    if (repair) location.hash = typeof repair === 'string' ? repair : '#/config/raw';
  };

  const steps = [t('Identity', '初次见面'), t('Model', '选择模型'), t('Start', '开启生活')];
  const launchLabels = {
    check: t('Checking the saved settings…', '正在检查已保存的配置…'),
    install: t('Enabling Local Chat…', '正在启用本地对话…'),
    start: t('Starting the service…', '正在启动服务…'),
    verify: t('Checking Local Chat…', '正在检查本地对话…'),
  };
  const currentTest = currentResult;
  const problem = error || currentTest?.error;
  const fieldError = id => errorField === id && problem ? html`<p class="error small" role="alert" id=${id + '-error'}>${problem}</p>` : null;
  const fix = action => {
    if (action === 'auth' && localMode && keyless) {
      changeLocalKey(true);
      queueMicrotask(() => document.getElementById('wizard-api-key')?.focus());
      return;
    }
    if (action === 'auth' && pi) { document.querySelector('.pi-account button')?.focus(); return; }
    if (action === 'auth' && oauth) { document.querySelector('.deepseek-account button')?.focus(); return; }
    if (action === 'auth' && subscription) {
      document.querySelector('.chatgpt-panel .plan-status')?.focus();
      return;
    }
    if (action === 'auth' && useEnvironment) return handleSkip(false, '#/models/credentials');
    const id = action === 'proxy' ? 'wizard-proxy' : action === 'auth' && !subscription && !useEnvironment
      ? 'wizard-api-key' : preset.custom ? 'wizard-base-url' : 'wizard-model-id';
    const target = document.getElementById(id);
    const details = target?.closest('details');
    if (details) details.open = true;
    target?.focus();
  };
  const feedback = html`
    <${RevisionNotice} review=${review} />
    ${problem && !errorField ? html`<div class="note error wizard-error" role="alert" tabIndex="-1">
      <${Icon} name="alert" />
      <div>
        ${step === 3 ? html`<strong>${launchStage === 'verify' ? t('Local Chat did not open', '暂时无法打开本地对话') : t('Setup is not complete', '还未完成启动')}</strong>` : null}
        ${problem.category ? html`<${ModelIssue} issue=${problem} desktop=${overview.desktop?.desktop}
          onFix=${fix} onNavigate=${link => handleSkip(false, link)} />` : html`<p>${problem}</p>`}
      </div>
    </div>` : null}
    ${conflict ? html`<button type="button" class="ghost" disabled=${locked} onClick=${retryLoadModelSnapshots}>
      <${Icon} name="refresh" />${t('Review the latest settings', '加载最新设置')}</button>` : null}
  `;
  const snapshotNote = step2WaitingForSnapshots ? html`
    <div class=${`note small ${snapshotLoadError ? 'error' : 'info'}`} role=${snapshotLoadError ? 'alert' : 'status'} tabIndex="-1">
      ${snapshotLoadError
        ? html`${t('Unable to load your settings. ', '暂时无法读取现有设置。')}${snapshotLoadError}
          <button type="button" class="link" disabled=${locked} onClick=${() => handleSkip(false, true)}>${t('Open configuration', '打开配置')}</button>
          <button type="button" class="link" onClick=${retryLoadModelSnapshots} disabled=${locked}>${t('Retry', '重试读取')}</button>`
        : t('Reading your settings…', '正在读取现有设置…')}
    </div>` : null;
  const back = html`<button type="button" class="ghost wizard-back" disabled=${locked} onClick=${() => setStep(step - 1)}>
    <${Icon} name="previous" />${t('Back', '上一步')}</button>`;
  const stepOne = () => html`
    <div class="wizard-body">
      <h1 tabIndex="-1" id="wizard-title">${t('Welcome to Qiuyue OS', '欢迎来到秋月 OS')}</h1>
      <p class="muted">${t('Choose a personality or write your own. Shared moments will shape their memories and habits.',
        '选一个喜欢的角色，或亲手写下人设。往后的相处会慢慢塑造彼此的回忆和习惯。')}</p>
      ${snapshotNote}
      <div class="wizard-field">
        <div class="row between wrap">
          <span id="starter-label">${t('Starting profile', '初始角色')}</span>
          ${hasExistingInstallation && (selectedStarterId !== '' || personaDraftUnsaved) ? html`
            <button type="button" class="link small" disabled=${locked} onClick=${handleKeepExistingPersona}>
              ${t('Keep existing persona', '保留现有人设')}
            </button>` : null}
        </div>
        <div class="wizard-starters" role="group" aria-labelledby="starter-label">
          ${langStarters.map(item => html`
            <button key=${item.id} type="button" class="wizard-starter-tile" title=${item.tagline}
              aria-pressed=${selectedStarterId === item.id} disabled=${locked} onClick=${() => handleSelectStarter(item)}>
              <${ProfileMotif} id=${item.id} />
              <strong>${item.name}</strong>
            </button>`)}
          <button class="meeting-own" type="button" aria-pressed=${selectedStarterId === null} disabled=${locked}
            onClick=${() => handleSelectStarter({ id: null, name: nameEdited.current ? name : '', persona: '' })}>
            <${ProfileMotif} /><strong>${t('My own', '自己创作')}</strong>
          </button>
        </div>
        ${startersUnavailable ? html`<span class="muted small" role="status">
          ${t('You can use the default profile while the list is unavailable.', '暂时无法加载列表，仍可使用默认角色。')}
          <button type="button" class="link" disabled=${locked} onClick=${fetchStarterPersonas}>${t('Retry', '重试')}</button>
        </span>` : null}
      </div>
      <div class="wizard-field">
        <label for="wizard-name">${t('Display name', '显示名字')}</label>
        <input id="wizard-name" type="text" maxlength="160" autocomplete="off" disabled=${locked}
          value=${name} aria-invalid=${errorField === 'wizard-name'} aria-describedby=${errorField === 'wizard-name' ? 'wizard-name-error' : undefined}
          onInput=${event => { nameBeforeStarter.current = null; nameEdited.current = true; setName(event.currentTarget.value); setErrorField(''); setError(''); }}
          onKeyDown=${event => { if (event.key === 'Enter' && !event.isComposing && !locked && !step2WaitingForSnapshots) handleStep1Next(); }}
          placeholder=${t('e.g. Qiuyue', '例如：秋月')} />
        ${fieldError('wizard-name')}
        ${selectedStarter && name.trim() && name.trim() !== selectedStarter.name ? html`<span class="small muted">
          ${t('To change the name inside the persona, edit the text below too.', '如需一并修改人设中的名字，请展开下方编辑器。')}
        </span>` : null}
      </div>
      <div class="wizard-field persona-option">
        <div class="row wrap">
          <button type="button" class="link" disabled=${locked} aria-expanded=${showPersonaEdit} onClick=${() => {
            if (!showPersonaEdit && !personaSnap && hasExistingInstallation) return loadPersona();
            if (!showPersonaEdit && !personaEdited && !customPersona.trim() && selectedStarter?.persona) setCustomPersona(selectedStarter.persona);
            setShowPersonaEdit(v => !v);
          }}>
            <${Icon} name="writing" />
            ${busy === 'persona' ? t('Reading persona…', '正在读取人设…') : showPersonaEdit
              ? t('Hide persona editor', '收起人设编辑') : t('Edit custom persona', '自定义人设')}
          </button>
          <button type="button" class="link" disabled=${locked} onClick=${() => setImporting(true)}>
            <${Icon} name="attachment" />${t('Import card or text', '导入角色卡或文本')}
          </button>
        </div>
        ${showPersonaEdit ? html`
          ${(portrait || (portrait === undefined && personaSnap?.avatarUrl)) && html`
            <${Portrait} saved=${personaSnap} draft=${portrait} name=${name} disabled=${locked}
              clear=${() => { setPortrait(null); setPersonaEdited(true); }} />`}
          <textarea rows="6" id="wizard-persona" aria-label=${t('Persona', '人设')} disabled=${locked} value=${customPersona}
            aria-invalid=${errorField === 'wizard-persona'} aria-describedby=${errorField === 'wizard-persona' ? 'wizard-persona-error' : undefined}
            onInput=${e => {
              setCustomPersona(e.currentTarget.value);
              setSelectedStarterId(null);
              setPersonaEdited(true);
              setErrorField('');
              setError('');
            }}
            placeholder=${t('Describe their world, interests and way of speaking…', '写下角色的背景、兴趣、说话方式……')}></textarea>
          ${fieldError('wizard-persona')}
          ${hasExistingInstallation ? html`
            <button type="button" class="link small" disabled=${locked} onClick=${loadPersona}>
              ${t('Reload persona and discard draft', '重新加载人设并放弃草稿')}
            </button>` : null}` : null}
        ${hasExistingInstallation ? html`<span class="small muted">${personaDraftUnsaved
          ? t('Continue to replace the saved persona with this draft.', '选择「下一步」将用这份草稿替换已保存的人设。')
          : t('Your existing persona will be kept.', '保留现有人设。')}</span>` : null}
      </div>
      ${feedback}
      ${importing ? html`<${ImportPersona} lang=${lang} replaceDraft=${personaDraftUnsaved}
        onClose=${() => setImporting(false)} onLoad=${async card => {
          await preparePersona();
          selectPersona({ ...card, id: null, name: card.name ?? name });
          setImporting(false);
        }} />` : null}
    </div>
    <footer class="wizard-foot">
      <button type="button" class="ghost wizard-back" disabled=${locked} onClick=${() => handleSkip(true)}>
        <${Icon} name="replay" />${t('Open backups', '从备份恢复')}</button>
      <button type="button" class="primary" disabled=${locked || step2WaitingForSnapshots || review.blocked} onClick=${handleStep1Next}>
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
          onInput=${e => handleCustomBaseUrlInput(e.currentTarget.value)}
          onBlur=${() => { if (localMode && localBase(customBaseUrl)) setCustomBaseUrl(localBase(customBaseUrl)); }}
          placeholder=${localMode ? 'http://127.0.0.1:8000/v1' : 'https://api.example.com/v1'} />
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
            <${Choice} mode="search" id="wizard-api" value=${customApi} disabled=${step2Locked || localMode} onChange=${e => changeApi(e.currentTarget.value)}>
              ${[...new Set(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai', 'google-interactions', customApi])].map(api =>
                html`<option key=${api} value=${api}>${api}</option>`)}
            <//>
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
          <${Choice} mode="segments" id="wizard-proxy" value=${proxyMode} disabled=${step2Locked} onChange=${e => { setProxyMode(e.currentTarget.value); setError(''); setErrorField(''); }} aria-label=${t('Proxy mode', '代理模式')}
            aria-invalid=${errorField === 'wizard-proxy'} aria-describedby=${errorField === 'wizard-proxy' ? 'wizard-proxy-error' : undefined}>
            <option value="system">${t('System proxy', '跟随系统代理')}</option>
            <option value="manual">${t('Manual proxy URL', '手动指定代理')}</option>
            <option value="direct">${t('Direct', '直连')}</option>
          <//>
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

  const keyField = () => useEnvironment ? html`<div class="wizard-field">
    <span>API Key</span><span class="note ok">${t('Using environment key', '已使用环境变量中的密钥')}</span>
  </div>` : html`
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
            ${keyConflict ? bindingConflict() + ' ' : hasSavedEnvKey && !targetMatchesSavedCredential ? t('Endpoint changed. Enter the new key.', '接口已改变，请填写对应密钥。')
              : null}
            <code>${effectiveApiKeyEnv}</code>
          </span>
          ${fieldError('wizard-api-key')}
        </div>`;

  const stepTwo = () => html`
    <div class="wizard-body">
      <h1 tabIndex="-1" id="wizard-title">${t('Choose a model', '选择模型')}</h1>
      <p class="muted">${t('Your model needs to understand words and pictures.',
        '选择一个既懂文字又能看图的模型，之后也可以更换。')}</p>
      ${snapshotNote}
      <${ModelChoices} id="wizard" source=${source} onSelect=${selectSource}
        available=${allPresets.some(item => item.id === 'deepseek')} disabled=${step2Locked || fetchingRemoteModels}>
        <div id="wizard-providers" class="wizard-field meeting-providers" hidden=${!providersOpen}>
          <div class=${`preset-grid ${lang === 'zh' ? 'cols-4' : ''}`} role="group" aria-label=${t('Model provider', '模型服务商')}>
            ${featuredPresets.map(item => html`
              <button key=${item.id} type="button" disabled=${step2Locked || fetchingRemoteModels}
                class=${`preset-tile ${providersOpen && presetId === item.id ? 'is-selected' : ''}`} aria-pressed=${providersOpen && presetId === item.id}
                title=${item.tagEn ? t(item.tagEn, item.tagZh) : undefined} onClick=${() => handleSelectPreset(item.id)}>
                <strong>${t(item.labelEn, item.labelZh)}</strong>
              </button>`)}
          </div>
        ${extraBuiltinPresets.length ? html`
          <div class=${`wizard-more-row ${selectedExtraBuiltin ? 'is-selected' : ''}`}>
            <${Choice} mode="search" id="wizard-more-provider" aria-label=${t('More providers', '其他服务商')} disabled=${step2Locked || fetchingRemoteModels}
              value=${selectedExtraBuiltin?.id || ''} onChange=${e => { if (e.currentTarget.value) handleSelectPreset(e.currentTarget.value); }}>
              <option value="">${t('More providers…', '其他服务商…')}</option>
              ${extraBuiltinPresets.map(item => html`<option key=${item.id} value=${item.id} selected=${selectedExtraBuiltin?.id === item.id}>
                ${t(item.labelEn, item.labelZh)}${item.directCn ? t(' · Direct CN', ' · 直连') : ''}
              </option>`)}
            <//>
          </div>` : null}
        </div>
      <//>
      ${localMode ? html`<${LocalServers} discovery=${discovery} baseUrl=${customBaseUrl} onSelect=${chooseLocal}
        keyed=${localKeyed} onKeyed=${changeLocalKey} list=${localList} disabled=${step2Locked} onFix=${fix} />` : null}
      ${preset.custom ? customEndpoint() : null}
      <${DeepSeekPanel} session=${account} oauth=${oauth} disabled=${step2Locked || conflict}
        binding=${deepSeek && !oauth && !apiKey && profiles && walletTarget(keyTarget, targets, secretsSnap?.entries)}
        onUseKey=${() => handleSelectPreset('deepseek')} />
      ${pi ? html`
        <${PiPanel} account=${piAccount} id="wizard-model-id" value=${modelId} onChange=${handleModelIdChange} disabled=${step2Locked || dirtyProxy} />
        ${piKey ? html`<div><button type="button" class="link small" disabled=${step2Locked} onClick=${() => handleSelectPreset(piKey.id)}>
          ${t(`Use ${piKey.labelEn} API key`, `改用 ${piKey.labelZh} API Key`)}</button></div>` : null}
        <p class="small muted">${t(`Tests and conversations use your ${pi.label} plan. The provider may receive messages, memories and images.`,
          `测试和对话将使用 ${pi.label} 订阅额度。服务商可能收到消息、记忆和图片。`)}</p>
      ` : subscription ? html`
        <${ChatGPTPanel} session=${session} disabled=${step2Locked} onRepair=${event => { event.preventDefault(); void handleSkip(false, true); }} />
        <div><button class="link small" type="button" disabled=${step2Locked} onClick=${() => handleSelectPreset('openai')}>
          ${t('Use OpenAI API key', '改用 OpenAI API Key')}</button></div>
        <${PlanModels} session=${session} id="wizard-model-id" catalog=${capabilities} value=${planId}
          disabled=${step2Locked || !capabilities} onChange=${id => { pickPlan({ id, version: planVersion }); bumpDraft(); }} />
        <p class="small muted">${t('Tests and conversations use your ChatGPT plan. OpenAI may receive messages, memories and images.',
          '测试和对话将使用订阅额度。OpenAI 可能收到消息、记忆和图片。')}</p>
      ` : html`
      <div class="meeting-privacy">
        <${Icon} name="shield" />
        <div>
          ${local ? t('Requests go to this computer. Test a model with image support.', '请求发往本机。请选择支持看图的模型并测试。')
            : t('The provider can receive messages, memories and images. Tests and ongoing use may cost money.',
              '服务商可能收到消息、记忆和图片。测试及日常使用可能产生费用。')}
          ${!oauth && displayedEndpoint ? html`
            <div class="wizard-endpoint-hint small" id="wizard-endpoint-hint">
              ${displayedEndpoint.label} · <code>${displayedEndpoint.value}</code>
            </div>` : null}
        </div>
      </div>
      <div class=${keyless || oauth ? 'wizard-field' : 'wizard-pair'}>
        ${!keyless && !oauth ? keyField() : null}
        <div class="wizard-field">
          <div class="row between">
            <label for="wizard-model-id">${t('Model', '模型')}</label>
            ${preset.custom ? html`
              <button type="button" class="link small" disabled=${keyConflict || step2Locked || fetchingRemoteModels} onClick=${keyless ? localList.reload : handleFetchRemoteModels}>
                ${fetchingRemoteModels ? t('Fetching…', '获取中…') : t('Fetch models', '获取模型列表')}
              </button>` : null}
          </div>
          ${!preset.custom && catalogModels.length ? html`
            <${Choice} mode="search" icon="models" key=${preset.id} id="wizard-model-id" disabled=${step2Locked} value=${modelId} onChange=${e => handleModelIdChange(e.currentTarget.value)}>
              ${!catalogModels.some(item => item.id === modelId) ? html`<option value=${modelId}>${modelId} · ${t('Not listed', '目录外')}</option>` : null}
              ${catalogModels.map(item => html`<option key=${item.id} value=${item.id} selected=${item.id === modelId}>${preset.id === 'deepseek' && item.name ? item.name : item.id}</option>`)}
            <//>` : html`
            <input id="wizard-model-id" type="text" list=${choices.length ? 'wizard-remote-models' : undefined} disabled=${step2Locked}
              aria-describedby=${errorField === 'wizard-model-id' ? 'wizard-model-id-error' : undefined}
              aria-invalid=${errorField === 'wizard-model-id'} value=${modelId} onInput=${e => handleModelIdChange(e.currentTarget.value)} placeholder=${t('Enter model ID', '输入模型 ID')} />
            ${choices.length ? html`<datalist id="wizard-remote-models">${choices.map(id => html`<option key=${id} value=${id} />`)}</datalist>` : null}
          `}
          ${fieldError('wizard-model-id')}
        </div>
      </div>
      `}
      <${ModelGuide} />
      ${overview?.desktop?.desktop ? proxyFields() : null}
      ${currentTest?.ok ? html`<${ModelCheck} result=${currentTest.result} />` : null}
      ${feedback}
    </div>
    <footer class="wizard-foot">
      ${back}
      <div class="row wrap">
        <button type="button" disabled=${modelLocked} onClick=${handleTestModel}>
          ${busy === 'test' ? t('Testing…', '测试中…') : t('Test connection', '测试连接')}
        </button>
        <button type="button" class="primary" disabled=${modelLocked} onClick=${handleStep2Next}>
          ${busy === 'save-model' ? t('Saving…', '保存中…') : t('Save & continue', '保存并继续')} <${Icon} name="arrow" />
        </button>
      </div>
    </footer>`;

  const stepThree = () => {
    const model = configSnap?.raw?.model;
    const planLabel = piForModel(model)?.label ?? (isPlan(model) ? 'ChatGPT' : null);
    const verified = currentTest?.ok && currentTest.vision && currentTest.secretRevision === secretsSnap?.revision;
    const running = overview.daemon?.running && overview.status?.ready;
    const externalService = overview.service === null && !overview.daemon?.running;
    return html`
      <div class="wizard-body">
        <h1 tabIndex="-1" id="wizard-title">${t('Start your digital life', '启动数字生命')}</h1>
        <p class="muted">${externalService
          ? t('Settings saved. Start the service before chatting.', '配置已保存，启动服务后即可对话。')
          : t('Your settings are saved. You can pause your digital life or change these choices from the control panel.',
            '设置已保存。之后可以在控制面板暂停运行，或重新调整这些选择。')}</p>
        ${snapshotNote}
        <dl class="wizard-summary">
          <div><dt><${Icon} name="persona" />${t('Name', '名字')}</dt><dd>${configSnap?.identityName || name}</dd></div>
          <div><dt><${Icon} name="models" />${t('Vision model', '视觉模型')}</dt>
            <dd>${model?.id || '—'}
              ${verified ? html`<${Badge} kind="ok">${t('Vision verified', '视觉已验证')}<//>`
                : model && !currentTest?.ok ? html`<${Badge}>${t('Not tested', '未实测')}<//>` : null}
            </dd>
          </div>
          <div><dt><${Icon} name="chat" />${t('Local Chat', '本地对话')}</dt>
            <dd>${overview.onboarding?.hasEnabledLocalChat ? t('Enabled', '已启用') : t('Enable during startup', '启动时启用')}</dd></div>
          <div><dt><${Icon} name="pulse" />${t('Runtime service', '常驻服务')}</dt>
            <dd>${running && overview.status?.paused ? t('Paused', '已暂停') : running ? t('Running', '运行中') : overview.daemon?.running ? t('Starting', '正在启动') : externalService ? t('Managed externally', '由外部命令启动') : t('Not started', '尚未启动')}</dd></div>
        </dl>
        ${!configSnap?.raw?.embedding?.enabled ? html`<p class="muted">
          ${t('Recall by association is off until you connect an embedding model in ', '联想回忆默认关闭，可稍后在「')}
          <a href="#/models/embedding" onClick=${event => {
            event.preventDefault();
            void handleSkip(false, event.currentTarget.getAttribute('href'));
          }}>${t('Models & credentials → Embeddings', '模型与凭据 → 向量检索')}</a>${t('.', '」接入向量模型并开启。')}
        </p>` : null}
        ${planLabel ? html`<p class="meeting-privacy">${t(`This model will use your ${planLabel} plan after startup.`, `启动后此模型将使用 ${planLabel} 订阅额度。`)}</p>` : !externalService && !local ? html`<p class="meeting-privacy">
          <${Icon} name="shield" />${t('While running, this model may send context to the provider and incur charges, even between chats.',
            '运行时，模型可能在两次聊天之间调用在线服务，发送上下文并产生费用。')}
        </p>` : null}
        ${externalService ? html`<p class="note info small">
          ${t('Run ', '请运行 ')}<code>docker compose up -d</code>${t(' or ', ' 或 ')}<code>npm run dev -- run</code>${t(' to start the daemon.', ' 启动常驻进程。')}
        </p>` : null}
        ${busy === 'wake' ? html`<p class="wizard-progress launch-progress" role="status">${launchLabels[launchStage]}</p>` : null}
        ${feedback}
        ${error ? html`<button type="button" class="link small" disabled=${locked} onClick=${() => handleSkip()}>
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
            <${Icon} name=${error ? 'refresh' : 'spark'} />
            ${busy === 'wake' ? t('Checking…', '正在连接…') : error ? t('Retry', '重试启动')
              : running ? t('Open Now', '打开「此刻」') : overview.desktop?.desktop
                ? t('Start & open Now', '启动并打开「此刻」') : t('Wake up & start chatting', '启动并开始聊天')}
          </button>`}
      </footer>`;
  };

  const scene = selectedStarterId === 'default' ? (step === 1 ? 'day' : 'studio') : 'room';
  return html`<div class="wizard-shell meeting" data-step=${step}>
    <aside class="meeting-scene" data-scene=${scene}>
      <div class="meeting-masthead">
        <div class="meeting-brand">
          <svg viewBox="0 0 40 36" aria-hidden="true" fill="currentColor">
            <path d="M21 2A16 16 0 1 0 31 27 14 14 0 0 1 21 2Z"/><path d="M33 1q.5 7 7 7-6.5.5-7 7-.5-6.5-7-7 6.5-.5 7-7"/>
          </svg>
          ${t('Qiuyue OS', '秋月 OS')}
        </div>
        ${step === 1 ? html`<div class="meeting-language" role="group" aria-label=${t('Language', '界面语言')}>
          ${[['en', 'English'], ['zh', '简体中文']].map(([code, title]) => html`
            <button key=${code} type="button" aria-pressed=${lang === code} disabled=${locked} onClick=${() => handleSelectLanguage(code)}>
              ${title}
            </button>`)}
        </div>` : null}
      </div>
      <div class="meeting-caption">
        <span class="meeting-kicker">${step === 1 ? t('First meeting', '初次见面') : step === 2
          ? t('Making a connection', '建立连接') : t('A new chapter', '新的篇章')}
          ${overview?.desktop?.portable ? t(' · Portable', ' · 便携模式') : null}</span>
        <div class="meeting-name" dir="auto">${name.trim() || t('A new face', '新朋友')}</div>
        <p aria-live="polite">${step === 1 ? selectedStarter?.tagline || (hasExistingInstallation && !personaEdited
          ? t('Continue with your saved persona or choose a new one.', '沿用已保存的人设，也可以选择新角色。')
          : t('Give them a name and a world of their own.', '取一个名字，写下属于这个角色的世界。'))
          : step === 2 ? t('Start with a few words, a photo, or a sticker.', '从一句问候、一张照片或一个表情包开始。')
          : t('Open Now to say hello and catch up.', '在「此刻」打个招呼，看看最近的动态。')}</p>
      </div>
    </aside>
    <main class="wizard-content" aria-labelledby="wizard-title" aria-busy=${Boolean(busy)}>
      <header class="wizard-topbar">
        <ol class="meeting-steps" aria-label=${t('Setup steps', '设置步骤')}>
          ${steps.map((label, i) => html`
            <li key=${i} aria-current=${step === i + 1 ? 'step' : undefined} class=${step > i + 1 ? 'done' : ''}>
              <span>0${i + 1}</span><strong>${label}</strong>
            </li>`)}
        </ol>
        <button type="button" class="ghost" disabled=${locked} onClick=${() => handleSkip()}>
          ${step === 3 ? t('Open panel', '进入面板') : t('Set up later', '稍后设置')} <${Icon} name="next" />
        </button>
      </header>
      ${step === 1 ? stepOne() : step === 2 ? stepTwo() : stepThree()}
    </main>
  </div>`;
}
