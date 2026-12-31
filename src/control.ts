import { subscription } from './oauth-store.js';
import { connectControl, type ControlProfile } from './control-connection.js';
import { ui } from './ui-language.js';
import { createServer, createConnection, type Server, type Socket } from 'node:net';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { controlEndpoint, isNamedPipe, sameConfigPath, setPrivateMode } from './platform-io.js';
import { ForgetConflict, type ForgetConfirmation } from './store/forget-graph.js';
import { bindForgetProfile, drawingCleanupPending, retryDrawingCleanup } from './store/drawing-files.js';
import { Store, digest } from './store.js';
import { redactActionText, redactStatusActions } from './store/conversations.js';
import { Credentials, redactionSecrets } from './credentials.js';
import { canonicalLinkPair, normalizePersonRef } from './store/person-links.js';
import { checkControlSocket, resolveDrawingsDirectory, type Config } from './config.js';
import { inspectOfflineTasks, type KernelAppJobSummary, type KernelTaskTarget, type LifeRuntime } from './runtime.js';
import { errorText, isDevelopment } from './domain.js';
import type { DisplayCursor, Monitor } from './monitor.js';
import { createBackup } from './backup.js';
import { inspectHealth, type HealthAppInstanceSummary } from './health.js';

export interface ControlRequest extends ForgetConfirmation { args: string[]; identify?: boolean; yes?: boolean; cursor?: DisplayCursor; operator?: 'cli' | 'webui' }
export interface ControlContext {
  config?: Config;
  configPath?: string;
  redactionSecrets?: () => readonly string[];
  appJobs?: () => readonly KernelAppJobSummary[];
  appHealth?: () => readonly HealthAppInstanceSummary[];
  requestShutdown?: () => void;
  daemonReady?: () => boolean;
}
/** The management commands the daemon, or the store without one, answers. */
export const controlCommands = ['status', 'logs', 'pause', 'resume', 'life', 'memory', 'person', 'apps', 'backup', 'health', 'tasks', 'actions', 'events'];
export type ControlServer = Server & { closeClients(): void };

function parseBackupArgs(args: string[]): { out?: string; keep?: number } {
  let out: string | undefined;
  let keep: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === '--out') {
      const value = args[++i];
      if (!value) throw new Error('Usage: backup [--out <dir>] [--keep <N>]');
      out = value;
    } else if (flag === '--keep') {
      const raw = args[++i];
      const parsed = Number(raw);
      if (!raw || !Number.isSafeInteger(parsed) || parsed < 1) throw new Error('--keep must be a positive integer.');
      keep = parsed;
    } else {
      throw new Error(`Unknown backup option: ${flag}. Usage: backup [--out <dir>] [--keep <N>]`);
    }
  }
  return { ...(out !== undefined ? { out } : {}), ...(keep !== undefined ? { keep } : {}) };
}

export function actionSecrets(config?: Config, credentials = config && new Credentials({ file: config.credentialsFile })) {
  return credentials ? redactionSecrets(config, credentials) : [];
}

export function actionPage(limit = '20', offset = '0') {
  if (!/^\d+$/.test(limit) || !/^\d+$/.test(offset)) throw new Error('Action limit and offset must be integers.');
  return { limit: Number(limit), offset: Number(offset) };
}

function controlSecrets(context?: ControlContext) {
  return context?.redactionSecrets?.() ?? actionSecrets(context?.config);
}

function handleActions(store: Store, request: ControlRequest, context?: ControlContext) {
  const [, sub, ...rest] = request.args;
  const usage = 'Usage: actions unknown [--limit N] [--offset N] | actions show <id> | actions resolve <id> --status <success|failed> --reason <code> --evidence <reference>';
  const actionId = sub === 'unknown' ? undefined : rest.shift();
  const allowed = sub === 'unknown' ? ['--limit', '--offset'] : sub === 'resolve' ? ['--status', '--reason', '--evidence'] : [];
  const options = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i]!, value = rest[i + 1];
    if (!allowed.includes(flag) || value === undefined || options.has(flag)) throw new Error(usage);
    options.set(flag, value);
  }
  const secrets = controlSecrets(context);
  if (sub === 'unknown') return store.listUnknownActions(actionPage(options.get('--limit'), options.get('--offset')), secrets);
  if (!actionId) throw new Error(usage);
  if (sub === 'show') return store.inspectActionRedacted(actionId, secrets) ?? null;
  if (sub !== 'resolve' || options.size !== 3) throw new Error(usage);
  return store.resolveUnknownAction({
    actionId, status: options.get('--status')!, reasonCode: options.get('--reason')!, evidence: options.get('--evidence')!,
    operator: request.operator === 'webui' ? 'webui' : 'cli',
  }, secrets);
}

export function configureForget(store: Store, config: Config, path?: string) {
  bindForgetProfile(store.db, resolveDrawingsDirectory(config, path ? dirname(resolve(path)) : undefined),
    digest([path && resolve(path), config]));
}

export function handleControl(store: Store, request: ControlRequest, runtime?: LifeRuntime, apps?: { request(args: string[]): unknown }, context?: ControlContext): unknown {
  const [command, sub, ...rest] = request.args;
  if (command === 'shutdown') {
    if (!context?.requestShutdown) throw new Error('Shutdown requires a running daemon.');
    if (sub !== undefined && context.configPath && !sameConfigPath(sub, context.configPath)) {
      throw new Error('Control endpoint belongs to a different configuration; refusing shutdown.');
    }
    setImmediate(() => context.requestShutdown!());
    return { stopping: true };
  }
  if (command === 'apps') {
    if (!apps) throw new Error('App management requires a running daemon with AppManager support.');
    return apps.request(request.args.slice(1));
  }
  if (command === 'status') {
    if (request.identify) return { configPath: context?.configPath, database: context?.config?.database };
    const base = { ...redactStatusActions(store.status(context?.config?.timeZone), () => controlSecrets(context)),
      ...subscription(context?.config?.model?.apiKeyEnv) };
    if (context?.daemonReady) {
      return {
        ...base,
        pid: process.pid,
        ready: context.daemonReady(),
        ...(context.configPath ? { configPath: resolve(context.configPath) } : {}),
      };
    }
    return base;
  }
  if (command === 'logs') return store.logs();
  if (command === 'events') {
    const secrets = controlSecrets(context);
    if ((sub === 'retry' || sub === 'dismiss') && rest.length === 1 && rest[0]?.trim()) {
      store.resolveQuarantined(rest[0], sub);
    } else if (sub !== 'quarantined' || rest.length) {
      throw new Error(ui('Use events quarantined, events retry <id> or events dismiss <id>.', '请使用 events quarantined、events retry <id> 或 events dismiss <id>。'));
    }
    return store.quarantinedEvents(secrets);
  }
  if (command === 'actions') return handleActions(store, request, context);
  if (command === 'health') {
    if (!context?.config) throw new Error('Health inspection requires configuration context.');
    const appHealth = context.appHealth?.();
    const report = inspectHealth(context.config, store, appHealth !== undefined ? { apps: appHealth } : undefined);
    if (report.unknownActions.items.length) {
      try {
        const secrets = controlSecrets(context);
        for (const action of report.unknownActions.items) {
          if (action.conversation) action.conversation = redactActionText(action.conversation, secrets);
        }
      } catch {
        for (const action of report.unknownActions.items) delete action.conversation;
      }
    }
    return report;
  }
  if (command === 'tasks') {
    if (sub === undefined || sub === 'list') {
      if (rest.length > 0) throw new Error('Usage: tasks [list] | tasks cancel <thought|review|compaction>');
      const appJobs = context?.appJobs?.();
      return runtime ? runtime.inspectTasks(appJobs) : inspectOfflineTasks(store, appJobs);
    }
    if (sub === 'cancel') {
      const target = rest[0];
      if (!target || rest.length > 1 || !['thought', 'review', 'compaction'].includes(target)) {
        throw new Error('Usage: tasks cancel <thought|review|compaction>');
      }
      if (!runtime) throw new Error('Task cancellation requires a running daemon.');
      return runtime.cancelTask(target as KernelTaskTarget);
    }
    throw new Error('Usage: tasks [list] | tasks cancel <thought|review|compaction>');
  }
  if (command === 'backup') {
    if (!context?.config || !context.configPath) throw new Error('Backup requires configuration and configPath context.');
    const { out, keep } = parseBackupArgs(request.args.slice(1));
    return createBackup(context.configPath, context.config, out, keep, store);
  }
  if (command === 'pause' || command === 'resume' || command === 'life') {
    if (command === 'life' && !['on', 'off'].includes(sub ?? '')) throw new Error('Usage: life on|off');
    if (runtime) return redactStatusActions(runtime.control(command, sub === 'on'), () => controlSecrets(context));
    store.transaction(() => {
      store.setSetting(command === 'life' ? 'lifeEnabled' : 'paused', command === 'life' ? sub === 'on' : command === 'pause');
      if (command === 'resume') store.requestFailureRecovery();
      store.bumpGeneration(true);
    });
    return redactStatusActions(store.status(context?.config?.timeZone), () => controlSecrets(context));
  }
  if (command === 'memory') {
    if (sub === 'search') return store.search(rest.join(' '), 30);
    const memoryId = rest[0]; if (!memoryId) throw new Error('A memory or event ID is required.');
    if (sub === 'show') return store.memory(memoryId) ?? store.event(memoryId) ?? null;
    if (sub === 'forget') {
      if (context?.config) configureForget(store, context.config, context.configPath);
      if (request.yes !== true) {
        const preview = store.forgetPreview(memoryId);
        const message = preview.hasDrawings
          ? ui('Permanently deletes the listed originals and thumbnails and cancels pending drawings. Review all affected IDs before using --yes --delete-drawings --plan-version <planVersion>.',
            '将永久删除所列作品的原图和缩略图，取消在途绘图。核对全部影响后使用 --yes --delete-drawings --plan-version <planVersion>。')
          : ui('This deletes original sources and dependent records. Review the affected records, then use --yes to proceed.', '将清除原始来源及派生记录，核对后使用 --yes 执行。');
        return { ...preview, message };
      }
      try {
        const forgotten = store.forget(memoryId, request);
        runtime?.abort();
        return drawingCleanupPending(store.db)
          ? { forgotten, fileCleanupPending: true, message: ui('Database cleared. File cleanup pending.', '库已清理，文件待清理。') }
          : { forgotten };
      } catch (error) {
        if (error instanceof ForgetConflict && request.operator === 'webui') {
          return { code: 'FORGET_PLAN_CHANGED', preview: error.preview, message: error.message };
        }
        throw error;
      }
    }
    if (sub === 'retire') {
      const ids = [...new Set(rest)];
      for (const id of ids) {
        const memory = store.memory(id);
        if (!memory?.active || !isDevelopment(memory.kind)) throw new Error(`Only a current habit, practice, or impression can be retired: ${id}`);
      }
      runtime?.abort();
      const retired = store.transaction(() => {
        const items = ids.map(id => store.retireMemory(id));
        store.bumpGeneration();
        return items;
      });
      return ids.length === 1 ? retired[0] : retired;
    }
    if (sub === 'correct') {
      const memory = store.memory(memoryId); if (!memory) throw new Error('Memory does not exist.');
      const content = rest.slice(1).join(' '); if (!content) throw new Error('Correction content is required.');
      if ([...content].length > 12000 || !memory.active) throw new Error('Correction content is too long, or the record is not the current version.');
      runtime?.abort();
      const source = store.receive({ key: `correction:${crypto.randomUUID()}`, kind: 'operator_correction', at: Date.now(), text: content, payload: { supersedes: memory.id } }, true)!;
      const reach = store.revisionReach(memory.id);
      const corrected = store.writeMemory({ ...memory, content, sources: [source.id], supersedes: memory.id }, true);
      store.noticeRevisions([{ memory: corrected, reach }]);
      store.bumpGeneration(); return corrected;
    }
  }
  if (command === 'person') {
    if (sub === 'list') {
      if (rest.length > 1) throw new Error('Usage: person list [ref]');
      if (rest[0]) return { person: normalizePersonRef(rest[0]), linked: store.linkedPersons(rest[0]) };
      return store.listPersonLinks();
    }
    if (sub === 'link') {
      const [refA, refB] = rest;
      if (!refA || !refB || rest.length > 2) throw new Error('Usage: person link <refA> <refB>');
      const [a, b] = canonicalLinkPair(refA, refB);
      const exists = store.listPersonLinks().links.some(link => link.personA === a && link.personB === b);
      if (!exists) runtime?.abort();
      return store.transaction(() => {
        const result = store.linkPersons(a, b);
        if (result.created) store.bumpGeneration();
        return result;
      });
    }
    if (sub === 'unlink') {
      const [refA, refB] = rest;
      if (!refA || !refB || rest.length > 2) throw new Error('Usage: person unlink <refA> <refB>');
      const [a, b] = canonicalLinkPair(refA, refB);
      const exists = store.listPersonLinks().links.some(link => link.personA === a && link.personB === b);
      if (exists) runtime?.abort();
      return store.transaction(() => {
        const result = store.unlinkPersons(a, b);
        if (result.removed) store.bumpGeneration();
        return result;
      });
    }
    throw new Error('Usage: person link <refA> <refB> | person unlink <refA> <refB> | person list [ref]');
  }
  throw new Error('Unknown command. Use help to view management commands.');
}

export async function serveControl(path: string, handler: (request: ControlRequest) => unknown, monitor?: Monitor, owner?: ControlProfile): Promise<ControlServer> {
  checkControlSocket(path);
  const endpoint = controlEndpoint(path);
  const pipe = isNamedPipe(endpoint);
  if (!pipe) {
    mkdirSync(dirname(endpoint), { recursive: true, mode: 0o700 });
  }
  // The database daemon lease must be held before removing a stale socket. That lease is per database, so a daemon of another
  // database may still be answering here; taking its socket would cut it off from its operator while it kept running.
  if (pipe || existsSync(endpoint)) {
    const answering = await new Promise<boolean>(resolve => { const probe = createConnection(endpoint); probe.once('connect', () => { probe.destroy(); resolve(true); }); probe.once('error', () => resolve(false)); });
    if (answering) throw new Error(ui('Another daemon is already serving this management socket. Give each configuration its own socket path.', '已有另一个常驻进程在使用这个管理入口。请为每份配置设置各自的 socket 路径。'));
    if (!pipe && existsSync(endpoint)) unlinkSync(endpoint);
  }
  const clients = new Set<Socket>();
  const server = createServer(socket => {
    clients.add(socket); socket.setEncoding('utf8');
    let input = ''; let handled = false; let identified = false;
    let unsubscribe: (() => void) | undefined;
    socket.on('close', () => { unsubscribe?.(); clients.delete(socket); });
    socket.setTimeout(5000, () => socket.destroy());
    socket.on('error', () => {});
    socket.on('data', chunk => {
      if (handled) return;
      input += chunk.toString('utf8');
      if (input.length > 64_000) { socket.destroy(); return; }
      if (!input.includes('\n')) return;
      handled = true;
      try {
        const request = JSON.parse(input.split('\n')[0]!);
        if (!Array.isArray(request.args) || request.args.some((x: unknown) => typeof x !== 'string')) throw new Error('Invalid command format.');
        if (request.identify === true) {
          if (identified || request.args.length !== 1 || request.args[0] !== 'status') throw new Error('Invalid ownership probe.');
          identified = true;
          // Embedded control servers can supply identity through their status handler instead.
          Promise.resolve(owner ?? handler({ args: ['status'], identify: true })).then(value => {
            if (socket.destroyed) return;
            const profile = value as Partial<ControlProfile> | undefined;
            input = '';
            handled = false;
            socket.write(JSON.stringify({ owner: { configPath: profile?.configPath, database: profile?.database } }) + '\n');
          }, () => socket.end());
          return;
        }
        if (request.args[0] === 'subscribe') {
          if (!monitor) throw new Error('Live display is unavailable on this control endpoint.');
          if (request.cursor !== undefined && (typeof request.cursor?.instanceId !== 'string' || !Number.isSafeInteger(request.cursor?.seq) || request.cursor.seq < 0)) throw new Error('Invalid subscription cursor format.');
          socket.setTimeout(0);
          // A slow viewer must never block perception or grow an unbounded write queue. The replay it asked for is written at once
          // and bounded by the monitor; counting it against the limit cut off every viewer whose replay exceeded it, each time it reconnected.
          let allowance = Number.POSITIVE_INFINITY;
          unsubscribe = monitor.subscribe(request.cursor, packet => {
            if (socket.destroyed || socket.writableLength > allowance) { socket.destroy(); return; }
            socket.write(JSON.stringify(packet) + '\n');
          });
          allowance = socket.writableLength + 1_000_000; socket.once('drain', () => { allowance = 1_000_000; });
          return;
        }
        if (request.args[0] === 'backup') socket.setTimeout(60_000);
        else if (request.args[0] === 'apps' && request.args[1] === 'reload') socket.setTimeout(910_000);
        Promise.resolve(handler(request)).then(
          result => socket.end(JSON.stringify({ ok: true, result }) + '\n'),
          error => socket.end(JSON.stringify({ ok: false, error: errorText(error) }) + '\n'),
        );
      } catch (error) { socket.end(JSON.stringify({ ok: false, error: errorText(error) }) + '\n'); }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, () => {
      if (!pipe) setPrivateMode(endpoint, 0o600);
      resolve();
    });
  });
  return Object.assign(server, { closeClients() { for (const client of clients) client.destroy(); } });
}

/** Live status only. Liveness and readiness probes must never open an offline Store. */
export function daemonStatus(socket: string, profile?: ControlProfile) {
  return callControl(socket, { args: ['status'] }, profile) as Promise<ReturnType<Store['status']> & { pid?: number; ready?: boolean; configPath?: string }>;
}

/** Ask the daemon, or with none running, answer from the database under the daemon lease as the daemon would. */
export async function requestControl(config: Config, request: ControlRequest, configPath?: string, beforeOffline?: () => Promise<void>): Promise<unknown> {
  try { return await callControl(config.socket, request, configPath ? { configPath, database: config.database } : undefined); }
  catch (error) { if (!['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
  // Only a life that already exists answers: opening the store would otherwise create one and use up its first-start settings.
  if (!existsSync(config.database)) throw new Error(ui('No daemon is running and no life database exists yet; start the daemon first.', '没有运行中的常驻进程，也还没有数字生命的数据库；请先启动常驻进程。'));
  // Online replies already use the daemon's redaction secrets. Prompt for a
  // local vault password only when falling back, before taking the lease.
  await beforeOffline?.();
  const store = new Store(config.database, config.life.enabled, config.timeZone);
  try {
    const release = store.acquireDaemon();
    try {
      configureForget(store, config, configPath);
      if (!(request.args[0] === 'memory' && request.args[1] === 'forget')) retryDrawingCleanup(store.db);
      return handleControl(store, request, undefined, undefined, { config, ...(configPath ? { configPath } : {}) });
    } finally { release(); }
  }
  finally { store.close(); }
}

export function callControl(path: string, request: ControlRequest, profile?: ControlProfile): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timeoutMs = request.args[0] === 'apps' && request.args[1] === 'reload'
      ? 910_000 : request.args[0] === 'backup' ? 60_000 : 6000;
    const socket = connectControl(path, profile, client => {
      let output = '';
      client.setTimeout(timeoutMs);
      client.on('data', chunk => { output += chunk; });
      client.on('end', () => {
        try { const response = JSON.parse(output); if (!response.ok) throw new Error(response.error); resolve(response.result); }
        catch (error) { reject(error); }
      });
      client.write(JSON.stringify(request) + '\n');
    });
    socket.setTimeout(6000, () => socket.destroy(new Error('Management request timed out.')));
    socket.on('error', reject);
    socket.on('close', () => reject(new Error('Management connection closed before confirmation.')));
  });
}
