import { isDeepStrictEqual } from 'node:util';
import { DEEPSEEK, DeepSeekError, confirmedDeepSeekReader, signIn } from '../deepseek-store.js';
import { deepSeekBalance } from '../deepseek-http.js';
import { DeepSeekLogins, loopbackOrigin } from '../oauth-deepseek.js';
import { CHATGPT, credentialReady, logout, oauthFile, oauthStatus } from '../oauth-store.js';
import { OpenAILogins, resumeVerification } from '../oauth-openai.js';
import { QqOnboarding, type QqCommitResult } from './qq-onboarding.js';
import { diagnoseBot, sendBotTest } from './bot-diagnostics.js';
import { oauthProfile, CredentialConflictError, Credentials, appCredentialReferences, coreCredentialFields, createRedactionSecretSource, explicitAppCredentialNames, redactKnownValues } from '../credentials.js';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { sameConfigPath, setPrivateMode } from '../platform-io.js';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { checkControlSocket, controlSocketProblem, createConfigAppRegistry, loadConfig, residentDisplayName, webuiSettings, type Config } from '../config.js';
import { modelBudget, modelReadiness, modelUse, resolveModel } from '../model.js';
import { LOCAL_NO_AUTH, localModelBaseUrl } from '../model-config.js';
import { probeModel } from '../probe.js';
import { builtinEvalCases, builtinReviewEvalCases, evalModel } from '../eval.js';
import { assertIdleEndpoint, ControlProfileError } from '../control-connection.js';
import { actionPage, callControl, daemonStatus, type ControlRequest } from '../control.js';
import { checkDatabaseDaemonLease, daemonLeaseHeld } from '../store.js';
import { databaseGuard, RESTORE_LOCK_SUFFIX, RestoreUnavailable } from '../store/database-lock.js';
import { readQuarantinedEvents, actionResolutionConflict, redactActionRecord, redactActionText, redactStatusActions, validateActionResolution } from '../store/conversations.js';
import { canonicalLinkPair } from '../store/person-links.js';
import { readSetting } from '../store/queries.js';
import { errorText } from '../domain.js';
import type { ActivityPrompt } from '../app-host.js';
import { appInstanceBinding, type AppManagerStatus, type AppReloadResult } from '../app-manager.js';
import type { HealthAppsReport } from '../health.js';
import type { KernelTaskNextWake, KernelTaskSnapshot, KernelTaskTarget } from '../runtime.js';
import {
  CREDENTIAL_ENV_PATTERN,
  MANAGE_COMMAND_PATTERN,
  VIEW_ID_PATTERN,
  VIEW_MANAGE_COMMAND_PATTERN,
  assertValidInstanceId,
  formatAppToolName,
  manifestCredentialFields,
  normalizeToolPermissions,
  permitsCatalogOperation,
  validAppId,
  type ResolvedAppTraits,
} from '../app-manifest.js';
import type { AppRegistryEntry } from '../app-registry.js';
import { BUILTIN_APP_IDS } from '../apps/index.js';
import { appCredentialPolicy, credentialTarget, requiresCredentialToEnable } from './public/credential-target.js';
import type { DeferredTool } from '../prompts.js';
import { itemizeSystemPrompt, maskInlineData } from '../prompt-itemization.js';
import { createCredentialGuard, assertNotCredentialDocument, readOperatorText } from '../credential-guard.js';
import { SnapshotProcess } from './snapshot-process.js';
import { ChronicleProcess, type ChronicleRead } from './chronicle-process.js';
import type { SnapshotRequest } from './snapshot-worker.js';
import { decodeCardBase64, MAX_CARD_BYTES } from '../persona-card-container.js';
import { exportPersonaPack, importPersonaCard } from '../persona-card.js';
import { personaCardPng } from '../persona-card-png.js';
import { decodePortrait, portraitPreview } from './persona-avatar.js';
import { loadStarterPersonas } from '../starter-personas.js';
import {
  DEFAULT_LOCAL_CHAT_APP_ID,
  ensureLocalChatSetup,
  initializeInstallation,
  isPlaceholderModelId,
  summarizeLocalChatInstances,
} from '../init.js';
import {
  computeAppIntegrity,
  installAppPackage,
  listAvailableBuiltinPackages,
  listInstalledPackages,
  removeAppPackage,
  readAppsLockfile,
  type AppLockEntry,
  type InstalledAppPackageInfo,
} from '../app-pkg.js';
import { ui } from '../ui-language.js';
import { LiveMirror, ManagedDaemon, ServiceJobs, alive, busyReasons, changedSince, processStartedAt, serviceCommand, serviceState } from './daemon.js';
import {
  DesktopSettingsStore,
  ReleaseUpdateChecker,
  buildChildProxyEnv,
  compareSemver,
  isSemver,
  createDesktopRuntimeMeta,
  desktopProxyController,
  detectFfmpegCached,
  resolveEffectiveProxyUrl,
  sanitizeDesktopSettings,
  sanitizeProxyUrlForDisplay,
  type DesktopRuntimeMeta,
  type DesktopSettings,
} from './desktop.js';
import { ConflictError, OperatorFiles, hash, historyKinds, type HistoryKind } from './files.js';
import {
  SnapshotPathError,
  backupsDirectoryForConfig,
  isSafeSnapshotId,
  resolveSafeSnapshotDir,
} from './fs-guards.js';
import { inspectConfig } from './inspect.js';
import { ProviderProfiles, allowsSetupEnvironment, catalog, localProbes, remoteModelList, setupEnvironmentKeys, testEmbedding, testModel, type ModelTarget, type ProviderProfile } from './providers.js';
import { diagnoseError, diagnosticBundle, safeDetail, safeTraceData } from './diagnostics.js';
import { lookupPricing } from './pricing-lookup.js';
import { LifeReader, type AnalyticsWindow, type ChronicleConfig } from './reader.js';
import {
  ConversationNotFoundError,
  RevisionMismatchError,
  listConversationsReadOnly,
  readAutonomousLifeFeed,
  readConversationMessagesReadOnly,
} from './conversations-life.js';
import { EvalHistoryStore, PricingStore, ReplayDraftStore, toReplayCases } from './workbench.js';
import { loginPage } from './login.js';
import { StaticAssets } from './static.js';
import { lifeActivity, lifePhase, primaryChat } from './life/preview.js';
import { welcomeState } from './life/cards.js';
import { DEFAULT_TIME_ZONE } from '../record-format.js';
import { connectPage, LifeAccess, lifeAsset, lifeCookie, lifeMediaPath, lifetime, limitedHistory, type LifeSession } from './life/access.js';
import { drawingIdPattern, validateDrawingPatch, validateDrawingQuery, type DrawingQuery } from '../apps/gallery/store.js';
import {
  BinaryMedia,
  INSTANCE_PATH_ID_RE,
  LOCAL_VOICE_REF_RE,
  UnsafeMediaDirectoryError,
  findAudioMediaView,
  hasAuthorizedLocalChatVoiceRef,
  isLegacyVoiceCompatApp,
  isValidAppMediaId,
  localMediaDirectory,
  readLegacyLocalChatVoiceFallback,
  readLegacyVoiceCompatClip,
  readLocalMedia,
  readVerifiedAppAudio,
} from './app-media.js';

const publicDir = resolve(fileURLToPath(new URL('./public/', import.meta.url)));
const modulesDir = resolve(fileURLToPath(new URL('../../node_modules/', import.meta.url)));
const vendored = new Set(['preact', 'htm', 'markdown-it']);
const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webp': 'image/webp' };
const cookie = 'qiuyue_webui';
// These contain presentation only. Management modules and every API still require authentication.
const loginAssets = new Set(['/app/style.css', '/app/favicon.svg', '/app/login.js', '/app/theme.js']);

// All other APIs can consult the profile, including ostensibly read-only
// exports and previews submitted as POSTs. Card import only decodes an upload.
const profileIndependent = new Set([
  'POST /api/desktop/shutdown', 'GET /api/desktop/info', 'GET /api/desktop/updates',
  'GET /api/setup/local-probes', 'GET /api/catalog', 'GET /api/eval/cases',
  'GET /api/persona/starters', 'POST /api/persona/import-card', 'POST /api/life/logout',
]);

/** Percent-decoding that answers a malformed sequence with nothing, which its caller refuses, rather than with an exception that becomes a 500. */
const decoded = (value: string) => { try { return decodeURIComponent(value); } catch { return undefined; } };
class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly details?: Record<string, unknown>) { super(message); }
}

function errorStatus(error: unknown) {
  if (error instanceof RestoreUnavailable) return 503;
  return error instanceof HttpError || error instanceof DeepSeekError ? error.status : error instanceof ConflictError || error instanceof CredentialConflictError || error instanceof ControlProfileError ? 409 : 400;
}

const REOPEN_MESSAGE = 'Profile paths changed. Close and reopen WebUI before continuing. / 数据路径已变化，请关闭并重新启动管理页进程。';
function contextWindow(config?: Config) {
  if (!config) return null;
  const { contextTokens, outputReserveTokens, contextSafetyTokens } = config.limits;
  try { return modelBudget(resolveModel(config.model), contextTokens, outputReserveTokens, contextSafetyTokens).window; }
  catch { return contextTokens; } // The page also works while the operator is still choosing a model.
}
function chronicleOptions(url: URL) {
  const flag = (name: string, fallback: boolean) => {
    const value = url.searchParams.get(name);
    if (value === null) return fallback;
    if (value !== 'true' && value !== 'false') throw new HttpError(400, `Invalid ${name}.`);
    return value === 'true';
  };
  return {
    day: url.searchParams.get('day') ?? undefined,
    includeSocial: flag('includeSocial', true),
    includeFiction: flag('includeFiction', true),
    anonymize: flag('anonymize', true),
    includeImages: flag('includeImages', false),
  };
}
type Handler = (request: { origin?: string; port?: number; url: URL; body: any; params: string[]; session?: LifeSession; obsolete?: () => boolean }) => unknown | Promise<unknown>;
type Paths = { database: string; socket: string; log: string };

function requireLocalSetup(request: IncomingMessage) {
  const peer = request.socket.remoteAddress?.replace(/^::ffff:/, '');
  const host = request.headers.host;
  const origin = request.headers.origin;
  if (!(peer === '::1' || peer?.startsWith('127.'))
    || !host || !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)
    || (origin !== undefined && origin !== 'http://' + host)
    || ['cross-site', 'same-site'].includes(request.headers['sec-fetch-site'] ?? '')) {
    throw new HttpError(403, 'Local operator access required.');
  }
}

function send(response: ServerResponse, status: number, body: string | Buffer, type = 'application/json; charset=utf-8', headers: Record<string, string> = {}) {
  response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', ...headers });
  response.end(body);
}
function readBody(request: IncomingMessage, limit = 2_000_000): Promise<any> {
  return new Promise((done, fail) => {
    const chunks: Buffer[] = []; let size = 0;
    // Discard overflow without destroying the connection before the 413 response is sent.
    request.on('data', (chunk: Buffer) => {
      if (size > limit) return;
      size += chunk.length;
      if (size > limit) { chunks.length = 0; fail(new HttpError(413, 'The request is too large.')); }
      else chunks.push(chunk);
    });
    request.on('end', () => {
      if (size > limit) return;
      try { done(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { fail(new HttpError(400, 'The request body must be JSON.')); }
    });
    request.on('error', fail);
  });
}
/** The last lines of a log that may be large, read from its end. */
function tail(path: string, lines: number, bytes = 256_000) {
  if (!existsSync(path)) return '';
  const size = statSync(path).size; const length = Math.min(size, bytes);
  const buffer = Buffer.alloc(length); const fd = openSync(path, 'r');
  try { readSync(fd, buffer, 0, length, size - length); } finally { closeSync(fd); }
  return buffer.toString('utf8').split('\n').slice(-lines - 1).join('\n');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const MAX_APP_READ_LIMIT = 65_536;
const KERNEL_TASK_TARGETS = new Set<KernelTaskTarget>(['thought', 'review', 'compaction']);
const BUILTIN_APP_ID_SET = new Set<string>(BUILTIN_APP_IDS);
const DAEMON_OFFLINE_CODES = new Set(['ENOENT', 'ECONNREFUSED']);

function isDaemonOfflineError(error: unknown): boolean {
  return DAEMON_OFFLINE_CODES.has((error as NodeJS.ErrnoException | null)?.code ?? '');
}

// The management process handles bytes only. It never loads the Local Chat package
// or sends image data through the control socket (ADR-0020).
const LOCAL_IMAGE_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpe?g|webp|gif)$/i;
const LOCAL_IMAGE_LIMIT = 5 * 1024 * 1024;
const LOCAL_UPLOAD_ROUTE = /^\/api\/(?:apps\/[^/]+\/local-chat|life)\/uploads$/;

function localImageType(data: Buffer) {
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (/^GIF8[79]a/.test(data.toString('latin1', 0, 6))) return 'image/gif';
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
}

function safeMediaDirectory(root: string, parts: string[], create = false): string {
  try {
    return localMediaDirectory(root, parts, create);
  } catch (error) {
    if (error instanceof UnsafeMediaDirectoryError) throw new HttpError(400, error.message);
    throw error;
  }
}

function stageLocalImage(root: string, instanceId: string, body: unknown) {
  if (!isPlainObject(body) || typeof body.mimeType !== 'string' || typeof body.dataBase64 !== 'string'
    || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(body.mimeType)) {
    throw new HttpError(400, 'Upload a PNG, JPEG, WebP or GIF image.');
  }
  const { mimeType, dataBase64, filename } = body;
  if (filename !== undefined && (typeof filename !== 'string' || filename.length > 255 || /[\\/\x00-\x1f]/.test(filename))) {
    throw new HttpError(400, 'Invalid image filename.');
  }
  const data = Buffer.from(dataBase64, 'base64');
  if (data.byteLength > LOCAL_IMAGE_LIMIT) throw new HttpError(413, 'Images must be at most 5 MiB.');
  if (!data.length || data.toString('base64') !== dataBase64 || localImageType(data) !== mimeType) {
    throw new HttpError(400, 'Invalid image data or MIME type mismatch.');
  }
  const staging = safeMediaDirectory(root, [instanceId, '.staging'], true);
  setPrivateMode(staging, 0o700);
  const expired = Date.now() - 10 * 60_000;
  for (const name of readdirSync(staging)) {
    if (!LOCAL_IMAGE_TOKEN.test(name)) continue;
    const path = join(staging, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.mtimeMs < expired) {
      try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }
  const token = randomUUID() + '.' + (mimeType === 'image/jpeg' ? 'jpg' : mimeType.slice(6));
  const file = join(staging, token);
  writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
  try { setPrivateMode(file, 0o600); }
  catch (error) { unlinkSync(file); throw error; }
  return { token, mimeType, bytes: data.byteLength, filename: filename?.trim() || token };
}

function sendBinaryMedia(request: IncomingMessage, response: ServerResponse, media: BinaryMedia) {
  const total = media.data.byteLength;
  const baseHeaders: Record<string, string> = {
    'Content-Security-Policy': "default-src 'none'",
    'Accept-Ranges': 'bytes',
    ...(media.filename && { 'Content-Disposition': `attachment; filename="${media.filename}"` }),
  };
  const rangeHeader = request.headers.range;
  if (typeof rangeHeader === 'string' && rangeHeader.trim()) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match || (!match[1] && !match[2])) {
      return send(response, 416, '', 'text/plain; charset=utf-8', {
        ...baseHeaders,
        'Content-Range': `bytes */${total}`,
      });
    }
    let start: number;
    let end: number;
    if (!match[1]) {
      const suffix = Number(match[2]);
      if (!Number.isSafeInteger(suffix) || suffix <= 0) {
        return send(response, 416, '', 'text/plain; charset=utf-8', {
          ...baseHeaders,
          'Content-Range': `bytes */${total}`,
        });
      }
      start = Math.max(0, total - suffix);
      end = total - 1;
    } else {
      start = Number(match[1]);
      end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= total || start > end) {
      return send(response, 416, '', 'text/plain; charset=utf-8', {
        ...baseHeaders,
        'Content-Range': `bytes */${total}`,
      });
    }
    const slice = media.data.subarray(start, end + 1);
    return send(response, 206, slice, media.mimeType, {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': String(slice.byteLength),
    });
  }
  return send(response, 200, media.data, media.mimeType, {
    ...baseHeaders,
    'Content-Length': String(total),
  });
}

// Only a matching first-party lock entry identifies an official installation.
// A manifest with the same ID may instead be a fork, local directory or Git package.
function officialPackageUpdates(bundledDir: string | null, appsDir: string, installed?: InstalledAppPackageInfo[]) {
  const available = listAvailableBuiltinPackages(undefined, bundledDir ?? undefined);
  const bundled = new Map(available.filter(item => bundledDir && !item.isolatedDependencies
    && item.directory === join(bundledDir, item.id)
    && ['index.mjs', 'index.js'].some(file => existsSync(join(item.directory, file))))
    .map(item => [item.id, item.version]));
  let locks: Record<string, AppLockEntry> = {};
  const verified = new Map(installed?.map(pkg => [pkg.id, pkg]));
  if (!installed && bundled.size) {
    try { locks = readAppsLockfile(appsDir).apps; } catch { /* Keep the repair UI available, offer no updates. */ }
  }
  const info = (id: string, current?: string) => {
    const pkg = verified.get(id);
    const lock = installed ? pkg?.lock : locks[id];
    const bundledVersion = bundled.get(id) ?? null;
    const newer = Boolean(current && bundledVersion && lock?.source.kind === 'builtin-package'
      && lock.source.ref === id && lock.id === id && lock.version === current
      && isSemver(current) && isSemver(bundledVersion) && compareSemver(bundledVersion, current) > 0);
    // /api/apps polls frequently. Hash only possible upgrades there. Package
    // listings and writes already verified each directory against its own lock.
    let integrityOk = pkg?.integrityOk ?? null;
    if (!installed && newer && lock) {
      try { integrityOk = computeAppIntegrity(join(appsDir, id)) === lock.integrity; }
      catch { integrityOk = false; }
    }
    return { bundledVersion, integrityOk, updateAvailable: newer && integrityOk === true };
  };
  return { available, info };
}

const bindingConflict = 'Saved model endpoint or credential binding changed. Reload or enter the API key for this endpoint.';
const accountSource = (name: string) => name === DEEPSEEK || name === CHATGPT;
class ModelRevisionConflict extends CredentialConflictError {
  constructor(readonly revision: string) { super('Credentials changed since this page loaded. Reload before continuing.'); }
}
function requireRevision(credentials: Credentials, revision: unknown) {
  if (revision !== credentials.revision) throw new ModelRevisionConflict(credentials.revision);
}
function modelConflictCode(error: unknown) {
  if (error instanceof CredentialConflictError) return 'secret_revision_mismatch';
  if (error instanceof DeepSeekError) return 'session_changed';
  if (error instanceof ConflictError && error.message === bindingConflict) return 'credential_binding_mismatch';
  return 'config_changed';
}

function checkPaidRoles(previous: Config | undefined, candidate: Config, credentials: Credentials, revision: unknown) {
  const roles = (c: Config) => (['main', 'review'] as const).flatMap(owner => {
    const use = modelUse(c, owner);
    return [{ model: use.thinking, source: use.thinkingSource }, { model: use.compaction, source: use.compactionSource }];
  });
  const old = previous && roles(previous);
  for (const [i, role] of roles(candidate).entries()) {
    const name = role.model.apiKeyEnv;
    if (name === LOCAL_NO_AUTH || (!accountSource(name) && !credentials.get(name))) continue;
    if (previous?.credentialsFile === candidate.credentialsFile && isDeepStrictEqual(role, old?.[i])) continue;
    requireRevision(credentials, revision);
    if (name === DEEPSEEK && !credentialReady(name, credentials.get)) throw signIn();
  }
}

function isHealthAppsReport(value: unknown): value is HealthAppsReport {
  return isPlainObject(value)
    && typeof value.total === 'number'
    && typeof value.running === 'number'
    && typeof value.failed === 'number'
    && typeof value.restartRequired === 'number'
    && Array.isArray(value.items);
}

function declaredFallbackCredentialNames(entries: readonly AppRegistryEntry[]): string[] {
  const names = new Set<string>();
  for (const entry of entries) {
    const credTrait = entry.manifest.traits?.credential;
    if (credTrait?.defaultEnv && CREDENTIAL_ENV_PATTERN.test(credTrait.defaultEnv)) {
      names.add(credTrait.defaultEnv);
    }
    for (const envName of Object.values(credTrait?.providerDefaultEnvs ?? {})) {
      if (CREDENTIAL_ENV_PATTERN.test(envName)) names.add(envName);
    }
  }
  return [...names];
}

function mergeAppSettings(
  defaults: Record<string, unknown> | undefined,
  rawSettings: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {
    ...structuredClone(defaults ?? {}),
    ...structuredClone(rawSettings ?? {}),
  };
  if (isPlainObject(defaults?.features) && isPlainObject(rawSettings?.features)) {
    merged.features = {
      ...structuredClone(defaults.features),
      ...structuredClone(rawSettings.features),
    };
  }
  return merged;
}

function resolveInstanceTokenEnv(
  appId: string,
  entry: AppRegistryEntry | undefined,
  rawObj: Record<string, unknown>,
  mergedSettings: Record<string, unknown>,
): string | null {
  const target = credentialTarget(appId, entry?.manifest, rawObj.tokenEnv, mergedSettings, entry?.manifest.traits?.credential?.providerDefaultEnvs);
  if (target.effective) return target.effective;
  if (entry) {
    for (const field of manifestCredentialFields(entry.manifest)) {
      const value = mergedSettings[field];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return null;
}

function assertEssentialInstanceCredentials(
  entry: AppRegistryEntry,
  instanceId: string,
  payload: Record<string, unknown>,
  credentials: ReturnType<OperatorFiles['credentials']>,
): void {
  const enabled = typeof payload.enabled === 'boolean' ? payload.enabled : true;
  if (!enabled) return;

  const account = entry.traits.account;
  const essential = typeof payload.essential === 'boolean' ? payload.essential : entry.traits.essential;
  const settings = mergeAppSettings(entry.manifest.defaults, isPlainObject(payload.settings) ? payload.settings : {});
  const tokenEnv = resolveInstanceTokenEnv(entry.id, entry, payload, settings);
  if (!requiresCredentialToEnable({
    traits: entry.traits,
    manifest: entry.manifest,
    appId: entry.id,
    effectiveEssential: essential,
    effectiveTokenEnv: tokenEnv,
  }) || !tokenEnv) return;

  const token = credentials.get(tokenEnv)?.trim() ?? '';
  const appLabel = entry.manifest.name ?? entry.id;
  if (!token) {
    throw new HttpError(
      400,
      `Cannot enable "${instanceId}" (${appLabel}): required credential ${tokenEnv} is not set. `
      + `Set it in Models & keys → Credentials, or save a draft with enabled: false. / `
      + `无法启用「${instanceId}」（${appLabel}）：请在「模型与凭据 → 凭据」填写 ${tokenEnv}，或将实例保存为停用草稿。`,
    );
  }
  if (account?.tokenFormat === 'id-token' && !/^[0-9]+:[A-Za-z0-9_-]+$/.test(token)) {
    throw new HttpError(
      400,
      `Cannot enable "${instanceId}" (${appLabel}): credential ${tokenEnv} must use the "id:token" format. `
      + `Correct it in Models & keys → Credentials, or save a draft with enabled: false. / `
      + `无法启用「${instanceId}」（${appLabel}）：请在「模型与凭据 → 凭据」将 ${tokenEnv} 改为 id:token 格式，或将实例保存为停用草稿。`,
    );
  }
}

function buildAppInstancePayload(
  appId: string,
  existing: unknown,
  patch: Record<string, unknown>,
  isCreate: boolean,
): Record<string, unknown> {
  const base: Record<string, unknown> =
    typeof existing === 'boolean'
      ? { app: appId, enabled: existing }
      : isPlainObject(existing)
        ? structuredClone(existing)
        : {};
  const next: Record<string, unknown> = { ...base, app: appId };

  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') throw new HttpError(400, 'enabled must be a boolean.');
    next.enabled = patch.enabled;
  } else if (isCreate && next.enabled === undefined) {
    next.enabled = true;
  }

  if (Object.hasOwn(patch, 'essential')) {
    if (patch.essential === null || patch.essential === undefined) delete next.essential;
    else if (typeof patch.essential === 'boolean') next.essential = patch.essential;
    else throw new HttpError(400, 'essential must be a boolean or null.');
  }

  if (Object.hasOwn(patch, 'accountId')) {
    if (patch.accountId === null || patch.accountId === undefined || patch.accountId === '') {
      delete next.accountId;
    } else if (typeof patch.accountId === 'string') {
      next.accountId = patch.accountId.trim();
    } else {
      throw new HttpError(400, 'accountId must be a string or null.');
    }
  }

  if (Object.hasOwn(patch, 'tokenEnv')) {
    if (patch.tokenEnv === null || patch.tokenEnv === undefined || patch.tokenEnv === '') {
      delete next.tokenEnv;
    } else if (typeof patch.tokenEnv === 'string') {
      next.tokenEnv = patch.tokenEnv.trim();
    } else {
      throw new HttpError(400, 'tokenEnv must be a string or null.');
    }
  }

  if (Object.hasOwn(patch, 'tools')) {
    if (patch.tools === null || patch.tools === undefined) {
      delete next.tools;
    } else {
      const normalized = normalizeToolPermissions(patch.tools);
      next.tools = {
        allow: normalized.allow === '*' ? '*' : [...normalized.allow].sort(),
        deny: [...normalized.deny].sort(),
      };
    }
  }

  if (Object.hasOwn(patch, 'settings')) {
    if (patch.settings === null || patch.settings === undefined) {
      delete next.settings;
    } else if (isPlainObject(patch.settings)) {
      const cleaned = Object.fromEntries(
        Object.entries(structuredClone(patch.settings)).filter(([, value]) => value !== undefined),
      );
      if (Object.keys(cleaned).length > 0) next.settings = cleaned;
      else delete next.settings;
    } else {
      throw new HttpError(400, 'settings must be an object.');
    }
  }

  return next;
}

export interface WebUiOptions {
  readonly applyProxy?: (url: string | null) => void;
  readonly managed?: boolean;
  readonly desktop?: boolean;
  readonly portable?: boolean;
  readonly bundledAppsDir?: string;
  readonly systemProxyUrl?: string | null;
  readonly tokenEnv?: string;
  readonly onShutdown?: () => void;
  readonly onTrayRefresh?: () => void;
  readonly managedDaemon?: ManagedDaemon;
  readonly updateChecker?: ReleaseUpdateChecker;
}

export interface RunWebUiOptions {
  readonly managed?: boolean;
  readonly desktop?: boolean;
  readonly portable?: boolean;
  readonly autoStart?: boolean;
  readonly host?: string;
  readonly port?: number;
  readonly bundledAppsDir?: string;
  readonly systemProxyUrl?: string | null;
}

/** The management page: reads and saves the operator's files, follows the daemon, and asks it to act through the management interface (ADR-0020). */
export class WebUi {
  readonly #seenSecrets = new Set<string>();
  readonly files: OperatorFiles;
  private profile: ReturnType<WebUi['bindProfile']>;
  get paths() { return this.profile.paths; }
  get reader() { return this.profile.reader; }
  get mirror() { return this.profile.mirror; }
  get jobs() { return this.profile.jobs; }
  get providers() { return this.profile.providers; }
  get pricing() { return this.profile.pricing; }
  get evalHistory() { return this.profile.evalHistory; }
  get replayDrafts() { return this.profile.replayDrafts; }
  private changingProfile = false;
  private reopenRequired = false;
  private activeRequests = 0;
  private readonly snapshots: SnapshotProcess;
  private listing?: Promise<unknown>;
  private readonly streams = new Set<ServerResponse>();
  readonly desktopMeta: DesktopRuntimeMeta;
  readonly desktopSettings: DesktopSettingsStore;
  readonly managedDaemon?: ManagedDaemon;
  readonly updateChecker: ReleaseUpdateChecker;
  private readonly startupTokenEnv?: string;
  private readonly onShutdown?: () => void;
  private readonly onTrayRefresh?: () => void;
  private overviewFailed = false;
  private readonly applyProxy?: (url: string | null) => void;
  private routes: { method: string; pattern: RegExp; handler: Handler; local: boolean }[] = [];
  private inspected?: { key: string; result: ReturnType<typeof inspectConfig> };
  private readonly staticAssets = new StaticAssets();
  private readonly logins = new OpenAILogins();
  private readonly deepSeek = new DeepSeekLogins();
  private deepSeekTarget() {
    // Never select the repair UI's default credential file on an invalid profile.
    const raw = this.files.raw();
    return { credential: this.files.credentials().get, locale: raw.uiLanguage === 'zh' ? 'zh_CN' as const : 'en_US' as const };
  }
  private configured: boolean;
  private oauthTarget(requireConfig = false) {
    this.configured ||= existsSync(this.files.configPath);
    return oauthProfile(this.files.configPath, this.configured || requireConfig);
  }
  private readonly lifeAccess = new LifeAccess();
  constructor(configPath: string, private token: string, paths: Paths, options: WebUiOptions = {}) {
    this.files = new OperatorFiles(configPath);
    this.configured = existsSync(this.files.configPath);
    this.profile = this.bindProfile(paths);
    this.snapshots = new SnapshotProcess(resolve(configPath));
    this.desktopMeta = createDesktopRuntimeMeta({
      configPath,
      ...(options.desktop !== undefined ? { desktop: options.desktop } : {}),
      ...(options.managed !== undefined ? { managed: options.managed } : {}),
      ...(options.portable !== undefined ? { portable: options.portable } : {}),
      ...(options.bundledAppsDir !== undefined ? { bundledAppsDir: options.bundledAppsDir } : {}),
      ...(options.systemProxyUrl !== undefined ? { systemProxyUrl: options.systemProxyUrl } : {}),
    });
    this.desktopSettings = new DesktopSettingsStore(this.desktopMeta.dataDir);
    this.applyProxy = options.applyProxy;
    this.applyProxy?.(this.proxyFor(this.desktopSettings.read()));
    this.updateChecker = options.updateChecker ?? new ReleaseUpdateChecker(this.desktopMeta.version);
    this.startupTokenEnv = options.tokenEnv;
    this.onShutdown = options.onShutdown;
    this.onTrayRefresh = options.onTrayRefresh;
    try { this.allKnownSecrets(); } catch { /* The page must still open to repair broken configuration. */ }
    if (options.managedDaemon) {
      this.managedDaemon = options.managedDaemon;
    } else if (this.desktopMeta.managed) {
      this.managedDaemon = new ManagedDaemon({
        configPath: this.files.configPath,
        socketPath: this.paths.socket,
        databasePath: this.paths.database,
        logPath: this.paths.log,
        readDaemonPid: () => this.reader.daemon()?.pid,
        onReady: () => {
          this.mirror.reconnectIfOffline();
          this.onTrayRefresh?.();
        },
        assertProfile: () => this.assertBoundProfile(),
        spawnEnv: () => {
          const settings = this.desktopSettings.read();
          const effective = this.proxyFor(settings);
          const built = buildChildProxyEnv(process.env, effective, this.managementTokenEnvNames());
          if (this.desktopMeta.bundledAppsDir) {
            built.env.QIUYUE_BUNDLED_APPS_DIR = this.desktopMeta.bundledAppsDir;
          }
          return built;
        },
      });
    }
    this.register();
  }
  private async snapshotOperation(request: SnapshotRequest) {
    const reply = await this.snapshots.run(request).catch(() => {
      throw new HttpError(500, 'Offline snapshot process interrupted. Verify the state before retrying. / 离线快照进程中断，请先核对状态。');
    });
    if ('error' in reply) {
      const busy = /control socket|daemon|lease|already running|offline operation|already in progress/i.test(reply.error);
      throw new HttpError(busy ? 409 : 400, reply.error);
    }
    return reply.result;
  }
  private bindProfile(paths: Paths) {
    const display = (): ChronicleConfig => {
      // The chronicle only needs display settings. It also works with a stopped daemon or a broken App configuration.
      let raw: Record<string, any> = {};
      try { raw = this.files.raw(); } catch { /* defaults until the configuration is repaired */ }
      return { timeZone: raw.timeZone, uiLanguage: raw.uiLanguage === 'zh' ? 'zh' : 'en',
        identity: { name: this.identityName(undefined, raw) }, drawingDirectory: this.drawingDirectory() };
    };
    const reader = new LifeReader(paths.database, display);
    const owner = { configPath: this.files.configPath, database: paths.database };
    const mirror = new LiveMirror(paths.socket, 300, owner);
    const data = resolve(dirname(paths.database), 'webui');
    return {
      paths, owner, reader, mirror, jobs: new ServiceJobs(mirror, reader), chronicle: new ChronicleProcess(paths.database, display),
      qq: new QqOnboarding(),
      providers: new ProviderProfiles(resolve(data, 'providers.json')),
      pricing: new PricingStore(resolve(data, 'pricing.json')),
      evalHistory: new EvalHistoryStore(resolve(data, 'eval-history.json')),
      replayDrafts: new ReplayDraftStore(resolve(data, 'replay-drafts.json')),
    };
  }
  private detachProfile() {
    this.profile.qq.clear();
    this.deepSeek.clear();
    this.profile.chronicle.close();
    this.logins.clear();
    this.lifeAccess.clear();
    this.inspected = undefined;
    this.listing = undefined;
    this.jobs.close();
    this.mirror.close();
    // Existing EventSource connections must discard the previous timeline and reconnect without its cursor.
    for (const response of this.streams) response.end('data: {"type":"snapshot","connected":false,"items":[]}\n\n');
    this.streams.clear();
    this.reopenRequired = true;
  }
  private matchesProfile(target: Pick<Paths, 'database' | 'socket'>) {
    return sameConfigPath(target.database, this.paths.database)
      && sameConfigPath(target.socket, this.paths.socket);
  }
  private assertBoundProfile() {
    using guard = databaseGuard(this.paths.database);
    if (this.reopenRequired || !this.matchesProfile(this.files.runtimePaths())) throw new HttpError(409, REOPEN_MESSAGE);
  }
  private guardRequestProfile(guards: DisposableStack, allowServiceRebind = false) {
    guards.use(databaseGuard(this.paths.database));
    if (this.reopenRequired) throw new HttpError(409, REOPEN_MESSAGE);
    const configured = this.files.runtimePaths().database;
    if (sameConfigPath(this.paths.database, configured)) return;
    // Service startup can adopt a manual edit via switchProfile. Protect
    // both databases and recheck the selection before reading that profile.
    if (!allowServiceRebind) throw new HttpError(409, REOPEN_MESSAGE);
    try { guards.use(databaseGuard(configured)); }
    catch { throw new HttpError(409, REOPEN_MESSAGE); }
    if (!sameConfigPath(configured, this.files.runtimePaths().database)) throw new HttpError(409, REOPEN_MESSAGE);
  }
  private requireIdleDatabase(database: string) {
    if (existsSync(database + RESTORE_LOCK_SUFFIX)) throw new HttpError(409, 'Database open or restore in progress. / 数据库正在打开或恢复。');
    try { checkDatabaseDaemonLease(database, { readOnly: true }); }
    catch { throw new HttpError(409, 'Database busy or unavailable. / 数据库被占用或不可用。'); }
  }
  private rebindProfile(targetDatabase: string, targetSocket: string) {
    this.detachProfile();
    const paths = this.files.runtimePaths();
    if (!sameConfigPath(paths.database, targetDatabase) || !sameConfigPath(paths.socket, targetSocket)) {
      throw new HttpError(409, REOPEN_MESSAGE);
    }
    if (!this.matchesProfile(paths)) {
      this.managedDaemon?.rebind(paths.socket, paths.log, paths.database);
    }
    this.profile = this.bindProfile(paths);
    this.reopenRequired = false;
  }
  /** A saved configuration can move the same resources as a restore. Keep all readers,
   * subscriptions and the stopped supervisor on the same verified pair of paths. */
  private async switchProfile<T>(target: Pick<Paths, 'database' | 'socket'>, commit: () => T): Promise<T> {
    if (this.matchesProfile(target)) return commit();
    if (this.jobs.pending || this.activeRequests > 1) throw new HttpError(409, 'Wait for the current operation. / 请等待当前操作结束。');
    this.changingProfile = true;
    try {
      await this.requireStopped(true);
      await assertIdleEndpoint(target.socket).catch(error => { throw new HttpError(409, errorText(error)); });
      const databases = sameConfigPath(this.paths.database, target.database)
        ? [this.paths.database]
        : [this.paths.database, target.database];
      using guards = new DisposableStack();
      for (const db of databases) {
        try { guards.use(databaseGuard(db)); }
        catch { throw new HttpError(409, 'Database busy or unavailable. / 数据库被占用或不可用。'); }
        this.requireIdleDatabase(db);
      }
      const result = commit();
      try { this.rebindProfile(target.database, target.socket); }
      catch { throw new HttpError(409, REOPEN_MESSAGE); }
      return result;
    } finally {
      this.changingProfile = false;
    }
  }
  private managementTokenEnvNames(raw?: Record<string, any>): string[] {
    const names = new Set<string>(['WEBUI_TOKEN']);
    if (this.startupTokenEnv?.trim()) names.add(this.startupTokenEnv.trim());
    try {
      const cfgRaw = raw ?? this.files.raw();
      const configured = webuiSettings(cfgRaw).tokenEnv;
      if (configured?.trim()) names.add(configured.trim());
    } catch { /* ignore invalid or missing config */ }
    return [...names];
  }
  static paths(configPath: string): Paths {
    return new OperatorFiles(configPath).runtimePaths();
  }
  private current(): { raw: Record<string, any>; config?: Config; configHash?: string; error?: string } {
    // A file that is not even JSON still opens the page, whose editor is where it gets repaired.
    let raw: Record<string, any> = {};
    try {
      const text = this.files.configText();
      raw = this.files.raw(text);
      return { raw, config: loadConfig(this.files.configPath), configHash: hash(text) };
    } catch (error) { return { raw, error: errorText(error) }; }
  }
  private identityName(config?: Config, raw?: Record<string, any>): string {
    if (config) return residentDisplayName(config);
    const uiLanguage: 'en' | 'zh' = raw?.uiLanguage === 'zh' ? 'zh' : 'en';
    const candidate = isPlainObject(raw?.identity) && typeof raw.identity.name === 'string' ? raw.identity.name.trim() : '';
    const name = candidate && [...candidate].length <= 80 ? candidate : undefined;
    return residentDisplayName({ uiLanguage, ...(name !== undefined ? { identity: { name } } : {}) });
  }
  /** Only the daemon changes her state (ADR-0020): with none running the page refuses rather than open the life database itself. */
  private callDaemon(request: ControlRequest) {
    return callControl(this.paths.socket, request, this.profile.owner);
  }
  private async control(args: string[], yes = false, options?: Pick<ControlRequest, 'planVersion' | 'deleteDrawings' | 'operator'>) {
    try { return await this.callDaemon({ args, yes, ...options }); }
    catch (error) {
      if (['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw new HttpError(409, 'The daemon is not running. Start it first; the page does not change the life database itself.');
      throw error;
    }
  }
  // A running daemon can still be using credentials replaced on disk. It
  // filters first, then this process removes its own session and saved values.
  private async liveUnknownActions(page: ReturnType<typeof actionPage>) {
    let result: ReturnType<LifeReader['listUnknownActions']>;
    try {
      result = await this.callDaemon({
        args: ['actions', 'unknown', '--limit', String(page.limit), '--offset', String(page.offset)],
      }) as typeof result;
    } catch (error) {
      if (isDaemonOfflineError(error)) return;
      throw error;
    }
    const secrets = this.allKnownSecrets();
    for (const item of result.items) {
      item.resultSummary = redactActionText(item.resultSummary, secrets);
      if (item.conversation) item.conversation = redactActionText(item.conversation, secrets);
      if (item.conversationName) item.conversationName = redactActionText(item.conversationName, secrets);
    }
    return result;
  }
  private async actionDetail(id: string) {
    let detail: ReturnType<LifeReader['actionDetail']> | null;
    try {
      detail = await this.callDaemon({ args: ['actions', 'show', id] }) as typeof detail;
    } catch (error) {
      if (isDaemonOfflineError(error)) return this.reader.actionDetail(id, this.allKnownSecrets());
      throw error;
    }
    if (!detail) return;
    const secrets = this.allKnownSecrets();
    detail.action = redactActionRecord(detail.action, secrets);
    for (const resolution of detail.resolutions) {
      resolution.operator = redactActionText(resolution.operator, secrets);
      resolution.evidence = redactActionText(resolution.evidence, secrets);
    }
    return detail;
  }
  /** Whether a start with this configuration would continue the working context saved now. */
  private continuity(config: Config, reader = this.reader) {
    const saved = reader.workingContext();
    const credentials = new Credentials({ file: config.credentialsFile });
    const serialized = JSON.stringify(config);
    const authStatus = serialized.includes(CHATGPT) ? oauthStatus(oauthFile(config.credentialsFile)).status : '';
    const key = hash(serialized + credentials.revision + authStatus);
    if (this.inspected?.key !== key) this.inspected = { key, result: inspectConfig(config, credentials.get) };
    const result = this.inspected.result;
    // An external app's tools are known only once its code runs, which the page never does (ADR-0020).
    const externalActive = result.hasExternalApps;
    return {
      continues: externalActive ? null : Boolean(saved?.current && result.identities.includes(saved.identity)),
      unknown: externalActive,
      saved: saved ? { at: saved.updatedAt, current: saved.current } : null,
      plugins: result.plugins,
      apps: result.apps,
      tools: result.tools.length,
      credentials: result.credentials,
      models: result.models,
    };
  }
  private proxyFor(settings: DesktopSettings) {
    return resolveEffectiveProxyUrl(settings, this.desktopMeta.systemProxyUrl, {});
  }
  private desktopInfoPayload() {
    const { systemProxyUrl: _hiddenSystemProxy, ...publicMeta } = this.desktopMeta;
    const settings = this.desktopSettings.read();
    const sanitizedSettings = sanitizeDesktopSettings(settings);
    const managedOrDesktop = this.desktopMeta.desktop || this.desktopMeta.managed;
    let proxy: {
      mode: 'system' | 'manual' | 'direct';
      manualProxyDisplay: string;
      manualProxyHasCredentials: boolean;
      systemProxyDisplay: string | null;
      systemProxyHasCredentials: boolean;
      effectiveProxyDisplay: string | null;
      effectiveProxyHasCredentials: boolean;
    } | null = null;
    if (managedOrDesktop) {
      const effectiveRaw = this.proxyFor(settings);
      const sysSan = sanitizeProxyUrlForDisplay(this.desktopMeta.systemProxyUrl);
      const effSan = sanitizeProxyUrlForDisplay(effectiveRaw);
      proxy = {
        mode: sanitizedSettings.proxyMode,
        manualProxyDisplay: sanitizedSettings.manualProxyDisplay,
        manualProxyHasCredentials: sanitizedSettings.manualProxyHasCredentials,
        systemProxyDisplay: sysSan.display,
        systemProxyHasCredentials: sysSan.hasCredentials,
        effectiveProxyDisplay: effSan.display,
        effectiveProxyHasCredentials: effSan.hasCredentials,
      };
    }
    return {
      ...publicMeta,
      ffmpegAvailable: detectFfmpegCached(),
      settings: sanitizedSettings,
      proxy,
    };
  }
  private resolveServiceBackend(raw: Record<string, any>) {
    // When running in managed/desktop mode, ManagedDaemon is the sole authoritative controller
    // so start/stop/restart, auto-start, and shutdown always target the same backend.
    if (this.managedDaemon) {
      return {
        mode: 'managed' as const,
        unit: 'managed',
        state: async () => this.managedDaemon!.state(),
        command: (action: 'start' | 'stop' | 'restart') => this.managedDaemon!.command(action),
      };
    }
    const unit = webuiSettings(raw).service;
    if (unit) {
      return {
        mode: 'systemd' as const,
        unit,
        state: async () => ({ mode: 'systemd' as const, unit, ...await serviceState(unit) }),
        command: (action: 'start' | 'stop' | 'restart') => serviceCommand(unit, action),
      };
    }
    return null;
  }
  private on(method: string, path: string, handler: Handler, local = false) {
    this.routes.push({ method, pattern: new RegExp(`^${path.replace(/:\w+/g, '([^/]+)')}$`), handler, local });
  }
  private onStartupRead(path: '/api/overview' | '/api/life', read: Handler) {
    this.on('GET', path, async request => {
      await this.managedDaemon?.waitForStartup();
      if (request.obsolete?.()) return;
      const deadline = performance.now() + 2000;
      for (;;) {
        try { return await read(request); }
        catch (error) {
          // Only retry these read-only projections on SQLITE_BUSY / SQLITE_LOCKED.
          const sqlite = error as { code?: string; errcode?: number };
          if (sqlite?.code !== 'ERR_SQLITE_ERROR' || ![5, 6].includes(Number(sqlite.errcode) & 0xff)) throw error;
          if (request.obsolete?.() || performance.now() >= deadline) {
            throw new HttpError(503, 'The database is still busy. / 数据库仍忙，请稍后重试。');
          }
          await delay(50);
        }
      }
    });
  }
  private async installPackage(source: string, appsDir: string, raw: Record<string, any>) {
    // ADR-0020: only prebuilt packages, no source build scripts or inherited management tokens.
    const installed = await installAppPackage(source, {
      appsDir,
      ...(this.desktopMeta.bundledAppsDir ? { bundledAppsDir: this.desktopMeta.bundledAppsDir } : {}),
      allowSourceBuild: false,
      stripEnvKeys: this.managementTokenEnvNames(raw),
    });
    this.inspected = undefined;
    return installed;
  }

  private qqIntegrity(appsDir: string) {
    const lock = readAppsLockfile(appsDir).apps['qq-bot'];
    const entry = createConfigAppRegistry(appsDir).get('qq-bot');
    if (!entry || entry.catalogError || lock?.source.kind !== 'builtin-package' || lock.source.ref !== 'qq-bot'
      || lock.id !== 'qq-bot' || lock.version !== entry.manifest.version
      || lock.integrity !== computeAppIntegrity(join(appsDir, 'qq-bot'))) {
      throw new HttpError(409, 'An unmodified official QQ Bot package is required.');
    }
    return lock.integrity;
  }

  private async startQq(body: Record<string, unknown>) {
    const { hash: base, secretRevision, instanceId: requested } = body;
    if (typeof base !== 'string' || !base || typeof secretRevision !== 'string' || !secretRevision
      || (requested !== undefined && typeof requested !== 'string')) {
      throw new HttpError(400, 'Expected hash, secretRevision and an optional instanceId.');
    }
    this.assertBoundProfile();
    const text = this.files.configText();
    if (hash(text) !== base) throw new HttpError(409, 'Refresh Apps before connecting.');
    const raw = this.files.raw(text);
    const appsDir = resolve(this.files.base, raw.appsDirectory ?? 'apps');
    let instanceId = requested ?? 'qqbot_main';
    for (let n = 2; requested === undefined && Object.hasOwn(raw.apps ?? {}, instanceId); n++) instanceId = 'qqbot_' + n;
    assertValidInstanceId(instanceId, 'qq-bot', true);
    if (Object.hasOwn(raw.apps ?? {}, instanceId) || this.files.credentials().revision !== secretRevision) {
      throw new HttpError(409, 'Refresh Apps and credentials before connecting.');
    }
    if (!lstatSync(join(appsDir, 'qq-bot'), { throwIfNoEntry: false })) {
      const bundled = this.desktopMeta.bundledAppsDir;
      if (!bundled || !existsSync(join(bundled, 'qq-bot', 'app.json'))) {
        throw new HttpError(409, 'Install the official QQ Bot package first.');
      }
      await this.installPackage('qq-bot', appsDir, raw);
      // This installer only writes the package and its lock. It never produces a new config hash.
      this.files.guardConfig(base);
      if (this.files.credentials().revision !== secretRevision) throw new HttpError(409, 'Refresh credentials before connecting.');
    }
    const integrity = this.qqIntegrity(appsDir);
    const owner = this.profile;
    return owner.qq.start((accountId, secret) => {
      // Same synchronous conditional-write boundary as /instances and /secrets.
      if (owner !== this.profile || this.changingProfile || this.reopenRequired) return { state: 'failed', code: 'conflict' };
      try {
        this.assertBoundProfile();
        if (integrity !== this.qqIntegrity(appsDir)) return { state: 'failed', code: 'conflict' };
        return this.saveQq(instanceId, accountId, secret, base, secretRevision);
      } catch (error) {
        if (!(error instanceof HttpError || error instanceof ConflictError || error instanceof CredentialConflictError)) {
          return { state: 'failed', code: 'save_failed' };
        }
        return { state: 'failed', code: 'conflict' };
      }
    });
  }

  private qqKeyUsed(current: ReturnType<WebUi['current']>, name: string) {
    return this.credentialUsage(current).usedBy.has(name) || explicitAppCredentialNames(current.raw.apps).includes(name);
  }

  private saveQq(instanceId: string, accountId: string, secret: string, base: string, revision: string): QqCommitResult {
    const current = this.current();
    const tokenEnv = 'QQ_BOT_SECRET_' + accountId;
    const conflict = { state: 'failed', code: 'conflict' } as const;
    if (!current.config || current.configHash !== base || Object.hasOwn(current.config.apps, instanceId)
      || Object.values(current.config.apps).some(app => app.app === 'qq-bot' && app.accountId === accountId)
      || this.qqKeyUsed(current, tokenEnv)) return conflict;
    const credentials = new Credentials({ file: current.config.credentialsFile });
    if (credentials.revision !== revision || credentials.list([tokenEnv]).some(item => item.name === tokenEnv && item.source !== 'missing')) {
      return conflict;
    }
    const instance = buildAppInstancePayload('qq-bot', undefined, {
      enabled: true, accountId, tokenEnv, settings: { authMode: 'oauth2', receive: 'websocket' },
    }, true);
    const next = { ...current.raw, apps: { ...current.raw.apps, [instanceId]: instance } };
    this.files.check(next);
    this.files.guardConfig(base);
    const written = credentials.set(tokenEnv, secret, revision);
    const saved = { state: 'saved', instanceId, accountId, restartRequired: true } as const;
    this.inspected = undefined;
    try {
      if (new Credentials(credentials.paths).revision !== written) return { state: 'failed', code: 'check_credentials' };
      this.files.saveConfig(next, base);
      return saved;
    } catch {
      // saveConfig can also fail while snapshotting *after* replacing config.json.
      const uncertain = { state: 'failed', code: 'check_credentials' } as const;
      try {
        const after = this.current();
        const latest = new Credentials(credentials.paths);
        if (!after.config || after.config.credentialsFile !== credentials.paths.file
          || latest.revision !== written || latest.get(tokenEnv) !== secret) return uncertain;
        if (after.configHash === hash(JSON.stringify(next, null, 2) + '\n')) return saved;
        if (Object.hasOwn(after.config.apps, instanceId) || this.qqKeyUsed(after, tokenEnv)) return uncertain;
        this.files.guardConfig(after.configHash);
        latest.remove(tokenEnv, written);
        return { state: 'failed', code: 'save_failed' };
      } catch { return uncertain; }
    }
  }

  private async probeDaemon(requireOfflineProof = false, allowServiceRebind = false) {
    // A daemon can answer across container PID namespaces, including while
    // starting up (ready=false). A local PID alone may belong to the WebUI.
    // An overlong old address cannot host a listener. Repair still requires idle databases and an idle destination.
    const repairing = allowServiceRebind && controlSocketProblem(this.paths.socket);
    const status = repairing ? null : await daemonStatus(this.paths.socket, this.profile.owner).catch(error => {
      if (error instanceof ControlProfileError) throw error;
      if (requireOfflineProof && !isDaemonOfflineError(error)) throw new HttpError(409, 'Could not verify that the daemon is stopped.');
      return null;
    });
    const lease = this.reader.daemon();
    const running = Boolean(status) || (lease !== undefined && lease.pid !== process.pid
      && alive(lease.pid) && daemonLeaseHeld(this.paths.database));
    const pid = running ? status?.pid ?? lease?.pid : undefined;
    const startedAt = pid === undefined ? undefined : lease?.startedAt ?? processStartedAt(pid);
    return { status, running, pid, startedAt };
  }
  private async requireStopped(allowServiceRebind = false) {
    using guards = new DisposableStack();
    this.guardRequestProfile(guards, allowServiceRebind);
    const daemon = await this.probeDaemon(true, allowServiceRebind);
    const service = await this.resolveServiceBackend(this.current().raw)?.state();
    const stopped = !service || ('ActiveState' in service && ['inactive', 'failed'].includes(String(service.ActiveState)));
    if (daemon.running || this.jobs.pending || !stopped) {
      throw new HttpError(409, 'The daemon is running or its stop is unconfirmed. Stop it first. / 请先确认常驻进程已停止。');
    }
  }
  private lifeView(includeHistory: boolean, session?: LifeSession) {
    using guard = databaseGuard(this.paths.database);
    this.assertBoundProfile();
    const { config, raw, configHash } = this.current();
    const target = primaryChat(config);
    const { dbId, forgetSeq, history, drawing } = this.reader.lifeSnapshot(includeHistory ? target : undefined);
    const scope = config && target && dbId ? hash(JSON.stringify([
      dbId, target, appInstanceBinding(config, target.instanceId), config.identity,
    ])) : undefined;
    this.lifeAccess.bind(scope);
    if (session && (scope !== session.scope || !this.lifeAccess.active(session))) {
      this.lifeAccess.revoke(session.id);
      throw new HttpError(401, 'Life access ended.');
    }
    const revision = hash(JSON.stringify([configHash, target, dbId, forgetSeq, session?.id]));
    // Reset private UI state on forget, identity, conversation or session
    // change. Other edits invalidate stale writes only, not an unsent draft.
    const viewKey = hash(JSON.stringify([scope, dbId, forgetSeq, session?.id]));
    return { target, revision, viewKey, config, raw, history, scope, drawing: drawing && !!config?.apps.drawing?.enabled };
  }

  private runtimeErrors(service: unknown, config?: Config) {
    const errors = this.reader.recentErrors(config);
    if (isPlainObject(service)) {
      const message = service.lastError ?? service.error;
      if (typeof message === 'string' && message) errors.unshift({ at: null, source: 'service', target: 'service', message });
    }
    return errors;
  }

  /** A newly saved role is used on the next daemon start, even if the draft was never tested. */
  private async checkModelBindings(candidate: Config) {
    const { raw, config } = this.current();
    const credentials = new Credentials({ file: candidate.credentialsFile });
    const previous = [config?.model, config?.review?.model, config?.compaction.model];
    for (const [index, model] of [candidate.model, candidate.review?.model, candidate.compaction.model].entries()) {
      if (!model || model.apiKeyEnv === LOCAL_NO_AUTH || accountSource(model.apiKeyEnv) || !credentials.get(model.apiKeyEnv)) continue;
      if (this.providers.hasBinding(raw, model)) continue;
      // A repair may remove the conflicting role, but may not switch this role
      // to a stale provider just because the proposed result would be unique.
      if (config?.credentialsFile === candidate.credentialsFile && isDeepStrictEqual(model, previous[index])
        && this.providers.hasBinding(candidate, model)) continue;
      if (this.providers.hasSavedKey(raw, model.apiKeyEnv) || !await allowsSetupEnvironment(model)) throw new ConflictError(bindingConflict);
    }
  }

  private requireModelSource(credentials: Credentials, target: ModelTarget, revision: unknown, listingId?: string, setupEnvironment = false) {
    if (target.apiKeyEnv === LOCAL_NO_AUTH) return;
    if (accountSource(target.apiKeyEnv) || credentials.get(target.apiKeyEnv)) requireRevision(credentials, revision);
    if (accountSource(target.apiKeyEnv)) return;
    const raw = this.files.raw();
    if (setupEnvironment && !this.providers.hasSavedKey(raw, target.apiKeyEnv)) return;
    if (!this.providers.hasBinding(raw, target, { listingId })) throw new ConflictError(bindingConflict);
  }

  /** All three model checks enforce the wizard's endpoint and credential binding. */
  private async modelCheck(body: any, operation: 'list' | 'test' | 'probe') {
    const started = Date.now();
    const profile = body?.provider as ProviderProfile;
    const target = operation === 'list' ? profile : body?.model;
    const ephemeralKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
    const anonymous = target?.apiKeyEnv === LOCAL_NO_AUTH;
    const subscription = target?.apiKeyEnv === CHATGPT;
    const account = subscription || target?.apiKeyEnv === DEEPSEEK;
    let key: string | undefined;
    let oauthPath: string | undefined;
    const diagnostic = (error: unknown) => {
      let plan;
      try { if (oauthPath) plan = oauthStatus(oauthPath); } catch { /* Keep the original failure. */ }
      return diagnoseError(error instanceof HttpError ? error.message : error,
        [key ?? '', ephemeralKey, ...this.#seenSecrets, this.token], {
          target: operation === 'list' ? 'models' : 'model', billingMode: subscription ? 'subscription' : 'api',
          retryAt: plan?.retryAt, quotaExceeded: plan?.quotaExceeded,
        });
    };
    try {
      if (!isPlainObject(target)) throw new HttpError(400, 'A model or provider configuration is required.');
      if (anonymous && ephemeralKey) throw new HttpError(400, 'Leave the API key empty for a keyless endpoint.');
      const environment = operation !== 'list' && body.useEnvironment === true;
      if (environment && (ephemeralKey || !await allowsSetupEnvironment(body.model))) {
        throw new ConflictError('Choose the matching built-in provider to use this environment key.');
      }
      const configHash = typeof body.configHash === 'string' ? body.configHash : undefined;
      const secretRevision = typeof body.secretRevision === 'string' ? body.secretRevision : undefined;
      if (configHash !== undefined) this.files.guardConfig(configHash);
      const creds = this.files.credentials();
      if (subscription) oauthPath = creds.get.oauthFile;
      if (secretRevision !== undefined && secretRevision !== creds.revision) {
        throw new CredentialConflictError('Credentials changed since this page loaded. Reload before testing.');
      }
      if (!ephemeralKey) {
        const candidate = operation !== 'list' ? body.model : {
          ...profile, provider: typeof body.providerId === 'string' && body.providerId.trim() ? body.providerId.trim() : profile.name,
        };
        this.requireModelSource(creds, candidate, secretRevision, operation === 'list' ? profile.id : undefined, environment);
      }
      const name = typeof target.apiKeyEnv === 'string' ? target.apiKeyEnv : '';
      key = anonymous || account ? undefined : ephemeralKey || creds.get(name);
      const credential = target.apiKeyEnv === DEEPSEEK ? confirmedDeepSeekReader(creds.get, creds.revision)
        : subscription ? creds.get : (requested: string) => requested === name ? key : undefined;
      if (operation === 'list') return await remoteModelList(profile, fetch, credential);
      if (operation === 'probe') {
        const result = await probeModel(body.model, {
          credential, requireVision: body.requireVision !== false, checkMidConvoTools: body.checkMidConvoTools !== false,
        });
        const { basic, vision, tools, compactionOff } = result.checks;
        const firstFailed = [basic, vision, tools, compactionOff].find(check => check.status === 'fail' && check.error);
        const failure = !result.ok && firstFailed ? diagnostic(firstFailed.error) : undefined;
        const secrets = [key ?? '', ...this.#seenSecrets, this.token];
        for (const check of Object.values(result.checks)) {
          if (check.error) check.error = safeDetail(check.error, secrets);
          if (check.detail) check.detail = safeDetail(check.detail, secrets);
        }
        return { ...result, ...failure };
      }
      return await testModel(body.model, 60_000, credential, {
        requireVision: body.requireVision !== false,
        ...(subscription ? { pricing: this.pricing.read() } : {}),
      });
    } catch (error) {
      const details = diagnostic(error);
      throw new HttpError(errorStatus(error), details.rawDetail, {
        ok: false, ...details, ...(errorStatus(error) === 409 && { code: modelConflictCode(error) }), latencyMs: Date.now() - started,
        authOk: details.errorCategory === 'auth' ? false : null,
        vision: 'untested', toolCalling: 'untested',
      });
    }
  }

  private register() {
    this.on('GET', '/api/setup/local-probes', () => localProbes());
    this.on('GET', '/api/diagnostics/bundle', async () => {
      try {
        const current = this.current();
        const daemon = await this.probeDaemon();
        const service = await this.resolveServiceBackend(current.raw)?.state();
        return diagnosticBundle(current.config, daemon, this.runtimeErrors(service, current.config), this.allKnownSecrets(current),
          this.mirror.connected ? this.mirror.status?.model : undefined);
      } catch {
        // File and database errors may contain home directories or configuration excerpts.
        throw new HttpError(400, 'Could not prepare a sanitized diagnostic bundle.');
      }
    });
    this.onStartupRead('/api/overview', async () => {
      const { raw, config, configHash, error } = this.current();
      const serviceBackend = this.resolveServiceBackend(raw);
      const { status, running, pid, startedAt } = await this.probeDaemon();
      const activity = this.reader.activity();
      const counts = this.reader.counts();
      const context = config ? this.continuity(config) : null;
      const personaFile = (() => { try { return this.files.personaPath(raw); } catch { return undefined; } })();
      const credentials = this.files.credentials();
      const changed = changedSince(startedAt, { config: this.files.configPath, persona: personaFile, prompt: this.files.activePromptPath(raw), credentials: credentials.paths.file });
      const service = serviceBackend ? await serviceBackend.state() : null;
      const errors = this.runtimeErrors(service, config);
      const secrets = errors.length ? this.allKnownSecrets({ raw, config }, credentials) : [];
      const runtimeErrors = errors.map(({ at, source, message, ...context }) => ({ at, source, ...diagnoseError(message, secrets, context) }));
      const budget = this.reader.budget(config, this.pricing.read());
      const onboarding = this.onboardingSummary(raw, config, {
        daemonRunning: running,
        personaPath: personaFile,
        credentials,
        context,
        activity,
        counts,
      });
      return {
        lang: config?.uiLanguage ?? (raw.uiLanguage === 'zh' ? 'zh' : 'en'),
        identityName: this.identityName(config, raw),
        configPath: this.files.configPath,
        config: {
          valid: Boolean(config),
          hash: configHash,
          error,
          embedding: { enabled: config ? config.embedding.enabled : raw.embedding?.enabled === true },
        },
        daemon: { running, pid, startedAt, changed },
        // A pending config edit may give an existing tool namespace a different meaning.
        instanceMeta: config && !changed.includes('config')
          ? Object.entries(config.apps).map(([instanceId, instance]) => ({ instanceId, appId: instance.app })) : [],
        service: service && 'lastError' in service && service.lastError
          ? { ...service, lastError: safeDetail(service.lastError, secrets) } : service,
        runtimeErrors, budget,
        desktop: this.desktopInfoPayload(),
        live: { connected: this.mirror.connected, message: this.mirror.message },
        status: status && redactStatusActions(status, () => this.allKnownSecrets({ raw, config }, credentials)),
        busy: busyReasons(this.mirror, this.reader), activity, counts, forgetRevision: this.reader.forgetRevision(),
        context, onboarding, job: this.jobs.job ?? null,
      };
    });
    this.on('GET', '/api/desktop/info', () => this.desktopInfoPayload());
    this.on('PUT', '/api/desktop/settings', ({ body }) => {
      if (!isPlainObject(body)) throw new HttpError(400, 'Desktop settings payload must be a JSON object.');
      const before = this.desktopSettings.read();
      const beforeProxy = this.proxyFor(before);
      const next = this.desktopSettings.update({
        ...(body.proxyMode !== undefined ? { proxyMode: body.proxyMode as 'system' | 'manual' | 'direct' } : {}),
        ...(body.manualProxyUrl !== undefined ? { manualProxyUrl: body.manualProxyUrl as string } : {}),
        ...(body.autoStartDaemon !== undefined ? { autoStartDaemon: body.autoStartDaemon as boolean } : {}),
        ...(body.openLife !== undefined ? { openLife: body.openLife as boolean } : {}),
        ...(body.closeToTrayNoticeDismissed !== undefined ? { closeToTrayNoticeDismissed: body.closeToTrayNoticeDismissed as boolean } : {}),
        preserveCredentials: body.preserveCredentials !== false,
      });
      const afterProxy = this.proxyFor(next);
      const proxyChanged = before.proxyMode !== next.proxyMode || beforeProxy !== afterProxy;
      let proxyRestartScheduled = false;
      if (this.desktopMeta.desktop && beforeProxy !== afterProxy) {
        this.applyProxy?.(afterProxy);
        proxyRestartScheduled = this.managedDaemon?.restartForProxy(this.jobs) ?? false;
      }
      return {
        ...this.desktopInfoPayload(),
        proxyChanged,
        proxyRestartScheduled,
      };
    });
    this.on('GET', '/api/desktop/updates', ({ url }) => {
      return this.updateChecker.check(url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true');
    });
    this.on('POST', '/api/desktop/shutdown', async () => {
      this.profile.qq.clear();
      this.jobs.close();
      if (this.managedDaemon) {
        await this.managedDaemon.close();
      }
      if (this.onShutdown) {
        setImmediate(() => this.onShutdown!());
      }
      return { stopping: true };
    });
    this.on('GET', '/api/apps/packages', () => {
      const { raw, config } = this.current();
      const baseDir = dirname(this.files.configPath);
      const appsDir = config?.appsDirectory ?? resolve(
        baseDir,
        typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory.trim() : 'apps',
      );
      const packages = listInstalledPackages(appsDir);
      const { available, info } = officialPackageUpdates(this.desktopMeta.bundledAppsDir, appsDir, packages);
      const installed = packages.map(item => ({
        ...item, ...info(item.id, item.manifest?.version),
      }));
      return {
        appsDir,
        bundledOffline: Boolean(this.desktopMeta.bundledAppsDir),
        installed,
        available,
      };
    });
    this.on('POST', '/api/apps/packages/install', async ({ body }) => {
      if (!isPlainObject(body) || typeof body.source !== 'string' || !body.source.trim()) {
        throw new HttpError(400, 'Package source (ID, local path, or .tgz archive) is required.');
      }
      const { raw, config } = this.current();
      const baseDir = dirname(this.files.configPath);
      const appsDir = config?.appsDirectory ?? resolve(
        baseDir,
        typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory.trim() : 'apps',
      );
      return { appsDir, installed: await this.installPackage(body.source.trim(), appsDir, raw) };
    });
    this.on('POST', '/api/apps/packages/upgrade', async ({ body }) => {
      if (!isPlainObject(body) || body.confirm !== true || !Array.isArray(body.targets)
        || !body.targets.length || body.targets.length > 50) {
        throw new HttpError(400, 'Confirm a non-empty list of official package updates.');
      }
      const targets = new Set<string>();
      const { raw, config } = this.current();
      const appsDir = config?.appsDirectory ?? resolve(dirname(this.files.configPath),
        typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory.trim() : 'apps');
      const bundledAppsDir = this.desktopMeta.bundledAppsDir;
      if (!bundledAppsDir) throw new HttpError(409, 'Official packages are not available offline.');
      const installed = listInstalledPackages(appsDir);
      const { info } = officialPackageUpdates(bundledAppsDir, appsDir, installed);
      for (const target of body.targets) {
        if (!isPlainObject(target) || typeof target.id !== 'string' || !validAppId(target.id)
          || target.id === 'all' || BUILTIN_APP_ID_SET.has(target.id) || targets.has(target.id)
          || typeof target.currentVersion !== 'string' || typeof target.bundledVersion !== 'string') {
          throw new HttpError(400, 'Each update needs a distinct official app ID and both versions.');
        }
        const pkg = installed.find(item => item.id === target.id);
        const update = info(target.id, pkg?.manifest?.version);
        if (!update.updateAvailable || !pkg?.integrityOk
          || target.currentVersion !== pkg.manifest?.version || target.bundledVersion !== update.bundledVersion) {
          throw new HttpError(409, ui(
            'The package list or local files changed. No updates applied. Review the versions and confirm again.',
            '应用列表或本地文件已变化，本次未更新。请核对版本后重新确认。',
          ));
        }
        targets.add(target.id);
      }

      // Validate the entire selection before writing. Install only from the bundled
      // directory, never from a lockfile URL/path or the CLI's "all" expansion.
      const upgraded = [];
      const failed = [];
      for (const id of targets) {
        try {
          upgraded.push(await installAppPackage(id, {
            appsDir, bundledAppsDir, expectedId: id,
            allowSourceBuild: false, stripEnvKeys: this.managementTokenEnvNames(raw),
          }));
        } catch (error) {
          failed.push({ id, error: errorText(error) });
        }
      }
      this.inspected = undefined;
      return { appsDir, upgraded, failed, skipped: [] };
    });
    this.on('DELETE', '/api/apps/packages/:id', async ({ params, body }) => {
      const appId = decoded(params[0]!);
      if (!appId || !validAppId(appId)) {
        throw new HttpError(400, 'Invalid app package ID.');
      }
      if (BUILTIN_APP_ID_SET.has(appId)) {
        throw new HttpError(400, `Cannot uninstall built-in system app "${appId}". / 无法卸载内置系统应用「${appId}」。`);
      }
      const { raw, config } = this.current();
      const baseDir = dirname(this.files.configPath);
      const appsDir = config?.appsDirectory ?? resolve(
        baseDir,
        typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory.trim() : 'apps',
      );
      const rawAppsObj: Record<string, unknown> = isPlainObject(raw.apps) ? raw.apps : {};
      const enabledInstances: string[] = [];
      const disabledInstances: string[] = [];
      for (const [instanceId, rawEntry] of Object.entries(rawAppsObj)) {
        if (typeof rawEntry === 'boolean') {
          if (instanceId === appId) (rawEntry ? enabledInstances : disabledInstances).push(instanceId);
        } else if (isPlainObject(rawEntry)) {
          const entryApp = typeof rawEntry.app === 'string' && rawEntry.app.trim() ? rawEntry.app.trim() : instanceId;
          if (entryApp === appId) {
            const isEnabled = typeof rawEntry.enabled === 'boolean' ? rawEntry.enabled : true;
            (isEnabled ? enabledInstances : disabledInstances).push(instanceId);
          }
        }
      }
      let liveRunning: string[] = [];
      try {
        const liveStatus = await this.callDaemon({ args: ['apps', 'status'] }) as AppManagerStatus;
        liveRunning = (liveStatus?.apps ?? [])
          .filter(app => app.appId === appId && app.state === 'running')
          .map(app => app.instanceId);
      } catch {
        // Offline daemon: config check above still guards enabled instances.
      }
      const activeEnabled = [...new Set([...enabledInstances, ...liveRunning])].sort();
      if (activeEnabled.length > 0) {
        throw new HttpError(
          409,
          `Cannot uninstall "${appId}". Disable and delete its instances first (enabled or running: ${activeEnabled.join(', ')}). / `
          + `无法卸载「${appId}」。请先停用并删除仍在使用它的实例（${activeEnabled.join(', ')}）。`,
        );
      }
      const force = isPlainObject(body) && body.force === true;
      if (disabledInstances.length > 0 && !force) {
        disabledInstances.sort();
        throw new HttpError(
          409,
          `Cannot uninstall app package "${appId}": disabled instance(s) [${disabledInstances.join(', ')}] still reference it in config.json. Remove those instances first. / `
          + `无法卸载应用包「${appId}」：配置中仍有已停用实例（${disabledInstances.join(', ')}）引用此包，请先删除对应实例后再卸载。`,
        );
      }
      try {
        const removed = removeAppPackage(appId, {
          appsDir,
          configuredApps: rawAppsObj as Record<string, any>,
          force,
        });
        this.inspected = undefined;
        return { appsDir, removed };
      } catch (error) {
        const message = errorText(error);
        if (message.includes('is not installed')) throw new HttpError(404, message);
        if (message.includes('still referenced by instance')) throw new HttpError(409, message);
        throw error;
      }
    });
    this.on('POST', '/api/onboarding/model', async ({ body }) => {
      if (!existsSync(this.files.configPath)) {
        throw new HttpError(409, 'config.json does not exist yet. Initialize starter files first.');
      }
      if (!isPlainObject(body) || !isPlainObject(body.model)) {
        throw new HttpError(400, 'model configuration object is required.');
      }
      const baseHash = typeof body.hash === 'string' && body.hash.trim() ? body.hash.trim() : undefined;
      if (!baseHash) {
        throw new HttpError(400, 'Reload the configuration before saving.');
      }
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      const secretRevision = typeof body.secretRevision === 'string' && body.secretRevision.trim()
        ? body.secretRevision.trim()
        : undefined;
      if (!secretRevision) throw new CredentialConflictError('Reload the credential list before saving.');

      const environment = body.useEnvironment === true;
      if (environment && (apiKey || !await allowsSetupEnvironment(body.model))) {
        throw new ConflictError('Choose the matching built-in provider to use this environment key.');
      }
      // 1. Validate config version and full candidate config BEFORE touching either file.
      this.files.guardConfig(baseHash);
      const raw = this.files.raw();
      const model = body.model.apiKeyEnv === LOCAL_NO_AUTH && typeof body.model.baseUrl === 'string'
        ? { ...body.model, baseUrl: localModelBaseUrl(body.model.baseUrl) } : body.model;
      const nextRaw = { ...raw, model };
      const validated = this.files.check(nextRaw);

      // 2. Always load & validate credentials.json BEFORE writing config.json — even on the
      // blank-key reuse path — so corrupt credentials, stale revisions, disabled keys, or
      // mismatched custom-endpoint bindings fail cleanly without mutating config.json (R02/R05).
      const creds = this.files.credentials();
      const keyName = validated.model.apiKeyEnv;
      if (secretRevision !== creds.revision) {
        throw new CredentialConflictError('Credentials changed since this page loaded. Reload before saving.');
      }
      if (keyName === LOCAL_NO_AUTH) {
        if (apiKey) throw new HttpError(400, 'Leave the API key empty for a keyless endpoint.');
      } else if (keyName === DEEPSEEK) {
        if (body.apiKey !== undefined) throw new HttpError(400, 'Leave the API key out for DeepSeek login.');
        if (!credentialReady(keyName, creds.get)) throw signIn();
      } else if (keyName === CHATGPT) {
        if (apiKey || !credentialReady(keyName, creds.get)) throw new HttpError(400, 'Sign in with ChatGPT and leave the API key empty.');
      } else if (apiKey) {
        const existingEntry = creds.list([keyName]).find(entry => entry.name === keyName);
        if (existingEntry?.source === 'environment') {
          throw new HttpError(400, `${keyName} is managed by the external environment; change it there and restart.`);
        }
        if (/[\r\n\0]/.test(apiKey)) {
          throw new HttpError(400, 'A credential must be a non-empty single line.');
        }
      } else {
        if (!creds.get(keyName)) {
          throw new HttpError(400, `${keyName} is not set. Enter an API key before saving.`);
        }
        this.requireModelSource(creds, validated.model, secretRevision, undefined, environment);
      }

      this.files.saveConfig(nextRaw, baseHash);
      if (apiKey) {
        const writtenHash = hash(this.files.configText());
        try {
          creds.set(keyName, apiKey, secretRevision);
        } catch (err) {
          // Only roll back config.json if no concurrent session modified it after our write.
          try { this.files.saveConfig(raw, writtenHash); } catch { /* preserve concurrent update */ }
          throw err;
        }
      }
      this.inspected = undefined;
      const savedText = this.files.configText();
      return {
        config: {
          text: savedText,
          hash: hash(savedText),
          raw: nextRaw,
        },
        secrets: this.secrets(),
      };
    });
    this.on('POST', '/api/onboarding/init', async ({ body }) => {
      if (existsSync(this.files.configPath)) {
        throw new HttpError(409, 'config.json already exists.');
      }
      const rawLang = isPlainObject(body) && body.lang !== undefined ? body.lang : 'en';
      if (rawLang !== 'en' && rawLang !== 'zh') {
        throw new HttpError(400, 'lang must be "en" or "zh".');
      }
      const rawName = isPlainObject(body) && typeof body.name === 'string' && body.name.trim()
        ? body.name.trim()
        : undefined;
      const installLocalChat = !(isPlainObject(body) && body.installLocalChat === false);
      const result = await initializeInstallation({
        configPath: this.files.configPath,
        lang: rawLang,
        ...(rawName !== undefined ? { name: rawName } : {}),
        installLocalChat,
      });
      this.inspected = undefined;
      return result;
    });
    this.on('POST', '/api/onboarding/local-chat', async ({ body }) => {
      if (!existsSync(this.files.configPath)) {
        throw new HttpError(409, 'config.json does not exist yet. Initialize starter files first.');
      }
      const baseHash = isPlainObject(body) && typeof body.hash === 'string' ? body.hash : undefined;
      const result = await ensureLocalChatSetup({
        configPath: this.files.configPath,
        ...(baseHash !== undefined ? { hash: baseHash } : {}),
      });
      this.inspected = undefined;
      const { running: daemonRunning } = await this.probeDaemon();
      let reload: AppReloadResult | null = null;
      let reloadError: string | null = null;
      if (daemonRunning) {
        try {
          reload = await this.callDaemon({ args: ['apps', 'reload', result.instanceId] }) as AppReloadResult;
        } catch (err) {
          reloadError = errorText(err);
        }
      }
      return { ...result, daemonRunning, reload, reloadError };
    });
    this.on('POST', '/api/control', async ({ body }) => {
      const args = body.args;
      if (!Array.isArray(args) || !['pause', 'resume', 'life on', 'life off'].includes(args.join(' '))) throw new HttpError(400, 'Only pause, resume, and life on|off are available here.');
      const status = await this.control(args) as Awaited<ReturnType<typeof daemonStatus>>;
      return status && redactStatusActions(status, () => this.allKnownSecrets());
    });
    this.on('POST', '/api/service', async ({ body }) => {
      const starting = body.action === 'start' || body.action === 'restart';
      if (!starting && !sameConfigPath(this.paths.database, this.files.runtimePaths().database)) throw new HttpError(409, REOPEN_MESSAGE);
      let raw: Record<string, any> = {};
      try { raw = this.files.raw(); } catch { /* allow managed service even when config is invalid or missing */ }
      const serviceBackend = this.resolveServiceBackend(raw);
      if (!serviceBackend) throw new HttpError(409, 'webui.service is not set and managed daemon mode is disabled, so the page cannot start or stop the daemon.');
      if (starting) {
        const target = this.files.runtimePaths();
        checkControlSocket(target.socket);
        if (!this.matchesProfile(target)) await this.switchProfile(target, () => this.files.check(raw));
      }
      const { status } = await this.probeDaemon(true);
      if (body.action === 'start') {
        this.assertBoundProfile();
        if (!status) this.requireIdleDatabase(this.paths.database);
        await serviceBackend.command('start');
        return { started: true, mode: serviceBackend.mode };
      }
      if (body.action !== 'restart' && body.action !== 'stop') throw new HttpError(400, 'Unknown service action.');
      return this.jobs.start(
        serviceBackend.unit,
        body.action,
        body.whenIdle !== false,
        undefined,
        async (_unit, action) => {
          await this.probeDaemon(true);
          if (action === 'restart') this.assertBoundProfile();
          await serviceBackend.command(action);
        },
      );
    });
    this.on('DELETE', '/api/service/job', () => this.jobs.cancel() ?? null);
    this.on('GET', '/api/logs', ({ url }) => {
      const secrets = this.allKnownSecrets();
      const lines = tail(this.paths.log, Math.min(Math.max(1, Number(url.searchParams.get('lines')) || 200), 2000));
      const trace = this.reader.trace(Math.min(Math.max(1, Number(url.searchParams.get('trace')) || 50), 500));
      return {
        text: lines.split('\n').map(line => safeDetail(line, secrets)).join('\n'),
        trace: trace.map(row => ({ ...row, data: safeTraceData(row.data, secrets) })),
      };
    });
    this.on('GET', '/api/events/recent', ({ url }) => ({ items: this.reader.recentEvents(Math.min(Math.max(1, Number(url.searchParams.get('limit')) || 40), 150)) }));
    this.on('GET', '/api/conversations', ({ url }) => {
      const { config, configHash } = this.current();
      const secrets = this.allKnownSecrets();
      try {
        return listConversationsReadOnly(this.paths.database, config, configHash, {
          platform: url.searchParams.get('platform') ?? undefined,
          type: url.searchParams.get('type') ?? undefined,
          q: url.searchParams.get('q') ?? undefined,
          limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
          before: url.searchParams.get('before') ?? undefined,
          revision: url.searchParams.get('revision') ?? undefined,
          secrets,
        });
      } catch (error) {
        if (error instanceof RevisionMismatchError) {
          throw new HttpError(409, error.message, { code: 'revision_mismatch', revision: error.revision });
        }
        throw error;
      }
    });
    this.on('GET', '/api/conversations/:key/messages', ({ params, url }) => {
      const key = decoded(params[0]!);
      if (!key) throw new HttpError(404, 'Conversation not found.');
      const { config, configHash } = this.current();
      const secrets = this.allKnownSecrets();
      try {
        return readConversationMessagesReadOnly(this.paths.database, config, configHash, this.drawingDirectory(), key, {
          limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
          before: url.searchParams.get('before') ?? undefined,
          revision: url.searchParams.get('revision') ?? undefined,
          secrets,
        });
      } catch (error) {
        if (error instanceof RevisionMismatchError) {
          throw new HttpError(409, error.message, { code: 'revision_mismatch', revision: error.revision });
        }
        if (error instanceof ConversationNotFoundError) {
          throw new HttpError(404, error.message);
        }
        throw error;
      }
    });
    this.on('GET', '/api/life-feed', ({ url }) => {
      const { config, configHash } = this.current();
      const secrets = this.allKnownSecrets();
      try {
        return readAutonomousLifeFeed(this.paths.database, config, configHash, this.drawingDirectory(), {
          category: url.searchParams.get('category') ?? undefined,
          limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
          before: url.searchParams.get('before') ?? undefined,
          revision: url.searchParams.get('revision') ?? undefined,
          secrets,
        });
      } catch (error) {
        if (error instanceof RevisionMismatchError) {
          throw new HttpError(409, error.message, { code: 'revision_mismatch', revision: error.revision });
        }
        throw error;
      }
    });
    this.on('GET', '/api/model-usage', ({ url }) => {
      const rawWindow = url.searchParams.get('window');
      const window: AnalyticsWindow = rawWindow === '7d' || rawWindow === '30d' ? rawWindow : '24h';
      return this.reader.modelUsage(Date.now(), { window, pricing: this.pricing.read() });
    });
    this.on('GET', '/api/pricing', () => this.pricing.read());
    this.on('POST', '/api/pricing/lookup', ({ body }) => {
      const raw = this.files.raw();
      return lookupPricing(body?.models, raw, this.providers.list(raw), this.files.credentials().get);
    });
    this.on('PUT', '/api/pricing', ({ body }) => this.pricing.save(body));
    const quarantined = async (args: string[]) => {
      const secrets = this.allKnownSecrets();
      let result: ReturnType<typeof readQuarantinedEvents>;
      try {
        result = await this.callDaemon({ args: ['events', ...args], operator: 'webui' }) as typeof result;
      } catch (error) {
        if (!isDaemonOfflineError(error)) throw error;
        if (args[0] !== 'quarantined') throw new HttpError(409, ui('Start the daemon to manage quarantined events.', '请先启动常驻进程，再处理已搁置的消息。'));
        if (!existsSync(this.paths.database)) return { items: [] };
        const db = new DatabaseSync(this.paths.database, { readOnly: true });
        try {
          if (!db.prepare("SELECT 1 FROM pragma_table_info('events') WHERE name='quarantined_at'").get()) return { items: [] };
          return readQuarantinedEvents(db, secrets);
        } finally { db.close(); }
      }
      // The WebUI also knows private session values that the daemon cannot redact.
      for (const item of result.items) {
        item.preview = [...redactActionText(item.preview, secrets)].slice(0, 200).join('');
        item.kind = redactActionText(item.kind, secrets);
        if (item.conversation) item.conversation = redactActionText(item.conversation, secrets);
        if (item.conversationName) item.conversationName = redactActionText(item.conversationName, secrets);
      }
      return result;
    };
    this.on('GET', '/api/events/quarantined', () => quarantined(['quarantined']));
    for (const decision of ['retry', 'dismiss']) {
      this.on('POST', '/api/events/quarantined/' + decision, ({ body }) => {
        if (typeof body?.id !== 'string' || !body.id.trim()) throw new HttpError(400, ui('Choose a message.', '请选择一条消息。'));
        return quarantined([decision, body.id]);
      });
    }
    this.on('GET', '/api/actions/unknown', async ({ url }) => {
      const page = actionPage(url.searchParams.get('limit') ?? undefined, url.searchParams.get('offset') ?? undefined);
      return await this.liveUnknownActions(page) ?? this.reader.listUnknownActions(page, this.allKnownSecrets());
    });
    this.on('GET', '/api/actions/:id', async ({ params }) => {
      const id = decoded(params[0]!);
      if (!id) throw new HttpError(400, 'Invalid action ID.');
      const detail = await this.actionDetail(id);
      if (!detail) throw new HttpError(404, 'Action not found.');
      return detail;
    });
    this.on('POST', '/api/actions/:id/resolve', async ({ params, body }) => {
      const id = decoded(params[0]!);
      if (!id) throw new HttpError(400, 'Invalid action ID.');
      const { status, reasonCode, evidence } = validateActionResolution({
        actionId: id, status: body?.status, reasonCode: body?.reasonCode, evidence: body?.evidence, operator: 'webui',
      });
      // The daemon cannot recognize a WebUI-only session token. Never send it over the control socket.
      const safeEvidence = redactKnownValues(redactActionText(evidence, []), this.allKnownSecrets());
      try {
        return await this.callDaemon({
          args: ['actions', 'resolve', id, '--status', status, '--reason', reasonCode, '--evidence', safeEvidence],
          operator: 'webui',
        });
      } catch (error) {
        if (isDaemonOfflineError(error)) throw new HttpError(409, ui('The daemon is offline. Start it or use the CLI actions resolve command offline.', '常驻进程未运行，请先启动或使用 CLI 的 actions resolve 命令离线结案。'));
        if (error instanceof Error && error.message === actionResolutionConflict) throw new HttpError(409, error.message);
        throw error;
      }
    });
    this.on('GET', '/api/health', async () => {
      const current = this.current();
      const report = this.reader.health(current.config, Date.now(), this.allKnownSecrets(current));
      // The workbench shows this first page before it requests any further pages.
      if (report.unknownActions.count) {
        const page = await this.liveUnknownActions({ limit: 30, offset: 0 });
        if (page) report.unknownActions = { items: page.items, count: page.total };
      }
      try {
        const liveHealth = await this.callDaemon({ args: ['health'] });
        if (isPlainObject(liveHealth) && isHealthAppsReport(liveHealth.apps)) {
          const apps = liveHealth.apps;
          const essentialFailed = apps.items.some(item => item.state === 'failed' && item.essential);
          const status = essentialFailed
            ? 'bad'
            : (apps.failed > 0 || apps.restartRequired > 0) && report.status === 'ok'
              ? 'warn'
              : report.status;
          const existingWarnings = Array.isArray((report as { warnings?: unknown }).warnings)
            ? ((report as { warnings?: unknown }).warnings as unknown[]).filter((item): item is string => typeof item === 'string')
            : [];
          const liveWarnings = Array.isArray(liveHealth.warnings)
            ? liveHealth.warnings.filter((item): item is string => typeof item === 'string')
            : [];
          const warnings = [...new Set([...existingWarnings, ...liveWarnings])];
          return { ...report, status, apps, warnings };
        }
      } catch {
        // Offline or legacy daemon without live app health: keep read-only SQLite health report.
      }
      return report;
    });
    this.on('GET', '/api/tasks', async () => {
      try {
        return await this.callDaemon({ args: ['tasks'] });
      } catch (error) {
        if (isDaemonOfflineError(error)) return this.readOfflineTasks();
        throw error;
      }
    });
    this.on('POST', '/api/tasks/cancel', ({ body }) => {
      const target = isPlainObject(body) ? body.target : undefined;
      if (typeof target !== 'string' || !KERNEL_TASK_TARGETS.has(target as KernelTaskTarget)) {
        throw new HttpError(400, 'target must be one of "thought", "review", or "compaction".');
      }
      return this.control(['tasks', 'cancel', target]);
    });
    this.on('GET', '/api/backups', () => {
      // Share a concurrent verification pass but never cache its result for a later restore.
      return this.listing ??= this.snapshotOperation({ operation: 'list' }).finally(() => { this.listing = undefined; });
    });
    this.on('POST', '/api/backups/restore', async ({ body }) => {
      if (!isPlainObject(body)) throw new HttpError(400, 'Request body must be a JSON object.');
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      if (!isSafeSnapshotId(id)) {
        throw new HttpError(400, 'Invalid snapshot ID. / 无效的生命快照名称。');
      }
      if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
        throw new HttpError(400, 'dryRun must be a boolean.');
      }
      const dryRun = body.dryRun === true;
      if (!dryRun && body.confirm !== true) {
        throw new HttpError(
          400,
          'Explicit confirmation (confirm: true) is required before restoring a Life Snapshot. / 执行生命快照恢复前必须显式确认（confirm: true）。',
        );
      }

      try {
        resolveSafeSnapshotDir(this.backupsDirectory(), id);
      } catch (error) {
        if (error instanceof SnapshotPathError) throw new HttpError(error.status, error.message);
        throw error;
      }

      if (this.jobs.pending || this.activeRequests > 1) {
        throw new HttpError(409, 'A management operation is pending. Wait for it to finish. / 请等待当前管理操作结束。');
      }
      this.changingProfile = true;
      try {
        // The worker checks both paths before opening either database.
        // Do not hold a shared guard across its exclusive restore.
        if (!dryRun) await this.requireStopped();
        const result = await this.snapshotOperation({ operation: dryRun ? 'preview' : 'restore', id });
        if (dryRun) await this.requireStopped();
        if (!('dryRun' in result) || result.dryRun !== dryRun) throw new HttpError(500, 'Unexpected offline restore response.');
        if (!result.dryRun) this.rebindProfile(result.targetDatabase, result.targetSocket);
        return result;
      } catch (error) {
        const current = this.files.runtimePaths();
        const interrupted = error instanceof HttpError && error.status === 500;
        if (!dryRun && !this.reopenRequired && (interrupted || !this.matchesProfile(current))) {
          this.detachProfile();
        }
        if (this.reopenRequired) throw new HttpError(409, REOPEN_MESSAGE);
        throw error;
      } finally {
        this.changingProfile = false;
      }
    });
    this.on('POST', '/api/backup', ({ body }) => {
      const args = ['backup'];
      if (body.out !== undefined && body.out !== null && String(body.out).trim() !== '') {
        const out = String(body.out).trim();
        if (out.length > 500 || /[\0\r\n]/.test(out)) throw new HttpError(400, 'Invalid backup destination path.');
        args.push('--out', out);
      }
      if (body.keep !== undefined && body.keep !== null && body.keep !== '') {
        const keep = Number(body.keep);
        if (!Number.isSafeInteger(keep) || keep < 1 || keep > 1000) throw new HttpError(400, 'keep must be a positive integer (1–1000).');
        args.push('--keep', String(keep));
      }
      return this.control(args);
    });
    this.on('POST', '/api/models/resolve', ({ body }) => {
      const config = this.files.check(body.raw);
      return { main: modelUse(config, 'main'), review: modelUse(config, 'review'), readiness: modelReadiness(config, this.files.credentials().get) };
    });

    this.on('GET', '/api/config', () => {
      const text = this.files.configText();
      let raw: Record<string, any> | null = null;
      try { raw = this.files.raw(text); } catch { /* the raw editor shows the text to repair */ }
      const { config, error } = raw ? this.current() : { config: undefined, error: 'The configuration is not valid JSON.' };
      const { persona: _persona, systemPrompt: _prompt, systemPolicy: _policy, ...effective } = config ?? ({} as Partial<Config>);
      return {
        text,
        hash: hash(text),
        raw,
        effective: config ? effective : null,
        identityName: this.identityName(config, raw ?? undefined),
        error: error ?? null,
      };
    });
    this.on('POST', '/api/config/check', async ({ body }) => {
      try {
        const config = this.files.check(body.raw);
        await this.checkModelBindings(config);
        return { valid: true, context: this.continuity(config) };
      } catch (error) { return { valid: false, error: errorText(error) }; }
    });
    this.on('PUT', '/api/config', async ({ body }) => {
      // Validate the proposed credential path and context before publishing a
      // new file. Otherwise an unreadable key file makes the response fail
      // after the bad path has already replaced the operator's configuration.
      this.files.guardConfig(body.hash);
      const candidate = this.files.check(body.raw);
      // A signed-out role must not prevent unrelated repairs or switching back to a key.
      const previous = this.current().config;
      const checkSelection = () => {
        const creds = new Credentials({ file: candidate.credentialsFile });
        checkPaidRoles(previous, candidate, creds, body.secretRevision);
      };
      checkSelection();
      const baseHash = body.hash ?? hash(existsSync(this.files.configPath) ? this.files.configText() : '');
      await this.checkModelBindings(candidate);
      const { config, context } = await this.switchProfile(candidate, () => {
        checkSelection();
        const reader = sameConfigPath(candidate.database, this.paths.database) ? this.reader : new LifeReader(candidate.database);
        const context = this.continuity(candidate, reader);
        const config = this.files.saveConfig(body.raw, baseHash);
        if (previous?.credentialsFile !== config.credentialsFile) this.deepSeek.clear();
        return { config, context };
      });
      // Return the same safe settings as GET, with the hash of this write.
      // A second GET could race the next edit or read another session's file.
      const { persona: _persona, systemPrompt: _prompt, systemPolicy: _policy, ...effective } = config;
      return { hash: hash(this.files.configText()), identityName: residentDisplayName(config), context, effective };
    });
    this.on('GET', '/api/history/:kind', ({ params }) => this.files.history(this.kind(params[0]!)));
    this.on('GET', '/api/history/:kind/:id', ({ params }) => ({ text: this.files.version(this.kind(params[0]!), params[1]!) }));

    const avatarUrl = () => this.files.portrait() ? '/api/persona/avatar' : null;
    this.on('GET', '/api/persona', () => ({ ...this.files.persona(), avatarUrl: avatarUrl() }));
    this.on('GET', '/api/persona/avatar', () => {
      const bytes = this.files.portrait();
      if (!bytes) throw new HttpError(404, 'No portrait saved.');
      return new BinaryMedia(bytes, 'image/png');
    });
    this.on('GET', '/api/persona/starters', () => loadStarterPersonas());
    this.on('POST', '/api/persona/import-card', async ({ body }) => {
      if (!isPlainObject(body) || typeof body.filename !== 'string' || !body.filename.trim() || body.filename.length > 512
        || (body.lang !== undefined && body.lang !== 'en' && body.lang !== 'zh')
        || ['adaptForPeerChat', 'includeLorebook', 'previewVariants'].some(key => body[key] !== undefined && typeof body[key] !== 'boolean')
        || (body.dataBase64 !== undefined ? typeof body.dataBase64 !== 'string' || body.text !== undefined : typeof body.text !== 'string')) {
        throw new HttpError(400, 'Expected a filename and either text or dataBase64.');
      }
      const bytes = typeof body.dataBase64 === 'string' ? decodeCardBase64(body.dataBase64) : Buffer.from(body.text as string);
      const draft = importPersonaCard(bytes, body);
      if (draft.avatarDataUrl) {
        try { draft.avatarDataUrl = await portraitPreview(draft.avatarDataUrl); }
        catch { draft.avatarDataUrl = undefined; }
      }
      return draft;
    });
    const privateValues = (current = this.current()) => {
      const accounts = Object.values(current.raw.apps ?? {}).filter(isPlainObject).map(app => app.accountId);
      return [...this.allKnownSecrets(current), ...accounts.filter((id): id is string => typeof id === 'string' && !!id)];
    };
    const exportPack = (body: unknown) => {
      if (!isPlainObject(body) || (body.creatorNotes !== undefined && typeof body.creatorNotes !== 'string')) {
        throw new HttpError(400, 'Invalid pack metadata.');
      }
      const raw = this.files.raw();
      const path = this.files.personaPath(raw);
      const credentials = this.files.credentials();
      const protectedFile = createCredentialGuard([credentials.paths.file, this.files.configPath, this.paths.database,
        resolve(this.files.base, raw.database ?? 'data/life.sqlite')]);
      const stat = statSync(path);
      if (protectedFile(path) || !stat.isFile() || stat.size > 512_000) {
        throw new HttpError(400, 'Cannot export this persona file.');
      }
      const persona = readOperatorText(path, protectedFile);
      if (body.hash !== undefined && body.hash !== hash(persona)) throw new ConflictError('Reload the persona before exporting.');
      const pack = exportPersonaPack({
        name: this.identityName(undefined, raw), persona, tags: body.tags as string[] | undefined, creatorNotes: body.creatorNotes,
      });
      const content = [pack.name, pack.persona, pack.creatorNotes, ...pack.tags].join('\n');
      if ([...privateValues(), ...this.reader.savedAccountIds()].some(secret => content.includes(secret))) {
        throw new HttpError(400, 'Remove credentials and account IDs before exporting.');
      }
      return pack;
    };
    this.on('POST', '/api/persona/export-pack', ({ body }) => exportPack(body));
    this.on('POST', '/api/persona/export-card-png', ({ body }) =>
      new BinaryMedia(personaCardPng(exportPack(body)), 'image/png', 'qiuyue-card.png'));
    this.on('PUT', '/api/persona', async ({ body }) => {
      const configHash = hash(this.files.configText());
      const portrait = await decodePortrait(body.avatarDataUrl);
      this.files.guardConfig(configHash);
      const savedHash = this.files.savePersona(String(body.text ?? ''), body.hash, portrait);
      return { ...this.after(), hash: savedHash, avatarUrl: avatarUrl() };
    });
    const promptSnapshot = () => this.files.prompt(text => maskInlineData(redactActionText(text, this.allKnownSecrets())));
    this.on('GET', '/api/prompt', promptSnapshot);
    this.on('PUT', '/api/prompt', ({ body }) => {
      this.files.savePrompt(String(body.text ?? ''), body.hash);
      return { ...this.after(), prompt: promptSnapshot() };
    });
    this.on('DELETE', '/api/prompt', ({ body }) => {
      this.files.resetPrompt(body.hash);
      return { ...this.after(), prompt: promptSnapshot() };
    });
    this.on('GET', '/api/context/breakdown', ({ url }) => {
      const current = this.current();
      return this.reader.contextBreakdown({
        contextBudget: contextWindow(current.config), secrets: () => this.allKnownSecrets(current),
        includeItems: url.searchParams.get('summary') !== '1',
      });
    });
    this.on('POST', '/api/prompt/preview', async ({ body }) => {
      const { raw, config } = this.current();
      const persona = typeof body.persona === 'string' ? body.persona : config?.persona ?? this.files.persona().text;
      const template = typeof body.template === 'string' ? body.template : config?.systemPrompt;
      assertNotCredentialDocument(persona);
      if (template !== undefined) assertNotCredentialDocument(template);
      let activities: ActivityPrompt[] = [], platformNotes: string[] = [], pluginSource: 'running' | 'builtin' | 'unavailable' = 'unavailable';
      let deferredTools: DeferredTool[] = [];
      try {
        activities = await this.callDaemon({ args: ['apps', 'prompts'] }) as ActivityPrompt[];
        // Older daemons can still supply the contributions they know about.
        platformNotes = await this.callDaemon({ args: ['apps', 'notes'] }).catch(() => []) as string[];
        deferredTools = await this.callDaemon({ args: ['apps', 'deferred'] }).catch(() => []) as DeferredTool[];
        pluginSource = 'running';
      } catch {
        // Never import external app code in the management process just to render a preview.
        if (config) {
          const inspected = inspectConfig(config, this.files.credentials().get);
          activities = inspected.activityPrompts;
          platformNotes = inspected.platformNotes;
          deferredTools = inspected.deferredTools;
          pluginSource = 'builtin';
        }
      }
      const secrets = this.allKnownSecrets({ raw, config });
      const clean = (value: string) => maskInlineData(redactActionText(value, secrets));
      activities = activities.map(({ plugin, activity, instructions, tools }) =>
        ({ plugin: clean(plugin), activity: clean(activity), instructions: clean(instructions), tools: tools.map(clean) }));
      platformNotes = platformNotes.map(clean);
      deferredTools = deferredTools.map(({ name, summary }) => ({ name: clean(name), summary: clean(summary) }));
      const prompt = itemizeSystemPrompt({
        persona: clean(persona), life: { allowFiction: Boolean(config?.life.allowFiction ?? raw.life?.allowFiction ?? true) },
        systemPrompt: template === undefined ? undefined : clean(template),
        systemPolicy: template === undefined && config?.systemPolicy !== undefined ? clean(config.systemPolicy) : undefined,
      }, activities, deferredTools, platformNotes, contextWindow(config));
      return {
        ...prompt, chars: prompt.totalChars, tokens: prompt.totalTokens, activities, platformNotes, pluginSource, deferredTools,
        budget: { contextBudget: prompt.contextBudget, budgetShare: prompt.budgetShare },
      };
    });

    const listApps = async () => {
      const { raw, config, error } = this.current();
      const configHash = (() => { try { return hash(this.files.configText()); } catch { return ''; } })();
      let running: AppManagerStatus | null = null;
      let runtimeError: string | undefined;
      try { running = await this.callDaemon({ args: ['apps', 'status'] }) as AppManagerStatus; }
      catch (err) { runtimeError = errorText(err); }

      const daemonRunning = Boolean(running) || (await this.probeDaemon()).running;
      const baseDir = dirname(this.files.configPath);
      const appsDirectory = config?.appsDirectory ?? resolve(baseDir, typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
      const appsDataDirectory = config?.appsDataDirectory ?? resolve(baseDir, typeof raw.appsDataDirectory === 'string' && raw.appsDataDirectory.trim() ? raw.appsDataDirectory : 'data/apps');
      const appReloadTimeoutMs = config?.appReloadTimeoutMs ?? (typeof raw.appReloadTimeoutMs === 'number' ? raw.appReloadTimeoutMs : 120_000);

      // Strictly static discovery (app.json + catalog.json): never executes external index.mjs (ADR-0020).
      const registry = createConfigAppRegistry(appsDirectory);
      const discoveredEntries = registry.list();
      const diagnostics = registry.diagnostics();
      const metadata = Object.fromEntries(discoveredEntries.map(entry => [entry.id, entry.manifest]));
      const errors = Object.fromEntries(diagnostics.map(diag => [diag.id, diag.error]));

      const { info: updateInfo } = officialPackageUpdates(this.desktopMeta.bundledAppsDir, appsDirectory);
      const templates = discoveredEntries.map(entry => {
        const update = updateInfo(entry.id, entry.manifest.version);
        const providerTokenEnvs = entry.manifest.traits?.credential?.providerDefaultEnvs;
        return {
          id: entry.id,
          origin: entry.origin,
          manifest: entry.manifest,
          traits: entry.traits,
          tokenPolicy: appCredentialPolicy(entry.manifest, entry.id),
          ...(providerTokenEnvs ? { providerTokenEnvs } : {}),
          category: entry.manifest.category ?? 'utility',
          provides: entry.manifest.provides ?? [],
          requires: entry.manifest.requires ?? [],
          permissions: entry.manifest.permissions ?? null,
          views: entry.manifest.views ?? [],
          hasCatalog: Boolean(entry.catalog),
          catalogActionCount: entry.catalog?.actions.length ?? 0,
          catalogSource: entry.catalog?.source ?? null,
          ...(entry.catalogError ? { catalogError: entry.catalogError } : {}),
          directory: entry.directory ?? null,
          ...update,
        };
      });

      const rawAppsObj: Record<string, unknown> = isPlainObject(raw.apps) ? raw.apps : {};
      const inspected = config ? this.continuity(config) : null;
      const inspectedInstanceTools = config ? this.inspected?.result.instanceTools : undefined;

      // Read credential status metadata only (masked value / source / set boolean — never raw secret values).
      const credRefs = appCredentialReferences({ appsDirectory, apps: config?.apps ?? (rawAppsObj as Record<string, any>) }, registry);
      const credNames = new Set<string>([
        ...credRefs.map(ref => ref.name),
        ...declaredFallbackCredentialNames(discoveredEntries),
      ]);
      for (const value of Object.values(rawAppsObj)) {
        if (isPlainObject(value) && typeof value.tokenEnv === 'string' && CREDENTIAL_ENV_PATTERN.test(value.tokenEnv)) {
          credNames.add(value.tokenEnv);
        }
      }
      const credentials = this.files.credentials();
      const credStatusMap = new Map(
        credentials.list([...credNames]).map(item => [
          item.name,
          { name: item.name, set: item.set, source: item.source, writable: item.writable, maskedValue: item.value },
        ]),
      );
      const resolveCredStatus = (name: string) => {
        const cached = credStatusMap.get(name);
        if (cached) return cached;
        const item = credentials.list([name]).find(entry => entry.name === name);
        const status = item
          ? { name: item.name, set: item.set, source: item.source, writable: item.writable, maskedValue: item.value }
          : { name, set: false, source: 'missing' as const, writable: true, maskedValue: '' };
        credStatusMap.set(name, status);
        return status;
      };

      const runningMap = new Map((running?.apps ?? []).map(app => [app.instanceId, app]));
      const orderedIds: string[] = [];
      const seenIds = new Set<string>();
      const pushId = (id: string) => { if (!seenIds.has(id)) { seenIds.add(id); orderedIds.push(id); } };

      for (const id of Object.keys(rawAppsObj)) pushId(id);
      for (const entry of discoveredEntries) {
        if (!entry.traits.multiInstance && entry.manifest.defaultEnabled === true) pushId(entry.id);
      }
      for (const live of running?.apps ?? []) pushId(live.instanceId);

      const instances = orderedIds.map(instanceId => {
        const rawEntry = Object.hasOwn(rawAppsObj, instanceId) ? rawAppsObj[instanceId] : undefined;
        const rawObj: Record<string, unknown> = isPlainObject(rawEntry) ? rawEntry : {};
        const cfgEntry = config?.apps[instanceId];
        const live = runningMap.get(instanceId);
        const appId = cfgEntry?.app
          ?? (typeof rawObj.app === 'string' && rawObj.app.trim() ? rawObj.app.trim() : undefined)
          ?? live?.appId
          ?? instanceId;
        const regEntry = registry.get(appId);
        const traits: ResolvedAppTraits = regEntry?.traits ?? {
          multiInstance: false,
          reload: live?.reload ?? 'hot',
          essential: live?.essential ?? false,
        };
        const configured = Object.hasOwn(rawAppsObj, instanceId);
        const autoEnabled = !configured && Boolean(regEntry && !regEntry.traits.multiInstance && regEntry.manifest.defaultEnabled === true);
        const removedFromConfig = !configured && !autoEnabled && Boolean(live);
        const enabled = cfgEntry
          ? cfgEntry.enabled
          : typeof rawEntry === 'boolean'
            ? rawEntry
            : isPlainObject(rawEntry)
              ? (typeof rawEntry.enabled === 'boolean' ? rawEntry.enabled : true)
              : autoEnabled
                ? true
                : false;
        const essential = cfgEntry?.essential
          ?? (typeof rawObj.essential === 'boolean' ? rawObj.essential : undefined)
          ?? live?.essential
          ?? traits.essential;
        const essentialOverride = cfgEntry?.essential !== undefined
          ? cfgEntry.essential
          : (typeof rawObj.essential === 'boolean' ? rawObj.essential : null);
        const accountId = cfgEntry?.accountId
          ?? (typeof rawObj.accountId === 'string' && rawObj.accountId.trim() ? rawObj.accountId.trim() : undefined)
          ?? live?.account?.accountId
          ?? null;
        const account = traits.account && accountId
          ? { platform: traits.account.platform, accountId }
          : (live?.account ?? null);

        const rawSettings = isPlainObject(rawObj.settings) ? structuredClone(rawObj.settings) : {};
        const settings = mergeAppSettings(regEntry?.manifest.defaults, rawSettings);
        const rawTokenEnv = typeof rawObj.tokenEnv === 'string' && rawObj.tokenEnv.trim() ? rawObj.tokenEnv.trim() : null;
        const tokenEnv = resolveInstanceTokenEnv(appId, regEntry, rawObj, settings);
        const tokenStatus = tokenEnv ? resolveCredStatus(tokenEnv) : null;

        let tools: { allow: '*' | string[]; deny: string[] } = { allow: '*', deny: [] };
        if (cfgEntry) {
          tools = cfgEntry.tools;
        } else if (rawObj.tools !== undefined) {
          try { tools = normalizeToolPermissions(rawObj.tools); } catch { /* fallback for invalid draft */ }
        }

        const hasCatalog = Boolean(regEntry?.catalog);
        const catalogActionCount = regEntry?.catalog?.actions.length ?? 0;
        const defaultDeny = new Set(regEntry?.catalog?.defaultDeny);
        const allowedOperations = regEntry?.catalog?.actions.filter(action => permitsCatalogOperation(tools, action.name, defaultDeny));
        const allowedOperationCount = allowedOperations?.length ?? null;

        let toolNames: string[] = [];
        if (enabled) {
          if (regEntry?.origin === 'builtin' && inspectedInstanceTools?.[instanceId]) {
            toolNames = inspectedInstanceTools[instanceId]!;
          } else if (allowedOperations) {
            toolNames = allowedOperations.map(action => formatAppToolName(instanceId, action.name, traits.multiInstance));
          }
        }

        const reloadMode = live?.reload ?? traits.reload ?? 'hot';
        const restartRequired = live ? live.restartRequired : reloadMode === 'restart';
        const pending = live?.pending ?? false;
        const state = daemonRunning
          ? (live ? live.state : (enabled ? 'unloaded' : 'disabled'))
          : (regEntry?.catalogError && enabled ? 'failed' : enabled ? 'stopped' : 'disabled');
        const instanceError = live?.error
          ?? regEntry?.catalogError
          ?? (!regEntry ? (registry.error(appId) ?? `Unknown app "${appId}".`) : null);

        return {
          instanceId,
          appId,
          origin: regEntry?.origin ?? live?.origin ?? 'unknown',
          name: regEntry?.manifest.name ?? live?.name ?? appId,
          version: regEntry?.manifest.version ?? live?.version ?? (regEntry?.origin === 'builtin' ? 'built-in' : null),
          description: regEntry?.manifest.description ?? '',
          category: regEntry?.manifest.category ?? live?.category ?? 'utility',
          configured,
          autoEnabled,
          removedFromConfig,
          enabled,
          essential,
          essentialOverride,
          account,
          accountId,
          tokenEnv,
          rawTokenEnv,
          tokenStatus,
          tools,
          settings,
          rawSettings,
          traits,
          provides: regEntry?.manifest.provides ?? [],
          requires: regEntry?.manifest.requires ?? [],
          permissions: regEntry?.manifest.permissions ?? null,
          views: regEntry?.manifest.views ?? [],
          hasCatalog,
          catalogActionCount,
          allowedOperationCount,
          reloadMode,
          restartRequired,
          pending,
          state,
          loadedAt: live?.loadedAt ?? null,
          error: instanceError,
          toolCount: toolNames.length,
          toolNames,
        };
      });

      const configuredInstances = Object.keys(config?.apps ?? rawAppsObj);
      const ids = [...new Set([...BUILTIN_APP_IDS, ...discoveredEntries.map(entry => entry.id), ...configuredInstances, ...(running?.apps.map(app => app.instanceId) ?? [])])];

      return {
        templates,
        instances,
        diagnostics,
        daemonRunning,
        appsDirectory,
        appsDataDirectory,
        appReloadTimeoutMs,
        configHash,
        // Existing compatibility fields retained for seamless consumers and tests:
        ids,
        metadata,
        errors,
        builtinIds: [...BUILTIN_APP_IDS],
        discovered: discoveredEntries,
        configured: config?.apps ?? raw.apps ?? {},
        switches: config?.apps ?? raw.apps ?? {},
        inspected,
        error: error ?? null,
        running,
        runtimeError,
        directory: appsDirectory,
      };
    };

    const reloadApps = async ({ body }: { body: any }) => {
      const target = body.target ?? body.id ?? 'all';
      if (typeof target !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(target)) {
        throw new HttpError(400, 'Invalid app or instance ID.');
      }
      const result = await this.control(['apps', 'reload', target]) as AppReloadResult;
      const results: { instanceId: string; status: 'reloaded' | 'restart_required' | 'error'; reason?: string; error?: string }[] = [];
      for (const instanceId of result.changed ?? []) {
        results.push({ instanceId, status: 'reloaded' });
      }
      for (const instanceId of result.skippedRestartRequired ?? []) {
        results.push({
          instanceId,
          status: 'restart_required',
          ...(result.reason ? { reason: result.reason } : {}),
        });
      }
      if (result.status === 'failed') {
        results.push({
          instanceId: result.target,
          status: 'error',
          ...(result.error ? { error: result.error } : {}),
        });
      }
      this.inspected = undefined;
      return {
        ...result,
        reloaded: result.changed ?? [],
        results,
      };
    };

    const loadCatalog = (appId: string | undefined) => {
      if (!appId) throw new HttpError(404, 'Unknown app.');
      const { raw, config } = this.current();
      const appsDir = config?.appsDirectory ?? resolve(dirname(this.files.configPath), typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
      const registry = createConfigAppRegistry(appsDir);
      if (!registry.has(appId)) throw new HttpError(404, `Unknown app "${appId}".`);
      const catalog = registry.catalog(appId);
      if (!catalog) throw new HttpError(404, `No static catalog available for app "${appId}".`);
      return catalog;
    };

    const createAppInstanceConfig = ({ body }: { body: any }) => {
      const raw = this.files.raw();
      const appsDir = resolve(dirname(this.files.configPath), typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
      const registry = createConfigAppRegistry(appsDir);
      const appId = typeof body.app === 'string' ? body.app.trim() : '';
      const instanceId = typeof body.instanceId === 'string' ? body.instanceId.trim() : '';
      if (!appId) throw new HttpError(400, 'app is required.');
      const entry = registry.get(appId);
      if (!entry) {
        const discoveryError = registry.error(appId);
        throw new HttpError(400, discoveryError ? `App "${appId}" failed discovery: ${discoveryError}` : `Unknown app "${appId}".`);
      }
      assertValidInstanceId(instanceId, entry.id, entry.traits.multiInstance);

      const currentApps: Record<string, unknown> = isPlainObject(raw.apps) ? { ...raw.apps } : {};
      if (Object.hasOwn(currentApps, instanceId)) {
        throw new HttpError(409, `App instance "${instanceId}" already exists.`);
      }
      const nextInstancePayload = buildAppInstancePayload(entry.id, undefined, body, true);
      assertEssentialInstanceCredentials(entry, instanceId, nextInstancePayload, this.files.credentials());
      currentApps[instanceId] = nextInstancePayload;
      const nextRaw = { ...raw, apps: currentApps };
      const saved = this.files.saveConfig(nextRaw, typeof body.hash === 'string' ? body.hash : undefined);
      this.inspected = undefined;
      return {
        instanceId,
        instance: saved.apps[instanceId],
        hash: hash(this.files.configText()),
        context: this.continuity(saved),
        reloadMode: entry.traits.reload,
        restartRequired: entry.traits.reload === 'restart',
      };
    };

    const updateAppInstanceConfig = ({ params, body }: { params: string[]; body: any }) => {
      const instanceId = decoded(params[0]!);
      if (!instanceId) throw new HttpError(400, 'Invalid instance ID.');
      const raw = this.files.raw();
      const appsDir = resolve(dirname(this.files.configPath), typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
      const registry = createConfigAppRegistry(appsDir);
      const currentApps: Record<string, unknown> = isPlainObject(raw.apps) ? { ...raw.apps } : {};
      const existsInConfig = Object.hasOwn(currentApps, instanceId);
      const existing = existsInConfig ? currentApps[instanceId] : undefined;

      let appId: string;
      if (existsInConfig) {
        appId = isPlainObject(existing) && typeof existing.app === 'string' && existing.app.trim()
          ? existing.app.trim()
          : instanceId;
        if (typeof body.app === 'string' && body.app.trim() && body.app.trim() !== appId) {
          throw new HttpError(400, `Cannot change app type of existing instance "${instanceId}" from "${appId}" to "${body.app}".`);
        }
      } else {
        const singleton = registry.get(instanceId);
        if (!singleton || singleton.traits.multiInstance) {
          throw new HttpError(404, `App instance "${instanceId}" was not found.`);
        }
        appId = singleton.id;
      }

      const entry = registry.get(appId);
      if (!entry) {
        const discoveryError = registry.error(appId);
        throw new HttpError(400, discoveryError ? `App "${appId}" failed discovery: ${discoveryError}` : `Unknown app "${appId}".`);
      }

      const nextInstancePayload = buildAppInstancePayload(entry.id, existing, body, !existsInConfig);
      assertEssentialInstanceCredentials(entry, instanceId, nextInstancePayload, this.files.credentials());
      currentApps[instanceId] = nextInstancePayload;
      const nextRaw = { ...raw, apps: currentApps };
      const saved = this.files.saveConfig(nextRaw, typeof body.hash === 'string' ? body.hash : undefined);
      this.inspected = undefined;
      return {
        instanceId,
        instance: saved.apps[instanceId],
        hash: hash(this.files.configText()),
        context: this.continuity(saved),
        reloadMode: entry.traits.reload,
        restartRequired: entry.traits.reload === 'restart',
      };
    };

    const deleteAppInstanceConfig = ({ params, body }: { params: string[]; body: any }) => {
      const instanceId = decoded(params[0]!);
      if (!instanceId) throw new HttpError(400, 'Invalid instance ID.');
      const raw = this.files.raw();
      const currentApps: Record<string, unknown> = isPlainObject(raw.apps) ? { ...raw.apps } : {};
      if (!Object.hasOwn(currentApps, instanceId)) {
        throw new HttpError(404, `App instance "${instanceId}" was not found.`);
      }
      const existing = currentApps[instanceId];
      const appId = isPlainObject(existing) && typeof existing.app === 'string' && existing.app.trim()
        ? existing.app.trim()
        : instanceId;
      const appsDir = resolve(dirname(this.files.configPath), typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
      const registry = createConfigAppRegistry(appsDir);
      const entry = registry.get(appId);
      if (entry && !entry.traits.multiInstance) {
        throw new HttpError(400, `Singleton app "${instanceId}" cannot be deleted; disable it instead.`);
      }

      delete currentApps[instanceId];
      const nextRaw = { ...raw, apps: currentApps };
      const saved = this.files.saveConfig(nextRaw, typeof body.hash === 'string' ? body.hash : undefined);
      this.inspected = undefined;
      return {
        deleted: true,
        instanceId,
        hash: hash(this.files.configText()),
        context: this.continuity(saved),
        reloadMode: entry?.traits.reload ?? 'hot',
        restartRequired: entry?.traits.reload === 'restart',
      };
    };

    const resolveStaticInstance = (rawInstanceId: string | undefined) => {
      if (!rawInstanceId || rawInstanceId === 'all' || rawInstanceId.includes('__') || !INSTANCE_PATH_ID_RE.test(rawInstanceId)) {
        throw new HttpError(400, 'Invalid app instance ID.');
      }
      const { raw, config } = this.current();
      const appsDir = config?.appsDirectory ?? resolve(dirname(this.files.configPath), typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
      // Strictly static discovery (`app.json` only — ADR-0020: never executes external app code).
      const registry = createConfigAppRegistry(appsDir);
      const rawAppsObj: Record<string, unknown> = isPlainObject(raw.apps) ? raw.apps : {};
      const cfgEntry = config?.apps[rawInstanceId];
      let appId: string | undefined;
      let enabled = false;

      if (cfgEntry) {
        appId = cfgEntry.app;
        enabled = cfgEntry.enabled;
      } else if (Object.hasOwn(rawAppsObj, rawInstanceId)) {
        const rawEntry = rawAppsObj[rawInstanceId];
        if (typeof rawEntry === 'boolean') {
          appId = rawInstanceId;
          enabled = rawEntry;
        } else if (isPlainObject(rawEntry)) {
          appId = typeof rawEntry.app === 'string' && rawEntry.app.trim() ? rawEntry.app.trim() : rawInstanceId;
          enabled = typeof rawEntry.enabled === 'boolean' ? rawEntry.enabled : true;
        } else {
          appId = rawInstanceId;
          enabled = false;
        }
      } else {
        const singleton = registry.get(rawInstanceId);
        if (singleton && !singleton.traits.multiInstance && singleton.manifest.defaultEnabled === true) {
          appId = singleton.id;
          enabled = true;
        }
      }

      if (!appId) throw new HttpError(404, `Unknown app instance "${rawInstanceId}".`);
      const entry = registry.get(appId);
      if (!entry) {
        const regError = registry.error(appId);
        if (regError) throw new HttpError(400, `Invalid manifest for app "${appId}": ${regError}`);
        throw new HttpError(404, `Unknown app "${appId}" for instance "${rawInstanceId}".`);
      }
      return { instanceId: rawInstanceId, appId: entry.id, enabled, entry, raw, config };
    };

    const rethrowManageConflict = (error: unknown): never => {
      const message = errorText(error);
      if (message.includes('does not match expected app') || message.includes('is unavailable for management')) {
        throw new HttpError(409, `${message} / 请先重载或重启常驻进程后再试。`);
      }
      throw error;
    };

    const viewAppInstance = async ({ params, url }: { params: string[]; url: URL }) => {
      const instanceId = decoded(params[0]!);
      const viewId = decoded(params[1]!);
      if (!instanceId) throw new HttpError(400, 'Invalid app instance ID.');
      if (!viewId || !VIEW_ID_PATTERN.test(viewId)) throw new HttpError(400, 'Invalid view ID.');
      if (url.searchParams.has('command') || url.searchParams.has('manageCommand')) {
        throw new HttpError(400, 'Arbitrary management commands are not allowed; views use only manifest-declared commands.');
      }

      const { entry } = resolveStaticInstance(instanceId);
      const view = (entry.manifest.views ?? []).find(candidate => candidate.id === viewId);
      if (!view) throw new HttpError(404, `View "${viewId}" is not declared by app "${entry.id}".`);
      if (!MANAGE_COMMAND_PATTERN.test(view.manageCommand) || !VIEW_MANAGE_COMMAND_PATTERN.test(view.manageCommand)) {
        throw new HttpError(
          400,
          `Manifest manageCommand "${view.manageCommand}" for view "${viewId}" is not an allowed read-only command. / 视图 "${viewId}" 声明的 manageCommand "${view.manageCommand}" 不是允许的只读命令。`,
        );
      }

      const viewArgs: Record<string, unknown> = {};
      if (url.searchParams.has('query')) {
        const query = url.searchParams.get('query') ?? '';
        if (query.length > 200 || query.includes('\0')) throw new HttpError(400, 'Invalid query parameter.');
        if (query) viewArgs.query = query;
      }
      if (url.searchParams.has('limit')) {
        const rawLimit = url.searchParams.get('limit') ?? '';
        const limit = Number(rawLimit);
        if (!rawLimit.trim() || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
          throw new HttpError(400, 'limit must be an integer between 1 and 200.');
        }
        viewArgs.limit = limit;
      }
      if (url.searchParams.has('offset')) {
        const rawOffset = url.searchParams.get('offset') ?? '';
        const offset = Number(rawOffset);
        if (!rawOffset.trim() || !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
          throw new HttpError(400, 'offset must be a non-negative integer (<= 100000).');
        }
        viewArgs.offset = offset;
      }
      if (url.searchParams.has('id')) {
        const id = url.searchParams.get('id') ?? '';
        if (id.length > 256 || id.includes('\0')) throw new HttpError(400, 'Invalid id parameter.');
        if (id) viewArgs.id = id;
      }
      if (url.searchParams.has('roomId')) {
        const roomId = url.searchParams.get('roomId') ?? '';
        if (roomId.length > 64 || /[\0\r\n]/.test(roomId)) throw new HttpError(400, 'Invalid roomId parameter.');
        if (roomId) viewArgs.roomId = roomId;
      }

      try {
        const data = await this.callDaemon({
          args: ['apps', 'manage', '--read-only', '--expect-app', entry.id, instanceId, view.manageCommand, JSON.stringify(viewArgs)],
        });
        return { instanceId, appId: entry.id, view, data };
      } catch (error) {
        if (isDaemonOfflineError(error)) {
          throw new HttpError(
            503,
            'The daemon is offline. Start it to view app content. / 请启动常驻进程后查看应用内容。',
          );
        }
        rethrowManageConflict(error);
      }
    };

    const readAppInstanceItem = async ({ params, url }: { params: string[]; url: URL }) => {
      const instanceId = decoded(params[0]!);
      if (!instanceId) throw new HttpError(400, 'Invalid app instance ID.');
      if (url.searchParams.has('command') || url.searchParams.has('manageCommand')) {
        throw new HttpError(400, 'Arbitrary management commands are not allowed; this endpoint only invokes read-only "read".');
      }

      const { entry } = resolveStaticInstance(instanceId);
      const rawPath = url.searchParams.get('path') ?? url.searchParams.get('id') ?? '';
      if (!rawPath || rawPath.length > 256 || /[\0\r\n\\]/.test(rawPath) || rawPath.startsWith('/')) {
        throw new HttpError(400, 'A safe relative path parameter is required.');
      }
      if (rawPath.split('/').some(seg => !seg || seg === '.' || seg === '..' || seg.includes('..'))) {
        throw new HttpError(400, 'path must not contain traversal or empty segments.');
      }

      const readArgs: Record<string, unknown> = { path: rawPath };
      if (url.searchParams.has('offset')) {
        const rawOffset = url.searchParams.get('offset') ?? '';
        const offset = Number(rawOffset);
        if (!rawOffset.trim() || !Number.isSafeInteger(offset) || offset < 0 || offset > 10_000_000) {
          throw new HttpError(400, 'offset must be a non-negative integer.');
        }
        readArgs.offset = offset;
      }
      if (url.searchParams.has('limit')) {
        const rawLimit = url.searchParams.get('limit') ?? '';
        const limit = Number(rawLimit);
        if (!rawLimit.trim() || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_APP_READ_LIMIT) {
          throw new HttpError(400, `limit must be an integer between 1 and ${MAX_APP_READ_LIMIT}.`);
        }
        readArgs.limit = limit;
      }

      try {
        // Strictly passes `--read-only` and hardcoded command `read` so non-read-only commands can never execute.
        const data = await this.callDaemon({
          args: ['apps', 'manage', '--read-only', '--expect-app', entry.id, instanceId, 'read', JSON.stringify(readArgs)],
        });
        return { instanceId, appId: entry.id, data };
      } catch (error) {
        if (isDaemonOfflineError(error)) {
          throw new HttpError(
            503,
            'The daemon is offline. Start it to read app items. / 请启动常驻进程后读取内容。',
          );
        }
        const message = errorText(error);
        if (message.includes('is not read-only')) {
          throw new HttpError(403, message);
        }
        if (message.includes('Unknown management command') || message.includes('does not exist')) {
          throw new HttpError(404, message);
        }
        rethrowManageConflict(error);
      }
    };

    const appsDataDirectoryFor = (config: Config | undefined, raw: Record<string, any>) => config?.appsDataDirectory ?? resolve(
      dirname(this.files.configPath),
      typeof raw.appsDataDirectory === 'string' && raw.appsDataDirectory.trim() ? raw.appsDataDirectory.trim() : 'data/apps',
    );

    const readDescriptorViaDaemon = async (
      instanceId: string,
      appId: string,
      mediaCommand: string,
      mediaId: string,
      appsDataDir: string,
    ): Promise<BinaryMedia> => {
      let descriptor: unknown;
      try {
        descriptor = await this.callDaemon({
          args: ['apps', 'manage', '--read-only', '--expect-app', appId, instanceId, mediaCommand, JSON.stringify({ id: mediaId })],
        });
      } catch (error) {
        if (isDaemonOfflineError(error)) {
          throw new HttpError(
            503,
            'The daemon is offline. Start it to stream app media. / 请启动常驻进程后播放应用媒体。',
          );
        }
        const message = errorText(error);
        if (message.includes('is not read-only')) throw new HttpError(403, message);
        if (message.includes('Unknown management command') || message.includes('does not exist')) throw new HttpError(404, message);
        rethrowManageConflict(error);
      }
      const media = readVerifiedAppAudio(appsDataDir, instanceId, descriptor);
      if (!media) throw new HttpError(404, 'Media item not found.');
      return media;
    };

    const readAppViewMedia = async ({ params, url }: { params: string[]; url: URL }) => {
      if (url.searchParams.has('command') || url.searchParams.has('manageCommand') || url.searchParams.has('mediaCommand')) {
        throw new HttpError(400, 'Arbitrary management commands are not allowed; views use only manifest-declared commands.');
      }
      const instanceId = decoded(params[0]!);
      const viewId = decoded(params[1]!);
      const mediaId = decoded(params[2]!);
      if (!instanceId) throw new HttpError(400, 'Invalid app instance ID.');
      if (!viewId || !VIEW_ID_PATTERN.test(viewId)) throw new HttpError(400, 'Invalid view ID.');
      if (!isValidAppMediaId(mediaId)) throw new HttpError(400, 'Invalid media ID.');

      const { entry, config, raw } = resolveStaticInstance(instanceId);
      const view = (entry.manifest.views ?? []).find(candidate => candidate.id === viewId);
      if (!view) throw new HttpError(404, `View "${viewId}" is not declared by app "${entry.id}".`);
      if (!view.mediaCommand) throw new HttpError(404, `View "${viewId}" does not declare read-only media access.`);
      if (!MANAGE_COMMAND_PATTERN.test(view.mediaCommand) || !VIEW_MANAGE_COMMAND_PATTERN.test(view.mediaCommand)) {
        throw new HttpError(400, `Manifest mediaCommand "${view.mediaCommand}" for view "${viewId}" is not an allowed read-only command.`);
      }
      return readDescriptorViaDaemon(instanceId, entry.id, view.mediaCommand, mediaId, appsDataDirectoryFor(config, raw));
    };

    // Legacy `/api/apps/:instanceId/voice/:voiceId` route: delegates to the generic read-only
    // media contract whenever declared & online, and isolates pre-mediaCommand / offline compatibility.
    const readLegacyVoiceRoute = async ({ params }: { params: string[] }) => {
      const { instanceId, entry, config, raw } = resolveStaticInstance(decoded(params[0]!));
      const audioView = findAudioMediaView(entry);
      const isLegacyVoice = isLegacyVoiceCompatApp(entry);
      if (!audioView && !isLegacyVoice) {
        throw new HttpError(400, `App instance "${instanceId}" (${entry.id}) does not expose voice audio.`);
      }
      const voiceId = decoded(params[1]!);
      if (!voiceId || !LOCAL_VOICE_REF_RE.test(voiceId)) {
        throw new HttpError(400, 'Invalid voice clip ID (expected voice:<uuid>).');
      }
      const appsDataDir = appsDataDirectoryFor(config, raw);
      if (audioView?.mediaCommand && MANAGE_COMMAND_PATTERN.test(audioView.mediaCommand) && VIEW_MANAGE_COMMAND_PATTERN.test(audioView.mediaCommand)) {
        try {
          return await readDescriptorViaDaemon(instanceId, entry.id, audioView.mediaCommand, voiceId, appsDataDir);
        } catch (error) {
          if (!(error instanceof HttpError && error.status === 503 && isLegacyVoice)) throw error;
        }
      }
      const legacy = isLegacyVoice
        ? readLegacyVoiceCompatClip({ databasePath: this.paths.database, appsDataDir, instanceId, voiceId })
        : undefined;
      if (!legacy) throw new HttpError(404, 'Voice clip not found.');
      return legacy;
    };

    const localChat = (encodedId: string) => {
      const { instanceId, entry, enabled, raw, config } = resolveStaticInstance(decoded(encodedId));
      if (entry.id !== 'local-chat') {
        throw new HttpError(400, `App instance "${instanceId}" (${entry.id}) is not a local-chat instance.`);
      }
      if (!enabled) {
        throw new HttpError(409, `Local Chat instance "${instanceId}" is disabled.`);
      }
      const root = config?.appsDataDirectory ?? resolve(dirname(this.files.configPath),
        typeof raw.appsDataDirectory === 'string' && raw.appsDataDirectory.trim() ? raw.appsDataDirectory : 'data/apps');
      return { instanceId, entry, root, config, raw };
    };

    this.on('POST', '/api/apps/:instanceId/local-chat/uploads', ({ params, body }) => {
      const { root, instanceId } = localChat(params[0]!);
      return stageLocalImage(root, instanceId, body);
    });

    this.on('GET', '/api/apps/:instanceId/local-chat/media/:file', async ({ params }) => {
      const { root, instanceId, config } = localChat(params[0]!);
      const file = decoded(params[1]!);
      const account = config?.apps[instanceId]?.accountId;
      const missing = new HttpError(404, 'Local media not found.');
      if (!file || !account || !config || (!LOCAL_IMAGE_TOKEN.test(file) && !LOCAL_VOICE_REF_RE.test(file))) throw missing;
      let db: DatabaseSync | undefined;
      try {
        // Offline forget can remove evidence before the next App startup. Always
        // require the original event as well as the private file, even then.
        db = new DatabaseSync(this.paths.database, { readOnly: true });
        if (LOCAL_VOICE_REF_RE.test(file)) {
          if (!hasAuthorizedLocalChatVoiceRef(db, config, instanceId, file)) throw missing;
          const registry = createConfigAppRegistry(config.appsDirectory);
          for (const [id, inst] of Object.entries(config.apps)) {
            if (!inst.enabled) continue;
            const targetEntry = registry.get(inst.app);
            const audioView = targetEntry && findAudioMediaView(targetEntry);
            if (!targetEntry || !audioView?.mediaCommand) continue;
            try {
              return await readDescriptorViaDaemon(id, targetEntry.id, audioView.mediaCommand, file, config.appsDataDirectory);
            } catch (error) {
              if (error instanceof HttpError && (error.status === 404 || error.status === 409 || error.status === 503)) continue;
              throw error;
            }
          }
          const clip = readLegacyLocalChatVoiceFallback(db, config, file);
          if (!clip) throw missing;
          return clip;
        }
        const owner = readSetting<Record<string, { messageId: string }>>(db, `app:${instanceId}:uploadOwners`, {})[file];
        if (!owner || !db.prepare(`SELECT 1 FROM events e, json_each(e.payload, '$.images') image
          WHERE e.source_key=? AND json_extract(e.source,'$.instance')=? AND json_extract(image.value,'$.ref')=?`)
          .get(`adapter:local:${account}:msg:${owner.messageId}`, instanceId, `local-upload:${instanceId}:${file}`)) throw missing;
        const data = readLocalMedia(safeMediaDirectory(root, [instanceId, 'uploads']), file, LOCAL_IMAGE_LIMIT);
        const mimeType = data && localImageType(data);
        const ext = extname(file).slice(1).toLowerCase();
        if (!data || mimeType !== 'image/' + (ext === 'jpg' ? 'jpeg' : ext)) throw missing;
        return new BinaryMedia(data, mimeType);
      } catch { throw missing; }
      finally { db?.close(); }
    });

    // Only validated social fields cross the daemon boundary (ADR-0003).
    const sendLocalChat = async ({ params, body }: Parameters<Handler>[0], expectedBinding?: string) => {
      const { instanceId, entry, config, raw } = localChat(params[0]!);
      if (!isPlainObject(body)) throw new HttpError(400, 'Request body must be a JSON object.');
      const tokens = body.uploadTokens === undefined ? [] : body.uploadTokens;
      if (!Array.isArray(tokens) || tokens.length > 4 || new Set(tokens).size !== tokens.length
        || tokens.some(item => typeof item !== 'string' || !LOCAL_IMAGE_TOKEN.test(item))) {
        throw new HttpError(400, 'Provide at most four distinct image tokens.');
      }
      if (body.text !== undefined && typeof body.text !== 'string') throw new HttpError(400, 'Message text must be a string.');
      const text = body.text?.trim() ?? '';
      if (!text && !tokens.length) throw new HttpError(400, 'Provide text or an image.');
      if (text.length > 4000) throw new HttpError(400, 'Message text must be at most 4000 characters.');

      const payload: Record<string, unknown> = { text };
      if (tokens.length) payload.uploadTokens = tokens;
      if (body.roomType !== undefined) {
        if (body.roomType !== 'private' && body.roomType !== 'group') throw new HttpError(400, 'Invalid roomType.');
        payload.roomType = body.roomType;
      }
      if (body.addressed !== undefined) {
        if (typeof body.addressed !== 'boolean') throw new HttpError(400, 'Invalid addressed flag.');
        payload.addressed = body.addressed;
      }
      if (text.includes(`@${this.identityName(config, raw)}`)) payload.addressed = true;
      for (const [field, maxLen, pattern] of [
        ['roomId', 64, /^[a-zA-Z0-9_-]{1,64}$/],
        ['senderId', 64, /^[a-zA-Z0-9_-]{1,64}$/],
        ['senderName', 64, null],
      ] as const) {
        if (body[field] === undefined || body[field] === null) continue;
        if (typeof body[field] !== 'string') throw new HttpError(400, `${field} must be a string.`);
        const value = body[field].trim();
        if (value.length > maxLen || /[\0\r\n]/.test(value) || (value && pattern && !pattern.test(value))) {
          throw new HttpError(400, `Invalid ${field}.`);
        }
        if (value) payload[field] = value;
      }

      try {
        return await this.callDaemon({
          args: ['apps', 'manage', '--expect-app', entry.id,
            ...(expectedBinding ? ['--expect-binding', expectedBinding] : []),
            instanceId, 'send', JSON.stringify(payload)],
        });
      } catch (error) {
        if (isDaemonOfflineError(error)) {
          throw new HttpError(
            503,
            'The daemon is offline. Start it to send Local Chat messages. / 请启动常驻进程后发送本地对话消息。',
          );
        }
        rethrowManageConflict(error);
      }
    };

    this.on('GET', '/api/life-access', () => this.lifeAccess.status(this.lifeView(false).scope));
    this.on('POST', '/api/life-access/issue', ({ body }) => {
      const { scope } = this.lifeView(false);
      if (!scope) throw new HttpError(409, ui('Set up local chat first.', '请先启用本地对话。'));
      if (typeof body?.label !== 'string' || !body.label.trim() || body.label.length > 60) {
        throw new HttpError(400, ui('Enter a device name.', '请填写设备名称。'));
      }
      return this.lifeAccess.issue(scope, body.label.trim());
    });
    this.on('POST', '/api/life-access/revoke', ({ body }) => {
      if (typeof body?.id !== 'string') throw new HttpError(400, 'Missing device.');
      this.lifeAccess.revoke(body.id);
      return { ok: true };
    });
    // Check the grant after reading the request body. A pairing may have
    // been revoked or the active conversation replaced during an upload.
    const requireChat = (body: unknown, session?: LifeSession) => {
      const { target, revision, config } = this.lifeView(false, session);
      if (!config || !target || !isPlainObject(body) || body.revision !== revision) {
        throw new HttpError(409, 'The conversation changed. Refresh before sending. / 对话已变化，请刷新后再发送。');
      }
      return { ...target, binding: appInstanceBinding(config, target.instanceId) };
    };
    this.onStartupRead('/api/life', ({ session }) => {
      const { target, revision, viewKey, config, raw, history, drawing } = this.lifeView(true, session);
      const snapshot = this.mirror.snapshot();
      return {
        revision, viewKey, name: this.identityName(config, raw),
        lang: config?.uiLanguage ?? (raw.uiLanguage === 'zh' ? 'zh' : 'en'),
        phase: lifePhase(snapshot),
        activity: lifeActivity(snapshot, drawing),
        configured: Boolean(target),
        operator: !session,
        ...(session ? limitedHistory(history) : history),
      };
    });
    this.on('GET', '/api/life/welcome', () => {
      this.assertBoundProfile();
      const current = this.current();
      const { config, raw } = current;
      const target = primaryChat(config);
      const now = Date.now();
      const firstEncounter = Boolean(target && this.reader.firstEncounter(target, now));
      return {
        ...welcomeState(now, config?.timeZone ?? DEFAULT_TIME_ZONE, this.identityName(config, raw),
          firstEncounter ? config?.persona ?? '' : '', privateValues(current)),
        configured: !!target, firstEncounter, avatarUrl: avatarUrl(), phase: lifePhase(this.mirror.snapshot()),
      };
    });
    this.on('GET', '/api/life/away-summary', ({ url }) => {
      this.assertBoundProfile();
      const value = url.searchParams.get('since');
      if (value !== null && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) {
        throw new HttpError(400, 'Expected since in Unix milliseconds.');
      }
      const current = this.current();
      return this.reader.lifeCard({ kind: 'away', target: primaryChat(current.config),
        since: value === null ? undefined : Number(value) }, privateValues(current));
    });
    this.on('GET', '/api/life/share-card', ({ url }) => {
      this.assertBoundProfile();
      const kind = url.searchParams.get('kind');
      if (kind === 'week') return this.reader.lifeCard({ kind }, privateValues());
      const id = url.searchParams.get('id');
      if (kind !== 'diary' || !id) throw new HttpError(400, 'Expected kind=week or kind=diary with an id.');
      const card = this.reader.lifeCard({ kind, id }, privateValues());
      if (!card) throw new HttpError(404, 'Diary unavailable for sharing.');
      return card;
    });
    this.on('POST', '/api/life/uploads', ({ body, session }) => {
      const { instanceId } = requireChat(body, session);
      if (session && session.uploads.size >= 16) throw new HttpError(429, 'Too many pending images.');
      const staged = stageLocalImage(localChat(instanceId).root, instanceId, body);
      session?.uploads.set(staged.token, { revision: body.revision, expires: Date.now() + 600_000 });
      return staged;
    });
    this.on('POST', '/api/life/messages', async ({ body, url, session }) => {
      const { instanceId, roomId, senderId, binding } = requireChat(body, session);
      if (Object.keys(body).some(key => !['text', 'revision', 'uploadTokens'].includes(key))) {
        throw new HttpError(400, 'Unexpected private message field.');
      }
      if (session && body.uploadTokens !== undefined) {
        if (!Array.isArray(body.uploadTokens) || body.uploadTokens.some((token: string) =>
          session.uploads.get(token)?.revision !== body.revision)) throw new HttpError(403, 'Invalid image claim.');
        for (const token of body.uploadTokens) session.uploads.delete(token);
      }
      const result = await sendLocalChat({
        url, params: [instanceId],
        body: { text: body.text, uploadTokens: body.uploadTokens, roomId, senderId, roomType: 'private' },
      }, binding);
      if (!isPlainObject(result) || result.ok !== true || typeof result.messageId !== 'string') {
        throw new HttpError(502, 'Message delivery unconfirmed. / 暂时无法确认消息是否送达。');
      }
      return { messageId: result.messageId };
    });

    this.on('POST', '/api/apps/qq-bot/qr', ({ body }) => {
      if (!isPlainObject(body)) throw new HttpError(400, 'Expected QQ setup options.');
      return this.startQq(body);
    }, true);
    for (const method of ['GET', 'DELETE']) {
      this.on(method, '/api/apps/qq-bot/qr/:id', ({ params }) => {
        const result = this.profile.qq.snapshot(params[0]!, method === 'DELETE');
        if (!result) throw new HttpError(404, 'Unknown QQ setup session.');
        return result;
      }, true);
    }
    for (const platform of ['discord', 'telegram'] as const) {
      this.on('POST', '/api/apps/' + platform + '/diagnose', ({ body }) => {
        if (typeof body?.token !== 'string' || (body.intents !== undefined
          && (!Number.isInteger(body.intents) || body.intents < 0 || body.intents > 131071))) {
          throw new HttpError(400, 'Expected token and optional intents.');
        }
        return diagnoseBot(platform, body.token.trim(), body.intents);
      }, true);
      this.on('POST', '/api/apps/' + platform + '/test-message', ({ body, obsolete }) => {
        if (typeof body?.token !== 'string' || typeof body.accountId !== 'string' || typeof body.targetId !== 'string') {
          throw new HttpError(400, 'Expected token, accountId and targetId.');
        }
        return sendBotTest(platform, body.token.trim(), body.accountId, body.targetId, () => {
          this.assertBoundProfile();
          return Boolean(obsolete?.()) || this.reader.paused();
        });
      }, true);
    }
    this.on('GET', '/api/apps', listApps);
    this.on('GET', '/api/plugins', listApps);
    this.on('POST', '/api/apps/reload', reloadApps);
    this.on('POST', '/api/plugins/reload', reloadApps);
    this.on('POST', '/api/apps/instances', createAppInstanceConfig);
    this.on('PUT', '/api/apps/instances/:instanceId', updateAppInstanceConfig);
    this.on('DELETE', '/api/apps/instances/:instanceId', deleteAppInstanceConfig);
    this.on('GET', '/api/apps/:appId/catalog', ({ params }) => loadCatalog(decoded(params[0]!)));
    this.on('GET', '/api/apps/:instanceId/view/:viewId/media/:mediaId', readAppViewMedia);
    this.on('GET', '/api/apps/:instanceId/view/:viewId', viewAppInstance);
    this.on('GET', '/api/apps/:instanceId/read', readAppInstanceItem);
    this.on('GET', '/api/apps/:instanceId/voice/:voiceId', readLegacyVoiceRoute);
    this.on('POST', '/api/apps/:instanceId/local-chat', sendLocalChat);
    this.on('GET', '/api/adapters/:driver/catalog', ({ params }) => loadCatalog(decoded(params[0]!)));

    this.on('GET', '/api/gallery', ({ url }) => {
      const query: DrawingQuery = { limit: 24 };
      for (const key of ['query', 'from', 'to', 'person', 'conversation'] as const) if (url.searchParams.has(key)) query[key] = url.searchParams.get(key)!;
      for (const key of ['favorite', 'archived', 'includeArchived', 'includeDeleted', 'needsDescription'] as const) if (url.searchParams.has(key)) {
        const value = url.searchParams.get(key); if (value !== 'true' && value !== 'false') throw new HttpError(400, `Invalid ${key}.`); query[key] = value === 'true';
      }
      for (const key of ['limit', 'offset'] as const) if (url.searchParams.has(key)) query[key] = Number(url.searchParams.get(key));
      if (url.searchParams.has('tag')) query.tags = url.searchParams.getAll('tag');
      validateDrawingQuery(query);
      return this.reader.drawings(this.drawingDirectory(), query);
    });
    this.on('GET', '/api/gallery/:id', ({ params }) => {
      const item = this.reader.drawing(this.drawingDirectory(), decodeURIComponent(params[0]!));
      if (!item) throw new HttpError(404, 'Drawing not found.'); return item;
    });
    this.on('PUT', '/api/gallery/:id', ({ params, body }) => {
      validateDrawingPatch(body.changes);
      return this.manageDrawing('update', decodeURIComponent(params[0]!), body);
    });
    this.on('DELETE', '/api/gallery/:id', ({ params, body }) => this.manageDrawing('delete', decodeURIComponent(params[0]!), body));

    this.on('GET', '/api/development', () => this.reader.development());
    this.on('GET', '/api/memories', ({ url }) => {
      const activeRaw = url.searchParams.get('active');
      const active = activeRaw === 'inactive' || activeRaw === 'all' ? activeRaw : 'active';
      const fictionalRaw = url.searchParams.get('fictional');
      const fictional = fictionalRaw === 'real' || fictionalRaw === 'fiction' ? fictionalRaw : 'all';
      return this.reader.memories({
        kind: url.searchParams.get('kind') ?? undefined,
        scope: url.searchParams.get('scope') ?? undefined,
        query: url.searchParams.get('query') ?? undefined,
        active,
        fictional,
        limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 40,
        offset: url.searchParams.has('offset') ? Number(url.searchParams.get('offset')) : 0,
      });
    });
    const history = async (read: ChronicleRead, obsolete = () => false) => {
      const profile = this.profile;
      if ('options' in read && read.preview && !profile.chronicle.available) {
        return profile.reader.chroniclePreview(read.options);
      }
      const revision = profile.reader.chronicleRevision();
      const result = await profile.chronicle.run(read, obsolete);
      if (profile !== this.profile || revision !== profile.reader.chronicleRevision()) {
        throw new HttpError(409, 'Chronicle changed during this read. Refresh to see current entries.');
      }
      return result;
    };
    this.on('GET', '/api/chronicle/days', ({ url, obsolete }) => history({ limit: Number(url.searchParams.get('limit') ?? 60) }, obsolete));
    this.on('GET', '/api/chronicle', ({ url, obsolete }) => {
      const preview = url.searchParams.get('preview') ?? 'false';
      if (preview !== 'true' && preview !== 'false') throw new HttpError(400, 'Invalid preview.');
      return history({ options: chronicleOptions(url), preview: preview === 'true' }, obsolete);
    });
    this.on('GET', '/api/diary', ({ url }) => this.reader.diary({
      query: url.searchParams.get('query') ?? undefined,
      includeFiction: url.searchParams.get('includeFiction') !== 'false',
      includeHistorical: url.searchParams.get('includeHistorical') === 'true',
      limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 30,
      offset: url.searchParams.has('offset') ? Number(url.searchParams.get('offset')) : 0,
    }));
    this.on('GET', '/api/people', ({ url }) => {
      const { config } = this.current();
      return this.reader.people({
        query: url.searchParams.get('query') ?? undefined,
        personChars: config?.development.personChars,
        scopeChars: config?.development.scopeChars,
      });
    });
    this.on('POST', '/api/people/link', ({ body }) => {
      const [a, b] = canonicalLinkPair(String(body.refA ?? ''), String(body.refB ?? ''));
      return this.control(['person', 'link', a, b]);
    });
    this.on('POST', '/api/people/unlink', ({ body }) => {
      const [a, b] = canonicalLinkPair(String(body.refA ?? ''), String(body.refB ?? ''));
      return this.control(['person', 'unlink', a, b]);
    });
    this.on('GET', '/api/people/:ref', ({ params }) => {
      const ref = decoded(params[0]!);
      if (!ref) throw new HttpError(400, 'Invalid person reference.');
      const { config } = this.current();
      const detail = this.reader.personDetail(ref, {
        personChars: config?.development.personChars,
        scopeChars: config?.development.scopeChars,
      });
      if (!detail) throw new HttpError(404, 'Person not found.');
      return detail;
    });
    this.on('GET', '/api/memory/:id', ({ params }) => {
      const id = decoded(params[0]!);
      if (!id) throw new HttpError(400, 'Invalid memory ID.');
      return this.reader.memory(id, [...this.allKnownSecrets(), this.token]) ?? null;
    });
    this.on('POST', '/api/memory/:id/correct', ({ params, body }) => {
      if (typeof body.content !== 'string' || !body.content.trim()) throw new HttpError(400, 'Correction content is required.');
      const id = decoded(params[0]!);
      if (!id) throw new HttpError(400, 'Invalid memory ID.');
      return this.control(['memory', 'correct', id, body.content]);
    });
    this.on('POST', '/api/memory/:id/retire', ({ params }) => {
      const id = decoded(params[0]!);
      if (!id) throw new HttpError(400, 'Invalid memory ID.');
      return this.control(['memory', 'retire', id]);
    });
    this.on('POST', '/api/memory/:id/forget', async ({ params, body }) => {
      const id = decoded(params[0]!);
      if (!id) throw new HttpError(400, 'Invalid memory ID.');
      const reader = this.reader;
      const result = await this.control(['memory', 'forget', id], body.yes === true, {
        operator: 'webui', planVersion: body.planVersion, deleteDrawings: body.deleteDrawings === true,
      });
      if (!isPlainObject(result)) return result;
      const conflict = result.code === 'FORGET_PLAN_CHANGED';
      if (!conflict && body.yes === true) return result;
      if (reader !== this.reader) throw new HttpError(409, 'Database changed. Reopen the preview. / 数据库已更换，请重新预览。');
      const plan = conflict ? result.preview : result;
      let preview;
      if (isPlainObject(plan) && Array.isArray(plan.affectedIds)) {
        const message = 'Forgetting also removes original sources and dependent records. / 遗忘也会删除原始依据和依赖记录。';
        preview = { ...plan, message };
        try {
          const affectedItems = reader.affectedItems(plan.affectedIds, [...this.allKnownSecrets(), this.token]);
          preview = { ...preview, affectedItems };
        } catch { /* Optional decoration must not hide the actual plan. */ }
      }
      if (conflict) throw new HttpError(409, String(result.message), { code: result.code, preview });
      return preview ?? result;
    });

    this.on('GET', '/api/providers', () => ({ providers: this.providers.list(this.files.raw()) }));
    this.on('GET', '/api/oauth/deepseek/status', () => this.deepSeek.status(this.deepSeekTarget().credential));
    this.on('POST', '/api/oauth/deepseek/start', ({ body, origin }) => {
      if (!origin || typeof body?.configHash !== 'string') throw new HttpError(400, 'Reload the configuration.');
      this.files.guardConfig(body.configHash);
      const { credential, locale } = this.deepSeekTarget();
      this.allKnownSecrets();
      requireRevision(this.files.credentials(), body.secretRevision);
      return this.deepSeek.start(credential, origin, locale, body.secretRevision, body.configHash);
    });
    this.on('POST', '/api/oauth/deepseek/cancel', ({ body }) => this.deepSeek.cancel(this.deepSeekTarget().credential, body?.sessionId));
    this.on('POST', '/api/oauth/deepseek/logout', ({ body }) => {
      const { credential, locale } = this.deepSeekTarget();
      this.allKnownSecrets();
      requireRevision(this.files.credentials(), body?.secretRevision);
      return this.deepSeek.logout(credential, locale, body?.secretRevision);
    });
    this.on('GET', '/api/deepseek/balance', ({ url }) => {
      const query = url.searchParams;
      const source = query.get('source');
      const credentials = this.files.credentials();
      requireRevision(credentials, query.get('secretRevision'));
      const key = query.get('apiKeyEnv') ?? 'DEEPSEEK_API_KEY';
      if (source === 'apiKey' && !this.providers.walletBinding(this.files.raw(), key, query)) throw new ConflictError(bindingConflict);
      const { locale } = this.deepSeekTarget();
      return deepSeekBalance(credentials.get, source, locale, key, credentials.revision);
    });
    this.on('GET', '/api/oauth/openai/status', () => oauthStatus(this.oauthTarget().file));
    this.on('POST', '/api/oauth/openai/start', ({ port, body }) => {
      const { file, setupId } = this.oauthTarget();
      return this.logins.start(file, body.port ?? port, '/auth/openai/callback', body, setupId);
    });
    this.on('POST', '/api/oauth/openai/complete', ({ body }) => {
      if (body.retryVerification === true) {
        if (typeof body.accountId !== 'string' || body.sessionId !== undefined || body.redirectUrl !== undefined) {
          throw new HttpError(400, 'Expected only the accountId for the pending ChatGPT verification.');
        }
        return resumeVerification(this.oauthTarget().file, body.accountId);
      }
      if (typeof body.sessionId !== 'string' || typeof body.redirectUrl !== 'string') throw new HttpError(400, 'Expected sessionId and redirectUrl.');
      return this.logins.complete(this.oauthTarget().file, body.redirectUrl, body.sessionId);
    });
    this.on('POST', '/api/oauth/openai/logout', ({ body }) => {
      if (!isPlainObject(body) || (body.accountId !== undefined && typeof body.accountId !== 'string')) {
        throw new HttpError(400, 'Expected an optional accountId.');
      }
      const { file } = this.oauthTarget(!body.accountId);
      this.logins.clear();
      return logout(file, body.accountId);
    });
    this.on('PUT', '/api/providers', ({ body }) => {
      const raw = this.files.raw();
      const credentials = this.files.credentials();
      const saved = this.providers.list(raw);
      const providers = this.providers.save(body.providers, profile => {
        if (profile.apiKeyEnv === LOCAL_NO_AUTH || (!accountSource(profile.apiKeyEnv) && !credentials.get(profile.apiKeyEnv))) return;
        const retained = saved.some(old => isDeepStrictEqual(old, profile));
        if (!retained) requireRevision(credentials, body.secretRevision);
        if (accountSource(profile.apiKeyEnv)) return;
        const target = { ...profile, provider: profile.name };
        // Removing a conflicting entry may leave an unchanged provider as the sole destination.
        if (!this.providers.hasBinding(raw, target, { providers: saved })
          && !(retained && this.providers.hasBinding(raw, target, { providers: body.providers }))) throw new ConflictError(bindingConflict);
      });
      return { providers };
    });
    this.on('POST', '/api/providers/models', ({ body }) => this.modelCheck(body, 'list'));
    this.on('GET', '/api/catalog', ({ url }) => catalog(url.searchParams.get('provider') ?? undefined));
    this.on('POST', '/api/test/model', ({ body }) => this.modelCheck(body, 'test'));
    this.on('POST', '/api/probe/model', ({ body }) => this.modelCheck(body, 'probe'));
    this.on('GET', '/api/eval/cases', ({ url }) => {
      const role = url.searchParams.get('role') === 'review' ? 'review' : 'main';
      const source = role === 'review' ? builtinReviewEvalCases : builtinEvalCases;
      return {
        role,
        cases: source.map(item => ({ id: item.id, category: item.category, description: item.description, role })),
      };
    });
    this.on('GET', '/api/eval/history', () => ({ entries: this.evalHistory.list() }));
    this.on('DELETE', '/api/eval/history/:id', ({ params }) => {
      const id = decoded(params[0]!);
      if (!id) throw new HttpError(400, 'Invalid eval run ID.');
      if (!this.evalHistory.remove(id)) throw new HttpError(404, 'Eval history entry not found.');
      return { removed: true, runId: id };
    });
    const evaluate = ({ body, origin }: Parameters<Handler>[0]) => {
      const current = this.current();
      const { config } = current;
      if (!config) throw new HttpError(400, 'Fix configuration errors before running behavioral evaluation.');
      const credentials = this.files.credentials();
      this.allKnownSecrets(current, credentials);
      const liveSecrets = createRedactionSecretSource(() => config, credentials.paths, credentials);
      const role = body.role === 'review' ? 'review' : 'main';
      const target = body.model || modelUse(config, role).thinking;
      if (target.apiKeyEnv === DEEPSEEK && !origin) throw new HttpError(400, 'Use a local loopback address.');
      if (typeof body.configHash === 'string') this.files.guardConfig(body.configHash);
      const inline = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      if (inline && (accountSource(target.apiKeyEnv) || target.apiKeyEnv === LOCAL_NO_AUTH)) throw new HttpError(400, 'Leave the API key empty.');
      if (!inline) this.requireModelSource(credentials, target, body.secretRevision);
      const caseIds = Array.isArray(body.caseIds) ? body.caseIds.map(String) : undefined;
      return evalModel({
        config,
        role,
        ...(body.model ? { modelOverride: body.model } : {}),
        credential: target.apiKeyEnv === DEEPSEEK ? confirmedDeepSeekReader(credentials.get, credentials.revision)
          : inline ? name => name === target.apiKeyEnv ? inline : undefined : credentials.get,
        redactionSecrets: () => this.rememberSecrets(inline ? [...liveSecrets(), inline] : liveSecrets()),
        ...(caseIds?.length ? { caseIds } : {}),
      });
    };
    this.on('POST', '/api/eval/model', evaluate);
    this.on('POST', '/api/eval/run', async request => {
      const report = await evaluate(request);
      // Persist only the case IDs from the sanitized report.
      const entry = this.evalHistory.record(report.role, report);
      return { entry, report };
    });

    this.on('GET', '/api/replay-drafts', () => {
      const drafts = this.replayDrafts.list();
      return { drafts, exportCases: toReplayCases(drafts) };
    });
    this.on('POST', '/api/replay-drafts', ({ body }) => ({ draft: this.replayDrafts.save(body) }));
    this.on('PUT', '/api/replay-drafts/:id', ({ params, body }) => {
      const id = decoded(params[0]!);
      if (!id) throw new HttpError(400, 'Invalid replay draft ID.');
      return { draft: this.replayDrafts.save(body, id) };
    });
    this.on('DELETE', '/api/replay-drafts/:id', ({ params }) => {
      const id = decoded(params[0]!);
      if (!id) throw new HttpError(400, 'Invalid replay draft ID.');
      if (!this.replayDrafts.remove(id)) throw new HttpError(404, 'Replay draft not found.');
      return { removed: true, id };
    });
    this.on('POST', '/api/test/embedding', ({ body }) => {
      const rawEmb = isPlainObject(body.embedding) ? body.embedding : {};
      const apiKeyEnv = typeof rawEmb.apiKeyEnv === 'string' && rawEmb.apiKeyEnv.trim() ? rawEmb.apiKeyEnv.trim() : 'MODEL_API_KEY';
      return testEmbedding({ enabled: true, threshold: 0.65, searchThreshold: 0.55, limit: 3, stickerThreshold: 0.65, stickerLimit: 3, timeoutMs: 15_000, selfNames: [], ...rawEmb, apiKeyEnv }, this.files.credentials().get);
    });

    this.on('GET', '/api/secrets', () => this.secrets());
    this.on('PUT', '/api/secrets', ({ body }) => {
      if (typeof body.name !== 'string' || (body.value !== null && typeof body.value !== 'string')) throw new HttpError(400, 'A name and a value, or null to remove it, are required.');
      if (typeof body.revision !== 'string') throw new HttpError(400, 'Reload the credential list before saving.');
      const current = this.current();
      const credentials = this.files.credentials();
      this.allKnownSecrets(current, credentials);
      credentials.set(body.name, body.value === null || body.value === '' ? null : body.value, body.revision);
      if (body.value) this.#seenSecrets.add(body.value);
      this.inspected = undefined;
      return this.secrets();
    });
    this.on('DELETE', '/api/secrets', ({ body }) => {
      if (typeof body.name !== 'string' || !body.name) throw new HttpError(400, 'A credential name is required.');
      if (typeof body.revision !== 'string') throw new HttpError(400, 'Reload the credential list before saving.');
      const current = this.current();
      const allUsage = this.credentialUsage(current, { forDisplay: false });
      const { usedBy } = this.credentialUsage(current, { forDisplay: true });
      const credentials = this.files.credentials();
      this.allKnownSecrets(current, credentials, allUsage);
      if (body.revision !== credentials.revision) {
        throw new CredentialConflictError('Credentials changed since this page loaded. Reload before saving.');
      }
      const existing = credentials.list([body.name]).find(item => item.name === body.name);
      if (existing?.source === 'environment') {
        throw new HttpError(400, `${body.name} is managed by the external environment; change it there and restart.`);
      }
      const activeUsers = [...new Set(usedBy.get(body.name) ?? [])];
      if (existing?.set && activeUsers.length > 0) {
        throw new HttpError(400, `Disable ${body.name} before removing it, or remove its references first.`);
      }
      credentials.remove(body.name, body.revision);
      this.inspected = undefined;
      return this.secrets();
    });
  }
  private kind(value: string): HistoryKind {
    if (!(historyKinds as string[]).includes(value)) throw new HttpError(404, 'Unknown history.');
    return value as HistoryKind;
  }
  /** Read-only offline fallback for `GET /api/tasks` when the daemon is stopped (ADR-0020: never writes life.sqlite). */
  private readOfflineTasks(now = Date.now()): KernelTaskSnapshot {
    const { config } = this.current();
    const fallback: KernelTaskSnapshot = {
      checkedAt: new Date(now).toISOString(),
      running: false,
      paused: false,
      lifeEnabled: Boolean(config?.life.enabled),
      maintenance: false,
      retryAfter: null,
      thought: { active: false, startedAt: null, streaming: false },
      review: { active: false, kind: null, startedAt: null },
      compaction: { active: false, startedAt: null },
      rest: { resting: false, restingSince: null, nextWake: null },
      queue: { waking: 0, ambient: 0, processing: 0 },
      appJobs: [],
    };
    if (!existsSync(this.paths.database)) return fallback;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(this.paths.database, { readOnly: true });
      if (Number(db.prepare('PRAGMA user_version').get()?.user_version) !== 2) return fallback;
      db.exec('PRAGMA busy_timeout=2000');
      const paused = Boolean(readSetting<boolean>(db, 'paused') ?? false);
      const lifeEnabled = Boolean(readSetting<boolean>(db, 'lifeEnabled') ?? config?.life.enabled ?? false);
      const pendingWakes = db
        .prepare("SELECT id, title, kind, due_at, rest FROM wakes WHERE status='pending' ORDER BY due_at")
        .all()
        .map(row => ({
          id: String(row.id),
          title: String(row.title),
          kind: String(row.kind) as KernelTaskNextWake['kind'],
          dueAt: Number(row.due_at),
          rest: Boolean(row.rest),
        }))
        .filter(wake => wake.kind !== 'life' || lifeEnabled);
      const restWake = lifeEnabled ? pendingWakes.find(wake => wake.rest && wake.dueAt > now) : undefined;
      const resting = Boolean(restWake);
      const restingSince = resting ? (readSetting<number | null>(db, 'restingSince') ?? null) : null;
      const nextWake: KernelTaskNextWake | null = restWake ?? pendingWakes[0] ?? null;
      const queueRow = db.prepare(`SELECT
        sum(CASE WHEN status='pending' AND ambient_flag=0 THEN 1 ELSE 0 END) AS waking,
        sum(CASE WHEN status='pending' AND ambient_flag=1 THEN 1 ELSE 0 END) AS ambient,
        sum(CASE WHEN status='processing' THEN 1 ELSE 0 END) AS processing
        FROM events WHERE status IN ('pending', 'processing')`).get();
      return {
        ...fallback,
        paused,
        lifeEnabled,
        rest: { resting, restingSince, nextWake },
        queue: {
          waking: Number(queueRow?.waking ?? 0),
          ambient: Number(queueRow?.ambient ?? 0),
          processing: Number(queueRow?.processing ?? 0),
        },
      };
    } catch {
      return fallback;
    } finally {
      db?.close();
    }
  }
  private backupsDirectory() {
    return backupsDirectoryForConfig(this.files.configPath);
  }
  private drawingDirectory() {
    let dir = 'data/drawings';
    try {
      const raw = this.files.raw();
      const galleryDir = raw.apps?.gallery && typeof raw.apps.gallery === 'object' ? raw.apps.gallery.settings?.dir : undefined;
      const drawingDir = raw.apps?.drawing && typeof raw.apps.drawing === 'object' ? raw.apps.drawing.settings?.dir : undefined;
      dir = (typeof galleryDir === 'string' && galleryDir.trim() ? galleryDir : undefined)
        ?? (typeof drawingDir === 'string' && drawingDir.trim() ? drawingDir : undefined)
        ?? dir;
    } catch { /* saved runtime directory remains readable */ }
    return resolve(dirname(this.files.configPath), dir);
  }
  private async manageDrawing(command: string, id: string, body: any) {
    if (!drawingIdPattern.test(id) || !Number.isSafeInteger(body.revision)) throw new HttpError(400, 'A drawing ID and revision are required.');
    try { return await this.callDaemon({ args: ['apps', 'manage', 'gallery', command, JSON.stringify({ id, revision: body.revision, changes: body.changes })] }); }
    catch (error) {
      if (/drawing changed/i.test(errorText(error))) throw new HttpError(409, errorText(error));
      if (['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw new HttpError(409, 'Start the daemon with the gallery app to organize works. Browsing remains available.');
      throw error;
    }
  }
  /** Read-only first-run readiness summary; inspects manifests statically and never reveals secrets (ADR-0020). */
  private onboardingSummary(
    raw: Record<string, any>,
    config: Config | undefined,
    info: {
      daemonRunning: boolean;
      personaPath: string | undefined;
      credentials: ReturnType<OperatorFiles['credentials']>;
      context: ReturnType<WebUi['continuity']> | null;
      activity: ReturnType<LifeReader['activity']>;
      counts: Record<string, number>;
    },
  ) {
    const configExists = existsSync(this.files.configPath);
    const personaExists = Boolean(info.personaPath && existsSync(info.personaPath));
    const credentialsExists = existsSync(info.credentials.paths.file);
    const mainModel = config ? modelUse(config, 'main').thinking : (isPlainObject(raw.model) ? raw.model : {});
    const modelConfigured = !isPlaceholderModelId(mainModel?.id);
    const modelKeyEnv = typeof mainModel?.apiKeyEnv === 'string' && mainModel.apiKeyEnv.trim()
      ? mainModel.apiKeyEnv.trim()
      : 'MODEL_API_KEY';
    const modelKeySet = modelKeyEnv === LOCAL_NO_AUTH || credentialReady(modelKeyEnv, info.credentials.get);
    const modelProblems = info.context?.models?.problems ?? [];
    const modelReady = Boolean(config && modelConfigured && modelKeySet && modelProblems.length === 0);

    const baseDir = dirname(this.files.configPath);
    const appsDir = config?.appsDirectory ?? resolve(
      baseDir,
      typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory.trim() : 'apps',
    );
    const registry = createConfigAppRegistry(appsDir);
    const localChatEntry = registry.get(DEFAULT_LOCAL_CHAT_APP_ID);
    const localChatInstalled = Boolean(localChatEntry);
    const localChatInstances = summarizeLocalChatInstances(config?.apps ?? raw.apps, registry);
    const hasEnabledLocalChat = localChatInstalled && localChatInstances.some(inst => inst.enabled);

    const rawApps: Record<string, unknown> = isPlainObject(config?.apps)
      ? config!.apps
      : isPlainObject(raw.apps)
        ? raw.apps
        : {};
    const hasEnabledChat = Object.entries(rawApps).some(([instanceId, entry]) => {
      if (typeof entry === 'boolean') return entry && registry.get(instanceId)?.manifest.category === 'chat';
      if (!isPlainObject(entry)) return false;
      const enabled = typeof entry.enabled === 'boolean' ? entry.enabled : true;
      if (!enabled) return false;
      const appId = typeof entry.app === 'string' && entry.app.trim() ? entry.app.trim() : instanceId;
      return registry.get(appId)?.manifest.category === 'chat';
    });

    const hasMemory = Object.values(info.counts).some(count => count > 0);
    const hasEvents = Boolean(info.activity.lastTrace) || hasMemory || this.reader.recentEvents(1).length > 0;
    const ready = Boolean(config && personaExists && modelReady && hasEnabledChat && info.daemonRunning);

    return {
      configExists,
      configValid: Boolean(config),
      personaExists,
      credentialsExists,
      modelConfigured,
      modelKeyEnv,
      modelKeySet,
      modelReady,
      modelProblem: modelProblems[0] ?? null,
      localChatInstalled,
      localChatError: localChatInstalled ? null : (registry.error(DEFAULT_LOCAL_CHAT_APP_ID) ?? null),
      localChatInstances,
      localChatViews: localChatEntry?.manifest.views ?? [],
      hasEnabledLocalChat,
      hasEnabledChat,
      hasEvents,
      ready,
    };
  }
  /** What a saved persona or prompt means for the next start. */
  private after() {
    const { config, error } = this.current();
    return { context: config ? this.continuity(config) : null, error: error ?? null };
  }
  private credentialUsage({ raw, config } = this.current(), options: { forDisplay?: boolean } = {}) {
    const forDisplay = options.forDisplay === true;
    const usedBy = new Map<string, string[]>();
    const use = (name: unknown, by: string) => { if (typeof name === 'string' && name) usedBy.set(name, [...usedBy.get(name) ?? [], by]); };
    const embeddingEnabled = config ? config.embedding.enabled : raw.embedding?.enabled === true;
    const rerankEnabled = embeddingEnabled && (config ? Boolean(config.embedding.rerank?.enabled) : raw.embedding?.rerank?.enabled === true);
    const searchRerankEnabled = embeddingEnabled && (config ? Boolean(config.embedding.searchRerank?.enabled) : raw.embedding?.searchRerank?.enabled === true);
    for (const [section, field] of coreCredentialFields) {
      if (forDisplay && section === 'embedding' && !embeddingEnabled) continue;
      if (forDisplay && section === 'webui' && this.desktopMeta.desktop) continue;
      use((config as any)?.[section]?.[field] ?? raw[section]?.[field], section);
    }
    if (!forDisplay || rerankEnabled) {
      use(config?.embedding?.rerank?.apiKeyEnv ?? raw.embedding?.rerank?.apiKeyEnv, 'embedding.rerank');
    }
    if (!forDisplay || searchRerankEnabled) {
      use(config?.embedding?.searchRerank?.apiKeyEnv ?? raw.embedding?.searchRerank?.apiKeyEnv, 'embedding.searchRerank');
    }
    if (config) {
      for (const owner of ['main', 'review'] as const) {
        const assigned = modelUse(config, owner);
        use(assigned.thinking.apiKeyEnv, owner === 'main' ? 'model' : 'review.model');
        use(assigned.compaction.apiKeyEnv, `compaction:${owner}`);
      }
    } else {
      use(raw.review?.model?.apiKeyEnv, 'review.model');
      use(raw.compaction?.model?.apiKeyEnv, 'compaction.model');
    }
    const appsDirectory = config?.appsDirectory ?? resolve(dirname(this.files.configPath), typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
    const appsMap = config?.apps ?? (raw.apps && typeof raw.apps === 'object' && !Array.isArray(raw.apps) ? raw.apps : {});
    const registry = createConfigAppRegistry(appsDirectory);
    const refsByName = new Map<string, { appId: string; instanceId?: string; origin: 'builtin' | 'external' | 'unknown'; source: string; field?: string }[]>();
    for (const ref of appCredentialReferences({ appsDirectory, apps: appsMap }, registry, { enabledOnly: forDisplay })) {
      use(ref.name, `app:${ref.instanceId ?? ref.appId}`);
      const list = refsByName.get(ref.name) ?? [];
      list.push({
        appId: ref.appId,
        ...(ref.instanceId !== undefined ? { instanceId: ref.instanceId } : {}),
        origin: registry.get(ref.appId)?.origin ?? 'unknown',
        source: ref.source,
        ...(ref.field !== undefined ? { field: ref.field } : {}),
      });
      refsByName.set(ref.name, list);
    }
    try { for (const profile of this.providers.list(raw)) use(profile.apiKeyEnv, `provider:${profile.name}`); } catch { /* unreadable providers add no names */ }
    return { usedBy, refsByName, fallbackNames: declaredFallbackCredentialNames(registry.list()) };
  }
  /** Keep raw redaction values separate from the masked credential metadata returned to the browser. */
  private rememberSecrets(values: Iterable<string>) {
    for (const value of values) this.#seenSecrets.add(value);
    if (this.token) this.#seenSecrets.add(this.token);
    return [...this.#seenSecrets].sort((a, b) => b.length - a.length);
  }
  private allKnownSecrets(current = this.current(), credentials = this.files.credentials(), usage = this.credentialUsage(current, { forDisplay: false })) {
    const names = new Set<string>([
      ...this.managementTokenEnvNames(current.raw),
      ...setupEnvironmentKeys,
      ...usage.fallbackNames,
      ...usage.usedBy.keys(),
    ]);
    for (const name of explicitAppCredentialNames(current.raw.apps)) names.add(name);
    return this.rememberSecrets(credentials.valuesForRedaction(names));
  }
  private secrets() {
    const current = this.current();
    const allUsage = this.credentialUsage(current, { forDisplay: false });
    const { usedBy, refsByName } = this.credentialUsage(current, { forDisplay: true });
    const credentials = this.files.credentials();
    this.allKnownSecrets(current, credentials, allUsage);
    const hidden = this.desktopMeta.desktop
      ? new Set(this.managementTokenEnvNames(current.raw).filter(name => !usedBy.has(name)))
      : new Set<string>();
    const displayNames = new Set<string>(usedBy.keys());
    const setCandidates = new Set<string>([
      ...allUsage.usedBy.keys(),
      ...allUsage.fallbackNames,
    ]);
    // Retain configured non-empty secrets (including env-only keys on disabled features) so operators can still inspect them.
    for (const name of setCandidates) {
      if (hidden.has(name)) continue;
      if (credentials.get(name)) displayNames.add(name);
    }
    return {
      file: credentials.paths.file,
      revision: credentials.revision,
      entries: credentials.list([...displayNames]).filter(item => (item.name !== CHATGPT && item.name !== LOCAL_NO_AUTH || item.source === 'file') && !hidden.has(item.name)).map(item => ({
        ...item,
        usedBy: [...new Set(usedBy.get(item.name) ?? [])],
        appRefs: refsByName.get(item.name) ?? [],
      })),
    };
  }
  private authorized(request: IncomingMessage) {
    const expected = Buffer.from(this.token);
    const header = request.headers.authorization?.startsWith('Bearer ') ? request.headers.authorization.slice(7) : undefined;
    const fromCookie = request.headers.cookie?.split(';').map(part => part.trim().split('=')).find(([name]) => name === cookie)?.[1];
    return [header, fromCookie ? decoded(fromCookie) : undefined].some(value => {
      if (!value) return false;
      const given = Buffer.from(value);
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
  }
  /** Only names that resolve here, so a page elsewhere cannot reach this one by rebinding its own name to this address. */
  private allowedHost(request: IncomingMessage, host: string) {
    if (host === '0.0.0.0' || host === '::') return true;
    const name = (request.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    return ['localhost', '127.0.0.1', '::1', host].includes(name);
  }
  async handle(request: IncomingMessage, response: ServerResponse, host: string) {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (!this.allowedHost(request, host)) return send(response, 421, 'Unknown host.', 'text/plain; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/oauth/callback') {
      if (this.reopenRequired || this.changingProfile) return send(response, 409, 'Profile unavailable.', 'text/plain');
      if (!this.authorized(request) && this.lifeAccess.find(request.headers.cookie)) return send(response, 403, 'Operator access required.', 'text/plain');
      using guards = new DisposableStack();
      try { this.guardRequestProfile(guards); }
      catch (error) { return send(response, errorStatus(error), errorText(error), 'text/plain'); }
      this.activeRequests++;
      try {
        const origin = loopbackOrigin(request.headers.host, request.socket.remoteAddress);
        const next = await this.deepSeek.complete(this.deepSeekTarget().credential, origin, new URL(request.url!, origin));
        return send(response, 302, '', 'text/plain', { Location: next });
      } catch {
        return send(response, 400, 'DeepSeek sign-in failed. Check the operator page.', 'text/plain');
      } finally { this.activeRequests--; }
    }
    // Browser redirects carry no operator cookie. Only a pending operator-created state can authorize this hop.
    if (request.method === 'GET' && ['/auth/openai/callback', '/auth/callback'].includes(url.pathname)) {
      if (this.reopenRequired || this.changingProfile) return send(response, 409, 'Profile unavailable.', 'text/plain');
      using guards = new DisposableStack();
      try { this.guardRequestProfile(guards); }
      catch (error) { return send(response, errorStatus(error), errorText(error), 'text/plain'); }
      this.activeRequests++;
      try {
        const signed = await this.logins.complete(this.oauthTarget().file, 'http://' + request.headers.host + url.pathname + url.search);
        if (!signed.planEnabled) return send(response, 200, '<!doctype html><title>ChatGPT</title>Signed in. ChatGPT plan usage is disabled. You may close this page.', types['.html']);
        return send(response, 200, '<!doctype html><title>ChatGPT</title>Signed in to ChatGPT. You may close this page.', types['.html']);
      } catch {
        return send(response, 400, '<!doctype html><title>ChatGPT</title>ChatGPT sign-in failed. Try again from the operator page.', types['.html']);
      } finally { this.activeRequests--; }
    }
    if (url.pathname === '/login') return this.login(request, response);
    if (request.method === 'GET' && loginAssets.has(url.pathname)) return this.asset(url.pathname, response);
    const operator = this.authorized(request);
    const session = operator ? undefined : this.lifeAccess.find(request.headers.cookie);
    if (url.pathname === '/life/connect' && request.method === 'POST') {
      if (operator || this.reopenRequired || this.changingProfile) return send(response, 409, '{}');
      return this.connectLife(request, response, session);
    }
    if (!operator) {
      if (request.method === 'GET' && session && lifeAsset(url.pathname)) return this.asset(url.pathname, response);
      if (request.method === 'GET' && (url.pathname === '/life' || url.pathname === '/life/')) {
        return this.lifeSignIn(response, false);
      }
      if (!url.pathname.startsWith('/api/')) return this.signInPage(response, false);
      if (!session) return send(response, 401, JSON.stringify({ error: 'Sign in first.' }));
      const allowed = request.method === 'GET'
        ? url.pathname === '/api/life' || /^\/api\/life\/media\/[0-9a-f]{64}$/.test(url.pathname)
        : request.method === 'POST' && ['/api/life/uploads', '/api/life/messages', '/api/life/logout'].includes(url.pathname);
      if (!allowed) return send(response, 403, JSON.stringify({ error: 'Operator access required.' }));
    }
    if (url.pathname.startsWith('/api/')) {
      const independent = profileIndependent.has(`${request.method} ${url.pathname}`);
      const diagnostic = request.method === 'GET' && url.pathname === '/api/diagnostics/bundle';
      // Keep the same guard through asynchronous projections, direct SQLite
      // reads, file reads and response construction. Shutdown needs no profile.
      using guards = new DisposableStack();
      if (!independent) {
        try {
          this.guardRequestProfile(guards, request.method === 'POST' && url.pathname === '/api/service');
          if (this.changingProfile) throw new HttpError(409, 'Profile change in progress. / 正在切换配置。');
        } catch (error) {
          if (diagnostic) {
            // No identity, file paths, traces or inferred daemon state from
            // a profile whose files may belong to different generations.
            const bundle = diagnosticBundle(undefined, { running: false, status: null }, [], []);
            return send(response, 200, JSON.stringify({ ...bundle, maintenance: true, configValid: null,
              daemon: { ...bundle.daemon, running: null }, error: errorText(error) }));
          }
          return send(response, errorStatus(error), JSON.stringify({ error: errorText(error), maintenance: true }));
        }
      }
      this.activeRequests++;
      try { return await this.api(request, response, url, independent ? undefined : guards, session); }
      finally {
        this.activeRequests--;
        // A paired client may be asleep throughout a switch and switch back.
        // Observe operator changes even when no Life page is polling.
        if (!independent && operator && this.lifeAccess.hasGrants && request.method !== 'GET' && !url.pathname.startsWith('/api/life')) {
          try { this.lifeView(false); } catch { this.lifeAccess.clear(); }
        }
      }
    }
    if (request.method !== 'GET') return send(response, 405, 'Method not allowed.', 'text/plain; charset=utf-8');
    return this.asset(url.pathname, response);
  }
  private signInSettings() {
    // Keep login available for shutdown and diagnostics during maintenance.
    try {
      if (!existsSync(this.files.configPath)) return;
      using guards = new DisposableStack();
      this.guardRequestProfile(guards);
      return this.files.raw();
    } catch { return; }
  }
  private lifeSignIn(response: ServerResponse, failed: boolean) {
    const language = this.signInSettings()?.uiLanguage;
    send(response, 401, connectPage(failed, language), types['.html'], {
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; script-src 'none'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
  }
  private async connectLife(request: IncomingMessage, response: ServerResponse, previous?: LifeSession) {
    const origin = request.headers.origin;
    if (origin !== `http://${request.headers.host}` && origin !== `https://${request.headers.host}`) return send(response, 403, '{}');
    if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/x-www-form-urlencoded') return send(response, 415, '{}');
    let input = '';
    for await (const chunk of request) {
      input += chunk;
      if (input.length > 512) return send(response, 413, '{}');
    }
    const code = new URLSearchParams(input).get('code')?.trim();
    if (!code || !this.lifeAccess.awaiting(code) || this.reopenRequired || this.changingProfile) return this.lifeSignIn(response, true);
    let scope;
    try { scope = this.lifeView(false).scope; }
    catch (error) {
      if (error instanceof RestoreUnavailable || (error instanceof HttpError && error.status === 409)) {
        return send(response, errorStatus(error), errorText(error), 'text/plain');
      }
      return this.lifeSignIn(response, true);
    }
    const value = scope && this.lifeAccess.redeem(code, scope);
    if (!value) return this.lifeSignIn(response, true);
    if (previous) this.lifeAccess.revoke(previous.id);
    return send(response, 303, '', 'text/plain', {
      Location: '/life',
      'Set-Cookie': `${lifeCookie}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${lifetime}${origin.startsWith('https:') ? '; Secure' : ''}`,
    });
  }
  private async login(request: IncomingMessage, response: ServerResponse) {
    if (request.method !== 'GET' && request.method !== 'POST') return send(response, 405, 'Method not allowed.', 'text/plain; charset=utf-8');
    if (request.method === 'GET') return this.signInPage(response, false);
    const origin = request.headers.origin;
    if (origin && origin !== `http://${request.headers.host}` && origin !== `https://${request.headers.host}`) return send(response, 403, 'Cross-site requests are refused.', 'text/plain; charset=utf-8');
    if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/x-www-form-urlencoded') return send(response, 415, 'Submit the login form.', 'text/plain; charset=utf-8');
    const chunks: Buffer[] = []; let length = 0;
    for await (const chunk of request) {
      length += chunk.length;
      if (length > 8192) { send(response, 413, 'The token is too long.', 'text/plain; charset=utf-8'); return; }
      chunks.push(chunk);
    }
    const value = new URLSearchParams(Buffer.concat(chunks).toString('utf8')).get('token') ?? '';
    const given = Buffer.from(value);
    const expected = Buffer.from(this.token);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return this.signInPage(response, true);
    send(response, 303, '', 'text/plain', { Location: '/', 'Set-Cookie': `${cookie}=${encodeURIComponent(this.token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000` });
  }
  private signInPage(response: ServerResponse, failed: boolean) {
    let tokenEnv = 'WEBUI_TOKEN';
    try { tokenEnv = webuiSettings(this.signInSettings() ?? {}).tokenEnv; } catch { /* The page must open even with broken configuration. */ }
    return send(response, 401, loginPage(failed, tokenEnv), types['.html'], {
      // Browsers send Origin: null for a form POST under no-referrer. Keep same-origin login verifiable.
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
  }
  private visibleMedia(session: LifeSession, path: string) {
    const { history } = this.lifeView(true, session);
    const visible = history.messages.concat(history.stories.flatMap(story => story.entries));
    const item = visible.flatMap(m => m.media).find(media => lifeMediaPath(media.url) === path);
    if (!item) throw new HttpError(404, 'Image or voice clip unavailable.');
    return item.url;
  }
  private async api(request: IncomingMessage, response: ServerResponse, url: URL, guards: DisposableStack | undefined, session?: LifeSession) {
    try {
      const method = request.method ?? 'GET';
      // Read-only unified conversations & autonomous life feed routes reject all non-GET methods with 405.
      if (
        method !== 'GET'
        && (url.pathname === '/api/conversations'
          || /^\/api\/conversations\/[^/]+\/messages$/.test(url.pathname)
          || url.pathname === '/api/life-feed')
      ) {
        return send(response, 405, JSON.stringify({ error: 'Method not allowed.' }), 'application/json; charset=utf-8', { Allow: 'GET' });
      }
      if (method !== 'GET') {
        // A cross-site form cannot send JSON, and a cross-site script cannot pass the origin check.
        if (!request.headers['content-type']?.includes('application/json')) throw new HttpError(415, 'Requests must send JSON.');
        const origin = request.headers.origin;
        if (origin && new URL(origin).host !== request.headers.host) throw new HttpError(403, 'Cross-site requests are refused.');
      }
      if (session && url.pathname === '/api/life/logout') {
        this.lifeAccess.revoke(session.id);
        return send(response, 200, '{"ok":true}', 'application/json', {
          'Set-Cookie': `${lifeCookie}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
        });
      }
      const requestedPath = url.pathname;
      if (method === 'GET' && requestedPath === '/api/overview' && this.onTrayRefresh) {
        // A successful panel Retry can precede the tray's next reconnect
        // probe. Never feed successful tray probes back into the poller.
        response.once('finish', () => {
          const recovered = this.overviewFailed && response.statusCode === 200;
          this.overviewFailed = response.statusCode !== 200;
          if (recovered && !request.headers.authorization) this.onTrayRefresh?.();
        });
      }
      if (session && requestedPath.startsWith('/api/life/media/')) {
        // Only resolve an opaque reference against a fresh, scoped projection.
        // Then use the normal attachment handlers for the original-file checks.
        url = new URL(this.visibleMedia(session, requestedPath), url);
      }
      if (url.pathname === '/api/live' && method === 'GET') return this.live(request, response);
      if (url.pathname === '/api/chronicle/export' && method === 'GET') {
        const format = url.searchParams.get('format') ?? 'html';
        if (format !== 'html' && format !== 'markdown') throw new HttpError(400, 'Invalid chronicle format.');
        const file = this.reader.exportChronicle({ ...chronicleOptions(url), format, secrets: this.allKnownSecrets(), sessionToken: this.token });
        return send(response, 200, file.body, file.contentType, { 'Content-Disposition': `attachment; filename="${file.filename}"` });
      }
      if (url.pathname === '/api/replay-drafts/export' && method === 'GET') {
        const exported = toReplayCases(this.replayDrafts.list());
        const headers: Record<string, string> = url.searchParams.get('download') === 'true'
          ? { 'Content-Disposition': 'attachment; filename="replay-cases.json"' }
          : {};
        return send(response, 200, JSON.stringify(exported, null, 2) + '\n', 'application/json; charset=utf-8', headers);
      }
      const drawingImage = /^\/api\/gallery\/([^/]+)\/image$/.exec(url.pathname);
      if (drawingImage && method === 'GET') {
        const id = decodeURIComponent(drawingImage[1]!);
        if (!drawingIdPattern.test(id)) throw new HttpError(404, 'Drawing not found.');
        const thumbnail = url.searchParams.get('thumbnail');
        const picture = this.reader.drawingImage(this.drawingDirectory(), id, thumbnail === 'only' ? 'only' : thumbnail === 'true');
        if (!picture) throw new HttpError(404, 'The image is missing or deleted.');
        const extension = picture.mimeType === 'image/jpeg' ? 'jpg' : picture.mimeType === 'image/webp' ? 'webp' : 'png';
        return send(response, 200, picture.data, picture.mimeType, url.searchParams.get('download') === 'true' ? { 'Content-Disposition': `attachment; filename="${id.slice(8)}.${extension}"` } : {});
      }
      for (const route of this.routes) {
        const match = route.method === method && route.pattern.exec(url.pathname);
        if (!match) continue;
        if (route.local) requireLocalSetup(request);
        const limit = url.pathname === '/api/persona/import-card' ? Math.ceil(MAX_CARD_BYTES / 3) * 4 + 8192
          : url.pathname === '/api/persona' && method === 'PUT' ? Math.ceil(MAX_CARD_BYTES / 3) * 4 + 2_000_000
          : LOCAL_UPLOAD_ROUTE.test(url.pathname) ? 8 * 1024 * 1024 : undefined;
        const body = method === 'GET' ? {} : await readBody(request, limit);
        // The repair UI can fall back to default credentials on malformed JSON.
        // Subscription calls must never silently select that sibling profile.
        if ((body?.provider?.apiKeyEnv === CHATGPT || body?.model?.apiKeyEnv === CHATGPT)
          && ['/api/providers/models', '/api/test/model', '/api/probe/model', '/api/eval/model', '/api/eval/run'].includes(url.pathname)) {
          this.oauthTarget();
          if (body.apiKey) throw new HttpError(400, 'Leave the API key empty for ChatGPT.');
        }
        let origin: string | undefined;
        const evalConfig = !body?.model && (url.pathname === '/api/eval/run' || url.pathname === '/api/eval/model')
          ? this.current().config : undefined;
        const accountModel = guards && (body?.model?.apiKeyEnv === DEEPSEEK || body?.provider?.apiKeyEnv === DEEPSEEK
          || (evalConfig && modelUse(evalConfig, body?.role === 'review' ? 'review' : 'main').thinking.apiKeyEnv === DEEPSEEK));
        if (accountModel || url.pathname.startsWith('/api/oauth/deepseek/') || url.pathname === '/api/deepseek/balance') {
          origin = loopbackOrigin(request.headers.host, request.socket.remoteAddress);
          if (request.headers.origin && request.headers.origin !== origin) throw new HttpError(403, 'Cross-site requests are refused.');
          if (accountModel && body.apiKey !== undefined) throw new HttpError(400, 'Leave the API key out for DeepSeek login.');
          if (accountModel) this.deepSeekTarget();
        }
        // The offline worker takes its own guards (exclusive on confirm).
        // requireStopped independently guards the local profile reads.
        if (url.pathname === '/api/backups/restore') guards?.dispose();
        const result = await route.handler({ origin, port: request.socket.localPort, url, body, params: match.slice(1), session, obsolete: () => response.destroyed });
        if (result instanceof BinaryMedia) {
          // An asynchronous voice lookup may have raced a forget or a revoke.
          if (session) this.visibleMedia(session, requestedPath);
          return sendBinaryMedia(request, response, result);
        }
        return send(response, 200, JSON.stringify(result ?? null));
      }
      throw new HttpError(404, 'Unknown API.');
    } catch (error) {
      const details = !session && error instanceof HttpError ? error.details : undefined;
      const status = errorStatus(error);
      const conflict = !session && status === 409 && /^\/api\/(?:config$|onboarding\/model$|providers(?:\/models)?$|(?:test|probe)\/model$|eval\/(?:run|model)$|deepseek\/balance$|oauth\/deepseek\/)/.test(url.pathname);
      let secretRevision: string | undefined;
      if (conflict) {
        try { secretRevision = error instanceof ModelRevisionConflict ? error.revision : this.files.credentials().revision; }
        catch { /* A damaged profile may be the reason for the conflict. */ }
      }
      send(response, status, JSON.stringify({ error: session ? 'Life request unavailable.' : errorText(error), ...details,
        ...(conflict && { code: details?.code ?? modelConflictCode(error), secretRevision }),
      }));
    }
  }
  /** Server-sent events from the shared live subscription; a viewer too slow to keep up is let go. */
  private live(request: IncomingMessage, response: ServerResponse) {
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    response.flushHeaders();
    this.streams.add(response);
    const unsubscribe = this.mirror.subscribe(packet => {
      if (response.writableLength > 2_000_000) { response.destroy(); return; }
      response.write(`data: ${JSON.stringify(packet)}\n\n`);
    });
    const heartbeat = setInterval(() => response.write(': keep-alive\n\n'), 25_000);
    response.on('close', () => { this.streams.delete(response); clearInterval(heartbeat); unsubscribe(); });
  }
  private async sendAsset(response: ServerResponse, source: Buffer, type: string, csp?: string) {
    const { status, body, headers } = await this.staticAssets.get(source, type, response.req.headers);
    if (csp) headers['Content-Security-Policy'] = csp;
    send(response, status, body, type, headers);
  }
  private asset(pathname: string, response: ServerResponse) {
    if (pathname === '/life' || pathname === '/life/') return this.indexPage(response, 'life/index.html');
    if (pathname === '/' || pathname === '/index.html') return this.indexPage(response, 'index.html');
    let root: string; let relative: string;
    if (pathname.startsWith('/app/')) { root = publicDir; relative = pathname.slice(5); }
    else if (pathname.startsWith('/vendor/')) {
      const [name, ...rest] = pathname.slice(8).split('/');
      if (!name || !vendored.has(name)) return send(response, 404, 'Not found.', 'text/plain; charset=utf-8');
      root = resolve(modulesDir, name); relative = rest.join('/');
    } else return send(response, 404, 'Not found.', 'text/plain; charset=utf-8');
    const file = decoded(relative);
    if (file === undefined) return send(response, 404, 'Not found.', 'text/plain; charset=utf-8');
    const path = resolve(root, file);
    const type = types[extname(path)];
    if (!path.startsWith(root + sep) || !type || !existsSync(path) || !statSync(path).isFile()) return send(response, 404, 'Not found.', 'text/plain; charset=utf-8');
    return this.sendAsset(response, readFileSync(path), type);
  }
  /** The page allows its own scripts and the import map inlined in it, by the map's hash. */
  private indexPage(response: ServerResponse, file: string) {
    const html = readFileSync(resolve(publicDir, file));
    const map = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html.toString('utf8'))?.[1] ?? '';
    const digest = createHash('sha256').update(map).digest('base64');
    const csp = `default-src 'self'; script-src 'self' 'sha256-${digest}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: http:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
    return this.sendAsset(response, html, types['.html']!, csp);
  }
  listen(host: string, port: number): Promise<Server> {
    const server = createServer((request, response) => { void this.handle(request, response, host).catch(error => { if (!response.headersSent) send(response, 500, JSON.stringify({ error: errorText(error) })); else response.destroy(); }); });
    return new Promise((done, fail) => { server.once('error', fail); server.listen(port, host, () => done(server)); });
  }
  close() {
    this.profile.qq.clear();
    this.deepSeek.clear();
    this.profile.chronicle.close();
    this.snapshots.close();
    this.mirror.close();
    this.jobs.close();
    void this.managedDaemon?.close();
  }
  async closeAsync() {
    this.profile.qq.clear();
    this.deepSeek.clear();
    this.profile.chronicle.close();
    this.snapshots.close();
    this.mirror.close();
    this.jobs.close();
    await this.managedDaemon?.close();
  }
}

export async function runWebUi(configPath: string, options: RunWebUiOptions = {}) {
  if (options.bundledAppsDir) {
    process.env.QIUYUE_BUNDLED_APPS_DIR = resolve(options.bundledAppsDir);
  }
  const files = new OperatorFiles(configPath);
  let raw: Record<string, any> = {};
  try { raw = files.raw(); } catch (error) {
    if (existsSync(configPath)) {
      console.error(ui(`The configuration is not readable (${errorText(error)}); using default page settings.`, `配置无法读取（${errorText(error)}），网页使用默认设置。`));
    }
  }
  // The desktop shell owns all four management settings: exact loopback,
  // ephemeral port, per-launch authentication and the managed supervisor.
  // Preserve a valid custom token name for child environment filtering only.
  // Standalone WebUI continues to require valid listener and auth settings.
  const pinnedDesktop = options.desktop && options.host === '127.0.0.1' && options.port === 0;
  const envName = raw.webui?.tokenEnv;
  const settings = webuiSettings(pinnedDesktop
    ? { webui: { tokenEnv: typeof envName === 'string' && CREDENTIAL_ENV_PATTERN.test(envName) ? envName : 'WEBUI_TOKEN' } }
    : raw);
  const host = options.host ?? settings.host;
  const port = options.port ?? settings.port;

  let token: string;
  let configured: string | undefined;
  if (options.desktop) {
    // Desktop shell uses its own dedicated per-launch session credential so custom
    // `webui.tokenEnv` in imported configs cannot desync the shell, and removes it
    // from `process.env` immediately so child processes never inherit it (ADR-0020).
    const desktopEnvToken = process.env.QIUYUE_DESKTOP_SESSION_TOKEN?.trim() || process.env.WEBUI_TOKEN?.trim();
    delete process.env.QIUYUE_DESKTOP_SESSION_TOKEN;
    token = desktopEnvToken || randomBytes(24).toString('base64url');
  } else {
    configured = files.credentials().get(settings.tokenEnv);
    token = configured || randomBytes(24).toString('base64url');
  }

  let shuttingDown = false;
  let server: Server | undefined;
  let app: WebUi | undefined;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void (async () => {
      try { await app?.closeAsync(); }
      finally {
        server?.closeAllConnections();
        server?.close();
      }
    })();
  };

  app = new WebUi(configPath, token, WebUi.paths(configPath), {
    ...(options.desktop ? { applyProxy: desktopProxyController() } : {}),
    managed: options.managed === true || options.desktop === true,
    desktop: options.desktop === true,
    portable: options.portable === true,
    tokenEnv: settings.tokenEnv,
    ...(options.bundledAppsDir !== undefined ? { bundledAppsDir: options.bundledAppsDir } : {}),
    ...(options.systemProxyUrl !== undefined ? { systemProxyUrl: options.systemProxyUrl } : {}),
    onShutdown: shutdown,
    onTrayRefresh: options.desktop ? () => console.log('QIUYUE_TRAY_REFRESH') : undefined,
  });
  try { server = await app.listen(host, port); }
  catch (error) {
    // Stop the display reconnect timer so the shell sees the real bind
    // failure and can offer Retry instead of waiting for its boot timeout.
    await app.closeAsync();
    throw error;
  }
  const bound = server.address() as AddressInfo | null;
  const actualPort = bound?.port ?? port;
  const address = host.includes(':') ? `[${host}]` : host;
  const url = `http://${address}:${actualPort}/`;

  if (options.desktop || process.env.QIUYUE_WEBUI_READY_JSON === '1') {
    console.log(`QIUYUE_WEBUI_READY ${JSON.stringify({
      url,
      host,
      port: actualPort,
      configPath: files.configPath,
      managed: app.desktopMeta.managed,
      desktop: app.desktopMeta.desktop,
      portable: app.desktopMeta.portable,
    })}`);
  } else {
    console.log(ui(`Management page: ${url}`, `管理网页：${url}`));
    console.log(configured
      ? ui(`Sign in with the value of ${settings.tokenEnv}.`, `使用 ${settings.tokenEnv} 的值登录。`)
      : ui(`${settings.tokenEnv} is not set; this start's access token: ${token}`, `未设置 ${settings.tokenEnv}；本次启动的访问令牌：${token}`));
  }

  const shouldAutoStart = Boolean(
    app.managedDaemon
    && (options.autoStart || (options.desktop && app.desktopSettings.read().autoStartDaemon)),
  );
  if (shouldAutoStart && existsSync(files.configPath)) {
    try {
      const cfg = loadConfig(files.configPath);
      const readiness = modelReadiness(cfg, files.credentials().get);
      if (readiness.problems.length === 0) {
        void app.managedDaemon!.start().catch(error => {
          console.error(ui(`Auto-start daemon skipped: ${errorText(error)}`, `自动启动常驻进程失败：${errorText(error)}`));
        });
      }
    } catch {
      // Invalid or incomplete config waits for onboarding / operator repair.
    }
  }

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
