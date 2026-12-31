import { redactKnownValues } from '../../credentials.js';
import { existsSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { actionPage } from '../../control.js';
import {
  readQuarantinedEvents,
  actionResolutionConflict,
  redactActionRecord,
  redactActionText,
  validateActionResolution,
} from '../../store/conversations.js';
import { readSetting } from '../../store/queries.js';
import type { HealthAppsReport } from '../../health.js';
import type { KernelTaskNextWake, KernelTaskSnapshot, KernelTaskTarget } from '../../runtime.js';
import { ui } from '../../ui-language.js';
import type { LifeReader } from '../reader.js';
import type { Routes } from './registry.js';
import { decoded, HttpError, isPlainObject } from './http.js';
import { type Services, isDaemonOfflineError } from './context.js';

const KERNEL_TASK_TARGETS = new Set<KernelTaskTarget>(['thought', 'review', 'compaction']);

function isHealthAppsReport(value: unknown): value is HealthAppsReport {
  return isPlainObject(value)
    && typeof value.total === 'number'
    && typeof value.running === 'number'
    && typeof value.failed === 'number'
    && typeof value.restartRequired === 'number'
    && Array.isArray(value.items);
}

type EventsContext = Pick<Services,
  'current' | 'paths' | 'reader' | 'mirror' | 'allKnownSecrets' | 'callDaemon' | 'control'
> & {
  streams: Set<ServerResponse>;
};

export function registerEvents(routes: Routes, ctx: EventsContext) {
  // A running daemon can still be using credentials replaced on disk. It
  // filters first, then this process removes its own session and saved values.
  async function liveUnknownActions(page: ReturnType<typeof actionPage>) {
    let result: ReturnType<LifeReader['listUnknownActions']>;
    try {
      result = await ctx.callDaemon({
        args: ['actions', 'unknown', '--limit', String(page.limit), '--offset', String(page.offset)],
      }) as typeof result;
    } catch (error) {
      if (isDaemonOfflineError(error)) return;
      throw error;
    }
    const secrets = ctx.allKnownSecrets();
    for (const item of result.items) {
      item.resultSummary = redactActionText(item.resultSummary, secrets);
      if (item.conversation) item.conversation = redactActionText(item.conversation, secrets);
      if (item.conversationName) item.conversationName = redactActionText(item.conversationName, secrets);
    }
    return result;
  }
  async function actionDetail(id: string) {
    let detail: ReturnType<LifeReader['actionDetail']> | null;
    try {
      detail = await ctx.callDaemon({ args: ['actions', 'show', id] }) as typeof detail;
    } catch (error) {
      if (isDaemonOfflineError(error)) return ctx.reader().actionDetail(id, ctx.allKnownSecrets());
      throw error;
    }
    if (!detail) return;
    const secrets = ctx.allKnownSecrets();
    detail.action = redactActionRecord(detail.action, secrets);
    for (const resolution of detail.resolutions) {
      resolution.operator = redactActionText(resolution.operator, secrets);
      resolution.evidence = redactActionText(resolution.evidence, secrets);
    }
    return detail;
  }

  /** Read-only offline fallback for `GET /api/tasks` when the daemon is stopped (ADR-0020: never writes life.sqlite). */
  function readOfflineTasks(now = Date.now()): KernelTaskSnapshot {
    const { config } = ctx.current();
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
    if (!existsSync(ctx.paths().database)) return fallback;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(ctx.paths().database, { readOnly: true });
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

  routes.on('GET', '/api/events/recent', ({ url }) => ({ items: ctx.reader().recentEvents(Math.min(Math.max(1, Number(url.searchParams.get('limit')) || 40), 150)) }));
  const quarantined = async (args: string[]) => {
    const secrets = ctx.allKnownSecrets();
    let result: ReturnType<typeof readQuarantinedEvents>;
    try {
      result = await ctx.callDaemon({ args: ['events', ...args], operator: 'webui' }) as typeof result;
    } catch (error) {
      if (!isDaemonOfflineError(error)) throw error;
      if (args[0] !== 'quarantined') throw new HttpError(409, ui('Start the daemon to manage quarantined events.', '请先启动常驻进程，再处理已搁置的消息。'));
      if (!existsSync(ctx.paths().database)) return { items: [] };
      const db = new DatabaseSync(ctx.paths().database, { readOnly: true });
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
  routes.on('GET', '/api/events/quarantined', () => quarantined(['quarantined']));
  for (const decision of ['retry', 'dismiss']) {
    routes.on('POST', '/api/events/quarantined/' + decision, ({ body }) => {
      if (typeof body?.id !== 'string' || !body.id.trim()) throw new HttpError(400, ui('Choose a message.', '请选择一条消息。'));
      return quarantined([decision, body.id]);
    });
  }
  routes.on('GET', '/api/actions/unknown', async ({ url }) => {
    const page = actionPage(url.searchParams.get('limit') ?? undefined, url.searchParams.get('offset') ?? undefined);
    return await liveUnknownActions(page) ?? ctx.reader().listUnknownActions(page, ctx.allKnownSecrets());
  });
  routes.on('GET', '/api/actions/:id', async ({ params }) => {
    const id = decoded(params[0]!);
    if (!id) throw new HttpError(400, 'Invalid action ID.');
    const detail = await actionDetail(id);
    if (!detail) throw new HttpError(404, 'Action not found.');
    return detail;
  });
  routes.on('POST', '/api/actions/:id/resolve', async ({ params, body }) => {
    const id = decoded(params[0]!);
    if (!id) throw new HttpError(400, 'Invalid action ID.');
    const { status, reasonCode, evidence } = validateActionResolution({
      actionId: id, status: body?.status, reasonCode: body?.reasonCode, evidence: body?.evidence, operator: 'webui',
    });
    // The daemon cannot recognize a WebUI-only session token. Never send it over the control socket.
    const safeEvidence = redactKnownValues(redactActionText(evidence, []), ctx.allKnownSecrets());
    try {
      return await ctx.callDaemon({
        args: ['actions', 'resolve', id, '--status', status, '--reason', reasonCode, '--evidence', safeEvidence],
        operator: 'webui',
      });
    } catch (error) {
      if (isDaemonOfflineError(error)) throw new HttpError(409, ui('The daemon is offline. Start it or use the CLI actions resolve command offline.', '常驻进程未运行，请先启动或使用 CLI 的 actions resolve 命令离线结案。'));
      if (error instanceof Error && error.message === actionResolutionConflict) throw new HttpError(409, error.message);
      throw error;
    }
  });
  routes.on('GET', '/api/health', async () => {
    const current = ctx.current();
    const report = ctx.reader().health(current.config, Date.now(), ctx.allKnownSecrets(current));
    // The workbench shows this first page before it requests any further pages.
    if (report.unknownActions.count) {
      const page = await liveUnknownActions({ limit: 30, offset: 0 });
      if (page) report.unknownActions = { items: page.items, count: page.total };
    }
    try {
      const liveHealth = await ctx.callDaemon({ args: ['health'] });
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
  routes.on('GET', '/api/tasks', async () => {
    try {
      return await ctx.callDaemon({ args: ['tasks'] });
    } catch (error) {
      if (isDaemonOfflineError(error)) return readOfflineTasks();
      throw error;
    }
  });
  routes.on('POST', '/api/tasks/cancel', ({ body }) => {
    const target = isPlainObject(body) ? body.target : undefined;
    if (typeof target !== 'string' || !KERNEL_TASK_TARGETS.has(target as KernelTaskTarget)) {
      throw new HttpError(400, 'target must be one of "thought", "review", or "compaction".');
    }
    return ctx.control(['tasks', 'cancel', target]);
  });

  // One shared live subscription. Drop viewers too slow to keep up.
  routes.direct('GET', '/api/live', ({ response }) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    response.flushHeaders();
    ctx.streams.add(response);
    const unsubscribe = ctx.mirror().subscribe(packet => {
      if (response.writableLength > 2_000_000) { response.destroy(); return; }
      response.write(`data: ${JSON.stringify(packet)}\n\n`);
    });
    const heartbeat = setInterval(() => response.write(': keep-alive\n\n'), 25_000);
    response.on('close', () => { ctx.streams.delete(response); clearInterval(heartbeat); unsubscribe(); });
  });
}
