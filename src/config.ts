import { requireIndependentKey } from './subscription.js';
import { defaultFading, type FadingConfig } from './memory-strength.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  CREDENTIAL_ENV_PATTERN,
  assertValidInstanceId,
  appSettings,
  isCredentialRequired,
  resolveAppCredential,
  normalizeToolPermissions,
  validateAccountId,
  validateToolPermissions,
} from './app-manifest.js';
import { AppRegistry } from './app-registry.js';
import type { AppInstanceConfig, AppInstanceEntryConfig, AppsRuntimeConfig } from './app-manager.js';
import { LEGACY_CONFIG_KEYS } from './apps-migration.js';
import { createStaticBuiltinRegistrations } from './apps/index.js';
import { DEFAULT_DRAWING_DIR } from './apps/drawing/index.js';
import {
  coreCredentialFields,
  credentialPaths,
  environmentCredential,
  type CredentialReader,
} from './credentials.js';
import {
  conversationPolicyMode,
  isIgnoredActor,
  type ConversationPolicy,
  type ConversationPolicyMode,
  type PoliciesConfig,
} from './domain.js';
import { parseConversationRef, parsePersonRef, type ConversationType } from './identity.js';
import { DEFAULT_MODEL_IDLE_TIMEOUT_MS, atModelPath, independentModelUses, modelReadiness, validateModelConfig, type ModelConfig, type ModelPath } from './model.js';
import { createCredentialGuard, readOperatorText } from './credential-guard.js';
import { checkSystemPrompt } from './prompts.js';
import { DEFAULT_TIME_ZONE, isValidTimeZone } from './record-format.js';
import { ui } from './ui-language.js';

export {
  LEGACY_CONFIG_KEYS,
  conversationPolicyMode,
  isIgnoredActor,
  type AppInstanceConfig,
  type AppInstanceEntryConfig,
  type AppsRuntimeConfig,
  type ConversationPolicy,
  type ConversationPolicyMode,
  type PoliciesConfig,
};

/** Normalized per-instance entry produced by `loadConfig()`. */
export interface NormalizedAppInstanceConfig extends AppInstanceConfig {
  app: string;
  enabled: boolean;
  essential?: boolean;
  accountId?: string;
  tokenEnv?: string;
  tools: { allow: '*' | string[]; deny: string[] };
  settings: Record<string, unknown>;
}

/** Supported wire formats for deliberate text-search reranking endpoints. */
export type SearchRerankApi = 'flat' | 'nested';

/** Optional rerank endpoint that reorders deliberate text searches independently of spontaneous recall. */
export interface SearchRerankConfig {
  enabled: boolean;
  /** `flat` uses top-level query, documents and results. `nested` uses input, parameters and output.results. */
  api: SearchRerankApi;
  /** Full HTTP/HTTPS rerank endpoint URL (for example `https://api.example.com/v1/rerank`). */
  url: string;
  model: string;
  /** Credential environment variable name; required when enabled and never inherited from `embedding`. */
  apiKeyEnv: string;
  timeoutMs: number;
}

/** Request-body field used by chat rerankers when `disableThinking` is true. */
export type RerankThinkingFormat = 'enable_thinking' | 'thinking';

export interface RecallRerankConfig {
  enabled: boolean;
  baseUrl: string;
  model: string;
  apiKeyEnv: string;
  timeoutMs: number;
  candidates: number;
  /** Shared sampling temperature for selection and description backfill. Defaults to zero. */
  temperature?: number;
  maxTokens?: number;
  descriptionMaxTokens?: number;
  descriptionTimeoutMs?: number;
  disableThinking: boolean;
  /** Override the thinking-disable field (`enable_thinking: false` vs `thinking: { type: "disabled" }`). */
  thinkingFormat?: RerankThinkingFormat;
  allowed_openai_params?: string[];
  generateDescriptions: boolean;
}

export interface IdentityConfig {
  name?: string;
}

export interface Config {
  /** Optional display identity for the resident digital life (decoupled from the Qiuyue OS brand). */
  identity?: IdentityConfig;
  credentialsFile: string;
  uiLanguage: 'en' | 'zh';
  /** IANA time zone for chat records, life rhythm, and daily call budgets. Defaults to the host system zone. */
  timeZone: string;
  database: string;
  socket: string;
  persona: string;
  /** The operator's own system prompt template from systemPromptFile, in place of the built-in one. */
  systemPrompt?: string;
  /** Optional operator-tunable behavioral policy from systemPolicyFile, layered inside the read-only kernel protocol. */
  systemPolicy?: string;
  /** The management web page, a process apart from the daemon (ADR-0020); service is the systemd user unit it may restart, or null. */
  webui: { host: string; port: number; tokenEnv: string; service: string | null };
  /** Directory containing installed external App packages (`apps/<appId>/`). */
  appsDirectory: string;
  /** Base directory for per-instance isolated App data (`data/apps/<instanceId>/`). */
  appsDataDirectory: string;
  /** Maximum time in ms allowed for hot-reloading Apps between thoughts. */
  appReloadTimeoutMs: number;
  /** Unified map of configured App Instances (both built-in and external, single- and multi-instance). */
  apps: Record<string, NormalizedAppInstanceConfig>;
  /** Operator-configured conversation participation policies and ignored bot actors (ADR-0030). */
  policies: PoliciesConfig;
  model: ModelConfig;
  /** Omitted fields follow the main model and its context policy; model overrides are complete configurations. */
  review?: { model?: ModelConfig; limits?: { contextTokens?: number; outputReserveTokens?: number } };
  /** freeTime: a quiet stretch, drawn between quietMinMs and quietMaxMs each time, offers a life wake at least gapMs from any other, at most perDay a day (ADR-0015). */
  life: {
    enabled: boolean;
    allowFiction: boolean;
    calendarMarkers?: 'default' | 'cn' | 'international' | 'none';
    minWakeMs: number;
    freeTime: { enabled: boolean; quietMinMs: number; quietMaxMs: number; gapMs: number; perDay: number };
  };
  limits: { batchSize: number; debounceMs: number; maxDelayMs: number; groupDebounceMs?: number; groupMaxDelayMs?: number; ambientDelayMs: number; maxPreemptions: number; tickMs: number; modelCallsPerDay: number | null; actionsPerHour: number | null; runTimeoutMs: number | null; modelIdleTimeoutMs: number | null; toolTimeoutMs: number | null; maxTurnsPerRun: number | null; maxImages: number; maxMedia: number; maxMediaBytes: number; maxMediaSeconds: number; maxVideoStills: number; contextTokens: number; outputReserveTokens: number; contextSafetyTokens: number };
  compaction: { strategy?: 'auto' | 'summary'; model?: ModelConfig; contextTokens?: number; keepRecentTokens: number; summaryMaxTokens: number; retries: number; idleRatio: number; idleAfterMs: number };
  memory: { retentionDays: number; recallLimit: number; recentEvents: number; reflectionEveryEvents: number; reflectionMaxHours: number; experienceChars: number; revisitBatch: number; fading: FadingConfig };
  development: { entryChars: number; scopeChars: number; personChars: number; people: number; recordLines: number };
  /** Recall by meaning, through an OpenAI-compatible /embeddings endpoint, optionally refined by a fast Stage-2 reranker. */
  embedding: {
    enabled: boolean; baseUrl: string; model: string; apiKeyEnv: string;
    dimensions?: number; indexBatchSize?: number;
    threshold: number; searchThreshold: number; limit: number; stickerThreshold?: number; stickerLimit?: number;
    timeoutMs: number; selfNames: string[]; rerank?: RecallRerankConfig; searchRerank?: SearchRerankConfig;
  };
}

const ALLOWED_APP_INSTANCE_KEYS = new Set(['app', 'enabled', 'essential', 'accountId', 'tokenEnv', 'tools', 'settings']);
const MAX_IDENTITY_NAME_CHARS = 80;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readMemoryFading(raw: unknown = {}): FadingConfig {
  if (!isPlainObject(raw)) throw new Error(ui('memory.fading must be an object.', 'memory.fading 必须是对象。'));
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(defaultFading, key)) throw new Error(ui(`Unknown memory.fading.${key}.`, `未知配置项 memory.fading.${key}。`));
    if (!Number.isFinite(value)) throw new Error(ui(`memory.fading.${key} must be a finite number.`, `memory.fading.${key} 必须是有限数字。`));
  }
  const curve: FadingConfig = { ...defaultFading, ...raw };
  const { lowHalfLifeDays, normalHalfLifeDays, highHalfLifeDays, veryHighHalfLifeDays,
    understandingMultiplier, maxHalfLifeDays, cueThreshold, summaryThreshold, fullThreshold } = curve;
  if (!(0 < lowHalfLifeDays && lowHalfLifeDays <= normalHalfLifeDays && normalHalfLifeDays <= highHalfLifeDays && highHalfLifeDays <= veryHighHalfLifeDays)) {
    throw new Error(ui('memory.fading requires 0 < lowHalfLifeDays <= normalHalfLifeDays <= highHalfLifeDays <= veryHighHalfLifeDays.',
      'memory.fading 中的四档半衰期须为正数，且重要度越高，半衰期应相同或更长。'));
  }
  if (understandingMultiplier < 1) throw new Error(ui('memory.fading.understandingMultiplier must be at least 1.', 'memory.fading.understandingMultiplier 不能小于 1。'));
  if (maxHalfLifeDays < veryHighHalfLifeDays * understandingMultiplier) {
    throw new Error(ui('memory.fading.maxHalfLifeDays must cover veryHighHalfLifeDays × understandingMultiplier.',
      'memory.fading.maxHalfLifeDays 至少为最高重要度的半衰期与长期理解倍数的乘积。'));
  }
  if (!(0 < cueThreshold && cueThreshold < summaryThreshold && summaryThreshold < fullThreshold && fullThreshold <= 1)) {
    throw new Error(ui('memory.fading requires 0 < cueThreshold < summaryThreshold < fullThreshold <= 1.',
      'memory.fading 的清晰度阈值应满足 0 < 线索 < 大意 < 全文 ≤ 1。'));
  }
  if (curve.reinforcementGapHours < 0) throw new Error(ui('memory.fading.reinforcementGapHours must be non-negative.', 'memory.fading.reinforcementGapHours 不能为负数。'));
  if (!(0 < curve.weakenFactor && curve.weakenFactor < 1)) throw new Error(ui('memory.fading.weakenFactor must be greater than 0 and less than 1.', 'memory.fading.weakenFactor 必须大于 0 且小于 1。'));
  for (const key of ['useWeight', 'confirmationWeight', 'recallWeightFloor', 'deliberateWeight'] as const) {
    if (curve[key] < 0 || curve[key] > 1) throw new Error(ui(`memory.fading.${key} must be in [0, 1].`, `memory.fading.${key} 必须在 0 到 1 之间，含两端。`));
  }
  return curve;
}

/** Display name of the running digital life, decoupled from the Qiuyue OS brand. */
export function residentDisplayName(config: Pick<Config, 'identity' | 'uiLanguage'>): string {
  const name = typeof config.identity?.name === 'string' ? config.identity.name.trim() : '';
  return name || (config.uiLanguage === 'zh' ? '数字生命' : 'Digital Life');
}

function readIdentity(raw: unknown): IdentityConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('identity must be an object.');
  for (const key of Object.keys(raw)) {
    if (key !== 'name') throw new Error(`Unknown identity.${key}.`);
  }
  if (raw.name === undefined) return {};
  if (typeof raw.name !== 'string') {
    throw new Error(`identity.name must be a non-empty string (at most ${MAX_IDENTITY_NAME_CHARS} characters).`);
  }
  const name = raw.name.trim();
  if (!name || [...name].length > MAX_IDENTITY_NAME_CHARS) {
    throw new Error(`identity.name must be a non-empty string (at most ${MAX_IDENTITY_NAME_CHARS} characters).`);
  }
  return { name };
}

/** Build an offline-safe static AppRegistry (built-ins + external `appsDirectory`, zero code execution per ADR-0020). */
export function createConfigAppRegistry(appsDirectory?: string): AppRegistry {
  return new AppRegistry({
    builtins: createStaticBuiltinRegistrations(),
    ...(appsDirectory ? { appsDirectory } : {}),
  });
}

function configBaseDir(
  config: Pick<Config, 'appsDirectory' | 'appsDataDirectory'>,
  baseDir?: string,
): string {
  return baseDir ?? dirname(config.appsDirectory);
}

/**
 * Resolve the fallback directory that `gallery` inherits when its own `settings.dir` is unset
 * (`drawing.settings.dir` -> `data/drawings`). Intentionally ignores `gallery.settings.dir` so
 * removing an explicit gallery override falls back cleanly to `drawing.settings.dir` or the default.
 */
export function resolveDefaultGalleryDirectory(
  config: Pick<Config, 'apps' | 'appsDirectory' | 'appsDataDirectory'>,
  baseDir?: string,
): string {
  const drawingDir = typeof config.apps.drawing?.settings?.dir === 'string' && config.apps.drawing.settings.dir.trim()
    ? config.apps.drawing.settings.dir.trim()
    : undefined;
  return resolve(configBaseDir(config, baseDir), drawingDir ?? DEFAULT_DRAWING_DIR);
}

/** Resolve the effective drawings/gallery directory from unified `config.apps` (`gallery.settings.dir` -> `drawing.settings.dir` -> `data/drawings`). */
export function resolveDrawingsDirectory(
  config: Pick<Config, 'apps' | 'appsDirectory' | 'appsDataDirectory'>,
  baseDir?: string,
): string {
  const galleryDir = typeof config.apps.gallery?.settings?.dir === 'string' && config.apps.gallery.settings.dir.trim()
    ? config.apps.gallery.settings.dir.trim()
    : undefined;
  if (galleryDir) return resolve(configBaseDir(config, baseDir), galleryDir);
  return resolveDefaultGalleryDirectory(config, baseDir);
}

function readApps(rawApps: unknown, registry: AppRegistry, base: string): Record<string, NormalizedAppInstanceConfig> {
  if (rawApps === undefined) return {};
  if (!isPlainObject(rawApps)) {
    throw new Error('apps must be an object mapping instance IDs to app configurations.');
  }

  const normalized: Record<string, NormalizedAppInstanceConfig> = {};
  const claimedAccounts = new Map<string, string>();

  for (const [instanceId, rawEntry] of Object.entries(rawApps)) {
    const isBool = typeof rawEntry === 'boolean';
    if (!isBool && !isPlainObject(rawEntry)) {
      throw new Error(`apps.${instanceId} must be a boolean (for singletons) or a configuration object.`);
    }

    const obj: Record<string, unknown> = isBool ? { enabled: rawEntry } : rawEntry;
    for (const key of Object.keys(obj)) {
      if (!ALLOWED_APP_INSTANCE_KEYS.has(key)) {
        throw new Error(`Unknown field apps.${instanceId}.${key}.`);
      }
    }

    if (obj.app !== undefined && (typeof obj.app !== 'string' || !obj.app.trim())) {
      throw new Error(`apps.${instanceId}.app must be a non-empty app ID string.`);
    }
    if (obj.enabled !== undefined && typeof obj.enabled !== 'boolean') {
      throw new Error(`apps.${instanceId}.enabled must be a boolean.`);
    }
    if (obj.essential !== undefined && typeof obj.essential !== 'boolean') {
      throw new Error(`apps.${instanceId}.essential must be a boolean.`);
    }
    if (obj.settings !== undefined && !isPlainObject(obj.settings)) {
      throw new Error(`apps.${instanceId}.settings must be an object.`);
    }

    const appId = (obj.app as string | undefined) ?? instanceId;
    const entry = registry.get(appId);
    if (!entry) {
      const discoveryError = registry.error(appId);
      throw new Error(
        discoveryError
          ? `App "${appId}" referenced by apps.${instanceId} failed discovery: ${discoveryError}`
          : `Unknown app "${appId}" referenced by apps.${instanceId}. ${registry.missingHint(appId)}`,
      );
    }

    const traits = entry.traits;
    if (isBool && traits.multiInstance) {
      throw new Error(
        `Multi-instance app "${entry.id}" cannot use boolean shorthand; configure apps.${instanceId} as an object with "app": "${entry.id}".`,
      );
    }
    if (!isBool && traits.multiInstance && obj.app === undefined) {
      throw new Error(`Multi-instance entry apps.${instanceId} must explicitly specify "app": "${entry.id}".`);
    }
    assertValidInstanceId(instanceId, entry.id, traits.multiInstance);

    const enabled = isBool ? rawEntry : ((obj.enabled as boolean | undefined) ?? true);
    const essential = obj.essential as boolean | undefined;

    if (obj.tokenEnv !== undefined) {
      if (typeof obj.tokenEnv !== 'string' || !CREDENTIAL_ENV_PATTERN.test(obj.tokenEnv)) {
        throw new Error(`apps.${instanceId}.tokenEnv must be an environment variable name.`);
      }
    }
    // A default must not become an explicit override above a declared settings alias.
    const tokenEnv = (obj.tokenEnv as string | undefined) ?? (traits.credential ? undefined : traits.account?.defaultTokenEnv);

    let accountId: string | undefined;
    if (traits.account) {
      if (obj.accountId !== undefined) {
        accountId = validateAccountId(obj.accountId, traits.account, `apps.${instanceId}.accountId`);
      } else if (traits.account.required && enabled) {
        throw new Error(`apps.${instanceId} (${entry.id}) requires accountId for platform "${traits.account.platform}".`);
      }
    } else if (obj.accountId !== undefined) {
      throw new Error(`App "${entry.id}" does not declare an account trait; remove accountId from apps.${instanceId}.`);
    }

    if (enabled && traits.account && accountId !== undefined) {
      const key = `${traits.account.platform}:${accountId}`;
      const existing = claimedAccounts.get(key);
      if (existing) {
        throw new Error(`Duplicate platform account "${key}" configured on both "${existing}" and "${instanceId}".`);
      }
      claimedAccounts.set(key, instanceId);
    }

    if (entry.catalogError && enabled) {
      throw new Error(`Invalid catalog for app "${entry.id}": ${entry.catalogError}`);
    }

    const tools = normalizeToolPermissions(obj.tools);
    if (entry.catalog) {
      const extraOps = entry.manifest.extraOperations ? new Set(entry.manifest.extraOperations) : undefined;
      validateToolPermissions(tools, entry.catalog, extraOps);
    }

    const rawSettings = (obj.settings as Record<string, unknown> | undefined) ?? {};
    const mergedSettings = appSettings(entry.manifest, rawSettings, `apps.${instanceId}.settings`, enabled, base);
    if (enabled) {
      const { effective } = resolveAppCredential(entry.manifest, obj.tokenEnv, mergedSettings);
      requireIndependentKey(effective, entry.manifest.name ?? entry.id);
    }

    normalized[instanceId] = {
      app: entry.id,
      enabled,
      ...(essential !== undefined ? { essential } : {}),
      ...(accountId !== undefined ? { accountId } : {}),
      ...(tokenEnv !== undefined ? { tokenEnv } : {}),
      tools,
      settings: mergedSettings,
    };
  }

  return normalized;
}

/** Validate credentials and static diagnostics across all configured/enabled Apps (used by `validate` and `inspectConfig`). */
export function appCredentials(
  config: Config,
  credential: CredentialReader = environmentCredential,
  registry?: AppRegistry,
): { problems: string[]; warnings: string[] } {
  const effectiveRegistry = registry ?? createConfigAppRegistry(config.appsDirectory);
  const problems: string[] = [];
  const warnings: string[] = [];

  for (const diag of effectiveRegistry.diagnostics()) {
    warnings.push(`App discovery issue (${diag.id}): ${diag.error}`);
  }

  const configuredApps = new Map<string, NormalizedAppInstanceConfig>();
  for (const [id, entry] of Object.entries(config.apps)) {
    configuredApps.set(id, entry);
  }
  // Unconfigured singletons with defaultEnabled: true participate automatically at runtime.
  for (const regEntry of effectiveRegistry.list()) {
    if (!regEntry.traits.multiInstance && regEntry.manifest.defaultEnabled === true && !configuredApps.has(regEntry.id)) {
      configuredApps.set(regEntry.id, {
        app: regEntry.id,
        enabled: true,
        tools: { allow: '*', deny: [] },
        settings: structuredClone(regEntry.manifest.defaults ?? {}),
      });
    }
  }

  for (const [instanceId, instance] of configuredApps) {
    if (!instance.enabled) continue;
    const entry = effectiveRegistry.get(instance.app);
    if (!entry) continue;
    const { account, credential: spec } = entry.traits;
    const { effective: name, policy, missingDiagnostic } = resolveAppCredential(entry.manifest, instance.tokenEnv, instance.settings);
    const required = spec?.policy !== undefined && isCredentialRequired(policy, instance.essential ?? entry.traits.essential);
    if (!name) {
      if (required) problems.push(ui(`Configure a credential name for ${instanceId}.`, `请为 ${instanceId} 配置凭据名称。`));
      continue;
    }
    const token = credential(name);
    const missing = !token?.trim();
    // Legacy account-only Apps keep their existing warning/error split.
    if (!missing && account?.tokenFormat === 'id-token' && !/^[0-9]+:[A-Za-z0-9_-]+$/.test(token!)) {
      problems.push(ui(`Invalid credential ${name} for ${instanceId}.`, `${instanceId} 的凭据 ${name} 无效。`));
    } else if (missing) {
      const accountRequired = spec?.policy === undefined && account && !account.tokenOptional;
      const level = required || (accountRequired && account.tokenFormat) ? 'error'
        : missingDiagnostic ?? (accountRequired && account.required ? 'warning' : undefined);
      if (level) (level === 'error' ? problems : warnings).push(
        ui(`Missing credential ${name} for ${instanceId}.`, `缺少 ${instanceId} 所需的凭据 ${name}。`),
      );
    }
  }

  return { problems, warnings };
}

export function policyPath(configPath: string, raw: Record<string, unknown>, previousCredentials?: string): string | undefined {
  if (raw.systemPolicyFile === undefined) return;
  if (typeof raw.systemPolicyFile !== 'string' || !raw.systemPolicyFile.trim() || raw.systemPolicyFile.trim() !== raw.systemPolicyFile) {
    throw new Error('systemPolicyFile must be a non-empty file path without surrounding whitespace.');
  }
  const base = dirname(resolve(configPath));
  const path = resolve(base, raw.systemPolicyFile);
  const protectedFiles = [credentialPaths(configPath, raw.credentialsFile).file, resolve(base, 'credentials.json'), configPath];
  if (previousCredentials) protectedFiles.push(previousCredentials);
  if (createCredentialGuard(protectedFiles)(path)) throw new Error('systemPolicyFile must be separate from credentials and configuration.');
  const otherInputs = [raw.personaFile, raw.systemPromptFile, raw.database ?? 'data/life.sqlite']
    .filter((value): value is string => typeof value === 'string').map(value => resolve(base, value));
  if (createCredentialGuard(otherInputs)(path)) throw new Error('systemPolicyFile must be separate from persona, full template and database.');
  return path;
}

export function resolveControlSocket(base: string, socket?: string) {
  return resolve(base, socket ?? 'data/control.sock');
}

export function controlSocketProblem(path: string, platform: NodeJS.Platform = process.platform) {
  if (platform === 'win32') return;
  // sockaddr_un.sun_path also needs room for the terminating byte.
  const max = platform === 'darwin' || platform === 'freebsd' || platform === 'openbsd' || platform === 'netbsd' ? 103 : 107;
  const bytes = Buffer.byteLength(path);
  if (bytes > max) return ui(
    `The management socket path is too long (${bytes} bytes, maximum ${max}): ${path}. Set a shorter "socket" path in the configuration.`,
    `管理入口路径过长（${bytes} 字节，最多 ${max} 字节）：${path}。请在配置中将 socket 改为更短的路径。`,
  );
}

export function checkControlSocket(path: string) {
  const problem = controlSocketProblem(path);
  if (problem) throw new Error(problem);
}

export function loadConfig(path: string): Config {
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (!isPlainObject(parsed)) throw new Error('Configuration must be a JSON object.');
  const raw = parsed as Record<string, any>;

  const legacyFound = LEGACY_CONFIG_KEYS.filter(key => Object.hasOwn(raw, key));
  if (legacyFound.length > 0) {
    throw new Error(
      `Configuration contains legacy key(s) (${legacyFound.join(', ')}) and must be migrated to unified apps: stop the daemon and run apps migrate --config <path>.`,
    );
  }

  const base = dirname(resolve(path));
  const socket = resolveControlSocket(base, raw.socket);
  checkControlSocket(socket);
  if (typeof raw.personaFile !== 'string' || !raw.personaFile.trim()) {
    throw new Error('The personaFile configuration must be a non-empty file path.');
  }
  // Inspect the bundled example without ever reading an operator's private persona.
  // A copied configuration always uses its declared path, including a missing-file error.
  const bundledExample = resolve(path) === fileURLToPath(new URL('../config.example.json', import.meta.url));
  const credentialsFile = credentialPaths(path, raw.credentialsFile).file;
  const protectedFile = createCredentialGuard([credentialsFile, path]);
  const persona = readOperatorText(resolve(base, bundledExample && raw.personaFile === 'persona.md' ? 'persona.example.md' : raw.personaFile), protectedFile);

  for (const field of ['review', 'compaction'] as const) {
    if (raw[field] !== undefined && (!raw[field] || typeof raw[field] !== 'object' || Array.isArray(raw[field]))) {
      throw new Error(`${field} must be an object.`);
    }
  }
  const readModel = (value: any, modelPath: ModelPath) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${modelPath} must be a model configuration object.`);
    const model = { provider: 'openai', id: '', apiKeyEnv: 'MODEL_API_KEY', ...value } as ModelConfig;
    atModelPath(modelPath, () => validateModelConfig(model));
    return model;
  };
  const review = raw.review;
  if (review?.limits !== undefined) {
    if (!review.limits || typeof review.limits !== 'object' || Array.isArray(review.limits)) throw new Error('review.limits must be an object.');
    for (const [key, value] of Object.entries(review.limits)) {
      if (!['contextTokens', 'outputReserveTokens'].includes(key)) throw new Error(`Unknown review.limits.${key}.`);
      if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`review.limits.${key} must be a positive integer.`);
    }
  }
  if (raw.systemPromptFile !== undefined && (typeof raw.systemPromptFile !== 'string' || !raw.systemPromptFile.trim())) {
    throw new Error('systemPromptFile must be a non-empty file path when set.');
  }
  const policy = policyPath(path, raw);

  if (raw.appsDirectory !== undefined && (typeof raw.appsDirectory !== 'string' || !raw.appsDirectory.trim())) {
    throw new Error('appsDirectory must be a non-empty directory path.');
  }
  if (raw.appsDataDirectory !== undefined && (typeof raw.appsDataDirectory !== 'string' || !raw.appsDataDirectory.trim())) {
    throw new Error('appsDataDirectory must be a non-empty directory path.');
  }
  const appsDirectory = resolve(base, raw.appsDirectory ?? 'apps');
  const appsDataDirectory = resolve(base, raw.appsDataDirectory ?? 'data/apps');
  const appReloadTimeoutMs = raw.appReloadTimeoutMs ?? 120_000;
  if (!Number.isSafeInteger(appReloadTimeoutMs) || appReloadTimeoutMs < 100 || appReloadTimeoutMs > 900_000) {
    throw new Error('appReloadTimeoutMs must be between 100 and 900000.');
  }

  const registry = createConfigAppRegistry(appsDirectory);
  const apps = readApps(raw.apps, registry, base);
  const identity = readIdentity(raw.identity);

  const rawEmbeddingEnabled = raw.embedding?.enabled === true;
  const rawRerank = isPlainObject(raw.embedding?.rerank) ? raw.embedding.rerank : undefined;
  const rawRerankEnabled = rawRerank?.enabled === true;
  const defaultEmbeddingApiKeyEnv = rawEmbeddingEnabled ? 'MODEL_API_KEY' : '';
  const effectiveEmbeddingApiKeyEnv = raw.embedding?.apiKeyEnv !== undefined ? raw.embedding.apiKeyEnv : defaultEmbeddingApiKeyEnv;
  const defaultRerankApiKeyEnv =
    typeof effectiveEmbeddingApiKeyEnv === 'string' && effectiveEmbeddingApiKeyEnv
      ? effectiveEmbeddingApiKeyEnv
      : (rawEmbeddingEnabled || rawRerankEnabled ? 'MODEL_API_KEY' : '');

  const config: Config = {
    ...(identity === undefined ? {} : { identity }),
    credentialsFile,
    uiLanguage: raw.uiLanguage ?? 'en',
    timeZone: raw.timeZone ?? DEFAULT_TIME_ZONE,
    database: resolve(base, raw.database ?? 'data/life.sqlite'),
    socket,
    persona,
    ...(raw.systemPromptFile === undefined ? {} : { systemPrompt: readOperatorText(resolve(base, raw.systemPromptFile), protectedFile) }),
    ...(policy === undefined ? {} : { systemPolicy: readOperatorText(policy, protectedFile) }),
    webui: webuiSettings(raw),
    appsDirectory,
    appsDataDirectory,
    appReloadTimeoutMs,
    apps,
    policies: readPolicies(raw.policies),
    model: { provider: 'openai', id: '', apiKeyEnv: 'MODEL_API_KEY', ...raw.model },
    ...(review === undefined
      ? {}
      : {
          review: {
            ...(review.model === undefined ? {} : { model: readModel(review.model, 'review.model') }),
            ...(review.limits === undefined ? {} : { limits: review.limits }),
          },
        }),
    life: {
      enabled: true,
      allowFiction: true,
      calendarMarkers: 'default',
      minWakeMs: 60_000,
      ...raw.life,
      freeTime: {
        enabled: true,
        quietMinMs: 600_000,
        quietMaxMs: 1_200_000,
        gapMs: 3_600_000,
        perDay: 8,
        ...raw.life?.freeTime,
      },
    },
    limits: {
      batchSize: 20,
      debounceMs: 1200,
      maxDelayMs: 4000,
      ambientDelayMs: 120_000,
      maxPreemptions: 2,
      tickMs: 500,
      modelCallsPerDay: null,
      actionsPerHour: null,
      runTimeoutMs: null,
      modelIdleTimeoutMs: DEFAULT_MODEL_IDLE_TIMEOUT_MS,
      toolTimeoutMs: 300_000,
      maxTurnsPerRun: 16,
      maxImages: 4,
      maxMedia: 4,
      maxMediaBytes: 12_000_000,
      maxMediaSeconds: 300,
      maxVideoStills: 16,
      contextTokens: 262144,
      outputReserveTokens: 32768,
      contextSafetyTokens: 2048,
      ...raw.limits,
    },
    compaction: {
      strategy: 'auto',
      keepRecentTokens: 12000,
      summaryMaxTokens: 2048,
      retries: 1,
      idleRatio: 0.85,
      idleAfterMs: 30_000,
      ...raw.compaction,
      ...(raw.compaction?.model === undefined ? {} : { model: readModel(raw.compaction.model, 'compaction.model') }),
    },
    memory: {
      retentionDays: 90,
      recallLimit: 8,
      recentEvents: 30,
      reflectionEveryEvents: 100,
      reflectionMaxHours: 24,
      experienceChars: 600,
      revisitBatch: 4,
      ...raw.memory,
      fading: readMemoryFading(raw.memory?.fading),
    },
    development: {
      entryChars: 200,
      scopeChars: 2000,
      personChars: 600,
      people: 8,
      recordLines: 200,
      ...raw.development,
    },
    embedding: {
      enabled: false,
      baseUrl: '',
      model: '',
      apiKeyEnv: defaultEmbeddingApiKeyEnv,
      threshold: 0.65,
      searchThreshold: 0.55,
      limit: 3,
      timeoutMs: 15_000,
      selfNames: [],
      ...raw.embedding,
      rerank: {
        enabled: false,
        baseUrl: raw.embedding?.rerank?.baseUrl ?? raw.embedding?.baseUrl ?? '',
        model: '',
        apiKeyEnv: defaultRerankApiKeyEnv,
        timeoutMs: 2_000,
        candidates: 18,
        disableThinking: true,
        generateDescriptions: true,
        ...(rawRerank ?? {}),
      },
    },
  };

  if (!['en', 'zh'].includes(config.uiLanguage)) throw new Error('uiLanguage must be en or zh.');
  if (!isValidTimeZone(config.timeZone)) throw new Error(`Invalid timeZone "${String(config.timeZone)}": use an IANA timezone name such as Asia/Shanghai.`);
  if (!config.persona.trim()) throw new Error('The persona content in personaFile must not be empty.');
  if (config.systemPrompt !== undefined) checkSystemPrompt(config.systemPrompt);
  if (config.systemPolicy !== undefined && !config.systemPolicy.trim()) throw new Error('The policy content in systemPolicyFile must not be empty.');
  if (config.life.calendarMarkers !== undefined && !['default', 'cn', 'international', 'none'].includes(config.life.calendarMarkers)) {
    throw new Error('life.calendarMarkers must be default, cn, international, or none.');
  }

  for (const field of ['id', 'provider', 'apiKeyEnv'] as const) {
    if (typeof config.model[field] !== 'string' || !config.model[field]) throw new Error(`model.${field} must not be empty.`);
  }
  validateModelConfig(config.model);

  for (const [section, field] of coreCredentialFields) {
    const name = (config as Record<string, any>)[section]?.[field];
    if (section === 'embedding' && config.embedding.enabled !== true && name === '') continue;
    if (typeof name !== 'string' || !CREDENTIAL_ENV_PATTERN.test(name)) {
      throw new Error('Credential settings must be environment variable names.');
    }
  }

  const { modelCallsPerDay, actionsPerHour, runTimeoutMs, modelIdleTimeoutMs, toolTimeoutMs, maxTurnsPerRun, debounceMs, groupDebounceMs, groupMaxDelayMs, maxPreemptions, maxMedia, maxVideoStills, ...runLimits } = config.limits;
  for (const [key, value] of Object.entries({ modelCallsPerDay, actionsPerHour, runTimeoutMs, modelIdleTimeoutMs, toolTimeoutMs, maxTurnsPerRun })) {
    if (value !== null && (!Number.isSafeInteger(value) || value <= 0)) throw new Error(ui(
      `limits.${key} must be a positive integer or null (unlimited).`,
      `limits.${key} 请填正整数，或填 null 表示不限制。`,
    ));
  }
  if (!Number.isSafeInteger(debounceMs) || debounceMs < 0) throw new Error('debounceMs must be a non-negative integer; 0 starts thinking without waiting for quiet.');
  if (groupDebounceMs !== undefined && (!Number.isSafeInteger(groupDebounceMs) || groupDebounceMs < 0)) throw new Error('groupDebounceMs must be a non-negative integer.');
  if (groupMaxDelayMs !== undefined && (!Number.isSafeInteger(groupMaxDelayMs) || groupMaxDelayMs <= 0)) throw new Error('groupMaxDelayMs must be a positive integer.');
  if (!Number.isSafeInteger(maxPreemptions) || maxPreemptions < 0) throw new Error('maxPreemptions must be a non-negative integer; 0 turns preemption off.');
  if (!Number.isSafeInteger(maxMedia) || maxMedia < 0) throw new Error('maxMedia must be a non-negative integer; 0 leaves every voice message to be played on request.');
  if (!Number.isSafeInteger(maxVideoStills) || maxVideoStills < 0) throw new Error('maxVideoStills must be a non-negative integer; 0 shows no stills of a video to a model that takes none.');

  const { enabled: _freeTime, ...freeTime } = config.life.freeTime;
  const { revisitBatch, reflectionMaxHours, fading: _fading, ...memory } = config.memory;
  if (!Number.isSafeInteger(revisitBatch) || revisitBatch < 0) throw new Error('revisitBatch must be a non-negative integer; 0 stops going back over old memories.');
  if (!Number.isSafeInteger(reflectionMaxHours) || reflectionMaxHours < 0) throw new Error('reflectionMaxHours must be a non-negative integer; 0 disables time-based review fallback.');
  for (const values of [runLimits, memory, config.development, { minWakeMs: config.life.minWakeMs }, freeTime]) {
    for (const [key, value] of Object.entries(values)) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${key} must be a positive integer.`);
    }
  }
  if (config.limits.outputReserveTokens + config.limits.contextSafetyTokens >= config.limits.contextTokens) {
    throw new Error('The output reserve and safety margin must sum to less than contextTokens.');
  }
  for (const key of ['keepRecentTokens', 'summaryMaxTokens', 'idleAfterMs'] as const) {
    if (!Number.isSafeInteger(config.compaction[key]) || config.compaction[key] <= 0) throw new Error(`compaction.${key} must be a positive integer.`);
  }
  if (config.compaction.strategy !== 'auto' && config.compaction.strategy !== 'summary') {
    throw new Error('compaction.strategy must be auto or summary.');
  }
  if (!Number.isSafeInteger(config.compaction.retries) || config.compaction.retries < 0 || config.compaction.retries > 3) {
    throw new Error('compaction.retries must be between 0 and 3.');
  }
  if (typeof config.compaction.idleRatio !== 'number' || !(config.compaction.idleRatio > 0 && config.compaction.idleRatio <= 1)) {
    throw new Error('compaction.idleRatio must be greater than 0 and at most 1.');
  }
  if (config.compaction.contextTokens !== undefined && (!Number.isSafeInteger(config.compaction.contextTokens) || config.compaction.contextTokens <= 0)) {
    throw new Error('compaction.contextTokens must be a positive integer.');
  }
  if (!independentModelUses(config) && config.compaction.summaryMaxTokens > config.limits.outputReserveTokens) {
    throw new Error('summaryMaxTokens cannot exceed outputReserveTokens without an independent compaction budget.');
  }
  if (independentModelUses(config)) {
    const { problems } = modelReadiness(config);
    if (problems.length) throw new Error(problems.join('\n'));
  }

  for (const value of [config.life.enabled, config.life.allowFiction, config.life.freeTime.enabled, config.embedding.enabled]) {
    if (typeof value !== 'boolean') throw new Error('Switches must be boolean values.');
  }
  if (freeTime.quietMinMs > freeTime.quietMaxMs) throw new Error('life.freeTime.quietMinMs cannot exceed quietMaxMs.');

  const embedding = config.embedding;
  if (embedding.enabled) {
    requireIndependentKey(embedding.apiKeyEnv, 'embeddings');
    let url: URL | undefined;
    try { url = new URL(embedding.baseUrl); } catch { /* reported below */ }
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('embedding.baseUrl must be an HTTP/HTTPS URL without credentials, query parameters, or a fragment, such as https://api.openai.com/v1.');
    }
    if (typeof embedding.model !== 'string' || !embedding.model.trim()) throw new Error('embedding.model must not be empty.');
  }
  if (embedding.dimensions !== undefined && (!Number.isSafeInteger(embedding.dimensions) || embedding.dimensions <= 0)) {
    throw new Error('embedding.dimensions must be a positive integer.');
  }
  if (embedding.indexBatchSize !== undefined && (!Number.isSafeInteger(embedding.indexBatchSize) || embedding.indexBatchSize < 1 || embedding.indexBatchSize > 64)) {
    throw new Error('embedding.indexBatchSize must be an integer from 1 to 64.');
  }
  for (const key of ['threshold', 'searchThreshold', 'stickerThreshold'] as const) {
    if (key === 'stickerThreshold' && embedding[key] === undefined) continue;
    if (typeof embedding[key] !== 'number' || !(embedding[key] > 0 && embedding[key] < 1)) {
      throw new Error(`embedding.${key} must be between 0 and 1; calibrate it for the embedding model.`);
    }
  }
  for (const key of ['limit', 'stickerLimit'] as const) {
    const value = embedding[key];
    if (key === 'stickerLimit' && value === undefined) continue;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > 20) {
      throw new Error(`embedding.${key} must be an integer from 1 to 20.`);
    }
  }
  if (!Number.isSafeInteger(embedding.timeoutMs) || embedding.timeoutMs <= 0) {
    throw new Error('embedding.timeoutMs must be a positive integer.');
  }
  if (!Array.isArray(embedding.selfNames) || embedding.selfNames.some(name => typeof name !== 'string' || !name.trim())) {
    throw new Error('embedding.selfNames must be an array of the names people call the digital life.');
  }
  if (raw.embedding?.rerank !== undefined && !isPlainObject(raw.embedding.rerank)) {
    throw new Error('embedding.rerank must be an object.');
  }
  if (raw.embedding?.searchRerank !== undefined) {
    if (!isPlainObject(raw.embedding.searchRerank)) throw new Error('embedding.searchRerank must be an object.');
    const search = { enabled: false, api: 'flat', url: '', model: '', apiKeyEnv: '', timeoutMs: 2_000, ...raw.embedding.searchRerank };
    if (typeof search.enabled !== 'boolean') throw new Error('embedding.searchRerank.enabled must be a boolean.');
    // Accept the original names on input without rewriting the operator's file.
    const api = search.api === 'standard' ? 'flat' : search.api === 'dashscope' ? 'nested' : search.api;
    if (api !== 'flat' && api !== 'nested') {
      throw new Error('embedding.searchRerank.api must be "flat" or "nested".');
    }
    if (!Number.isSafeInteger(search.timeoutMs) || search.timeoutMs <= 0) {
      throw new Error('embedding.searchRerank.timeoutMs must be a positive integer.');
    }
    if (typeof search.url !== 'string') {
      throw new Error('embedding.searchRerank.url must be an HTTP/HTTPS URL without credentials, query parameters, or a fragment.');
    }
    if (search.enabled || search.url !== '') {
      let url: URL | undefined;
      if (search.url === search.url.trim()) {
        try { url = new URL(search.url); } catch { /* reported below */ }
      }
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('embedding.searchRerank.url must be an HTTP/HTTPS URL without credentials, query parameters, or a fragment.');
      }
    }
    if (typeof search.model !== 'string' || ((search.enabled || search.model !== '') && !search.model.trim())) {
      throw new Error('embedding.searchRerank.model must not be empty.');
    }
    if (typeof search.apiKeyEnv !== 'string' || ((search.enabled || search.apiKeyEnv !== '') && !CREDENTIAL_ENV_PATTERN.test(search.apiKeyEnv))) {
      throw new Error('embedding.searchRerank.apiKeyEnv must be an environment variable name.');
    }
    if (search.enabled) requireIndependentKey(search.apiKeyEnv, 'search reranking');
    embedding.searchRerank = { ...search, api };
  }
  const rerank = embedding.rerank!;
  for (const [key, value] of Object.entries({ enabled: rerank.enabled, disableThinking: rerank.disableThinking, generateDescriptions: rerank.generateDescriptions })) {
    if (typeof value !== 'boolean') throw new Error(`embedding.rerank.${key} must be a boolean.`);
  }
  if (rerank.thinkingFormat !== undefined && rerank.thinkingFormat !== 'enable_thinking' && rerank.thinkingFormat !== 'thinking') {
    throw new Error('embedding.rerank.thinkingFormat must be "enable_thinking" or "thinking".');
  }
  const allowedParams = rerank.allowed_openai_params;
  if (allowedParams !== undefined && (!Array.isArray(allowedParams) || allowedParams.some(name => typeof name !== 'string' || !name || /\s/.test(name)))) {
    throw new Error('embedding.rerank.allowed_openai_params must be an array of non-empty parameter names without whitespace.');
  }
  if (typeof rerank.apiKeyEnv !== 'string' || ((rerank.enabled || rerank.apiKeyEnv !== '') && !CREDENTIAL_ENV_PATTERN.test(rerank.apiKeyEnv))) {
    throw new Error('Credential settings must be environment variable names.');
  }
  if (!Number.isSafeInteger(rerank.timeoutMs) || rerank.timeoutMs <= 0) {
    throw new Error('embedding.rerank.timeoutMs must be a positive integer.');
  }
  if (!Number.isSafeInteger(rerank.candidates) || rerank.candidates < 4 || rerank.candidates > 40) {
    throw new Error('embedding.rerank.candidates must be an integer from 4 to 40.');
  }
  if (rerank.temperature !== undefined && (!Number.isFinite(rerank.temperature) || rerank.temperature < 0 || rerank.temperature > 2)) {
    throw new Error('embedding.rerank.temperature must be between 0 and 2.');
  }
  for (const key of ['maxTokens', 'descriptionMaxTokens', 'descriptionTimeoutMs'] as const) {
    const value = rerank[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
      throw new Error(`embedding.rerank.${key} must be a positive integer.`);
    }
  }
  if (rerank.enabled) {
    requireIndependentKey(rerank.apiKeyEnv, 'recall reranking');
    let url: URL | undefined;
    try { url = new URL(rerank.baseUrl); } catch { /* reported below */ }
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('embedding.rerank.baseUrl must be an HTTP/HTTPS URL without credentials, query parameters, or a fragment, such as https://api.openai.com/v1.');
    }
    if (typeof rerank.model !== 'string' || !rerank.model.trim()) {
      throw new Error('embedding.rerank.model must not be empty.');
    }
  }
  return config;
}

/** The web page's own settings, readable even when the rest of the configuration is not, so the page can still open to repair it. */
export function webuiSettings(raw: Record<string, any>): Config['webui'] {
  const webui = { host: '127.0.0.1', port: 8848, tokenEnv: 'WEBUI_TOKEN', service: null, ...raw.webui };
  if (typeof webui.host !== 'string' || !webui.host.trim()) throw new Error('webui.host must be a listening address such as 127.0.0.1.');
  if (!Number.isSafeInteger(webui.port) || webui.port <= 0 || webui.port > 65535) throw new Error('webui.port must be a port number.');
  if (typeof webui.tokenEnv !== 'string' || !CREDENTIAL_ENV_PATTERN.test(webui.tokenEnv)) throw new Error('Credential settings must be environment variable names.');
  if (webui.service !== null && (typeof webui.service !== 'string' || !/^[\w@.:-]+$/.test(webui.service))) throw new Error('webui.service must be a systemd user unit name or null.');
  return webui;
}

const policyModes = new Set<ConversationPolicyMode>(['normal', 'addressed-only', 'observe-only']);
const policyTypes = new Set<ConversationType>(['private', 'group', 'channel', 'thread']);

function isValidPolicyPattern(pattern: string): boolean {
  if (pattern === '*' || policyTypes.has(pattern as ConversationType)) return true;
  if (parseConversationRef(pattern)) return true;
  const parts = pattern.split(':');
  if (parts.length !== 4) return false;
  const [platform, account, type, id] = parts as [string, string, string, string];
  if (platform !== '*' && !/^[a-z][a-z0-9_-]*$/.test(platform)) return false;
  if (!account || (account !== '*' && account.length > 256)) return false;
  if (type !== '*' && !policyTypes.has(type as ConversationType)) return false;
  if (!id || (id !== '*' && id.length > 256)) return false;
  return true;
}

function readPolicies(raw: unknown): PoliciesConfig {
  if (raw === undefined) return { conversations: {}, ignoredActors: [] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('policies must be an object.');
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!['conversations', 'ignoredActors'].includes(key)) throw new Error(`Unknown policies.${key}.`);
  }
  const conversations: Record<string, ConversationPolicy> = {};
  if (obj.conversations !== undefined) {
    if (!obj.conversations || typeof obj.conversations !== 'object' || Array.isArray(obj.conversations)) throw new Error('policies.conversations must be an object.');
    for (const [pattern, entry] of Object.entries(obj.conversations as Record<string, unknown>)) {
      if (!isValidPolicyPattern(pattern)) throw new Error(`Invalid policies.conversations key "${pattern}": use a canonical conversation ref, a 4-part wildcard pattern (e.g. qq:900:group:*), a conversation type (group|private|channel|thread), or *.`);
      let mode: unknown;
      if (typeof entry === 'string') mode = entry;
      else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const entryKeys = Object.keys(entry);
        if (entryKeys.some(k => k !== 'mode')) throw new Error(`Unknown field in policies.conversations["${pattern}"].`);
        mode = (entry as Record<string, unknown>).mode;
      } else throw new Error(`policies.conversations["${pattern}"] must be a mode string or { mode }.`);
      if (typeof mode !== 'string' || !policyModes.has(mode as ConversationPolicyMode)) throw new Error(`policies.conversations["${pattern}"].mode must be normal, addressed-only, or observe-only.`);
      conversations[pattern] = { mode: mode as ConversationPolicyMode };
    }
  }
  const ignoredActors: string[] = [];
  if (obj.ignoredActors !== undefined) {
    if (!Array.isArray(obj.ignoredActors)) throw new Error('policies.ignoredActors must be an array of canonical person references.');
    const seen = new Set<string>();
    for (const actor of obj.ignoredActors) {
      if (typeof actor !== 'string' || !parsePersonRef(actor)) throw new Error(`Invalid policies.ignoredActors entry "${String(actor)}": use a canonical person reference such as qq:user:12345.`);
      if (!seen.has(actor)) { seen.add(actor); ignoredActors.push(actor); }
    }
  }
  return { conversations, ignoredActors };
}
