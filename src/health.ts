import { subscription } from './oauth-store.js';
import { existsSync, statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { HEALTHY, type AttentionHealth } from './attention-health.js';
import type { Config } from './config.js';
import { embeddingIndexKey } from './embedding.js';
import { developmentKinds, type DevelopmentKind } from './domain.js';
import type { Store } from './store.js';
import { legacyChatDelivery } from './store/conversations.js';
import { readRestUntil, readScopeName, readSetting, watchMatchedIds } from './store/queries.js';
import { drawingCleanupPending } from './store/drawing-files.js';
import { pendingLegacyAppCleanup } from './store/legacy-cleanup.js';
import { characters, claimableSql, recallableSql, restHoldsSql, transportEventSql } from './store/schema.js';

export interface ScopeCapWarning {
  kind: DevelopmentKind;
  scope: string;
  scopeName?: string;
  entries: number;
  usedChars: number;
  capChars: number;
  ratio: number;
  percent: number;
  refusedWrites: number;
}

export interface AgingMemoryItem {
  id: string;
  kind: string;
  title: string;
  importance: number;
  createdAt: number;
  ageDays: number;
}

export interface HealthAppInstanceSummary {
  instanceId: string;
  appId: string;
  state: 'running' | 'disabled' | 'failed' | 'unloaded';
  reload: 'hot' | 'restart';
  restartRequired: boolean;
  essential: boolean;
  failures?: number;
  error?: string | null;
}

export interface HealthAppsReport {
  total: number;
  running: number;
  failed: number;
  restartRequired: number;
  items: HealthAppInstanceSummary[];
}

export interface DominantToolAnomaly {
  kind: string;
  count: number;
  totalActions: number;
  share: number;
}

export interface RepeatedSilentNoteAnomaly {
  text: string;
  count: number;
}

export interface BehaviorAnomaliesReport {
  dominantNonSendTools: DominantToolAnomaly[];
  repeatedSilentNotes: RepeatedSilentNoteAnomaly[];
}

export type HealthIssueCode =
  | 'database_unavailable' | 'memory_write_failed' | 'queue_stalled' | 'essential_app_failed'
  | 'app_failed' | 'quarantined' | 'index_failed' | 'scope_full'
  | Exclude<AttentionHealth['state'], 'ok'>;

export interface HealthAssessment {
  status: 'ok' | 'warn' | 'bad';
  ok: boolean;
  issues: { code: HealthIssueCode; severity: 'bad' | 'warn' }[];
}

/** Preserve lock, migration and restore errors. Only known storage errors are diagnoses. */
export function databaseHealthFailure(error: unknown) {
  const { code, errcode } = (error ?? {}) as NodeJS.ErrnoException & { errcode?: number };
  // SQLite READONLY, IOERR, CORRUPT, FULL, CANTOPEN, NOTADB (including extended codes).
  if (!(code === 'ERR_SQLITE_ERROR' && errcode && [8, 10, 11, 13, 14, 26].includes(errcode & 255))
      && code !== 'EACCES' && code !== 'EIO' && code !== 'ENOSPC') throw error;
  return {
    status: 'bad', ok: false, issues: [{ code: 'database_unavailable', severity: 'bad' }],
    unavailable: true, warnings: ['Cannot access the life database. Check the file, permissions and disk space.'],
  } as const;
}

/** Blockers first. The first issue also determines the workbench's primary action. */
export function assessHealth({ stalled, health, apps, indexFailed, scopeFull, writeFailures = 0 }: {
  stalled: boolean;
  health: AttentionHealth;
  apps?: HealthAppsReport;
  indexFailed?: boolean;
  scopeFull?: boolean;
  writeFailures?: number;
}): HealthAssessment {
  const issues: HealthAssessment['issues'] = [];
  const essentialFailed = apps?.items.some(app => app.essential && app.state === 'failed');
  if (writeFailures >= 2) issues.push({ code: 'memory_write_failed', severity: 'bad' });
  if (health.state === 'model_unavailable') issues.push({ code: health.state, severity: 'bad' });
  if (essentialFailed) issues.push({ code: 'essential_app_failed', severity: 'bad' });
  if (stalled && health.state === 'ok') issues.push({ code: 'queue_stalled', severity: 'bad' });
  if (health.state === 'retrying' || health.state === 'budget_exhausted') issues.push({ code: health.state, severity: 'warn' });
  if (apps?.failed && !essentialFailed) issues.push({ code: 'app_failed', severity: 'warn' });
  if (health.quarantined) issues.push({ code: 'quarantined', severity: 'warn' });
  if (indexFailed) issues.push({ code: 'index_failed', severity: 'warn' });
  if (scopeFull) issues.push({ code: 'scope_full', severity: 'warn' });
  const status = issues[0]?.severity ?? 'ok';
  return { status, ok: status !== 'bad', issues };
}

export interface HealthReport extends HealthAssessment {
  health: ReturnType<Store['attentionHealth']>;
  billingMode?: 'subscription';
  checkedAt: string;
  database: {
    path: string;
    bytes: number;
    walBytes: number;
    totalBytes: number;
    pageCount: number;
    pageSize: number;
    freelistPages: number;
  };
  pendingBacklog: ReturnType<typeof readQueueHealth>;
  scopesNearCap: ScopeCapWarning[];
  unknownActions: { count: number };
  embeddings: {
    enabled: boolean;
    model: string;
    totalMemories: number;
    indexedMemories: number;
    unindexedCount: number;
    rejectedCount: number;
    rejectedMemoryIds: string[];
  };
  agingZeroRecallMemories: {
    count: number;
    thresholdDays: number;
    oldestCreatedAt: number | null;
    items: AgingMemoryItem[];
  };
  behaviorAnomalies: BehaviorAnomaliesReport;
  apps?: HealthAppsReport;
  warnings: string[];
}

export interface HealthOptions {
  now?: number;
  /** Minimum ratio of scopeChars (0..1) to report in scopesNearCap; defaults to 0.75. */
  scopeWarningRatio?: number;
  /** Minimum age in days for 0-recall aging memories; defaults to 14. */
  agingDays?: number;
  /** Optional live App instance health snapshots supplied by the running daemon. */
  apps?: readonly HealthAppInstanceSummary[];
}

export const WARNING_SCOPE_RATIO = 0.75;
export const CRITICAL_SCOPE_RATIO = 0.95;
export const scopeUnderPressure = (scope: ScopeCapWarning) => scope.refusedWrites >= 2;
const failureWindowMs = 3_600_000;

/** Queue depth includes work intentionally held for later. Time only what can wake the Agent. */
function readQueueHealth(db: DatabaseSync, now: number, health: AttentionHealth, config?: Config) {
  const paused = readSetting(db, 'paused', false);
  const restUntil = readRestUntil(db, now);
  const resting = restUntil === null ? 0 : 1;
  const matches = JSON.stringify(resting ? [...watchMatchedIds(db, now)] : []);
  const life = readSetting(db, 'lifeEnabled', false);
  const row = db.prepare(`WITH queue AS (
    SELECT status, ambient_flag, coalesce(received_at,at) AS arrival,
      (${claimableSql}) AND ambient_flag=0 AS eligible,
      status='pending' AND ?=1 AND (${restHoldsSql}) AND id NOT IN (SELECT value FROM json_each(?)) AS held
    FROM events WHERE status IN ('pending','processing') AND NOT ${transportEventSql}
  ) SELECT count(*) FILTER (WHERE status='pending') AS total,
    count(*) FILTER (WHERE status='pending' AND ambient_flag=0) AS waking,
    count(*) FILTER (WHERE status='pending' AND ambient_flag=1) AS ambient,
    count(*) FILTER (WHERE status='processing') AS processing,
    count(*) FILTER (WHERE held) AS held, count(*) FILTER (WHERE eligible) AS eligible,
    min(arrival) FILTER (WHERE status='pending') AS oldest,
    min(arrival) FILTER (WHERE eligible) AS oldestEligible
    FROM queue`).get(life ? 1 : 0, resting, matches, resting, matches)!;
  const oldestPendingAt = row.oldest == null ? null : Number(row.oldest);
  const oldestEligibleAgeMs = row.oldestEligible == null ? 0 : Math.max(0, now - Number(row.oldestEligible));
  const threshold = Math.max(300_000, config?.limits.maxDelayMs ?? 0, config?.limits.groupMaxDelayMs ?? 0);
  const stalled = !paused && health.state === 'ok' && oldestEligibleAgeMs >= threshold
    && !db.prepare("SELECT 1 FROM trace WHERE at>? AND kind='observation_dispatched' LIMIT 1").get(now - threshold);
  return {
    total: Number(row.total), waking: Number(row.waking), ambient: Number(row.ambient),
    processing: Number(row.processing), held: Number(row.held), eligible: Number(row.eligible),
    oldestPendingAt, oldestPendingAgeMs: oldestPendingAt === null ? 0 : Math.max(0, now - oldestPendingAt),
    oldestEligibleAgeMs, stalled, paused, restUntil,
  };
}

/** Match the indexer's active set, including development entries. A fresh, unindexed
 * memory is normal. Ignore errors once its vector is present or it leaves the active set. */
function readIndexHealth(db: DatabaseSync, now: number, config?: Config) {
  const model = config?.embedding.enabled && embeddingIndexKey(config.embedding);
  const totalMemories = Number(db.prepare('SELECT count(*) AS n FROM memories WHERE active=1').get()!.n);
  const indexedMemories = model ? Number(db.prepare(`SELECT count(DISTINCT memory_id) AS n FROM memory_vectors
    JOIN memories m ON m.id=memory_id WHERE model=? AND m.active=1`).get(model)!.n) : 0;
  const unindexedCount = model ? totalMemories - indexedMemories : 0;
  const failures = model && unindexedCount ? db.prepare(`
    WITH errors AS (
      SELECT json_extract(data,'$.memoryId') AS memory_id, max(id) AS latest,
        count(*) FILTER (WHERE at>=?) AS recent
      FROM trace WHERE kind='recall_error' AND json_valid(data) AND json_extract(data,'$.stage')='memory'
        AND coalesce(json_extract(data,'$.model'),?)=? GROUP BY memory_id
    )
    SELECT m.id, m.kind, m.title, t.at, json_extract(t.data,'$.message') AS message
    FROM errors e JOIN trace t ON t.id=e.latest JOIN memories m ON m.id=e.memory_id
    WHERE m.active=1 AND (coalesce(json_extract(t.data,'$.retryable'),0)=0 OR e.recent>=2)
      AND NOT EXISTS (SELECT 1 FROM memory_vectors v WHERE v.memory_id=m.id AND v.model=?)
    ORDER BY t.at DESC`).all(now - failureWindowMs, model, model, model) : [];
  return { model, totalMemories, indexedMemories, unindexedCount, failures };
}

/** Common CLI and WebUI diagnostics. Receipt details are read only on demand. */
export function readHealthState(db: DatabaseSync, now: number, config?: Config, live?: AttentionHealth) {
  const health = live ?? { ...HEALTHY, quarantined: Number(db.prepare("SELECT count(*) AS n FROM events WHERE status='quarantined'").get()!.n) };
  const pendingBacklog = readQueueHealth(db, now, health, config);
  const capChars = config?.development.scopeChars ?? 2000;
  const devRows = db.prepare(`SELECT kind, scope, content FROM memories WHERE active=1 AND scope IS NOT NULL AND kind IN (${developmentKinds.map(() => '?').join(',')})`).all(...developmentKinds);
  const buckets = new Map<string, { kind: DevelopmentKind; scope: string; entries: number; usedChars: number }>();
  for (const row of devRows) {
    const kind = String(row.kind) as DevelopmentKind;
    const scope = String(row.scope);
    const key = `${kind}\0${scope}`;
    const bucket = buckets.get(key) ?? { kind, scope, entries: 0, usedChars: 0 };
    bucket.entries++;
    bucket.usedChars += characters(String(row.content));
    buckets.set(key, bucket);
  }
  // Count consecutive refusals of the same budget. Successful writes reset the streak;
  // a retirement or a larger limit can also remove the pressure without another write.
  const refusals = new Map<string, number>();
  for (const row of db.prepare(`SELECT kind, data FROM trace WHERE at>=?
      AND kind IN ('memory_scope_full','memory_written') AND json_valid(data) ORDER BY at,id`).iterate(now - failureWindowMs)) {
    const data = JSON.parse(String(row.data));
    if (!data?.scope) continue;
    const key = `${data.kind}\0${data.scope}`;
    if (row.kind === 'memory_written') refusals.delete(key);
    else if (data.cap === capChars && (buckets.get(key)?.usedChars ?? 0) >= data.used) {
      refusals.set(key, (refusals.get(key) ?? 0) + 1);
    }
  }
  const scopes: ScopeCapWarning[] = [...buckets.values()]
    .map(bucket => {
      const ratio = capChars > 0 ? bucket.usedChars / capChars : 0;
      const scopeName = readScopeName(db, bucket.scope);
      return {
        kind: bucket.kind,
        scope: bucket.scope,
        ...(scopeName ? { scopeName } : {}),
        entries: bucket.entries,
        refusedWrites: refusals.get(`${bucket.kind}\0${bucket.scope}`) ?? 0,
        usedChars: bucket.usedChars,
        capChars,
        ratio: Math.round(ratio * 1000) / 1000,
        percent: Math.round(ratio * 1000) / 10,
      };
    })
    .sort((a, b) => Number(scopeUnderPressure(b)) - Number(scopeUnderPressure(a)) || b.ratio - a.ratio || b.usedChars - a.usedChars);

  const scopeFull = scopes.some(scopeUnderPressure);
  const criticalCount = scopes.filter(scope => scope.ratio >= CRITICAL_SCOPE_RATIO).length;
  const unknownActions = { count: Number(db.prepare("SELECT count(*) AS n FROM actions WHERE status='unknown'").get()!.n) };
  return { health, pendingBacklog, stalled: pendingBacklog.stalled, scopes, criticalCount, scopeFull, unknownActions, index: readIndexHealth(db, now, config) };
}

/**
 * Inspect database size, pending backlog, development scopes approaching scopeChars (>= 75%),
 * unresolved unknown actions, rejected/unindexed embeddings, and 0-recall aging memories.
 */
export function inspectHealth(config: Config, store: Store, options: HealthOptions = {}): HealthReport {
  const now = options.now ?? Date.now();
  const scopeWarningRatio = options.scopeWarningRatio ?? WARNING_SCOPE_RATIO;
  const agingDays = options.agingDays ?? 14;
  const db = store.db;

  const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count ?? 0);
  const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size ?? 0);
  const freelistPages = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
  const hasFile = config.database !== ':memory:' && existsSync(config.database);
  const bytes = hasFile ? statSync(config.database).size : pageCount * pageSize;
  const walPath = `${config.database}-wal`;
  const walBytes = hasFile && existsSync(walPath) ? statSync(walPath).size : 0;

  const { health, pendingBacklog, stalled, scopes, scopeFull, unknownActions, index } = readHealthState(db, now, config, store.attentionHealth());
  const scopesNearCap = scopes.filter(item => item.ratio >= scopeWarningRatio || scopeUnderPressure(item));

  const { totalMemories, indexedMemories, unindexedCount, failures } = index;
  const rejectedMemoryIds = failures.map(row => String(row.id));

  const agingCutoff = now - agingDays * 86_400_000;
  const agingWhere = `${recallableSql} AND created_at<=? AND NOT EXISTS (SELECT 1 FROM memory_recalls r WHERE r.memory_id=memories.id AND (r.spontaneous + r.deliberate) > 0)`;
  const agingStats = db.prepare(`SELECT count(*) AS n, min(created_at) AS oldest FROM memories WHERE ${agingWhere}`).get(agingCutoff)!;
  const agingItems: AgingMemoryItem[] = db.prepare(`SELECT id, kind, title, importance, created_at FROM memories WHERE ${agingWhere} ORDER BY created_at ASC LIMIT 20`)
    .all(agingCutoff)
    .map(row => ({
      id: String(row.id),
      kind: String(row.kind),
      title: String(row.title),
      importance: Number(row.importance),
      createdAt: Number(row.created_at),
      ageDays: Math.floor(Math.max(0, now - Number(row.created_at)) / 86_400_000),
    }));

  const anomalySince = now - 86_400_000;
  const counts = new Map<string, number>();
  let totalActions24h = 0;
  // Project receipts only for legacy rows. Modern counts do not require loading Apps or inspecting arguments.
  for (const row of db.prepare(`SELECT kind,chat_action,conversation,status,
    CASE WHEN chat_action IS NULL AND conversation IS NOT NULL AND status='success' THEN result END AS receipt
    FROM actions WHERE created_at >= ?`).iterate(anomalySince)) {
    totalActions24h++;
    const chat = row.chat_action == null
      ? legacyChatDelivery(String(row.kind), row.conversation, row.status, row.receipt ? JSON.parse(String(row.receipt)) : undefined)
      : row.chat_action === 1;
    if (!chat) counts.set(String(row.kind), (counts.get(String(row.kind)) ?? 0) + 1);
  }
  const dominantNonSendTools: DominantToolAnomaly[] = [];
  for (const [kind, count] of counts) {
    const share = count / totalActions24h;
    if (count >= 20 && share > 0.4) {
      dominantNonSendTools.push({ kind, count, totalActions: totalActions24h, share: Math.round(share * 1000) / 1000 });
    }
  }
  dominantNonSendTools.sort((a, b) => b.count - a.count);
  const repeatedSilentNotes: RepeatedSilentNoteAnomaly[] = [];
  const wcRow = db.prepare('SELECT data FROM working_context WHERE id=1').get() as { data?: string } | undefined;
  if (wcRow?.data) {
    try {
      const checkpoint = JSON.parse(wcRow.data) as { messageIds?: unknown };
      if (Array.isArray(checkpoint.messageIds) && checkpoint.messageIds.length) {
        const readRec = db.prepare('SELECT message FROM context_records WHERE id=?');
        const noteCounts = new Map<string, { text: string; count: number }>();
        for (const rawId of checkpoint.messageIds) {
          const rec = readRec.get(String(rawId)) as { message?: string } | undefined;
          if (!rec?.message) continue;
          const msg = JSON.parse(rec.message) as { role?: string; content?: unknown };
          if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
          if (msg.content.some((block: any) => block?.type === 'toolCall')) continue;
          const text = msg.content.filter((block: any) => block?.type === 'text' && typeof block.text === 'string').map((block: any) => block.text).join('').trim();
          if (!text) continue;
          const norm = text.toLowerCase().replace(/\s+/g, ' ').replace(/[。！!？?.,…~～]+$/u, '');
          const entry = noteCounts.get(norm) ?? { text: text.slice(0, 120), count: 0 };
          entry.count++;
          noteCounts.set(norm, entry);
        }
        for (const entry of noteCounts.values()) {
          if (entry.count >= 5) repeatedSilentNotes.push(entry);
        }
        repeatedSilentNotes.sort((a, b) => b.count - a.count);
      }
    } catch { /* ignore malformed historical checkpoint */ }
  }
  const behaviorAnomalies: BehaviorAnomaliesReport = { dominantNonSendTools, repeatedSilentNotes };

  const warnings: string[] = [];
  if (health.state === 'model_unavailable') warnings.push('The main model is unavailable. Check access and model settings.');
  if (health.state === 'retrying') warnings.push('The main model is waiting to retry.');
  if (health.state === 'budget_exhausted') warnings.push('Daily model call limit reached.');
  if (health.quarantined) warnings.push(`${health.quarantined} quarantined event(s) awaiting review.`);
  if (drawingCleanupPending(db)) {
    warnings.push('Legacy drawing cleanup is pending. Backups are blocked until the original files can be verified and removed.');
  }
  if (pendingLegacyAppCleanup(db) !== undefined) {
    warnings.push('Legacy App cleanup is pending. Start or reload the owning Apps to finish cleanup before backing up their data.');
  }
  for (const tool of dominantNonSendTools) {
    warnings.push(`Non-send tool ${tool.kind} accounted for ${Math.round(tool.share * 100)}% of actions in the last 24h (${tool.count}/${tool.totalActions}).`);
  }
  for (const note of repeatedSilentNotes) {
    warnings.push(`Working context contains ${note.count} repeated silent notes ("${note.text.slice(0, 60)}").`);
  }
  if (stalled) {
    warnings.push(`${pendingBacklog.eligible} eligible event(s) pending. Oldest waiting ${Math.round(pendingBacklog.oldestEligibleAgeMs / 60_000)}m.`);
  }
  if (scopeFull) warnings.push('Repeated memory writes exceeded the same scope budget in the last hour. See scopesNearCap.');
  if (rejectedMemoryIds.length > 0) {
    warnings.push(`${rejectedMemoryIds.length} active memory record(s) still unindexed after embedding failures.`);
  }
  let appsReport: HealthAppsReport | undefined;
  if (options.apps !== undefined) {
    const items: HealthAppInstanceSummary[] = options.apps.map(app => ({
      instanceId: app.instanceId,
      appId: app.appId,
      state: app.state,
      reload: app.reload,
      restartRequired: app.restartRequired,
      essential: app.essential,
      ...(app.failures !== undefined ? { failures: app.failures } : {}),
      ...(app.error !== undefined ? { error: app.error } : {}),
    }));
    let running = 0;
    let failed = 0;
    let restartRequired = 0;
    for (const app of items) {
      if (app.state === 'running') running++;
      if (app.state === 'failed') {
        failed++;
        warnings.push(`App instance ${app.instanceId} (${app.appId})${app.essential ? ' [essential]' : ''} is in failed state${app.error ? `: ${app.error}` : ''}.`);
      }
      if (app.restartRequired) {
        restartRequired++;
        warnings.push(`App instance ${app.instanceId} (${app.appId}) requires a daemon restart to apply changes.`);
      }
      if (app.failures !== undefined && app.failures > 0) {
        warnings.push(`App instance ${app.instanceId} (${app.appId}) recorded ${app.failures} background job failure(s).`);
      }
    }
    appsReport = { total: items.length, running, failed, restartRequired, items };
  }

  const assessment = assessHealth({ stalled, health, apps: appsReport, writeFailures: store.memoryWriteFailures, scopeFull, indexFailed: failures.length > 0 });
  if (assessment.issues.some(issue => issue.code === 'memory_write_failed')) {
    warnings.push('Repeated SQLite errors while saving memories. Check database permissions and free space.');
  }
  return {
    ...assessment,
    ...subscription(config.model?.apiKeyEnv),
    checkedAt: new Date(now).toISOString(),
    health,
    database: {
      path: config.database,
      bytes,
      walBytes,
      totalBytes: bytes + walBytes,
      pageCount,
      pageSize,
      freelistPages,
    },
    pendingBacklog,
    scopesNearCap,
    unknownActions,
    embeddings: {
      enabled: config.embedding.enabled,
      model: config.embedding.model,
      totalMemories,
      indexedMemories,
      unindexedCount,
      rejectedCount: rejectedMemoryIds.length,
      rejectedMemoryIds,
    },
    agingZeroRecallMemories: {
      count: Number(agingStats.n ?? 0),
      thresholdDays: agingDays,
      oldestCreatedAt: agingStats.oldest == null ? null : Number(agingStats.oldest),
      items: agingItems,
    },
    behaviorAnomalies,
    ...(appsReport ? { apps: appsReport } : {}),
    warnings,
  };
}
