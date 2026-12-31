import { managedVault } from '../vault-management.js';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, type WriteStream } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { type ControlProfile, ControlProfileError } from '../control-connection.js';
import { callControl } from '../control.js';
import { followDisplay } from '../display-client.js';
import type { DisplayChange, DisplayItem, DisplayStatus } from '../monitor.js';
import { errorText } from '../domain.js';
import { isFamilyTimeoutOption } from '../network-defaults.js';
import { sameConfigPath } from '../platform-io.js';
import { alive } from './process.js';
import type { LifeReader } from './reader.js';
export { alive, changedSince, processStartedAt } from './process.js';

const run = promisify(execFile);

export type LivePacket =
  | { type: 'snapshot'; connected: boolean; message: string; status?: DisplayStatus; items: DisplayItem[] }
  | { type: 'change'; change: DisplayChange }
  | { type: 'connection'; connected: boolean; message: string };

/** One live subscription to the daemon, shared by every open page; it follows the daemon across restarts. */
export class LiveMirror {
  status?: DisplayStatus;
  connected = false;
  message = '';
  private items = new Map<string, DisplayItem>();
  private listeners = new Set<(packet: LivePacket) => void>();
  private stop: () => void;
  private readonly follow: () => () => void;
  private followId = 0;
  private refreshing = false;
  constructor(socket: string, private keep = 300, profile?: ControlProfile) {
    this.follow = () => {
      const id = ++this.followId;
      return followDisplay(socket, packet => {
        if (id !== this.followId) return;
        if (packet.type === 'snapshot') {
          this.status = packet.status; this.items = new Map(packet.items.slice(-this.keep).map(item => [item.id, item]));
          // The first snapshot arrives just before followDisplay reports the connection.
          if (this.connected) this.broadcast(this.snapshot());
        } else if (packet.type === 'event' && this.connected) {
          const { change } = packet;
          if (change.type === 'status') this.status = change.status;
          else {
            this.items.delete(change.item.id); this.items.set(change.item.id, change.item);
            if (this.items.size > this.keep) this.items.delete(this.items.keys().next().value!);
          }
          this.broadcast({ type: 'change', change });
        }
      }, (connected, message) => {
        if (id !== this.followId) return;
        const wasConnected = this.connected;
        this.refreshing = false;
        this.connected = connected; this.message = message;
        if (wasConnected && connected) return; // The new baseline was already broadcast above.
        if (!connected) {
          this.items.clear();
          this.status = undefined;
          if (wasConnected) {
            // Offline forget can invalidate the entire display. Cancel the follower's
            // retry after its close handler finishes and start without its replay cursor.
            const previousStop = this.stop;
            queueMicrotask(previousStop);
            const retry = setTimeout(() => { this.stop = this.follow(); }, 1000);
            this.stop = () => clearTimeout(retry);
          }
        } else {
          this.broadcast(this.snapshot());
        }
        this.broadcast({ type: 'connection', connected, message });
      }, 1000, profile);
    };
    this.stop = this.follow();
  }
  snapshot(): LivePacket { return { type: 'snapshot', connected: this.connected, message: this.message, status: this.status, items: [...this.items.values()] }; }
  reconnectIfOffline() {
    if (this.connected) return;
    this.stop();
    this.stop = this.follow();
  }
  subscribe(listener: (packet: LivePacket) => void) {
    this.listeners.add(listener);
    if (!this.connected) listener(this.snapshot());
    else if (!this.refreshing) {
      // An idle daemon may not have received a notice since credentials changed.
      // Renew the shared subscription so a new page starts with a checked snapshot.
      this.refreshing = true;
      this.stop();
      this.stop = this.follow();
    }
    return () => { this.listeners.delete(listener); };
  }
  private broadcast(packet: LivePacket) { for (const listener of this.listeners) { try { listener(packet); } catch {} } }
  close() { this.followId++; this.stop(); this.listeners.clear(); }
}

export async function serviceState(unit: string) {
  try {
    const { stdout } = await run('systemctl', ['--user', 'show', unit, '-p', 'ActiveState,SubState,MainPID,ActiveEnterTimestamp,Result'], { timeout: 5000 });
    return Object.fromEntries(stdout.trim().split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])) as Record<string, string>;
  } catch (error) { return { error: errorText(error) }; }
}
export async function serviceCommand(unit: string, action: 'start' | 'stop' | 'restart') {
  await run('systemctl', ['--user', action, unit], { timeout: 60_000 });
}

export interface ManagedDaemonOptions {
  readonly configPath: string;
  readonly socketPath: string;
  readonly databasePath?: string;
  readonly logPath: string;
  readonly readDaemonPid: () => number | undefined;
  readonly onReady?: () => void;
  readonly assertProfile?: () => void;
  readonly cliEntry?: string;
  readonly execPath?: string;
  readonly execArgv?: readonly string[];
  readonly spawnEnv?: () => { env: NodeJS.ProcessEnv; useEnvProxy: boolean };
  readonly startupTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
}

export interface ManagedDaemonState {
  readonly mode: 'managed';
  readonly unit: 'managed';
  readonly ActiveState: 'active' | 'activating' | 'deactivating' | 'inactive' | 'failed';
  readonly SubState: string;
  readonly MainPID: string;
  readonly lastExitCode?: number | null;
  readonly lastSignal?: string | null;
  readonly lastError?: string;
}

function defaultCliEntry(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const jsEntry = resolve(here, '..', 'cli.js');
  if (existsSync(jsEntry)) return jsEntry;
  return resolve(here, '..', 'cli.ts');
}

function forwardableExecArgv(raw: readonly string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const arg = raw[i]!;
    if (arg === '--use-env-proxy' || arg.startsWith('--inspect')) continue;
    if (isFamilyTimeoutOption(arg)) {
      result.push(arg);
      if (!arg.includes('=') && raw[i + 1]) result.push(raw[++i]!);
      continue;
    }
    // The managed child runs in the profile directory, outside this
    // checkout. Resolve the source loader here before changing cwd.
    if (arg === '--import=tsx' || (arg === '--import' && raw[i + 1] === 'tsx')) {
      result.push('--import', import.meta.resolve('tsx'));
      if (arg === '--import') i++;
      continue;
    }
    if (arg === '--import' || arg === '--loader' || arg === '-r' || arg === '--require') {
      const next = raw[i + 1];
      if (next) {
        result.push(arg, next);
        i++;
      }
      continue;
    }
    if (arg.startsWith('--import=') || arg.startsWith('--loader=')) {
      result.push(arg);
    }
  }
  return result;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Cross-platform local child-process daemon supervisor used by the desktop shell,
 * portable distributions, and `webui --managed` without requiring Linux `systemd` (ADR-0020).
 * Keeps the daemon in a strictly separate OS process from WebUI, serializes all lifecycle
 * transitions, and never sends OS signals to PIDs it did not spawn.
 */
export class ManagedDaemon {
  private child?: ChildProcess;
  private logStream?: WriteStream;
  private stateKind: ManagedDaemonState['ActiveState'] = 'inactive';
  private lastExitCode: number | null = null;
  private lastSignal: string | null = null;
  private lastError?: string;
  private stderrTail = '';
  private closing = false;
  private queue: Promise<void> = Promise.resolve();
  private startup?: Promise<void>;
  private stopStartingChild?: () => Promise<void>;

  constructor(private options: ManagedDaemonOptions) {}

  /** Only retarget a stopped supervisor. Keep the same executable and environment policy. */
  rebind(socketPath: string, logPath: string, databasePath: string) {
    if (this.ownedPid() !== undefined || !['inactive', 'failed'].includes(this.state().ActiveState)) {
      throw new Error('Cannot rebind a running managed daemon.');
    }
    this.options = { ...this.options, socketPath, logPath, databasePath };
    this.stateKind = 'inactive';
    this.lastError = undefined;
    this.lastExitCode = null;
    this.lastSignal = null;
    this.stderrTail = '';
  }

  private get profile(): ControlProfile | undefined {
    const { configPath, databasePath } = this.options;
    return databasePath ? { configPath, database: databasePath } : undefined;
  }

  private ownedPid(): number | undefined {
    if (this.child?.pid && this.child.exitCode === null && this.child.signalCode === null) {
      return this.child.pid;
    }
    return undefined;
  }

  private activePid(): number | undefined {
    const owned = this.ownedPid();
    if (owned !== undefined) return owned;
    const leasePid = this.options.readDaemonPid();
    if (leasePid !== undefined && alive(leasePid)) return leasePid;
    return undefined;
  }

  state(): ManagedDaemonState {
    const pid = this.activePid();
    const active = pid !== undefined && this.stateKind !== 'activating' && this.stateKind !== 'failed';
    const activeState: ManagedDaemonState['ActiveState'] =
      this.stateKind === 'activating' || this.stateKind === 'deactivating'
        ? this.stateKind
        : active
          ? 'active'
          : this.lastError
            ? 'failed'
            : 'inactive';
    return {
      mode: 'managed',
      unit: 'managed',
      ActiveState: activeState,
      SubState: active ? 'running' : activeState === 'failed' ? 'failed' : 'dead',
      MainPID: String(pid ?? 0),
      ...(this.lastExitCode !== null ? { lastExitCode: this.lastExitCode } : {}),
      ...(this.lastSignal !== null ? { lastSignal: this.lastSignal } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  /** Only replace the same running child. A stop, exit, or another restart
   * while waiting takes precedence over a change to desktop preferences. */
  restartForProxy(jobs: ServiceJobs): boolean {
    const child = this.child;
    if (!child || this.ownedPid() === undefined || this.stateKind !== 'active' || this.closing || jobs.pending) return false;
    jobs.start('managed', 'restart', 'require-live', undefined, () => this.enqueue(async () => {
      if (this.closing || this.child !== child || this.ownedPid() === undefined) return;
      await this.restartInternal();
    }));
    return true;
  }

  private async restartInternal() {
    this.options.assertProfile?.();
    await this.stopInternal();
    if (!this.closing) await this.startInternal();
  }

  command(action: 'start' | 'stop' | 'restart'): Promise<void> {
    // Interrupt the handshake now, but respect the order of earlier queued
    // commands. A failed start must not turn into a stop of an external daemon.
    const cancelled = action === 'stop' ? this.stopStartingChild?.() : undefined;
    return this.enqueue(async () => {
      if (this.closing && action !== 'stop') {
        throw new Error('Managed daemon supervisor is shutting down.');
      }
      if (action === 'start') await this.startInternal();
      else if (action === 'stop') {
        if (cancelled) {
          await cancelled;
          if (this.ownedPid() === undefined) return;
        }
        await this.stopInternal();
      }
      else await this.restartInternal();
    });
  }

  start(): Promise<void> {
    return this.command('start');
  }

  /** Share only the in-flight handshake. Leave time for SQLite contention
   * within the private chat's 12s timeout. Repairs and shutdown never wait here. */
  async waitForStartup() {
    if (!this.startup) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([this.startup, new Promise<void>(done => { timer = setTimeout(done, 8000); })]);
    } finally { clearTimeout(timer); }
  }

  stop(): Promise<void> {
    return this.command('stop');
  }

  private statusMatchesThisConfig(status: Record<string, unknown>): boolean {
    if (typeof status.configPath === 'string' && status.configPath.trim()) {
      return sameConfigPath(status.configPath, this.options.configPath);
    }
    const expectedPid = this.ownedPid() ?? this.options.readDaemonPid();
    if (typeof status.pid === 'number' && expectedPid !== undefined) {
      return status.pid === expectedPid;
    }
    return false;
  }

  private async startInternal(): Promise<void> {
    const start = this.ensureRunning();
    // Readers need the end of this attempt, not later queued restarts or
    // its rejection. They must still be able to diagnose failed starts.
    this.startup = start.catch(() => {});
    try { await start; }
    finally {
      this.stopStartingChild = undefined;
      this.startup = undefined;
    }
    if (!this.closing) this.options.onReady?.();
  }

  private async ensureRunning(): Promise<void> {
    this.options.assertProfile?.();
    if (this.closing) {
      throw new Error('Managed daemon supervisor is shutting down.');
    }
    if (this.ownedPid() !== undefined) {
      this.stateKind = 'active';
      return;
    }
    // Probe whether a daemon is already answering on this control socket and verify it belongs to THIS config.
    let existingStatus: unknown;
    let endpointAnswered = false;
    try {
      existingStatus = await callControl(this.options.socketPath, { args: ['status'] }, this.profile);
      endpointAnswered = true;
    } catch (error) {
      if (this.profile && !['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      // No live daemon on this socket; proceed to spawn our child.
    }
    // The disk configuration may have changed while the socket probe was in flight.
    this.options.assertProfile?.();
    if (endpointAnswered) {
      if (!isPlainObject(existingStatus) || !this.statusMatchesThisConfig(existingStatus)) {
        this.stateKind = 'failed';
        this.lastError = 'Another digital life is already serving this control socket. Configure a separate socket path for each configuration.';
        throw new Error(this.lastError);
      }
      if (existingStatus.ready === true) {
        this.stateKind = 'active';
        return;
      }
      this.stateKind = 'failed';
      this.lastError = 'An existing daemon for this configuration is still initializing and not ready yet.';
      throw new Error(this.lastError);
    }

    this.stateKind = 'activating';
    this.lastError = undefined;
    this.lastExitCode = null;
    this.lastSignal = null;
    this.stderrTail = '';

    let stream: WriteStream | undefined;
    let streamOpen = false;
    try {
      mkdirSync(dirname(this.options.logPath), { recursive: true });
      const created = createWriteStream(this.options.logPath, { flags: 'a' });
      created.on('error', err => {
        streamOpen = false;
        this.lastError ??= `Log stream error (${this.options.logPath}): ${errorText(err)}`;
        try { created.destroy(); } catch { /* ignore */ }
      });
      stream = created;
      streamOpen = true;
      this.logStream = created;
    } catch (error) {
      this.lastError = `Could not open runtime log (${this.options.logPath}): ${errorText(error)}`;
    }

    if (this.closing) {
      stream?.end();
      this.logStream = undefined;
      this.stateKind = 'inactive';
      throw new Error('Managed daemon supervisor is shutting down.');
    }

    const cliEntry = this.options.cliEntry ?? defaultCliEntry();
    const execPath = this.options.execPath ?? process.execPath;
    const spawnEnv = this.options.spawnEnv?.() ?? { env: { ...process.env }, useEnvProxy: false };
    const args: string[] = [];
    if (spawnEnv.useEnvProxy) args.push('--use-env-proxy');
    args.push(...forwardableExecArgv(this.options.execArgv ?? process.execArgv));
    args.push(cliEntry, 'run', '--config', this.options.configPath);

    let child: ChildProcess;
    try {
      const sendVault = managedVault(this.options.configPath);
      child = spawn(execPath, args, {
        cwd: dirname(this.options.configPath),
        env: { ...spawnEnv.env, QIUYUE_MANAGED_IPC: '1', QIUYUE_MANAGED_VAULT: sendVault ? '1' : undefined },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      });
      sendVault?.(child);
    } catch (error) {
      stream?.end();
      this.logStream = undefined;
      this.stateKind = 'failed';
      this.lastError = errorText(error);
      throw error;
    }

    this.child = child;
    const writeLog = (chunk: Buffer) => {
      if (!stream || !streamOpen || stream.destroyed) return;
      try { stream.write(chunk); } catch { streamOpen = false; }
    };
    child.stdout?.on('data', writeLog);
    child.stderr?.on('data', (chunk: Buffer) => {
      writeLog(chunk);
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-4000);
    });

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>(resolveExit => {
      child.once('error', error => {
        if (this.child === child) {
          this.child = undefined;
          this.stateKind = 'failed';
          this.lastError = errorText(error);
        }
        stream?.end();
        resolveExit({ code: null, signal: null, error });
      });
      child.once('close', (code, signal) => {
        if (this.child === child) {
          this.child = undefined;
          this.lastExitCode = code;
          this.lastSignal = signal;
          if (this.stateKind !== 'deactivating' && code !== 0) {
            this.stateKind = 'failed';
            const snippet = this.stderrTail.trim().split('\n').slice(-4).join(' ').trim();
            this.lastError = snippet || `Daemon exited with ${signal ?? `code ${code}`}.`;
          } else if (this.stateKind !== 'failed') {
            this.stateKind = 'inactive';
          }
        }
        stream?.end();
        resolveExit({ code, signal });
      });
    });

    // Don't queue cancellation behind a status probe. The endpoint may still
    // belong to another daemon, so use only the pipe of the child we spawned.
    let stopping: Promise<void> | undefined;
    this.stopStartingChild = () => {
      if (!stopping) {
        this.requestChildShutdown(child);
        stopping = this.waitForChild(child, true);
      }
      return stopping;
    };
    const deadline = Date.now() + (this.options.startupTimeoutMs ?? 15_000);
    while (!stopping && Date.now() < deadline) {
      const raced = await Promise.race([
        exited.then(result => ({ kind: 'exit' as const, result })),
        delay(200).then(() => ({ kind: 'tick' as const })),
      ]);
      if (stopping) break;
      if (raced.kind === 'exit') {
        const message = raced.result.error
          ? errorText(raced.result.error)
          : this.lastError || `Daemon exited immediately (code ${raced.result.code ?? 'unknown'}).`;
        throw new Error(message);
      }
      try {
        const status = await callControl(this.options.socketPath, { args: ['status'] }, this.profile);
        if (stopping) break;
        if (
          isPlainObject(status)
          && status.pid === child.pid
          && status.ready === true
          && (typeof status.configPath !== 'string' || sameConfigPath(status.configPath, this.options.configPath))
        ) {
          this.stateKind = 'active';
          return;
        }
      } catch {
        // Still booting; wait until control socket comes up or timeout passes.
      }
    }

    if (stopping) {
      await stopping;
      throw new Error('Managed daemon stopped during startup.');
    }
    // Never falsely claim active when the control endpoint did not become ready.
    this.stateKind = 'failed';
    const tail = this.stderrTail.trim().split('\n').slice(-3).join(' ').trim();
    const timeoutMsg = tail
      ? `Daemon did not become ready before startup timeout: ${tail}`
      : 'Daemon did not become ready before startup timeout.';
    this.lastError = timeoutMsg;
    await this.stopStartingChild();
    throw new Error(timeoutMsg);
  }

  private requestChildShutdown(child: ChildProcess) {
    if (child.connected) child.send('shutdown', () => { /* wait for actual exit even if the pipe closed */ });
  }

  private async stopOwnedChild(trackedChild: ChildProcess): Promise<void> {
    let acknowledged = false;
    try {
      await callControl(this.options.socketPath, { args: ['shutdown', resolve(this.options.configPath)] }, this.profile);
      acknowledged = true;
    } catch {
      this.requestChildShutdown(trackedChild);
    }
    await this.waitForChild(trackedChild, !acknowledged);
  }

  private async waitForChild(trackedChild: ChildProcess, allowTerm: boolean): Promise<void> {
    const pid = trackedChild.pid;
    const timeout = this.options.stopTimeoutMs ?? 15_000;
    const deadline = Date.now() + timeout;
    const fallback = deadline - Math.min(1000, timeout / 2);
    while (Date.now() < deadline) {
      if (trackedChild.exitCode !== null || trackedChild.signalCode !== null) {
        return;
      }
      if (allowTerm && process.platform !== 'win32' && Date.now() >= fallback) {
        allowTerm = false;
        try { trackedChild.kill('SIGTERM'); } catch { /* already exited */ }
      }
      await delay(120);
    }

    // Force-kill ONLY the child process we spawned ourselves.
    if (trackedChild.exitCode === null && trackedChild.signalCode === null) {
      try { trackedChild.kill('SIGKILL'); } catch { /* already gone */ }
    }

    const forceDeadline = Date.now() + 3000;
    while (Date.now() < forceDeadline) {
      if (trackedChild.exitCode !== null || trackedChild.signalCode !== null) {
        return;
      }
      await delay(100);
    }

    if (trackedChild.exitCode === null && trackedChild.signalCode === null) {
      throw new Error(`Managed daemon child (PID ${pid ?? 'unknown'}) did not exit after SIGKILL.`);
    }
  }

  private async stopInternal(): Promise<void> {
    const trackedChild = this.child;
    if (trackedChild && trackedChild.exitCode === null && trackedChild.signalCode === null) {
      this.stateKind = 'deactivating';
      await this.stopOwnedChild(trackedChild);
      this.stateKind = 'inactive';
      return;
    }

    // Never send OS signals to an unowned lease PID (guards against PID reuse or unrelated processes),
    // and never shut down an external daemon on a shared socket unless its identity matches this config.
    let status: unknown;
    try {
      status = await callControl(this.options.socketPath, { args: ['status'] }, this.profile);
    } catch (error) {
      if (error instanceof ControlProfileError) throw error;
      this.stateKind = 'inactive';
      return;
    }
    if (!isPlainObject(status) || !this.statusMatchesThisConfig(status)) {
      this.stateKind = 'failed';
      this.lastError = 'Control socket belongs to another configuration; refusing to stop an unrelated daemon.';
      throw new Error(this.lastError);
    }

    let externalResponded = false;
    try {
      await callControl(this.options.socketPath, { args: ['shutdown', resolve(this.options.configPath)] }, this.profile);
      externalResponded = true;
    } catch {
      this.stateKind = 'inactive';
      return;
    }

    if (externalResponded) {
      this.stateKind = 'deactivating';
      const deadline = Date.now() + (this.options.stopTimeoutMs ?? 15_000);
      while (Date.now() < deadline) {
        try {
          await callControl(this.options.socketPath, { args: ['status'] }, this.profile);
          await delay(150);
        } catch {
          this.stateKind = 'inactive';
          return;
        }
      }
      this.stateKind = 'failed';
      this.lastError = 'External daemon acknowledged shutdown but its control endpoint remained active until timeout.';
      throw new Error(this.lastError);
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.stopStartingChild?.();
    await this.enqueue(async () => {
      if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
        this.stateKind = 'deactivating';
        try {
          await this.stopOwnedChild(this.child);
        } finally {
          this.stateKind = 'inactive';
        }
      }
      this.logStream?.end();
      this.logStream = undefined;
    });
  }
}

/** Why a restart now would throw work away, empty when there is nothing to wait for. */
export function busyReasons(mirror: LiveMirror, reader: LifeReader): string[] {
  const reasons: string[] = [];
  if (mirror.status?.busy) reasons.push('thinking');
  const activity = reader.activity();
  if (activity.reviewing !== undefined) reasons.push('reviewing');
  if (activity.callStarting) reasons.push('calling');
  return reasons;
}

export interface ServiceJob { unit: string; action: 'restart' | 'stop'; state: 'waiting' | 'running' | 'done' | 'failed' | 'cancelled'; startedAt: number; deadline: number; waitingFor: string[]; message?: string }
/**
 * Restarts or stops the daemon once a thought and a review are both finished (the daemon throws away the thought under way when it stops).
 * One job runs at a time; it gives up rather than cut work short when the deadline passes.
 */
export class ServiceJobs {
  job?: ServiceJob;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private mirror: LiveMirror, private reader: LifeReader, private pollMs = 2000, private command = serviceCommand) {}
  get pending() { return this.job?.state === 'waiting' || this.job?.state === 'running'; }
  start(unit: string, action: ServiceJob['action'], whenIdle: boolean | 'require-live', waitMs = 15 * 60_000, runner?: (unit: string, action: 'start' | 'stop' | 'restart') => Promise<void>) {
    if (this.pending) throw new Error('Another restart or stop is already under way.');
    const now = Date.now();
    this.job = { unit, action, state: 'waiting', startedAt: now, deadline: now + waitMs, waitingFor: [] };
    this.poll(whenIdle, runner ?? this.command);
    return this.job;
  }
  cancel() {
    if (this.job?.state !== 'waiting') return this.job;
    if (this.timer) clearTimeout(this.timer);
    this.job = { ...this.job, state: 'cancelled' };
    return this.job;
  }
  private poll(whenIdle: boolean | 'require-live', runner: (unit: string, action: 'start' | 'stop' | 'restart') => Promise<void>) {
    const job = this.job!;
    if (job.state !== 'waiting') return;
    // A database that cannot be read just now says nothing either way: wait on, rather than let the error escape the timer and end this process.
    try {
      job.waitingFor = whenIdle === 'require-live' && !this.mirror.status
        ? ['unknown']
        : whenIdle ? busyReasons(this.mirror, this.reader) : [];
    } catch { job.waitingFor = ['unknown']; }
    if (job.waitingFor.length) {
      if (Date.now() >= job.deadline) { job.state = 'failed'; job.message = 'The daemon stayed busy until the deadline; nothing was restarted.'; return; }
      this.timer = setTimeout(() => this.poll(whenIdle, runner), this.pollMs);
      return;
    }
    job.state = 'running';
    runner(job.unit, job.action).then(() => { job.state = 'done'; }, error => { job.state = 'failed'; job.message = errorText(error); });
  }
  close() {
    if (this.timer) clearTimeout(this.timer);
    if (this.job?.state === 'waiting') {
      this.job = { ...this.job, state: 'cancelled' };
    }
  }
}
