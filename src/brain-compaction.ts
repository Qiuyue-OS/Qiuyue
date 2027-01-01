import { subscription } from './oauth-store.js';
import { bindModelSession, SubscriptionPolicy, type BoundModelSession } from './subscription.js';
import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import { contentText, getCurrentSystemMessage, isContextOverflow, isRecoverableLength, normalizeContext, type AssistantMessage, type Message, type Model } from '@earendil-works/pi-ai';
import type { Config } from './config.js';
import type { CredentialReader } from './credentials.js';
import { errorText } from './domain.js';
import { ModelRequestError, SUMMARY_FAILURE } from './failure-policy.js';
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
  messageTokens,
  type ContinuitySummary,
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
import { waitFor } from './async.js';
import { initialThinkingLevel, modelBudget, modelRoute, modelUse, requiresThoughtSignatures, shouldMergeConsecutiveUsers, type ModelOwner } from './model-config.js';
import { observedEventIds, omittedPreviewIds, runtimeMessage, snapshotForTail } from './brain-observation.js';
import { RunRequests } from './brain-requests.js';

interface BackgroundCompaction {
  session?: BoundModelSession;
  identity: string;
  thought: ThoughtContext;
  requests: RunRequests;
  controller: AbortController;
  meter: TokenMeter;
  original: AgentMessage[];
  prefix: string[];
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
  getRequests(): RunRequests;
  getThought(): ThoughtContext;
  getCompactions(): Record<string, unknown>[];
  setRuntimeSnapshot(snapshot: RuntimeSnapshot, message: AgentMessage): void;
  readonly pendingInputs: Set<AgentMessage>;
  notifyCompacting(): void;
  runtimeContext(thinking?: boolean): RuntimeSnapshot;
  imageViewer?(label: string): string | undefined;
  deferredToolNames?(): ReadonlySet<string>;
  syncDeclaredTools?(messages: AgentMessage[]): void;
}

const OMITTED_PAYLOAD_TOO_LARGE: string = RUNTIME_FRAMES.omittedPayloadTooLargePrefix;
const REFUSED_SUMMARY = 'This part could not be summarized because the provider refused it.';

interface SummaryRequest {
  messages: AgentMessage[];
  inputTokens: number;
  maxTokens: number;
}

/** Only a refusal of history alone excludes previews, never the retained tail. */
function refusedEvents(history: AgentMessage[]) {
  const ids = observedEventIds(history);
  for (const message of history) {
    const recent = parseRuntimeMessage(message)?.recentEvents;
    if (Array.isArray(recent)) for (const event of recent) ids.add(event.id);
  }
  return ids;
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
  constructor(private readonly host: CompactionHost) {}

  get hasReadySummary(): boolean { return Boolean(this.background?.summary); }

  private priorRefusal(ids: string[], route: string, generation: number) {
    const prior = this.refusedPrefix;
    return prior?.identity === this.host.getIdentity() && prior.generation === generation
      && prior.route === route && prior.ids.every((id, index) => id === ids[index]) ? prior.scope : undefined;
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
    const tail = messages.slice(job.prefix.length);
    const deferredNames = this.host.deferredToolNames?.() ?? new Set<string>();
    const { system, unloaded } = pruneSystemTools(
      getCurrentSystemMessage(messages.slice(0, job.prefix.length))!,
      tail,
      deferredNames,
    );
    // Retained deltas before the fresh snapshot are superseded; dropping them prevents dead prefix weight and duplicate upserts.
    const bodyTail = tail.filter(message => !isRuntimeMessage(message));
    const limit = budget ?? this.host.config.limits.contextTokens;
    const body = [system, job.summary, ...bodyTail];
    const bodyCost = estimatedContextTokens(body);
    const snapshotRuntime = snapshotForTail(runtime, body, limit, limit - bodyCost);
    const frame = runtimeMessage(runtimeUpdate(snapshotRuntime)!);
    const next = [...body, frame];
    const beforeTokens = estimatedContextTokens(messages); const afterTokens = bodyCost + messageTokens(frame);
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
    this.host.syncDeclaredTools?.(next);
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
    let measured: TokenMeasurement | undefined;
    const background = this.background;
    if (background) {
      if (!this.matchesBackground(background, messages)) this.cancelBackground();
      else {
        // Only a full context waits. Ordinary messages keep using the uncompressed history.
        if (!background.summary) {
          measured = this.host.meter.measure(messages, route);
          if (measured.tokens > budget) {
            try { await (signal ? waitFor(background.promise, signal) : background.promise); }
            catch { ensureCurrent(this.host.store, this.host.getThought(), signal); }
          }
        }
        ensureCurrent(this.host.store, this.host.getThought(), signal);
        const next = this.applyBackground(messages, runtime, undefined, budget);
        if (next !== messages) measured = undefined;
        messages = next;
      }
    }
    measured ??= this.host.meter.measure(messages, route);
    const before = measured.tokens;
    if (measured.tokens <= limit) return { messages, measured };
    // A continuation may need the space occupied by the previous memory page.
    // pruneToolResults always protects the entire pending tool exchange.
    const last = messages.findLast(message => message.role === 'assistant');
    const paging = measured.tokens > budget && last?.content.some(block => block.type === 'toolCall' && block.name === 'recall');
    const pruned = this.prune(messages, paging ? 0 : Math.min(this.host.config.compaction.keepRecentTokens, budget), this.host.getThought());
    messages = pruned.messages;
    if (pruned.changed) {
      measured = this.host.meter.measure(messages, route);
      this.host.store.log('context_pruned', { runId: this.host.getRequests().runId, results: pruned.changed, beforeTokens: before, afterTokens: measured.tokens });
    }
    if (measured.tokens > limit) {
      try {
        messages = await this.compact(pruned, runtime, budget, model, signal);
        measured = this.host.meter.measure(messages, route);
      } catch (error) {
        // Below the full budget, compaction only makes room ahead of time; the request can go on without it.
        if (measured.tokens > budget || signal?.aborted) throw error;
        ensureCurrent(this.host.store, this.host.getThought(), signal);
        this.host.store.log('context_compaction_skipped', { runId: this.host.getRequests().runId, message: errorText(error) });
      }
    }
    return { messages, measured };
  }

  /** Summary attempts share one account and the foreground or background call budget. */
  private caller(ownerModel: Model<any>, requests: RunRequests, signal?: AbortSignal, background?: BackgroundCompaction) {
    const { config, store, owner } = this.host;
    const thought = background?.thought ?? this.host.getThought();
    const { runId } = requests;
    const use = modelUse(config, owner);
    const { model, stream } = this.host.summaryBackend ?? { model: ownerModel, stream: this.host.stream };
    const sameRoute = modelRoute(model) === modelRoute(ownerModel);
    const compactionMergeUsers = shouldMergeConsecutiveUsers(use.compaction, model);
    const effectiveCompactionLevel = initialThinkingLevel(model, use.compactionThinkingLevel);
    const unavailable = (error: unknown) => new ModelRequestError(SUMMARY_FAILURE + errorText(error), error);
    let bound: { session?: BoundModelSession } | undefined;
    const bind = () => {
      if (bound) return bound.session;
      // Include admission failures before a foreground summary can start its request.
      if (!background) this.host.notifyCompacting();
      try {
        const session = bindModelSession(this.host.credential, use.compaction.apiKeyEnv, requests.session);
        if (background) background.session = session;
        const refused = session && this.policy.blocked(this.host.credential, use.compaction);
        if (refused) throw new Error(`ChatGPT compaction refused: ${refused}. Check the account or model configuration.`);
        bound = { session };
        return session;
      } catch (error) { throw unavailable(error); }
    };
    return async ({ messages: request, maxTokens }: SummaryRequest, attempt: number) => {
      const session = bind();
      try {
        if (session) await session.wait(signal);
        ensureCurrent(store, thought, signal);
        session?.ready();
      } catch (error) { throw unavailable(error); }
      const requestInfo = requests.start(model, 'compaction', attempt);
      let response: AssistantMessage;
      try {
        const portable = sameRoute
          ? request
          : portableMessages(request, { flattenToolCalls: requiresThoughtSignatures(model) });
        // Force toolChoice="none" on independent summary models or retries to prevent stray tool calls
        // without busting the same-route prompt cache on the first attempt.
        const toolChoice = !sameRoute || attempt > 0 ? 'none' as const : undefined;
        const responseWork = (async () => (await stream(model, normalizeContext({ messages: toModelMessages(portable, { mergeUsers: compactionMergeUsers }) }), {
          ...(session && this.policy.options(session, use.compaction)),
          apiKey: session ? undefined : this.host.credential(use.compaction.apiKeyEnv),
          reasoning: effectiveCompactionLevel === 'off' ? undefined : effectiveCompactionLevel,
          sessionId: sameRoute ? this.host.getSessionId() : undefined,
          cacheRetention: use.compaction.cacheRetention ?? 'short',
          ...(toolChoice ? { toolChoice } : {}),
          signal,
          maxTokens,
        })).result())();
        response = await (background && signal ? waitFor(responseWork, signal) : responseWork);
        if (session) await session.wait(signal);
        requests.finish(response);
      } catch (error) {
        requests.finish(undefined, signal?.aborted);
        ensureCurrent(store, thought, signal);
        throw unavailable(error);
      }
      ensureCurrent(store, thought, signal);
      store.log('context_summary_completed', { ...subscription(use.compaction.apiKeyEnv), runId, callId: requestInfo.callId, owner, attempt, usage: response.usage, stopReason: response.stopReason });
      if (response.stopReason === 'error' || response.stopReason === 'aborted') {
        const reason = response.errorMessage ?? response.stopReason;
        throw new ModelRequestError(SUMMARY_FAILURE + reason, reason, response);
      }
      return response;
    };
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
    const requests = background?.requests ?? this.host.getRequests();
    const { runId } = requests;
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
        const bodyCost = estimatedContextTokens(body);
        const state = snapshotForTail(runtime, body, budget, budget - bodyCost);
        const frame = runtimeMessage(runtimeUpdate(state)!);
        const next = [...body, frame];
        const after = bodyCost + messageTokens(frame);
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
    const instructions = renderCompactionTaskPrompt({
      outputLimit,
      removedCount: removed.length,
      hasPinned: pinned.length > 0,
      recentIds: ids.slice(-12),
    });
    const directive: Message = { role: 'user', content: instructions, timestamp: Date.now() };
    // With room for only one summary call, spend it on the older history alone.
    const reserveCall = background ? 0 : 1;
    const plan = (messages: AgentMessage[]): SummaryRequest | undefined => {
      const inputTokens = meter.measure(messages, route).tokens;
      const room = window - config.limits.contextSafetyTokens - inputTokens;
      if (room < summaryLimit) return;
      const target = model.reasoning ? Math.max(use.limits.outputReserveTokens, outputLimit * 2) : outputLimit;
      return { messages, inputTokens, maxTokens: Math.min(model.maxTokens, target, room) };
    };
    const history = [system, ...pinned, ...removed, directive];
    let request: SummaryRequest | undefined;
    if (!refusal && requests.remaining >= reserveCall + 2 && !effectivePending && !options?.excludeRecent && kept.length) {
      const full = [system, ...pinned, ...removed, ...kept, directive];
      if (inlineBinaryBytes(full) <= DEFAULT_MAX_REQUEST_IMAGE_BYTES) request = plan(full);
    }
    let includedRecentContext = !!request;
    if (!request && refusal !== 'history') {
      request = plan(options?.excludeRecent ? foldImages(history, this.host.imageViewer, OMITTED_PAYLOAD_TOO_LARGE).messages : history);
    }
    const deferredNames = this.host.deferredToolNames?.() ?? new Set<string>();
    const { system: nextSystem, unloaded } = background
      ? { system, unloaded: [] as string[] }
      : pruneSystemTools(system, kept, deferredNames);
    const before = estimatedContextTokens(messages);
    const replacement = (text: string) => {
      const summary: ContinuitySummary = {
        role: 'user',
        content: framing + text + references,
        timestamp: Date.now(),
        ...(omitted.size && { omittedPreviewIds: [...omitted] }),
        ...(carriedList.length ? { summarySources: carriedList } : {}),
      };
      const compacted = [nextSystem, ...pinned, summary, ...kept];
      const after = estimatedContextTokens(compacted);
      return after < before && after <= budget ? { summary, compacted, before, after } : undefined;
    };
    let result;
    let truncated = false;
    let failure = 'The history to consolidate exceeds the context budget; a continuity summary cannot be generated safely.';
    let attempts = 1 + config.compaction.retries;
    const send = this.caller(ownerModel, requests, signal, background);
    for (let attempt = 0; refusal !== 'history' && !result && attempt < attempts; attempt++) {
      if (!request || requests.remaining <= reserveCall) {
        if (background && refusal === 'withRecent') return messages;
        break;
      }
      let response: AssistantMessage;
      try {
        response = await send(request, attempt);
      } catch (error) {
        if (!(error instanceof ModelRequestError)) throw error;
        if (error.failure.refused) {
          refusal = includedRecentContext ? 'withRecent' : 'history';
          this.refusedPrefix = { identity, generation: thought.generation, route, ids, scope: refusal };
          if (!includedRecentContext) {
            store.log('context_summary_refused', { removedMessages: removed.length, keptMessages: kept.length });
            break;
          }
          // Check the history alone once, independently of the output retry limit.
          request = plan(history);
          includedRecentContext = false;
          attempts++;
          failure = 'No room remained to summarize the older exchanges separately.';
          continue;
        }
        // The SDK owns transport retries. Never send an unchanged rejected request again.
        const { overflow } = error.failure;
        if (!overflow || attempt + 1 >= attempts || requests.remaining <= reserveCall) throw error;
        const folded = foldImages(includedRecentContext ? history : request.messages, this.host.imageViewer, OMITTED_PAYLOAD_TOO_LARGE);
        if (!includedRecentContext && !folded.changed && !folded.media) throw error;
        const smaller = plan(folded.messages);
        if (!smaller || (overflow === 'payload_too_large'
          ? serializedPayloadBytes(smaller.messages) >= serializedPayloadBytes(request.messages)
          : smaller.inputTokens >= request.inputTokens)) throw error;
        request = smaller;
        includedRecentContext = false;
        continue;
      }
      const written = response.content.some(item => item.type === 'toolCall') ? '' : contentText(response.content).trim();
      const text = fitLines(written, outputLimit, response.stopReason === 'stop');
      result = text ? replacement(text) : undefined;
      truncated = text !== written;
      failure = result ? '' : text ? 'The continuity summary did not reduce the context or still exceeds the budget.' : SUMMARY_FAILURE + (response.errorMessage ?? response.stopReason);
    }
    if (refusal === 'history') {
      // Idle maintenance cannot spend history to make room ahead of time.
      if (background) return messages;
      for (const id of refusedEvents(removed)) omitted.add(id);
      snapshotRuntime = withoutEventPreviews(snapshotRuntime!, omitted);
      kept[kept.length - 1] = runtimeMessage(runtimeUpdate(snapshotRuntime)!);
      result = replacement(REFUSED_SUMMARY);
      if (!result) throw new ModelRequestError('The refusal note does not fit the context budget.');
      failure = '';
      truncated = false;
    } else if (!result) { result = replacement(setAsideSummary(removed, ids, outputLimit, failure, this.host.config.timeZone)); truncated = false; }
    if (!result) throw new Error(failure);
    ensureCurrent(store, thought, signal);
    const record = { runId, owner, provider: model.provider, model: model.id,
      strategy: 'summary',
      beforeTokens: result.before, afterTokens: result.after, removedMessages: removed.length, includedRecentContext, ...(truncated ? { truncated } : {}), ...(failure ? { setAside: failure } : {}), ...(unloaded.length ? { unloadedTools: unloaded } : {}), firstKeptRecordId: kept[0] ? contextRecordId(kept[0]) : undefined, summaryRecordId: contextRecordId(result.summary) };
    if (background) { background.summary = result.summary; background.record = record; }
    else {
      commitShortened();
      store.archiveContext([result.summary], carriedList.length ? [...new Set([...thought.sources, ...carriedList])] : [...thought.sources]);
      if (carriedList.length) this.host.pendingInputs.add(result.summary);
      this.host.meter.reset();
      this.host.setRuntimeSnapshot(snapshotRuntime!, result.compacted.at(-1)!);
      this.host.syncDeclaredTools?.(result.compacted);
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
    overflow?: 'payload_too_large' | 'overflow';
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
    const overflow = last.stopReason === 'error' ? params.overflow : isContextOverflow(last, window);
    const payloadTooLarge = overflow === 'payload_too_large';
    const recoverableLength = !overflow && isRecoverableLength(last, desiredMaxOutput);
    if (!overflow && !recoverableLength) return false;
    if (overflow && last.stopReason === 'stop') {
      this.host.meter.reset();
      store.log('context_overflow_silent', { runId: this.host.getRequests().runId, owner, provider: model.provider, model: model.id, inputTokens: last.usage.input + last.usage.cacheRead, contextWindow: window });
      return false;
    }
    // Never discard or retry a turn that emitted tool calls whose outcomes may already exist (ADR-0008).
    if (last.content.some(block => block.type === 'toolCall')) return false;
    const base = current.at(-1) === last ? current.slice(0, -1) : current.slice();
    if (!base.length || base.at(-1)?.role === 'assistant' || base.every(item => item.role === 'system')) return false;
    const before = estimatedContextTokens(base);
    const beforeBytes = payloadTooLarge ? serializedPayloadBytes(base) : 0;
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
    const afterFoldBytes = foldedImages || foldedMedia ? serializedPayloadBytes(shrunk) : beforeBytes;
    const binaryDropSufficient = payloadTooLarge && afterFoldBytes <= beforeBytes * 0.7;
    if (!binaryDropSufficient) {
      const pruned = this.prune(shrunk, Math.min(2000, Math.floor(config.compaction.keepRecentTokens / 2)), this.host.getThought());
      shrunk = pruned.messages;
      try {
        shrunk = await this.compact(pruned, this.host.runtimeContext(false), budget, model, signal, undefined, 0, { excludeRecent: payloadTooLarge });
      } catch (error) {
        if (signal.aborted || error instanceof ModelRequestError) throw error;
        ensureCurrent(store, this.host.getThought(), signal);
      }
    }
    const after = estimatedContextTokens(shrunk);
    const afterBytes = payloadTooLarge && !binaryDropSufficient ? serializedPayloadBytes(shrunk) : afterFoldBytes;
    if (after >= before && (!payloadTooLarge || afterBytes >= beforeBytes)) return false;
    applyShrunk(shrunk);
    if (!await continueRun()) return false;
    store.log('context_overflow_recovered', {
      runId: this.host.getRequests().runId,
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
    if (meter.measure(currentMessages, modelRoute(model)).tokens <= limit) return Promise.resolve();
    const original = structuredClone(currentMessages);
    const runtime = this.host.runtimeContext();
    const controller = new AbortController();
    const job: BackgroundCompaction = {
      identity: this.host.getIdentity(),
      thought: { generation, sources: new Set(this.host.getThought().sources), triggers: new Set(), lifeOnly: false },
      requests: new RunRequests(config, store, this.host.owner, crypto.randomUUID(), controller.signal),
      controller,
      meter: new TokenMeter(structuredClone(meter.anchor)),
      original,
      prefix: [],
      promise: Promise.resolve(),
    };
    this.background = job;
    job.promise = (async () => {
      ensureCurrent(store, job.thought, job.controller.signal);
      const pruned = this.prune(original, Math.min(config.compaction.keepRecentTokens, budget), job.thought, currentMessages);
      if (pruned.changed && job.meter.measure(pruned.messages, modelRoute(model)).tokens <= limit) {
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
