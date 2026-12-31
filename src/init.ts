import { vaultKeyFile } from './vault-key-file.js';
import { readHeader } from './vault.js';
import { credentialPaths } from './credentials.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validInstanceId } from './app-manifest.js';
import { installAppPackage } from './app-pkg.js';
import type { AppRegistry } from './app-registry.js';
import { createConfigAppRegistry, loadConfig } from './config.js';
import { errorText } from './domain.js';
import { publishNewFile, setPrivateMode } from './platform-io.js';
import { ConflictError, OperatorFiles, hash } from './webui/files.js';

export const DEFAULT_LOCAL_CHAT_APP_ID = 'local-chat';
export const DEFAULT_LOCAL_CHAT_INSTANCE_ID = 'local_main';
export const DEFAULT_LOCAL_CHAT_ACCOUNT_ID = 'default';
export const DEFAULT_MODEL_PLACEHOLDER = 'REPLACE_WITH_A_VISION_MODEL_FROM_MODELS_COMMAND';

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_ZH_IDENTITY_NAME = '秋月';

export type InitLanguage = 'en' | 'zh';

export interface LocalChatInstanceSummary {
  readonly instanceId: string;
  readonly enabled: boolean;
  readonly accountId: string | null;
  readonly defaultRoom: string;
  readonly defaultSenderName: string;
}

export type LocalChatInstallFn = (
  source: string,
  options: { appsDir: string; repoRoot: string },
) => Promise<unknown>;

export interface InitOptions {
  readonly configPath: string;
  readonly lang?: InitLanguage;
  readonly name?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly installLocalChat?: boolean;
  readonly force?: boolean;
  readonly repoRoot?: string;
  readonly installApp?: LocalChatInstallFn;
}

export interface InitLocalChatResult {
  readonly requested: boolean;
  readonly installed: boolean;
  readonly installedNow: boolean;
  readonly configured: boolean;
  readonly enabled: boolean;
  readonly instanceId: string | null;
}

export interface InitResult {
  readonly configPath: string;
  readonly personaPath: string;
  /** Only a newly created starter can be replaced by a first-run draft without reading an existing file. */
  readonly createdPersonaHash?: string;
  readonly credentialsPath: string;
  readonly appsDir: string;
  readonly lang: InitLanguage;
  readonly created: string[];
  readonly skipped: string[];
  readonly overwritten: string[];
  readonly credentialsPreserved: boolean;
  readonly localChat: InitLocalChatResult;
  readonly modelConfigured: boolean;
  readonly nextSteps: string[];
}

export interface EnsureLocalChatOptions {
  readonly configPath: string;
  readonly repoRoot?: string;
  readonly installApp?: LocalChatInstallFn;
  readonly hash?: string;
}

export interface EnsureLocalChatResult {
  readonly installed: boolean;
  readonly installedNow: boolean;
  readonly changed: boolean;
  readonly instanceId: string;
  readonly accountId: string;
  readonly defaultRoom: string;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when a configured model ID is missing or still carries an example placeholder prefix. */
export function isPlaceholderModelId(id: unknown): boolean {
  if (typeof id !== 'string') return true;
  const trimmed = id.trim();
  return !trimmed || trimmed.startsWith('REPLACE_WITH_');
}

function writeStarterFile(path: string, content: string, overwrite = false): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
    setPrivateMode(temp, 0o600);
    // Publish a complete file without replacing one created by another initializer.
    publishNewFile(temp, path, overwrite);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new ConflictError(`A file was created during initialization: ${path}. Reload before retrying.`);
    }
    throw error;
  } finally {
    rmSync(temp, { force: true });
  }
}

function readTemplate(repoRoot: string, filename: string): string {
  const path = join(repoRoot, filename);
  if (!existsSync(path)) {
    throw new Error(`Starter template not found: ${path}`);
  }
  return readFileSync(path, 'utf8');
}

function resolveAppsDirectory(baseDir: string, raw: Record<string, unknown>): string {
  const value = typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim()
    ? raw.appsDirectory.trim()
    : 'apps';
  return resolve(baseDir, value);
}

function defaultLocalChatSettings(registry?: AppRegistry): { defaultRoom: string; defaultSenderName: string } {
  const defaults = registry?.get(DEFAULT_LOCAL_CHAT_APP_ID)?.manifest.defaults;
  const defaultRoom = isPlainObject(defaults) && typeof defaults.defaultRoom === 'string' && defaults.defaultRoom.trim()
    ? defaults.defaultRoom.trim()
    : 'main';
  const defaultSenderName = isPlainObject(defaults) && typeof defaults.defaultSenderName === 'string'
    ? defaults.defaultSenderName
    : '';
  return { defaultRoom, defaultSenderName };
}

/** Statically summarize all configured `local-chat` instances from a raw `config.apps` map (ADR-0020). */
export function summarizeLocalChatInstances(
  rawApps: unknown,
  registry?: AppRegistry,
): LocalChatInstanceSummary[] {
  if (!isPlainObject(rawApps)) return [];
  const multiInstance = registry?.get(DEFAULT_LOCAL_CHAT_APP_ID)?.traits.multiInstance ?? true;
  const defaults = defaultLocalChatSettings(registry);
  const result: LocalChatInstanceSummary[] = [];
  for (const [instanceId, rawEntry] of Object.entries(rawApps)) {
    if (typeof rawEntry === 'boolean') {
      if (multiInstance || instanceId !== DEFAULT_LOCAL_CHAT_APP_ID) continue;
      result.push({
        instanceId,
        enabled: rawEntry,
        accountId: null,
        defaultRoom: defaults.defaultRoom,
        defaultSenderName: defaults.defaultSenderName,
      });
      continue;
    }
    if (!isPlainObject(rawEntry)) continue;
    const appId = typeof rawEntry.app === 'string' && rawEntry.app.trim()
      ? rawEntry.app.trim()
      : instanceId;
    if (appId !== DEFAULT_LOCAL_CHAT_APP_ID) continue;
    if (!validInstanceId(instanceId, DEFAULT_LOCAL_CHAT_APP_ID, multiInstance)) continue;
    const enabled = typeof rawEntry.enabled === 'boolean' ? rawEntry.enabled : true;
    const accountId = typeof rawEntry.accountId === 'string' && rawEntry.accountId.trim()
      ? rawEntry.accountId.trim()
      : null;
    const settings = isPlainObject(rawEntry.settings) ? rawEntry.settings : {};
    const defaultRoom = typeof settings.defaultRoom === 'string' && settings.defaultRoom.trim()
      ? settings.defaultRoom.trim()
      : defaults.defaultRoom;
    const defaultSenderName = typeof settings.defaultSenderName === 'string'
      ? settings.defaultSenderName
      : defaults.defaultSenderName;
    result.push({ instanceId, enabled, accountId, defaultRoom, defaultSenderName });
  }
  return result;
}

function buildDefaultLocalChatEntry(accountId = DEFAULT_LOCAL_CHAT_ACCOUNT_ID): Record<string, unknown> {
  return {
    app: DEFAULT_LOCAL_CHAT_APP_ID,
    enabled: true,
    accountId,
    tools: { allow: '*', deny: [] },
  };
}

function pickLocalChatInstanceId(rawApps: Record<string, unknown>): string {
  if (validInstanceId(DEFAULT_LOCAL_CHAT_INSTANCE_ID, DEFAULT_LOCAL_CHAT_APP_ID, true) && !Object.hasOwn(rawApps, DEFAULT_LOCAL_CHAT_INSTANCE_ID)) {
    return DEFAULT_LOCAL_CHAT_INSTANCE_ID;
  }
  for (let i = 2; i < 100; i++) {
    const candidate = `${DEFAULT_LOCAL_CHAT_INSTANCE_ID}_${i}`;
    if (validInstanceId(candidate, DEFAULT_LOCAL_CHAT_APP_ID, true) && !Object.hasOwn(rawApps, candidate)) {
      return candidate;
    }
  }
  throw new Error('Could not find an unused instance ID for local-chat.');
}

async function ensureLocalChatInstalled(
  appsDir: string,
  repoRoot: string,
  installApp: LocalChatInstallFn,
): Promise<{ installedNow: boolean; registry: AppRegistry }> {
  const before = createConfigAppRegistry(appsDir);
  if (before.get(DEFAULT_LOCAL_CHAT_APP_ID)) {
    return { installedNow: false, registry: before };
  }
  const discoveryError = before.error(DEFAULT_LOCAL_CHAT_APP_ID);
  if (discoveryError) {
    throw new Error(
      `Existing local-chat package in ${join(appsDir, DEFAULT_LOCAL_CHAT_APP_ID)} is invalid: ${discoveryError}`,
    );
  }
  await installApp(DEFAULT_LOCAL_CHAT_APP_ID, { appsDir, repoRoot });
  const after = createConfigAppRegistry(appsDir);
  if (!after.get(DEFAULT_LOCAL_CHAT_APP_ID)) {
    throw new Error(
      after.error(DEFAULT_LOCAL_CHAT_APP_ID)
        ?? `local-chat was not found in ${appsDir} after installation.`,
    );
  }
  return { installedNow: true, registry: after };
}

function validateOptionalText(value: string | undefined, label: string, maxCodePoints = 200): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${label} cannot be blank.`);
  if (/[\0\r\n]/.test(trimmed)) throw new Error(`${label} cannot contain control or newline characters.`);
  if ([...trimmed].length > maxCodePoints) throw new Error(`${label} must be at most ${maxCodePoints} characters.`);
  return trimmed;
}

/**
 * Initialize starter `config.json`, `persona.md`, `credentials.json` (mode `0600`), and optionally
 * install + enable `local-chat` without requiring any external chat platform credentials.
 *
 * Idempotent by default: existing files are skipped rather than overwritten. Even with `force: true`,
 * an existing `credentials.json` is preserved so stored API keys cannot be wiped accidentally.
 */
export async function initializeInstallation(options: InitOptions): Promise<InitResult> {
  const lang: InitLanguage = options.lang ?? 'en';
  if (lang !== 'en' && lang !== 'zh') {
    throw new Error(`Unsupported language "${String(options.lang)}". Use "en" or "zh".`);
  }
  const name = validateOptionalText(options.name, '--name', 80);
  const provider = validateOptionalText(options.provider, '--provider', 120);
  const model = validateOptionalText(options.model, '--model', 200);
  const installLocalChat = options.installLocalChat !== false;
  const force = options.force === true;
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const installApp: LocalChatInstallFn = options.installApp ?? ((source, opts) => installAppPackage(source, opts));

  const configPath = resolve(options.configPath);
  const baseDir = dirname(configPath);

  const templateConfigText = readTemplate(repoRoot, 'config.example.json');
  const templateConfig = JSON.parse(templateConfigText) as Record<string, any>;
  if (!isPlainObject(templateConfig)) {
    throw new Error('config.example.json must contain a JSON object.');
  }
  const personaTemplateFile = lang === 'zh' ? 'persona.example.zh.md' : 'persona.example.md';
  const personaTemplateText = readTemplate(repoRoot, personaTemplateFile);
  const credentialsTemplateText = readTemplate(repoRoot, 'credentials.example.json');

  const configExists = existsSync(configPath);
  const writeConfig = !configExists || force;

  let existingRaw: Record<string, any> | undefined;
  if (configExists && !force) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
      if (!isPlainObject(parsed)) throw new Error('must be a JSON object');
      existingRaw = parsed;
    } catch (error) {
      throw new Error(
        `Existing configuration ${configPath} is not valid JSON (${errorText(error)}). Repair it or pass --force to replace it.`,
      );
    }
  }

  const effectiveSource = existingRaw ?? templateConfig;
  const personaFile = typeof effectiveSource.personaFile === 'string' && effectiveSource.personaFile.trim()
    ? effectiveSource.personaFile.trim()
    : 'persona.md';
  const credentialsFile = typeof effectiveSource.credentialsFile === 'string' && effectiveSource.credentialsFile.trim()
    ? effectiveSource.credentialsFile.trim()
    : 'credentials.json';
  const personaPath = resolve(baseDir, personaFile);
  const credentialsPath = credentialPaths(configPath, credentialsFile).file;
  const encrypted = readHeader(credentialsPath);
  if (encrypted && (!existsSync(credentialsPath) || encrypted.primary !== basename(credentialsPath))) {
    throw new Error('Restore the encrypted credential file before initialization.');
  }
  const appsDir = resolveAppsDirectory(baseDir, effectiveSource);

  // Install local-chat before writing a new config.json so a failed install never leaves a broken config.
  let localChatInstalledNow = false;
  let registry: AppRegistry;
  if (installLocalChat) {
    try {
      const ensured = await ensureLocalChatInstalled(appsDir, repoRoot, installApp);
      localChatInstalledNow = ensured.installedNow;
      registry = ensured.registry;
    } catch (error) {
      throw new Error(
        `Failed to install local-chat into ${appsDir}: ${errorText(error)}. Fix the issue and retry, or pass --no-local-chat.`,
      );
    }
  } else {
    registry = createConfigAppRegistry(appsDir);
  }
  const localChatInstalled = Boolean(registry.get(DEFAULT_LOCAL_CHAT_APP_ID));

  let nextConfig: Record<string, any> | undefined;
  if (writeConfig) {
    nextConfig = structuredClone(templateConfig);
    nextConfig.uiLanguage = lang;
    const nextIdentity = isPlainObject(nextConfig.identity) ? { ...nextConfig.identity } : {};
    if (name !== undefined) {
      nextIdentity.name = name;
    } else if (lang === 'zh' && nextIdentity.name === 'Qiuyue') {
      nextIdentity.name = DEFAULT_ZH_IDENTITY_NAME;
    }
    nextConfig.identity = nextIdentity;
    const nextModel = isPlainObject(nextConfig.model) ? { ...nextConfig.model } : {};
    if (provider !== undefined) nextModel.provider = provider;
    if (model !== undefined) nextModel.id = model;
    nextConfig.model = nextModel;

    const nextApps = isPlainObject(nextConfig.apps) ? { ...nextConfig.apps } : {};
    if (installLocalChat && localChatInstalled && !Object.hasOwn(nextApps, DEFAULT_LOCAL_CHAT_INSTANCE_ID)) {
      nextApps[DEFAULT_LOCAL_CHAT_INSTANCE_ID] = buildDefaultLocalChatEntry();
    }
    nextConfig.apps = nextApps;
  }

  const created: string[] = [];
  const skipped: string[] = [];
  const overwritten: string[] = [];

  if (!configExists && existsSync(configPath)) {
    throw new ConflictError(`Configuration created during initialization: ${configPath}. Reload before retrying.`);
  }
  const personaExists = existsSync(personaPath);
  if (!personaExists || force) {
    writeStarterFile(personaPath, personaTemplateText, personaExists && force);
    (personaExists ? overwritten : created).push(personaPath);
  } else {
    skipped.push(personaPath);
  }

  const credentialsExists = existsSync(credentialsPath);
  let credentialsPreserved = false;
  if (!credentialsExists) {
    writeStarterFile(credentialsPath, credentialsTemplateText);
    created.push(credentialsPath);
  } else {
    credentialsPreserved = true;
    skipped.push(credentialsPath);
  }

  if (writeConfig && nextConfig) {
    writeStarterFile(configPath, JSON.stringify(nextConfig, null, 2) + '\n', configExists && force);
    (configExists ? overwritten : created).push(configPath);
  } else {
    skipped.push(configPath);
  }

  // Validate the freshly written starter config immediately (without requiring real API keys yet).
  if (writeConfig) {
    loadConfig(configPath);
  }

  const finalRaw = nextConfig ?? existingRaw ?? templateConfig;
  const localChatInstances = summarizeLocalChatInstances(finalRaw.apps, registry);
  const activeInstance = localChatInstances.find(inst => inst.enabled) ?? localChatInstances[0] ?? null;
  const modelConfigured = !isPlaceholderModelId(finalRaw.model?.id);
  const apiKeyEnv = typeof finalRaw.model?.apiKeyEnv === 'string' && finalRaw.model.apiKeyEnv.trim()
    ? finalRaw.model.apiKeyEnv.trim()
    : 'MODEL_API_KEY';

  const msg = (en: string, zh: string) => (lang === 'zh' ? zh : en);
  const nextSteps: string[] = [];
  if (!modelConfigured) {
    nextSteps.push(msg(
      `Set model.provider and model.id in ${configPath} (or open WebUI -> Models & keys; run "npm run dev -- models <provider>" to list models).`,
      `在 ${configPath} 中填写 model.provider 与 model.id（或打开 WebUI「模型与凭据」设置；可运行 "npm run dev -- models <provider>" 查看模型列表）。`,
    ));
  }
  nextSteps.push(encrypted || vaultKeyFile() !== undefined ? msg(
    `Save ${apiKeyEnv} through Models & keys in WebUI.`,
    `在 WebUI「模型与凭据」中保存 ${apiKeyEnv}。`,
  ) : msg(
    `Add ${apiKeyEnv} in ${credentialsPath} (or in WebUI -> Models & keys).`,
    `在 ${credentialsPath} 中填入 ${apiKeyEnv}（或在 WebUI「模型与凭据」中保存）。`,
  ));
  if (!activeInstance?.enabled) {
    nextSteps.push(msg(
      'Install and enable a chat app (e.g. "npm run app:install -- local-chat" or WebUI -> Apps) to start chatting.',
      '安装并启用一个聊天应用（例如 "npm run app:install -- local-chat" 或在 WebUI「应用与账号」中添加）后即可开始对话。',
    ));
  }
  nextSteps.push(msg(
    `Run "npm run dev -- validate --config ${configPath}" to verify readiness, then "npm run build && npm start -- run --config ${configPath}".`,
    `运行 "npm run dev -- validate --config ${configPath}" 检查就绪状态，然后执行 "npm run build && npm start -- run --config ${configPath}" 启动。`,
  ));
  nextSteps.push(msg(
    `In a second terminal, start "npm start -- webui --config ${configPath}" and open Local Chat from Overview.`,
    `另开一个终端运行 "npm start -- webui --config ${configPath}"，在「状态总览」中直接打开本地对话。`,
  ));

  return {
    configPath,
    personaPath,
    ...(!personaExists ? { createdPersonaHash: hash(personaTemplateText) } : {}),
    credentialsPath,
    appsDir,
    lang,
    created,
    skipped,
    overwritten,
    credentialsPreserved,
    localChat: {
      requested: installLocalChat,
      installed: localChatInstalled,
      installedNow: localChatInstalledNow,
      configured: localChatInstances.length > 0,
      enabled: Boolean(activeInstance?.enabled),
      instanceId: activeInstance?.instanceId ?? null,
    },
    modelConfigured,
    nextSteps,
  };
}

/**
 * Install `local-chat` if missing (without executing external app code; ADR-0020) and ensure at least
 * one `local-chat` instance is configured and enabled in `config.json`.
 */
export async function ensureLocalChatSetup(options: EnsureLocalChatOptions): Promise<EnsureLocalChatResult> {
  const configPath = resolve(options.configPath);
  const files = new OperatorFiles(configPath);
  if (!existsSync(configPath)) {
    throw new Error('config.json does not exist yet. Initialize starter files first.');
  }
  const text = files.configText();
  const baseHash = hash(text);
  if (options.hash !== undefined && options.hash !== baseHash) {
    throw new ConflictError('Configuration changed since the page loaded. Reload before enabling local-chat.');
  }
  const raw = files.raw(text);
  const appsDir = resolveAppsDirectory(dirname(configPath), raw);
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const installApp: LocalChatInstallFn = options.installApp ?? ((source, opts) => installAppPackage(source, opts));

  const { installedNow, registry } = await ensureLocalChatInstalled(appsDir, repoRoot, installApp);
  const multiInstance = registry.get(DEFAULT_LOCAL_CHAT_APP_ID)?.traits.multiInstance ?? true;
  const currentApps: Record<string, unknown> = isPlainObject(raw.apps) ? { ...raw.apps } : {};
  const existingInstances = summarizeLocalChatInstances(currentApps, registry);

  const alreadyEnabled = existingInstances.find(inst => inst.enabled);
  if (alreadyEnabled) {
    files.guardConfig(baseHash);
    return {
      installed: true,
      installedNow,
      changed: false,
      instanceId: alreadyEnabled.instanceId,
      accountId: alreadyEnabled.accountId ?? DEFAULT_LOCAL_CHAT_ACCOUNT_ID,
      defaultRoom: alreadyEnabled.defaultRoom,
    };
  }

  let targetId: string;
  let targetAccountId = DEFAULT_LOCAL_CHAT_ACCOUNT_ID;
  let targetRoom = defaultLocalChatSettings(registry).defaultRoom;
  const disabled = existingInstances[0];
  if (disabled) {
    targetId = disabled.instanceId;
    const prev = currentApps[targetId];
    targetAccountId = disabled.accountId ?? DEFAULT_LOCAL_CHAT_ACCOUNT_ID;
    targetRoom = disabled.defaultRoom;
    currentApps[targetId] = isPlainObject(prev)
      ? { ...prev, app: DEFAULT_LOCAL_CHAT_APP_ID, enabled: true, accountId: targetAccountId }
      : buildDefaultLocalChatEntry(targetAccountId);
  } else {
    if (multiInstance && typeof currentApps[DEFAULT_LOCAL_CHAT_APP_ID] === 'boolean') {
      delete currentApps[DEFAULT_LOCAL_CHAT_APP_ID];
    }
    targetId = pickLocalChatInstanceId(currentApps);
    currentApps[targetId] = buildDefaultLocalChatEntry(targetAccountId);
  }

  files.saveConfig({ ...raw, apps: currentApps }, baseHash);
  return {
    installed: true,
    installedNow,
    changed: true,
    instanceId: targetId,
    accountId: targetAccountId,
    defaultRoom: targetRoom,
  };
}
