import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, type WriteStream } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { callControl } from '../control.js';
import { followDisplay } from '../display-client.js';
import type { DisplayChange, DisplayItem, DisplayStatus } from '../monitor.js';
import { errorText } from '../domain.js';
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
  constructor(socket: string, private keep = 300) {
    this.stop = followDisplay(socket, packet => {
      if (packet.type === 'snapshot') {
        this.status = packet.status; this.items = new Map(packet.items.slice(-this.keep).map(item => [item.id, item]));
        this.broadcast(this.snapshot());
      } else if (packet.type === 'event') {
        const { change } = packet;
        if (change.type === 'status') this.status = change.status;
        else {
          this.items.delete(change.item.id); this.items.set(change.item.id, change.item);
          if (this.items.size > this.keep) this.items.delete(this.items.keys().next().value!);
        }
        this.broadcast({ type: 'change', change });
      }
    }, (connected, message) => {
      this.connected = connected; this.message = message;
      if (!connected) this.status = undefined;
      this.broadcast({ type: 'connection', connected, message });
    });
  }
  snapshot(): LivePacket { return { type: 'snapshot', connected: this.connected, message: this.message, status: this.status, items: [...this.items.values()] }; }
  subscribe(listener: (packet: LivePacket) => void) {
    this.listeners.add(listener); listener(this.snapshot());
    return () => { this.listeners.delete(listener); };
  }
  private broadcast(packet: LivePacket) { for (const listener of this.listeners) { try { listener(packet); } catch {} } }
  close() { this.stop(); this.listeners.clear(); }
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
  readonly logPath: string;
  readonly readDaemonPid: () => number | undefined;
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

/**
 * Cross-platform local child-process daemon supervisor used by the desktop shell,
 * portable distributions, and `webui --managed` without requiring Linux `systemd` (ADR-0020).
 * Keeps the daemon in a strictly separate OS process from WebUI.
 */
export class ManagedDaemon {
  private child?: ChildProcess;
  private logStream?: WriteStream;
  private stateKind: ManagedDaemonState['ActiveState'] = 'inactive';
  private lastExitCode: number | null = null;
  private lastSignal: string | null = null;
  private lastError?: string;
  private stderrTail = '';
  private operation: Promise<void> | undefined;

  constructor(private readonly options: ManagedDaemonOptions) {}

  private activePid(): number | undefined {
    if (this.child?.pid && this.child.exitCode === null && this.child.signalCode === null) {
      return this.child.pid;
    }
    const leasePid = this.options.readDaemonPid();
    if (leasePid !== undefined && alive(leasePid)) return leasePid;
    return undefined;
  }

  state(): ManagedDaemonState {
    const pid = this.activePid();
    const active = pid !== undefined;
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

  async command(action: 'start' | 'stop' | 'restart'): Promise<void> {
    if (this.operation) {
      await this.operation;
    }
    const runOp = (async () => {
      if (action === 'start') await this.start();
      else if (action === 'stop') await this.stop();
      else {
        await this.stop();
        await this.start();
      }
    })();
    this.operation = runOp;
    try {
      await runOp;
    } finally {
      if (this.operation === runOp) this.operation = undefined;
    }
  }

  async start(): Promise<void> {
    if (this.activePid() !== undefined) {
      this.stateKind = 'active';
      return;
    }
    this.stateKind = 'activating';
    this.lastError = undefined;
    this.lastExitCode = null;
    this.lastSignal = null;
    this.stderrTail = '';

    mkdirSync(dirname(this.options.logPath), { recursive: true });
    const stream = createWriteStream(this.options.logPath, { flags: 'a' });
    this.logStream = stream;

    const cliEntry = this.options.cliEntry ?? defaultCliEntry();
    const execPath = this.options.execPath ?? process.execPath;
    const spawnEnv = this.options.spawnEnv?.() ?? { env: { ...process.env }, useEnvProxy: false };
    const args: string[] = [];
    if (spawnEnv.useEnvProxy) args.push('--use-env-proxy');
    args.push(...forwardableExecArgv(this.options.execArgv ?? process.execArgv));
    args.push(cliEntry, 'run', '--config', this.options.configPath);

    let child: ChildProcess;
    try {
      child = spawn(execPath, args, {
        cwd: dirname(this.options.configPath),
        env: spawnEnv.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      stream.end();
      this.logStream = undefined;
      this.stateKind = 'failed';
      this.lastError = errorText(error);
      throw error;
    }

    this.child = child;
    const writeLog = (chunk: Buffer) => {
      try { stream.write(chunk); } catch { /* ignore log write errors */ }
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
        stream.end();
        resolveExit({ code: null, signal: null, error });
      });
      child.once('exit', (code, signal) => {
        if (this.child === child) {
          this.child = undefined;
          this.lastExitCode = code;
          this.lastSignal = signal;
          if (this.stateKind !== 'deactivating' && code !== 0) {
            this.stateKind = 'failed';
            const snippet = this.stderrTail.trim().split('\n').slice(-4).join(' ').trim();
            this.lastError = snippet || `Daemon exited with ${signal ?? `code ${code}`}.`;
          } else {
            this.stateKind = 'inactive';
          }
        }
        stream.end();
        resolveExit({ code, signal });
      });
    });

    const deadline = Date.now() + (this.options.startupTimeoutMs ?? 10_000);
    while (Date.now() < deadline) {
      const raced = await Promise.race([
        exited.then(result => ({ kind: 'exit' as const, result })),
        delay(200).then(() => ({ kind: 'tick' as const })),
      ]);
      if (raced.kind === 'exit') {
        const message = raced.result.error
          ? errorText(raced.result.error)
          : this.lastError || `Daemon exited immediately (code ${raced.result.code ?? 'unknown'}).`;
        throw new Error(message);
      }
      try {
        await callControl(this.options.socketPath, { args: ['status'] });
        this.stateKind = 'active';
        return;
      } catch {
        // Still booting; wait until control socket comes up or timeout passes.
      }
    }

    if (this.activePid() !== undefined) {
      this.stateKind = 'active';
      return;
    }
    throw new Error(this.lastError || 'Daemon did not become ready before startup timeout.');
  }

  async stop(): Promise<void> {
    const pid = this.activePid();
    if (pid === undefined) {
      this.stateKind = 'inactive';
      return;
    }
    this.stateKind = 'deactivating';
    const trackedChild = this.child;

    // 1. Prefer graceful control-socket shutdown so Windows & POSIX flush SQLite and stop Apps cleanly.
    let signaled = false;
    try {
      await callControl(this.options.socketPath, { args: ['shutdown'] });
      signaled = true;
    } catch {
      // Control socket may not be ready yet; fall back to OS signal below.
    }

    // 2. On POSIX, also send SIGTERM if control socket didn't acknowledge.
    if (!signaled && process.platform !== 'win32') {
      try {
        if (trackedChild && trackedChild.exitCode === null) trackedChild.kill('SIGTERM');
        else process.kill(pid, 'SIGTERM');
      } catch { /* process may already have exited */ }
    }

    const deadline = Date.now() + (this.options.stopTimeoutMs ?? 15_000);
    while (Date.now() < deadline) {
      const childAlive = Boolean(trackedChild && trackedChild.exitCode === null && trackedChild.signalCode === null);
      if (!childAlive && !alive(pid)) {
        this.stateKind = 'inactive';
        return;
      }
      await delay(150);
    }

    // 3. Fallback forced termination if graceful stop timed out.
    try {
      if (trackedChild && trackedChild.exitCode === null) trackedChild.kill('SIGKILL');
      else process.kill(pid, 'SIGKILL');
    } catch { /* already gone */ }

    const forceDeadline = Date.now() + 3000;
    while (Date.now() < forceDeadline) {
      if (!alive(pid)) break;
      await delay(100);
    }
    this.stateKind = 'inactive';
  }

  async close(): Promise<void> {
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      try { await this.stop(); } catch { /* best-effort shutdown */ }
    }
    this.logStream?.end();
    this.logStream = undefined;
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
  start(unit: string, action: ServiceJob['action'], whenIdle: boolean, waitMs = 15 * 60_000, runner?: (unit: string, action: 'start' | 'stop' | 'restart') => Promise<void>) {
    if (this.job && ['waiting', 'running'].includes(this.job.state)) throw new Error('Another restart or stop is already under way.');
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
  private poll(whenIdle: boolean, runner: (unit: string, action: 'start' | 'stop' | 'restart') => Promise<void>) {
    const job = this.job!;
    if (job.state !== 'waiting') return;
    // A database that cannot be read just now says nothing either way: wait on, rather than let the error escape the timer and end this process.
    try { job.waitingFor = whenIdle ? busyReasons(this.mirror, this.reader) : []; } catch { job.waitingFor = ['unknown']; }
    if (job.waitingFor.length) {
      if (Date.now() >= job.deadline) { job.state = 'failed'; job.message = 'The daemon stayed busy until the deadline; nothing was restarted.'; return; }
      this.timer = setTimeout(() => this.poll(whenIdle, runner), this.pollMs);
      return;
    }
    job.state = 'running';
    runner(job.unit, job.action).then(() => { job.state = 'done'; }, error => { job.state = 'failed'; job.message = errorText(error); });
  }
  close() { if (this.timer) clearTimeout(this.timer); }
}
