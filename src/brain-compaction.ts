import { subscription } from './oauth-store.js';
import { bindModelSession, SubscriptionPolicy, type BoundModelSession, type CompactionExchange } from './subscription.js';
import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import { getCurrentSystemMessage, isContextOverflow, isRecoverableLength, normalizeContext, type AssistantMessage, type Message, type Model } from '@earendil-works/pi-ai';
import type { Config } from './config.js';
import type { CredentialReader } from './credentials.js';
import { errorText } from './domain.js';
import { classifyError, contentRefusal, SUMMARY_FAILURE } from './failure-policy.js';
import { RUNTIME_FRAMES, renderCompactionTaskPrompt } from './prompts/runtime-frames.js';
import type { Store } from './store.js';
import { ensureCurrent, type ThoughtContext } from './tools.js';
import {
  compactionSplit,
  contextRecordId,
  estimatedContextTokens,
  fitLines,
  foldImages,
  foldNoopCalls,
  foldReplies,
  foldToolResults,
  inlineBinaryBytes,
  isNativeSummary,
  messageTokens,
  type ContinuitySummary,
  type NativeCheckpoint,
  type NativeSummary,
  portableMessages,
  pruneSystemTools,
  pruneToolResults,
  stripInvalidToolCalls,
  summaryEnvelope,
  SUMMARY_PREFIX,
  textTokens,
  TokenMeter,
  toModelMessages,
  type TokenMeasurement,
} from './context.js';
import { DEFAULT_MAX_REQUEST_IMAGE_BYTES } from './image.js';
import { isRuntimeMessage, parseRuntimeMessage, runtimeUpdate, withoutEventPreviews, type RuntimeSnapshot } from './runtime-context.js';
import { recallPreview } from './recall-presentation.js';
import { recordTime } from './record.js';
import { extendHistory, historyDue, nativeBinding, nativeRoute, rebuildHistory, summaryText } from './native-compaction.js';
import { waitFor } from './async.js';
import { initialThinkingLevel, modelBudget, modelRoute, modelUse, requiresThoughtSignatures, shouldMergeConsecutiveUsers, type ModelOwner } from './model-config.js';
import { observedEventIds, omittedPreviewIds, runtimeMessage, snapshotForTail } from './brain-observation.js';

export interface ModelRequest {
  billingMode?: 'subscription';
  callId: string;
  runId: string;
  owner: ModelOwner;
  purpose: 'thought' | 'review' | 'compaction';
  provider: string;
  model: string;
  api: string;
  startedAt: number;
  attempt?: number;
}

interface BackgroundCompaction {
  session?: BoundModelSession;
  identity: string;
  thought: ThoughtContext;
  runId: string;
  controller: AbortController;
  meter: TokenMeter;
  original: AgentMessage[];
  prefix: string[];
  calls: number;
  rebuildOnly?: boolean;
  promise: Promise<void>;
  summary?: Message;
  record?: Record<string, unknown>;
}

/** The summarized text of a continuity summary, without its framing line and record references. */
export function summaryBody(message: AgentMessage): string | undefined {
  if (message.role !== 'user' || typeof message.content !== 'string' || !message.content.startsWith(SUMMARY_PREFIX)) return;
  const body = message.content.slice(message.content.indexOf('\n') + 1);
  const end = body.lastIndexOf('\nOriginal record IDs: ');
  return end < 0 ? body : body.slice(0, end);
}

/** Without a summary, older messages leave under a note; their originals stay archived and their events recallable. */
export function setAsideSummary(removed: AgentMessage[], ids: string[], limit: number, reason: string, timeZone?: string): string {
  const index = removed.findIndex(message => summaryBody(message) !== undefined);
  const times = removed.map(message => message.timestamp);
  const span = times.length ? ` from ${recordTime(Math.min(...times), timeZone)} to ${recordTime(Math.max(...times), timeZone)}` : '';
  const note = `[No summary was written for ${removed.length} older messages${span} (${reason}). Use recall, read_event, or read_chat_record for that period, or read_context for the originals${index >= 0 ? `; the earlier summary carried forward above is ${ids[index]} in full` : ''}.]`;
  const previous = index >= 0 ? fitLines(summaryBody(removed[index]!)!, limit - textTokens(note) - 1) : '';
  return previous ? `${previous}\n${note}` : note;
}

/**
 * Fold chat records, viewed images, calls that did nothing, and replies out of a completed thought (ADR-0024).
 * `lookupCalls` are the lookups of a thought that did nothing else and then ended: they leave with their results.
 */
export function foldThoughtMessages(
  messages: AgentMessage[],
  options: { everything: boolean; noopCalls: ReadonlySet<string>; lookupCalls?: ReadonlySet<string>; imageViewer: (label: string) => string | undefined },
): { messages: AgentMessage[]; counts: { results: number; images: number; replies: number; noops?: number; lookups?: number; invalid?: number; media?: number }; changed: boolean } {
  let results = 0; let images = 0; let replies = 0; let noops = 0; let lookups = 0; let invalid = 0; let media = 0;
  let folded = messages;
  if (options.everything) {
    const records = foldToolResults(folded, 'read_chat_record'); folded = records.messages; results += records.changed;
    const seen = foldImages(folded, options.imageViewer); folded = seen.messages; images += seen.changed; media += seen.media;
  }
  const sanitized = stripInvalidToolCalls(folded); folded = sanitized.messages; invalid += sanitized.changed;
  const dropped = foldNoopCalls(folded, options.noopCalls); folded = dropped.messages; noops += dropped.changed;
  if (options.lookupCalls?.size) { const looked = foldNoopCalls(folded, options.lookupCalls); folded = looked.messages; lookups += looked.changed; }
  const said = foldReplies(folded); replies += said.changed;
  return {
    messages: said.messages,
    counts: { results, images, replies, ...(noops ? { noops } : {}), ...(lookups ? { lookups } : {}), ...(invalid ? { invalid } : {}), ...(media ? { media } : {}) },
    changed: Boolean(results || images || replies || noops || lookups || invalid || media),
  };
}

export interface CompactionHost {
  readonly config: Config;
  readonly store: Store;
  readonly owner: ModelOwner;
  readonly credential: CredentialReader;
  readonly meter: TokenMeter;
  readonly stream: StreamFn;
  readonly summaryBackend?: { model: Model<any>; stream: StreamFn };
  getIdentity(): string;
  getSessionId(): string;
  getSubscription(): BoundModelSession | undefined;
  getThought(): ThoughtContext;
  getRunId(): string;
  getCompactions(): Record<string, unknown>[];
  canSummarize(): boolean;
  setRuntimeSnapshot(snapshot: RuntimeSnapshot, message: AgentMessage): void;
  omitEventPreviews(ids: ReadonlySet<string>): void;
  readonly pendingInputs: Set<AgentMessage>;
  startRequest(model: Model<any>, purpose: 'compaction', attempt: number): ModelRequest;
  finishRequest(response?: AssistantMessage, aborted?: boolean): void;
  recordRequestFinished(request: ModelRequest, response?: AssistantMessage, aborted?: boolean): void;
  notifyCompacting(): void;
  runtimeContext(thinking?: boolean): RuntimeSnapshot;
  imageViewer?(label: string): string | undefined;
  deferredToolNames?(): ReadonlySet<string>;
  blockedLoopTools?(): ReadonlySet<string>;
  syncDeclaredTools?(messages: AgentMessage[], unloaded: readonly string[]): void;
}

/** LiteLLM's router rejects an oversized request before any provider sees it, in words Pi does not know (2026-12-03). */
const GATEWAY_OVERFLOW = /ContextWindowExceededError|context window exceeded for given call/i;
/** HTTP 413 / request body byte-size overflow from gateways, proxies, or providers (distinct from token-window overflow). */
const PAYLOAD_TOO_LARGE = /^(?:[\w -]+ API error \(413\):|413(?:\s|:|$))|request_too_large|request entity too large|payload too large|entity too large/i;
const OMITTED_PAYLOAD_TOO_LARGE: string = RUNTIME_FRAMES.omittedPayloadTooLargePrefix;
const REFUSED_SUMMARY = 'This part could not be summarized because the provider refused it.';
class SummaryRequestFailure extends Error {
  /** The provider refused the content it was asked to summarize. */
  readonly refused: boolean;
  constructor(message: string, cause?: unknown, refused = false) {
    super(message, { cause });
    this.refused = refused;
  }
}
const refusedContent = (error: unknown) => contentRefusal(error) && classifyError(error) === 'rejected';

/** Only a refusal of history alone excludes previews. Include older snapshots
 * and the observations behind an opaque item, never the retained tail. */
function refusedEvents(messages: AgentMessage[], store: Store) {
  const history = messages.flatMap(message => isNativeSummary(message)
    ? message.native.recordIds.map(id => {
      const record = store.contextRecord(id);
      if (!record) throw new Error('An original needed to identify refused event previews is unavailable.');
      return record.message;
    }) : [message]);
  const ids = observedEventIds(history);
  for (const message of history) {
    const recent = parseRuntimeMessage(message)?.recentEvents;
    if (Array.isArray(recent)) for (const event of recent) ids.add(event.id);
  }
  return ids;
}

export function isPayloadTooLarge(message: AssistantMessage): boolean {
  return message.stopReason === 'error' && PAYLOAD_TOO_LARGE.test(message.errorMessage ?? '');
}
function isOverflow(message: AssistantMessage, window: number): boolean {
  return isContextOverflow(message, window) || isPayloadTooLarge(message) || message.stopReason === 'error' && GATEWAY_OVERFLOW.test(message.errorMessage ?? '');
}
function serializedPayloadBytes(messages: readonly AgentMessage[]): number {
  return Buffer.byteLength(JSON.stringify(messages), 'utf8');
}

/** Working-context shrinking, continuity summarization, background idle consolidation, and overflow recovery. */
export class ContextCompactor {
  readonly policy = new SubscriptionPolicy();
  private background?: BackgroundCompaction;
  // Retain only archive IDs. A later thought can extend the refused prefix
  // while the working context still has room for ordinary requests.
  private refusedPrefix?: { identity: string; generation: number; route: string; ids: string[]; scope: 'withRecent' | 'history' };
  private refusedBinding?: string;
  private readonly rejectedItems = new WeakSet<NativeCheckpoint['item']>();
  constructor(private readonly host: CompactionHost) {}

  get hasReadySummary(): boolean { return Boolean(this.background?.summary); }

  private priorRefusal(ids: string[], route: string, generation: number) {
    const prior = this.refusedPrefix;
    return prior?.identity === this.host.getIdentity() && prior.generation === generation
      && prior.route === route && prior.ids.every((id, index) => id === ids[index]) ? prior.scope : undefined;
  }

  private nativeRoute(model: Model<any>) {
    return this.host.owner === 'main' && !this.host.summaryBackend && nativeRoute(this.host.config, model);
  }

  private binding(model: Model<any>, session?: BoundModelSession) {
    if (!this.nativeRoute(model)) return;
    const key = nativeBinding(this.host.config, model, session);
    return key !== this.refusedBinding ? key : undefined;
  }

  /** The caller removes the marker before Pi converts the visible transcript.
   * Supply its item separately, only to the exact bound subscription. */
  replay(messages: AgentMessage[], model: Model<any>): CompactionExchange | undefined {
    const marker = messages.find(isNativeSummary);
    if (!marker) return;
    if (marker.native.binding !== this.binding(model, this.host.getSubscription())) {
      throw new Error('The native working context needs a portable summary before replay.');
    }
    return { previous: marker.native.item };
  }

  rejectReplay(item: NativeCheckpoint['item']) {
    this.cancelBackground();
    this.rejectedItems.add(item);
  }

  private async rebuildMarker(marker: NativeSummary, model: Model<any>, signal?: AbortSignal, job?: BackgroundCompaction) {
    const { native, ...base } = marker;
    const identity = this.host.getIdentity(), generation = (job?.thought ?? this.host.getThought()).generation;
    const route = modelRoute(this.host.summaryBackend?.model ?? model), ids = [contextRecordId(marker)];
    let content: string | undefined;
    if (this.priorRefusal(ids, route, generation) !== 'history') {
      try { content = await this.caller(model, signal, job).rebuild(native.recordIds); }
      catch (error) {
        if (!(error instanceof SummaryRequestFailure) || !error.refused) throw error;
        this.refusedPrefix = { identity, generation, route, ids, scope: 'history' };
        this.host.store.log('context_summary_refused', { removedMessages: native.recordIds.length });
      }
    }
    if (!content) {
      // Idle maintenance keeps the item. A thought that cannot send it goes on without this history.
      if (job) return marker;
      const { framing, references } = summaryEnvelope(native.recordIds);
      content = framing + REFUSED_SUMMARY + references;
      const omitted = refusedEvents([marker], this.host.store);
      base.omittedPreviewIds = [...new Set([...(base.omittedPreviewIds ?? []), ...omitted])];
    }
    const summary = { ...base, content, timestamp: Date.now() };
    const record = { runId: job?.runId ?? this.host.getRunId(), owner: this.host.owner, strategy: 'summary',
      fallback: job ? 'maintenance' : this.rejectedItems.has(native.item) ? 'rejected' : 'handoff',
      removedMessages: native.recordIds.length, summaryRecordId: contextRecordId(summary) };
    if (job) {
      job.rebuildOnly = true;
      job.summary = summary;
      job.record = record;
    } else {
      this.host.getCompactions().push(record);
      if (this.host.pendingInputs.has(marker)) this.host.pendingInputs.add(summary);
      this.host.meter.reset();
    }
    return summary;
  }

  cancelBackground(): boolean {
    const job = this.background;
    if (!job) return false;
    job.controller.abort();
    this.background = undefined;
    return true;
  }

  private matchesBackground(job: BackgroundCompaction, messages: AgentMessage[]): boolean {
    return !job.controller.signal.aborted
      && job.identity === this.host.getIdentity()
      && job.thought.generation === this.host.store.settings().generation
      && job.prefix.length > 0
      && job.prefix.every((id, index) => messages[index] && contextRecordId(messages[index]!) === id);
  }

  /** Replace only the snapshotted prefix. The current tail may have grown or had images folded since then. */
  applyBackground(messages: AgentMessage[], runtime: RuntimeSnapshot, records = this.host.getCompactions(), budget?: number): AgentMessage[] {
    const job = this.background;
    if (!job?.summary) return messages;
    this.background = undefined;
    if (!this.matchesBackground(job, messages)) return messages;
    try { job.session?.check(); } catch { return messages; }
    ensureCurrent(this.host.store, job.thought, job.controller.signal);
    if (job.rebuildOnly) {
      const marker = messages.find(isNativeSummary);
      if (!marker) return messages;
      const next = messages.map(message => message === marker ? job.summary! : message);
      if (estimatedContextTokens(next) > (budget ?? this.host.config.limits.contextTokens)) return messages;
      if (this.host.pendingInputs.has(marker)) this.host.pendingInputs.add(job.summary);
      this.host.meter.reset();
      records.push({ ...job.record, beforeTokens: estimatedContextTokens(messages), afterTokens: estimatedContextTokens(next), background: true });
      return next;
    }
    const tail = messages.slice(job.prefix.length);
    const deferredNames = this.host.deferredToolNames?.() ?? new Set<string>();
    const blockedNames = this.host.blockedLoopTools?.() ?? new Set<string>();
    const { system, unloaded } = pruneSystemTools(
      getCurrentSystemMessage(toModelMessages(messages.slice(0, job.prefix.length)))!,
      tail,
      deferredNames,
      blockedNames,
    );
    const cleanedTail = blockedNames.size
      ? tail.flatMap(message => {
          if (message.role !== 'system' || !message.toolsAdded?.length) return [message];
          const keptTools = message.toolsAdded.filter(tool => !deferredNames.has(tool.name) || !blockedNames.has(tool.name));
          if (keptTools.length === message.toolsAdded.length) return [message];
          for (const tool of message.toolsAdded) {
            if (!keptTools.includes(tool) && !unloaded.includes(tool.name)) unloaded.push(tool.name);
          }
          if (!keptTools.length && !message.content) return [];
          return [{ ...message, toolsAdded: keptTools }];
        })
      : tail;
    // Retained deltas before the fresh snapshot are superseded; dropping them prevents dead prefix weight and duplicate upserts.
    const bodyTail = cleanedTail.filter(message => !isRuntimeMessage(message));
    const limit = budget ?? this.host.config.limits.contextTokens;
    const body = [system, job.summary, ...bodyTail];
    const snapshotRuntime = snapshotForTail(runtime, body, limit, limit - estimatedContextTokens(body));
    const next = [...body, runtimeMessage(runtimeUpdate(snapshotRuntime)!)];
    const beforeTokens = estimatedContextTokens(messages); const afterTokens = estimatedContextTokens(next);
    if (afterTokens >= beforeTokens || afterTokens > limit) return messages;
    const summarySources = 'summarySources' in job.summary && Array.isArray(job.summary.summarySources)
      ? job.summary.summarySources.filter((id): id is string => typeof id === 'string')
      : [];
    if (summarySources.length) {
      this.host.store.archiveContext([job.summary], [...new Set([...this.host.getThought().sources, ...summarySources])]);
      this.host.pendingInputs.add(job.summary);
    }
    this.host.meter.reset();
    this.host.setRuntimeSnapshot(snapshotRuntime, next.at(-1)!);
    this.host.syncDeclaredTools?.(next, unloaded);
    records.push({ ...job.record, beforeTokens, afterTokens, background: true, ...(unloaded.length ? { unloadedTools: unloaded } : {}) });
    return next;
  }

  private seedSourcesFor(messages: readonly AgentMessage[]): Map<AgentMessage, string[]> {
    const map = new Map<AgentMessage, string[]>();
    let activeSeedSources: string[] | undefined;
    for (const message of messages) {
      if ('seedEventIds' in message && Array.isArray(message.seedEventIds)) {
        const seedTurnSources = new Set<string>();
        for (const id of message.seedEventIds) if (typeof id === 'string') seedTurnSources.add(id);
        if ('seedActionIds' in message && Array.isArray(message.seedActionIds)) {
          for (const id of message.seedActionIds) {
            if (typeof id !== 'string') continue;
            for (const source of this.host.store.actionById(id)?.sources ?? []) seedTurnSources.add(source);
          }
        }
        activeSeedSources = [...seedTurnSources];
        map.set(message, activeSeedSources);
      } else if (activeSeedSources && (message.role === 'assistant' || message.role === 'toolResult')) {
        map.set(message, activeSeedSources);
      } else {
        activeSeedSources = undefined;
      }
    }
    return map;
  }

  private prune(messages: AgentMessage[], recent: number, thought: ThoughtContext, live = messages) {
    const pruned = pruneToolResults(messages, recent);
    const pendingList: AgentMessage[] = [];
    const seedSources = this.seedSourcesFor(messages);
    const originals = messages.filter((message, i) => {
      const shown = pruned.messages[i]!;
      // Background jobs work on a clone. Check ownership against the live
      // message, and keep both candidates until a decision accepts one.
      if (message.role === 'toolResult' && this.host.pendingInputs.has(live[i]!)) {
        pendingList.push(shown);
        if (shown !== message) this.host.pendingInputs.add(shown);
      }
      return shown !== message;
    });
    if (originals.length) {
      this.host.store.transaction(() => {
        for (const original of originals) {
          const extra = seedSources.get(original);
          this.host.store.archiveContext([original], extra?.length ? [...new Set([...thought.sources, ...extra])] : [...thought.sources]);
        }
      });
    }
    return { ...pruned, pending: pendingList[0], pendingList };
  }

  /** Bring the context under limit: prune old tool results first, and summarize older exchanges only if that is not enough. */
  async shrink(messages: AgentMessage[], limit: number, budget: number, model: Model<any>, runtime: RuntimeSnapshot, signal?: AbortSignal): Promise<{ messages: AgentMessage[]; measured: TokenMeasurement }> {
    const route = modelRoute(model);
    const background = this.background;
    if (background) {
      if (!this.matchesBackground(background, messages)) this.cancelBackground();
      else {
        // Only a full context waits. Ordinary messages keep using the uncompressed history.
        if (!background.summary && this.host.meter.measure(messages, route).tokens > budget) {
          try { await (signal ? waitFor(background.promise, signal) : background.promise); }
          catch { ensureCurrent(this.host.store, this.host.getThought(), signal); }
        }
        ensureCurrent(this.host.store, this.host.getThought(), signal);
        messages = this.applyBackground(messages, runtime, undefined, budget);
      }
    }
    const marker = messages.find(isNativeSummary);
    if (marker && (marker.native.binding !== this.binding(model, this.host.getSubscription()) || this.rejectedItems.has(marker.native.item))) {
      this.cancelBackground();
      const summary = await this.rebuildMarker(marker, model, signal);
      const omitted = new Set(summary.omittedPreviewIds);
      if (omitted.size) this.host.omitEventPreviews(omitted);
      messages = messages.map(message => {
        if (message === marker) return summary;
        const frame = omitted.size ? parseRuntimeMessage(message) : undefined;
        if (!frame) return message;
        const filtered = withoutEventPreviews(frame, omitted);
        if (filtered === frame) return message;
        // Preserve the snapshot's position and whether it still awaits its first decision.
        const next = { ...runtimeMessage(filtered), timestamp: message.timestamp };
        if (this.host.pendingInputs.has(message)) this.host.pendingInputs.add(next);
        return next;
      });
    }
    let measured = this.host.meter.measure(messages, route);
    const before = measured.tokens;
    if (measured.tokens <= limit) return { messages, measured };
    // A continuation may need the space occupied by the previous memory page.
    // pruneToolResults always protects the entire pending tool exchange.
    const last = messages.findLast(message => message.role === 'assistant');
    const paging = measured.tokens > budget && last?.content.some(block => block.type === 'toolCall' && block.name === 'recall');
    const pruned = this.prune(messages, paging ? 0 : Math.min(this.host.config.compaction.keepRecentTokens, budget), this.host.getThought());
    messages = pruned.messages;
    measured = this.host.meter.measure(messages, route);
    if (pruned.changed) this.host.store.log('context_pruned', { runId: this.host.getRunId(), results: pruned.changed, beforeTokens: before, afterTokens: measured.tokens });
    if (measured.tokens > limit) {
      try {
        messages = await this.compact(pruned, runtime, budget, model, signal);
      } catch (error) {
        // Below the full budget, compaction only makes room ahead of time; the request can go on without it.
        if (measured.tokens > budget || signal?.aborted) throw error;
        ensureCurrent(this.host.store, this.host.getThought(), signal);
        this.host.store.log('context_compaction_skipped', { runId: this.host.getRunId(), message: errorText(error) });
      }
      measured = this.host.meter.measure(messages, route);
    }
    return { messages, measured };
  }

  /** All calls, including fallback chunks, share the same model assignment,
   * account binding, cancellation checks and foreground/background budgets. */
  private caller(ownerModel: Model<any>, signal?: AbortSignal, background?: BackgroundCompaction) {
    const { config, store, owner } = this.host;
    const thought = background?.thought ?? this.host.getThought();
    const runId = background?.runId ?? this.host.getRunId();
    const use = modelUse(config, owner);
    const { model, stream } = this.host.summaryBackend ?? { model: ownerModel, stream: this.host.stream };
    const sameRoute = modelRoute(model) === modelRoute(ownerModel);
    const compactionMergeUsers = shouldMergeConsecutiveUsers(use.compaction, model);
    const effectiveCompactionLevel = initialThinkingLevel(model, use.compactionThinkingLevel);
    // Admission can fail before model_request_started identifies the caller.
    const unavailable = (error: unknown) => {
      if (!background) store.log('context_summary_unavailable', { runId, owner });
      return new SummaryRequestFailure(SUMMARY_FAILURE + errorText(error), error);
    };
    let bound: { session?: BoundModelSession } | undefined;
    const bind = () => {
      if (bound) return bound.session;
      try {
        const session = bindModelSession(this.host.credential, use.compaction.apiKeyEnv, background ? undefined : this.host.getSubscription());
        if (background) background.session = session;
        const refused = session && this.policy.blocked(this.host.credential, use.compaction);
        if (refused) throw new Error(`ChatGPT compaction refused: ${refused}. Check the account or model configuration.`);
        bound = { session };
        return session;
      } catch (error) { throw unavailable(error); }
    };
    const send = async (request: AgentMessage[], requestMaxTokens: number, attempt: number, native?: CompactionExchange, rebuilding = false) => {
      const session = bind();
      try {
        if (session) await session.wait(signal);
        ensureCurrent(store, thought, signal);
        session?.ready();
      } catch (error) { throw unavailable(error); }
      let requestInfo: ModelRequest;
      if (background) {
        if (config.limits.maxTurnsPerRun !== null && background.calls >= config.limits.maxTurnsPerRun) throw new Error('The compaction call limit has been reached.');
        background.calls++;
        requestInfo = { ...subscription(use.compaction.apiKeyEnv), callId: store.chargeCall(runId, config.limits.modelCallsPerDay), runId, owner, purpose: 'compaction', provider: model.provider, model: model.id, api: model.api, startedAt: Date.now(), attempt };
        store.log('model_request_started', requestInfo);
      } else {
        // A foreground summary must leave at least one call for the actual decision.
        if (!this.host.canSummarize()) throw new Error('The compaction call limit has been reached.');
        requestInfo = this.host.startRequest(model, 'compaction', attempt);
        this.host.notifyCompacting();
      }
      const finish = (response?: AssistantMessage) => background ? this.host.recordRequestFinished(requestInfo, response, signal?.aborted) : this.host.finishRequest(response, signal?.aborted);
      let response: AssistantMessage;
      try {
        const portable = sameRoute || rebuilding
          ? request
          : portableMessages(request, { flattenToolCalls: requiresThoughtSignatures(model) });
        // Force toolChoice="none" on independent summary models or retries to prevent stray tool calls
        // without busting the same-route prompt cache on the first attempt.
        const toolChoice = !native && !rebuilding && (!sameRoute || attempt > 0) ? 'none' as const : undefined;
        const responseWork = (async () => (await stream(model, normalizeContext({ messages: toModelMessages(portable, { mergeUsers: compactionMergeUsers }) }), {
          ...(session && this.policy.options(session, use.compaction)),
          ...(native && { nativeCompaction: native }),
          apiKey: session ? undefined : this.host.credential(use.compaction.apiKeyEnv),
          reasoning: effectiveCompactionLevel === 'off' ? undefined : effectiveCompactionLevel,
          sessionId: sameRoute && !rebuilding ? this.host.getSessionId() : undefined,
          cacheRetention: use.compaction.cacheRetention ?? 'short',
          ...(toolChoice ? { toolChoice } : {}),
          signal,
          maxTokens: requestMaxTokens,
        })).result())();
        response = await (background && signal ? waitFor(responseWork, signal) : responseWork);
        if (session) await session.wait(signal);
        finish(response);
      } catch (error) {
        finish();
        ensureCurrent(store, thought, signal);
        throw new SummaryRequestFailure(SUMMARY_FAILURE + errorText(error), error, refusedContent(error));
      }
      ensureCurrent(store, thought, signal);
      store.log('context_summary_completed', { ...subscription(use.compaction.apiKeyEnv), runId, callId: requestInfo.callId, owner, attempt, usage: response.usage, stopReason: response.stopReason });
      if (response.stopReason === 'error' && !native?.rejected && refusedContent(response.errorMessage)) {
        throw new SummaryRequestFailure(SUMMARY_FAILURE + response.errorMessage, response.errorMessage, true);
      }
      return response;
    };
    const { budget } = modelBudget(model, use.compactionContextTokens, config.compaction.summaryMaxTokens, config.limits.contextSafetyTokens);
    let chunk = 0;
    const rebuild = (ids: string[]) => rebuildHistory(store, ids, budget, config.compaction.summaryMaxTokens,
      async (messages, limit) => {
        const response = await send(messages, Math.min(model.maxTokens, model.reasoning ? config.compaction.summaryMaxTokens : limit), chunk++, undefined, true);
        if (response.stopReason === 'error' || response.stopReason === 'aborted') {
          throw new SummaryRequestFailure(SUMMARY_FAILURE + (response.errorMessage ?? response.stopReason));
        }
        return response;
      });
    return { send, session: bind, rebuild };
  }

  private async compact(
    { messages, pending, pendingList = pending ? [pending] : [] }: { messages: AgentMessage[]; pending?: AgentMessage; pendingList?: AgentMessage[] },
    runtime: RuntimeSnapshot,
    budget: number,
    ownerModel: Model<any>,
    signal?: AbortSignal,
    background?: BackgroundCompaction,
    keepRecentTokens?: number,
    options?: { excludeRecent?: boolean },
  ): Promise<AgentMessage[]> {
    const thought = background?.thought ?? this.host.getThought();
    const meter = background?.meter ?? this.host.meter;
    const runId = background?.runId ?? this.host.getRunId();
    const { config, store, owner } = this.host;
    const use = modelUse(config, owner);
    const model = this.host.summaryBackend?.model ?? ownerModel;
    const { window } = modelBudget(model, use.compactionContextTokens, config.compaction.summaryMaxTokens, config.limits.contextSafetyTokens);
    const summaryLimit = config.compaction.summaryMaxTokens;
    // On an overflow retry, shorten every pending recall result BEFORE splitting
    // so parallel large recalls neither fail compactionSplit prematurely nor survive unshortened.
    const shortened = new Map<AgentMessage, AgentMessage>();
    const shortenedOriginals: AgentMessage[] = [];
    if (keepRecentTokens === 0 && pendingList.length) {
      for (const item of pendingList) {
        if (item.role !== 'toolResult') continue;
        const text = recallPreview(item, contextRecordId(item), 100);
        const block = item.content[0];
        if (text && block?.type === 'text' && text.length < block.text.length) {
          shortened.set(item, { ...item, content: [{ type: 'text' as const, text }] });
          shortenedOriginals.push(item);
        }
      }
    }
    const workingMessages = shortened.size ? messages.map(message => shortened.get(message) ?? message) : messages;
    const effectivePending = pending ? (shortened.get(pending) ?? pending) : undefined;
    const commitShortened = () => {
      if (shortenedOriginals.length) store.archiveContext(shortenedOriginals, []);
      for (const preview of shortened.values()) this.host.pendingInputs.add(preview);
    };
    // A single long observation can accumulate several state changes without any
    // older exchange to summarize. Keep its calls, receipts and tool declarations intact.
    if (!background && (workingMessages.filter(isRuntimeMessage).length > 1 || shortened.size > 0)) {
      const body = workingMessages.filter(message => !isRuntimeMessage(message));
      const latest = body.findLastIndex(message => message.role === 'observation');
      if (latest >= 0 && latest === body.findIndex(message => message.role !== 'system')) {
        const state = snapshotForTail(runtime, body, budget, budget - estimatedContextTokens(body));
        const next = [...body, runtimeMessage(runtimeUpdate(state)!)];
        const after = estimatedContextTokens(next);
        if (after <= budget && after < estimatedContextTokens(messages)) {
          ensureCurrent(store, thought, signal);
          commitShortened();
          this.host.meter.reset();
          this.host.setRuntimeSnapshot(state, next.at(-1)!);
          return next;
        }
      }
    }
    // Carry exclusions across later successful cuts while the events can still
    // appear in the recent window. Apply them before any warm summary request.
    const omitted = omittedPreviewIds(workingMessages);
    if (omitted.size) {
      const recent = new Set(((runtime.recentEvents ?? []) as { id: string }[]).map(event => event.id));
      for (const id of omitted) if (!recent.has(id)) omitted.delete(id);
      runtime = withoutEventPreviews(runtime, omitted);
    }
    let snapshotRuntime: RuntimeSnapshot;
    const { system, pinned, removed, kept } = compactionSplit(
      workingMessages, Math.min(keepRecentTokens ?? config.compaction.keepRecentTokens, budget), budget, summaryLimit + 100,
      owner === 'review', {
        supersedes: isRuntimeMessage,
        pending: effectivePending,
        snapshot: (tail, available) => {
          snapshotRuntime = snapshotForTail(runtime, tail, budget, available);
          return runtimeMessage(runtimeUpdate(snapshotRuntime)!);
        },
      },
    );
    if (!removed.length) throw new Error('No older exchanges can be safely compacted; reduce the latest input or increase the context budget.');
    const pendingIds = background ? new Set([...this.host.pendingInputs].map(contextRecordId)) : undefined;
    const isPending = (message: AgentMessage) => this.host.pendingInputs.has(message) || Boolean(pendingIds?.has(contextRecordId(message)));
    const seedSources = this.seedSourcesFor(removed);
    const carriedSources = new Set<string>();
    const ids: string[] = [];
    store.transaction(() => {
      for (const message of removed) {
        const seedExtra = seedSources.get(message);
        if (seedExtra) {
          if ('seedEventIds' in message && isPending(message)) {
            for (const id of seedExtra) carriedSources.add(id);
          }
          ids.push(...store.archiveContext([message], [...new Set([...thought.sources, ...seedExtra])]));
        } else {
          const carried = 'summarySources' in message && Array.isArray(message.summarySources)
            ? message.summarySources.filter((id): id is string => typeof id === 'string')
            : [];
          if (carried.length && isPending(message)) for (const id of carried) carriedSources.add(id);
          ids.push(...store.archiveContext([message], carried.length ? [...new Set([...thought.sources, ...carried])] : [...thought.sources]));
        }
      }
    });
    const carriedList = [...carriedSources];
    const identity = this.host.getIdentity(), route = modelRoute(model);
    let refusal = this.priorRefusal(ids, route, thought.generation);
    // `removed` skips system messages, such as a tool loaded mid-history; count the prefix by position so it ends on a whole exchange.
    if (background) background.prefix = background.original.slice(0, messages.indexOf(removed.at(-1)!) + 1).map(contextRecordId);
    const { framing, references, reserve } = summaryEnvelope(ids);
    const outputLimit = summaryLimit - reserve;
    if (outputLimit < 64) throw new Error('The summary token limit is too small to retain the required source references.');
    const target = Math.floor(outputLimit * 0.6);
    const instructions = renderCompactionTaskPrompt({
      target,
      outputLimit,
      removedCount: removed.length,
      hasPinned: pinned.length > 0,
      recentIds: ids.slice(-12),
    });
    const directive: Message = { role: 'user', content: instructions, timestamp: Date.now() };
    // With room for only one summary call, spend it on the older history alone.
    const canCheckRefusal = (config.limits.maxTurnsPerRun ?? Infinity) >= (background ? 2 : 3);
    const history = [system, ...pinned, ...removed, directive];
    let request: AgentMessage[] = [system, ...pinned, ...removed, ...kept, directive];
    const fits = (candidate: AgentMessage[]) => meter.measure(candidate, route).tokens + summaryLimit + config.limits.contextSafetyTokens <= window;
    let includedRecentContext = !refusal && canCheckRefusal && !effectivePending && !options?.excludeRecent
      && inlineBinaryBytes(request) <= DEFAULT_MAX_REQUEST_IMAGE_BYTES && fits(request);
    if (!includedRecentContext) request = history;
    if (options?.excludeRecent && inlineBinaryBytes(request) > 0) {
      request = foldImages(request, this.host.imageViewer, OMITTED_PAYLOAD_TOO_LARGE).messages;
    }
    const deferredNames = this.host.deferredToolNames?.() ?? new Set<string>();
    const blockedNames = this.host.blockedLoopTools?.() ?? new Set<string>();
    const { system: nextSystem, unloaded } = background
      ? { system, unloaded: [] as string[] }
      : pruneSystemTools(system, kept, deferredNames, blockedNames);
    const replacement = (text: string, native?: NativeCheckpoint, framed = false) => {
      const summary: ContinuitySummary & { native?: NativeCheckpoint } = {
        role: 'user',
        content: framed ? text : framing + text + references,
        timestamp: Date.now(),
        ...(native && { native }),
        ...(omitted.size && { omittedPreviewIds: [...omitted] }),
        ...(carriedList.length ? { summarySources: carriedList } : {}),
      };
      const compacted = [nextSystem, ...pinned, summary, ...kept];
      const before = estimatedContextTokens(messages); const after = estimatedContextTokens(compacted);
      return after < before && after <= budget ? { summary, compacted, before, after } : undefined;
    };
    let result: ReturnType<typeof replacement>; let truncated = false; let transient = false;
    let failure = 'The history to consolidate exceeds the context budget; a continuity summary cannot be generated safely.';
    let attempts = 1 + config.compaction.retries;
    const caller = this.caller(ownerModel, signal, background);
    const outputTokens = (candidate: AgentMessage[]) => {
      const availableOutput = Math.max(outputLimit, window - meter.measure(candidate, route).tokens - config.limits.contextSafetyTokens);
      return Math.min(
        model.maxTokens,
        model.reasoning ? Math.max(outputLimit, Math.min(Math.max(use.limits.outputReserveTokens, outputLimit * 2), availableOutput)) : outputLimit,
      );
    };
    const refuse = (error: unknown) => {
      if (!(error instanceof SummaryRequestFailure) || !error.refused) throw error;
      refusal = includedRecentContext ? 'withRecent' : 'history';
      this.refusedPrefix = { identity, generation: thought.generation, route, ids, scope: refusal };
      if (includedRecentContext) {
        // The waiting observation may be the only refused input. Check once
        // without the retained tail, independently of ordinary retries.
        request = history;
        includedRecentContext = false;
        attempts++;
        transient = false;
        failure = 'No room remained to summarize the older exchanges separately.';
      } else {
        store.log('context_summary_refused', { removedMessages: removed.length, keptMessages: kept.length });
      }
    };
    const previous = removed.find(isNativeSummary)?.native;
    const binding = refusal !== 'history' && this.nativeRoute(ownerModel) && (background || this.host.canSummarize())
      ? this.binding(ownerModel, caller.session()) : undefined;
    let fallback: string | undefined;
    if (refusal !== 'history' && (binding || previous)) {
      const sized = fits(request), withRecent = includedRecentContext;
      // Neither path below sends the retained tail.
      includedRecentContext = false;
      const checkpoint = extendHistory(store, previous, ids.filter((_, i) => !isNativeSummary(removed[i]!)),
        removed.reduce((sum, message) => sum + (isNativeSummary(message) ? 0 : messageTokens(message)), 0));
      // Trigger on the cut alone. Including the retained tail here would cause
      // observations and actions to be replayed both inside and after the item.
      const prefix = [system, ...removed];
      const due = historyDue(checkpoint, budget, config.memory.retentionDays);
      try {
        if (binding && (!previous || previous.binding === binding) && !due && fits(prefix)
          && !options?.excludeRecent && inlineBinaryBytes(prefix) <= DEFAULT_MAX_REQUEST_IMAGE_BYTES) {
          const exchange: CompactionExchange = { trigger: true, previous: previous?.item };
          const response = await caller.send(prefix, outputTokens(prefix), 0, exchange);
          if (exchange.rejected) {
            if (exchange.rejected === 'trigger') this.refusedBinding = binding;
            fallback = 'rejected';
          } else if (response.stopReason === 'error' || response.stopReason === 'aborted') {
            throw new SummaryRequestFailure(SUMMARY_FAILURE + (response.errorMessage ?? response.stopReason));
          } else if (exchange.result && response.stopReason === 'stop' && !response.content.some(item => item.type === 'toolCall')) {
            const tokens = Math.max(64, response.usage.output, Math.ceil(exchange.result.encrypted_content.length / 4));
            result = replacement('[Native continuity checkpoint]', { ...checkpoint, binding, item: exchange.result, tokens });
          }
          if (!result) fallback ??= 'unusable';
        }
        if (!result && (previous || fallback || !sized)) {
          fallback ??= due ? 'maintenance' : !sized ? 'window' : 'handoff';
          result = replacement(await caller.rebuild(checkpoint.recordIds), undefined, true);
          if (!result) throw new Error('The rebuilt summary does not fit the working context.');
        }
        if (result) failure = '';
        else includedRecentContext = withRecent;
      } catch (error) { refuse(error); }
    }
    for (let attempt = 0; refusal !== 'history' && !result && attempt < attempts; attempt++) {
      if (!fits(request)) {
        if (background && refusal === 'withRecent') return messages;
        break;
      }
      if (!background && !this.host.canSummarize()) break;
      let response: AssistantMessage;
      try { response = await caller.send(request, outputTokens(request), attempt); }
      catch (error) { refuse(error); continue; }
      transient = response.stopReason === 'error' || response.stopReason === 'aborted';
      const summary = summaryText(response, outputLimit);
      const text = summary.text;
      result = text ? replacement(text) : undefined;
      truncated = summary.truncated;
      failure = result ? '' : text ? 'The continuity summary did not reduce the context or still exceeds the budget.' : SUMMARY_FAILURE + (response.errorMessage ?? response.stopReason);
      // The subscription transport owns its authentication retry. A stall has already spent the full idle interval.
      if (transient && (caller.session() || response.rawStopReason === 'model_idle_timeout')) break;
      if (!result && transient && isOverflow(response, window) && (includedRecentContext || inlineBinaryBytes(request) > 0)) {
        const reduced = foldImages(history, this.host.imageViewer, OMITTED_PAYLOAD_TOO_LARGE).messages;
        if (fits(reduced)) { request = reduced; includedRecentContext = false; }
      }
    }
    if (refusal === 'history') {
      // Idle maintenance cannot spend history to make room ahead of time.
      if (background) return messages;
      for (const id of refusedEvents(removed, store)) omitted.add(id);
      snapshotRuntime = withoutEventPreviews(snapshotRuntime!, omitted);
      kept[kept.length - 1] = runtimeMessage(runtimeUpdate(snapshotRuntime)!);
      result = replacement(REFUSED_SUMMARY);
      if (!result) throw new SummaryRequestFailure('The refusal note does not fit the context budget.');
      failure = '';
      truncated = false;
    } else if (transient) throw new SummaryRequestFailure(failure);
    else if (!result) { result = replacement(setAsideSummary(removed, ids, outputLimit, failure, this.host.config.timeZone)); truncated = false; }
    if (!result) throw new Error(failure);
    ensureCurrent(store, thought, signal);
    const record = { runId, owner, provider: model.provider, model: model.id,
      strategy: isNativeSummary(result.summary) ? 'native' : 'summary', ...(fallback && { fallback }),
      beforeTokens: result.before, afterTokens: result.after, removedMessages: removed.length, includedRecentContext, ...(truncated ? { truncated } : {}), ...(failure ? { setAside: failure } : {}), ...(unloaded.length ? { unloadedTools: unloaded } : {}), firstKeptRecordId: kept[0] ? contextRecordId(kept[0]) : undefined, summaryRecordId: contextRecordId(result.summary) };
    if (background) { background.summary = result.summary; background.record = record; }
    else {
      commitShortened();
      store.archiveContext([result.summary], carriedList.length ? [...new Set([...thought.sources, ...carriedList])] : [...thought.sources]);
      if (carriedList.length) this.host.pendingInputs.add(result.summary);
      this.host.meter.reset();
      this.host.setRuntimeSnapshot(snapshotRuntime!, result.compacted.at(-1)!);
      this.host.syncDeclaredTools?.(result.compacted, unloaded);
      this.host.getCompactions().push(record);
    }
    return result.compacted;
  }

  /**
   * Recover once from provider context-window overflow, request-body 413 overflow, or truncated output before any tool
   * call was dispatched. Silent overflows only reset the meter; HTTP 413 folds inline binary payloads first (preserving
   * warm text history when binary data dominated the request), and token/text overflows prune and compact older history
   * before retrying once if the request actually shrank (ADR-0008).
   */
  async recoverOverflow(params: {
    last: AssistantMessage | undefined;
    preempted: boolean;
    signal: AbortSignal;
    model: Model<any>;
    budget: { window: number; budget: number };
    messages: AgentMessage[];
    applyShrunk: (shrunk: AgentMessage[]) => void;
    continueRun: () => Promise<boolean>;
  }): Promise<boolean> {
    const { last, preempted, signal, model, budget: { window, budget }, messages: current, applyShrunk, continueRun } = params;
    if (!last || preempted || signal.aborted) return false;
    const { config, store, owner } = this.host;
    const desiredMaxOutput = Math.min(modelUse(config, owner).limits.outputReserveTokens, model.maxTokens);
    const payloadTooLarge = isPayloadTooLarge(last);
    const overflow = isOverflow(last, window);
    const recoverableLength = !overflow && isRecoverableLength(last, desiredMaxOutput);
    if (!overflow && !recoverableLength) return false;
    if (overflow && last.stopReason === 'stop') {
      this.host.meter.reset();
      store.log('context_overflow_silent', { runId: this.host.getRunId(), owner, provider: model.provider, model: model.id, inputTokens: last.usage.input + last.usage.cacheRead, contextWindow: window });
      return false;
    }
    // Never discard or retry a turn that emitted tool calls whose outcomes may already exist (ADR-0008).
    if (last.content.some(block => block.type === 'toolCall')) return false;
    const base = current.at(-1) === last ? current.slice(0, -1) : current.slice();
    if (!base.length || base.at(-1)?.role === 'assistant' || base.every(item => item.role === 'system')) return false;
    const before = estimatedContextTokens(base);
    const beforeBytes = serializedPayloadBytes(base);
    this.host.meter.reset();
    let shrunk = base;
    let foldedImages = 0;
    let foldedMedia = 0;
    if (payloadTooLarge) {
      const folded = foldImages(shrunk, this.host.imageViewer, OMITTED_PAYLOAD_TOO_LARGE);
      shrunk = folded.messages;
      foldedImages = folded.changed;
      foldedMedia = folded.media;
    }
    const afterFoldBytes = serializedPayloadBytes(shrunk);
    const binaryDropSufficient = payloadTooLarge && (foldedImages > 0 || foldedMedia > 0) && afterFoldBytes <= beforeBytes * 0.7;
    if (!binaryDropSufficient) {
      const pruned = this.prune(shrunk, Math.min(2000, Math.floor(config.compaction.keepRecentTokens / 2)), this.host.getThought());
      shrunk = pruned.messages;
      try {
        shrunk = await this.compact(pruned, this.host.runtimeContext(false), budget, model, signal, undefined, 0, { excludeRecent: payloadTooLarge });
      } catch (error) {
        if (signal.aborted || error instanceof SummaryRequestFailure) throw error;
        ensureCurrent(store, this.host.getThought(), signal);
      }
    }
    const after = estimatedContextTokens(shrunk);
    const afterBytes = serializedPayloadBytes(shrunk);
    if (after >= before && (!payloadTooLarge || afterBytes >= beforeBytes)) return false;
    applyShrunk(shrunk);
    if (!await continueRun()) return false;
    store.log('context_overflow_recovered', {
      runId: this.host.getRunId(),
      owner,
      reason: payloadTooLarge ? 'payload_too_large' : overflow ? 'overflow' : 'length',
      errorMessage: last.errorMessage,
      beforeTokens: before,
      afterTokens: after,
      ...(payloadTooLarge ? { beforeBytes, afterBytes, ...(foldedImages ? { foldedImages } : {}), ...(foldedMedia ? { foldedMedia } : {}) } : {}),
    });
    return true;
  }

  /** Start one summary of an idle snapshot. It keeps running while new thoughts append to the live context. */
  async consolidate(params: {
    isBusy: () => boolean;
    prepare: (generation: number) => void;
    getModel: () => Model<any>;
    getMessages: () => AgentMessage[];
    budget: (model: Model<any>) => { budget: number };
    saveIdleContext: (messages: AgentMessage[], records: Record<string, unknown>[]) => void;
  }): Promise<void> {
    if (this.background) return this.background.promise;
    if (params.isBusy()) return Promise.resolve();
    const { config, store, meter } = this.host;
    const generation = store.settings().generation;
    params.prepare(generation);
    const model = params.getModel();
    const { budget } = params.budget(model);
    const limit = Math.floor(budget * config.compaction.idleRatio);
    const currentMessages = params.getMessages();
    const marker = currentMessages.find(isNativeSummary);
    const maintenance = marker && historyDue(marker.native, budget, config.memory.retentionDays);
    if (!maintenance && meter.measure(currentMessages, modelRoute(model)).tokens <= limit) return Promise.resolve();
    const original = structuredClone(currentMessages);
    const runtime = this.host.runtimeContext();
    const job: BackgroundCompaction = {
      identity: this.host.getIdentity(),
      thought: { generation, sources: new Set(this.host.getThought().sources), triggers: new Set(), lifeOnly: false },
      runId: crypto.randomUUID(),
      controller: new AbortController(),
      meter: new TokenMeter(structuredClone(meter.anchor)),
      original,
      prefix: [], calls: 0,
      promise: Promise.resolve(),
    };
    this.background = job;
    job.promise = (async () => {
      ensureCurrent(store, job.thought, job.controller.signal);
      const pruned = this.prune(original, Math.min(config.compaction.keepRecentTokens, budget), job.thought, currentMessages);
      if (maintenance && job.meter.measure(original, modelRoute(model)).tokens <= limit) {
        const saved = original.find(isNativeSummary)!;
        job.prefix = original.slice(0, original.indexOf(saved) + 1).map(contextRecordId);
        await this.rebuildMarker(saved, model, job.controller.signal, job);
      } else if (job.meter.measure(pruned.messages, modelRoute(model)).tokens <= limit) {
        this.background = undefined;
        meter.reset();
        // Use the live, unchanged input objects so pending presentation survives a prune-only pass.
        params.saveIdleContext(pruned.messages.map((item, i) => item === original[i] ? currentMessages[i]! : item), []);
        return;
      } else await this.compact(pruned, runtime, budget, model, job.controller.signal, job);
      if (this.background === job && !job.summary) this.background = undefined;
      // A running request owns its transcript until its next boundary. Idle completion can commit now.
      if (this.background === job && !params.isBusy()) {
        const records: Record<string, unknown>[] = [];
        const messages = this.applyBackground(params.getMessages(), this.host.runtimeContext(), records, budget);
        if (records.length) params.saveIdleContext(messages, records);
      }
    })().catch(error => { if (this.background === job) this.background = undefined; throw error; });
    return job.promise;
  }
}
