import { API, DEEPSEEK } from './deepseek-store.js';
import { CHATGPT, RESOURCE, REAUTH, PLAN_DISABLED, oauthStatus, credentialReady, subscription, type Account } from './oauth-store.js';
import { piAccount } from './pi-accounts.js';
import type { CredentialReader } from './credentials.js';
import {
  clampThinkingLevel, getSupportedThinkingLevels, mergeHeaders,
  type Api, type AnthropicMessagesCompat, type GoogleCompat, type Model, type ModelThinkingLevel, type OpenAIResponsesCompat, type ThinkingLevelMap,
} from '@earendil-works/pi-ai';
import { usesThinkingLevelById } from '@earendil-works/pi-ai/api/google-model-id';
import { MIN_ANSWER_TOKENS } from '@earendil-works/pi-ai/api/simple-options';
import { summaryEnvelope } from './context.js';
import {
  addsToolsInPlace,
  atModelPath,
  builtinCatalog,
  independentModelUses,
  LOCAL_NO_AUTH,
  localModelBaseUrl,
  modelBudget,
  modelUse,
  validateMediaInput,
  validateModelConfig,
  type ModelConfig,
  type ModelOwner,
  type ModelPath,
  type ModelSystemConfig,
  type ModelUseSummary,
} from './model-config.js';

export { builtinCatalog };

let templates: readonly Model<Api>[] | undefined;

const canonicalProviderRank = new Map([
  'anthropic', 'openai', 'google', 'deepseek', 'xai', 'mistral', 'moonshotai', 'zai', 'minimax', 'openrouter',
].map((provider, index) => [provider, index]));

/**
 * Only model-intrinsic compat keys are inherited onto custom gateway endpoints.
 * Gateway-dependent flags (mid-conversation tool additions, strict mode, fallback models,
 * routing, long cache retention) stay off unless the operator or probe enables them.
 */
const INTRINSIC_COMPAT_KEYS: Record<string, readonly string[]> = {
  'anthropic-messages': ['forceAdaptiveThinking', 'supportsTemperature'],
  'google-generative-ai': ['thinkingConfig', 'requiresToolCallId'],
  'openai-completions': [
    'supportsStore',
    'supportsDeveloperRole',
    'maxTokensField',
    'requiresToolResultName',
    'requiresAssistantAfterToolResult',
    'requiresThinkingAsText',
    'requiresReasoningContentOnAssistantMessages',
    'thinkingFormat',
    'thinkingTokenBudgetField',
    'supportsThinkingTokenBudget',
    'chatTemplateKwargs',
    'chatTemplateArgs',
    'zaiToolStream',
  ],
  'openai-responses': ['supportsDeveloperRole'],
};

/** False-only intrinsic flags: inherit `false` (model/provider lacks feature), never assume `true` on an unknown gateway. */
const FALSE_ONLY_INHERITED_COMPAT = new Set(['supportsStore', 'supportsDeveloperRole']);

/**
 * Find a built-in Pi catalog model to inherit model-intrinsic metadata from on a custom endpoint.
 * Matches explicit `baseModel` first, otherwise exact `id`, provider-stripped `id` (`provider/id`),
 * or longest catalog-ID prefix followed by a version separator (`-`, `.`, `:`, `@`, `_`).
 */
export function findCatalogTemplate(config: Pick<ModelConfig, 'provider' | 'id' | 'api' | 'baseModel'>): Model<Api> | undefined {
  const query = (config.baseModel ?? config.id).trim();
  const slash = query.indexOf('/');
  if (config.baseModel && slash > 0) {
    const direct = builtinCatalog().getModel(query.slice(0, slash), query.slice(slash + 1));
    if (direct) return direct;
  }
  const lower = query.toLowerCase();
  const stripped = lower.slice(lower.lastIndexOf('/') + 1);
  const prefix = (target: string, id: string) => target.startsWith(id) && /[-.:@_]/.test(target.charAt(id.length));
  let best: Model<Api> | undefined;
  let bestLength = 0, bestRank = Infinity;
  for (const candidate of templates ??= builtinCatalog().getModels()) {
    const id = candidate.id.toLowerCase();
    const exact = id === lower || id === stripped;
    if (!exact && (config.baseModel || id.length < 4 || (!prefix(lower, id) && (slash < 0 || !prefix(stripped, id))))) continue;
    // Both full and provider-stripped exact matches outrank any version prefix.
    const length = exact ? Infinity : id.length;
    const rank = (candidate.api === config.api ? 0 : 100) + (candidate.provider === config.provider ? 0 : 20)
      + (canonicalProviderRank.get(candidate.provider) ?? 50);
    if (length > bestLength || (length === bestLength && rank < bestRank)) {
      best = candidate;
      bestLength = length;
      bestRank = rank;
    }
  }
  if (!best && config.baseModel) throw new Error(`model.baseModel "${config.baseModel}" was not found in the Pi model catalog.`);
  return best;
}

function intrinsicCompatFrom(template: Model<Api> | undefined): Model<Api>['compat'] {
  if (!template?.compat) return;
  const source = template.compat as Record<string, unknown>;
  let picked: Record<string, unknown> | undefined;
  for (const key of INTRINSIC_COMPAT_KEYS[template.api] ?? []) {
    if (!Object.hasOwn(source, key) || source[key] === undefined) continue;
    if (FALSE_ONLY_INHERITED_COMPAT.has(key) && source[key] !== false) continue;
    (picked ??= {})[key] = source[key];
  }
  return picked as Model<Api>['compat'];
}

/**
 * Custom Google Generative AI reasoning models not yet in Pi's catalog lack `thinkingLevelMap`, so Pi's `off` fallback
 * would otherwise send `thinkingBudget: 0` even for Gemini 3+/4+ models that reject budgets.
 */
function googleThinkingLevelMap(id: string, compat?: GoogleCompat): ThinkingLevelMap | undefined {
  if (compat?.thinkingConfig ? compat.thinkingConfig !== 'level' : !usesThinkingLevelById(id)) return;
  return /gemma-?4/i.test(id)
    ? { off: null, minimal: 'minimal', low: null, medium: null, high: 'high' }
    : { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high' };
}

export interface ResolvedModelInfo {
  model: Model<Api>;
  inheritedFrom?: string;
  supportedThinkingLevels: ModelThinkingLevel[];
  effectiveThinkingLevel: ModelThinkingLevel;
}

function resolveConfiguredModel(config: ModelConfig, requireVision: boolean) {
  validateModelConfig(config);
  let model: Model<Api>;
  let inheritedFrom: string | undefined;

  if (config.api) {
    const template = findCatalogTemplate(config);
    if (template) inheritedFrom = `${template.provider}/${template.id}`;
    const sameApiTemplate = template?.api === config.api ? template : undefined;
    const inheritedCompat = intrinsicCompatFrom(sameApiTemplate);
    const compat = config.compat ? { ...inheritedCompat, ...config.compat } : inheritedCompat;
    const thinkingLevelMap = config.reasoning
      ? sameApiTemplate?.thinkingLevelMap ?? (config.api === 'google-generative-ai' ? googleThinkingLevelMap(config.id, compat as GoogleCompat | undefined) : undefined)
      : undefined;
    // A compatibility template (including baseModel or a prefix match) is not a price quote.
    const priced = config.apiKeyEnv === CHATGPT ? builtinCatalog().getModel('openai', config.id) : undefined;
    model = {
      provider: config.provider, id: config.id, name: config.id,
      api: config.api, baseUrl: config.apiKeyEnv === LOCAL_NO_AUTH ? localModelBaseUrl(config.baseUrl!) : config.baseUrl!,
      input: config.input as Model<Api>['input'],
      contextWindow: config.contextWindow!, maxTokens: config.maxTokens!, reasoning: config.reasoning ?? false,
      cost: priced?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      ...(compat && { compat }),
      ...(thinkingLevelMap && { thinkingLevelMap }),
      ...(template?.inputLimits ? { inputLimits: template.inputLimits } : {}),
      ...(sameApiTemplate?.promptCache ? { promptCache: sameApiTemplate.promptCache } : {}),
      ...(sameApiTemplate?.samplingParams && { samplingParams: sameApiTemplate.samplingParams }),
      ...(sameApiTemplate?.samplingParamsByThinkingLevel && { samplingParamsByThinkingLevel: sameApiTemplate.samplingParamsByThinkingLevel }),
    };
  } else {
    const builtin = builtinCatalog().getModel(config.provider, config.id);
    if (!builtin) throw new Error('The specified model is not in the Pi model catalog; use the models command to check, or configure model.api, baseUrl, input, contextWindow, and maxTokens for a custom model.');
    model = builtin;
    if (config.baseUrl || config.compat || config.headers || config.thinkingLevelMap || config.samplingParams || config.input) {
      model = {
        ...builtin,
        ...(config.baseUrl && { baseUrl: config.baseUrl }),
        // Pi's catalog lists text and image alone; the operator declares other modalities (ADR-0029).
        ...(config.input && { input: config.input as Model<Api>['input'] }),
        ...(config.compat && { compat: { ...builtin.compat, ...config.compat } }),
      };
    }
  }
  // Only custom models and copies of catalog entries receive overrides.
  if (config.headers) model.headers = mergeHeaders(model.headers, config.headers) as Model<Api>['headers'];
  if (config.thinkingLevelMap) model.thinkingLevelMap = { ...model.thinkingLevelMap, ...config.thinkingLevelMap };
  if (config.samplingParams) model.samplingParams = { ...model.samplingParams, ...config.samplingParams };
  if (config.apiKeyEnv === CHATGPT) {
    // Direct subscriptions accept additional_tools but reject Pi's synthetic tool_search items.
    const compat = model.compat as OpenAIResponsesCompat | undefined;
    model = { ...model, provider: 'openai', api: 'openai-responses', baseUrl: RESOURCE,
      ...(compat?.supportsToolSearch && { compat: { ...compat, supportsToolSearch: false } }) };
  }
  if (config.apiKeyEnv === DEEPSEEK) {
    // Use the catalog's vision, context and pricing, but not its OpenAI wire options.
    model = { ...model, api: 'anthropic-messages', baseUrl: API + '/anthropic', compat: { forceAdaptiveThinking: true } };
  }
  if (requireVision) requireImageInput(model);
  validateMediaInput(model);
  if ((config.thinkingLevel ?? 'off') !== 'off' && !model.reasoning) throw new Error('model.thinkingLevel requires a reasoning model; for a custom model, set model.reasoning to true.');

  return { model, inheritedFrom };
}

function requireImageInput(model: Model<Api>) {
  if (!model.input.includes('image')) throw new Error('Image understanding is required; select a model that supports image input.');
}

export function resolveModelWithInfo(config: ModelConfig, options?: { requireVision?: boolean }): ResolvedModelInfo {
  const { model, inheritedFrom } = resolveConfiguredModel(config, options?.requireVision ?? true);
  return {
    model, inheritedFrom,
    supportedThinkingLevels: getSupportedThinkingLevels(model),
    effectiveThinkingLevel: clampThinkingLevel(model, config.thinkingLevel ?? 'off'),
  };
}

export function resolveModel(config: ModelConfig, options?: { requireVision?: boolean }): Model<Api> {
  return resolveConfiguredModel(config, options?.requireVision ?? true).model;
}

/**
 * Seldom-used tools are deferred across all resolvable models by default (`deferredTools: 'auto'`) so every model
 * avoids tool bloat and schema-count caps (ADR-0023). Operators can opt into `in-place-only` or `never`.
 * False when the model cannot be resolved; starting with it fails elsewhere, with the reason.
 */
export function loadsToolsOnDemand(config: ModelSystemConfig, owner: ModelOwner): boolean {
  const selected = modelUse(config, owner).thinking;
  const mode = selected.deferredTools ?? 'auto';
  if (mode === 'never') return false;
  try {
    const model = resolveModel(selected);
    if (mode === 'in-place-only') return addsToolsInPlace(model);
    return true;
  } catch { return false; }
}

const summaryFraming = summaryEnvelope(Array(8).fill(`ctx:${'0'.repeat(64)}`)).reserve;

/** Offline model/capability/budget checks; an optional reader adds credential readiness without disclosing values. */
export function modelReadiness(config: ModelSystemConfig, credential?: CredentialReader) {
  const problems = new Set<string>();
  const warnings: string[] = [];
  const uses: ModelUseSummary[] = [];
  const independent = independentModelUses(config);
  const resolved: Partial<Record<ModelPath, ResolvedModelInfo>> = {};
  const available: Partial<Record<ModelPath, boolean>> = {};
  let chatGPTStatus: Account['status'] | undefined;
  for (const owner of ['main', 'review'] as const) {
    const use = modelUse(config, owner);
    let ownerBudget: number | undefined;
    for (const purpose of ['thinking', 'compaction'] as const) {
      const selected = use[purpose];
      const source = purpose === 'thinking' ? use.thinkingSource : use.compactionSource;
      try {
        // Roles share metadata, but vision, output reserves and requested thinking are per use.
        const info = atModelPath(source, () => {
          const info = resolved[source] ??= resolveModelWithInfo(selected, { requireVision: false });
          if (purpose === 'thinking') requireImageInput(info.model);
          return info;
        });
        const { model, inheritedFrom, supportedThinkingLevels: supported } = info;
        const contextTokens = purpose === 'thinking' ? use.limits.contextTokens : use.compactionContextTokens;
        const reserve = purpose === 'thinking' ? use.limits.outputReserveTokens : config.compaction.summaryMaxTokens;
        const outputCap = Math.min(model.maxTokens, purpose === 'thinking' ? reserve : reserve - summaryFraming);
        const configuredLevel = selected.thinkingLevel ?? 'off';
        const requestedLevel = purpose === 'thinking' ? configuredLevel : use.compactionThinkingLevel;
        const effectiveLevel = requestedLevel === configuredLevel ? info.effectiveThinkingLevel : clampThinkingLevel(model, requestedLevel);
        const { window, budget } = modelBudget(model, contextTokens, reserve, config.limits.contextSafetyTokens);
        if (budget <= 0) throw new Error(`window ${window} is too small for output reserve ${reserve} and safety margin ${config.limits.contextSafetyTokens}.`);
        if (purpose === 'thinking') ownerBudget = budget;
        else if (independent) {
          if (outputCap < 64) throw new Error('summaryMaxTokens must leave at least 64 tokens of content after framing and source references.');
          if (ownerBudget !== undefined && budget < ownerBudget) throw new Error(`summary input budget ${budget} cannot cover the ${owner} input budget ${ownerBudget}; increase compaction.contextTokens or reduce the owner's context window.`);
        }
        let temperatureOmitted: ModelUseSummary['temperatureOmitted'];
        if (model.api === 'anthropic-messages') {
          const compat = model.compat as AnthropicMessagesCompat | undefined;
          if (effectiveLevel !== 'off' && compat?.forceAdaptiveThinking !== true && outputCap <= MIN_ANSWER_TOKENS) {
            throw new Error(`Anthropic budget-based reasoning needs more than ${MIN_ANSWER_TOKENS} output tokens after any summary framing; increase the reserve or turn reasoning off.`);
          }
          // Pi omits the named temperature in these cases even on a successful request.
          if (compat?.supportsTemperature === false || compat?.supportsMidConvoEffort) temperatureOmitted = 'model';
          else if (effectiveLevel !== 'off') temperatureOmitted = 'thinking';
        }
        if (purpose === 'thinking' && requestedLevel !== effectiveLevel) {
          warnings.push(`${owner} ${purpose}: requested thinkingLevel "${requestedLevel}" is not supported by ${model.id} (supported: ${supported.join(', ')}); effective level will be "${effectiveLevel}".`);
        }
        uses.push({
          owner,
          purpose: purpose === 'compaction' ? 'compaction' : owner === 'main' ? 'thought' : 'review',
          source,
          provider: model.provider,
          id: model.id,
          api: model.api,
          apiKeyEnv: selected.apiKeyEnv, ...subscription(selected.apiKeyEnv),
          contextWindow: window,
          inputBudget: budget,
          thinkingLevel: requestedLevel,
          effectiveThinkingLevel: effectiveLevel,
          supportedThinkingLevels: supported,
          ...(temperatureOmitted ? { temperatureOmitted } : {}),
          ...(inheritedFrom ? { inheritedFrom } : {}),
          addsToolsInPlace: addsToolsInPlace(model),
        });
      } catch (error) { problems.add(`${owner} ${purpose}: ${error instanceof Error ? error.message : String(error)}`); }
      if (!credential || selected.apiKeyEnv === LOCAL_NO_AUTH) continue;
      if (selected.apiKeyEnv === CHATGPT) {
        if (chatGPTStatus === undefined) {
          const file = credential.oauthFile;
          chatGPTStatus = file ? oauthStatus(file).status : 'signed_out';
        }
        if (chatGPTStatus !== 'ok') problems.add(chatGPTStatus === 'plan_disabled' ? PLAN_DISABLED : REAUTH);
      } else if (!(available[source] ??= credentialReady(selected.apiKeyEnv, credential, selected.id))) {
        const account = piAccount(selected.apiKeyEnv);
        problems.add(account ? `Sign in with ${account.label} and choose an available model.` : `${owner} ${purpose}: missing credential ${selected.apiKeyEnv}.`);
      }
    }
  }
  return { uses, problems: [...problems], warnings };
}
