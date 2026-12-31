import { subscription } from './oauth-store.js';
import { existsSync, statSync } from 'node:fs';
import type { Config } from './config.js';
import { developmentKinds, type DevelopmentKind } from './domain.js';
import type { Store } from './store.js';
import { legacyChatDelivery } from './store/conversations.js';
import { readScopeName } from './store/queries.js';
import { drawingCleanupPending } from './store/drawing-files.js';
import { pendingLegacyAppCleanup } from './store/legacy-cleanup.js';
import { characters, recallableSql } from './store/schema.js';

export interface ScopeCapWarning {
  kind: DevelopmentKind;
  scope: string;
  scopeName?: string;
  entries: number;
  usedChars: number;
  capChars: number;
  ratio: number;
  percent: number;
}

export interface UnknownActionItem {
  id: string;
  kind: string;
  conversation?: string;
  createdAt: number;
  ageMs: number;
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

export interface HealthReport {
  health: ReturnType<Store['attentionHealth']>;
  billingMode?: 'subscription';
  ok: boolean;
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
  pendingBacklog: {
    total: number;
    waking: number;
    ambient: number;
    processing: number;
    oldestPendingAt: number | null;
    oldestPendingAgeMs: number;
  };
  scopesNearCap: ScopeCapWarning[];
  unknownActions: {
    count: number;
    items: UnknownActionItem[];
  };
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

/**
 * Inspect database size, pending backlog, development scopes approaching scopeChars (>= 75%),
 * unresolved unknown actions, rejected/unindexed embeddings, and 0-recall aging memories.
 */
export function inspectHealth(config: Config, store: Store, options: HealthOptions = {}): HealthReport {
  const now = options.now ?? Date.now();
  const scopeWarningRatio = options.scopeWarningRatio ?? 0.75;
  const agingDays = options.agingDays ?? 14;
  const db = store.db;

  const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count ?? 0);
  const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size ?? 0);
  const freelistPages = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
  const hasFile = config.database !== ':memory:' && existsSync(config.database);
  const bytes = hasFile ? statSync(config.database).size : pageCount * pageSize;
  const walPath = `${config.database}-wal`;
  const walBytes = hasFile && existsSync(walPath) ? statSync(walPath).size : 0;

  const pendingRow = db.prepare(`SELECT
    sum(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS total,
    sum(CASE WHEN status='pending' AND ambient_flag=0 THEN 1 ELSE 0 END) AS waking,
    sum(CASE WHEN status='pending' AND ambient_flag=1 THEN 1 ELSE 0 END) AS ambient,
    sum(CASE WHEN status='processing' THEN 1 ELSE 0 END) AS processing,
    min(CASE WHEN status='pending' THEN coalesce(received_at, at) END) AS oldest
    FROM events WHERE status IN ('pending', 'processing')`).get()!;
  const oldestPendingAt = pendingRow.oldest == null ? null : Number(pendingRow.oldest);
  const pendingBacklog = {
    total: Number(pendingRow.total ?? 0),
    waking: Number(pendingRow.waking ?? 0),
    ambient: Number(pendingRow.ambient ?? 0),
    processing: Number(pendingRow.processing ?? 0),
    oldestPendingAt,
    oldestPendingAgeMs: oldestPendingAt === null ? 0 : Math.max(0, now - oldestPendingAt),
  };

  const capChars = config.development.scopeChars;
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
  const scopesNearCap: ScopeCapWarning[] = [...buckets.values()]
    .map(bucket => {
      const ratio = capChars > 0 ? bucket.usedChars / capChars : 0;
      const scopeName = readScopeName(db, bucket.scope);
      return {
        kind: bucket.kind,
        scope: bucket.scope,
        ...(scopeName ? { scopeName } : {}),
        entries: bucket.entries,
        usedChars: bucket.usedChars,
        capChars,
        ratio: Math.round(ratio * 1000) / 1000,
        percent: Math.round(ratio * 1000) / 10,
      };
    })
    .filter(item => item.ratio >= scopeWarningRatio)
    .sort((a, b) => b.ratio - a.ratio || b.usedChars - a.usedChars);

  const unknownCount = Number(db.prepare("SELECT count(*) AS n FROM actions WHERE status='unknown'").get()!.n);
  const unknownItems: UnknownActionItem[] = db.prepare("SELECT id, kind, conversation, created_at FROM actions WHERE status='unknown' ORDER BY created_at DESC LIMIT 20")
    .all()
    .map(row => ({
      id: String(row.id),
      kind: String(row.kind),
      ...(row.conversation ? { conversation: String(row.conversation) } : {}),
      createdAt: Number(row.created_at),
      ageMs: Math.max(0, now - Number(row.created_at)),
    }));

  const totalMemories = Number(db.prepare('SELECT count(*) AS n FROM memories WHERE active=1').get()!.n);
  const embeddingModel = config.embedding.model;
  let indexedMemories = 0;
  let unindexedCount = 0;
  let rejectedMemoryIds: string[] = [];
  if (config.embedding.enabled && embeddingModel) {
    indexedMemories = Number(db.prepare('SELECT count(DISTINCT v.memory_id) AS n FROM memory_vectors v JOIN memories m ON m.id=v.memory_id WHERE v.model=? AND m.active=1').get(embeddingModel)!.n);
    unindexedCount = Number(db.prepare('SELECT count(*) AS n FROM memories WHERE active=1 AND NOT EXISTS (SELECT 1 FROM memory_vectors v WHERE v.memory_id=memories.id AND v.model=?)').get(embeddingModel)!.n);
    rejectedMemoryIds = db.prepare(`SELECT DISTINCT json_extract(t.data, '$.memoryId') AS memory_id
      FROM trace t
      JOIN memories m ON m.id = json_extract(t.data, '$.memoryId')
      WHERE t.kind='recall_error' AND json_extract(t.data, '$.stage')='memory' AND m.active=1
        AND NOT EXISTS (SELECT 1 FROM memory_vectors v WHERE v.memory_id=m.id AND v.model=?)
      ORDER BY memory_id`).all(embeddingModel).map(row => String(row.memory_id));
  }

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
  if (drawingCleanupPending(db)) {
    warnings.push('Legacy drawing cleanup is pending. Backups are blocked until the original files can be verified and removed.');
  }
  if (pendingLegacyAppCleanup(db) !== undefined) {
    warnings.push('Legacy App cleanup is pending. Start or reload the owning Apps to finish cleanup before backing up their data.');
  }
  if (unknownCount > 0) warnings.push(`${unknownCount} unresolved unknown action(s) awaiting verification (ADR-0008).`);
  for (const tool of dominantNonSendTools) {
    warnings.push(`Non-send tool ${tool.kind} accounted for ${Math.round(tool.share * 100)}% of actions in the last 24h (${tool.count}/${tool.totalActions}).`);
  }
  for (const note of repeatedSilentNotes) {
    warnings.push(`Working context contains ${note.count} repeated silent notes ("${note.text.slice(0, 60)}").`);
  }
  for (const scope of scopesNearCap) {
    warnings.push(`Development scope ${scope.kind}:${scope.scope} is at ${scope.percent}% of scopeChars (${scope.usedChars}/${scope.capChars}).`);
  }
  if (pendingBacklog.oldestPendingAgeMs >= 300_000 && pendingBacklog.waking > 0) {
    warnings.push(`${pendingBacklog.waking} waking event(s) pending for ${Math.round(pendingBacklog.oldestPendingAgeMs / 60_000)}m.`);
  }
  if (rejectedMemoryIds.length > 0) {
    warnings.push(`${rejectedMemoryIds.length} memory record(s) rejected by embedding endpoint and still unindexed.`);
  } else if (unindexedCount > 0) {
    warnings.push(`${unindexedCount} memory record(s) not yet indexed for embedding model ${embeddingModel}.`);
  }
  if (Number(agingStats.n) > 0) {
    warnings.push(`${Number(agingStats.n)} active memory record(s) older than ${agingDays} days have 0 recalls.`);
  }

  let appsReport: HealthAppsReport | undefined;
  let essentialAppFailed = false;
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
        if (app.essential) essentialAppFailed = true;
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

  const ok = unknownCount === 0
    && !scopesNearCap.some(scope => scope.ratio >= 0.95)
    && !(pendingBacklog.waking > 0 && pendingBacklog.oldestPendingAgeMs >= 300_000)
    && rejectedMemoryIds.length === 0
    && !essentialAppFailed;

  return {
    ok,
    ...subscription(config.model?.apiKeyEnv),
    checkedAt: new Date(now).toISOString(),
    health: store.attentionHealth(),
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
    unknownActions: { count: unknownCount, items: unknownItems },
    embeddings: {
      enabled: config.embedding.enabled,
      model: embeddingModel,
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
