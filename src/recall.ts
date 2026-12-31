import { legacyFace, legacyReplyId, legacyUnquotedText, queryText } from './legacy-recall.js';
import { chooseImpressions, presentMemory, recallWeight, specificCue, type PresentedMemory } from './memory-visibility.js';
import { recallDetail, retrievability, type FadingConfig } from './memory-strength.js';
import type { Config } from './config.js';
import { SearchRerankError, type SearchReranker } from './search-rerank.js';
import type { EnvironmentEvent, Memory } from './domain.js';
import { errorText, ownEvent } from './domain.js';
import type { RecallMeta, Store } from './store.js';
import type { PersonLinkEdge } from './store/person-links.js';
import { closestLine, unit, type Embedder, type Line, type SemanticSource } from './embedding.js';
import { rerankErrorMessage, safeSlice, snippetAround, type RecallReranker, type RerankCandidate } from './recall-rerank.js';
export { EmbeddingClient, type Embedder } from './embedding.js';
export { ChatRerankClient, type RecallReranker } from './recall-rerank.js';

const BATCH = 10;
const MAX_MEMORY_LINES = 40;
// One search can finish even the longest memory, but never re-embed an entire archive at once.
const HISTORY_BATCHES = Math.ceil(MAX_MEMORY_LINES / BATCH);
const DESCRIBE_BATCH = 8;
/** Between description batches, so backfilling a large memory store is a trickle rather than a burst of model calls. */
const DESCRIBE_GAP_MS = 1000;
/** Batches in a row the endpoint may refuse outright before the pass stops and waits. */
const DESCRIBE_REFUSALS = 2;
const DESCRIBE_RETRY_MS = 60_000;
const DESCRIBE_RETRY_MAX_MS = 3_600_000;
const STAGE1_VECTOR_FLOOR = 0.45;
const STAGE1_LEXICAL_LIMIT = 6;
const CONTEXT_LOOKBACK_MS = 10 * 60_000;
const CONTEXT_PREV_MESSAGES = 4;
const KEPT_MESSAGES = 2000;
const MAX_QUERY_CHARS = 1000;
const MAX_QUOTED_CHARS = 200;
const BURST_WINDOW_MS = 45_000;
const MAX_BURST_MESSAGES = 4;
const MAX_BURST_CONVERSATIONS = 500;
const BURST_PREFIX = 'burst:';
const CONTEXT_CONVERSATION_BOOST = 0.015;
const CONTEXT_ACTOR_BOOST = 0.02;
const CONTEXT_BOOST_CAP = 0.03;
/** Per-query MAD threshold activates once the recallable corpus is large enough to estimate its background distribution reliably. */
const ADAPTIVE_MIN_MEMORIES = 20;
const ADAPTIVE_Z = 2.6;
const ADAPTIVE_DROP = 0.09;
const ADAPTIVE_RISE = 0.03;
const ADAPTIVE_TOP_GAP = 0.09;
const MAX_SPONTANEOUS_NOTES = 1;

/** Robust per-query similarity threshold clamped around the model's calibrated baseline. */
export function adaptiveThreshold(similarities: number[], baseline: number): number {
  if (similarities.length < ADAPTIVE_MIN_MEMORIES) return baseline;
  const sorted = [...similarities].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  const deviations = sorted.map(value => Math.abs(value - median)).sort((a, b) => a - b);
  const mad = (deviations[Math.floor(deviations.length / 2)]! * 1.4826) || 0.04;
  return Math.max(baseline - ADAPTIVE_DROP, Math.min(baseline + ADAPTIVE_RISE, median + ADAPTIVE_Z * mad));
}

export interface RecallContext {
  conversations: ReadonlySet<string>;
  actors: ReadonlySet<string>;
}

/**
 * Gentle, bounded contextual boost when a candidate memory involves the current conversation or present actors.
 * Respects ADR-0001: never isolates memory per group, only slightly prioritizes relevant shared history.
 */
export function contextBoost(
  meta: Pick<RecallMeta, 'conversations' | 'subjects'>,
  context: RecallContext,
): number {
  let boost = 0;
  if (context.conversations.size && meta.conversations.some(chat => context.conversations.has(chat))) boost += CONTEXT_CONVERSATION_BOOST;
  if (context.actors.size && meta.subjects.some(subject => context.actors.has(subject))) boost += CONTEXT_ACTOR_BOOST;
  return Math.min(CONTEXT_BOOST_CAP, boost);
}

/** Join recent consecutive burst messages from the same actor, keeping the newest fragments within maxChars. */
function boundedBurstText(parts: readonly string[], maxChars: number): string {
  const kept: string[] = [];
  let total = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!;
    const length = [...part].length;
    const sep = kept.length ? 1 : 0;
    if (kept.length && total + sep + length > maxChars) break;
    kept.unshift(part);
    total += sep + length;
  }
  const joined = kept.join(' ');
  return [...joined].length > maxChars ? [...joined].slice(0, maxChars).join('') : joined;
}

/** A memory's lines: one diary entry often holds several unrelated things. Headers ending in a colon and very short lines say too little alone. Some entries were written with a literal \n for line breaks. */
export function memoryLines(memory: Pick<Memory, 'content'>): string[] {
  const lines = memory.content.split(/\r?\n|\\n/).map(line => line.trim()).filter(line => [...line].length >= 8 && !/[:：]$/.test(line));
  return (lines.length ? lines : [memory.content.trim()]).slice(0, MAX_MEMORY_LINES).map(line => safeSlice(line, 1000));
}

/** What a message says, for recall: placeholders for what text cannot carry and mentions go, faces read as their names, and so do the names people call the digital life, which every memory about it would match. */
export { queryText } from './legacy-recall.js';
function semanticText(event: EnvironmentEvent, faces: Record<string, string>, names: readonly string[]) {
  if (!event.source?.message) return queryText(event.text, faces, names);
  let text = event.source.message.semanticText ?? event.text;
  for (const name of [...names].sort((a, b) => b.length - a.length)) text = text.replaceAll(name, ' ');
  return text.replace(/\s+/g, ' ').trim();
}

function waitForAbortable(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      () => { signal.removeEventListener('abort', onAbort); resolve(); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

export interface SearchWithStatusResult {
  hits: (Memory & { matchedLine?: string })[];
  unindexedHistoricalCount: number;
  historicalProgressed: boolean;
}

/** A memory a thought calls to mind, with the line of it that matched. */
export interface Recollection { memory: PresentedMemory; line: string; similarity: number }
type Candidate = RerankCandidate & { memory: PresentedMemory };
/** An async selection or a cached result cannot restore a retired or newly weakened memory. */
export function stillEligible(store: Store, memory: PresentedMemory, now: number, curve: FadingConfig) {
  const current = store.memory(memory.id);
  return current?.active && recallDetail(retrievability(current, now, curve), curve) === (memory.detail ?? 'full');
}

export interface MemoryView {
  recalled: Recollection[];
  development: PresentedMemory[];
  listed: PresentedMemory[];
  /** Scopes with shortened or omitted entries still occupy their whole storage budget. */
  budgetScopes?: string[];
  personLinks?: PersonLinkEdge[];
}
/**
 * Recall by meaning (ADR-0009). Memories are embedded line by line once written, and messages once they arrive,
 * so spontaneous recall only compares vectors and never waits on the embedding model; a message not embedded in time is left out.
 * Only a deliberate search embeds its query when it is made.
 */
export class SemanticRecall implements SemanticSource {
  private lines = new Map<string, Line[]>();
  private messages = new Map<string, Float32Array>();
  private burstVectors = new Map<string, Float32Array>();
  private bursts = new Map<string, { actor: string; lastAt: number; parts: string[]; ids: Set<string> }>();
  private waiting = new Map<string, string>();
  private inFlight = new Set<string>();
  private embedding?: Promise<void>;
  private indexing?: Promise<void>;
  private describing?: Promise<void>;
  private reindex = false;
  private redescribe = false;
  /** Memories whose text the endpoint rejected wait for a restart rather than holding up the rest. */
  private rejected = new Set<string>();
  /** Memories whose recall description generation failed permanently wait for a restart. */
  private rejectedDescriptions = new Set<string>();
  /** Message and burst keys rejected with 4xx; bounded so later status broadcasts never re-queue them. */
  private rejectedMessages = new Set<string>();
  private pausedUntil = 0;
  private rerankPausedUntil = 0;
  private rerankFailures = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private describeRetry?: ReturnType<typeof setTimeout>;
  /** How long a description pass that got nowhere waits before the next; doubles to an hour, and a saved description resets it. */
  private describeRetryMs = DESCRIBE_RETRY_MS;
  private includeInactive = false;
  private historicalFill?: { model: string; indexed: number; failed: boolean; promise: Promise<void> };
  private unsubscribe?: () => void;
  private controller = new AbortController();
  constructor(
    private config: Config,
    private store: Store,
    private embedder: Embedder,
    private emojiNames: () => Record<string, string> = () => ({}),
    private reranker?: RecallReranker,
    private describeGapMs = DESCRIBE_GAP_MS,
    private readonly searchReranker?: SearchReranker,
  ) {}
  get model() { return this.embedder.model; }
  get rerankEnabled() { return Boolean(this.reranker && this.config.embedding.rerank?.enabled); }
  /** Number of distinct memories whose vectors are currently resident in memory. */
  get loadedVectorMemoryCount() { return this.lines.size; }
  async embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> { return (await this.embedder.embed(texts, signal)).map(unit); }
  queries(events: EnvironmentEvent[]): Float32Array[] { return events.map(event => this.messages.get(event.id)).filter((vector): vector is Float32Array => vector !== undefined); }
  /** Clear pending burst aggregation buffers (used by historical replay between independent cases). */
  resetBursts() { this.bursts.clear(); }
  private loadVectorRows(rows: readonly { memoryId: string; line: string; vector: Float32Array }[], target = this.lines) {
    for (const { memoryId, line, vector } of rows) {
      const existing = target.get(memoryId);
      if (existing) existing.push({ line, vector });
      else target.set(memoryId, [{ line, vector }]);
    }
  }
  private pruneInactiveLines() {
    if (!this.lines.size || this.includeInactive) return;
    const active = this.store.activeMemories([...this.lines.keys()]);
    for (const id of [...this.lines.keys()]) {
      if (!active.has(id)) this.lines.delete(id);
    }
  }
  /** Reconcile in-memory vectors with current active/inactive memory states without deleting stored historical vectors. */
  syncActiveVectors(memoryIds?: readonly string[]) {
    if (this.includeInactive) {
      if (memoryIds?.length) {
        for (const id of memoryIds) this.lines.delete(id);
        this.loadVectorRows(this.store.memoryVectors(this.embedder.model, { memoryIds }));
      }
      this.index();
      return;
    }
    if (memoryIds?.length) {
      const active = this.store.activeMemories([...memoryIds]);
      const toLoad: string[] = [];
      for (const id of memoryIds) {
        if (!active.has(id)) this.lines.delete(id);
        else if (!this.lines.has(id)) toLoad.push(id);
      }
      if (toLoad.length) {
        this.loadVectorRows(this.store.memoryVectors(this.embedder.model, { activeOnly: true, memoryIds: toLoad }));
        if (toLoad.some(id => !this.lines.has(id))) this.index();
      }
      return;
    }
    this.pruneInactiveLines();
    const missing = new Map<string, Line[]>();
    this.loadVectorRows(this.store.memoryVectors(this.embedder.model, { activeOnly: true }), missing);
    for (const [id, entries] of missing) {
      if (!this.lines.has(id)) this.lines.set(id, entries);
    }
    this.index();
  }
  start(options?: { includeInactive?: boolean }) {
    this.includeInactive = options?.includeInactive === true;
    this.store.dropOtherVectors(this.embedder.model);
    this.lines.clear();
    this.loadVectorRows(this.store.memoryVectors(this.embedder.model, this.includeInactive ? {} : { activeOnly: true }));
    this.unsubscribe = this.store.subscribe(notice => {
      if (notice.kind === 'environment') this.observe(notice.event);
      if (notice.kind === 'trace' && notice.name === 'memory_written') {
        const data = notice.data as { supersedes?: string } | undefined;
        if (!this.includeInactive && data?.supersedes) {
          this.lines.delete(data.supersedes);
          // Revising a memory can cascade withdrawal onto dependent memories resting on the old version.
          this.pruneInactiveLines();
        }
        this.index();
        this.scheduleDescribe();
      }
      if (notice.kind === 'trace' && (notice.name === 'memory_retired' || notice.name === 'development_split')) {
        if (!this.includeInactive) {
          const id = (notice.data as { id?: string } | undefined)?.id;
          if (id) this.lines.delete(id);
        }
      }
      if (notice.kind === 'trace' && notice.name === 'memory_restored') {
        const data = notice.data as { id?: string; ids?: string[] } | undefined;
        const ids = [...(data?.id ? [data.id] : []), ...(data?.ids ?? [])];
        this.syncActiveVectors(ids.length ? ids : undefined);
        this.scheduleDescribe();
      }
      if (notice.kind === 'trace' && notice.name === 'memory_forgotten') {
        const { ids = [], redactedReplies = [] } = notice.data as { ids?: string[]; redactedReplies?: string[] };
        for (const id of [...ids, ...redactedReplies]) {
          this.lines.delete(id); this.messages.delete(id);
          this.waiting.delete(id); this.inFlight.delete(id);
        }
        // A burst vector may contain a fragment other than the one naming it.
        this.bursts.clear(); this.burstVectors.clear();
        for (const queue of [this.waiting, this.inFlight]) for (const key of queue.keys()) if (key.startsWith(BURST_PREFIX)) queue.delete(key);
      }
    });
    this.index();
    this.scheduleDescribe();
  }
  async stop() { this.unsubscribe?.(); clearTimeout(this.retry); clearTimeout(this.describeRetry); this.controller.abort(); await Promise.allSettled([this.embedding, this.indexing, this.describing, this.historicalFill?.promise]); }
  /** Settles once arrived messages and written memories are embedded (and pending descriptions generated). */
  async idle() { while (this.embedding || this.indexing || this.describing || this.historicalFill) await Promise.allSettled([this.embedding, this.indexing, this.describing, this.historicalFill?.promise]); }
  /** Number of non-rejected inactive memories still lacking vectors for `model` when inactive vectors are loaded lazily. */
  unindexedHistoricalCount(model = this.embedder.model): number {
    if (this.includeInactive) return 0;
    return this.store.missingHistoricalMemoryIds(model).filter(id => !this.rejected.has(id)).length;
  }
  private cueQueries(events: EnvironmentEvent[]) {
    const faces = events.some(legacyFace) ? this.emojiNames() : {};
    return events.flatMap(event => {
      if (event.kind !== 'message' || ownEvent(event)) return [];
      const own = semanticText(event, faces, this.config.embedding.selfNames);
      if (!own) return [];
      const quoted = this.quotedText(event, faces);
      return quoted ? [`“${quoted}”`, own] : [own];
    });
  }

  /** Keep semantic eligibility independent of strength. Use strength to rank and limit the detail of eligible hits. */
  recall(events: EnvironmentEvent[], now = Date.now()): Recollection[] {
    const queries = this.recallQueries(events);
    return queries.length ? this.spontaneous(queries, this.store.recallableMeta(true), this.config.embedding.threshold, this.config.embedding.limit,
      this.buildContext(events), now, specificCue(this.cueQueries(events))) : [];
  }
  /**
   * Two-stage spontaneous recall (ADR-0009, 2026-12-06):
   * Stage 1 gathers vector + lexical candidates (including non-supplied impressions);
   * Stage 2 filters/reranks them with a fast chat model and falls back cleanly to thresholded vector recall on timeout or error.
   */
  async recallWithRerank(
    events: EnvironmentEvent[],
    suppliedIds: ReadonlySet<string>,
    suppliedPeople: string[],
    now = Date.now(),
    signal?: AbortSignal,
  ): Promise<Recollection[]> {
    const reranker = this.reranker;
    const cfg = this.config.embedding.rerank;
    if (!reranker || !cfg?.enabled || Date.now() < this.rerankPausedUntil) return this.recall(events, now);
    const messageEvents = events.filter(event => event.kind === 'message' && !ownEvent(event));
    if (!messageEvents.length) return [];
    const candidates = this.stage1Candidates(messageEvents, suppliedIds, cfg.candidates, now);
    if (!candidates.length) return [];
    const chatContext = this.buildRerankChatContext(messageEvents);
    const started = performance.now();
    try {
      const result = await reranker.select({
        chatContext,
        suppliedPeople,
        candidates,
        limit: this.config.embedding.limit,
        now,
        timeZone: this.config.timeZone,
      }, signal);
      signal?.throwIfAborted();
      this.rerankFailures = 0;
      const byId = new Map(candidates.map(item => [item.memory.id, item]));
      const out: Recollection[] = [];
      let notes = 0;
      for (const id of new Set(result.selectedIds)) {
        const picked = byId.get(id);
        if (!picked || !stillEligible(this.store, picked.memory, now, this.config.memory.fading)) continue;
        if ((picked.memory.kind === 'note' || picked.memory.fictional) && ++notes > MAX_SPONTANEOUS_NOTES) continue;
        out.push({ memory: picked.memory, line: picked.snippet, similarity: picked.similarity ?? 0 });
        if (out.length >= this.config.embedding.limit) break;
      }
      this.store.log('recall_reranked', { candidates: candidates.length, selected: result.selectedIds.length, latencyMs: result.latencyMs });
      return out;
    } catch (error) {
      if (signal?.aborted) throw error;
      this.rerankFailures++;
      if (!this.rejects(error) && this.rerankFailures >= 2) this.rerankPausedUntil = Date.now() + 30_000;
      this.store.log('recall_error', {
        stage: 'rerank', candidates: candidates.length, latencyMs: Math.round(performance.now() - started), message: rerankErrorMessage(error),
      });
      return this.recall(events, now);
    }
  }
  private stage1Candidates(events: EnvironmentEvent[], suppliedIds: ReadonlySet<string>, totalCap: number, now: number): Candidate[] {
    const queries = this.recallQueries(events);
    const context = this.buildContext(events);
    const curve = this.config.memory.fading;
    const cues = this.cueQueries(events);
    const named = specificCue(cues);
    const rawQuery = cues.join(' ').trim();
    const lexicalReserve = rawQuery ? Math.min(STAGE1_LEXICAL_LIMIT, Math.floor(totalCap / 3)) : 0;
    const vectorCap = Math.max(4, totalCap - lexicalReserve);
    const scored: { id: string; line: string; similarity: number; score: number }[] = [];
    if (queries.length) {
      const metadata = this.store.recallableMeta(true);
      for (const [id, lines] of this.lines) {
        if (suppliedIds.has(id)) continue;
        const meta = metadata.get(id);
        if (!meta) continue;
        const best = closestLine(queries, lines);
        const relevance = best.similarity + contextBoost(meta, context);
        if (relevance < STAGE1_VECTOR_FLOOR) continue;
        const r = retrievability(meta, now, curve);
        if (recallDetail(r, curve) === 'dormant' && !named(meta.title ?? '', best.line)) continue;
        scored.push({ id, ...best, score: relevance * recallWeight(r, curve) });
      }
      scored.sort((a, b) => b.score - a.score || b.similarity - a.similarity);
    }

    const picked = new Map<string, Candidate>();
    let dormant = false;
    const add = (entry: Memory, snippet: string, similarity?: number) => {
      if (picked.size >= totalCap || !entry.active || suppliedIds.has(entry.id)) return;
      const memory = presentMemory(entry, now, curve);
      if (memory.detail === 'dormant') {
        if (dormant || !named(entry.title, entry.content)) return;
        dormant = true;
      }
      picked.set(entry.id, {
        memory, people: memory.detail === 'cue' || memory.detail === 'dormant' ? [] : this.memoryPeople(entry),
        snippet: memory.detail ? memory.content : snippet,
        similarity,
        source: similarity === undefined ? 'lexical' : 'vector',
      });
    };
    let cursor = 0;
    const takeVectors = (limit: number) => {
      while (cursor < scored.length && picked.size < limit && picked.size < totalCap) {
        const { id, line, similarity } = scored[cursor++]!;
        if (picked.has(id)) continue;
        const memory = this.store.memory(id);
        if (memory) add(memory, line, similarity);
      }
    };
    takeVectors(vectorCap);
    if (rawQuery) {
      let count = 0;
      for (const memory of this.store.search(rawQuery, totalCap + STAGE1_LEXICAL_LIMIT, [], false)) {
        if (memory.kind === 'habit' || memory.kind === 'practice' || suppliedIds.has(memory.id)) continue;
        const existing = picked.get(memory.id);
        if (existing) existing.source = 'both';
        else if (count < STAGE1_LEXICAL_LIMIT) {
          add(memory, snippetAround(memory.content, rawQuery, 160));
          if (picked.has(memory.id)) count++;
        }
      }
    }
    takeVectors(totalCap);
    return [...picked.values()];
  }
  private memoryPeople(memory: Memory): string[] {
    const names = new Set<string>();
    const addRef = (ref: string) => {
      const clean = ref.startsWith('person:') ? ref.slice('person:'.length) : ref;
      const name = this.store.latestActorName(clean);
      if (name) {
        names.add(name);
      } else {
        const tail = clean.split(':').at(-1) ?? clean;
        if (!/^\d{5,}$/.test(tail)) names.add(tail);
      }
    };
    if (memory.scope?.startsWith('person:')) addRef(memory.scope);
    for (const subject of memory.subjects) {
      if (subject.includes(':user:')) addRef(subject);
      else if (!/^\d{5,}$/.test(subject) && [...subject].length <= 16) {
        names.add(subject);
      }
    }
    return [...names];
  }
  private formatRerankLine(event: EnvironmentEvent, faces: Record<string, string>): string {
    const who = ownEvent(event)
      ? 'me'
      : (event.source?.actorName ?? (event.source?.actor ? this.store.latestActorName(event.source.actor) : undefined) ?? 'someone');
    let text = (event.source?.message?.semanticText ?? event.text).replace(/\s+/g, ' ').trim();
    const quoted = this.quotedText(event, faces);
    if (quoted) text = `[Reply:"${safeSlice(quoted, 50)}"] ${event.source?.message ? text : legacyUnquotedText(text)}`;
    return `${safeSlice(who, 24)}: ${safeSlice(text, 160)}`;
  }
  private buildRerankChatContext(messageEvents: EnvironmentEvent[]): string {
    const faces = messageEvents.some(legacyFace) ? this.emojiNames() : {};
    const earliestByConv = new Map<string, number>();
    for (const event of messageEvents) {
      const conv = event.source?.conversation;
      if (!conv) continue;
      earliestByConv.set(conv, Math.min(earliestByConv.get(conv) ?? Infinity, event.at));
    }
    const lines: string[] = [];
    for (const [conv, firstAt] of earliestByConv) {
      for (const prev of this.store.recentMessages(conv, firstAt, firstAt - CONTEXT_LOOKBACK_MS, CONTEXT_PREV_MESSAGES)) {
        lines.push(`[Before] ${this.formatRerankLine(prev, faces)}`);
      }
    }
    for (const event of messageEvents) lines.push(`[Current] ${this.formatRerankLine(event, faces)}`);
    return lines.join('\n');
  }
  private recallQueries(events: EnvironmentEvent[]): Float32Array[] {
    const out: Float32Array[] = [];
    for (const event of events) {
      const own = this.messages.get(event.id);
      if (own) out.push(own);
      const burst = this.burstVectors.get(event.id);
      if (burst) out.push(burst);
    }
    return out;
  }
  private buildContext(events: EnvironmentEvent[]): RecallContext {
    const conversations = new Set<string>();
    const actors = new Set<string>();
    for (const event of events) {
      if (event.source?.conversation) conversations.add(event.source.conversation);
      if (!ownEvent(event) && event.source?.actor) {
        let linked: string[];
        try { linked = this.store.linkedPersons(event.source.actor); } catch { linked = [event.source.actor]; }
        for (const ref of linked) actors.add(ref);
      }
    }
    return { conversations, actors };
  }
  /**
   * A deliberate search: memories alike in meaning, fused by rank with those sharing the query's exact words, such as names and identifiers,
   * which embeddings rarely place first. Text search alone answers when the endpoint cannot be reached.
   */
  async search(query: string, limit: number, subjects: string[] = [], historical = false, signal?: AbortSignal): Promise<(Memory & { matchedLine?: string })[]> {
    return (await this.searchWithStatus(query, limit, subjects, historical, signal)).hits;
  }

  /** Deliberate search that also reports whether lazy historical semantic indexing still has remaining backlog. */
  async searchWithStatus(query: string, limit: number, subjects: string[] = [], historical = false, signal?: AbortSignal): Promise<SearchWithStatusResult> {
    const pending = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
    pending.throwIfAborted();
    let semantic: Recollection[] = [];
    const history = historical && !this.includeInactive;
    let historicalProgressed = false;
    let unindexedHistoricalCount = 0;
    if (query.trim() && Date.now() >= this.pausedUntil) {
      try {
        const model = this.embedder.model;
        const [vector] = await this.embedder.embed([query.trim()], pending);
        pending.throwIfAborted();
        if (history) {
          const fill = await this.fillHistoricalIndex(model, pending);
          historicalProgressed = fill.progressed;
          unindexedHistoricalCount = fill.remaining;
        }
        pending.throwIfAborted();
        if (model === this.embedder.model) {
          semantic = this.closest([unit(vector!)], this.store.searchableIds(historical), this.config.embedding.searchThreshold,
            limit, history ? this.store.historicalVectors(model) : undefined);
        }
      } catch (error) {
        pending.throwIfAborted();
        this.fail(error, { stage: 'search' });
        if (history) unindexedHistoricalCount = this.unindexedHistoricalCount();
      }
    } else if (history && query.trim()) {
      unindexedHistoricalCount = this.unindexedHistoricalCount();
    }
    pending.throwIfAborted();
    // Read lexical hits after the embedding await so a forgotten memory cannot be sent to the reranker.
    const lexical = this.store.search(query, limit, subjects, historical);
    // Reciprocal rank fusion needs no common scale between similarity and text scores.
    const scores = new Map<string, number>();
    for (const ids of [semantic.map(item => item.memory.id), lexical.map(memory => memory.id)]) ids.forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (60 + rank)));
    const found = new Map<string, Memory & { matchedLine?: string }>([...lexical.map(memory => [memory.id, memory] as const), ...semantic.map(({ memory, line }) => [memory.id, { ...memory, matchedLine: line }] as const)]);
    // Familiarity breaks close matches, without suppressing old matches or changing explicit history searches.
    const now = Date.now();
    if (!historical) {
      const curve = this.config.memory.fading;
      for (const [id, score] of scores) {
        const strength = retrievability(found.get(id)!, now, curve);
        scores.set(id, score * (1 - curve.deliberateWeight + curve.deliberateWeight * strength));
      }
    }
    const hits = [...scores].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id]) => found.get(id)!);
    if (!this.searchReranker || !query.trim() || hits.length < 2) {
      return { hits, unindexedHistoricalCount, historicalProgressed };
    }

    let ordered = hits;
    const started = performance.now();
    try {
      const candidates = hits.map(memory => ({ memory, people: this.memoryPeople(memory) }));
      const order = await this.searchReranker(query.trim(), candidates, pending);
      pending.throwIfAborted();
      ordered = order.map(index => hits[index]!);
    } catch (error) {
      pending.throwIfAborted();
      // Do not log provider text or pause embedding and spontaneous recall on a search-only failure.
      const message = error instanceof SearchRerankError ? error.message : error instanceof Error ? error.name : 'Error';
      this.store.log('recall_error', { stage: 'search_rerank', message });
    }
    if (ordered !== hits) {
      this.store.log('search_reranked', { candidates: hits.length, firstChanged: ordered[0] !== hits[0], latencyMs: Math.round(performance.now() - started) });
    }
    // Forgetting or revising a hit while the request was in flight also affects the fallback order.
    const liveHits = ordered.flatMap(hit => {
      const current = this.store.memory(hit.id);
      if (!current || (!historical && !current.active)) return [];
      return hit.matchedLine && hit.content === current.content ? [{ ...current, matchedLine: hit.matchedLine }] : [current];
    });
    return { hits: liveHits, unindexedHistoricalCount, historicalProgressed };
  }
  /** Per-query relevance thresholds still apply before ranking by retrievability (ADR-0041). */
  private spontaneous(
    queries: Float32Array[],
    metadata: Map<string, RecallMeta>,
    threshold: number,
    limit: number,
    context: RecallContext,
    now: number,
    named: ReturnType<typeof specificCue>,
  ): Recollection[] {
    const curve = this.config.memory.fading;
    const candidates: { id: string; lines: Line[]; meta: RecallMeta; r: number }[] = [];
    for (const [id, lines] of this.lines) {
      const meta = metadata.get(id);
      if (!meta) continue;
      const r = retrievability(meta, now, curve);
      // Active impressions normally come by scope. A named, dormant episode can bring one back as a cue.
      if (meta.kind === 'impression' && recallDetail(r, curve) !== 'dormant') continue;
      candidates.push({ id, lines, meta, r });
    }
    if (!candidates.length) return [];
    const adaptive = candidates.length >= ADAPTIVE_MIN_MEMORIES;
    const picked = new Map<string, { id: string; line: string; similarity: number; score: number }>();
    for (const query of queries) {
      const scored = candidates.map(({ id, lines, meta, r }) => {
        const best = closestLine([query], lines);
        const relevance = best.similarity + contextBoost(meta, context);
        return { id, ...best, relevance, score: relevance * recallWeight(r, curve), r, title: meta.title };
      });
      const floor = adaptive ? Math.max(threshold, adaptiveThreshold(scored.map(item => item.similarity), threshold)) : threshold;
      const eligible = scored.filter(item => item.relevance >= floor && (recallDetail(item.r, curve) !== 'dormant' || named(item.title ?? '', item.line)));
      let top1 = -1;
      for (const item of eligible) if (item.relevance > top1) top1 = item.relevance;
      for (const item of eligible) {
        if (adaptive && top1 - item.relevance > ADAPTIVE_TOP_GAP) continue;
        const previous = picked.get(item.id);
        if (!previous || item.score > previous.score) picked.set(item.id, item);
      }
    }
    const ranked = [...picked.values()].sort((a, b) => b.score - a.score || b.similarity - a.similarity);
    const out: Recollection[] = [];
    let notes = 0;
    let dormant = false;
    for (const { id, line, similarity } of ranked) {
      const entry = this.store.memory(id);
      if (!entry?.active) continue;
      const memory = presentMemory(entry, now, curve);
      if (memory.detail === 'dormant' && dormant) continue;
      if ((memory.kind === 'note' || memory.fictional) && ++notes > MAX_SPONTANEOUS_NOTES) continue;
      if (memory.detail === 'dormant') dormant = true;
      out.push({ memory, line: memory.detail ? memory.content : line, similarity });
      if (out.length >= limit) break;
    }
    return out;
  }
  /** Memories among ids whose closest line is at least threshold alike to any query, most alike first. */
  private closest(queries: Float32Array[], ids: Set<string>, threshold: number, limit: number, extraLines?: Iterable<[string, Line[]]>): Recollection[] {
    const found: { id: string; line: string; similarity: number }[] = [];
    for (const [id, lines] of this.lines) {
      if (!ids.has(id)) continue;
      const best = closestLine(queries, lines);
      if (best.similarity >= threshold) found.push({ id, ...best });
    }
    if (extraLines) {
      for (const [id, lines] of extraLines) {
        if (!ids.has(id) || this.lines.has(id)) continue;
        const best = closestLine(queries, lines);
        if (best.similarity >= threshold) found.push({ id, ...best });
      }
    }
    return found.sort((a, b) => b.similarity - a.similarity).slice(0, limit).flatMap(({ id, line, similarity }) => {
      const memory = this.store.memory(id); return memory ? [{ memory, line, similarity }] : [];
    });
  }
  private quotedText(event: EnvironmentEvent, faces: Record<string, string>): string {
    const conversation = event.source?.conversation;
    if (!conversation) return '';
    const message = event.source?.message;
    const replyId = message ? message.quotes?.[0]?.messageId : legacyReplyId(event);
    if (!replyId) return '';
    const target = this.store.messageById(conversation, replyId);
    if (!target) return '';
    const targetFaces = legacyFace(target) && !Object.keys(faces).length ? this.emojiNames() : faces;
    return safeSlice(semanticText(target, targetFaces, this.config.embedding.selfNames), MAX_QUOTED_CHARS);
  }
  private observe(event: EnvironmentEvent) {
    if (event.kind !== 'message') return;
    const conversation = event.source?.conversation;
    if (conversation) {
      const existing = this.bursts.get(conversation);
      // Once a thought finishes observing a burst, clear its buffer so the next turn starts cleanly.
      if (event.status === 'processed' && existing?.ids.has(event.id)) {
        this.bursts.delete(conversation);
        return;
      }
      // Status updates (e.g. pending -> processing) for an event already seen in the active burst are no-ops.
      if (existing?.ids.has(event.id)) return;
      // Any message from self or without an actor breaks the prior actor's consecutive burst.
      if (ownEvent(event) || !event.source?.actor) {
        this.bursts.delete(conversation);
        return;
      }
    }
    const burstKey = `${BURST_PREFIX}${event.id}`;
    if (
      !event.source?.actor ||
      ownEvent(event) ||
      this.messages.has(event.id) ||
      this.burstVectors.has(event.id) ||
      this.waiting.has(event.id) ||
      this.waiting.has(burstKey) ||
      this.inFlight.has(event.id) ||
      this.inFlight.has(burstKey) ||
      this.rejectedMessages.has(event.id) ||
      this.rejectedMessages.has(burstKey)
    ) return;
    const faces = legacyFace(event) ? this.emojiNames() : {};
    const own = semanticText(event, faces, this.config.embedding.selfNames);
    let burstText = '';
    if (conversation) {
      const actor = event.source.actor;
      const prev = this.bursts.get(conversation);
      const gap = prev ? event.at - prev.lastAt : Number.POSITIVE_INFINITY;
      const continuing = prev !== undefined && prev.actor === actor && gap >= -5_000 && gap <= BURST_WINDOW_MS;
      if (continuing) {
        if (own) {
          const nextParts = [...prev.parts, own].slice(-MAX_BURST_MESSAGES);
          if (prev.parts.length && [...own].length < MAX_QUERY_CHARS) {
            const combined = boundedBurstText(nextParts, MAX_QUERY_CHARS);
            if (combined !== own && [...combined].length >= 2) burstText = combined;
          }
          prev.parts = nextParts;
        }
        prev.lastAt = Math.max(prev.lastAt, event.at);
        prev.ids.add(event.id);
      } else {
        this.bursts.delete(conversation);
        this.bursts.set(conversation, { actor, lastAt: event.at, parts: own ? [own] : [], ids: new Set([event.id]) });
        this.trimMap(this.bursts, MAX_BURST_CONVERSATIONS);
      }
    }
    if (Date.now() < this.pausedUntil) return;
    const quoted = own ? this.quotedText(event, faces) : '';
    const text = safeSlice(quoted ? `${quoted} ${own}` : own, MAX_QUERY_CHARS);
    let queued = false;
    if ([...text].length >= 2) {
      this.waiting.set(event.id, text);
      queued = true;
    }
    if (burstText && burstText !== text) {
      this.waiting.set(`${BURST_PREFIX}${event.id}`, burstText);
      queued = true;
    }
    if (queued) this.drain();
  }
  private trimMap<K, V>(map: Map<K, V>, max: number) {
    for (const key of map.keys()) { if (map.size <= max) break; map.delete(key); }
  }
  private trimSet<T>(set: Set<T>, max: number) {
    for (const key of set) { if (set.size <= max) break; set.delete(key); }
  }
  private rejectMessage(key: string) {
    this.rejectedMessages.add(key);
    this.trimSet(this.rejectedMessages, KEPT_MESSAGES);
  }
  private storeQueryVector(key: string, vector: Float32Array) {
    if (!this.inFlight.has(key)) return; // Forgotten while embedding.
    if (key.startsWith(BURST_PREFIX)) {
      this.burstVectors.set(key.slice(BURST_PREFIX.length), vector);
      this.trimMap(this.burstVectors, KEPT_MESSAGES);
    } else {
      this.messages.set(key, vector);
      this.trimMap(this.messages, KEPT_MESSAGES);
    }
  }
  private eventIdFromKey(key: string) { return key.startsWith(BURST_PREFIX) ? key.slice(BURST_PREFIX.length) : key; }
  private drain() {
    this.embedding ??= this.embedWaiting().finally(() => { this.embedding = undefined; if (this.waiting.size && !this.controller.signal.aborted) this.drain(); });
  }
  private async embedWaiting() {
    while (this.waiting.size && !this.controller.signal.aborted) {
      const batch = [...this.waiting].slice(0, BATCH);
      for (const [id] of batch) { this.waiting.delete(id); this.inFlight.add(id); }
      try {
        try {
          const vectors = await this.embedder.embed(batch.map(([, text]) => text), this.controller.signal);
          batch.forEach(([id], index) => this.storeQueryVector(id, unit(vectors[index]!)));
        } catch (error) {
          if (this.rejects(error)) {
            if (batch.length > 1) {
              for (const [id, text] of batch) {
                if (this.controller.signal.aborted) return;
                if (!this.inFlight.has(id)) continue;
                try {
                  const [vector] = await this.embedder.embed([text], this.controller.signal);
                  this.storeQueryVector(id, unit(vector!));
                } catch (itemError) {
                  if (!this.inFlight.has(id)) continue;
                  if (this.rejects(itemError)) {
                    this.rejectMessage(id);
                    this.store.log('recall_error', { stage: 'message', eventId: this.eventIdFromKey(id), message: errorText(itemError) });
                    continue;
                  }
                  this.waiting.clear(); this.fail(itemError, { stage: 'message' }); return;
                }
              }
            } else {
              const [id] = batch[0]!;
              if (!this.inFlight.has(id)) continue;
              this.rejectMessage(id);
              this.store.log('recall_error', { stage: 'message', eventId: this.eventIdFromKey(id), message: errorText(error) });
            }
            continue;
          }
          this.waiting.clear(); this.fail(error, { stage: 'message' }); return;
        }
      } finally {
        for (const [id] of batch) this.inFlight.delete(id);
      }
    }
  }
  private index() {
    if (this.indexing) { this.reindex = true; return; }
    this.indexing = this.indexMemories().finally(() => { this.indexing = undefined; if (this.reindex) { this.reindex = false; this.index(); } });
  }
  /** Publish only complete memories. A forget, shutdown or model change during an await invalidates the work. */
  private async embedMemory(memory: Memory, lines: string[], model: string, signal: AbortSignal): Promise<boolean> {
    const entries: Line[] = [];
    for (let start = 0; start < lines.length; start += BATCH) {
      signal.throwIfAborted();
      if (model !== this.embedder.model || !this.store.memory(memory.id)) return false;
      const batch = lines.slice(start, start + BATCH);
      const vectors = await this.embedder.embed(batch.map(line => `${memory.title}：${line}`), signal);
      signal.throwIfAborted();
      for (const [i, line] of batch.entries()) entries.push({ line, vector: unit(vectors[i]!) });
    }
    if (model !== this.embedder.model || !this.store.saveMemoryVectors(memory.id, model, entries)) return false;
    if (this.includeInactive || this.store.memory(memory.id)?.active) this.lines.set(memory.id, entries);
    else this.lines.delete(memory.id);
    return true;
  }

  /**
   * Explicit historical queries alone may send missing older versions to the configured embedder.
   * Concurrent queries share one bounded backfill bound to lifecycle shutdown, so cancelling one waiter
   * does not abort peers and transient failures clear cleanly for the next retry.
   */
  private async fillHistoricalIndex(model: string, signal: AbortSignal): Promise<{ progressed: boolean; remaining: number }> {
    signal.throwIfAborted();
    if (model !== this.embedder.model || this.controller.signal.aborted) {
      return { progressed: false, remaining: 0 };
    }
    while (this.historicalFill) {
      const active = this.historicalFill;
      await waitForAbortable(active.promise, signal);
      signal.throwIfAborted();
      if (model !== this.embedder.model || this.controller.signal.aborted) {
        return { progressed: false, remaining: 0 };
      }
      if (active.model === model) {
        return { progressed: active.indexed > 0, remaining: this.unindexedHistoricalCount(model) };
      }
    }
    const job: { model: string; indexed: number; failed: boolean; promise: Promise<void> } = {
      model,
      indexed: 0,
      failed: false,
      promise: Promise.resolve(),
    };
    job.promise = (async () => {
      let remaining = HISTORY_BATCHES;
      for (const memory of this.store.missingHistoricalMemories(model, remaining + this.rejected.size)) {
        if (this.controller.signal.aborted || model !== this.embedder.model) break;
        if (this.rejected.has(memory.id)) continue;
        const lines = memoryLines(memory);
        const batches = Math.ceil(lines.length / BATCH);
        if (batches > remaining && remaining < HISTORY_BATCHES) break;
        remaining = Math.max(0, remaining - batches);
        try {
          if (await this.embedMemory(memory, lines, model, this.controller.signal)) job.indexed++;
        } catch (error) {
          if (this.controller.signal.aborted) return;
          // Keep cached semantic hits and lexical fallback even if one historical item is refused.
          this.store.log('recall_error', { stage: 'historical', message: error instanceof Error ? error.name : 'Error' });
          if (!this.rejects(error)) { job.failed = true; break; }
          this.rejected.add(memory.id);
        }
        if (!remaining) break;
      }
    })().finally(() => {
      if (this.historicalFill === job) this.historicalFill = undefined;
    });
    this.historicalFill = job;
    await waitForAbortable(job.promise, signal);
    signal.throwIfAborted();
    return {
      progressed: job.indexed > 0,
      remaining: model === this.embedder.model ? this.unindexedHistoricalCount(model) : 0,
    };
  }

  /** Embeds memories not yet embedded, until caught up, stopped, or awaiting an endpoint retry. */
  private async indexMemories(): Promise<void> {
    while (!this.controller.signal.aborted) {
      const memory = this.store.unindexedMemories(this.embedder.model, this.rejected.size + 1, !this.includeInactive).find(item => !this.rejected.has(item.id));
      if (!memory) return;
      try {
        await this.embedMemory(memory, memoryLines(memory), this.embedder.model, this.controller.signal);
      } catch (error) {
        if (this.controller.signal.aborted) return;
        if (!this.store.memory(memory.id)) continue;
        if (this.rejects(error)) { this.rejected.add(memory.id); this.store.log('recall_error', { stage: 'memory', memoryId: memory.id, message: errorText(error) }); continue; }
        this.fail(error, { stage: 'memory', memoryId: memory.id });
        this.retryLater();
        return;
      }
    }
  }
  /** The endpoint refuses this text itself, so retrying it would fail the same way. */
  private rejects(error: unknown) { const status = (error as { status?: number }).status; return status === 400 || status === 413 || status === 422; }
  private retryLater() { clearTimeout(this.retry); this.retry = setTimeout(() => this.index(), 60_000); this.retry.unref?.(); }
  private scheduleDescribe() {
    if (!this.reranker?.describe || !this.config.embedding.rerank?.enabled || !this.config.embedding.rerank.generateDescriptions) return;
    // A single pending retry owns the next pass, including writes arriving during or after a failed call.
    if (this.controller.signal.aborted || this.describeRetry !== undefined) return;
    if (this.describing) { this.redescribe = true; return; }
    this.describing = Promise.resolve().then(() => this.describeMemories()).finally(() => {
      this.describing = undefined;
      if (this.redescribe) { this.redescribe = false; this.scheduleDescribe(); }
    });
  }
  private retryDescribeLater() {
    this.describeRetry = setTimeout(() => {
      this.describeRetry = undefined;
      this.scheduleDescribe();
    }, this.describeRetryMs);
    this.describeRetry.unref?.();
    this.describeRetryMs = Math.min(this.describeRetryMs * 2, DESCRIBE_RETRY_MAX_MS);
  }
  /** Wait out the gap between batches; stopping ends the wait at once. */
  private describeGap(): Promise<void> {
    const { signal } = this.controller;
    if (this.describeGapMs <= 0 || signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, this.describeGapMs);
      signal.addEventListener('abort', done, { once: true });
    });
  }
  /**
   * Asynchronously backfills rebuildable recall descriptions for active memories that do not have one yet, a batch at a
   * time with a gap between. A pass that gets nowhere stops and comes back later, less and less often: a reply that
   * describes nothing, a failed call, or the endpoint refusing batch after batch must not walk the whole store.
   */
  private async describeMemories(): Promise<void> {
    const describe = this.reranker?.describe?.bind(this.reranker);
    if (!describe) return;
    let refusals = 0;
    for (let first = true; !this.controller.signal.aborted; first = false) {
      const pending = this.store.pendingDescriptionIds(this.rejectedDescriptions.size + DESCRIBE_BATCH)
        .filter(id => !this.rejectedDescriptions.has(id))
        .slice(0, DESCRIBE_BATCH);
      if (!pending.length) return;
      if (!first) { await this.describeGap(); if (this.controller.signal.aborted) return; }
      try {
        const outcome = await this.describeBatch(describe, pending);
        if (this.controller.signal.aborted) return;
        if (!outcome) continue;
        if (outcome.saved) { refusals = 0; this.describeRetryMs = DESCRIBE_RETRY_MS; continue; }
        // Nothing usable came back. Memories the endpoint refused are set aside; anything else may work on a later asking.
        if (outcome.refused && ++refusals < DESCRIBE_REFUSALS) continue;
        if (!outcome.refused) this.store.log('recall_error', { stage: 'describe', message: `The reply described none of the ${outcome.asked} memories asked about.` });
      } catch (error) {
        if (this.controller.signal.aborted) return;
        this.store.log('recall_error', { stage: 'describe', message: errorText(error) });
      }
      this.retryDescribeLater();
      return;
    }
  }
  /**
   * Describe one batch and save what comes back. When the endpoint refuses the batch itself (400, 413, 422), each memory
   * is asked about on its own, so one it will not take does not cost the others theirs; that one waits for a restart.
   */
  private async describeBatch(describe: NonNullable<RecallReranker['describe']>, ids: string[]): Promise<{ saved: number; refused: boolean; asked: number } | undefined> {
    // Queue only IDs. The gap before a batch (and each single-item retry) can span a deletion, revision or manual description.
    const batch = this.store.memoriesWithoutDescription(ids.length, ids);
    if (!batch.length) return;
    let map: Record<string, string>;
    try {
      map = await describe(batch.map(memory => ({ id: memory.id, kind: memory.kind, people: this.memoryPeople(memory), title: memory.title, content: memory.content })), this.controller.signal);
    } catch (error) {
      if (batch.every(memory => !this.store.memory(memory.id))) return;
      if (this.controller.signal.aborted || !this.rejects(error)) throw error;
      if (batch.length === 1) {
        this.rejectedDescriptions.add(batch[0]!.id);
        this.store.log('recall_error', { stage: 'describe', memoryId: batch[0]!.id, message: errorText(error) });
        return { saved: 0, refused: true, asked: 1 };
      }
      let saved = 0;
      for (const { id } of batch) {
        await this.describeGap();
        if (this.controller.signal.aborted) break;
        saved += (await this.describeBatch(describe, [id]))?.saved ?? 0;
      }
      return { saved, refused: true, asked: batch.length };
    }
    if (this.controller.signal.aborted) return;
    let saved = 0;
    for (const memory of batch) if (map[memory.id] && this.store.saveMemoryDescription(memory.id, map[memory.id]!)) saved++;
    // What a reply that described the others left out will not come on a second asking either.
    if (saved) for (const memory of batch) if (!map[memory.id]) this.rejectedDescriptions.add(memory.id);
    if (!saved && !this.store.memoriesWithoutDescription(1, ids).length) return;
    return { saved, refused: false, asked: batch.length };
  }
  private fail(error: unknown, detail: Record<string, string>) {
    if (this.controller.signal.aborted) return;
    // One failure pauses message embedding for a minute, so an outage logs one error rather than one per message.
    this.pausedUntil = Date.now() + 60_000;
    this.store.log('recall_error', { ...detail, message: errorText(error) });
  }
}

function developmentInView(
  config: Config,
  store: Store,
  observations: EnvironmentEvent[],
  now: number,
): Omit<MemoryView, 'recalled'> & { suppliedPeople: string[] } {
  const curve = config.memory.fading;
  const chats = observations.filter(event => event.kind === 'memory_maintenance').flatMap(event => (event.payload.backlog ?? []) as { conversation: string; since: number; until?: number }[]);
  const present = new Set(observations.filter(event => !ownEvent(event)).flatMap(event => event.source?.actor ? [event.source.actor] : []).reverse());
  const personLinks: PersonLinkEdge[] = [];
  // The limit is on logical people with impressions supplied; linked cross-platform accounts share one logical person slot and budget (ADR-0001).
  const candidates = [...new Set([...present, ...store.impressionsIn(chats, config.development.people)])];
  const groups: string[][] = [];
  const seen = new Set<string>();
  for (const person of candidates) {
    if (seen.has(person)) continue;
    let linked: string[];
    try { linked = store.linkedPersons(person, present.has(person) ? personLinks : undefined); } catch { linked = [person]; }
    for (const ref of linked) seen.add(ref);
    groups.push(linked);
  }
  const conversations = [...new Set([...observations.flatMap(event => event.source?.conversation ? [event.source.conversation] : []), ...chats.map(chat => chat.conversation)])];
  const held = store.development(['global', ...conversations.map(chat => `conversation:${chat}`), ...groups.flatMap(group => group.map(ref => `person:${ref}`))]);
  const whole = new Set<string>(), indexed = new Set<string>();
  let people = 0;
  for (const group of groups) {
    if (people >= config.development.people) break;
    const scopes = new Set(group.map(ref => `person:${ref}`));
    const known = held.filter(memory => memory.scope !== undefined && scopes.has(memory.scope));
    const choice = chooseImpressions(known, config.development.personChars, now, curve);
    if (!choice.whole.size && !choice.listed.size) continue;
    for (const id of choice.whole) whole.add(id);
    for (const id of choice.listed) indexed.add(id);
    people++;
  }
  const development: PresentedMemory[] = [], listed: PresentedMemory[] = [];
  const shortened = new Set<string>();
  for (const entry of held) {
    const memory = presentMemory(entry, now, curve);
    if (memory.detail && memory.scope) shortened.add(memory.scope);
    if (memory.detail === 'dormant') continue;
    if (entry.kind !== 'impression' || whole.has(entry.id)) development.push(memory);
    else if (indexed.has(entry.id)) listed.push(memory);
  }
  const budgetScopes = [...shortened];
  const suppliedPeople = [...new Set(
    development
      .filter(memory => memory.scope?.startsWith('person:'))
      .map(memory => store.latestActorName(memory.scope!.slice('person:'.length)) ?? memory.scope!.slice('person:'.length).split(':').at(-1) ?? ''),
  )].filter(Boolean);
  return { development, listed, suppliedPeople, personLinks, budgetScopes };
}

/**
 * The memories a thought has in view (synchronous vector path). What is said calls memories to mind, not merely where it is said (ADR-0009);
 * development comes by scope, for the chats and people of the observations, and never by chance (ADR-0012). Cross-platform person links
 * unify impressions across a person's linked accounts under one logical person budget (ADR-0001).
 */
export function memoriesInView(
  config: Config,
  store: Store,
  recall: Pick<SemanticRecall, 'recall'> | undefined,
  observations: EnvironmentEvent[],
  now = Date.now(),
): MemoryView {
  const recalled = recall?.recall(observations, now) ?? [];
  const { development, listed, personLinks, budgetScopes } = developmentInView(config, store, observations, now);
  return { recalled, development, listed, personLinks, budgetScopes };
}

/**
 * Async two-stage memoriesInView: uses Stage-2 reranking when configured on `recall` (allowing non-supplied and folded
 * impressions to surface when relevant), and falls back to synchronous thresholded vector recall otherwise.
 */
export async function memoriesInViewAsync(
  config: Config,
  store: Store,
  recall: Pick<SemanticRecall, 'recall' | 'recallWithRerank' | 'rerankEnabled'> | undefined,
  observations: EnvironmentEvent[],
  now = Date.now(),
  signal?: AbortSignal,
): Promise<MemoryView> {
  if (!recall?.rerankEnabled) return memoriesInView(config, store, recall, observations, now);
  const before = developmentInView(config, store, observations, now);
  const suppliedIds = new Set(before.development.map(memory => memory.id));
  const recalled = await recall.recallWithRerank(observations, suppliedIds, before.suppliedPeople, now, signal);
  // A review can retire or revise a supplied entry while stage two is in flight.
  const { development, listed, personLinks, budgetScopes } = developmentInView(config, store, observations, now);
  const recalledIds = new Set(recalled.map(item => item.memory.id));
  return { recalled, development, personLinks, budgetScopes, listed: listed.filter(memory => !recalledIds.has(memory.id)) };
}
