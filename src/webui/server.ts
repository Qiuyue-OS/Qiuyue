import { chatMediaBindings } from './app-media.js';
import { DEEPSEEK, DeepSeekError } from '../deepseek-store.js';
import { DeepSeekLogins, loopbackOrigin } from '../oauth-deepseek.js';
import { isPublishedLoopbackPeer } from '../local-peer.js';
import { CHATGPT } from '../oauth-store.js';
import { OpenAILogins } from '../oauth-openai.js';
import { piAccount } from '../pi-accounts.js';
import { PiLogins } from '../pi-login.js';
import { AccountScans } from './account-scans.js';
import { CredentialConflictError, oauthProfile } from '../credentials.js';
import { requireVaultForWrites } from '../vault.js';
import { DesktopVault, vaultEndpoint } from './vault.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { sameConfigPath } from '../platform-io.js';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { controlSocketProblem, loadConfig, readMemoryFading, webuiSettings } from '../config.js';
import { modelReadiness, modelUse } from '../model.js';
import { assertIdleEndpoint, ControlProfileError } from '../control-connection.js';
import { callControl, daemonStatus, type ControlRequest } from '../control.js';
import { checkDatabaseDaemonLease, daemonLeaseHeld } from '../store.js';
import { databaseGuard, RESTORE_LOCK_SUFFIX, RestoreUnavailable } from '../store/database-lock.js';
import { publicFetch } from '../web.js';
import { errorText } from '../domain.js';
import { appInstanceBinding } from '../app-manager.js';
import { CREDENTIAL_ENV_PATTERN } from '../app-manifest.js';
import { SnapshotProcess } from './snapshot-process.js';
import { ChronicleProcess } from './chronicle-process.js';
import { MAX_CARD_BYTES } from '../persona-card-container.js';
import { installAppPackage } from '../app-pkg.js';
import { ui } from '../ui-language.js';
import { LiveMirror, ManagedDaemon, ServiceJobs, alive, processStartedAt } from './daemon.js';
import {
  DesktopSettingsStore,
  ReleaseUpdateChecker,
  buildChildProxyEnv,
  createDesktopRuntimeMeta,
  desktopProxyController,
  resolveEffectiveProxyUrl,
  type DesktopRuntimeMeta,
  type DesktopSettings,
} from './desktop.js';
import { ConflictError, OperatorFiles, hash } from './files.js';
import { ProviderProfiles } from './providers.js';
import { diagnosticBundle } from './diagnostics.js';
import { LifeReader, type ChronicleConfig } from './reader.js';
import { EvalHistoryStore, PricingStore, ReplayDraftStore } from './workbench.js';
import { loginPage } from './login.js';
import { primaryChat } from './life/preview.js';
import { connectPage, LifeAccess, lifeCookie, lifeMediaPath, lifetime, type LifeSession } from './life/access.js';
import { BinaryMedia } from './app-media.js';
import { type Handler, type ResponseHandler, type RouteDescription, Routes } from './routes/registry.js';
import { decoded, HttpError, htmlType, localAccess, send, sendBinaryMedia, REOPEN_MESSAGE } from './routes/http.js';
import {
  type Paths,
  type Current,
  type Services,
  createInspection,
  identityName,
  isDaemonOfflineError,
  drawingDirectory,
} from './routes/context.js';
import { registerCredentials } from './routes/credentials.js';
import { ModelRevisionConflict, modelConflictCode } from './routes/model-bindings.js';
import { registerService, resolveServiceBackend } from './routes/service.js';
import { registerAssets } from './routes/assets.js';
import { registerDesktop } from './routes/desktop.js';
import { registerOverview } from './routes/overview.js';
import { registerEvents } from './routes/events.js';
import { registerConversations } from './routes/conversations.js';
import { registerMemory } from './routes/memory.js';
import { registerChronicle } from './routes/chronicle.js';
import { registerReplay } from './routes/replay.js';
import { registerConfig } from './routes/config.js';
import { registerPersona } from './routes/persona.js';
import { registerOnboarding } from './routes/onboarding.js';
import { registerModels } from './routes/models.js';
import { registerPackages } from './routes/packages.js';
import { registerApps } from './routes/apps.js';
import { registerAppInstances } from './routes/app-instances.js';
import { registerAppViews } from './routes/app-views.js';
import { registerLocalChat } from './routes/local-chat.js';
import { registerLife } from './routes/life.js';
import { registerAccounts } from './routes/accounts.js';
import { registerBackups } from './routes/backups.js';
import { registerOAuth } from './routes/oauth.js';

const cookie = 'qiuyue_webui';

// All other APIs can consult the profile, including ostensibly read-only
// exports and previews submitted as POSTs. Card import only decodes an upload.
const profileIndependent = new Set([
  'POST /api/desktop/shutdown', 'GET /api/desktop/info', 'GET /api/desktop/updates',
  'GET /api/setup/local-probes', 'GET /api/catalog', 'GET /api/eval/cases',
  'GET /api/persona/starters', 'POST /api/persona/import-card', 'POST /api/life/logout',
]);

const LOCAL_UPLOAD_ROUTE = /^\/api\/(?:apps\/[^/]+\/composer|life)\/uploads$/;

function errorStatus(error: unknown) {
  if (error instanceof RestoreUnavailable) return 503;
  if (error instanceof HttpError || error instanceof DeepSeekError) return error.status;
  if (error instanceof ConflictError || error instanceof CredentialConflictError || error instanceof ControlProfileError) return 409;
  return 400;
}

function requireLocalSetup(request: IncomingMessage) {
  const peer = request.socket.remoteAddress?.replace(/^::ffff:/, '');
  const host = request.headers.host;
  const origin = request.headers.origin;
  if (!(peer === '::1' || peer?.startsWith('127.') || isPublishedLoopbackPeer(peer))
    || !host || !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)
    || (origin !== undefined && origin !== 'http://' + host)
    || ['cross-site', 'same-site'].includes(request.headers['sec-fetch-site'] ?? '')) {
    throw new HttpError(403, 'Local operator access required.', localAccess);
  }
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

export interface WebUiOptions {
  readonly fetchConversationImage?: typeof publicFetch;
  readonly applyProxy?: (url: string | null) => void;
  readonly managed?: boolean;
  readonly desktop?: boolean;
  readonly portable?: boolean;
  readonly bundledAppsDir?: string;
  readonly systemProxyUrl?: string | null;
  readonly tokenEnv?: string;
  readonly onShutdown?: () => void;
  readonly onTrayRefresh?: () => void;
  readonly onVaultOpen?: () => void;
  readonly autoStart?: boolean;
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
  private readonly clearSnapshotListing: () => void;
  private readonly streams = new Set<ServerResponse>();
  readonly desktopMeta: DesktopRuntimeMeta;
  readonly desktopSettings: DesktopSettingsStore;
  readonly managedDaemon?: ManagedDaemon;
  readonly updateChecker: ReleaseUpdateChecker;
  readonly vault?: DesktopVault;
  private readonly startupTokenEnv?: string;
  private readonly onShutdown?: () => void;
  private readonly onTrayRefresh?: () => void;
  private overviewFailed = false;
  private readonly applyProxy?: (url: string | null) => void;
  private readonly fetchConversationImage: typeof publicFetch;
  private readonly routes = new Routes();
  private readonly inspection = createInspection(() => this.reader);
  private readonly logins = new OpenAILogins();
  private readonly piLogins = new PiLogins();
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
    this.fetchConversationImage = options.fetchConversationImage ?? publicFetch;
    this.applyProxy?.(this.proxyFor(this.desktopSettings.read()));
    this.updateChecker = options.updateChecker ?? new ReleaseUpdateChecker(this.desktopMeta.version);
    this.startupTokenEnv = options.tokenEnv;
    this.onShutdown = options.onShutdown;
    this.onTrayRefresh = options.onTrayRefresh;
    const credentials = registerCredentials(this.routes, {
      files: this.files, current: () => this.current(), providers: () => this.providers,
      invalidate: this.inspection.invalidate, managementTokenEnvNames: this.managementTokenEnvNames.bind(this),
      desktop: this.desktopMeta.desktop, token: this.token,
    });
    const rememberCredentials = () => {
      try { credentials.allKnownSecrets(); } catch { /* The page must still open to repair broken configuration. */ }
    };
    if (options.desktop && options.onVaultOpen) {
      this.vault = new DesktopVault(this.files, !!options.portable, () => this.requireStopped(), () => {
        rememberCredentials();
        options.onVaultOpen!();
        this.onTrayRefresh?.();
      }, () => !!options.autoStart || this.desktopSettings.read().autoStartDaemon);
      this.routes.on('POST', vaultEndpoint, ({ body }) => this.vault!.submit(body), { local: true });
    } else rememberCredentials();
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
    this.clearSnapshotListing = this.register(credentials);
  }
  private bindProfile(paths: Paths) {
    const display = (): ChronicleConfig => {
      // The chronicle only needs display settings. It also works with a stopped daemon or a broken App configuration.
      let raw: Record<string, any> = {};
      let memory: ChronicleConfig['memory'];
      try {
        raw = this.files.raw();
        memory = { fading: readMemoryFading(raw.memory?.fading) };
      } catch { /* defaults until the configuration is repaired */ }
      return { memory, timeZone: raw.timeZone, uiLanguage: raw.uiLanguage === 'zh' ? 'zh' : 'en',
        identity: { name: identityName(undefined, raw) }, drawingDirectory: drawingDirectory(this.files) };
    };
    const reader = new LifeReader(paths.database, display);
    const owner = { configPath: this.files.configPath, database: paths.database };
    const mirror = new LiveMirror(paths.socket, 300, owner);
    const data = resolve(dirname(paths.database), 'webui');
    return {
      paths, owner, reader, mirror, jobs: new ServiceJobs(mirror, reader), chronicle: new ChronicleProcess(paths.database, display),
      scans: new AccountScans(),
      providers: new ProviderProfiles(resolve(data, 'providers.json'), dirname(this.files.configPath)),
      pricing: new PricingStore(resolve(data, 'pricing.json')),
      evalHistory: new EvalHistoryStore(resolve(data, 'eval-history.json')),
      replayDrafts: new ReplayDraftStore(resolve(data, 'replay-drafts.json')),
    };
  }
  private detachProfile() {
    this.profile.scans.clear();
    this.deepSeek.clear();
    this.profile.chronicle.close();
    this.logins.clear();
    this.piLogins.close();
    this.lifeAccess.clear();
    this.inspection.invalidate();
    this.clearSnapshotListing();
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
    try { checkDatabaseDaemonLease(database); }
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
  private current(): Current {
    // A file that is not even JSON still opens the page, whose editor is where it gets repaired.
    let raw: Record<string, any> = {};
    try {
      const text = this.files.configText();
      raw = this.files.raw(text);
      return { raw, config: loadConfig(this.files.configPath), configHash: hash(text) };
    } catch (error) { return { raw, error: errorText(error) }; }
  }
  /** Only the daemon changes her state (ADR-0020): with none running the page refuses rather than open the life database itself. */
  private callDaemon(request: ControlRequest) {
    return callControl(this.paths.socket, request, this.profile.owner);
  }
  private async control(args: string[]) {
    try { return await this.callDaemon({ args }); }
    catch (error) {
      if (['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw new HttpError(409, 'The daemon is not running. Start it first; the page does not change the life database itself.');
      throw error;
    }
  }
  private proxyFor(settings: DesktopSettings) {
    return resolveEffectiveProxyUrl(settings, this.desktopMeta.systemProxyUrl, {});
  }
  private async installPackage(source: string, appsDir: string, raw: Record<string, any>) {
    // ADR-0020: only prebuilt packages, no source build scripts or inherited management tokens.
    const installed = await installAppPackage(source, {
      appsDir,
      ...(this.desktopMeta.bundledAppsDir ? { bundledAppsDir: this.desktopMeta.bundledAppsDir } : {}),
      allowSourceBuild: false,
      stripEnvKeys: this.managementTokenEnvNames(raw),
    });
    this.inspection.invalidate();
    return installed;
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
    const service = await resolveServiceBackend(this.current().raw, this.managedDaemon)?.state();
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
    const projected = includeHistory && target && config
      ? { ...target, mediaRules: chatMediaBindings(config, target.instanceId).rules } : undefined;
    const { dbId, history } = this.reader.lifeSnapshot(projected);
    const scope = config && target && dbId ? hash(JSON.stringify([
      dbId, target, appInstanceBinding(config, target.instanceId), config.identity,
    ])) : undefined;
    this.lifeAccess.bind(scope);
    if (session && (scope !== session.scope || !this.lifeAccess.active(session))) {
      this.lifeAccess.revoke(session.id);
      throw new HttpError(401, 'Private chat access ended.');
    }
    const revision = hash(JSON.stringify([configHash, target, dbId, session?.id]));
    // Reset private UI state on a restore or an identity, conversation or session
    // change. Other edits invalidate stale writes only, not an unsent draft.
    const viewKey = hash(JSON.stringify([scope, dbId, session?.id]));
    return { target, revision, viewKey, config, raw, history, scope };
  }
  private register(credentials: ReturnType<typeof registerCredentials>) {
    const { routes, files } = this;
    const { continuity, invalidate } = this.inspection;
    const { allKnownSecrets } = credentials;
    const { bundledAppsDir } = this.desktopMeta;
    const current = () => this.current();
    const paths = () => this.paths;
    const reader = () => this.reader;
    const jobs = () => this.jobs;
    const mirror = () => this.mirror;
    const pricing = () => this.pricing;
    const providers = () => this.providers;
    const assertBoundProfile = () => this.assertBoundProfile();
    const matchesProfile = this.matchesProfile.bind(this);
    const switchProfile = this.switchProfile.bind(this);
    const callDaemon = this.callDaemon.bind(this);
    const control = this.control.bind(this);
    const probeDaemon = this.probeDaemon.bind(this);
    const backend = (raw: Record<string, any>) => resolveServiceBackend(raw, this.managedDaemon);
    const managementTokenEnvNames = this.managementTokenEnvNames.bind(this);
    const installPackage: Services['installPackage'] = (...args) => this.installPackage(...args);

    const login: ResponseHandler = ({ request, response }) => this.login(request, response);
    routes.direct('GET', '/login', login, 'public');
    routes.direct('POST', '/login', login, 'public');
    routes.direct('POST', '/chat/connect', ({ request, response }) => {
      const operator = this.authorized(request);
      const session = operator ? undefined : this.lifeAccess.find(request.headers.cookie);
      if (operator || this.reopenRequired || this.changingProfile) return send(response, 409, '{}');
      return this.connectLife(request, response, session);
    }, 'public');
    registerAssets(routes);
    const desktopInfoPayload = registerDesktop(routes, {
      jobs,
      desktopMeta: this.desktopMeta, desktopSettings: this.desktopSettings, managedDaemon: this.managedDaemon, vault: this.vault,
      proxyFor: this.proxyFor.bind(this), applyProxy: this.applyProxy, updateChecker: this.updateChecker,
      onShutdown: this.onShutdown, clearOnboarding: () => this.profile.scans.clear(),
    });
    registerService(routes, {
      files, jobs, paths, reader, control, allKnownSecrets, assertBoundProfile, matchesProfile, probeDaemon, switchProfile,
      resolveServiceBackend: backend, requireIdleDatabase: this.requireIdleDatabase.bind(this),
    });
    registerOverview(routes, {
      files, current, jobs, reader, pricing, mirror, continuity, allKnownSecrets, probeDaemon,
      resolveServiceBackend: backend, desktopInfoPayload,
    });
    registerEvents(routes, {
      current, paths, reader, mirror, allKnownSecrets, callDaemon, control,
      streams: this.streams,
    });
    registerConversations(routes, { current, files, paths, reader, allKnownSecrets, callDaemon, fetchConversationImage: this.fetchConversationImage });
    registerMemory(routes, {
      current, reader, control,
      redactions: () => [...allKnownSecrets(), this.token],
    });
    registerChronicle(routes, {
      reader, files, allKnownSecrets, callDaemon,
      profile: () => this.profile, token: this.token,
    });
    registerReplay(routes, { replayDrafts: () => this.replayDrafts });
    registerConfig(routes, {
      files, current, paths, reader, providers, continuity, switchProfile, allKnownSecrets,
      clearPendingLogins: () => { this.deepSeek.clear(); this.piLogins.close(); },
    });
    const persona = registerPersona(routes, {
      files, current, reader, paths, callDaemon, allKnownSecrets, continuity,
    });
    registerOnboarding(routes, {
      files, providers, invalidate, callDaemon, probeDaemon,
      secrets: credentials.secrets,
    });
    registerModels(routes, {
      current, files, providers, pricing, reader, allKnownSecrets, errorStatus,
      knownValues: credentials.knownValues, rememberSecrets: credentials.rememberSecrets, evalHistory: () => this.evalHistory,
    });
    registerPackages(routes, {
      files, current, callDaemon, bundledAppsDir, installPackage, managementTokenEnvNames, invalidate,
    });
    registerApps(routes, {
      files, current, bundledAppsDir, callDaemon, control, probeDaemon, continuity, invalidate,
      instanceTools: this.inspection.instanceTools,
    });
    registerAppInstances(routes, { files, current, continuity, invalidate });
    const views = registerAppViews(routes, { files, current, callDaemon });
    const chat = registerLocalChat(routes, { files, paths, callDaemon, views });
    registerLife(routes, {
      reader, current, mirror, assertBoundProfile,
      lifeAccess: this.lifeAccess, lifeView: this.lifeView.bind(this), visibleMedia: this.visibleMedia.bind(this), persona, chat,
    });
    registerAccounts(routes, {
      files, current, reader, bundledAppsDir, installPackage, invalidate, assertBoundProfile,
      credentialUsed: credentials.credentialUsed, scans: () => this.profile.scans, unavailable: () => this.changingProfile || this.reopenRequired,
    });
    const clearSnapshotListing = registerBackups(routes, {
      files, control, matchesProfile,
      snapshots: this.snapshots, busy: () => this.jobs.pending || this.activeRequests > 1,
      setChanging: value => { this.changingProfile = value; }, requireStopped: () => this.requireStopped(),
      rebindProfile: (db, socket) => this.rebindProfile(db, socket), detachProfile: () => this.detachProfile(),
      reopenRequired: () => this.reopenRequired,
    });
    registerOAuth(routes, {
      files, providers, allKnownSecrets,
      deepSeek: this.deepSeek, logins: this.logins, piLogins: this.piLogins, deepSeekTarget: () => this.deepSeekTarget(),
      oauthTarget: this.oauthTarget.bind(this), guardCallback: this.guardCallback.bind(this),
    });
    return clearSnapshotListing;
  }

  listRoutes(): RouteDescription[] {
    return this.routes.list();
  }

  private async startupRead(read: Handler, request: Parameters<Handler>[0]) {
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
  }

  private guardCallback(handler: ResponseHandler, refuseLife = false): ResponseHandler {
    return async input => {
      const { request, response } = input;
      if (this.reopenRequired || this.changingProfile) return send(response, 409, 'Profile unavailable.', 'text/plain');
      if (refuseLife && !this.authorized(request) && this.lifeAccess.find(request.headers.cookie)) return send(response, 403, 'Operator access required.', 'text/plain');
      using guards = new DisposableStack();
      try { this.guardRequestProfile(guards); }
      catch (error) { return send(response, errorStatus(error), errorText(error), 'text/plain'); }
      this.activeRequests++;
      try { await handler(input); }
      finally { this.activeRequests--; }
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
    const match = this.routes.match(request.method, url.pathname);
    if (this.vault?.locked && (url.pathname.startsWith('/chat') || url.pathname.endsWith('/callback'))) {
      return send(response, 423, '{}');
    }
    if (match?.route.kind === 'response' && match.route.access === 'public') {
      return match.route.handler({ request, response, url, params: match.params });
    }
    if (url.pathname === '/login') return send(response, 405, 'Method not allowed.', 'text/plain; charset=utf-8');
    const operator = this.authorized(request);
    const session = operator ? undefined : this.lifeAccess.find(request.headers.cookie);
    if (!operator && !(session && match?.route.access === 'life')) {
      if (request.method === 'GET' && (url.pathname === '/chat' || url.pathname === '/chat/')) {
        return this.lifeSignIn(response, false);
      }
      if (!url.pathname.startsWith('/api/')) return this.signInPage(response, false);
      if (!session) return send(response, 401, JSON.stringify({ error: 'Sign in first.' }));
      return send(response, 403, JSON.stringify({ error: 'Operator access required.' }));
    }
    if (url.pathname.startsWith('/api/')) {
      if (this.vault?.locked) {
        const blocked = await this.vault.block(request.method, url.pathname);
        if (blocked) return send(response, blocked.status, JSON.stringify(blocked.body));
      }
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
      try { return await this.api(request, response, url, match, independent ? undefined : guards, session); }
      finally {
        this.activeRequests--;
        // A paired client may be asleep throughout a switch and switch back.
        // Observe operator changes even when no linked browser is polling.
        if (!independent && operator && this.lifeAccess.hasGrants && request.method !== 'GET' && !url.pathname.startsWith('/api/life')) {
          try { this.lifeView(false); } catch { this.lifeAccess.clear(); }
        }
      }
    }
    if (request.method !== 'GET') return send(response, 405, 'Method not allowed.', 'text/plain; charset=utf-8');
    if (match?.route.kind === 'response') return match.route.handler({ request, response, url, params: match.params, session });
    return send(response, 404, 'Not found.', 'text/plain; charset=utf-8');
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
    send(response, 401, connectPage(failed, language), htmlType, {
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
      Location: '/chat',
      'Set-Cookie': `${lifeCookie}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${lifetime}${origin.startsWith('https:') ? '; Secure' : ''}`,
    });
  }
  private async login(request: IncomingMessage, response: ServerResponse) {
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
    return send(response, 401, loginPage(failed, tokenEnv), htmlType, {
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
  private async api(
    request: IncomingMessage, response: ServerResponse, url: URL, match: ReturnType<Routes['match']>,
    guards: DisposableStack | undefined, session?: LifeSession,
  ) {
    try {
      const method = request.method ?? 'GET';
      // Read-only unified conversations & autonomous life feed routes reject all non-GET methods with 405.
      if (
        method !== 'GET'
        && (url.pathname === '/api/conversations'
          || /^\/api\/conversations\/[^/]+\/messages$/.test(url.pathname)
          || /^\/api\/conversations\/[^/]+\/images\/[^/]+$/.test(url.pathname)
          || url.pathname === '/api/life-feed')
      ) {
        return send(response, 405, JSON.stringify({ error: 'Method not allowed.' }), 'application/json; charset=utf-8', { Allow: 'GET' });
      }
      if (method !== 'GET') {
        // A cross-site form cannot send JSON, and a cross-site script cannot pass the origin check.
        if (!request.headers['content-type']?.includes('application/json')) throw new HttpError(415, 'Requests must send JSON.');
        const origin = request.headers.origin;
        if (url.pathname === vaultEndpoint && origin !== 'http://' + request.headers.host) throw new HttpError(403, 'Local origin required.');
        if (origin && new URL(origin).host !== request.headers.host) throw new HttpError(403, 'Cross-site requests are refused.');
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
      if (match?.route.kind === 'media' && session) {
        // Only resolve an opaque reference against a fresh, scoped projection.
        // Then use the normal attachment handlers for the original-file checks.
        url = new URL(match.route.resolve(session, requestedPath), url);
        match = this.routes.match(method, url.pathname);
      }
      if (!match || match.route.kind === 'media') throw new HttpError(404, 'Unknown API.');
      const { route, params } = match;
      if (route.kind === 'response') return route.handler({ request, response, url, params, session });
      if (route.local) requireLocalSetup(request);
      const limit = url.pathname === vaultEndpoint ? 8192
        : url.pathname === '/api/persona/import-card' ? Math.ceil(MAX_CARD_BYTES / 3) * 4 + 8192
        : url.pathname === '/api/persona' && method === 'PUT' ? Math.ceil(MAX_CARD_BYTES / 3) * 4 + 2_000_000
        : LOCAL_UPLOAD_ROUTE.test(url.pathname) ? 8 * 1024 * 1024 : undefined;
      const body = method === 'GET' ? {} : await readBody(request, limit);
      // The repair UI can fall back to default credentials on malformed JSON.
      // Subscription calls must never silently select that sibling profile.
      if ((body?.provider?.apiKeyEnv === CHATGPT || body?.model?.apiKeyEnv === CHATGPT)
        && ['/api/providers/models', '/api/test/model', '/api/probe/model', '/api/eval/run'].includes(url.pathname)) {
        this.oauthTarget();
        if (body.apiKey) throw new HttpError(400, 'Leave the API key empty for ChatGPT.');
      }
      let origin: string | undefined;
      const evalConfig = !body?.model && url.pathname === '/api/eval/run'
        ? this.current().config : undefined;
      const modelKey = evalConfig ? modelUse(evalConfig, body?.role === 'review' ? 'review' : 'main').thinking.apiKeyEnv : body?.model?.apiKeyEnv;
      if (piAccount(modelKey) && ['/api/test/model', '/api/probe/model', '/api/eval/run'].includes(url.pathname)) {
        if (body.apiKey !== undefined || body.useEnvironment === true) throw new HttpError(400, 'Omit the API key for account sign-in. / 账号登录时请勿提供 API 密钥。');
        if (typeof body.configHash !== 'string') throw new HttpError(400, 'Reload the configuration. / 请重新加载配置。');
        try { this.oauthTarget(true); }
        catch { throw new HttpError(400, 'Restore the configuration before using this account. / 使用该账号前请先恢复配置。'); }
      }
      const accountModel = guards && (modelKey === DEEPSEEK || body?.provider?.apiKeyEnv === DEEPSEEK);
      if (accountModel || url.pathname.startsWith('/api/oauth/deepseek/') || url.pathname === '/api/deepseek/balance') {
        try { origin = loopbackOrigin(request.headers.host, request.socket.remoteAddress); }
        catch (error) { throw new HttpError(400, errorText(error), localAccess); }
        if (request.headers.origin && request.headers.origin !== origin) throw new HttpError(403, 'Cross-site requests are refused.');
        if (accountModel && body.apiKey !== undefined) throw new HttpError(400, 'Leave the API key out for DeepSeek login.');
        if (accountModel) this.deepSeekTarget();
      }
      // The offline worker takes its own guards (exclusive on confirm).
      // requireStopped independently guards the local profile reads.
      if (url.pathname === '/api/backups/restore') guards?.dispose();
      const input = { origin, port: request.socket.localPort, url, body, params, session, obsolete: () => response.destroyed };
      const result = route.startup ? await this.startupRead(route.handler, input) : await route.handler(input);
      if (result instanceof BinaryMedia) {
        // An asynchronous voice lookup may have raced a revoke.
        if (session) this.visibleMedia(session, requestedPath);
        return sendBinaryMedia(request, response, result);
      }
      return send(response, 200, JSON.stringify(result ?? null));
    } catch (error) {
      const details = !session && error instanceof HttpError ? error.details : undefined;
      const status = errorStatus(error);
      const conflict = !session && status === 409 && /^\/api\/(?:config$|onboarding\/model$|providers(?:\/models)?$|(?:test|probe)\/model$|eval\/run$|deepseek\/balance$|oauth\/deepseek\/)/.test(url.pathname);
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
  listen(host: string, port: number): Promise<Server> {
    const server = createServer((request, response) => { void this.handle(request, response, host).catch(error => { if (!response.headersSent) send(response, 500, JSON.stringify({ error: errorText(error) })); else response.destroy(); }); });
    return new Promise((done, fail) => { server.once('error', fail); server.listen(port, host, () => done(server)); });
  }
  close() { void this.closeAsync(); }
  /** Releases everything before the first await; only the managed daemon's exit is awaited. */
  async closeAsync() {
    this.profile.scans.clear();
    this.deepSeek.clear();
    this.piLogins.close();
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
    requireVaultForWrites();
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

  const autoStart = () => {
    if (shuttingDown || !app?.managedDaemon || !existsSync(files.configPath)
      || !(options.autoStart || (options.desktop && app.desktopSettings.read().autoStartDaemon))) return;
    try {
      const cfg = loadConfig(files.configPath);
      const readiness = modelReadiness(cfg, files.credentials().get);
      if (readiness.problems.length === 0) {
        void app.managedDaemon.start().catch(error => {
          console.error(ui(`Auto-start daemon skipped: ${errorText(error)}`, `自动启动常驻进程失败：${errorText(error)}`));
        });
      }
    } catch {
      // Invalid or incomplete config waits for onboarding / operator repair.
    }
  };
  app = new WebUi(configPath, token, WebUi.paths(configPath), {
    ...(options.desktop ? { applyProxy: desktopProxyController(), onVaultOpen: autoStart, autoStart: options.autoStart } : {}),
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

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  if (app.vault) app.vault.start();
  else autoStart();
}
