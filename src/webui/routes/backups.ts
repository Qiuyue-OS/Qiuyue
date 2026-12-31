import type { SnapshotProcess } from '../snapshot-process.js';
import type { SnapshotRequest } from '../snapshot-worker.js';
import { SnapshotPathError, backupsDirectoryForConfig, isSafeSnapshotId, resolveSafeSnapshotDir } from '../fs-guards.js';
import type { Routes } from './registry.js';
import { HttpError, isPlainObject, REOPEN_MESSAGE } from './http.js';
import type { Services } from './context.js';

type BackupsContext = Pick<Services, 'files' | 'control' | 'matchesProfile'> & {
  snapshots: SnapshotProcess;
  busy(): boolean;
  setChanging(value: boolean): void;
  requireStopped(): Promise<void>;
  rebindProfile(database: string, socket: string): void;
  detachProfile(): void;
  reopenRequired(): boolean;
};

export function registerBackups(routes: Routes, ctx: BackupsContext) {
  let listing: Promise<unknown> | undefined;
  async function snapshotOperation(request: SnapshotRequest) {
    const reply = await ctx.snapshots.run(request).catch(() => {
      throw new HttpError(500, 'Offline snapshot process interrupted. Verify the state before retrying. / 离线快照进程中断，请先核对状态。');
    });
    if ('error' in reply) {
      const busy = /control socket|daemon|lease|already running|offline operation|already in progress/i.test(reply.error);
      throw new HttpError(busy ? 409 : 400, reply.error);
    }
    return reply.result;
  }
  function backupsDirectory() {
    return backupsDirectoryForConfig(ctx.files.configPath);
  }

  routes.on('GET', '/api/backups', () => {
    // Share a concurrent verification pass but never cache its result for a later restore.
    return listing ??= snapshotOperation({ operation: 'list' }).finally(() => { listing = undefined; });
  });
  routes.on('POST', '/api/backups/restore', async ({ body }) => {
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
      resolveSafeSnapshotDir(backupsDirectory(), id);
    } catch (error) {
      if (error instanceof SnapshotPathError) throw new HttpError(error.status, error.message);
      throw error;
    }

    if (ctx.busy()) {
      throw new HttpError(409, 'A management operation is pending. Wait for it to finish. / 请等待当前管理操作结束。');
    }
    ctx.setChanging(true);
    try {
      // The worker checks both paths before opening either database.
      // Do not hold a shared guard across its exclusive restore.
      if (!dryRun) await ctx.requireStopped();
      const result = await snapshotOperation({ operation: dryRun ? 'preview' : 'restore', id });
      if (dryRun) await ctx.requireStopped();
      if (!('dryRun' in result) || result.dryRun !== dryRun) throw new HttpError(500, 'Unexpected offline restore response.');
      if (!result.dryRun) ctx.rebindProfile(result.targetDatabase, result.targetSocket);
      return result;
    } catch (error) {
      const current = ctx.files.runtimePaths();
      const interrupted = error instanceof HttpError && error.status === 500;
      if (!dryRun && !ctx.reopenRequired() && (interrupted || !ctx.matchesProfile(current))) {
        ctx.detachProfile();
      }
      if (ctx.reopenRequired()) throw new HttpError(409, REOPEN_MESSAGE);
      throw error;
    } finally {
      ctx.setChanging(false);
    }
  });
  routes.on('POST', '/api/backup', ({ body }) => {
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
    return ctx.control(args);
  });

  return () => { listing = undefined; };
}
