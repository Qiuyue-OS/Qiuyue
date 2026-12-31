import { receiptReader } from '../store/receipts.js';
import { CHATGPT, subscription } from '../oauth-store.js';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { databaseGuard, RestoreUnavailable } from '../store/database-lock.js';
import { inspectChronicleMedia, unrelatedHeader } from './chronicle-media.js';
import { isRealDirectoryPath, readVerifiedRegularFile } from './fs-guards.js';
import { alive } from './process.js';
import { developmentKinds, isDevelopment, isMemoryKind, OPENING_LIFE_WAKES, type DevelopmentKind, type Memory, type RestWatch, type Wake } from '../domain.js';
import { residentDisplayName, type Config } from '../config.js';
import { rehydrateContext, type ContextCheckpoint, type StoredContext } from '../context.js';
import { itemizeWorkingContext, maskInlineData } from '../prompt-itemization.js';
import { DEFAULT_TIME_ZONE, dayStartMs, isValidTimeZone, recordClock, recordDay } from '../record-format.js';
import { drawingIdPattern, DrawingLibrary, type DrawingQuery } from '../apps/gallery/store.js';
import { withoutSecrets } from './life/share-text.js';
import { legacyActivityItem } from './app-activity.js';
import { lastInteraction, readLifeHistory, type Target } from './life/history.js';
import { readLifeCard, savedAccountIds, type CardRequest } from './life/cards.js';
import {
  readConversationName,
  readDaemonActivity,
  readDevelopmentMemories,
  readLatestActorName,
  memoryClassification,
  readMemoryCounts,
  readMemoryDetail,
  readMemoryRow,
  readModelRequestTraces,
  readScopeName,
  readSetting,
  readTraceRows,
  readWorkingContextMeta,
  type UsageGroup,
} from '../store/queries.js';
import { modelRequestTraceSql, nonEphemeralEventSql, parse, programEvents, transportEventSql } from '../store/schema.js';
import { actionPageBounds, readActionDetail, readUnknownActions, redactActionText, type UnknownActionQuery } from '../store/conversations.js';
import { estimateUsageCost, roundUsageCost, subscriptionEstimate, type PricingConfig } from './workbench.js';
import { classifyError, isRecallStage, type RuntimeError } from './diagnostics.js';

export type AnalyticsWindow = '24h' | '7d' | '30d';

export interface RecallStats {
  spontaneous: number;
  deliberate: number;
  lastAt: number | null;
}

export interface MemoryListItem extends Memory {
  scopeName?: string;
  sourceCount: number;
  recalled: RecallStats;
  supersededBy: string[];
}

export interface MemoryQuery {
  kind?: string;
  scope?: string;
  query?: string;
  active?: 'active' | 'inactive' | 'all';
  fictional?: 'all' | 'real' | 'fiction';
  limit?: number;
  offset?: number;
}

export interface DiaryQuery {
  query?: string;
  includeFiction?: boolean;
  includeHistorical?: boolean;
  limit?: number;
  offset?: number;
}

export interface DiaryEntry extends MemoryListItem {
  day: string;
  sourcePreviews: { id: string; kind: string; at: number; text: string; conversationName?: string; actorName?: string }[];
}

export interface ChronicleOptions {
  day?: string;
  includeFiction?: boolean;
  includeSocial?: boolean;
}

export interface ChronicleExportOptions extends ChronicleOptions {
  format?: 'html' | 'markdown';
  anonymize?: boolean;
  includeImages?: boolean;
  secrets?: readonly string[];
  sessionToken?: string;
}

export interface ChronicleDay {
  day: string;
  totalItems: number;
  diaryCount: number;
  drawingCount: number;
  growthCount: number;
  lifeWakeCount: number;
  socialCount: number;
}

interface ChroniclePursuit {
  title: string;
  progress: string;
  fictional: boolean;
  startedAt: number;
  updatedAt: number;
  status: 'active' | 'finished' | 'dropped';
}

export type ChronicleTimelineItem = {
  id: string;
  at: number;
  title: string;
  fictional: boolean;
} & (
  | { kind: 'rest'; phase: 'plan'; dueAt: number; startAt?: number; endAt?: number; status: Wake['status']; watch?: RestWatch }
  | { kind: 'rest'; phase: 'interval'; startAt: number; endAt: number }
  | { kind: 'rest'; phase: 'backlog'; startAt?: number; endAt: number; observed: boolean; conversations?: number; messages?: number; notices?: number }
  | { kind: 'life_wake'; freeTime: boolean; opening?: boolean; activity?: string }
  | { kind: 'online'; platform: string; operation: string; url?: string; outcome?: string }
  | { kind: 'drawing'; description: string; tags: string[]; thumbnailUrl: string; available: boolean }
  | ({ kind: 'pursuit'; change: 'started' | 'updated' | 'finished' | 'dropped' } & ChroniclePursuit)
  | { kind: 'social'; conversation: string; endAt: number; messages: number; notices: number; repliesSent: number; otherActions: number; unconfirmed: number }
  | { kind: 'diary'; memoryId: string; content: string }
  | { kind: 'growth'; memoryId: string; memoryKind: DevelopmentKind; content: string; change: 'created' | 'revised' | 'retired';
      supersedes?: string; previous?: string; sourcePreviews: DiaryEntry['sourcePreviews'] }
);

export interface ChronicleReport {
  partial?: true;
  summary: {
    day: string;
    timeZone: string;
    identityName: string;
    activePursuits: ChroniclePursuit[];
    stats: {
      socialConversations: number; repliesSent: number; silentThoughts: number | null;
      onlineReads: number; drawingsCreated: number; diaryEntries: number; growthUpdates: number;
      restHoursEstimate: number | null;
    };
  };
  items: ChronicleTimelineItem[];
  today: string;
  lifeEnabled: boolean;
}

export type ChronicleConfig = Partial<Pick<Config, 'timeZone' | 'identity' | 'uiLanguage'>> & { drawingDirectory?: string };
type ChronicleArchive = { dbId: string; forgetSeq: number; ids: Set<string>; activities: Set<string>; excluded?: Set<string> };

export interface PersonSummary {
  personRef: string;
  name: string;
  platform: string;
  impressionCount: number;
  inViewCount: number;
  foldedCount: number;
  historicalImpressionCount: number;
  relatedMemoryCount: number;
  interactionCount: number;
  lastInteractionAt: number | null;
  firstInteractionAt: number | null;
  scopeCharsUsed: number;
  scopeCharsLimit: number;
  topImpressions: string[];
  linkedCount: number;
  linkedRefs: string[];
}

export interface AnalyticsUsageGroup extends UsageGroup {
  cacheHitRate: number | null;
  estimatedCost: number | null;
}

export interface UsageSeriesPoint {
  bucket: string;
  label: string;
  startAt: number;
  endAt: number;
  calls: number;
  errors: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cacheHitRate: number | null;
  estimatedCost: number | null;
}

export interface PurposeBreakdown {
  purpose: 'thought' | 'review' | 'compaction';
  calls: number;
  measuredCalls: number;
  errors: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number | null;
  totalTokens: number;
  cacheHitRate: number | null;
  estimatedCost: number | null;
}

export interface TopUsageRequest {
  billingMode?: 'subscription';
  callId: string;
  at: number;
  owner: string;
  purpose: 'thought' | 'review' | 'compaction';
  provider: string;
  model: string;
  api: string;
  status: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number | null;
  totalTokens: number;
  cacheHitRate: number | null;
  estimatedCost: number | null;
  durationMs: number | null;
}

export interface ModelUsageReport {
  window: AnalyticsWindow;
  since: number;
  until: number;
  total: number;
  unclassified: number;
  currency: string;
  cost: { total: number; currency: string; coveredCalls: number; unpricedCalls: number } | null;
  totals: {
    calls: number;
    measuredCalls: number;
    success: number;
    errors: number;
    aborted: number;
    unfinished: number;
    unknownUsage: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number | null;
    totalTokens: number;
    cacheHitRate: number | null;
    estimatedCost: number | null;
  };
  groups: UsageGroup[];
  modelGroups: AnalyticsUsageGroup[];
  byPurpose: PurposeBreakdown[];
  series: UsageSeriesPoint[];
  topRequests: TopUsageRequest[];
  cacheHealth: {
    overallRate: number | null;
    recentRate: number | null;
    baselineRate: number | null;
    delta: number | null;
    dropWarning: boolean;
    reason: 'drop' | 'low' | null;
  };
}

export interface HealthReport {
  billingMode?: 'subscription';
  status: 'ok' | 'warn' | 'bad';
  checkedAt: number;
  db: { exists: boolean; path: string; bytes: number; walBytes: number; shmBytes: number; totalBytes: number };
  pendingEvents: { pending: number; processing: number; oldestPendingAt: number | null; oldestPendingAgeMs: number | null };
  scopeUsage: {
    limit: number;
    totalScopes: number;
    nearCapCount: number;
    criticalCount: number;
    scopes: { scope: string; scopeName?: string; kind: string; charsUsed: number; limit: number; ratio: number; entryCount: number; status: 'ok' | 'warn' | 'bad' }[];
  };
  unknownActions: {
    count: number;
    items: { id: string; kind: string; conversation?: string; conversationName?: string; createdAt: number; resultSummary: string }[];
  };
  embeddingIndex: {
    enabled: boolean;
    model: string | null;
    recallableTotal: number;
    indexedCount: number;
    unindexedCount: number;
    unindexedSamples: { id: string; kind: string; title: string; createdAt: number }[];
    rejectedMemories: { memoryId: string; title?: string; kind?: string; active?: boolean; message: string; at: number }[];
    recentRecallErrors: number;
  };
  agingExperiences: {
    thresholdDays: number;
    zeroRecallTotal: number;
    agingZeroRecallCount: number;
    samples: { id: string; title: string; importance: number; createdAt: number; ageDays: number; fictional: boolean }[];
  };
  memorySummary: { activeTotal: number; historicalTotal: number; byKind: Record<string, number> };
}

const CHAR_COUNT = (text: string) => [...text].length;

function safeParse<T>(value: unknown, fallback: T): T {
  try { return parse<T>(value); } catch { return fallback; }
}

function normalizePurpose(owner: unknown, purpose: unknown): 'thought' | 'review' | 'compaction' {
  if (purpose === 'compaction') return 'compaction';
  if (purpose === 'review' || owner === 'review') return 'review';
  return 'thought';
}

function cacheRate(input: number, cacheRead: number, cacheWrite: number): number | null {
  const denom = input + cacheRead + cacheWrite;
  return denom > 0 ? Math.round((cacheRead / denom) * 10_000) / 10_000 : null;
}

function dayKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function hourKey(ms: number): string {
  const d = new Date(ms);
  return `${dayKey(ms)} ${String(d.getHours()).padStart(2, '0')}:00`;
}

function splitPersonImpressions(entries: Memory[], personChars: number): { inView: Set<string>; usedChars: number } {
  const ordered = [...entries].sort((a, b) => b.importance - a.importance || b.createdAt - a.createdAt);
  let used = 0;
  const inView = new Set<string>();
  for (const entry of ordered) {
    const len = CHAR_COUNT(entry.content);
    if (used && used + len > personChars) continue;
    used += len;
    inView.add(entry.id);
  }
  return { inView, usedChars: used };
}

function fileSize(path: string): number {
  try { return existsSync(path) ? statSync(path).size : 0; } catch { return 0; }
}

interface PersonLinkEdge { personA: string; personB: string; createdAt: number }

/** Read person_links safely; legacy SQLite v2 databases without the table return empty arrays. */
function readPersonLinkGraph(db: DatabaseSync): { edges: PersonLinkEdge[]; adj: Map<string, Set<string>> } {
  const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='person_links'").get();
  const adj = new Map<string, Set<string>>();
  if (!hasTable) return { edges: [], adj };
  const edges: PersonLinkEdge[] = db.prepare('SELECT person_a, person_b, created_at FROM person_links ORDER BY person_a, person_b')
    .all()
    .map(row => ({ personA: String(row.person_a), personB: String(row.person_b), createdAt: Number(row.created_at) }));
  for (const { personA, personB } of edges) {
    let aSet = adj.get(personA);
    if (!aSet) { aSet = new Set(); adj.set(personA, aSet); }
    aSet.add(personB);
    let bSet = adj.get(personB);
    if (!bSet) { bSet = new Set(); adj.set(personB, bSet); }
    bSet.add(personA);
  }
  return { edges, adj };
}

function linkedPeersOf(adj: Map<string, Set<string>>, start: string): string[] {
  if (!adj.has(start)) return [];
  const visited = new Set<string>([start]);
  const queue = [start];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const next of adj.get(cur) ?? []) {
      if (!visited.has(next)) { visited.add(next); queue.push(next); }
    }
  }
  visited.delete(start);
  return [...visited].sort();
}

function emptyUsageReport(now: number, window: AnalyticsWindow, pricing?: PricingConfig): ModelUsageReport {
  const spanMs = window === '30d' ? 30 * 86_400_000 : window === '7d' ? 7 * 86_400_000 : 86_400_000;
  return {
    window,
    since: now - spanMs,
    until: now,
    total: 0,
    unclassified: 0,
    currency: pricing?.currency ?? 'USD',
    cost: null,
    totals: {
      calls: 0, measuredCalls: 0, success: 0, errors: 0, aborted: 0, unfinished: 0, unknownUsage: 0,
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: null, totalTokens: 0, cacheHitRate: null, estimatedCost: null,
    },
    groups: [],
    modelGroups: [],
    byPurpose: (['thought', 'review', 'compaction'] as const).map(purpose => ({
      purpose, calls: 0, measuredCalls: 0, errors: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
      reasoning: null, totalTokens: 0, cacheHitRate: null, estimatedCost: null,
    })),
    series: [],
    topRequests: [],
    cacheHealth: { overallRate: null, recentRate: null, baselineRate: null, delta: null, dropWarning: false, reason: null },
  };
}

// A preview is narrower than a provenance read. Never forward payloads, private
// message bodies, arbitrary App output, or the start of a clipped secret.
function previewText(value: unknown, secrets: readonly string[]) {
  if (typeof value !== 'string' || /^\s*[\[{]/.test(value) || /<(?:think|analysis|reasoning)\b/i.test(value)) return;
  const clean = withoutSecrets(maskInlineData(redactActionText(value, secrets))).replace(/\s+/g, ' ').trim();
  if (!clean || /^(?:…|\[redacted\]|<redacted>)$/i.test(clean)) return;
  return clean.length > 96 ? clean.slice(0, 95) + '…' : clean;
}

/** Match the charged attempts to the same ordered request updates for analytics and the daily limit. */
function* modelCalls(db: DatabaseSync, since: number, now: number) {
  const startedAtByCall = new Map<string, number>();
  const requests = new Map<string, Record<string, any>>();
  for (const row of readModelRequestTraces(db, since - 3_600_000)) {
    const item = safeParse<Record<string, any>>(row.data, {});
    if (typeof item.callId !== 'string') continue;
    if (row.kind === 'model_request_started' && !startedAtByCall.has(item.callId)) {
      startedAtByCall.set(item.callId, Number(row.at));
    }
    requests.set(item.callId, { ...requests.get(item.callId), ...item });
  }
  for (const row of db.prepare('SELECT id, at FROM calls WHERE at>=? AND at<=? ORDER BY at ASC').iterate(since, now)) {
    const callId = String(row.id);
    yield { callId, callAt: Number(row.at), item: requests.get(callId), startedAt: startedAtByCall.get(callId) };
  }
}

function measured(usage: Record<string, number> | undefined) {
  return usage && ['input', 'output', 'cacheRead', 'cacheWrite'].every(field => Number.isFinite(usage[field]) && usage[field]! >= 0);
}

function requestCost(item: Record<string, any>, pricing?: PricingConfig) {
  const { provider = 'unknown', model = 'unknown', usage, billingMode } = item;
  return billingMode === 'subscription'
    ? subscriptionEstimate(pricing, provider, model, usage, usage.cost?.total).estimatedCost
    : pricing ? estimateUsageCost(pricing, provider, model, usage) : null;
}

interface Projection {
  activeDays: number;
  projectedMonthlyCost: number | null;
  projectedMonthlySubscriptionEquivalent: number | null;
}

/** Reuse completed local days during today's calls. Never project from a partial or unpriced day. */
function budgetCosts(db: DatabaseSync, today: number, now: number, timeZone: string, pricing: PricingConfig, previous?: Projection) {
  const days = [];
  let start = today;
  for (let i = 0; i <= (previous ? 0 : 7); i++) {
    days.push({ start, api: 0, equivalent: 0, priced: 0, unpriced: 0 });
    start = dayStartMs(start - 1, timeZone);
  }
  let index = days.length - 1;
  for (const { callAt, item } of modelCalls(db, days[index]!.start, now)) {
    while (index > 0 && callAt >= days[index - 1]!.start) index--;
    const day = days[index]!;
    const cost = item && measured(item.usage) ? requestCost(item, pricing) : null;
    if (!item || cost === null) { day.unpriced++; continue; }
    day.priced++;
    if (item.billingMode === 'subscription') day.equivalent += cost;
    else day.api += cost;
  }
  const current = days[0]!;
  const active = days.slice(1).filter(day => day.priced && !day.unpriced);
  const project = (field: 'api' | 'equivalent') => active.length < 3 ? null
    : roundUsageCost(active.reduce((sum, day) => sum + day[field], 0) * 30 / active.length);
  return {
    apiCostToday: current.priced ? roundUsageCost(current.api) : null,
    subscriptionEquivalentToday: current.priced ? roundUsageCost(current.equivalent) : null,
    unpricedCallsToday: current.unpriced,
    projection: previous ?? {
      activeDays: active.length, projectedMonthlyCost: project('api'), projectedMonthlySubscriptionEquivalent: project('equivalent'),
    },
  };
}

/**
 * Reads the life database without the daemon lease and never writes to it, so the page can look while the daemon runs or after it stops.
 * Shares read-only SQL queries with Store via src/store/queries.ts; changes to memory go through management commands (ADR-0003, ADR-0020).
 */
export class LifeReader {
  private unrelatedMedia?: ChronicleArchive;
  private budgetCache?: { history: string; latest: string; costs: ReturnType<typeof budgetCosts> };
  constructor(private path: string, private chronicleConfig: ChronicleConfig | (() => ChronicleConfig) = {}) {}
  private read<T>(work: (db: DatabaseSync) => T, fallback: T): T {
    using guard = databaseGuard(this.path);
    if (!statSync(this.path, { throwIfNoEntry: false })) return fallback;
    // Allow a brief switch to WAL. Longer startup contention is retried
    // asynchronously by the two opening requests, off the SQLite call stack.
    const db = new DatabaseSync(this.path, { readOnly: true, timeout: 50 });
    try {
      // Check both in one snapshot so a concurrent first commit cannot mix
      // version zero with tables from the newly initialized database.
      const row = db.prepare('SELECT user_version, EXISTS(SELECT 1 FROM sqlite_schema) AS populated FROM pragma_user_version').get()!;
      if (row.user_version === 0 && !row.populated) return fallback;
      if (row.user_version !== 2) throw new Error('Database identity format needs migration. Stop the daemon and run identities migrate --config <path>.');
      db.exec('PRAGMA busy_timeout=2000');
      return work(db);
    } finally { db.close(); }
  }
  firstEncounter(target: Target, now: number) {
    return this.read(db => lastInteraction(db, target, now) === null, true);
  }
  savedAccountIds() { return this.read(savedAccountIds, []); }
  lifeCard(request: CardRequest, privateValues: string[], now = Date.now()) {
    using guard = databaseGuard(this.path);
    const display = this.chronicleSettings();
    const card = this.read(db => {
      db.exec('BEGIN');
      return readLifeCard(db, display, request, privateValues, now);
    }, null);
    return card === null ? readLifeCard(undefined, display, request, privateValues, now) : card;
  }
  lifeSnapshot(target?: Target) {
    using guard = databaseGuard(this.path);
    const dbId = this.databaseId();
    const empty = { messages: [], stories: [] };
    return this.read(db => {
      // Read the forget counter in the same snapshot as the private thread.
      // Unlike the legacy chronicle, this view needs no scan of trace records.
      db.exec('BEGIN');
      const forgetSeq = readSetting<number>(db, 'forgetSeq', 0);
      // An image task outlives the initiating tool call. Keep even its prompt
      // and reference metadata out of the Life response.
      const drawing = Boolean(db.prepare(`SELECT 1 FROM settings, json_each(settings.value) AS work
        WHERE settings.key='app:drawing:drawingsUnderWay' AND work.key LIKE 'drawing:%' LIMIT 1`).get());
      return { dbId, forgetSeq, drawing, history: target ? readLifeHistory(db, target) : empty };
    }, { dbId, forgetSeq: 0, drawing: false, history: empty });
  }
  private gallery<T>(dir: string, work: (library: DrawingLibrary) => T, fallback: T) {
    return this.read(db => work(new DrawingLibrary(db, readSetting<string>(db, 'galleryDirectory') ?? dir)), fallback);
  }
  drawings(dir: string, query: DrawingQuery) {
    return this.gallery(dir, library => ({ ...library.search(query), stats: library.stats() }), { items: [], total: 0, nextOffset: null, stats: { total: 0, bytes: 0, archived: 0, missing: 0, needsDescription: 0 } });
  }
  drawing(dir: string, id: string) { return this.gallery(dir, library => library.detail(id), undefined); }
  drawingImage(dir: string, id: string, thumbnail: boolean | 'only' = false) {
    return this.gallery(dir, library => {
      const work = library.get(id);
      if (!work || work.deletedAt) return;
      if (thumbnail !== 'only') return library.image(id, thumbnail);
      const data = shareThumbnail(library, id, 4 * 1024 * 1024);
      if (data) return { data, mimeType: 'image/webp' };
    }, undefined);
  }
  private chronicleSettings() {
    const config = typeof this.chronicleConfig === 'function' ? this.chronicleConfig() : this.chronicleConfig;
    const uiLanguage = config.uiLanguage ?? 'en';
    return {
      timeZone: config.timeZone && isValidTimeZone(config.timeZone) ? config.timeZone : DEFAULT_TIME_ZONE,
      identityName: residentDisplayName({ identity: config.identity, uiLanguage }),
      directory: config.drawingDirectory ?? resolve(dirname(this.path), 'drawings'),
      uiLanguage,
    };
  }

  chronicleRevision() {
    using guard = databaseGuard(this.path);
    return this.databaseId() + '/' + this.read(db => readSetting(db, 'forgetSeq', 0), 0);
  }
  private chronicleMedia(db: DatabaseSync) {
    const dbId = this.databaseId(), forgetSeq = readSetting(db, 'forgetSeq', 0);
    if (this.unrelatedMedia?.dbId !== dbId || this.unrelatedMedia.forgetSeq !== forgetSeq) {
      this.unrelatedMedia = { dbId, forgetSeq, ids: new Set(), activities: new Set() };
    }
    return this.unrelatedMedia;
  }

  chronicleDays(limit = 60): ChronicleDay[] {
    using guard = databaseGuard(this.path);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid chronicle day limit.');
    const config = this.chronicleSettings();
    return this.read(db => {
      db.exec('BEGIN');
      const days = new Map<string, ChronicleDay>();
      const date = calendar(config.timeZone);
      const count = (day: string, kind: ChronicleTimelineItem['kind']) => {
        const entry = days.get(day) ?? { day, totalItems: 0, diaryCount: 0, drawingCount: 0, growthCount: 0, lifeWakeCount: 0, socialCount: 0 };
        entry.totalItems++;
        if (kind === 'diary') entry.diaryCount++;
        if (kind === 'drawing') entry.drawingCount++;
        if (kind === 'growth') entry.growthCount++;
        if (kind === 'life_wake') entry.lifeWakeCount++;
        if (kind === 'social') entry.socialCount++;
        days.set(day, entry);
      };
      const index = visitEventDays(db, date, limit, count);
      visitChronicle(db, config.directory, date, this.chronicleMedia(db), {}, (at, kind) => count(date(at), kind), index);
      return [...days.values()].sort((a, b) => b.day.localeCompare(a.day)).slice(0, limit);
    }, []);
  }

  chronicle(options: ChronicleOptions = {}): ChronicleReport {
    return this.withChronicle(options, report => report);
  }

  chroniclePreview(options: ChronicleOptions = {}): ChronicleReport {
    return this.withChronicle(options, report => report, true);
  }

  exportChronicle(options: ChronicleExportOptions = {}) {
    return this.withChronicle(options, (report, language, library, db) => formatChronicle(report, options, language, library, db));
  }

  private withChronicle<T>(options: ChronicleOptions, view: (report: ChronicleReport, language: Config['uiLanguage'], library?: DrawingLibrary, db?: DatabaseSync) => T, preview = false): T {
    using guard = databaseGuard(this.path);
    const { timeZone, identityName, directory, uiLanguage } = this.chronicleSettings();
    const date = calendar(timeZone);
    const today = date(Date.now());
    const day = options.day ?? today;
    const range = chronicleRange(day, date);
    const items: ChronicleTimelineItem[] = [];
    const summary: ChronicleReport['summary'] = {
      day, timeZone, identityName, activePursuits: [],
      // Model turn traces do not record the final action count of a complete thought.
      stats: { socialConversations: 0, repliesSent: 0, silentThoughts: null, onlineReads: 0, drawingsCreated: 0, diaryEntries: 0, growthUpdates: 0, restHoursEstimate: 0 },
    };
    const report: ChronicleReport = { summary, items, today, lifeEnabled: false };
    const snapshot = this.read(db => {
      // Keep events, versions, evidence and the gallery in one read snapshot. The connection closes after the view.
      db.exec('BEGIN');
      const archive = this.chronicleMedia(db);
      // A pending preview must never be interpreted as an empty day or used for export.
      if (preview && !archive.excluded && archiveSources(db, range).needed &&
          (db.prepare('SELECT 1 FROM context_records WHERE rowid>1024 LIMIT 1').get() ||
           db.prepare('SELECT 1 FROM context_records WHERE octet_length(message)>65536 LIMIT 1').get())) {
        report.partial = true;
      }
      summary.activePursuits = visitChronicle(db, directory, date, report.partial ? undefined : archive, options, (_at, _kind, item) => {
        const current = item();
        if (current) items.push(current);
      }, range);
      items.sort((a, b) => a.at - b.at);
      const conversations = new Set<string>();
      const { stats } = summary;
      for (const item of items) {
        if (item.kind === 'social') {
          conversations.add(item.conversation);
          stats.repliesSent += item.repliesSent;
        }
        if (item.kind === 'online') stats.onlineReads++;
        if (item.kind === 'drawing') stats.drawingsCreated++;
        if (item.kind === 'diary') stats.diaryEntries++;
        if (item.kind === 'growth') stats.growthUpdates++;
      }
      stats.socialConversations = conversations.size;
      stats.restHoursEstimate = report.partial ? null : restHours(items, range);
      report.lifeEnabled = readSetting(db, 'lifeEnabled', false);
      const library = new DrawingLibrary(db, readSetting<string>(db, 'galleryDirectory') ?? directory);
      return { value: view(report, uiLanguage, library, db) };
    }, undefined);
    return snapshot ? snapshot.value : view(report, uiLanguage);
  }
  paused() { return this.read(db => readSetting<boolean>(db, 'paused', false), false); }
  daemon(): { pid: number; startedAt?: number } | undefined { return this.read(db => readSetting<{ pid: number; startedAt?: number }>(db, 'daemon'), undefined); }
  /** The working context the next start would continue, if its identity and the current management generation still match. */
  workingContext() { return this.read(db => readWorkingContextMeta(db), undefined); }
  contextBreakdown(options: Parameters<typeof itemizeWorkingContext>[1]) {
    try {
      const checkpoint = this.read(db => {
        // Hold one read snapshot across the checkpoint and its ordered references, including duplicates.
        db.exec('BEGIN');
        try {
          const meta = readWorkingContextMeta(db);
          if (!meta?.current) return;
          const row = db.prepare('SELECT data FROM working_context WHERE id=1').get()!;
          const data = parse<StoredContext>(row.data);
          const { messageIds, route, anchor } = data;
          if (!messageIds.length) return;
          const record = db.prepare('SELECT message FROM context_records WHERE id=?');
          const messages: ContextCheckpoint['messages'] = [];
          for (const id of messageIds) {
            const saved = record.get(id);
            if (!saved) return;
            messages.push(parse(saved.message));
          }
          return { ...meta, route, anchor, messages: rehydrateContext(messages, data) };
        } finally { db.exec('COMMIT'); }
      }, undefined);
      return checkpoint ? itemizeWorkingContext(checkpoint, options) : { available: false as const, reason: 'no-current-context' };
    } catch (error) {
      if (error instanceof RestoreUnavailable) throw error;
      // Parse errors can contain fragments of the original message. Never send those to the browser.
      return { available: false as const, reason: 'unreadable-context' };
    }
  }
  /** What a restart now would cut short: a review under way, or a model call the live view may not show yet. */
  activity(now = Date.now()) {
    return this.read(db => readDaemonActivity(db, now, alive), { reviewing: undefined, lastTrace: undefined, callStarting: false });
  }
  /** The digital life's own development in use, by kind and scope (ADR-0012). */
  development(): (Memory & { scopeName?: string })[] {
    return this.read(db => readDevelopmentMemories(db), []);
  }
  /** A memory with full provenance: older versions it replaced, newer versions that replaced it, dependents citing it, and recall stats. */
  memory(memoryId: string, secrets: readonly string[] = []) {
    return this.read(db => {
      const base = readMemoryDetail(db, memoryId);
      if (!base) return undefined;
      const related = (row: Record<string, unknown>) => ({
        id: String(row.id), ...memoryClassification(row), title: String(row.title), active: Boolean(row.active), createdAt: Number(row.created_at),
      });
      const supersededBy = db.prepare('SELECT id, kind, fictional, title, active, created_at FROM memories WHERE supersedes=? ORDER BY created_at DESC').all(memoryId).map(related);
      const dependents = db.prepare("SELECT m.id, m.kind, m.fictional, m.title, m.active, m.created_at FROM sources s JOIN memories m ON m.id=s.owner_id WHERE s.source_id=? AND m.id!=? ORDER BY m.created_at DESC LIMIT 40").all(memoryId, memoryId).map(related);
      const recallRow = db.prepare('SELECT spontaneous, deliberate, last_at FROM memory_recalls WHERE memory_id=?').get(memoryId);
      const recallStats: RecallStats = recallRow
        ? { spontaneous: Number(recallRow.spontaneous), deliberate: Number(recallRow.deliberate), lastAt: Number(recallRow.last_at) }
        : { spontaneous: 0, deliberate: 0, lastAt: null };
      // Resolve a canonical reference at most once per read, including misses.
      const names = (prefix: string, lookup: (db: DatabaseSync, ref: string) => string | undefined) => {
        const cache = new Map<string, string | undefined>();
        if (base.memory.scope?.startsWith(prefix)) cache.set(base.memory.scope.slice(prefix.length), base.scopeName);
        return (ref: string) => {
          if (!cache.has(ref)) cache.set(ref, lookup(db, ref));
          return previewText(cache.get(ref), secrets);
        };
      };
      const actor = names('person:', readLatestActorName);
      const chat = names('conversation:', readConversationName);
      const subjectNames = Object.fromEntries(base.memory.subjects.map(ref => [ref, actor(ref)]));
      const conversationNames = Object.fromEntries(base.memory.conversations.map(ref => [ref, chat(ref)]));
      const extra = db.prepare(`
        SELECT e.conversation_ref, e.actor_ref, e.source, m.active, substr(m.content,1,300) AS snippet
        FROM json_each(?) refs
        LEFT JOIN events e ON e.id=refs.value
        LEFT JOIN memories m ON m.id=refs.value
        ORDER BY refs.key`).all(JSON.stringify(base.memory.sources));
      const sources = base.sources.map((src, index) => {
        const row = extra[index];
        if (!row || src.kind === 'missing') return src;
        if (row.active != null) return { ...src, active: Boolean(row.active), snippet: String(row.snippet) };
        const source = safeParse<Record<string, unknown>>(row.source, {}) ?? {};
        const conversation = row.conversation_ref ? String(row.conversation_ref) : undefined;
        const actorRef = row.actor_ref ? String(row.actor_ref) : undefined;
        const actorName = previewText(source.actorName, secrets) ?? (actorRef && actor(actorRef));
        const conversationName = previewText(source.conversationName, secrets) ?? (conversation && chat(conversation));
        return { ...src, actorRef, conversation, conversationName, actorName };
      });
      return { ...base, scopeName: previewText(base.scopeName, secrets), sources, subjectNames, conversationNames, supersededBy, dependents, recallStats };
    }, undefined);
  }

  /** Decorate only the daemon's dry run, in its exact order, in one read snapshot.
   * The left joins also retain missing and older, unrecognized references. */
  affectedItems(ids: string[], secrets: readonly string[]) {
    return this.read(db => db.prepare(`
      SELECT plan.value AS id,
        CASE WHEN m.id IS NOT NULL THEN 'memory' WHEN e.id IS NOT NULL THEN 'event'
          WHEN w.id IS NOT NULL THEN 'wake' WHEN p.id IS NOT NULL THEN 'pursuit'
          WHEN a.key IS NOT NULL THEN 'activity' END AS entity,
        coalesce(m.kind, e.kind, w.kind) AS kind, m.fictional,
        coalesce(m.created_at, e.at, w.due_at, p.updated_at) AS at,
        coalesce(m.title, w.title, p.title, a.value) AS title,
        CASE WHEN e.kind='message' AND e.conversation_ref GLOB '*:*:group:*'
          AND json_valid(e.source) AND json_extract(e.source,'$.conversationType')='group'
          AND coalesce(json_extract(e.source,'$.ephemeral'),0)=0
          THEN e.text END AS excerpt,
        CASE WHEN json_valid(e.source) THEN json_extract(e.source,'$.actorName') END AS actor,
        CASE WHEN json_valid(e.source) THEN json_extract(e.source,'$.conversationName') END AS chat
      FROM json_each(?) plan
      LEFT JOIN memories m ON m.id=plan.value
      LEFT JOIN events e ON e.id=plan.value
      LEFT JOIN wakes w ON w.id=plan.value
      LEFT JOIN pursuits p ON p.id=plan.value
      LEFT JOIN settings a ON plan.value='state:activity' AND a.key='activity'
      ORDER BY plan.key`).all(JSON.stringify(ids)).map(row => ({
        id: String(row.id), entityType: row.entity ?? undefined,
        ...(row.entity === 'memory' ? memoryClassification(row) : { kind: row.kind ?? undefined }),
        at: row.at == null ? undefined : Number(row.at),
        title: previewText(row.entity === 'activity' ? safeParse(row.title, '') : row.title, secrets),
        excerpt: previewText(row.excerpt, secrets),
        actorName: previewText(row.actor, secrets), conversationName: previewText(row.chat, secrets),
      })), ids.map(id => ({ id })));
  }

  counts(): Record<string, number> { return this.read(db => readMemoryCounts(db), {}); }

  /** Restore replaces the file. Identify it before opening so a concurrent
   * replacement cannot associate the old counters with the new file. */
  private databaseId() {
    const file = this.path === ':memory:' ? undefined : statSync(this.path, { bigint: true, throwIfNoEntry: false });
    return file ? createHash('sha256').update(`${file.dev}:${file.ino}:${file.birthtimeNs}`).digest('hex').slice(0, 16) : '';
  }

  forgetRevision() {
    using guard = databaseGuard(this.path);
    const empty = { dbId: '', forgetSeq: 0, lastForgetTraceId: 0 };
    const dbId = this.databaseId();
    if (!dbId) return empty;
    return this.read(db => {
      const row = db.prepare(`SELECT (SELECT value FROM settings WHERE key='forgetSeq') AS forgetSeq,
        coalesce(max(id), 0) AS lastForgetTraceId FROM trace WHERE kind='memory_forgotten'`).get()!;
      return { dbId, forgetSeq: Number(row.forgetSeq ?? 0), lastForgetTraceId: Number(row.lastForgetTraceId) };
    }, empty);
  }

  /** Browse & search all active and historical memories with filtering by kind, scope, activity state, fiction, and query. */
  memories(query: MemoryQuery = {}) {
    return this.read(db => {
      const activeMode = query.active ?? 'active';
      const fictionalMode = query.fictional ?? 'all';
      const limit = Math.min(Math.max(1, Number(query.limit) || 40), 200);
      const offset = Math.max(0, Number(query.offset) || 0);
      const kind = query.kind && isMemoryKind(query.kind) ? query.kind : undefined;
      const scopeFilter = query.scope?.trim() || undefined;
      const needle = query.query?.trim().toLowerCase() || '';

      const recalls = new Map<string, RecallStats>();
      for (const row of db.prepare('SELECT memory_id, spontaneous, deliberate, last_at FROM memory_recalls').all()) {
        recalls.set(String(row.memory_id), { spontaneous: Number(row.spontaneous), deliberate: Number(row.deliberate), lastAt: Number(row.last_at) });
      }
      const supersededByMap = new Map<string, string[]>();
      for (const row of db.prepare('SELECT id, supersedes FROM memories WHERE supersedes IS NOT NULL').all()) {
        const prev = String(row.supersedes);
        const list = supersededByMap.get(prev);
        if (list) list.push(String(row.id));
        else supersededByMap.set(prev, [String(row.id)]);
      }

      const scopeNameCache = new Map<string, string | undefined>();
      const resolveScopeName = (scope: string) => {
        if (!scopeNameCache.has(scope)) scopeNameCache.set(scope, readScopeName(db, scope));
        return scopeNameCache.get(scope);
      };

      const rows = db.prepare('SELECT * FROM memories ORDER BY created_at DESC, rowid DESC').all();
      const countsByKind: Record<string, number> = {};
      const scopeCounts = new Map<string, number>();
      let activeTotal = 0;
      let historicalTotal = 0;

      const matched: MemoryListItem[] = [];
      for (const row of rows) {
        const active = Boolean(row.active);
        if (active) activeTotal++; else historicalTotal++;

        if (activeMode === 'active' && !active) continue;
        if (activeMode === 'inactive' && active) continue;

        const { kind: rowKind, fictional } = memoryClassification(row);
        countsByKind[rowKind] = (countsByKind[rowKind] ?? 0) + 1;
        const rowScope = row.scope ? String(row.scope) : undefined;
        if (rowScope) scopeCounts.set(rowScope, (scopeCounts.get(rowScope) ?? 0) + 1);

        if (kind && rowKind !== kind) continue;
        if (query.kind === 'fiction' && (!fictional || rowKind !== 'experience')) continue;
        if (fictionalMode === 'real' && fictional) continue;
        if (fictionalMode === 'fiction' && !fictional) continue;

        const scopeName = rowScope ? resolveScopeName(rowScope) : undefined;
        if (scopeFilter) {
          if (scopeFilter === '__unscoped__') { if (rowScope) continue; }
          else if (rowScope !== scopeFilter && !(rowScope?.toLowerCase().includes(scopeFilter.toLowerCase()) || scopeName?.toLowerCase().includes(scopeFilter.toLowerCase()))) continue;
        }

        if (needle) {
          const hay = `${row.id}\n${row.title}\n${row.content}\n${row.subjects}\n${rowScope ?? ''}\n${scopeName ?? ''}`.toLowerCase();
          if (!hay.includes(needle)) continue;
        }

        const memory = readMemoryRow(db, row);
        matched.push({
          ...memory,
          ...(scopeName ? { scopeName } : {}),
          sourceCount: memory.sources.length,
          recalled: recalls.get(memory.id) ?? { spontaneous: 0, deliberate: 0, lastAt: null },
          supersededBy: supersededByMap.get(memory.id) ?? [],
        });
      }

      const items = matched.slice(offset, offset + limit);
      const scopes = [...scopeCounts.entries()]
        .map(([scope, count]) => ({ scope, ...(resolveScopeName(scope) ? { scopeName: resolveScopeName(scope) } : {}), count }))
        .sort((a, b) => b.count - a.count || a.scope.localeCompare(b.scope))
        .slice(0, 60);

      return {
        items,
        total: matched.length,
        nextOffset: offset + items.length < matched.length ? offset + items.length : null,
        countsByKind,
        activeTotal,
        historicalTotal,
        scopes,
      };
    }, { items: [], total: 0, nextOffset: null, countsByKind: {}, activeTotal: 0, historicalTotal: 0, scopes: [] });
  }

  /** Diary timeline of the digital life's `note` memories, ordered newest first with lightweight source previews. */
  diary(query: DiaryQuery = {}) {
    return this.read(db => {
      const includeFiction = query.includeFiction !== false;
      const includeHistorical = query.includeHistorical === true;
      const needle = query.query?.trim().toLowerCase() || '';
      const limit = Math.min(Math.max(1, Number(query.limit) || 30), 100);
      const offset = Math.max(0, Number(query.offset) || 0);

      const allRows = db.prepare("SELECT * FROM memories WHERE kind='note' ORDER BY created_at DESC, rowid DESC").all();
      let activeCount = 0; let historicalCount = 0; let fictionalCount = 0;
      let latestAt: number | null = null; let earliestAt: number | null = null;

      for (const row of allRows) {
        const at = Number(row.created_at);
        if (Boolean(row.active)) activeCount++; else historicalCount++;
        if (Boolean(row.fictional)) fictionalCount++;
        if (latestAt === null || at > latestAt) latestAt = at;
        if (earliestAt === null || at < earliestAt) earliestAt = at;
      }

      const filtered = allRows.filter(row => {
        if (!includeHistorical && !Boolean(row.active)) return false;
        if (!includeFiction && Boolean(row.fictional)) return false;
        if (needle) {
          const hay = `${row.title}\n${row.content}\n${row.subjects}`.toLowerCase();
          if (!hay.includes(needle)) return false;
        }
        return true;
      });

      const pageRows = filtered.slice(offset, offset + limit);
      const items: DiaryEntry[] = pageRows.map(row => {
        const memory = readMemoryRow(db, row);
        const recallRow = db.prepare('SELECT spontaneous, deliberate, last_at FROM memory_recalls WHERE memory_id=?').get(memory.id);
        const recalled: RecallStats = recallRow
          ? { spontaneous: Number(recallRow.spontaneous), deliberate: Number(recallRow.deliberate), lastAt: Number(recallRow.last_at) }
          : { spontaneous: 0, deliberate: 0, lastAt: null };
        const supersededBy = db.prepare('SELECT id FROM memories WHERE supersedes=?').all(memory.id).map(r => String(r.id));
        const sourcePreviews = memory.sources.slice(0, 6).map(id => {
          if (id.startsWith('e:')) {
            const ev = db.prepare('SELECT id, kind, at, text, conversation_ref, actor_ref, source FROM events WHERE id=?').get(id);
            if (ev) {
              const evSource = ev.source ? safeParse<Record<string, any>>(ev.source, {}) : {};
              const conversation = ev.conversation_ref ? String(ev.conversation_ref) : undefined;
              const conversationName = typeof evSource.conversationName === 'string' ? evSource.conversationName : conversation ? readConversationName(db, conversation) : undefined;
              const actorName = typeof evSource.actorName === 'string' ? evSource.actorName : ev.actor_ref ? readLatestActorName(db, String(ev.actor_ref)) : undefined;
              return { id, kind: String(ev.kind), at: Number(ev.at), text: String(ev.text).slice(0, 220), ...(conversationName ? { conversationName } : {}), ...(actorName ? { actorName } : {}) };
            }
          }
          const mem = db.prepare('SELECT id, kind, title, created_at FROM memories WHERE id=?').get(id);
          if (mem) return { id, kind: String(mem.kind), at: Number(mem.created_at), text: String(mem.title) };
          return { id, kind: 'missing', at: 0, text: '' };
        });
        return {
          ...memory,
          sourceCount: memory.sources.length,
          recalled,
          supersededBy,
          day: dayKey(memory.createdAt),
          sourcePreviews,
        };
      });

      return {
        items,
        total: filtered.length,
        nextOffset: offset + items.length < filtered.length ? offset + items.length : null,
        stats: { total: allRows.length, active: activeCount, historical: historicalCount, fictional: fictionalCount, latestAt, earliestAt },
      };
    }, { items: [], total: 0, nextOffset: null, stats: { total: 0, active: 0, historical: 0, fictional: 0, latestAt: null, earliestAt: null } });
  }

  /** Aggregated People directory combining impressions, folded impressionIndex counts, related memories, and event activity. */
  people(options: { query?: string; personChars?: number; scopeChars?: number } = {}) {
    return this.read(db => {
      const personChars = options.personChars ?? 600;
      const scopeChars = options.scopeChars ?? 2000;
      const needle = options.query?.trim().toLowerCase() || '';

      const impressionsByPerson = new Map<string, Memory[]>();
      const historicalImpressions = new Map<string, number>();
      const relatedMemories = new Map<string, number>();

      for (const row of db.prepare('SELECT * FROM memories ORDER BY created_at DESC').all()) {
        const kind = String(row.kind);
        const active = Boolean(row.active);
        const scope = row.scope ? String(row.scope) : undefined;
        if (kind === 'impression' && scope?.startsWith('person:')) {
          const ref = scope.slice('person:'.length);
          if (active) {
            const list = impressionsByPerson.get(ref);
            const mem = readMemoryRow(db, row);
            if (list) list.push(mem); else impressionsByPerson.set(ref, [mem]);
          } else {
            historicalImpressions.set(ref, (historicalImpressions.get(ref) ?? 0) + 1);
          }
          continue;
        }
        if (active) {
          const subjects = safeParse<string[]>(row.subjects, []);
          for (const subject of subjects) {
            if (typeof subject === 'string' && subject.includes(':user:')) {
              relatedMemories.set(subject, (relatedMemories.get(subject) ?? 0) + 1);
            }
          }
        }
      }

      const interactions = new Map<string, { count: number; lastAt: number; firstAt: number }>();
      for (const row of db.prepare(`SELECT actor_ref, count(*) AS n, max(at) AS last_at, min(at) AS first_at FROM events WHERE actor_ref IS NOT NULL AND coalesce(json_extract(source,'$.own'),0)=0 AND ${nonEphemeralEventSql} AND NOT ${transportEventSql} GROUP BY actor_ref`).all()) {
        const ref = String(row.actor_ref);
        interactions.set(ref, { count: Number(row.n), lastAt: Number(row.last_at), firstAt: Number(row.first_at) });
      }

      const { adj } = readPersonLinkGraph(db);
      const allRefs = new Set<string>([
        ...impressionsByPerson.keys(),
        ...historicalImpressions.keys(),
        ...relatedMemories.keys(),
        ...interactions.keys(),
        ...adj.keys(),
      ]);

      const people: PersonSummary[] = [];
      for (const personRef of allRefs) {
        const activeList = impressionsByPerson.get(personRef) ?? [];
        const { inView } = splitPersonImpressions(activeList, personChars);
        const scopeCharsUsed = activeList.reduce((sum, entry) => sum + CHAR_COUNT(entry.content), 0);
        const name = readLatestActorName(db, personRef) ?? personRef.split(':').at(-1) ?? personRef;
        const platform = personRef.split(':')[0] ?? 'unknown';
        const activity = interactions.get(personRef);
        const linkedRefs = linkedPeersOf(adj, personRef);
        const topImpressions = [...activeList]
          .sort((a, b) => b.importance - a.importance || b.createdAt - a.createdAt)
          .slice(0, 3)
          .map(entry => entry.title);

        if (needle) {
          const hay = `${name}\n${personRef}\n${linkedRefs.join('\n')}\n${activeList.map(e => `${e.title} ${e.content}`).join('\n')}`.toLowerCase();
          if (!hay.includes(needle)) continue;
        }

        people.push({
          personRef,
          name,
          platform,
          impressionCount: activeList.length,
          inViewCount: inView.size,
          foldedCount: Math.max(0, activeList.length - inView.size),
          historicalImpressionCount: historicalImpressions.get(personRef) ?? 0,
          relatedMemoryCount: relatedMemories.get(personRef) ?? 0,
          interactionCount: activity?.count ?? 0,
          lastInteractionAt: activity?.lastAt ?? null,
          firstInteractionAt: activity?.firstAt ?? null,
          scopeCharsUsed,
          scopeCharsLimit: scopeChars,
          topImpressions,
          linkedCount: linkedRefs.length,
          linkedRefs,
        });
      }

      people.sort((a, b) =>
        (b.impressionCount > 0 ? 1 : 0) - (a.impressionCount > 0 ? 1 : 0)
        || (b.lastInteractionAt ?? 0) - (a.lastInteractionAt ?? 0)
        || b.impressionCount - a.impressionCount
        || b.relatedMemoryCount - a.relatedMemoryCount
        || a.name.localeCompare(b.name),
      );

      return { people, total: people.length };
    }, { people: [], total: 0 });
  }

  /** Full person profile: active impressions, folded impressionIndex, historical impressions, related memories, and interaction summary. */
  personDetail(personRef: string, options: { personChars?: number; scopeChars?: number } = {}) {
    return this.read(db => {
      const personChars = options.personChars ?? 600;
      const scopeChars = options.scopeChars ?? 2000;
      const scope = `person:${personRef}`;

      const impressionRows = db.prepare("SELECT * FROM memories WHERE kind='impression' AND scope=? ORDER BY importance DESC, created_at DESC").all(scope);
      const activeImpressions: Memory[] = [];
      const historicalImpressions: Memory[] = [];
      for (const row of impressionRows) {
        const mem = readMemoryRow(db, row);
        if (mem.active) activeImpressions.push(mem);
        else historicalImpressions.push(mem);
      }

      const { inView, usedChars: personCharsUsed } = splitPersonImpressions(activeImpressions, personChars);
      const scopeCharsUsed = activeImpressions.reduce((sum, entry) => sum + CHAR_COUNT(entry.content), 0);

      const enrich = (mem: Memory) => {
        const recallRow = db.prepare('SELECT spontaneous, deliberate, last_at FROM memory_recalls WHERE memory_id=?').get(mem.id);
        return {
          ...mem,
          inView: inView.has(mem.id),
          sourceCount: mem.sources.length,
          recalled: recallRow
            ? { spontaneous: Number(recallRow.spontaneous), deliberate: Number(recallRow.deliberate), lastAt: Number(recallRow.last_at) }
            : { spontaneous: 0, deliberate: 0, lastAt: null },
        };
      };

      const impressions = activeImpressions.map(enrich);
      const impressionIndex = impressions.filter(item => !item.inView).map(item => ({ id: item.id, title: item.title, importance: item.importance, createdAt: item.createdAt, chars: CHAR_COUNT(item.content) }));

      const relatedRows = db.prepare("SELECT * FROM memories WHERE kind!='impression' AND EXISTS (SELECT 1 FROM json_each(subjects) WHERE value=?) ORDER BY active DESC, created_at DESC LIMIT 60").all(personRef);
      const relatedMemories = relatedRows.map(row => {
        const mem = readMemoryRow(db, row);
        const recallRow = db.prepare('SELECT spontaneous, deliberate, last_at FROM memory_recalls WHERE memory_id=?').get(mem.id);
        return {
          ...mem,
          sourceCount: mem.sources.length,
          recalled: recallRow
            ? { spontaneous: Number(recallRow.spontaneous), deliberate: Number(recallRow.deliberate), lastAt: Number(recallRow.last_at) }
            : { spontaneous: 0, deliberate: 0, lastAt: null },
        };
      });

      const agg = db.prepare(`SELECT count(*) AS n, max(at) AS last_at, min(at) AS first_at FROM events WHERE actor_ref=? AND coalesce(json_extract(source,'$.own'),0)=0 AND ${nonEphemeralEventSql} AND NOT ${transportEventSql}`).get(personRef);
      const convRows = db.prepare(`SELECT conversation_ref, count(*) AS n, max(at) AS last_at FROM events WHERE actor_ref=? AND conversation_ref IS NOT NULL AND coalesce(json_extract(source,'$.own'),0)=0 AND ${nonEphemeralEventSql} AND NOT ${transportEventSql} GROUP BY conversation_ref ORDER BY last_at DESC LIMIT 12`).all(personRef);
      const conversations = convRows.map(row => {
        const ref = String(row.conversation_ref);
        return { ref, name: readConversationName(db, ref) ?? ref, count: Number(row.n), lastAt: Number(row.last_at) };
      });
      const recentEventRows = db.prepare(`SELECT id, kind, at, text, conversation_ref, source FROM events WHERE actor_ref=? AND coalesce(json_extract(source,'$.own'),0)=0 AND ${nonEphemeralEventSql} AND NOT ${transportEventSql} ORDER BY at DESC LIMIT 20`).all(personRef);
      const recentEvents = recentEventRows.map(row => {
        const conversation = row.conversation_ref ? String(row.conversation_ref) : undefined;
        const evSource = row.source ? safeParse<Record<string, any>>(row.source, {}) : {};
        const conversationName = typeof evSource.conversationName === 'string' ? evSource.conversationName : conversation ? readConversationName(db, conversation) : undefined;
        return { id: String(row.id), kind: String(row.kind), at: Number(row.at), text: String(row.text).slice(0, 400), ...(conversation ? { conversation } : {}), ...(conversationName ? { conversationName } : {}) };
      });

      const { edges, adj } = readPersonLinkGraph(db);
      const linkedPeers = linkedPeersOf(adj, personRef);
      const directSet = adj.get(personRef) ?? new Set<string>();
      const linkedAccounts = linkedPeers.map(ref => ({
        personRef: ref,
        name: readLatestActorName(db, ref) ?? ref.split(':').at(-1) ?? ref,
        platform: ref.split(':')[0] ?? 'unknown',
        direct: directSet.has(ref),
      }));
      const directLinks = edges.filter(edge => edge.personA === personRef || edge.personB === personRef);

      const interactionTotal = Number(agg?.n ?? 0);
      if (!activeImpressions.length && !historicalImpressions.length && !relatedMemories.length && !interactionTotal && !linkedPeers.length) return undefined;

      const name = readLatestActorName(db, personRef) ?? personRef.split(':').at(-1) ?? personRef;
      return {
        personRef,
        name,
        platform: personRef.split(':')[0] ?? 'unknown',
        scopeCharsUsed,
        scopeCharsLimit: scopeChars,
        personCharsUsed,
        personCharsLimit: personChars,
        impressions,
        impressionIndex,
        historicalImpressions: historicalImpressions.map(mem => ({ ...mem, sourceCount: mem.sources.length })),
        relatedMemories,
        linkedAccounts,
        directLinks,
        interactions: {
          total: interactionTotal,
          firstAt: agg?.first_at ? Number(agg.first_at) : null,
          lastAt: agg?.last_at ? Number(agg.last_at) : null,
          conversations,
          recentEvents,
        },
      };
    }, undefined);
  }

  /** Recent non-transport events for replay draft creation when browsing offline or historical moments. */
  recentEvents(limit = 40) {
    return this.read(db => {
      const capped = Math.min(Math.max(1, Number(limit) || 40), 150);
      // The overview can ask for this while the live feed connects. Let LIMIT
      // stop the index merge, preserving the original table order for ties.
      const events = eventStreams(where => `SELECT id, kind, at, text, status, conversation_ref, actor_ref, source, rowid AS position
        FROM events WHERE ${where} AND NOT ${transportEventSql} AND ${nonEphemeralEventSql}`);
      const rows = db.prepare(`${events} ORDER BY at DESC, position LIMIT ?`).all(capped);
      const names = (read: typeof readConversationName) => {
        const cache = new Map<string, string | undefined>();
        return (ref: string) => {
          if (!cache.has(ref)) cache.set(ref, read(db, ref));
          return cache.get(ref);
        };
      };
      const conversationLabel = names(readConversationName), actorLabel = names(readLatestActorName);
      return rows.map(row => {
        const conversation = row.conversation_ref ? String(row.conversation_ref) : undefined;
        const actor = row.actor_ref ? String(row.actor_ref) : undefined;
        const evSource = row.source ? safeParse<Record<string, any>>(row.source, {}) : {};
        const conversationName = typeof evSource.conversationName === 'string' ? evSource.conversationName : conversation ? conversationLabel(conversation) : undefined;
        const actorName = typeof evSource.actorName === 'string' ? evSource.actorName : actor ? actorLabel(actor) : undefined;
        return {
          id: String(row.id),
          kind: String(row.kind),
          at: Number(row.at),
          text: String(row.text).slice(0, 500),
          status: String(row.status),
          ...(conversation ? { conversation } : {}),
          ...(conversationName ? { conversationName } : {}),
          ...(actor ? { actor } : {}),
          ...(actorName ? { actorName } : {}),
        };
      });
    }, []);
  }

  /** Polling overview should not reconstruct model usage on every refresh. */
  budget(config: Config | undefined, pricing: PricingConfig, now = Date.now()) {
    const timeZone = config?.timeZone ?? DEFAULT_TIME_ZONE;
    const today = dayStartMs(now, timeZone);
    const limit = config?.limits.modelCallsPerDay ?? null;
    const empty = {
      modelCallsToday: 0, modelCallsPerDayLimit: limit, remainingCalls: limit, currency: pricing.currency,
      apiCostToday: null as number | null, subscriptionEquivalentToday: null as number | null, unpricedCallsToday: 0,
      activeDays: 0, projectedMonthlyCost: null as number | null, projectedMonthlySubscriptionEquivalent: null as number | null,
    };
    return this.read(db => {
      db.exec('BEGIN');
      const modelCallsToday = Number(db.prepare('SELECT count(*) AS n FROM calls WHERE at>=?').get(today)!.n);
      // Trace insertion order, rather than the clock, determines the last update.
      const last = db.prepare(`SELECT max(id) AS id FROM trace WHERE ${modelRequestTraceSql} AND at>=? AND at<?`);
      const history = JSON.stringify([this.databaseId(), timeZone, today, pricing, last.get(today - 8 * 86_400_000, today)!.id]);
      const latest = JSON.stringify([modelCallsToday, last.get(today, now + 1)!.id]);
      if (this.budgetCache?.history !== history || this.budgetCache.latest !== latest) {
        const previous = this.budgetCache?.history === history ? this.budgetCache.costs.projection : undefined;
        this.budgetCache = { history, latest, costs: budgetCosts(db, today, now, timeZone, pricing, previous) };
      }
      const { projection, ...costs } = this.budgetCache.costs;
      return { ...empty, modelCallsToday, remainingCalls: limit === null ? null : Math.max(0, limit - modelCallsToday), ...costs, ...projection };
    }, empty);
  }

  recentErrors(config?: Config, view: 'history' | 'overview' = 'history'): RuntimeError[] {
    return this.read(db => {
      // Read newest first. A successful rerank (even an empty selection) clears only
      // that step. memory_recalled can also come from the fallback.
      const rows = db.prepare(`SELECT at, kind, data FROM trace WHERE id > (SELECT max(id) - 256 FROM trace)
        AND kind IN ('thought_error','runtime_error','review_stopped','review_finished','consolidation_stopped','context_compacted','recall_error',
          'chatgpt_quota_cooldown','chatgpt_unavailable','recall_reranked','search_reranked')
        ORDER BY id DESC`).iterate();
      const recovered = new Set<string>();
      const seen = new Set<string>();
      const errors: RuntimeError[] = [];
      for (const row of rows) {
        const source = String(row.kind);
        if (source === 'recall_reranked') { recovered.add('rerank'); continue; }
        if (source === 'search_reranked') { recovered.add('search_rerank'); continue; }
        if (source === 'review_finished') { recovered.add('review'); continue; }
        if (source === 'context_compacted') {
          // context_summary_completed can also describe a failed request or a review.
          const result = safeParse<{ owner?: string; setAside?: string }>(row.data, {});
          if (result?.owner === 'main' && !result.setAside) recovered.add('compaction');
          continue;
        }
        const data = safeParse<{ reason?: string; message?: string; retryAfter?: number; stage?: string; latencyMs?: number }>(row.data, {});
        if (!data || data.reason === 'task_cancelled') continue;
        const at = Number(row.at);
        let error: RuntimeError;
        if (source === 'chatgpt_quota_cooldown' || source === 'chatgpt_unavailable') {
          const quotaExceeded = source === 'chatgpt_quota_cooldown';
          error = { at, source, target: 'main', billingMode: 'subscription', quotaExceeded, retryAt: data.retryAfter,
            message: quotaExceeded ? 'Subscription quota exhausted.' : 'Subscription unavailable.' };
        } else {
          if (typeof data.message !== 'string') continue;
          const target = source === 'thought_error' ? 'main' : source === 'review_stopped' ? 'review'
            : source === 'consolidation_stopped' ? 'compaction' : source === 'recall_error' ? 'recall' : 'runtime';
          const model = target === 'main' ? config?.model : target === 'review' ? config?.review?.model ?? config?.model
            : target === 'compaction' ? config?.compaction.model ?? config?.model : undefined;
          const stage = target === 'recall' && isRecallStage(data.stage) ? data.stage : undefined;
          if (view === 'overview' && recovered.has(stage ?? target)) continue;
          const latencyMs = stage && typeof data.latencyMs === 'number' && Number.isSafeInteger(data.latencyMs) && data.latencyMs >= 0
            ? data.latencyMs : undefined;
          error = { at, source, target, stage, latencyMs, message: data.message, billingMode: model ? model.apiKeyEnv === CHATGPT ? 'subscription' : 'api' : undefined };
        }
        if (view === 'overview') {
          const key = [source, error.stage, classifyError(error.message)].join('/');
          if (seen.has(key)) continue;
          seen.add(key);
        }
        errors.push(error);
        if (errors.length === 5) break;
      }
      return errors;
    }, []);
  }

  /** Extended model usage analytics: 24h/7d/30d windows, daily/hourly series, purpose breakdown, cache-hit health, top requests, and optional cost estimates. */
  modelUsage(now = Date.now(), options: { window?: AnalyticsWindow; pricing?: PricingConfig } = {}): ModelUsageReport {
    const window: AnalyticsWindow = options.window === '7d' || options.window === '30d' ? options.window : '24h';
    const pricing = options.pricing;
    return this.read(db => {
      const spanMs = window === '30d' ? 30 * 86_400_000 : window === '7d' ? 7 * 86_400_000 : 86_400_000;
      const since = now - spanMs;

      // Build continuous time-series buckets for the requested window.
      const buckets = new Map<string, UsageSeriesPoint>();
      const bucketOrder: string[] = [];
      if (window === '24h') {
        const startHour = new Date(since);
        startHour.setMinutes(0, 0, 0);
        for (let t = startHour.getTime(); t <= now; t += 3_600_000) {
          const key = hourKey(t);
          if (buckets.has(key)) continue;
          bucketOrder.push(key);
          buckets.set(key, {
            bucket: key,
            label: `${String(new Date(t).getHours()).padStart(2, '0')}:00`,
            startAt: t,
            endAt: t + 3_600_000,
            calls: 0, errors: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cacheHitRate: null, estimatedCost: null,
          });
        }
      } else {
        const days = window === '30d' ? 30 : 7;
        const today = new Date(now);
        today.setHours(0, 0, 0, 0);
        for (let i = days - 1; i >= 0; i--) {
          const d = new Date(today.getTime() - i * 86_400_000);
          const key = dayKey(d.getTime());
          bucketOrder.push(key);
          buckets.set(key, {
            bucket: key,
            label: `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
            startAt: d.getTime(),
            endAt: d.getTime() + 86_400_000,
            calls: 0, errors: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cacheHitRate: null, estimatedCost: null,
          });
        }
      }

      const groups = new Map<string, AnalyticsUsageGroup>();
      const purposeMap = new Map<'thought' | 'review' | 'compaction', PurposeBreakdown>();
      for (const p of ['thought', 'review', 'compaction'] as const) {
        purposeMap.set(p, {
          purpose: p, calls: 0, measuredCalls: 0, errors: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
          reasoning: null, totalTokens: 0, cacheHitRate: null, estimatedCost: null,
        });
      }

      const totals = {
        calls: 0, measuredCalls: 0, success: 0, errors: 0, aborted: 0, unfinished: 0, unknownUsage: 0,
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: null as number | null, totalTokens: 0,
        cacheHitRate: null as number | null, estimatedCost: null as number | null,
      };
      let total = 0;
      let unclassified = 0;
      let coveredCalls = 0;
      let unpricedCalls = 0;
      let totalCost = 0;
      const topCandidates: TopUsageRequest[] = [];

      for (const { callId, callAt, item, startedAt } of modelCalls(db, since, now)) {
        total++;
        if (!item) { unclassified++; continue; }

        const owner = String(item.owner ?? 'main');
        const rawPurpose = String(item.purpose ?? 'thought');
        const provider = String(item.provider ?? 'unknown');
        const model = String(item.model ?? 'unknown');
        const api = String(item.api ?? '');
        const normPurpose = normalizePurpose(owner, rawPurpose);
        const status = typeof item.status === 'string' ? item.status : 'unfinished';

        const billing = item.billingMode === 'subscription' ? { billingMode: 'subscription' as const } : {};
        const key = JSON.stringify([owner, rawPurpose, provider, model, api, billing.billingMode]);
        let group = groups.get(key);
        if (!group) {
          group = {
            ...billing, owner, purpose: rawPurpose, provider, model, api,
            calls: 0, success: 0, errors: 0, aborted: 0, unfinished: 0, unknownUsage: 0,
            measuredCalls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: null,
            cacheHitRate: null, estimatedCost: null,
          };
          groups.set(key, group);
        }

        const pBucket = purposeMap.get(normPurpose)!;
        const bKey = window === '24h' ? hourKey(callAt) : dayKey(callAt);
        const seriesBucket = buckets.get(bKey);

        group.calls++;
        pBucket.calls++;
        totals.calls++;
        if (seriesBucket) seriesBucket.calls++;

        if (status === 'success') { group.success++; totals.success++; }
        else if (status === 'error') { group.errors++; pBucket.errors++; totals.errors++; if (seriesBucket) seriesBucket.errors++; }
        else if (status === 'aborted') { group.aborted++; totals.aborted++; }
        else { group.unfinished++; totals.unfinished++; }

        const usage = item.usage;
        if (!measured(usage)) {
          group.unknownUsage++;
          totals.unknownUsage++;
          continue;
        }

        const input = Number(usage.input);
        const output = Number(usage.output);
        const cacheRead = Number(usage.cacheRead);
        const cacheWrite = Number(usage.cacheWrite);
        const reasoning = Number.isFinite(usage.reasoning) && usage.reasoning >= 0 ? Number(usage.reasoning) : null;
        const reqTotal = input + output + cacheRead + cacheWrite;

        group.measuredCalls++;
        group.input += input; group.output += output; group.cacheRead += cacheRead; group.cacheWrite += cacheWrite;
        if (reasoning !== null) group.reasoning = (group.reasoning ?? 0) + reasoning;

        pBucket.measuredCalls++;
        pBucket.input += input; pBucket.output += output; pBucket.cacheRead += cacheRead; pBucket.cacheWrite += cacheWrite;
        pBucket.totalTokens += reqTotal;
        if (reasoning !== null) pBucket.reasoning = (pBucket.reasoning ?? 0) + reasoning;

        totals.measuredCalls++;
        totals.input += input; totals.output += output; totals.cacheRead += cacheRead; totals.cacheWrite += cacheWrite;
        totals.totalTokens += reqTotal;
        if (reasoning !== null) totals.reasoning = (totals.reasoning ?? 0) + reasoning;

        const reqCost = requestCost(item, pricing);
        if (reqCost !== null) {
          coveredCalls++;
          totalCost += reqCost;
          group.estimatedCost = roundUsageCost((group.estimatedCost ?? 0) + reqCost);
          pBucket.estimatedCost = roundUsageCost((pBucket.estimatedCost ?? 0) + reqCost);
          if (seriesBucket) seriesBucket.estimatedCost = roundUsageCost((seriesBucket.estimatedCost ?? 0) + reqCost);
        } else {
          unpricedCalls++;
        }

        if (seriesBucket) {
          seriesBucket.input += input;
          seriesBucket.output += output;
          seriesBucket.cacheRead += cacheRead;
          seriesBucket.cacheWrite += cacheWrite;
          seriesBucket.totalTokens += reqTotal;
        }

        const finishedAt = Number.isFinite(item.finishedAt) ? Number(item.finishedAt) : undefined;
        const durationMs = startedAt !== undefined && finishedAt !== undefined && finishedAt >= startedAt ? finishedAt - startedAt : null;

        topCandidates.push({
          ...billing,
          callId,
          at: callAt,
          owner,
          purpose: normPurpose,
          provider,
          model,
          api,
          status,
          input,
          output,
          cacheRead,
          cacheWrite,
          reasoning,
          totalTokens: reqTotal,
          cacheHitRate: cacheRate(input, cacheRead, cacheWrite),
          estimatedCost: reqCost,
          durationMs,
        });
      }

      const modelGroups = [...groups.values()].map(g => ({
        ...g,
        cacheHitRate: cacheRate(g.input, g.cacheRead, g.cacheWrite),
      })).sort((a, b) => (b.estimatedCost ?? -1) - (a.estimatedCost ?? -1) || (b.input + b.cacheRead + b.cacheWrite + b.output) - (a.input + a.cacheRead + a.cacheWrite + a.output));

      // Keep `groups` strictly backwards-compatible with UsageGroup (no extra fields).
      const groupList: UsageGroup[] = modelGroups.map(({ cacheHitRate: _c, estimatedCost: _e, ...base }) => base);

      const byPurpose = [...purposeMap.values()].map(p => ({
        ...p,
        cacheHitRate: cacheRate(p.input, p.cacheRead, p.cacheWrite),
      }));

      const series = bucketOrder.map(key => {
        const point = buckets.get(key)!;
        return { ...point, cacheHitRate: cacheRate(point.input, point.cacheRead, point.cacheWrite) };
      });

      const topRequests = topCandidates
        .sort((a, b) => (b.estimatedCost ?? -1) - (a.estimatedCost ?? -1) || b.totalTokens - a.totalTokens)
        .slice(0, 15);

      totals.cacheHitRate = cacheRate(totals.input, totals.cacheRead, totals.cacheWrite);
      const roundedTotalCost = coveredCalls > 0 ? roundUsageCost(totalCost) : null;
      totals.estimatedCost = roundedTotalCost;

      // Evaluate cache-hit rate stability / drop warnings across active buckets.
      const activeBuckets = series.filter(b => b.input + b.cacheRead + b.cacheWrite > 0);
      let baselineRate: number | null = null;
      let recentRate: number | null = null;
      let delta: number | null = null;
      let dropWarning = false;
      let reason: 'drop' | 'low' | null = null;

      if (activeBuckets.length >= 2) {
        const split = Math.floor(activeBuckets.length / 2);
        const early = activeBuckets.slice(0, split);
        const late = activeBuckets.slice(split);
        const sumRate = (list: UsageSeriesPoint[]) => cacheRate(
          list.reduce((s, p) => s + p.input, 0),
          list.reduce((s, p) => s + p.cacheRead, 0),
          list.reduce((s, p) => s + p.cacheWrite, 0),
        );
        baselineRate = sumRate(early);
        recentRate = sumRate(late);
        if (baselineRate !== null && recentRate !== null) {
          delta = Math.round((recentRate - baselineRate) * 10_000) / 10_000;
          if (totals.measuredCalls >= 4 && baselineRate >= 0.35 && delta <= -0.15) {
            dropWarning = true;
            reason = 'drop';
          }
        }
      }
      if (!dropWarning && totals.measuredCalls >= 4 && totals.cacheHitRate !== null && totals.cacheHitRate < 0.25 && (totals.input + totals.cacheRead + totals.cacheWrite) >= 20_000) {
        dropWarning = true;
        reason = 'low';
      }

      return {
        window,
        since,
        until: now,
        total,
        unclassified,
        currency: pricing?.currency ?? 'USD',
        cost: coveredCalls > 0 ? { total: roundedTotalCost!, currency: pricing?.currency ?? 'USD', coveredCalls, unpricedCalls } : null,
        totals,
        groups: groupList,
        modelGroups,
        byPurpose,
        series,
        topRequests,
        cacheHealth: { overallRate: totals.cacheHitRate, recentRate, baselineRate, delta, dropWarning, reason },
      };
    }, emptyUsageReport(now, window, pricing));
  }

  listUnknownActions(query: UnknownActionQuery = {}, secrets?: readonly string[]) {
    return this.read(db => {
      // A concurrent resolution must not change the count between the two SELECTs.
      db.exec('BEGIN');
      try { return readUnknownActions(db, query, secrets); } finally { db.exec('COMMIT'); }
    }, { items: [], total: 0, ...actionPageBounds(query.limit, query.offset) });
  }

  actionDetail(id: string, secrets?: readonly string[]) {
    return this.read(db => {
      // The receipt, triggers and audit must come from the same read snapshot.
      db.exec('BEGIN');
      try { return readActionDetail(db, id, secrets); } finally { db.exec('COMMIT'); }
    }, undefined);
  }

  /** Read-only health inspection of life.sqlite: DB size, scopeCaps, unknown actions, unindexed/rejected embeddings, 0-recall aging experiences, pending backlog. */
  health(config?: Config, now = Date.now(), secrets?: readonly string[]): HealthReport {
    using guard = databaseGuard(this.path);
    const scopeLimit = config?.development.scopeChars ?? 2000;
    const embeddingEnabled = Boolean(config?.embedding.enabled);
    const embeddingModel = config?.embedding.model || null;
    const bytes = fileSize(this.path);
    const walBytes = fileSize(`${this.path}-wal`);
    const shmBytes = fileSize(`${this.path}-shm`);
    const dbMeta = { exists: existsSync(this.path), path: this.path, bytes, walBytes, shmBytes, totalBytes: bytes + walBytes + shmBytes };

    const empty: HealthReport = {
      status: 'ok',
      ...subscription(config?.model?.apiKeyEnv), checkedAt: now,
      db: dbMeta,
      pendingEvents: { pending: 0, processing: 0, oldestPendingAt: null, oldestPendingAgeMs: null },
      scopeUsage: { limit: scopeLimit, totalScopes: 0, nearCapCount: 0, criticalCount: 0, scopes: [] },
      unknownActions: { count: 0, items: [] },
      embeddingIndex: { enabled: embeddingEnabled, model: embeddingModel, recallableTotal: 0, indexedCount: 0, unindexedCount: 0, unindexedSamples: [], rejectedMemories: [], recentRecallErrors: 0 },
      agingExperiences: { thresholdDays: 14, zeroRecallTotal: 0, agingZeroRecallCount: 0, samples: [] },
      memorySummary: { activeTotal: 0, historicalTotal: 0, byKind: {} },
    };

    return this.read(db => {
      // 1. Pending event backlog
      const pendingRow = db.prepare(`SELECT count(*) AS n, min(coalesce(received_at, at)) AS oldest FROM events WHERE status='pending' AND NOT ${transportEventSql}`).get();
      const processingRow = db.prepare("SELECT count(*) AS n FROM events WHERE status='processing'").get();
      const pendingCount = Number(pendingRow?.n ?? 0);
      const processingCount = Number(processingRow?.n ?? 0);
      const oldestPendingAt = pendingCount > 0 && pendingRow?.oldest != null ? Number(pendingRow.oldest) : null;
      const oldestPendingAgeMs = oldestPendingAt !== null ? Math.max(0, now - oldestPendingAt) : null;

      // 2. Scopes approaching scopeChars cap
      const devRows = db.prepare(`SELECT scope, kind, content FROM memories WHERE active=1 AND kind IN (${developmentKinds.map(() => '?').join(',')}) AND scope IS NOT NULL`).all(...developmentKinds);
      const bucketMap = new Map<string, { scope: string; kind: string; charsUsed: number; entryCount: number }>();
      for (const row of devRows) {
        const scope = String(row.scope);
        const kind = String(row.kind);
        const key = `${kind}\0${scope}`;
        const cur = bucketMap.get(key) ?? { scope, kind, charsUsed: 0, entryCount: 0 };
        cur.charsUsed += CHAR_COUNT(String(row.content));
        cur.entryCount++;
        bucketMap.set(key, cur);
      }
      const scopes = [...bucketMap.values()].map(item => {
        const ratio = scopeLimit > 0 ? Math.round((item.charsUsed / scopeLimit) * 1000) / 1000 : 0;
        const status: 'ok' | 'warn' | 'bad' = ratio >= 0.9 ? 'bad' : ratio >= 0.75 ? 'warn' : 'ok';
        const scopeName = readScopeName(db, item.scope);
        return { ...item, ...(scopeName ? { scopeName } : {}), limit: scopeLimit, ratio, status };
      }).sort((a, b) => b.ratio - a.ratio || b.charsUsed - a.charsUsed);
      const nearCapCount = scopes.filter(s => s.ratio >= 0.75).length;
      const criticalCount = scopes.filter(s => s.ratio >= 0.9).length;

      // 3. Unresolved unknown actions (ADR-0008)
      const { total: unknownCount, items: unknownItems } = readUnknownActions(db, { limit: 30 }, secrets);

      // 4. Unindexed & rejected memories
      const recallableRows = db.prepare(`SELECT id, kind, title, created_at FROM memories WHERE active=1 AND kind NOT IN (${developmentKinds.map(() => '?').join(',')}) ORDER BY created_at DESC`).all(...developmentKinds);
      const indexedSet = new Set(
        (embeddingModel
          ? db.prepare('SELECT DISTINCT memory_id FROM memory_vectors WHERE model=?').all(embeddingModel)
          : db.prepare('SELECT DISTINCT memory_id FROM memory_vectors').all()
        ).map(row => String(row.memory_id)),
      );
      const unindexed = recallableRows.filter(row => !indexedSet.has(String(row.id)));
      const unindexedSamples = unindexed.slice(0, 20).map(row => ({
        id: String(row.id), kind: String(row.kind), title: String(row.title), createdAt: Number(row.created_at),
      }));

      const recallErrorRows = db.prepare("SELECT at, data FROM trace WHERE kind='recall_error' ORDER BY id DESC LIMIT 200").all();
      const sevenDaysAgo = now - 7 * 86_400_000;
      let recentRecallErrors = 0;
      const rejectedById = new Map<string, { memoryId: string; message: string; at: number }>();
      for (const row of recallErrorRows) {
        const at = Number(row.at);
        if (at >= sevenDaysAgo) recentRecallErrors++;
        const data = safeParse<Record<string, any>>(row.data, {});
        if (data.stage === 'memory' && typeof data.memoryId === 'string' && !rejectedById.has(data.memoryId)) {
          rejectedById.set(data.memoryId, { memoryId: data.memoryId, message: String(data.message ?? 'Rejected during embedding').slice(0, 240), at });
        }
      }
      const rejectedMemories: HealthReport['embeddingIndex']['rejectedMemories'] = [];
      const rejected = db.prepare('SELECT title, kind FROM memories WHERE id=? AND active=1');
      for (const entry of rejectedById.values()) {
        if (indexedSet.has(entry.memoryId)) continue;
        const mem = rejected.get(entry.memoryId);
        if (!mem) continue;
        rejectedMemories.push({ ...entry, title: String(mem.title), kind: String(mem.kind), active: true });
        if (rejectedMemories.length === 20) break;
      }

      // 5. 0-recall aging experiences
      const thresholdDays = 14;
      const agingCutoff = now - thresholdDays * 86_400_000;
      const zeroRecallRows = db.prepare(`
        SELECT m.id, m.title, m.importance, m.created_at, m.fictional
        FROM memories m
        LEFT JOIN memory_recalls r ON r.memory_id = m.id
        WHERE m.active = 1 AND m.kind = 'experience'
          AND (r.memory_id IS NULL OR (r.spontaneous + r.deliberate) = 0)
        ORDER BY m.created_at ASC
      `).all();
      const agingRows = zeroRecallRows.filter(row => Number(row.created_at) <= agingCutoff);
      const agingSamples = agingRows.slice(0, 20).map(row => ({
        id: String(row.id),
        title: String(row.title),
        importance: Number(row.importance),
        createdAt: Number(row.created_at),
        ageDays: Math.max(1, Math.floor((now - Number(row.created_at)) / 86_400_000)),
        fictional: Boolean(row.fictional),
      }));

      // 6. Memory summary
      const byKind = readMemoryCounts(db);
      const activeTotal = Object.values(byKind).reduce((a, b) => a + b, 0);
      const historicalTotal = Number(db.prepare('SELECT count(*) AS n FROM memories WHERE active=0').get()?.n ?? 0);

      let status: 'ok' | 'warn' | 'bad' = 'ok';
      if (unknownCount > 0 || criticalCount > 0 || (oldestPendingAgeMs !== null && oldestPendingAgeMs > 3_600_000)) {
        status = 'bad';
      } else if (
        nearCapCount > 0
        || rejectedMemories.some(r => r.active !== false)
        || (embeddingEnabled && unindexed.length > 0)
        || pendingCount > 20
        || agingRows.length > 25
      ) {
        status = 'warn';
      }

      return {
        status,
        ...subscription(config?.model?.apiKeyEnv), checkedAt: now,
        db: dbMeta,
        pendingEvents: { pending: pendingCount, processing: processingCount, oldestPendingAt, oldestPendingAgeMs },
        scopeUsage: { limit: scopeLimit, totalScopes: scopes.length, nearCapCount, criticalCount, scopes: scopes.slice(0, 40) },
        unknownActions: { count: unknownCount, items: unknownItems },
        embeddingIndex: {
          enabled: embeddingEnabled,
          model: embeddingModel,
          recallableTotal: recallableRows.length,
          indexedCount: recallableRows.length - unindexed.length,
          unindexedCount: unindexed.length,
          unindexedSamples,
          rejectedMemories,
          recentRecallErrors,
        },
        agingExperiences: {
          thresholdDays,
          zeroRecallTotal: zeroRecallRows.length,
          agingZeroRecallCount: agingRows.length,
          samples: agingSamples,
        },
        memorySummary: { activeTotal, historicalTotal, byKind },
      };
    }, empty);
  }

  trace(limit: number) { return this.read(db => readTraceRows(db, limit), []); }
}

export { isDevelopment };

type Calendar = (at: number) => string;
type DayRange = { start: number; end: number };
type Visit = (at: number, kind: ChronicleTimelineItem['kind'], item: () => ChronicleTimelineItem | undefined) => void;

function calendar(timeZone: string): Calendar {
  const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return at => formatter.format(at).padStart(10, '0');
}

/** Search the actual civil boundaries, including 23/25-hour days and zones which skip midnight. */
function chronicleRange(day: string, date: Calendar): DayRange {
  const utc = Date.parse(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 10) !== day) {
    throw new Error('Invalid chronicle date. Use YYYY-MM-DD.');
  }
  const boundary = (after: boolean) => {
    let low = utc - 86_400_000, high = utc + 2 * 86_400_000;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const key = date(mid);
      if (key < day || (after && key === day)) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  const start = boundary(false), end = boundary(true);
  if (start >= end) throw new Error('This date does not exist in the configured time zone.');
  return { start, end };
}

function safeExternalUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return;
  try {
    const url = new URL(value);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url.href;
  } catch { /* An App observation need not have a link. */ }
}

function onlineEntry(kind: string, text: string, payload: Record<string, any>) {
  const [, instance, ...parts] = kind.split(':');
  const operation = parts.join(':');
  // App calls record the result, whereas published observations put their metadata under data.
  // Never expose a JSON dump, workspace contents, media bytes or a tool's private parameters.
  const data = payload.result ?? payload.data ?? payload;
  const item = legacyActivityItem(data);
  const url = safeExternalUrl(item.url ?? item.link ?? data.url ?? data.link);
  const label = [payload.activity?.title, item.title, item.name, data.title, data.query, data.path, payload.title,
    !/^\s*[\[{]/.test(text) && !payload.result && !payload.data ? text : undefined]
    .find((value): value is string => typeof value === 'string' && Boolean(value.trim()));
  const title = label?.trim().replace(/\s+/g, ' ').slice(0, 240) || (url ? new URL(url).hostname : operation);
  const outcome = data.outcome ?? data.status;
  return { platform: instance!, operation, title, ...(url ? { url } : {}),
    ...(['failed', 'unknown', 'pending'].includes(outcome) ? { outcome: String(outcome) } : {}) };
}

// Work back through cited memories (including revisions) to external events, just as MemoryStore
// does when admitting a habit. Neither a program wake nor the Agent's own words are evidence.
function evidenceReader(db: DatabaseSync) {
  const evidence = db.prepare(`WITH RECURSIVE reach(id) AS (
    SELECT source_id FROM sources WHERE owner_id=?
    UNION SELECT source_id FROM sources JOIN reach ON owner_id=reach.id WHERE owner_id LIKE 'm:%'
  ) SELECT id, kind, at, text, source, payload FROM events
    WHERE id IN (SELECT id FROM reach) AND kind NOT IN (${[...programEvents].map(() => '?').join(',')})
    AND coalesce(json_extract(source,'$.own'),0)=0 AND coalesce(json_extract(payload,'$.origin'),'')!='self'
    ORDER BY at DESC,rowid DESC LIMIT 6`);
  return (memoryId: string): DiaryEntry['sourcePreviews'] => evidence.all(memoryId, ...programEvents).map(row => {
    const source = safeParse<Record<string, string>>(row.source, {}) ?? {};
    const kind = String(row.kind);
    const text = kind.startsWith('app:')
      ? onlineEntry(kind, String(row.text), safeParse(row.payload, {})).title
      : String(row.text).slice(0, 220);
    return { id: String(row.id), kind, at: Number(row.at), text,
      ...(source.actorName ? { actorName: source.actorName } : {}),
      ...(source.conversationName ? { conversationName: source.conversationName } : {}) };
  });
}

/** Share the selection and grouping rules with the date index. The index never builds cards or reads evidence. */
function visitChronicle(db: DatabaseSync, directory: string, date: Calendar, archive: ChronicleArchive | undefined, options: ChronicleOptions, visit: Visit, window: DayRange | ReturnType<typeof visitEventDays>) {
  const range = 'start' in window ? window : undefined;
  const index = 'backlogs' in window ? window : undefined;
  const bounds = range ? [range.start, range.end] : [];
  const within = (column: string) => range ? `${column} >= ? AND ${column} < ?` : '1';
  const includeFiction = options.includeFiction !== false;
  const includeSocial = options.includeSocial !== false;
  const history = archive && lifeHistory(db, archive, range);
  const oldest = index?.oldest;
  visitRest(db, history, includeSocial, date, visit, window);
  const active = history ? visitPursuits(db, history, includeFiction, visit, range) : [];
  if (range) visitEvents(db, history?.activity ?? new Map(), includeSocial, visit, range);

  const library = new DrawingLibrary(db, readSetting<string>(db, 'galleryDirectory') ?? directory);
  if (library.exists()) {
    for (const row of db.prepare(`SELECT id,json_extract(data,'$.createdAt') AS at FROM gallery_drawings
      WHERE json_extract(data,'$.deletedAt') IS NULL AND ${within("json_extract(data,'$.createdAt')")}`).iterate(...bounds)) {
      const at = Number(row.at), id = String(row.id);
      if (!drawingIdPattern.test(id) || !Number.isFinite(at)) continue;
      visit(at, 'drawing', () => {
        const work = library.get(id);
        if (!work || work.deletedAt != null || work.id !== id) return;
        return { id, at, kind: 'drawing', title: work.title, description: work.description, tags: work.tags, fictional: false,
          available: library.available(work), thumbnailUrl: `/api/gallery/${encodeURIComponent(id)}/image?thumbnail=true` };
      });
    }
  }

  const evidence = range ? evidenceReader(db) : undefined;
  const columns = range ? ',m.title,m.content,m.supersedes' : '';
  // A retirement log alone can survive forgetting. Always join it back to a still-existing memory.
  for (const row of db.prepare(`SELECT m.id,m.kind,m.fictional,m.created_at AS at,0 AS retired${columns}
      FROM memories m WHERE m.kind IN ('note','fiction','habit','practice','impression') AND ${within('m.created_at')}
    UNION ALL SELECT m.id,m.kind,m.fictional,t.at,1${columns}
      FROM trace t JOIN memories m ON m.id=json_extract(t.data,'$.id')
      WHERE t.kind='memory_retired' AND m.kind IN ('habit','practice','impression')
      AND ${oldest !== undefined ? 't.at>=?' : within('t.at')}`).iterate(...bounds, ...(oldest !== undefined ? [oldest] : bounds))) {
    const fictional = Boolean(row.fictional) || row.kind === 'fiction';
    if (!includeFiction && fictional) continue;
    const at = Number(row.at), memoryId = String(row.id), kind = String(row.kind);
    const base = () => ({ id: memoryId, memoryId, at, fictional, title: String(row.title), content: String(row.content) });
    if (isDevelopment(kind)) {
      visit(at, 'growth', () => {
        const supersedes = !row.retired && row.supersedes ? String(row.supersedes) : undefined;
        const previous = supersedes ? db.prepare('SELECT content FROM memories WHERE id=?').get(supersedes)?.content : undefined;
        return { ...base(), id: row.retired ? `retired:${memoryId}` : memoryId, kind: 'growth', memoryKind: kind,
          change: row.retired ? 'retired' : supersedes ? 'revised' : 'created', supersedes,
          ...(previous ? { previous: String(previous) } : {}), sourcePreviews: evidence!(memoryId) };
      });
    } else {
      visit(at, 'diary', () => ({ ...base(), kind: 'diary' }));
    }
  }
  return active;
}

// Seek the three visible states via events_pending(status, at). Quarantined and dismissed events stay out of the chronicle.
const chronicleEventRange = "status IN ('pending','processing','processed') AND at>=? AND at<?";

// A single status IN (...) can still sort the entire history. Each equality
// lets SQLite merge one time-ordered stream from events_pending(status, at).
function eventStreams(select: (where: string) => string) {
  return ['pending', 'processing', 'processed'].map(status => select(`status='${status}'`)).join(' UNION ALL ');
}

const chronicleActions = `conversation IS NOT NULL AND status IN ('success','pending','unknown')
  AND coalesce(json_extract(result,'$.redacted'),0)=0`;
const socialWindowMs = 15 * 60_000;

function chronicleEvents(social: boolean) {
  const incoming = `conversation_ref IS NOT NULL AND (kind='message' OR kind LIKE 'notice:%' OR kind LIKE 'request:%')
    AND ${nonEphemeralEventSql} AND NOT ${transportEventSql} AND coalesce(json_extract(source,'$.own'),0)=0`;
  return `(kind='wake' AND json_extract(payload,'$.wakeKind')='life')
    OR (kind GLOB 'app:*:*' AND NOT (kind GLOB 'app:*:drawing' AND
      (kind IN ('app:drawing:drawing','app:gallery:drawing') OR coalesce(json_extract(payload,'$.app'),'') IN ('drawing','gallery'))))
    ${social ? `OR (${incoming})` : ''}`;
}

type BacklogRows = Record<string, SQLOutputValue>[];

/** Seek over gaps using only the time indexes. Within each span of complete
 * civil days read forwards, in the usual insertion order, including backlogs
 * so the picker never has to walk the same event pages a second time. */
function visitEventDays(db: DatabaseSync, date: Calendar, remaining: number, count: (day: string, kind: ChronicleTimelineItem['kind']) => void) {
  const latest = db.prepare(`${eventStreams(where => `SELECT at FROM events WHERE ${where} AND at<:end`)}
    UNION ALL SELECT created_at FROM actions WHERE created_at<:end ORDER BY at DESC LIMIT 1`);
  const events = eventStreams(where => `SELECT at,conversation_ref AS chat,kind,
      CASE WHEN kind='rest_backlog' THEN payload END AS payload FROM events
    WHERE ${where} AND at>=:start AND at<:end AND
      ((conversation_ref IS NULL AND kind='rest_backlog') OR ${chronicleEvents(true)})`);
  const rows = db.prepare(`${events} UNION ALL SELECT created_at,conversation,'social',NULL FROM actions
    WHERE created_at>=:start AND created_at<:end AND ${chronicleActions} ORDER BY at`);
  const backlogs: BacklogRows = [];
  let end = Number.MAX_SAFE_INTEGER;
  while (remaining > 0) {
    const last = latest.get({ end });
    if (!last) return { backlogs, oldest: undefined };
    // The span is just a batching hint. Only actual qualifying days count,
    // including through DST, gaps, and days containing only filtered rows.
    const start = chronicleRange(date(Number(last.at) - (Math.min(remaining, 365) - 1) * 86_400_000), date).start;
    const windows = new Map<string, number>();
    let day = '', through = -Infinity;
    for (const row of rows.iterate({ start, end })) {
      const at = Number(row.at), kind = String(row.kind);
      if (at >= through) {
        day = date(at);
        through = chronicleRange(day, date).end;
        windows.clear();
        remaining--;
      }
      if (kind === 'rest_backlog') backlogs.push(row);
      else if (kind === 'wake' || kind.startsWith('app:')) count(day, kind === 'wake' ? 'life_wake' : 'online');
      else {
        const chat = String(row.chat);
        if (at - (windows.get(chat) ?? -Infinity) < socialWindowMs) continue;
        windows.set(chat, at);
        count(day, 'social');
      }
    }
    end = start;
  }
  return { backlogs, oldest: end };
}

function visitEvents(db: DatabaseSync, activity: Map<string, string>, social: boolean, visit: Visit, range: DayRange) {
  const ledger = receiptReader(db);
  const bounds = [range.start, range.end];
  // A capability can record its caller's operation instead of the underlying send. Project only
  // delivery evidence, never the receipt payload. A bare "ok" also occurs on reactions.
  const receipt = `(coalesce(nullif(json_extract(result,'$.message_id'),''),nullif(json_extract(result,'$.messageId'),'')) IS NOT NULL
    OR (json_extract(result,'$.ok')=1 AND json_extract(result,'$.conversation')=conversation))`;
  const outgoing = `UNION ALL SELECT id,created_at,conversation,kind,status,${receipt} FROM actions
      WHERE ${chronicleActions} AND created_at>=? AND created_at<?`;
  const rows = db.prepare(`SELECT id,at,conversation_ref AS chat,kind,NULL AS outcome,0 AS receipt FROM events
    WHERE ${chronicleEventRange} AND (${chronicleEvents(social)}) ${social ? outgoing : ''} ORDER BY at,id`)
    .iterate(...bounds, ...(social ? bounds : []));
  const detail = db.prepare('SELECT text,payload FROM events WHERE id=?');
  const windows = new Map<string, Extract<ChronicleTimelineItem, { kind: 'social' }>>();
  const names = new Map<string, string>();
  for (const row of rows) {
    const at = Number(row.at), id = String(row.id), kind = String(row.kind);
    if (!row.outcome && (kind === 'wake' || kind.startsWith('app:'))) {
      visit(at, kind === 'wake' ? 'life_wake' : 'online', () => {
        const event = detail.get(id)!;
        const payload = safeParse<Record<string, any>>(event.payload, {}) ?? {};
        const text = String(event.text);
        if (kind === 'wake') {
          const title = text.replace(/^Activity due \(decide whether it is still appropriate now\):\s*/, '');
          const opening = Object.values<string>(OPENING_LIFE_WAKES).includes(title);
          return { id, at, kind: 'life_wake', title: opening ? '' : title, fictional: false, freeTime: payload.freeTime === true, ...(opening && { opening }), activity: activity.get(id) };
        }
        return { id, at, kind: 'online', fictional: false, ...onlineEntry(kind, text, payload) };
      });
      continue;
    }
    const conversation = String(row.chat);
    let window = windows.get(conversation);
    if (!window || at - window.at >= socialWindowMs) {
      if (!names.has(conversation)) names.set(conversation, readConversationName(db, conversation) ?? conversation);
      window = { kind: 'social', id: `chat:${row.id}`, at, endAt: at, title: names.get(conversation) ?? '', fictional: false,
        conversation, messages: 0, notices: 0, repliesSent: 0, otherActions: 0, unconfirmed: 0 };
      windows.set(conversation, window);
      visit(at, 'social', () => window!);
    }
    window.endAt = at;
    if (!row.outcome) {
      if (row.kind === 'message') window.messages++;
      else window.notices++;
    } else if (row.outcome !== 'success') window.unconfirmed++;
    else {
      const message = ledger.metadata(id);
      if (message) {
        if (message.effect === 'send') window.repliesSent++;
        else window.otherActions++;
        continue;
      }
      const operation = kind.split(/__|[.:]/).at(-1)!.replace(/_/g, '');
      const send = /^(reply|createMessage|share|send((?:.+)?(?:msg|message)|media(?:group)?|text|link|photo|image|video|voice|audio|file|document|sticker|animation)?)$/i;
      if (send.test(operation) || /(?:^|:)messaging\.send\w+$/i.test(kind)
        || (row.receipt && !/reaction|^(?:edit|delete|pin|unpin|react)/i.test(operation))) window.repliesSent++;
      else window.otherActions++;
    }
  }
}

function archiveSources(db: DatabaseSync, range?: DayRange) {
  const hasPlans = db.prepare('SELECT 1 FROM wakes WHERE rest=1 LIMIT 1').get();
  // The saved current version is enough if the last update predates the day.
  // Rest plans, in contrast, may have been explicitly closed long after their due date.
  const hasPursuits = range
    ? db.prepare('SELECT 1 FROM pursuits WHERE started_at<? AND updated_at>=? LIMIT 1').get(range.end, range.start)
    : db.prepare('SELECT 1 FROM pursuits LIMIT 1').get();
  const hasWake = range && db.prepare("SELECT 1 FROM events WHERE kind='wake' AND at>=? AND at<? AND json_extract(payload,'$.wakeKind')='life' LIMIT 1").get(range.start, range.end);
  return { needed: hasPlans || hasPursuits || hasWake, hasWake };
}

/** Wakes keep only their due date and pursuits keep only their latest revision. When present,
 * use successful archived tool results for the missing timestamps, never a proposed tool call.
 * A forget clears context_records. Each result is also matched back to a surviving row below. */
function lifeHistory(db: DatabaseSync, archive: ChronicleArchive, range?: DayRange) {
  const unrelatedMedia = archive.ids;
  const scheduled = new Map<string, number>(), finished = new Map<string, number>();
  const activity = new Map<string, string>();
  const updates = new Map<string, Map<number, { title: string; progress: string }>>();
  const { needed, hasWake } = archiveSources(db, range);
  if (!needed) return { scheduled, finished, activity, updates };
  const finishedCalls = new Map<string, number>();
  const wake = db.prepare(`SELECT id,at FROM events WHERE id IN
    (SELECT value FROM json_each((SELECT source_ids FROM context_records WHERE rowid=?)))
    AND kind='wake' AND json_extract(payload,'$.wakeKind')='life' AND at<=? ORDER BY at DESC LIMIT 1`);
  const current = readSetting(db, 'activity', '');
  if (current && range) {
    const source = db.prepare(`SELECT e.id FROM sources s JOIN events e ON e.id=s.source_id WHERE s.owner_id='state:activity'
      AND e.kind='wake' AND json_extract(e.payload,'$.wakeKind')='life' ORDER BY e.at DESC LIMIT 1`).get();
    if (source) activity.set(String(source.id), current);
  }
  // octet_length reads SQLite's record header without fetching the overflow pages.
  // For large legacy records inspect only a short prefix in JS. If it cannot prove
  // the role/tool is irrelevant, use the exact same predicate as for small records.
  const large = 'octet_length(message)>65536';
  // Classify for *all* dates and filters, including set_activity on days with no wakes.
  // Only negative, content-addressed classifications can be reused. Each subsequent
  // snapshot enumerates the primary-key index and reloads all other rows by rowid.
  // A newly inserted, deleted, re-numbered or re-attributed row is therefore visible.
  const relevant = `(json_extract(message,'$.role')='toolResult' AND json_extract(message,'$.toolName') IN
      ('schedule_activity','finish_activity','update_pursuit','set_activity')
      AND json_extract(message,'$.isError')=0)
      OR (json_extract(message,'$.role')='assistant' AND instr(message,'"finish_activity"'))`;
  const pending: number[] = [];
  if (archive.excluded) {
    for (const row of db.prepare('SELECT rowid,id FROM context_records ORDER BY id').iterate()) {
      const id = String(row.id);
      if (archive.excluded.has(id) || unrelatedMedia.has(id) || (!hasWake && archive.activities.has(id))) continue;
      pending.push(Number(row.rowid));
    }
  }
  const largeRecord = db.prepare(`SELECT message FROM context_records WHERE rowid=? AND (${relevant})`);
  const calls: { rowid: number; id: string; plan: string }[] = [];
  const records = db.prepare(`SELECT rowid,at,id,octet_length(message) AS bytes,
      CASE WHEN NOT (${large}) THEN message END AS message FROM context_records
    WHERE ${archive.excluded ? 'rowid IN (SELECT value FROM json_each(?)) AND' : ''}
     ((${large} AND id NOT IN (SELECT value FROM json_each(?)))
      OR (NOT (${large}) AND message NOT GLOB '{"role":"observation",*' AND message NOT GLOB '{"role":"user",*'
        AND (${relevant})))`).all(...(archive.excluded ? [JSON.stringify(pending)] : []), JSON.stringify([...unrelatedMedia]));
  records.sort((a, b) => Number(a.at) - Number(b.at) || Number(a.rowid) - Number(b.rowid));
  const candidates: [number, string][] = [];
  let bytes = 0;
  for (const row of records) {
    if (row.message !== null || !/^ctx:[a-f0-9]{64}$/.test(String(row.id))) continue;
    if (candidates.length + unrelatedMedia.size >= 16384) break;
    candidates.push([Number(row.rowid), String(row.id)]);
    bytes += Number(row.bytes);
  }
  if (bytes >= 8 * 1024 * 1024) inspectChronicleMedia(db.location(), candidates, unrelatedMedia);
  const header = db.prepare('SELECT substr(message,1,256) AS prefix FROM context_records WHERE rowid=?');
  const matched = new Set<string>();
  for (const row of records) {
    let raw = row.message;
    if (raw === null) {
      if (unrelatedMedia.has(String(row.id))) continue;
      if (unrelatedHeader(String(header.get(row.rowid!)?.prefix))) {
        // contextRecordId addresses the message itself. Remember only unrelated
        // content IDs, never rowids, results, sources or a page of history.
        const id = String(row.id);
        if (unrelatedMedia.size < 16384 && /^ctx:[a-f0-9]{64}$/.test(id)) unrelatedMedia.add(id);
        continue;
      }
      raw = largeRecord.get(row.rowid!)?.message;
      if (!raw) continue;
    }
    matched.add(String(row.id));
    const message = safeParse<Record<string, any>>(raw, {});
    if (message.role === 'toolResult' && message.toolName === 'set_activity') {
      // The content ID identifies the tool, not which wake its mutable sources cite.
      const id = String(row.id);
      if (archive.activities.size < 16384 && /^ctx:[a-f0-9]{64}$/.test(id)) archive.activities.add(id);
      if (!hasWake) continue;
    }
    if (message.role === 'assistant') {
      for (const call of message.content ?? []) {
        if (call.type === 'toolCall' && call.name === 'finish_activity') {
          calls.push({ rowid: Number(row.rowid), id: call.id, plan: call.arguments?.id });
        }
      }
      continue;
    }
    const at = Number.isSafeInteger(message.timestamp) ? message.timestamp : Number(row.at);
    const result = safeParse<Record<string, any>>(message.content?.[0]?.text, {});
    if (!result || result.unchanged) continue;
    if (message.toolName === 'schedule_activity' && result.rest && result.id) scheduled.set(result.id, at);
    if (message.toolName === 'finish_activity') finishedCalls.set(message.toolCallId, at);
    if (message.toolName === 'update_pursuit' && result.id && Number.isSafeInteger(result.updatedAt)
        && typeof result.title === 'string' && typeof result.progress === 'string') {
      const versions = updates.get(result.id) ?? new Map();
      versions.set(result.updatedAt, { title: result.title, progress: result.progress });
      updates.set(result.id, versions);
    }
    // A later archive can still cite this day's wake. An earlier result cannot.
    if (message.toolName === 'set_activity' && typeof result.activity === 'string' && range && at >= range.start) {
      const source = wake.get(row.rowid!, at);
      if (source && Number(source.at) >= range.start && Number(source.at) < range.end) activity.set(String(source.id), result.activity);
    }
  }
  // Resolve only successful results, in the original call insertion order.
  for (const call of calls.sort((a, b) => a.rowid - b.rowid)) {
    const at = finishedCalls.get(call.id);
    if (at !== undefined) finished.set(call.plan, at);
  }
  if (!archive.excluded) {
    const excluded = new Set<string>();
    for (const row of db.prepare('SELECT id FROM context_records ORDER BY id').iterate()) {
      const id = String(row.id);
      if (!matched.has(id) && /^ctx:[a-f0-9]{64}$/.test(id)) excluded.add(id);
      if (excluded.size >= 262144) break;
    }
    archive.excluded = excluded;
  }
  return { scheduled, finished, activity, updates };
}

function visitPursuits(db: DatabaseSync, history: ReturnType<typeof lifeHistory>, includeFiction: boolean, visit: Visit, range?: DayRange) {
  const active: ChroniclePursuit[] = [];
  for (const row of db.prepare('SELECT * FROM pursuits ORDER BY started_at,rowid').iterate()) {
    const id = String(row.id), startedAt = Number(row.started_at), updatedAt = Number(row.updated_at);
    const fictional = Boolean(row.fictional);
    if ((!includeFiction && fictional) || (range && startedAt >= range.end)) continue;
    const status = row.status === 'active' ? 'active' : row.status === 'dropped' ? 'dropped' : 'finished';
    const versions = history.updates.get(id) ?? new Map();
    // Never backdate later progress when the original version is no longer available.
    if (!versions.has(startedAt)) versions.set(startedAt, { title: String(row.title), progress: '' });
    versions.set(updatedAt, { title: String(row.title), progress: String(row.progress) });
    let latest: ChroniclePursuit | undefined;
    for (const at of [...versions.keys()].sort((a, b) => a - b)) {
      if (at < startedAt || at > updatedAt || (range && at >= range.end)) continue;
      const version: ChroniclePursuit = { ...versions.get(at)!, startedAt, updatedAt: at, fictional, status: at === updatedAt ? status : 'active' };
      latest = version;
      if (range && at < range.start) continue;
      const change = version.status !== 'active' ? version.status : at === startedAt ? 'started' : 'updated';
      visit(at, 'pursuit', () => ({ ...version, id: `${id}:${at}`, kind: 'pursuit', at, change }));
    }
    if (range && latest?.status === 'active') active.push(latest);
  }
  return active;
}

function visitRest(db: DatabaseSync, history: ReturnType<typeof lifeHistory> | undefined, social: boolean, date: Calendar, visit: Visit, window: DayRange | ReturnType<typeof visitEventDays>) {
  const range = 'start' in window ? window : undefined;
  const now = Date.now(), restingSince = readSetting<number | null>(db, 'restingSince', null);
  const inside = (at: number) => !range || (range.start <= at && at < range.end);
  const plans = new Map<string, { startAt: number; endAt: number }[]>();
  // A plan can be arranged, come due and be closed on three different days. Show it once per day.
  if (history) for (const row of db.prepare('SELECT * FROM wakes WHERE rest=1 ORDER BY due_at').iterate()) {
    const id = String(row.id), dueAt = Number(row.due_at), status = row.status as Wake['status'];
    const startAt = history.scheduled.get(id) ?? (status === 'pending' && dueAt > now ? restingSince ?? undefined : undefined);
    const finishedAt = history.finished.get(id);
    const endAt = finishedAt != null ? Math.min(dueAt, finishedAt) : status === 'cancelled' ? undefined : dueAt;
    const watch = row.watch ? safeParse<RestWatch | undefined>(row.watch, undefined) : undefined;
    const days = new Map<string, number>();
    for (const at of [startAt, dueAt, finishedAt]) {
      if (at !== undefined && inside(at) && !days.has(date(at))) days.set(date(at), at);
    }
    if (startAt != null && endAt != null) {
      forEachRestDay(startAt, Math.min(endAt, now), date, range, (day, at) => {
        if (!days.has(day)) days.set(day, at);
        const spans = plans.get(day) ?? [];
        spans.push({ startAt, endAt });
        plans.set(day, spans);
      });
    }
    for (const at of days.values()) {
      visit(at, 'rest', () => ({ id, at, kind: 'rest', phase: 'plan', title: String(row.title), fictional: false, dueAt, startAt, endAt, status, watch }));
    }
  }
  // A watch may produce several catch-ups with the same start. It does not end the rest.
  const earlier = new Map<string, { startAt: number; endAt: number; at: number }>();
  // The runtime stamps a backlog at its end. Later ones can span this day,
  // earlier ones cannot. A preview shows only the day's actual catch-ups.
  const rows = 'backlogs' in window ? window.backlogs : db.prepare(`SELECT id,at,payload,status FROM events
    WHERE conversation_ref IS NULL AND kind='rest_backlog' AND status IN ('pending','processing','processed') AND at>=? ${history ? '' : 'AND at<?'} ORDER BY at`)
    .iterate(window.start, ...(history ? [] : [window.end]));
  for (const row of rows) {
    const at = Number(row.at);
    const data = safeParse<Record<string, any>>(row.payload, {});
    const startAt = Number.isSafeInteger(data.since) ? Number(data.since) : undefined;
    const endAt = Number.isSafeInteger(data.until) ? Number(data.until) : at;
    if (history && startAt != null && date(startAt) !== date(at)) {
      forEachRestDay(startAt, endAt, date, range, (day, point) => {
        // The runtime enters rest on its next tick, slightly after schedule_activity returned.
        // Avoid a second card for an earlier day already covered by that plan.
        if (day === date(at) || plans.get(day)?.some(plan => plan.startAt <= point && (plan.endAt >= endAt || date(plan.endAt) > day))) return;
        earlier.set(`${day}:${startAt}`, { startAt, endAt, at: point });
      });
    }
    if (!inside(at)) continue;
    visit(at, 'rest', () => {
      const chats = Array.isArray(data.chats) ? data.chats : [];
      const sum = (key: string) => chats.reduce((total, chat) => total + (Number.isSafeInteger(chat?.[key]) ? chat[key] : 0), 0);
      return { id: String(row.id), kind: 'rest', phase: 'backlog', at, startAt, endAt, observed: row.status === 'processed', title: '', fictional: false,
        ...(social ? { conversations: chats.length, messages: sum('messages'), notices: sum('notices') } : {}) };
    });
  }
  for (const [id, interval] of earlier) visit(interval.at, 'rest', () => ({
    ...interval, id, kind: 'rest', phase: 'interval', title: '', fictional: false,
  }));
}

function forEachRestDay(from: number, until: number, date: Calendar, range: DayRange | undefined, add: (day: string, at: number) => void) {
  if (range) {
    if (from < range.end && until > range.start) add(date(range.start), Math.max(from, range.start));
    return;
  }
  for (let at = from; at < until;) {
    const key = date(at);
    add(key, at);
    at = chronicleRange(key, date).end;
  }
}

function restHours(items: ChronicleTimelineItem[], range: DayRange) {
  const intervals = items.filter(item => item.kind === 'rest');
  const spans = intervals.flatMap(item => item.startAt == null || item.endAt == null ? []
    : [{ start: Math.max(item.startAt, range.start), end: Math.min(item.endAt, range.end, Date.now()) }]);
  if (intervals.length && !spans.length) return null;
  let total = 0, through = range.start;
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    total += Math.max(0, span.end - Math.max(through, span.start));
    through = Math.max(through, span.end);
  }
  return Math.round(total / 36_000) / 100;
}

function shareText(report: ChronicleReport, language: Config['uiLanguage'], db?: DatabaseSync) {
  const groups = new Map<string, string>(), people = new Map<string, string>();
  const known = new Map<string, string>();
  const alias = (ref: string) => {
    const group = /:(?:group|channel|thread):/i.test(ref);
    const names = group ? groups : people;
    if (!names.has(ref)) {
      let letters = '';
      for (let n = names.size + 1; n; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + (n - 1) % 26) + letters;
      names.set(ref, group ? `${language === 'zh' ? '群聊' : 'Group'} ${letters}` : `${language === 'zh' ? '朋友' : 'Friend'} #${names.size + 1}`);
    }
    return names.get(ref)!;
  };
  const remember = (ref: string, name?: string) => {
    const label = alias(ref);
    known.set(ref, label);
    const parts = ref.split(':');
    const id = parts.at(-1)!;
    if (/^-?\d+$/.test(id)) known.set(id, label);
    if (parts.length === 4 && /^\d+$/.test(parts[1]!)) known.set(parts[1]!, '…');
    if (name && name !== ref && name.length <= 128) known.set(name, label);
  };
  // Use the same pseudonym for a canonical reference, its numeric ID and the day's recorded display name.
  if (db) {
    const { start, end } = chronicleRange(report.summary.day, calendar(report.summary.timeZone));
    for (const row of db.prepare(`SELECT DISTINCT conversation_ref,actor_ref,json_extract(source,'$.conversationName') AS chat,
       json_extract(source,'$.actorName') AS actor FROM events WHERE ${chronicleEventRange} AND source IS NOT NULL
       ORDER BY conversation_ref,actor_ref,chat,actor`).iterate(start, end)) {
      if (row.conversation_ref) remember(String(row.conversation_ref), String(row.chat ?? ''));
      if (row.actor_ref) remember(String(row.actor_ref), String(row.actor ?? ''));
    }
  }
  for (const item of report.items) {
    if (item.kind === 'social') remember(item.conversation, item.title);
    if (item.kind === 'growth') for (const preview of item.sourcePreviews) {
      for (const name of [preview.conversationName, preview.actorName]) if (name && name.length <= 128 && !known.has(name)) known.set(name, '…');
    }
  }
  // One pass keeps a display name like "user" from splitting a reference or a short ID from
  // replacing the number in a pseudonym generated earlier in the same sentence.
  // "user" can also be an account ID. Prefer a complete conversation, but keep
  // a colon introducing ordinary prose after a person (e.g. local:user:Alice:hello).
  const conversation = /\b(?:conversation:)?[a-z][\w-]*:[\w.!~*'()%-]+:(?:private|group|channel|thread):[\w.!~*'()%-]+/;
  const person = /\b(?:person:)?[a-z][\w-]*:user:(?!(?:private|group|channel|thread):[\w.!~*'()%-])[\w.!~*'()%-]+/;
  const legacy = /\b(?:qq(?:bot)?|discord|telegram):[\w:.!~*'()%-]*/;
  const refs = new RegExp([conversation.source, person.source, legacy.source].join('|'), 'i');
  const names = [...known.keys()].filter(key => !/^-?\d+$/.test(key) && !refs.test(key)).sort((a, b) => b.length - a.length);
  const labels = new Map([...known].map(([key, label]) => [key.toLowerCase(), label]));
  // Latin names such as Li and main must not replace parts of library or
  // remain. Chinese prose can touch a name on either side without a space.
  const word = /[\p{Script=Latin}\p{Nd}_]/u;
  const namePatterns = names.map(name => {
    const chars = [...name];
    const before = word.test(chars[0]!) ? '(?<!' + word.source + ')' : '';
    const after = word.test(chars.at(-1)!) ? '(?!' + word.source + ')' : '';
    return before + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + after;
  });
  const tokens = new RegExp([refs.source, ...namePatterns, '-?\\d+'].join('|'), 'giu');
  const references = new RegExp(refs.source, 'giu');
  const strip = (value: string) => value.replace(/^(?:person|conversation):/i, '').replace(/[.!]+$/, '');
  return (text: string) => {
    // A journal can mention a person who did not participate in a conversation on this date.
    for (const [token] of text.matchAll(references)) {
      const ref = strip(token);
      if (!known.has(ref)) remember(ref);
    }
    return text.replace(tokens, match => {
      const label = known.get(match) ?? labels.get(match.toLowerCase());
      if (label) return label;
      if (/^-?\d+$/.test(match)) return match.length >= 4 ? alias(match) : match;
      return alias(strip(match)) + (match.match(/[.!]+$/)?.[0] ?? '');
    });
  };
}

function escapeHtml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function escapeMarkdown(value: string) {
  return escapeHtml(value).replace(/[\\`*_[\]~|!]/g, '\\$&').replace(/^(\s*)([#>+-]|\d+\.)/gm, '$1\\$2');
}

// DrawingLibrary.image falls back to the original if a preview is missing. A shared journal
// must never include an original (even a WebP) with its potentially identifying metadata.
function shareThumbnail(library: DrawingLibrary, id: string, maxBytes: number) {
  const uuid = drawingIdPattern.exec(id)?.[1];
  if (!uuid) return;
  try {
    const root = resolve(library.dir), directory = resolve(root, 'thumbnails');
    for (const path of [root, directory]) {
      if (!isRealDirectoryPath(path)) return;
    }
    const file = resolve(directory, `${uuid}.webp`);
    const data = readVerifiedRegularFile(file, {
      minBytes: 12,
      maxBytes,
      nonBlock: true,
    });
    if (!data || data.toString('latin1', 0, 4) !== 'RIFF' || data.toString('latin1', 8, 12) !== 'WEBP') return;
    return data;
  } catch { /* A missing or unreadable preview leaves a text-only entry. */ }
}

function chronicleThumbnail(library: DrawingLibrary, id: string, remaining: number) {
  const prefix = 'data:image/webp;base64,';
  const data = shareThumbnail(library, id, Math.floor((remaining - prefix.length) / 4) * 3);
  return data && prefix + data.toString('base64');
}

/** A whitelist of visible journal text. Evidence, watch values, raw chat, IDs and App payloads stay in the management page. */
function formatChronicle(report: ChronicleReport, options: ChronicleExportOptions, language: Config['uiLanguage'], library?: DrawingLibrary, db?: DatabaseSync) {
  const { day, timeZone, identityName, stats } = report.summary;
  const html = options.format !== 'markdown';
  const t = (en: string, zh: string) => language === 'zh' ? zh : en;
  // Short credentials can be ordinary journal words. Match standalone tokens
  // and exempt common words unless they are the active WebUI session token.
  const values = new Set(options.secrets);
  if (options.sessionToken) values.add(options.sessionToken);
  const secrets = [...values]
    .filter(secret => secret === options.sessionToken ? secret.length >= 1
      : secret.length >= 3 && !/^(?:the|and|for|with|this|that|today)$/i.test(secret))
    .sort((a, b) => b.length - a.length)
    .map(secret => secret.length >= 6 ? secret
      : new RegExp(`(?<![a-zA-Z0-9])${secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-zA-Z0-9])`, 'g'));
  const redact = (value: string) => {
    for (const secret of secrets) value = value.replaceAll(secret, '<REDACTED>');
    return value;
  };
  const anonymize = options.anonymize === false ? undefined : shareText(report, language, db);
  const clean = (value: string) => {
    const text = redact(withoutSecrets(value));
    return anonymize ? anonymize(text) : text;
  };
  const escape = html ? escapeHtml : escapeMarkdown;
  const clock = (at: number) => recordClock(at, timeZone).slice(0, 5);
  const moment = (at: number) => (recordDay(at, timeZone) === day ? '' : recordDay(at, timeZone) + ' ') + clock(at);
  const heading = `${clean(identityName)} · ${t('Life Chronicle', 'TA 的一天')}`;
  const subtitle = redact(`${day} · ${timeZone}`);
  const totals = [
    t(`Online activities ${stats.onlineReads}`, `线上探索 ${stats.onlineReads}`),
    t(`Drawings ${stats.drawingsCreated}`, `画作 ${stats.drawingsCreated}`),
    t(`Diary entries ${stats.diaryEntries}`, `日记 ${stats.diaryEntries}`),
    t(`Growth updates ${stats.growthUpdates}`, `成长 ${stats.growthUpdates}`),
    ...(options.includeSocial === false ? [] : [t(`Conversations ${stats.socialConversations}`, `会话 ${stats.socialConversations}`), t(`Replies ${stats.repliesSent}`, `回复 ${stats.repliesSent}`)]),
    ...(stats.restHoursEstimate ? [t(`Rest ≈ ${stats.restHoursEstimate} h`, `休息约 ${stats.restHoursEstimate} 小时`)] : []),
  ].join('  ·  ');
  let remaining = html && options.includeImages ? 4 * 1024 * 1024 : 0;
  const sections = report.items.map(item => {
    const origin = item.fictional ? t('Fictional Daily Life', '虚构日常') : t('Actual Experience', '真实经历');
    let label: string;
    let title = clean(item.title), detail = '', picture = '';
    switch (item.kind) {
      case 'social':
        label = t('Conversation', '社交互动');
        if (options.anonymize !== false) title = clean(item.conversation);
        detail = [
          t(`${item.messages} ${item.messages === 1 ? 'message' : 'messages'}`, `收到 ${item.messages} 条消息`),
          item.notices && t(`${item.notices} ${item.notices === 1 ? 'notice' : 'notices'}`, `${item.notices} 条通知`),
          t(`${item.repliesSent} ${item.repliesSent === 1 ? 'reply' : 'replies'} sent`, `已发出 ${item.repliesSent} 条回复`),
          item.otherActions && t(`${item.otherActions} other actions`, `${item.otherActions} 次其他互动`),
          item.unconfirmed && t(`${item.unconfirmed} unconfirmed`, `${item.unconfirmed} 次结果未确认`),
        ].filter(Boolean).join(' · ');
        break;
      case 'rest':
        label = t('Rest', '休息');
        if (item.phase === 'backlog') title = item.messages == null ? t('Rest period', '休息时段')
          : t(`${item.observed ? 'Caught up on' : 'Waiting to read'} ${item.messages} ${item.messages === 1 ? 'message' : 'messages'} in ${item.conversations} ${item.conversations === 1 ? 'chat' : 'chats'}`,
          `${item.observed ? '补看了' : '待补看'} ${item.conversations} 个群的 ${item.messages} 条消息`);
        if (item.phase === 'interval') title = t('Resting', '休息中');
        if (item.startAt != null && item.endAt != null) detail = `${moment(item.startAt)} – ${moment(item.endAt)}`;
        if (item.phase === 'plan') {
          const status = { pending: t('Planned', '已安排'), queued: t('Due', '已到期'), done: t('Completed', '已完成'), cancelled: t('Cancelled', '已取消') }[item.status];
          detail = [status, detail || t(`Wake planned for ${moment(item.dueAt)}`, `计划在 ${moment(item.dueAt)} 醒来`),
            item.watch && t('Conditional wake', '有条件唤醒')].filter(Boolean).join(' · ');
        }
        break;
      case 'life_wake':
        label = t('Life wake', '自主生活');
        if (item.freeTime) title = t('A little free time', '一段空闲时光');
        if (item.opening) title = t('Her own days begin', '开始过自己的日子');
        detail = clean(item.activity ?? '');
        break;
      case 'online': {
        const operations = { read: t('Read', '读取'), reading: t('Reading', '阅读'), write: t('Write', '写入'), delete: t('Delete', '删除'),
          discovery: t('Discovery', '发现'), search: t('Search', '搜索'), share: t('Share', '分享'), ready: t('Creation', '创作'), send: t('Send', '发送') };
        const operation = Object.hasOwn(operations, item.operation) ? operations[item.operation as keyof typeof operations] : clean(item.operation);
        label = `${clean(item.platform)} · ${operation}`;
        if (item.title === item.operation) title = t('Online activity', '线上探索');
        if (item.outcome) detail = item.outcome === 'failed' ? t('Failed', '未成功') : t('Unconfirmed', '结果未确认');
        break;
      }
      case 'drawing':
        label = t('Gallery', '创作');
        title ||= t('Untitled work', '未命名作品');
        detail = clean([item.description, item.tags.join(' · ')].filter(Boolean).join('\n'));
        if (remaining && library && item.available) {
          const uri = chronicleThumbnail(library, item.id, remaining);
          if (uri) {
            remaining -= uri.length;
            picture = `<img alt="${escape(title)}" src="${uri}">`;
          }
        }
        break;
      case 'pursuit':
        label = t('Pursuit', '跨天追求') + ' · ' + { started: t('Started', '开始'), updated: t('Progress', '推进'), finished: t('Finished', '完成'), dropped: t('Set aside', '放下') }[item.change];
        detail = clean(item.progress);
        break;
      case 'diary':
        label = t('Diary', '日记');
        detail = clean(item.content);
        break;
      case 'growth':
        label = { habit: t('Habit', '习惯'), practice: t('Practice', '惯例'), impression: t('Impression', '印象') }[item.memoryKind] +
          ' · ' + { created: t('New', '新增'), revised: t('Revised', '修订'), retired: t('Retired', '停用') }[item.change];
        detail = clean(item.content);
        break;
    }
    const line = `${clock(item.at)} · ${label} · ${origin}`;
    return html
      ? `<article class="${item.kind}${item.fictional ? ' fiction' : ''}"><small>${escape(line)}</small><h2>${escape(title)}</h2>${picture}${detail ? `<p>${escape(detail)}</p>` : ''}</article>`
      : `## ${escape(line)}\n\n**${escape(title.replace(/\s+/g, ' '))}**${detail ? `\n\n${escape(detail)}` : ''}`;
  });
  const empty = t('A quiet day with no entries.', '安静的一天，还没有留下记录。');
  const filename = `qiuyue-chronicle-${day}.${html ? 'html' : 'md'}`;
  if (!html) return { filename, contentType: 'text/markdown; charset=utf-8',
    body: `# ${escape(heading)}\n\n${escape(subtitle)}\n\n${totals}\n\n${sections.join('\n\n') || empty}\n` };
  return { filename, contentType: 'text/html; charset=utf-8', body: `<!doctype html>
<html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<title>${escape(heading)} · ${escape(redact(day))}</title><style>
:root{color-scheme:light dark;--paper:#faf7f1;--ink:#273d33;--leaf:#396c55;--rule:#d7ded5;--card:#fffefa}
@media(prefers-color-scheme:dark){:root{--paper:#151d1c;--ink:#efece3;--leaf:#a5d4b8;--rule:#3c504a;--card:#202b28}}
body{margin:auto;padding:4vw 6vw 8vw;max-width:44rem;background:var(--paper);color:var(--ink);font:1rem/1.75 system-ui,sans-serif;overflow-wrap:anywhere}
header{border-bottom:1px solid var(--rule);margin:1em 0 2em;padding-bottom:1em}h1,h2{font-family:Georgia,"Songti SC",serif;line-height:1.35;margin:.3em 0}
h1{font-size:clamp(1.8rem,5vw,3rem)}h2{font-size:1.3rem}small,header p{color:var(--leaf);font-weight:600}small{letter-spacing:.055em}
main{border-left:1px solid var(--rule);padding-left:1.4em;margin-left:.5em}
article{--mark:#55957a;position:relative;border:1px solid var(--rule);padding:1em 1.4em;border-radius:1em;margin:1.1em 0;background:var(--card);break-inside:avoid}
article:before{content:"";position:absolute;background:var(--mark);width:.8em;height:.8em;border-radius:50%;left:-1.86em;top:1.55em}
.rest{--mark:#c28d35}.online{--mark:#5799c1}.growth,.diary{--mark:#9673be}.drawing{--mark:#da8668}.social{--mark:#8c9694}.fiction{border-style:dashed}
p{white-space:pre-wrap;margin:.6em 0 0}img{display:block;margin:1em auto;max-width:100%;height:auto;border-radius:.8em}
@media print{body{padding:0;background:white;color:#222}article{background:white}small,header p{color:#365f4c}}
</style></head><body><header><small>${escape(subtitle)}</small><h1>${escape(heading)}</h1><p>${totals}</p></header>
<main>${sections.join('\n') || empty}</main></body></html>` };
}
