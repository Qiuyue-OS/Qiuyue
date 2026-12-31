import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { sameConfigPath } from '../../platform-io.js';
import { checkControlSocket, webuiSettings } from '../../config.js';
import type { daemonStatus } from '../../control.js';
import { redactStatusActions } from '../../store/conversations.js';
import { type ManagedDaemon, serviceCommand, serviceState } from '../daemon.js';
import { safeDetail, safeTraceData } from '../diagnostics.js';
import type { Routes } from './registry.js';
import { HttpError, REOPEN_MESSAGE } from './http.js';
import type { Services } from './context.js';

/** The last lines of a log that may be large, read from its end. */
function tail(path: string, lines: number, bytes = 256_000) {
  if (!existsSync(path)) return '';
  const size = statSync(path).size; const length = Math.min(size, bytes);
  const buffer = Buffer.alloc(length); const fd = openSync(path, 'r');
  try { readSync(fd, buffer, 0, length, size - length); } finally { closeSync(fd); }
  return buffer.toString('utf8').split('\n').slice(-lines - 1).join('\n');
}

export function resolveServiceBackend(raw: Record<string, any>, managedDaemon?: ManagedDaemon) {
  // When running in managed/desktop mode, ManagedDaemon is the sole authoritative controller
  // so start/stop/restart, auto-start, and shutdown always target the same backend.
  if (managedDaemon) {
    return {
      mode: 'managed' as const,
      unit: 'managed',
      state: async () => managedDaemon.state(),
      command: (action: 'start' | 'stop' | 'restart') => managedDaemon.command(action),
    };
  }
  // Only the locally installed unit chooses its paired daemon. A restored
  // configuration may carry a service name from another machine.
  const unit = process.env.QIUYUE_SERVICE_UNIT
    ? webuiSettings({ webui: { service: process.env.QIUYUE_SERVICE_UNIT } }).service
    : webuiSettings(raw).service;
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

type ServiceContext = Pick<Services,
  'files' | 'jobs' | 'paths' | 'reader' | 'control' | 'allKnownSecrets' | 'assertBoundProfile' | 'matchesProfile' | 'probeDaemon' | 'switchProfile'
> & {
  resolveServiceBackend: typeof resolveServiceBackend;
  requireIdleDatabase(database: string): void;
};

export function registerService(routes: Routes, ctx: ServiceContext) {
  routes.on('POST', '/api/control', async ({ body }) => {
    const args = body.args;
    if (!Array.isArray(args) || !['pause', 'resume', 'life on', 'life off'].includes(args.join(' '))) throw new HttpError(400, 'Only pause, resume, and life on|off are available here.');
    const status = await ctx.control(args) as Awaited<ReturnType<typeof daemonStatus>>;
    return status && redactStatusActions(status, () => ctx.allKnownSecrets());
  });
  routes.on('POST', '/api/service', async ({ body }) => {
    const starting = body.action === 'start' || body.action === 'restart';
    if (!starting && !sameConfigPath(ctx.paths().database, ctx.files.runtimePaths().database)) throw new HttpError(409, REOPEN_MESSAGE);
    let raw: Record<string, any> = {};
    try { raw = ctx.files.raw(); } catch { /* allow managed service even when config is invalid or missing */ }
    const serviceBackend = ctx.resolveServiceBackend(raw);
    if (!serviceBackend) throw new HttpError(409, 'webui.service is not set and managed daemon mode is disabled, so the page cannot start or stop the daemon.');
    if (starting) {
      const target = ctx.files.runtimePaths();
      checkControlSocket(target.socket);
      if (!ctx.matchesProfile(target)) await ctx.switchProfile(target, () => ctx.files.check(raw));
    }
    const { status } = await ctx.probeDaemon(true);
    if (body.action === 'start') {
      ctx.assertBoundProfile();
      if (!status) ctx.requireIdleDatabase(ctx.paths().database);
      await serviceBackend.command('start');
      return { started: true, mode: serviceBackend.mode };
    }
    if (body.action !== 'restart' && body.action !== 'stop') throw new HttpError(400, 'Unknown service action.');
    return ctx.jobs().start(
      serviceBackend.unit,
      body.action,
      body.whenIdle !== false,
      undefined,
      async (_unit, action) => {
        await ctx.probeDaemon(true);
        if (action === 'restart') ctx.assertBoundProfile();
        await serviceBackend.command(action);
      },
    );
  });
  routes.on('DELETE', '/api/service/job', () => ctx.jobs().cancel() ?? null);
  routes.on('GET', '/api/logs', ({ url }) => {
    const secrets = ctx.allKnownSecrets();
    const lines = tail(ctx.paths().log, Math.min(Math.max(1, Number(url.searchParams.get('lines')) || 200), 2000));
    const trace = ctx.reader().trace(Math.min(Math.max(1, Number(url.searchParams.get('trace')) || 50), 500));
    return {
      text: lines.split('\n').map(line => safeDetail(line, secrets)).join('\n'),
      trace: trace.map(row => ({ ...row, data: safeTraceData(row.data, secrets) })),
    };
  });
}
