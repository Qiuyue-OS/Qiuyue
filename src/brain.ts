import { DEEPSEEK, DeepSeekTurnInterrupted } from './deepseek-store.js';
import { CHATGPT, credentialReady, subscription } from './oauth-store.js';
import { bindModelSession, SubscriptionPolicy, type BoundModelSession } from './subscription.js';
import { environmentCredential, readRedactionSecrets, redactKnownValues, redactionSecrets, type CredentialReader, type RedactionSecrets } from './credentials.js';
import { Agent, type AgentMessage, type AgentTool, type BeforeToolCallResult, type StreamFn } from '@earendil-works/pi-agent-core';
import { createModelBackend, initialThinkingLevel, modelBudget, modelRoute, modelUse, requiresThoughtSignatures, shouldMergeConsecutiveUsers, withMedia, withToolLoader, type ModelOwner } from './model.js';
import { createInitialSystemMessage, getCurrentSystemPrompt, getCurrentTools, isContextOverflow, toToolDeclaration, type AssistantMessage, type Model, type ToolResultMessage } from '@earendil-works/pi-ai';
import type { Config } from './config.js';
import { ThoughtTimeoutError } from './attention-health.js';
import { classifyError } from './failure-policy.js';
import { systemInstructions } from './prompts.js';
import { RUNTIME_FRAMES } from './prompts/runtime-frames.js';
import { startsRunAction, toolExecution, type Monitor } from './monitor.js';
import type { Action, EnvironmentEvent, Memory, Observation } from './domain.js';
import { eventChat, ambientEvent, ownEvent } from './domain.js';
import { Store, digest } from './store.js';
import { containsSensitiveHeaderPattern, legacyChatDelivery, redactActionRecord } from './store/conversations.js';
import { DEFAULT_MAX_REQUEST_IMAGE_BYTES, fitRequestImages, normalizeImageBlocks } from './image.js';
import { ensureCurrent, FIND_TOOLS, isLookup, type ThoughtContext, type ToolSet } from './tools.js';
import { stillViewer, type PluginTool } from './tool-runtime.js';
import { fitNewLoads } from './tool-discovery.js';
import { contextRecordId, estimatedContextTokens, foldEarlierImages, foldImages, foldNoopCalls, foldReplies, IMAGE_TOKENS, isValidToolName, messageTokens, portableMessages, pruneToolResults, stripInvalidToolCalls, TokenMeter, toModelMessages, type ContextCheckpoint } from './context.js';
import { applyRuntimeUpdate, boundRuntimeDelta, parseRuntimeMessage, runtimeContextTokens, runtimeEvidence, runtimeUpdate, type RuntimeSnapshot } from './runtime-context.js';
import { memoriesInView, memoriesInViewAsync, type MemoryView, type Recollection, type SemanticRecall } from './recall.js';
import { recalledEntries, type RecallEntry } from './recall-presentation.js';
import {
  buildObservationMessage,
  buildRuntimeSnapshot,
  buildSeedTurns,
  snapshotForTail,
  runtimeMessage,
  shownRuntimeSnapshot,
  stableJson,
} from './brain-observation.js';
import { ContextCompactor, foldThoughtMessages, isPayloadTooLarge, type ModelRequest } from './brain-compaction.js';

/** Tools whose own execution checks live state for no-op updates (so A -> B -> A remains allowed in one thought). */
const stateCheckedTools = new Set(['set_activity', 'update_pursuit', 'link_person', 'unlink_person']);
/** Cross-thought sliding window and silent-only use threshold for blocking runaway non-chat tool loops (ADR-0024). */
const SNOWBALL_WINDOW = 6;
const SNOWBALL_THRESHOLD = 4;
const OMITTED_LOOKUP = 'The provider refused this content, so it was left out. Answer without it or look elsewhere.';

/** A corrected page request can repair the same lookup. Split ID batches
 * repair only the memories actually returned, never an unrelated read. */
function reviewTargets(store: Store, result: ToolResultMessage, args: Record<string, unknown>): unknown[] {
  const eventId = () => {
    if (typeof args.id !== 'string') return args.id;
    try { return store.resolve(args.id); }
    catch { return args.id; } // An unknown or ambiguous reference still has its own unresolved lookup.
  };
  switch (result.toolName) {
    case 'read_chat_record': return [[args.conversation, args.person, args.query]];
    case 'read_event': return [eventId()];
    case 'read_context':
    case 'inspect_actions': return [args.id];
    case 'view_event_image': {
      const url = typeof args.url === 'string' ? args.url.replaceAll('&amp;', '&') : args.url;
      // Without a selector only a single image can be opened, at index zero.
      return [[eventId(), args.index ?? (url == null ? 0 : undefined), url ?? undefined]];
    }
    case 'view_event_media': return [[eventId(), args.index ?? 0]];
    case 'recall': {
      const ids = [args.id, ...(Array.isArray(args.ids) ? args.ids : [])].filter(id => typeof id === 'string' && id);
      if (ids.length) return result.isError ? ids : recalledEntries(result).map(entry => entry.id);
      if (args.scope) return [{ scope: args.scope }];
      break;
    }
  }
  return [args];
}

function addInterval(ranges: [number, number][], start: number, end: number) {
  ranges.push([start, end]);
  ranges.sort((a, b) => a[0] - b[0]);
  let write = 0;
  for (let i = 1; i < ranges.length; i++) {
    const prev = ranges[write]!, cur = ranges[i]!;
    if (cur[0] <= prev[1]) prev[1] = Math.max(prev[1], cur[1]);
    else ranges[++write] = cur;
  }
  ranges.length = write + 1;
}

function coversInterval(ranges: readonly [number, number][], start: number, end: number): boolean {
  return ranges.some(([a, b]) => a <= start && end <= b);
}

export interface Brain {
  readonly streaming: boolean;
  subscriptionRefusal?(purpose: 'thinking' | 'compaction'): string | undefined;
  readonly thought: ThoughtContext;
  run(observation: Observation, options?: { freshContext: true }): Promise<void>;
  review(observation: Observation): Promise<void>;
  steer(observation: Observation): Promise<boolean>;
  consolidate(): Promise<void>;
  /** Cancel only the active background compaction without interrupting an active thought (ADR-0002 / ADR-0034). */
  cancelCompaction(): boolean;
  /** Stop only the active thought or review. A timeout keeps completed turns. Operator cancellation discards the thought. */
  cancelThought(deadline?: { timeoutMs: number }): void;
  /** Abort both the active thought and any background compaction (pause, deletion, shutdown). */
  abort(): void;
}

/**
 * What a persisted working context belongs to: when instructions, accounts, tools, or plugin contracts change, the
 * next start begins a fresh working context. Changing the model or its parameters hands off the working context
 * seamlessly, stripping foreign signatures and resetting the token meter on restore.
 */
export function contextIdentity(config: Config, tools: ToolSet) {
  const activeInstances = tools.plugins.installed().filter(instance => instance.enabled());
  const contracts = activeInstances
    .filter(instance => instance.contextVersion !== undefined)
    .map(instance => [instance.instanceId, instance.contextVersion]);
  const accounts = activeInstances
    .filter(instance => instance.account !== undefined)
    .map(instance => ({
      instanceId: instance.instanceId,
      appId: instance.appId,
      platform: instance.account!.platform,
      accountId: instance.account!.accountId,
    }));
  const current = tools.current();
  const instructions = systemInstructions(
    config,
    tools.plugins.activityPrompts(new Set(current.map(tool => tool.name))),
    tools.deferred(),
    tools.plugins.platformNotes(),
  );
  return digest({
    instructions,
    accounts,
    tools: current.map(toToolDeclaration),
    ...(contracts.length ? { apps: contracts } : {}),
  });
}

// Previously published snapshots and deltas keep their original IDs, sources,
// ordering and outcomes. Only refresh fields the runtime exposes as free text.
function historyRedactor(secrets: readonly string[]) {
  // A detail chunk is JSON inside a tool result, itself stored as JSON in SQLite.
  const needles = new Set(secrets.filter(Boolean));
  for (let depth = 0; depth < 3; depth++) {
    for (const needle of [...needles]) needles.add(JSON.stringify(needle).slice(1, -1));
  }
  const values = [...needles].sort((a, b) => b.length - a.length);
  const matches = (text: string) => values.some(value => text.includes(value));
  const serialize = (data: unknown) => JSON.stringify(data, (field, value: unknown) => {
    if (value && typeof value === 'object' && 'id' in value && 'status' in value && 'args' in value && 'result' in value) {
      // A saved action preview may end in the middle of its JSON string.
      return redactActionRecord(value, values);
    }
    if (typeof value === 'string' && /^(?:activity|title|progress|text|content|matchedLine|by)$/.test(field)) return redactKnownValues(value, values);
    return value;
  });
  const inspection = (text: string) => {
    try {
      const result = JSON.parse(text);
      if (typeof result?.text === 'string') {
        try { result.text = serialize(JSON.parse(result.text)); }
        catch { result.text = redactKnownValues(result.text, values); } // A paginated detail fragment.
        return JSON.stringify(result);
      }
      return serialize(result);
    } catch { return redactKnownValues(text, values); } // Pruned tool output.
  };
  const clean = (message: AgentMessage): AgentMessage => {
    if (message.role === 'user' && typeof message.content === 'string' && matches(message.content)) {
      let content = message.content;
      if (content.startsWith('<runtime_data>')) {
        try {
          const data = JSON.parse(content.slice('<runtime_data>'.length, content.lastIndexOf('</runtime_data>')));
          content = `<runtime_data>\n${serialize(data)}\n</runtime_data>`;
        } catch { content = redactKnownValues(content, values); } // A damaged historical entry.
      } else if (content.startsWith('[Prior tool ') && content.includes('inspect_actions')) {
        // portableMessages can flatten a tool result into a clipped handoff note.
        content = redactKnownValues(content, values);
      }
      if (content !== message.content) return { ...message, content };
    }
    if (message.role === 'toolResult' && message.toolName === 'inspect_actions') {
      const content = message.content.map(block => {
        if (block.type !== 'text' || !matches(block.text)) return block;
        const text = inspection(block.text);
        return text === block.text ? block : { ...block, text };
      });
      if (content.some((block, i) => block !== message.content[i])) return { ...message, content };
    }
    return message;
  };
  return { matches, serialize, clean };
}

/** Project the current thought, never the model's output, tool arguments or full runtime snapshot. */
class ThoughtXray {
  private readonly startedAt = Date.now();
  private readonly tools = new Set<string>();
  private readonly running = new Set<string>();
  private readonly actions = new Map<string, Action['status']>();
  private readonly written = new Set<string>();
  private readonly unsubscribe: () => void;
  private requestCount = 0;
  private prepared = false;
  private forgotten = false;
  preemptedByEventId?: string;

  constructor(private store: Store, private runId: string, private secrets: RedactionSecrets) {
    this.unsubscribe = store.subscribe(notice => {
      if (notice.kind === 'trace' && notice.name === 'memory_forgotten') this.forgotten = true;
      if (notice.kind === 'trace' && notice.name === 'model_request_started'
        && (notice.data as ModelRequest).runId === this.runId) this.requestCount++;
      if (!this.running.size || this.forgotten) return;
      if (notice.kind === 'action' && (this.actions.has(notice.action.id) || startsRunAction(notice.action, this.runId, this.running))) {
        this.actions.set(notice.action.id, notice.action.status);
      }
      if (notice.kind === 'trace' && notice.name === 'remembered') {
        const { id, where } = notice.data as { id?: string; where?: string };
        if (where === 'conversation' && id) this.written.add(id);
      }
    });
  }

  private emit(payload: Record<string, unknown>) {
    // Like the live display, telemetry cannot change the outcome of an action.
    try { this.store.log('thought_xray', payload); } catch {}
  }

  private redact(text: string) {
    if (containsSensitiveHeaderPattern(text)) return '<REDACTED>';
    text = redactKnownValues(text, readRedactionSecrets(this.secrets));
    // A matched line may itself quote headers, JSON or a data URL. Withhold the
    // entire field instead of guessing where a multi-part credential ends.
    if (/\b(?:Bearer|Basic)\s+\S+|\bsk-[\w-]+|\b(?:api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|password|secret|authorization|cookie|credential|session[_-]?key|thinking|reasoning)["']?\s*[:=]|<\s*(?:think(?:ing)?|analysis|reasoning)\b/i.test(text)) return '<REDACTED>';
    return text.replace(/(?:data:[\w+./-]+;base64,|base64:\/\/)[a-z\d+/=]+|[a-z\d+/]{80,}={0,2}/gi, '[media]')
      .replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  }

  private summary(text: string) {
    return [...this.redact(text)].slice(0, 120).join('');
  }

  prepare(runtime: RuntimeSnapshot, observations: EnvironmentEvent[], scores: ReadonlyMap<string, number>) {
    if (this.prepared || this.forgotten) return;
    this.prepared = true;
    // Keep the JSON below the live display's string limit even in large contexts.
    const entries = (key: string) => (runtime[key] as (Partial<Memory> & { id: string; matchedLine?: string })[]).slice(0, 12);
    const title = (item: { id: string; title?: string }) => ({ id: item.id, title: this.summary(item.title ?? this.store.memory(item.id)?.title ?? '') });
    this.emit({
      stage: 'prepared', runId: this.runId,
      observationEventIds: observations.map(event => event.id),
      conversations: [...new Set(observations.map(eventChat).filter((ref): ref is string => Boolean(ref)).map(ref => this.redact(ref)))],
      recalled: entries('recalled').map(item => ({
        ...title(item), kind: item.kind,
        ...(scores.has(item.id) ? { similarity: scores.get(item.id) } : {}),
        ...(item.matchedLine ? { matchedLine: this.summary(item.matchedLine) } : {}),
      })),
      activeDevelopment: {
        habits: entries('myHabits').map(title),
        practices: entries('practices').map(title),
        impressions: entries('impressions').map(item => ({ ...title(item), scope: this.summary(item.scope ?? '') })),
      },
      impressionIndexCount: (runtime.impressionIndex as unknown[]).length,
      activePursuits: entries('pursuits').map(title),
    });
  }

  startTool(id: string, name: string) {
    this.running.add(id);
    this.tools.add(this.summary(name));
  }

  endTool(id: string, details: unknown) {
    if (!this.running.delete(id)) return;
    // A reused receipt may not cause a new ledger notification. Keep model
    // tool-call IDs separate from the ledger IDs used to recognize later updates.
    const outcome = (details as { outcome?: unknown } | undefined)?.outcome;
    if (outcome === 'unknown' || outcome === 'pending' || outcome === 'failed' || outcome === 'success') {
      this.actions.set(`tool:${id}`, outcome);
    }
  }

  settle(result: 'done' | 'error' | 'interrupted', turnLimit: boolean) {
    this.unsubscribe();
    if (this.forgotten) return;
    const states = [...this.actions.values()];
    const outcome = states.some(state => state === 'unknown' || state === 'pending') ? 'unknown'
      : result !== 'done' ? result : this.preemptedByEventId ? 'preempted'
      : states.includes('failed') ? 'error' : states.includes('success') ? 'acted' : turnLimit ? 'turn_limit' : 'silent';
    const memoriesWritten = [...this.written].slice(0, 40).flatMap(id => {
      const memory = this.store.memory(id);
      return memory ? [{ id: memory.id, kind: memory.kind, title: this.summary(memory.title) }] : [];
    });
    this.emit({
      stage: 'settled', runId: this.runId, outcome, actionKinds: [...this.tools], memoriesWritten,
      ...(this.preemptedByEventId ? { preemptedByEventId: this.preemptedByEventId } : {}),
      durationMs: Math.max(0, Date.now() - this.startedAt), requestCount: this.requestCount,
    });
  }
}

export class PiBrain implements Brain {
  readonly agent: Agent;
  thought: ThoughtContext = { generation: 0, sources: new Set(), triggers: new Set(), lifeOnly: true };
  private controller = new AbortController();
  private seen = new Set<string>();
  /** The tools the reply being carried out calls. */
  private batch: string[] = [];
  private batchNeedsFollowUp = false;
  /** Tool calls already completed since the latest observation in this thought, to stop in-thought repeat loops. */
  private repeatedCalls = new Set<string>();
  /** Last observed advancing cursor for sequential read-only stateful readers, keyed by call signature. */
  private callCursors = new Map<string, string>();
  /** Stateful continuation keys already executed in the current assistant batch, blocking same-batch duplicates. */
  private batchContinuationKeys = new Set<string>();
  private inFlightCalls = new Set<string>();
  private inFlightKeys = new Map<string, string>();
  private failedReviewReads = new Map<string, string>();
  /** Next contiguous offset, zero for a preview only, null once the whole memory was presented. */
  private readThrough = new Map<string, number | null>();
  /** Presented byte-slice ranges of archived recall records read via read_context during a review. */
  private readContextProgress = new Map<string, { ranges: [number, number][]; applied: Set<number> }>();
  /** Tool call IDs in this thought that were no-ops or blocked repeats, folded out when the thought ends (ADR-0024). */
  private noopCalls = new Set<string>();
  /** Tool call IDs in this thought that only looked something up, and those of every other call; a thought of lookups alone leaves none of them (ADR-0024). */
  private lookupCalls = new Set<string>();
  private otherCalls = new Set<string>();
  /** Recent chat-triggered observations' tool summaries for cross-thought snowball loop detection (ADR-0024). */
  private recentChatThoughts: { actedChat: boolean; tools: Set<string> }[] = [];
  private thoughtActedChat = false;
  private thoughtSnowballTools = new Set<string>();
  /** Tools that tripped the snowball breaker and should be unloaded on compaction if deferred. */
  private loopingTools = new Set<string>();
  /** Memories this thought has already been counted as calling to mind. */
  private broughtToMind = new Set<string>();
  /** Spontaneous recollections staged for the prepared request; committed only after a turn completes cleanly. */
  private pendingRecalls = new Map<string, number>();
  /** Cached Stage-2 reranked recollections for the current observation set so multi-turn tool loops do not re-call the reranker. */
  private rerankCache?: { key: string; recalled: Recollection[] };
  private personGroupSplit = false;
  private turns = 0;
  private runId = '';
  private xray?: ThoughtXray;
  private observations: EnvironmentEvent[] = [];
  private contextGeneration = -1;
  private freshContext = false;
  private runtimeSnapshot?: RuntimeSnapshot;
  // An idle replacement or a rejected request can persist inputs before a decision uses them.
  // Track the actual messages, so a later cut cannot transfer discarded candidates.
  private pendingInputs = new Set<AgentMessage>();
  private requestSources = new Set<string>();
  private checkedSecrets: readonly string[] = [];
  private readonly meter = new TokenMeter();
  private identity: string;
  private pendingRequest: AgentMessage[] = [];
  private pendingRoute = '';
  private compactions: Record<string, unknown>[] = [];
  private readonly stream: StreamFn;
  private readonly compactor: ContextCompactor;
  /** Where the thought is: preparing a model request, waiting on the model, or acting on its answer. */
  private phase: 'idle' | 'preparing' | 'calling' | 'acting' = 'idle';
  /** Chats this thought has acted in or was started from (ADR-0002). */
  private engaged = new Set<string>();
  /** Chats where an addressed message arrived while tools ran; actions there not yet started are stale. */
  private stale = new Set<string>();
  private preempted = false;
  private skipped = false;
  /** Preemptions since a decision was last carried out as made. */
  private preemptions = 0;
  private callStartedAt = 0;
  private activeRequest?: ModelRequest;
  private subscriptionSession?: BoundModelSession;
  private readonly policy = new SubscriptionPolicy();
  /** Only ledger outcomes from the current turn's own tool invocations. */
  private readonly actionCalls = new Set<string>();
  /** The thought as it stood after its last completed turn, which a later failed call does not undo (ADR-0024). */
  private completed?: { messages: AgentMessage[]; seen: string[]; sources: string[]; pendingInputs?: number[]; compactions: number; anchor: ContextCheckpoint['anchor']; turns: number };
  private lastCallId?: string;
  private sessionId: string = crypto.randomUUID();
  private lastAssistant?: AssistantMessage;
  /** Consecutive turns in the active thought whose reply held only unnamed tool calls. */
  private invalidToolTurns = 0;
  private invalidToolError?: string;
  private readonly summaryBackend?: { model: Model<any>; stream: StreamFn };

  constructor(
    private config: Config,
    private store: Store,
    private tools: ToolSet,
    backend?: { model: Model<any>; stream: StreamFn },
    private monitor?: Monitor,
    private recall?: SemanticRecall,
    private credential: CredentialReader = environmentCredential,
    private owner: ModelOwner = 'main',
    compactionBackend?: { model: Model<any>; stream: StreamFn },
    private readonly secrets: RedactionSecrets = redactionSecrets(config, credential),
  ) {
    if (owner === 'main') {
      // The monitor rebuilds from trace synchronously on memory_forgotten. Clear derived
      // summaries in that same transaction, including when an offline CLI does the forget.
      store.db.exec(`CREATE TRIGGER IF NOT EXISTS forget_thought_xray AFTER INSERT ON trace
        WHEN NEW.kind = 'memory_forgotten' BEGIN DELETE FROM trace WHERE kind = 'thought_xray'; END`);
    }
    const use = modelUse(config, owner);
    const { model, stream: transport } = backend ?? createModelBackend(use.thinking, credential, { modelIdleTimeoutMs: config.limits.modelIdleTimeoutMs });
    // Transports that load tools dynamically are told which tool loads the others (ADR-0023).
    // Audio, video and documents in the context leave as each model's transport takes them (ADR-0029).
    const loading = (send: StreamFn): StreamFn => withMedia(tools.loading.enabled ? withToolLoader(send, FIND_TOOLS) : send);
    const stream = loading(transport);
    this.stream = stream;
    const summary = compactionBackend ?? (config.compaction.model ? createModelBackend(use.compaction, credential, { requireVision: false, modelIdleTimeoutMs: config.limits.modelIdleTimeoutMs }) : undefined);
    this.summaryBackend = summary && { model: summary.model, stream: loading(summary.stream) };
    if (!model.input.includes('image')) throw new Error('Select a model that supports image input.');
    tools.perceiveWith(model);
    this.identity = contextIdentity(config, tools);
    this.compactor = new ContextCompactor({
      config, store, owner, credential, meter: this.meter, stream: this.stream, summaryBackend: this.summaryBackend,
      getIdentity: () => this.identity,
      getSessionId: () => this.sessionId,
      getSubscription: () => this.subscriptionSession,
      getThought: () => this.thought,
      getRunId: () => this.runId,
      getCompactions: () => this.compactions,
      canSummarize: () => this.remainingCalls() > 1,
      setRuntimeSnapshot: (snapshot, message) => { this.runtimeSnapshot = snapshot; this.pendingInputs.add(message); },
      pendingInputs: this.pendingInputs,
      startRequest: (target, purpose, attempt) => this.startRequest(target, purpose, attempt),
      finishRequest: (response, aborted) => this.finishRequest(response, aborted),
      recordRequestFinished: (request, response, aborted) => this.recordRequestFinished(request, response, aborted),
      notifyCompacting: () => this.display(monitor => monitor.requestStarted('compacting')),
      runtimeContext: thinking => this.runtimeContext(thinking),
      imageViewer: label => this.tools.plugins.imageViewer(label) ?? stillViewer(label),
      deferredToolNames: () => new Set(this.tools.deferred().map(item => item.name)),
      blockedLoopTools: () => new Set(this.loopingTools),
      syncDeclaredTools: (messages, unloaded) => {
        this.tools.loading.restore(getCurrentTools(toModelMessages(messages)).map(tool => tool.name));
        this.agent.state.tools = this.declaredTools();
        for (const name of unloaded) this.loopingTools.delete(name);
      },
    });
    const initialThinking = initialThinkingLevel(model, use.thinking.thinkingLevel ?? 'off');
    const mergeUsers = shouldMergeConsecutiveUsers(use.thinking, model);
    this.agent = new Agent({
      initialState: { model, systemPrompt: this.instructions(), tools: this.declaredTools(), thinkingLevel: initialThinking },
      sessionId: this.sessionId,
      thinkingBudgets: use.thinking.thinkingBudgets,
      maxRetryDelayMs: use.thinking.maxRetryDelayMs ?? 60_000,
      streamFn: async (target, context, options) => {
        const session = this.subscriptionSession;
        if (session) await session.wait(options?.signal);
        // Snapshot only current-run observations in Pi's prepared input. Queued steering
        // and earlier checkpoints are not new input. Record these IDs only at HTTP dispatch.
        const batches = session?.deepSeekGeneration ? this.pendingRequest.flatMap(message =>
          message.role === 'observation' && this.seen.has(message.batchId) ? [message.batchId] : []) : undefined;
        return stream(target, context, {
          ...options,
          ...(session && this.policy.options(session, use.thinking, batches)),
          sessionId: options?.sessionId ?? this.sessionId,
          cacheRetention: options?.cacheRetention ?? use.thinking.cacheRetention ?? 'short',
          maxTokens: Math.min(modelUse(config, owner).limits.outputReserveTokens, target.maxTokens),
        });
      },
      // Resolve the subscription bearer only in the bound HTTP transport, never in Agent options.
      getApiKey: () => [CHATGPT, DEEPSEEK].includes(use.thinking.apiKeyEnv) ? undefined : credential(use.thinking.apiKeyEnv), toolExecution: 'parallel', steeringMode: 'all',
      convertToLlm: messages => toModelMessages(messages, { mergeUsers }),
      // What a thought has loaded is declared from its next turn on; Pi writes the change into the transcript.
      prepareNextTurnWithContext: ({ context }) => ({ context: { ...context, tools: this.declaredTools() } }),
      beforeToolCall: async ({ toolCall, args }, signal) => {
        if (this.subscriptionSession) await this.subscriptionSession.wait(signal);
        (isLookup(this.tools, toolCall.name) ? this.lookupCalls : this.otherCalls).add(toolCall.id);
        return (await this.skipStale(toolCall.name, args))
          ?? this.skipSnowball(toolCall.id, toolCall.name)
          ?? this.skipRepeated(toolCall.id, toolCall.name, args);
      },
      // A batch ends the thought when every call in it does. Something remembered beside a message sent is part of that reply, not a reason to decide again (ADR-0028).
      afterToolCall: async ({ toolCall, args, isError, result }) => {
        const key = this.inFlightKeys.get(toolCall.id) ?? `${toolCall.name}:${stableJson(args)}`;
        this.inFlightKeys.delete(toolCall.id);
        this.inFlightCalls.delete(key);
        if (isError) return;
        const normalized = await normalizeImageBlocks(result.content, this.agent.state.model);
        const contentPatch = normalized.changed ? { content: normalized.content } : undefined;
        // A find_tools that loaded a tool changed what is declared, and its result is where the declaration stands.
        if (toolCall.name === FIND_TOOLS && (result.details as { loaded?: unknown } | undefined)?.loaded === true) { this.lookupCalls.delete(toolCall.id); this.otherCalls.add(toolCall.id); }
        if ((result.details as { noop?: unknown } | undefined)?.noop === true) {
          this.noopCalls.add(toolCall.id);
          return { ...contentPatch, terminate: true };
        }
        if (this.tools.plugins.endsThought(toolCall.name, result.details)) {
          this.thoughtActedChat = true;
        } else if (this.isSnowballCandidate(toolCall.name)) {
          this.thoughtSnowballTools.add(toolCall.name);
        }
        if (!this.repeatable(toolCall.name, args, result.details)) {
          const nextCursor = this.continuationCursor(toolCall.name, args, result);
          if (nextCursor !== undefined && this.callCursors.get(key) !== nextCursor) {
            this.callCursors.set(key, nextCursor);
            this.batchContinuationKeys.add(key);
          } else {
            this.repeatedCalls.add(key);
          }
        }
        if (this.tools.plugins.endsThought(toolCall.name, result.details) || (toolCall.name === 'remember' && this.batch.some(name => this.tools.plugins.endsThought(name, undefined)))) {
          return { ...contentPatch, terminate: true };
        }
        return contentPatch;
      },
      prepareRequest: async ({ context, model: currentModel }, signal) => {
        this.pendingRequest = [];
        const first = this.turns === 0;
        // Observations steered in for stale chats have entered by now.
        this.phase = 'preparing'; this.stale.clear(); this.skipped = false;
        this.display(monitor => monitor.preparingRequest());
        ensureCurrent(store, this.thought, signal);
        this.pendingRecalls.clear();
        const memoryView = await this.resolveThinkingMemoryView(signal)
          ?? memoriesInView(this.config, store, this.recall, this.observations);
        ensureCurrent(store, this.thought, signal);
        const secrets = readRedactionSecrets(this.secrets);
        const route = modelRoute(currentModel);
        this.refreshContextSecrets(context.messages, route, secrets);
        const { budget } = this.budget(currentModel);
        const runtime = this.runtimeContext(true, memoryView, secrets);
        let messages = [...context.messages];
        const sanitized = stripInvalidToolCalls(messages);
        if (sanitized.changed) {
          messages = sanitized.messages;
          this.meter.reset();
          store.log('invalid_tool_calls_stripped', { runId: this.runId, owner, phase: 'request', removed: sanitized.changed });
        }
        // Replies before the newest observation belong to turns already answered; their actions stay, or what she noted when there were none (ADR-0024).
        const latest = messages.findLastIndex(message => message.role === 'observation');
        const foldEarlier = (list: AgentMessage[]) => {
          const dropped = foldNoopCalls(list, this.noopCalls);
          const folded = foldReplies(dropped.messages);
          return { messages: folded.messages, changed: dropped.changed + folded.changed };
        };
        const earlier = foldEarlier(messages.slice(0, Math.max(latest, 0)));
        if (earlier.changed) {
          this.meter.rebase(messages, before => { const at = before.indexOf(messages[latest]!); const cut = at < 0 ? before.length : at; return [...foldEarlier(before.slice(0, cut)).messages, ...before.slice(cut)]; }, modelRoute(currentModel));
          messages = [...earlier.messages, ...messages.slice(latest)];
        }
        const latestAfterReplyFold = messages.findLastIndex(message => message.role === 'observation');
        if (latestAfterReplyFold > 0) {
          const imageViewer = (label: string) => this.tools.plugins.imageViewer(label) ?? stillViewer(label);
          const maxVisualTokens = Math.min(Math.floor(budget * 0.25), Math.max(config.limits.maxImages, 4) * IMAGE_TOKENS);
          const imageFoldOpts = { latestObservation: latestAfterReplyFold, maxVisualTokens, maxBinaryBytes: DEFAULT_MAX_REQUEST_IMAGE_BYTES, imageViewer };
          const earlyImages = foldEarlierImages(messages, imageFoldOpts);
          if (earlyImages.changed || earlyImages.media) {
            const foldedOriginals = new Set<AgentMessage>(messages.filter((msg, idx) => msg !== earlyImages.messages[idx]));
            this.meter.rebase(messages, before => before.map(msg => foldedOriginals.has(msg) ? foldImages([msg], imageViewer).messages[0]! : msg), route);
            this.trackPendingImages(messages, earlyImages.messages);
            messages = earlyImages.messages;
            store.log('context_folded', { runId: this.runId, images: earlyImages.changed, ...(earlyImages.media ? { media: earlyImages.media } : {}), early: true });
          }
        }
        const { view, update, visible } = this.runtimeFrame(messages, runtime, budget);
        if (update) {
          const frame = runtimeMessage(update);
          this.pendingInputs.add(frame);
          messages.push(frame);
        }
        this.runtimeSnapshot = view;
        this.personGroupSplit = false;
        const fitted = await fitRequestImages(messages, DEFAULT_MAX_REQUEST_IMAGE_BYTES, currentModel, signal);
        if (fitted.changed) {
          this.trackPendingImages(messages, fitted.messages);
          messages = fitted.messages;
          store.log('context_images_resized', { runId: this.runId, owner, beforeBytes: fitted.beforeBytes, afterBytes: fitted.afterBytes, resized: fitted.resized });
        }
        ensureCurrent(store, this.thought, signal);
        // Main thoughts use the full budget while idle compaction runs separately.
        // Reviews have no idle period, so still make room on their first request.
        const limit = owner === 'review' && first ? Math.floor(budget * config.compaction.idleRatio) : budget;
        const shrunk = await this.compactor.shrink(messages, limit, budget, currentModel, runtime, signal);
        messages = shrunk.messages;
        if (shrunk.measured.tokens > budget) throw new Error('Required state or the latest observation exceeds the context budget; reduce the batch size or organize pending items.');
        const selection = this.runtimeSnapshot !== view ? this.runtimeSnapshot : visible;
        // Re-selected memories already present in the prefix are still relevant to this thought.
        this.requestSources.clear();
        for (const item of runtimeEvidence(selection, 'selection')) this.requestSources.add(item.id);
        for (const message of this.pendingInputs) {
          if (!messages.includes(message)) continue;
          const data = parseRuntimeMessage(message);
          if (data) for (const item of runtimeEvidence(data, 'presentation')) this.requestSources.add(item.id);
          if ('seedEventIds' in message && Array.isArray(message.seedEventIds)) {
            for (const id of message.seedEventIds) this.requestSources.add(id);
            if ('seedActionIds' in message && Array.isArray(message.seedActionIds)) {
              for (const id of message.seedActionIds) {
                for (const source of store.actionById(id)?.sources ?? []) this.requestSources.add(source);
              }
            }
          }
          if ('summarySources' in message && Array.isArray(message.summarySources)) {
            for (const id of message.summarySources) if (typeof id === 'string') this.requestSources.add(id);
          }
        }
        const recalled = new Set((selection.recalled as { id: string }[]).map(item => item.id));
        for (const { memory, similarity } of memoryView.recalled) {
          if (recalled.has(memory.id) && !this.broughtToMind.has(memory.id)) this.pendingRecalls.set(memory.id, similarity);
        }
        this.xray?.prepare(selection, this.observations, this.pendingRecalls);
        // A summary can spend the penultimate call. Use only space left in the prepared request for the reminder.
        const hint = !this.thought.reviewing && this.remainingCalls() === 1
          ? runtimeMessage({ format: 'delta', lastStep: RUNTIME_FRAMES.lastThoughtStep }) : undefined;
        const request = hint && shrunk.measured.tokens + messageTokens(hint) <= budget ? [...messages, hint] : messages;
        const measured = request === messages ? shrunk.measured : this.meter.measure(request, route);
        store.log('context_budget', { runId: this.runId, owner, ...measured, inputBudget: budget, outputReserveTokens: modelUse(config, owner).limits.outputReserveTokens, safetyTokens: config.limits.contextSafetyTokens });
        if (this.subscriptionSession) await this.subscriptionSession.wait(signal);
        ensureCurrent(store, this.thought, signal);
        // A preemption that came during preparation ends the thought before its call; what preparation did is kept.
        if (this.preempted) this.agent.abort(); else this.startRequest(currentModel, owner === 'main' ? 'thought' : 'review');
        // Pi keeps its event transcript separately from the prepared request context.
        this.pendingRequest = messages.slice(); this.pendingRoute = route;
        this.agent.state.messages = messages.slice();
        this.phase = 'calling'; this.callStartedAt = Date.now();
        if (!this.preempted) this.display(monitor => monitor.requestStarted());
        return { context: { ...context, messages: request } };
      },
      finishTurn: ({ message }) => {
        if (!['error', 'aborted'].includes(message.stopReason)) {
          const toolCalls = message.content.filter(block => block.type === 'toolCall');
          const hasInvalid = toolCalls.some(block => !isValidToolName(block.name));
          const hasValid = toolCalls.some(block => isValidToolName(block.name));
          const hasText = message.content.some(block => block.type === 'text' && block.text.trim().length > 0);
          if (hasInvalid && !hasValid) {
            if (hasText) {
              this.invalidToolTurns = 0;
              return { action: 'end' };
            }
            this.invalidToolTurns++;
            const exhausted = this.invalidToolTurns >= 2 || (config.limits.maxTurnsPerRun !== null && this.turns >= config.limits.maxTurnsPerRun);
            if (exhausted) {
              this.invalidToolError = 'Model returned malformed tool calls without a tool name.';
              return { action: 'end' };
            }
            return undefined;
          }
          this.invalidToolTurns = 0;
        }
        return this.remainingCalls() === 0 ? { action: 'end' } : undefined;
      },
    });
    // Pi appends the declaration delta only after this batch. Count earlier
    // loads in the same reply even before they enter the transcript.
    tools.loading.setBudget(() => this.discoveryBudget(false)());
    this.agent.subscribe(async event => {
      this.display(monitor => monitor.agentEvent(event));
      if (event.type === 'message_start' && event.message.role === 'observation') {
        if (this.turns > 0 && this.owner === 'main' && !this.thought.lifeOnly) {
          this.recordChatThought(this.thoughtActedChat, this.thoughtSnowballTools);
          this.thoughtActedChat = false;
          this.thoughtSnowballTools.clear();
        }
        this.repeatedCalls.clear();
        this.callCursors.clear();
        this.batchContinuationKeys.clear();
        this.seen.add(event.message.batchId);
        for (const source of event.message.eventIds) this.thought.sources.add(source);
        for (const source of event.message.recordEventIds ?? []) this.thought.sources.add(source);
        for (const source of event.message.recordActionSources ?? []) this.thought.sources.add(source);
        this.thought.triggers = new Set(event.message.eventIds);
        this.thought.lifeOnly &&= event.message.lifeOnly;
        store.log('observation_entered', { runId: this.runId, batchId: event.message.batchId });
      }
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        this.actionCalls.clear();
        // Pi can abort a prepared batch without calling afterToolCall.
        this.inFlightCalls.clear();
        this.inFlightKeys.clear();
        this.batchContinuationKeys.clear();
        if (!['error', 'aborted'].includes(event.message.stopReason)) {
          if (this.timeoutError) throw this.timeoutError;
          if (this.subscriptionSession) await this.subscriptionSession.wait(this.controller.signal);
        }
        this.lastAssistant = event.message;
        this.finishRequest(event.message);
        if (event.message.stopReason !== 'error' && event.message.stopReason !== 'aborted') {
          // Commit before any tool runs. Never remove evidence a previous turn explicitly read.
          for (const source of this.requestSources) this.thought.sources.add(source);
          if (event.message.stopReason !== 'length' && !isContextOverflow(event.message, this.contextTokens)) {
            this.commitLookups();
            this.pendingInputs.clear();
            if (this.thought.reviewMarks?.size) {
              ensureCurrent(store, this.thought, this.controller.signal);
              for (const [chat, through] of this.thought.reviewMarks) store.markReviewed(chat, through);
              this.thought.reviewMarks.clear();
            }
          }
        }
        this.phase = 'acting';
        this.batch = event.message.content.flatMap(block => block.type === 'toolCall' && isValidToolName(block.name) ? [block.name] : []);
        this.batchNeedsFollowUp = false;
        if (this.batch.includes('recall')) this.thought.recallBudget = this.recallOutputBudget(event.message);
      }
      if (event.type === 'tool_execution_end') {
        // Pi ends a batch only if every result terminates it. The transcript omits this flag.
        if (this.batch.length && event.result?.terminate !== true) this.batchNeedsFollowUp = true;
        this.xray?.endTool(event.toolCallId, event.result?.details);
      }
      if (event.type === 'tool_execution_start') {
        if (isValidToolName(event.toolName)) {
          this.xray?.startTool(event.toolCallId, event.toolName);
          const chat = this.tools.plugins.chatTarget(event.toolName, event.args); if (chat) this.engaged.add(chat);
        }
      }
      if (event.type === 'turn_end' && event.message.role === 'assistant' && !['error', 'aborted'].includes(event.message.stopReason)) {
        const toolCalls = event.message.content.filter(block => block.type === 'toolCall');
        try {
          // Pi can report an aborted tool as a finished result. A partial batch commits only dispatched actions.
          if (this.timeoutError) throw this.timeoutError;
          if (this.subscriptionSession) await this.subscriptionSession.wait(this.controller.signal);
        }
        catch (error) {
          // Pi has settled the batch, but has not admitted queued steering yet.
          // Preserve only actual actions, never skipped calls or stale model text.
          const calls = toolCalls.filter(call => this.actionCalls.has(call.id));
          if (calls.length) {
            const receipts = event.toolResults.filter(result => this.actionCalls.has(result.toolCallId));
            this.stageTurn([...this.pendingRequest, { ...event.message, content: calls }, ...receipts]);
          }
          throw error;
        }
        // Pi returns results in call order, even when parallel tools finish out of order.
        if (this.thought.reviewing) for (const [index, result] of event.toolResults.entries()) {
          if (!isLookup(this.tools, result.toolName) || this.noopCalls.has(result.toolCallId)) continue;
          for (const target of reviewTargets(store, result, toolCalls[index]?.arguments ?? {})) {
            const key = stableJson([result.toolName, target]);
            if (result.isError) this.failedReviewReads.set(key, result.toolName);
            else this.failedReviewReads.delete(key);
          }
        }
        const hasInvalid = toolCalls.some(block => !isValidToolName(block.name));
        const hasValid = toolCalls.some(block => isValidToolName(block.name));
        const hasText = event.message.content.some(block => block.type === 'text' && block.text.trim().length > 0);
        if (hasInvalid && !hasValid && !hasText) {
          store.log('thought_turn_completed', { ...subscription(use.thinking.apiKeyEnv), runId: this.runId, callId: this.lastCallId, owner, toolCalls: event.toolResults.length, usage: event.message.usage, invalidToolCalls: true });
          return;
        }
        if (!this.skipped) this.preemptions = 0;
        ensureCurrent(store, this.thought);
        const lookups = event.toolResults.filter(result => result.toolName === FIND_TOOLS && !result.isError);
        const added = lookups.some(result => (result.details as { loaded?: boolean } | undefined)?.loaded);
        if (added) {
          // All tool results and their writes are now known. Finalize the receipts
          // before archiving, so Pi declares only the additions that actually fit.
          const room = this.discoveryBudget(true);
          if (room() < 0) {
            const prior = getCurrentTools(toModelMessages(this.agent.state.messages)).map(tool => tool.name);
            tools.loading.restore(fitNewLoads(lookups, prior, names => room(names) >= 0));
            for (const result of lookups) {
              if ((result.details as { loaded?: boolean } | undefined)?.loaded) continue;
              this.otherCalls.delete(result.toolCallId);
              this.lookupCalls.add(result.toolCallId);
            }
          }
        }
        // Read-only App tools can record a reading without being available to a review.
        // A tool declaration or a receipt is never an expendable lookup (ADR-0008).
        const available = event.toolResults.length ? this.tools.current() : [];
        for (const result of event.toolResults) {
          if (this.actionCalls.has(result.toolCallId) || this.noopCalls.has(result.toolCallId)) continue;
          if (result.toolName === FIND_TOOLS && (result.details as { loaded?: boolean } | undefined)?.loaded) continue;
          const tool = available.find(item => item.name === result.toolName) as PluginTool | undefined;
          if (isLookup(this.tools, result.toolName) || tool?.readOnly) this.pendingInputs.add(result);
        }
        this.recordPendingRecalls();
        const sanitized = hasInvalid ? stripInvalidToolCalls(this.agent.state.messages) : undefined;
        const cleanMessages = sanitized?.changed ? sanitized.messages : this.agent.state.messages;
        const committedMessages = this.withDeclaredToolUpdate(cleanMessages);
        if (!hasInvalid) this.meter.observe(this.pendingRequest, event.message, this.pendingRoute);
        store.archiveContext(committedMessages, [...this.thought.sources]);
        this.stageTurn(committedMessages, hasInvalid ? undefined : this.meter.anchor);
        store.log('thought_turn_completed', { ...subscription(use.thinking.apiKeyEnv), runId: this.runId, callId: this.lastCallId, owner, toolCalls: event.toolResults.length, usage: event.message.usage });
      }
    });
  }

  subscriptionRefusal(purpose: 'thinking' | 'compaction') {
    const policy = purpose === 'thinking' ? this.policy : this.compactor.policy;
    const selected = modelUse(this.config, this.owner)[purpose];
    if (selected.apiKeyEnv === DEEPSEEK && !credentialReady(DEEPSEEK, this.credential)) return 'deepseek_login_required';
    return policy.blocked(this.credential, selected);
  }

  /** A preempted thought takes no more steering while it winds down. */
  get streaming() { return this.agent.state.isStreaming && !this.preempted; }
  private display(update: (monitor: Monitor) => void) { if (this.monitor) { try { update(this.monitor); } catch {} } }
  cancelCompaction(): boolean { return this.compactor.cancelBackground(); }
  cancelThought(deadline?: { timeoutMs: number }) {
    this.controller.abort(deadline && new ThoughtTimeoutError(deadline.timeoutMs));
    this.agent.abort();
  }
  private get timeoutError(): ThoughtTimeoutError | undefined {
    const reason = this.controller.signal.reason;
    return reason instanceof ThoughtTimeoutError ? reason : undefined;
  }
  abort() { this.compactor.cancelBackground(); this.cancelThought(); }
  private instructions() { return systemInstructions(this.config, this.activityPrompts(), this.tools.deferred(), this.tools.plugins.platformNotes()); }
  /** Read-only management preview, using this brain's actual tool permissions. */
  activityPrompts() { return this.tools.plugins.activityPrompts(new Set(this.tools.current().map(tool => tool.name))); }

  private remainingCalls() {
    return Math.max(0, (this.config.limits.maxTurnsPerRun ?? Infinity) - this.turns);
  }
  private recordTurnLimit(actedChat = false): boolean {
    if (this.remainingCalls() > 0 || !this.lastAssistant || this.preempted) return false;
    if (!this.batchNeedsFollowUp && !this.agent.hasQueuedMessages()) return false;
    this.store.log('thought_turn_limit', { runId: this.runId, owner: this.owner, calls: this.turns, actedChat });
    return true;
  }
  private chargeCall() {
    if (!this.remainingCalls()) throw new Error('The turn limit for this reasoning run has been reached.');
    this.turns++;
    return this.store.chargeCall(this.runId, this.config.limits.modelCallsPerDay, this.config.timeZone);
  }
  private startRequest(model: Model<any>, purpose: 'thought' | 'review' | 'compaction', attempt?: number): ModelRequest {
    const use = modelUse(this.config, this.owner);
    if (purpose !== 'compaction') this.subscriptionSession?.ready();
    const billing = subscription((purpose === 'compaction' ? use.compaction : use.thinking).apiKeyEnv);
    this.activeRequest = { ...billing, callId: this.chargeCall(), runId: this.runId, owner: this.owner, purpose, provider: model.provider, model: model.id, api: model.api, startedAt: Date.now(), ...(attempt === undefined ? {} : { attempt }) };
    this.store.log('model_request_started', this.activeRequest);
    return this.activeRequest;
  }
  private finishRequest(response?: AssistantMessage, aborted = this.controller.signal.aborted) {
    const request = this.activeRequest;
    if (!request) return;
    this.activeRequest = undefined; this.lastCallId = request.callId;
    this.recordRequestFinished(request, response, aborted);
  }
  private recordRequestFinished(request: ModelRequest, response?: AssistantMessage, aborted = false) {
    const status = response ? response.stopReason === 'aborted' ? 'aborted' : response.stopReason === 'error' ? 'error' : 'success' : aborted ? 'aborted' : 'error';
    const usage = response?.usage;
    const known = usage && (status === 'success' || [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].some(value => value > 0));
    this.store.log('model_request_finished', { ...request, finishedAt: Date.now(), status, stopReason: response?.stopReason, usage: known ? usage : null });
  }
  private budget(model: Model<any>) {
    const { limits } = modelUse(this.config, this.owner);
    const { window, budget } = modelBudget(model, limits.contextTokens, limits.outputReserveTokens, limits.contextSafetyTokens);
    if (budget <= 0) throw new Error('The model window is too small for the output reserve and safety margin.');
    return { window, budget };
  }
  private get contextTokens() { return this.budget(this.agent.state.model).window; }

  /** Project the same bounded state change for declaration admission and request preparation. */
  private runtimeFrame(messages: AgentMessage[], runtime: RuntimeSnapshot, budget: number) {
    const shown = shownRuntimeSnapshot(this.runtimeSnapshot, messages, runtime);
    if (!shown) {
      const view = snapshotForTail(runtime, messages, budget);
      return { view, update: runtimeUpdate(view), visible: view };
    }
    const cycleRuntimeBudget = Math.floor(budget * 0.25);
    const remainingBudget = Math.max(0, Math.min(Math.floor(budget * 0.2), cycleRuntimeBudget - runtimeContextTokens(messages)));
    return boundRuntimeDelta({ current: runtime, shown, holding: ids => this.store.activeMemories(ids), remainingBudget, personGroupSplit: this.personGroupSplit });
  }

  private discoveryBudget(includeUpdate: boolean) {
    const { model, messages } = this.agent.state;
    const { budget } = this.budget(model);
    const instructions = getCurrentSystemPrompt(toModelMessages(messages));
    const declarations = this.tools.declared().map(toToolDeclaration);
    const body: AgentMessage[] = messages.filter(message => message.role !== 'system');
    if (includeUpdate) {
      const { update } = this.runtimeFrame(messages, this.runtimeContext(true), budget);
      if (update) body.push(runtimeMessage(update));
    }
    return (keep?: ReadonlySet<string>) => {
      const selected = keep ? declarations.filter(tool => keep.has(tool.name)) : declarations;
      const header = createInitialSystemMessage(instructions, selected)!;
      return budget - estimatedContextTokens([header, ...body]);
    };
  }

  /** Share room for the next request across the batch. Older large results can be pruned, the new exchange cannot. */
  private recallOutputBudget(response: AssistantMessage) {
    const { budget } = this.budget(this.agent.state.model);
    const input = [...this.pendingRequest, response];
    const usage = response.usage;
    const used = Math.max(this.meter.measure(input, this.pendingRoute).tokens, usage.input + usage.cacheRead + usage.cacheWrite + usage.output);
    const pruned = pruneToolResults(input, 0);
    const prefix = pruned.changed ? Math.min(used, estimatedContextTokens(pruned.messages)) : used;
    // Leave room for the next runtime delta and the framing of every result.
    return Math.max(0, Math.floor((budget - prefix - 256) / this.batch.length) - 32);
  }

  private advanceReadThrough(item: RecallEntry, ids: Set<string>) {
    this.thought.sources.add(item.id);
    const through = this.readThrough.get(item.id);
    if (item.preview) {
      if (through === undefined) {
        ids.add(item.id);
        this.readThrough.set(item.id, 0);
      }
      return;
    }
    if (through === undefined || (!item.offset && through !== 0)) ids.add(item.id);
    if (!item.offset || through === item.offset) this.readThrough.set(item.id, item.nextOffset ?? null);
  }

  private commitLookups() {
    const pages: { recordId: string; ids: string[] }[] = [];
    const ids = new Set<string>();
    const touchedRecords = new Set<string>();
    const pendingRecalls: ToolResultMessage[] = [];
    for (const message of this.pendingInputs) {
      if (message.role !== 'toolResult' || message.isError || !this.pendingRequest.includes(message)) continue;
      ensureCurrent(this.store, this.thought, this.controller.signal);
      if (this.thought.reviewing && message.toolName === 'read_context') {
        const block = message.content[0];
        if (block?.type !== 'text') continue;
        let parsed: unknown;
        try { parsed = JSON.parse(block.text); } catch { continue; }
        if (!parsed || typeof parsed !== 'object') continue;
        const { id, text: slice, nextOffset } = parsed as { id?: unknown; text?: unknown; nextOffset?: unknown };
        if (typeof id !== 'string' || typeof slice !== 'string' || !slice.length) continue;
        const record = this.store.contextRecord(id);
        if (!record || record.message.role !== 'toolResult' || record.message.toolName !== 'recall' || record.message.isError) continue;
        const fullText = JSON.stringify(record.message);
        const sliceEnd = nextOffset === null ? fullText.length : typeof nextOffset === 'number' && Number.isInteger(nextOffset) ? nextOffset : -1;
        const sliceStart = sliceEnd - slice.length;
        if (sliceStart < 0 || sliceEnd > fullText.length || fullText.slice(sliceStart, sliceEnd) !== slice) continue;
        let state = this.readContextProgress.get(id);
        if (!state) { state = { ranges: [], applied: new Set() }; this.readContextProgress.set(id, state); }
        addInterval(state.ranges, sliceStart, sliceEnd);
        touchedRecords.add(id);
        continue;
      }
      if (message.toolName === 'recall') pendingRecalls.push(message);
    }
    for (const id of touchedRecords) {
      const state = this.readContextProgress.get(id)!;
      const record = this.store.contextRecord(id);
      if (!record || record.message.role !== 'toolResult' || record.message.toolName !== 'recall' || record.message.isError) continue;
      const fullText = JSON.stringify(record.message);
      let searchFrom = 0;
      for (const [index, item] of recalledEntries(record.message).entries()) {
        const encoded = JSON.stringify(JSON.stringify(item)).slice(1, -1);
        const start = fullText.indexOf(encoded, searchFrom);
        if (start < 0) continue;
        const end = start + encoded.length;
        searchFrom = end;
        if (item.preview || state.applied.has(index)) continue;
        if (!coversInterval(state.ranges, start, end)) continue;
        state.applied.add(index);
        this.advanceReadThrough(item, ids);
      }
    }
    for (const message of pendingRecalls) {
      const entries = recalledEntries(message);
      const shown = entries.map(item => item.id);
      // The original was archived at tool completion. The preview has its own
      // record ID and must not inherit unrelated sources from this whole turn.
      if (entries.some(item => item.preview)) this.store.archiveContext([message], shown);
      pages.push({ recordId: contextRecordId(message), ids: shown });
      for (const item of entries) this.advanceReadThrough(item, ids);
    }
    if (pages.length || ids.size) this.store.acceptRecallPages(pages, ids, this.thought.reviewing);
  }

  private recordPendingRecalls() {
    if (!this.pendingRecalls.size) return;
    const fresh = [...this.pendingRecalls.entries()]
      .filter(([id]) => !this.broughtToMind.has(id))
      .map(([id, similarity]) => ({ id, similarity }));
    this.pendingRecalls.clear();
    if (!fresh.length) return;
    for (const item of fresh) this.broughtToMind.add(item.id);
    this.store.noteRecalled('spontaneous', fresh, { runId: this.runId, ...(this.owner === 'review' ? { reviewing: true } : {}) });
  }
  private async resolveThinkingMemoryView(signal?: AbortSignal) {
    if (this.owner !== 'main' || !this.recall?.rerankEnabled) return undefined;
    const key = this.observations.map(event => event.id).join(',');
    if (this.rerankCache?.key === key) {
      const active = this.store.activeMemories(this.rerankCache.recalled.map(item => item.memory.id));
      const recalled = this.rerankCache.recalled.filter(item => active.has(item.memory.id));
      const { development, listed, personLinks } = memoriesInView(this.config, this.store, undefined, this.observations);
      const recalledIds = new Set(recalled.map(item => item.memory.id));
      return { recalled, development, personLinks, listed: listed.filter(memory => !recalledIds.has(memory.id)) };
    }
    const view = await memoriesInViewAsync(this.config, this.store, this.recall, this.observations, Date.now(), signal);
    this.rerankCache = { key, recalled: view.recalled };
    return view;
  }
  private refreshContextSecrets(messages: AgentMessage[], route: string, secrets: readonly string[]) {
    if (secrets === this.checkedSecrets || (secrets.length === this.checkedSecrets.length && secrets.every((value, i) => value === this.checkedSecrets[i]))) return false;
    const redact = historyRedactor(secrets);
    const changed = new Map<AgentMessage, AgentMessage>();
    for (const message of messages) {
      const clean = redact.clean(message);
      if (clean !== message) changed.set(message, clean);
    }
    // A checkpoint references the archive by ID, as do read_context links from
    // earlier compactions. Re-archiving alone would leave those originals exposed.
    if (this.owner === 'main') {
      const records = this.store.db.prepare(`SELECT id,message FROM context_records
        WHERE instr(message,'<runtime_data>') OR instr(message,'inspect_actions')`);
      const updates = new Map<string, AgentMessage>();
      for (const row of records.iterate()) {
        if (!redact.matches(String(row.message))) continue;
        const original = JSON.parse(String(row.message)) as AgentMessage;
        const clean = redact.clean(original);
        if (clean !== original) updates.set(String(row.id), clean);
      }
      if (updates.size) this.store.transaction(() => {
        const update = this.store.db.prepare('UPDATE context_records SET message=? WHERE id=?');
        for (const [id, message] of updates) update.run(JSON.stringify(message), id);
        // Give the new content-addressed record the original time and sources
        // before a later thought can archive it with that thought's sources.
        const copy = this.store.db.prepare(`INSERT OR IGNORE INTO context_records(id,at,message,source_ids)
          SELECT ?,at,message,source_ids FROM context_records WHERE id=?`);
        for (const [original, clean] of changed) {
          const id = contextRecordId(original);
          if (updates.has(id)) copy.run(contextRecordId(clean), id);
        }
      });
    }
    if (changed.size) {
      this.meter.rebase(messages, prefix => prefix.map(message => changed.get(message) ?? message), route);
      // Pi, the rollback checkpoint and the active thought may share these objects.
      for (const [message, clean] of changed) Object.assign(message, clean);
    }
    if (this.runtimeSnapshot && redact.matches(JSON.stringify(this.runtimeSnapshot))) {
      this.runtimeSnapshot = JSON.parse(redact.serialize(this.runtimeSnapshot));
    }
    this.checkedSecrets = Object.isFrozen(secrets) ? secrets : [...secrets];
    return changed.size > 0;
  }
  private isPrimaryChatAction(action: Action): boolean {
    return action.chatAction ?? this.tools.plugins.chatAction(action.kind)
      ?? legacyChatDelivery(action.kind, action.conversation, action.status, action.result);
  }
  private isSnowballCandidate(tool: string): boolean {
    return this.owner === 'main'
      && tool !== 'remember'
      && tool !== 'retire_memory'
      && !this.tools.plugins.endsThought(tool, undefined)
      && !isLookup(this.tools, tool);
  }
  private recordChatThought(actedChat: boolean, tools: ReadonlySet<string>) {
    this.recentChatThoughts.push({ actedChat, tools: new Set(tools) });
    if (this.recentChatThoughts.length > SNOWBALL_WINDOW) {
      this.recentChatThoughts.splice(0, this.recentChatThoughts.length - SNOWBALL_WINDOW);
    }
  }
  private rebuildChatHistory(messages: readonly AgentMessage[]) {
    this.recentChatThoughts = [];
    this.loopingTools.clear();
    if (this.owner !== 'main') return;
    let current: { lifeOnly: boolean; actedChat: boolean; tools: Set<string> } | undefined;
    const flush = () => {
      if (current && !current.lifeOnly) this.recordChatThought(current.actedChat, current.tools);
      current = undefined;
    };
    for (const message of messages) {
      if (message.role === 'observation') {
        flush();
        current = { lifeOnly: message.lifeOnly, actedChat: false, tools: new Set() };
      } else if (message.role === 'assistant' && current && !current.lifeOnly) {
        for (const block of message.content) {
          if (block.type !== 'toolCall') continue;
          if (this.tools.plugins.endsThought(block.name, undefined)) current.actedChat = true;
          else if (this.isSnowballCandidate(block.name)) current.tools.add(block.name);
        }
      }
    }
    flush();
  }
  private runtimeContext(thinking = false, memoryView?: MemoryView, secrets = readRedactionSecrets(this.secrets)): RuntimeSnapshot {
    const runtime = buildRuntimeSnapshot({
      config: this.config, store: this.store, recall: this.recall, observations: this.observations, secrets,
      actionPerKindCap: action => this.isPrimaryChatAction(action) ? undefined : 2,
      ...(thinking ? { shown: this.runtimeSnapshot } : {}),
      ...(memoryView ? { memoryView } : {}),
    });
    // Recent event previews can quote the same archived reading the fresh trial is testing.
    if (this.freshContext) runtime.recentEvents = [];
    return runtime;
  }
  private message(observation: Observation) {
    return buildObservationMessage({
      config: this.config, store: this.store, tools: this.tools, model: this.agent.state.model,
      contextTokens: this.contextTokens, thought: this.thought, observation, signal: this.controller.signal,
    });
  }

  private declaredTools(): AgentTool[] {
    const tools = this.tools.declared();
    if (this.owner !== 'main' && ![CHATGPT, DEEPSEEK].includes(modelUse(this.config, this.owner).thinking.apiKeyEnv)) return tools;
    return tools.map(tool => ({
      ...tool,
      execute: async (callId, ...args) => {
        // Pi prepares the entire parallel batch before invoking any tool.
        if (this.subscriptionSession) await this.subscriptionSession.wait(args[1]);
        if (this.owner !== 'main') return tool.execute(callId, ...args);
        return toolExecution.run({ runId: this.runId, callId }, () => tool.execute(callId, ...args));
      },
    }));
  }
  private resetContext() {
    this.compactor.cancelBackground();
    this.sessionId = crypto.randomUUID();
    this.agent.sessionId = this.sessionId;
    this.tools.loading.restore([]);
    this.agent.reset(); this.agent.state.tools = this.declaredTools();
    this.agent.state.messages = [createInitialSystemMessage(this.instructions(), this.tools.declared().map(toToolDeclaration))!];
    this.meter.reset(); this.thought.sources.clear(); this.runtimeSnapshot = undefined; this.pendingInputs.clear();
    this.recentChatThoughts = []; this.loopingTools.clear();
  }
  /** Called only while the runtime has stopped dispatch and drained both brains. */
  refreshTools(): boolean {
    if (this.phase !== 'idle') throw new Error('Cannot replace tools during a thought.');
    const identity = contextIdentity(this.config, this.tools);
    const changed = identity !== this.identity;
    this.identity = identity;
    this.agent.state.tools = this.declaredTools();
    if (changed) { this.resetContext(); this.contextGeneration = -1; }
    return changed;
  }
  /** Append Pi's system tool-declaration delta when newly loaded tools have not yet entered the transcript (e.g. final turn at maxTurnsPerRun). */
  private withDeclaredToolUpdate(messages: AgentMessage[]): AgentMessage[] {
    const present = new Set(getCurrentTools(toModelMessages(messages)).map(tool => tool.name));
    const added = this.tools.declared().filter(tool => !present.has(tool.name)).map(toToolDeclaration);
    if (!added.length) return messages;
    return [...messages, { role: 'system', content: '', toolsAdded: added, timestamp: Date.now() }];
  }
  private pendingIndexes(messages: AgentMessage[]) {
    return this.pendingInputs.size ? messages.flatMap((m, i) => this.pendingInputs.has(m) ? [i] : []) : undefined;
  }
  private trackPendingImages(before: AgentMessage[], after: AgentMessage[]) {
    before.forEach((item, i) => {
      if (item.role === 'toolResult' && item !== after[i] && this.pendingInputs.has(item)) this.pendingInputs.add(after[i]!);
    });
  }
  private checkpoint(): ContextCheckpoint {
    return {
      identity: this.identity,
      generation: this.contextGeneration,
      messages: this.agent.state.messages.slice(),
      sources: [...this.thought.sources],
      pendingInputs: this.pendingIndexes(this.agent.state.messages),
      anchor: this.meter.anchor,
      sessionId: this.sessionId,
      route: modelRoute(this.agent.state.model),
    };
  }
  private restore(checkpoint: ContextCheckpoint) {
    const currentRoute = modelRoute(this.agent.state.model);
    const handoff = Boolean(checkpoint.route && checkpoint.route !== currentRoute);
    const flattenToolCalls = handoff && requiresThoughtSignatures(this.agent.state.model);
    const sanitized = stripInvalidToolCalls(checkpoint.messages);
    const pending = new Set((checkpoint.pendingInputs ?? []).map(index => checkpoint.messages[index]));
    // A flattened user note cannot carry a pending tool result. Keep the archive
    // address so a later read_context can cite exactly the part it returns.
    const portable = flattenToolCalls && pending.size ? sanitized.messages.map(message =>
      message.role === 'toolResult' && message.toolName === 'recall' && pending.has(message)
        ? { ...message, content: [{ type: 'text' as const, text: `[Unread recall. Use read_context ${contextRecordId(message)} to read it.]` }] }
        : message) : sanitized.messages;
    const restoredMessages = handoff ? portableMessages(portable, { flattenToolCalls }) : sanitized.messages;
    this.tools.loading.restore(getCurrentTools(toModelMessages(restoredMessages)).map(tool => tool.name));
    this.agent.reset(); this.agent.state.tools = this.declaredTools();
    this.runtimeSnapshot = undefined;
    this.agent.state.messages = restoredMessages;
    this.pendingInputs.clear();
    for (const message of pending) {
      if ((message?.role === 'user' || message?.role === 'toolResult') && restoredMessages.includes(message)) this.pendingInputs.add(message);
    }
    for (const message of restoredMessages) {
      if (message.role === 'user' && typeof message.content === 'string' && message.content.startsWith('<runtime_data>')) {
        const data = JSON.parse(message.content.slice('<runtime_data>'.length, message.content.lastIndexOf('</runtime_data>'))) as RuntimeSnapshot;
        this.runtimeSnapshot = applyRuntimeUpdate(this.runtimeSnapshot, data);
      }
    }
    if (sanitized.changed) {
      this.store.log('invalid_tool_calls_stripped', { owner: this.owner, phase: 'restore', removed: sanitized.changed });
    }
    if (handoff) {
      this.meter.reset();
      this.sessionId = crypto.randomUUID();
      this.agent.sessionId = this.sessionId;
      this.store.log('context_model_handoff', {
        owner: this.owner,
        from: checkpoint.route,
        to: currentRoute,
        messages: restoredMessages.length,
        ...(flattenToolCalls ? { flattenedToolCalls: true } : {}),
      });
    } else {
      this.meter.anchor = sanitized.changed ? undefined : checkpoint.anchor;
      if (checkpoint.sessionId) {
        this.sessionId = checkpoint.sessionId;
        this.agent.sessionId = this.sessionId;
      }
    }
    this.contextGeneration = checkpoint.generation;
    this.thought.sources = new Set(checkpoint.sources);
    this.rebuildChatHistory(restoredMessages);
  }
  /** Load the persisted working context unless this process already holds it for the current management state. */
  private prepare(generation: number) {
    const load = this.contextGeneration !== generation;
    if (load) this.resetContext();
    const saved = load ? this.store.loadContext(this.identity) : undefined;
    const secrets = readRedactionSecrets(this.secrets);
    // Refresh the committed prefix before a provider handoff can flatten tool
    // results or idle compaction can send them for summarization.
    if (saved) this.meter.anchor = saved.anchor;
    let dirtySaved = false;
    if (saved) {
      const sanitized = stripInvalidToolCalls(saved.messages);
      if (sanitized.changed) {
        if (saved.pendingInputs?.length) {
          const pending = new Set(saved.pendingInputs.map(i => saved.messages[i]));
          saved.pendingInputs = sanitized.messages.flatMap((m, i) => pending.has(m) ? [i] : []);
        }
        saved.messages = sanitized.messages;
        saved.anchor = undefined;
        this.meter.reset();
        dirtySaved = true;
        this.store.log('invalid_tool_calls_stripped', { owner: this.owner, phase: 'restore', removed: sanitized.changed });
      }
    }
    const changed = this.refreshContextSecrets(saved?.messages ?? this.agent.state.messages, saved?.route ?? modelRoute(this.agent.state.model), secrets);
    if ((changed || dirtySaved) && this.owner === 'main' && !this.store.settings().paused) {
      const checkpoint = saved ?? this.checkpoint();
      checkpoint.anchor = this.meter.anchor;
      this.store.saveContext(checkpoint);
    }
    if (load) {
      let restored = false;
      if (saved) { try { this.restore(saved); restored = true; } catch { this.resetContext(); } }
      if (!restored && this.owner === 'main') {
        const seeded = buildSeedTurns({
          config: this.config, store: this.store, tools: this.tools, model: this.agent.state.model,
          budget: this.budget(this.agent.state.model).budget, secrets,
        });
        for (const message of seeded) if (message.role === 'user') this.pendingInputs.add(message);
        if (seeded.length) this.agent.state.messages = [...this.agent.state.messages, ...seeded];
      }
    }
    this.agent.state.tools = this.declaredTools();
    this.contextGeneration = generation;
  }
  private revert(checkpoint: ContextCheckpoint, generation: number) {
    if (this.store.settings().generation === generation) this.restore(checkpoint);
    else { this.resetContext(); this.thought.sources.clear(); this.contextGeneration = -1; }
  }
  private recoverOverflow() {
    if (!this.remainingCalls()) return;
    const model = this.agent.state.model;
    return this.compactor.recoverOverflow({
      last: this.lastAssistant,
      preempted: this.preempted,
      signal: this.controller.signal,
      model,
      budget: this.budget(model),
      messages: this.agent.state.messages,
      applyShrunk: shrunk => { this.agent.state.messages = shrunk; this.lastAssistant = undefined; },
      continueRun: async () => {
        await this.agent.continue();
        return !this.agent.state.errorMessage && !this.preempted && !this.controller.signal.aborted;
      },
    });
  }

  /** Continue Pi's prepared exchange, never the calls that produced its results. */
  private async recoverRequest(rollback?: ContextCheckpoint) {
    await this.recoverOverflow();
    for (let retries = 0; ; retries++) {
      const last = this.lastAssistant;
      if (last?.stopReason !== 'error' || isPayloadTooLarge(last) || isContextOverflow(last, this.contextTokens)
        || classifyError(last.errorMessage) !== 'rejected') return;
      const refused = this.pendingRequest.filter((m): m is ToolResultMessage => m.role === 'toolResult' && this.pendingInputs.has(m));
      if (!refused.length) return;

      // Pruning or resizing can give the live request a different object from the
      // archived original. Match only unaccepted results, even if call IDs repeat.
      const ids = new Set(refused.map(m => m.toolCallId));
      const omit = (message: AgentMessage): AgentMessage => {
        if (message.role !== 'toolResult' || !this.pendingInputs.has(message) || !ids.has(message.toolCallId)) return message;
        return { ...message, details: undefined, content: [{ type: 'text', text: OMITTED_LOOKUP }] };
      };
      this.agent.state.messages = this.pendingRequest.map(omit);
      // Even the last refusal must leave a safe checkpoint. The original was
      // archived at turn completion, with its sources for forgetting.
      if (!this.completed && rollback) this.completed = { ...rollback, anchor: rollback.anchor, seen: [], compactions: 0, turns: 0 };
      if (this.completed) {
        this.completed.messages = this.completed.messages.map(omit);
        this.completed.pendingInputs = this.pendingIndexes(this.completed.messages);
      }
      if (refused.some(m => m.toolName === 'read_chat_record')) this.thought.reviewMarks?.clear();
      if (retries >= 2 || !this.remainingCalls() || this.preempted || this.controller.signal.aborted) return;
      this.store.log('lookup_content_omitted', {
        runId: this.runId, owner: this.owner, tools: [...new Set(refused.map(m => m.toolName))], results: refused.length,
        images: refused.reduce((n, m) => n + m.content.filter(block => block.type === 'image').length, 0),
      });
      this.controller.signal.throwIfAborted();
      this.lastAssistant = undefined;
      this.agent.state.tools = this.declaredTools();
      await this.agent.continue();
    }
  }

  async run(observation: Observation, options?: { freshContext: true }) {
    const generation = this.store.settings().generation;
    this.prepare(generation);
    const rollback = this.checkpoint(); this.compactions = []; this.completed = undefined; this.lastAssistant = undefined; this.invalidToolTurns = 0; this.invalidToolError = undefined;
    if (options?.freshContext) { this.resetContext(); this.freshContext = true; }
    this.seen.clear(); this.broughtToMind.clear(); this.pendingRecalls.clear(); this.rerankCache = undefined; this.repeatedCalls.clear(); this.callCursors.clear(); this.batchContinuationKeys.clear(); this.noopCalls.clear(); this.lookupCalls.clear(); this.otherCalls.clear(); this.thoughtActedChat = false; this.thoughtSnowballTools.clear(); this.turns = 0; this.runId = crypto.randomUUID(); this.observations = [...observation.events];
    this.engaged = new Set(observation.events.filter(event => !ownEvent(event) && !ambientEvent(event)).map(eventChat).filter((chat): chat is string => chat !== undefined));
    this.stale.clear(); this.preempted = false;
    this.controller = new AbortController();
    // A thought cites what it had in view, not everything the working context has held since it began (ADR-0017).
    this.thought = {
      generation, sources: new Set(), triggers: new Set(), lifeOnly: true,
      onPersonLinksChanged: split => {
        this.rerankCache = undefined;
        this.personGroupSplit ||= split;
        for (const key of this.repeatedCalls) if (key.startsWith('recall:')) this.repeatedCalls.delete(key);
      },
    };
    this.readThrough.clear();
    this.readContextProgress.clear();
    if (this.owner === 'main') this.xray = new ThoughtXray(this.store, this.runId, this.secrets);
    this.display(monitor => monitor.startRun(this.runId, observation));
    let outcome: 'done' | 'error' | 'interrupted' = 'done';
    let turnLimit = false;
    // Unlike the loop breaker, the trace covers the whole run, including actions before a steered observation.
    let actedChat = false;
    let unsubscribe: (() => void) | undefined;
    try {
      this.subscriptionSession = bindModelSession(this.credential, modelUse(this.config, this.owner).thinking.apiKeyEnv);
      if (this.subscriptionSession) this.thought.checkTool = this.subscriptionSession.check;
      unsubscribe = this.store.subscribe(notice => {
        if (notice.kind !== 'action' || !['success', 'unknown'].includes(notice.action.status)) return;
        const tool = toolExecution.getStore();
        if (tool?.runId !== this.runId) return;
        this.actionCalls.add(tool.callId);
        if (notice.action.status === 'success' && this.isPrimaryChatAction(notice.action)) actedChat = true;
      });
      const message = await this.message(observation);
      this.controller.signal.throwIfAborted();
      await this.agent.prompt(message);
      if (this.subscriptionSession) await this.subscriptionSession.wait(this.controller.signal);
      await this.recoverRequest(rollback);
      if (this.subscriptionSession) await this.subscriptionSession.wait(this.controller.signal);
      // A preempted thought ends without its unfinished call and is saved like any other (ADR-0002).
      if (this.preempted) this.agent.state.messages = this.agent.state.messages.filter(item => !(item.role === 'assistant' && item.stopReason === 'aborted'));
      else if (this.agent.state.errorMessage) throw new Error(this.agent.state.errorMessage);
      else if (this.invalidToolError) throw new Error(this.invalidToolError);
      this.controller.signal.throwIfAborted();
      ensureCurrent(this.store, this.thought);
      if (!this.preempted && this.owner === 'main' && !this.thought.lifeOnly) {
        this.recordChatThought(this.thoughtActedChat, this.thoughtSnowballTools);
      }
      // Commit any final-turn tool declarations before folding, background compaction, and checkpointing.
      this.agent.state.messages = this.withDeclaredToolUpdate(this.agent.state.messages);
      this.agent.state.tools = this.declaredTools();
      turnLimit = this.recordTurnLimit(actedChat);
      // The next thought decides again, so a preempted one leaves what it was looking at for it to fold.
      this.fold(!this.preempted, !this.preempted && !turnLimit);
      if (this.compactor.hasReadySummary) this.agent.state.messages = this.compactor.applyBackground(this.agent.state.messages, this.runtimeContext(), undefined, this.budget(this.agent.state.model).budget);
      this.store.saveContext(this.checkpoint(), [...this.seen], this.compactions);
      this.seen.clear();
    }
    catch (error) {
      const timeout = this.timeoutError;
      outcome = this.controller.signal.aborted && !timeout ? 'interrupted' : 'error';
      // An operator's stop discards the thought (ADR-0002); a failed call undoes nothing the thought already did (ADR-0024).
      const committed = outcome === 'interrupted' ? undefined : this.keepCompleted(generation);
      if (!committed) this.revert(rollback, generation);
      const session = this.subscriptionSession;
      if (session && !session.session) {
        const pending = [...session.sentBatches].filter(id => !committed?.has(id));
        if (pending.length) {
          try { session.check(); } catch { throw new DeepSeekTurnInterrupted(this.runId, pending); }
        }
      }
      throw timeout ?? error;
    }
    finally {
      this.freshContext = false;
      unsubscribe?.();
      this.actionCalls.clear();
      delete this.thought.checkTool;
      this.subscriptionSession = undefined;
      delete this.thought.recallBudget;
      this.pendingRecalls.clear(); this.rerankCache = undefined;
      this.finishRequest(undefined, this.preempted || this.controller.signal.aborted);
      this.display(monitor => monitor.endRun(this.preempted ? 'interrupted' : outcome));
      this.inFlightCalls.clear();
      this.inFlightKeys.clear();
      this.batchContinuationKeys.clear();
      this.agent.clearAllQueues(); this.phase = 'idle'; this.preempted = false;
      this.xray?.settle(outcome, turnLimit);
      this.xray = undefined;
    }
  }

  private requireCompletedReview() {
    const last = this.lastAssistant;
    if (!last || last.stopReason !== 'stop' || last.content.some(block => block.type === 'toolCall') || isContextOverflow(last, this.contextTokens)) {
      throw new Error('Review stopped before a complete decision consumed the final results.');
    }
    if (this.failedReviewReads.size) throw new Error(`Unresolved review lookups: ${[...new Set(this.failedReviewReads.values())].join(', ')}`);
    for (const event of this.observations) {
      const ids = event.payload.revisit;
      if (Array.isArray(ids) && ids.some(id => this.readThrough.get(id) !== null)) throw new Error('Review stopped with unread memories.');
    }
  }

  /** A memory review runs apart from the conversations, in a working context of its own that starts from runtime state and ends with it; nothing steers into it (ADR-0012). */
  async review(observation: Observation) {
    const generation = this.store.settings().generation;
    this.resetContext(); this.compactions = []; this.lastAssistant = undefined; this.invalidToolTurns = 0; this.invalidToolError = undefined;
    this.seen.clear(); this.broughtToMind.clear(); this.pendingRecalls.clear(); this.rerankCache = undefined; this.repeatedCalls.clear(); this.callCursors.clear(); this.batchContinuationKeys.clear(); this.noopCalls.clear(); this.lookupCalls.clear(); this.otherCalls.clear(); this.thoughtActedChat = false; this.thoughtSnowballTools.clear(); this.turns = 0; this.runId = crypto.randomUUID(); this.observations = [...observation.events];
    this.engaged = new Set(); this.stale.clear(); this.preempted = false;
    this.controller = new AbortController();
    this.failedReviewReads.clear();
    this.readThrough.clear();
    this.readContextProgress.clear();
    this.thought = { generation, sources: new Set(), triggers: new Set(), lifeOnly: false, reviewing: true, reviewMarks: new Map(), ...(observation.events.some(event => Array.isArray(event.payload.revisit)) ? { revisiting: true } : {}) };
    this.store.log('review_started', { runId: this.runId, eventIds: observation.events.map(event => event.id) });
    try {
      this.subscriptionSession = bindModelSession(this.credential, modelUse(this.config, this.owner).thinking.apiKeyEnv);
      if (this.subscriptionSession) this.thought.checkTool = this.subscriptionSession.check;
      const message = await this.message(observation);
      this.controller.signal.throwIfAborted();
      await this.agent.prompt(message);
      if (this.subscriptionSession) await this.subscriptionSession.wait(this.controller.signal);
      await this.recoverRequest();
      if (this.subscriptionSession) await this.subscriptionSession.wait(this.controller.signal);
      if (this.agent.state.errorMessage) throw new Error(this.agent.state.errorMessage);
      if (this.invalidToolError) throw new Error(this.invalidToolError);
      this.controller.signal.throwIfAborted();
      ensureCurrent(this.store, this.thought);
      this.recordTurnLimit();
      this.requireCompletedReview();
      this.store.log('review_finished', { runId: this.runId, calls: this.turns });
    }
    catch (error) { throw this.timeoutError ?? error; }
    finally {
      delete this.thought.checkTool;
      this.subscriptionSession = undefined;
      delete this.thought.recallBudget;
      this.pendingRecalls.clear();
      this.finishRequest();
      for (const compacted of this.compactions) this.store.log('context_compacted', compacted);
      this.inFlightCalls.clear();
      this.inFlightKeys.clear();
      this.batchContinuationKeys.clear();
      this.agent.clearAllQueues(); this.phase = 'idle'; this.resetContext();
    }
  }

  /** A message to the digital life in a chat this thought is engaged in: anything in a private chat, or a mention of or reply to it in a group. */
  private addressed(event: EnvironmentEvent): boolean {
    const chat = eventChat(event);
    return event.kind === 'message' && chat !== undefined && this.engaged.has(chat) && event.source?.addressed === true;
  }
  /** A recall notice targeting a message this thought is currently deciding on (ADR-0002). */
  private isRecallOfObserved(event: EnvironmentEvent): boolean {
    if (!event.kind.includes('recall')) return false;
    const chat = eventChat(event);
    // A steered message can already be in view before the first action engages its conversation.
    if (!chat) return false;
    const targetId = event.payload.message_id ?? event.source?.messageId;
    if (targetId === undefined || targetId === null) return false;
    const target = String(targetId);
    return this.observations.some(observed =>
      observed.kind === 'message'
      && eventChat(observed) === chat
      && String(observed.source?.messageId ?? observed.payload.message_id ?? '') === target,
    );
  }
  /** Block a non-chat tool that has snowballed across consecutive silent chat turns without sending any chat action (ADR-0024). */
  private skipSnowball(callId: string, tool: string): BeforeToolCallResult | undefined {
    if (this.owner !== 'main' || this.thought.lifeOnly || !this.isSnowballCandidate(tool)) return;
    if (this.thoughtActedChat || this.batch.some(name => this.tools.plugins.endsThought(name, undefined))) return;
    const recentSilentUses = this.recentChatThoughts.filter(entry => !entry.actedChat && entry.tools.has(tool)).length;
    if (recentSilentUses < SNOWBALL_THRESHOLD) return;
    this.noopCalls.add(callId);
    this.loopingTools.add(tool);
    this.store.log('tool_loop_detected', { runId: this.runId, tool, recentSilentUses, window: SNOWBALL_WINDOW });
    return {
      block: true,
      reason: RUNTIME_FRAMES.snowballBlockReason(tool),
      terminate: true,
    };
  }
  /** Stop a thought whose model is deciding without a newer addressed message; a call already answered is left to its tools. */
  private preempt(event: EnvironmentEvent, counted = false): boolean {
    if (this.phase !== 'preparing' && this.phase !== 'calling') return false;
    if (!counted) { if (this.preemptions >= this.config.limits.maxPreemptions) return false; this.preemptions++; }
    this.preempted = true;
    if (this.xray) this.xray.preemptedByEventId = event.id;
    this.store.log('thought_preempted', { runId: this.runId, phase: this.phase, eventId: event.id, ...(this.phase === 'calling' ? { callMs: Date.now() - this.callStartedAt } : {}) });
    if (this.phase === 'calling') this.agent.abort();
    return true;
  }
  /** A message, sticker, reaction, or poke not yet sent when an addressed message arrived in its chat is skipped, so the model decides again. */
  private async skipStale(tool: string, args: unknown): Promise<BeforeToolCallResult | undefined> {
    const chat = this.tools.plugins.chatTarget(tool, args, true);
    if (!chat || !this.stale.has(chat)) return;
    if (!this.skipped) {
      if (this.preemptions >= this.config.limits.maxPreemptions) return;
      this.skipped = true; this.preemptions++;
      this.store.log('thought_preempted', { runId: this.runId, phase: 'acting', chat });
    }
    return { block: true, reason: RUNTIME_FRAMES.staleBlockReason(chat) };
  }
  private repeatable(tool: string, args: unknown, details?: unknown): boolean {
    return stateCheckedTools.has(tool) || this.tools.plugins.endsThought(tool, details)
      || (details as { repeatable?: unknown } | undefined)?.repeatable === true
      || (tool === 'read_chat_record' && !!this.thought.reviewing && !(args as { from?: unknown } | undefined)?.from);
  }
  /** Extract an advancing cursor from a sequential read-only stateful reader so same-args continuation can proceed across turns without loosening write or same-batch dedup. */
  private continuationCursor(toolName: string, args: unknown, result: { content: unknown; details?: unknown }): string | undefined {
    const tool = this.tools.current().find(item => item.name === toolName) as PluginTool | undefined;
    if (!tool || tool.readOnly !== true || tool.executionMode === 'parallel') return undefined;
    const explicit = (result.details as { continuationCursor?: unknown } | undefined)?.continuationCursor;
    if (explicit !== undefined) {
      return typeof explicit === 'string' && explicit.length > 0 ? `explicit:${explicit}` : undefined;
    }
    const props = (tool.parameters as { properties?: Record<string, unknown> } | undefined)?.properties;
    if (!props || !Object.prototype.hasOwnProperty.call(props, 'restart')) return undefined;
    if (args && typeof args === 'object') {
      const a = args as Record<string, unknown>;
      if (a.restart === true || a.offset !== undefined || a.page !== undefined || a.cursor !== undefined) return undefined;
    }
    const content = Array.isArray(result.content) ? result.content : [];
    const block = content.find((item): item is { type: 'text'; text: string } =>
      Boolean(item) && typeof item === 'object' && (item as { type?: unknown }).type === 'text' && typeof (item as { text?: unknown }).text === 'string');
    if (!block) return undefined;
    let parsed: unknown;
    try { parsed = JSON.parse(block.text); } catch { return undefined; }
    if (!parsed || typeof parsed !== 'object') return undefined;
    const outer = parsed as Record<string, unknown>;
    const payload = outer.result && typeof outer.result === 'object' ? (outer.result as Record<string, unknown>) : outer;
    if (Object.prototype.hasOwnProperty.call(payload, 'nextCursor')) {
      if (payload.nextCursor === null || payload.nextCursor === undefined) return undefined;
      if (payload.partReadingComplete === true && payload.reachedLastPart === true) return undefined;
      if (Object.prototype.hasOwnProperty.call(payload, 'subtitles') && payload.subtitles && typeof payload.subtitles === 'object') {
        const subs = payload.subtitles as { status?: unknown; lines?: unknown };
        if (subs.status !== 'available') return undefined;
        if (Array.isArray(subs.lines) && subs.lines.length === 0) return undefined;
      }
      return `cursor:${stableJson(payload.nextCursor)}`;
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'nextOffset')) {
      if (payload.nextOffset === null || payload.nextOffset === undefined || payload.complete === true) return undefined;
      if (typeof payload.offset === 'number' && typeof payload.nextOffset === 'number' && payload.nextOffset <= payload.offset) return undefined;
      return `offset:${String(payload.nextOffset)}`;
    }
    if (payload.captions && typeof payload.captions === 'object') {
      const captions = payload.captions as { status?: unknown; complete?: unknown; offset?: unknown; nextOffset?: unknown };
      if (captions.status !== 'available' || captions.complete === true || typeof captions.nextOffset !== 'number') return undefined;
      if (typeof captions.offset === 'number' && captions.nextOffset <= captions.offset) return undefined;
      return `captions:${captions.nextOffset}`;
    }
    return undefined;
  }
  /** Pi prepares every parallel call before starting any of them. Reserve now, remember only successes (ADR-0024). */
  private skipRepeated(callId: string, tool: string, args: unknown): BeforeToolCallResult | undefined {
    if (this.repeatable(tool, args)) return;
    const key = `${tool}:${stableJson(args)}`;
    if (!this.repeatedCalls.has(key) && !this.inFlightCalls.has(key) && !this.batchContinuationKeys.has(key)) {
      this.inFlightCalls.add(key);
      this.inFlightKeys.set(callId, key);
      return;
    }
    this.noopCalls.add(callId);
    return { block: true, reason: RUNTIME_FRAMES.repeatedBlockReason, terminate: true };
  }
  /** `ended`: the thought came to its own end, so lookups that led to nothing else leave with it. */
  private fold(everything = true, ended = false) {
    const acted = [...this.otherCalls].some(id => !this.noopCalls.has(id));
    const options = { everything, noopCalls: this.noopCalls, ...(ended && !acted ? { lookupCalls: this.lookupCalls } : {}), imageViewer: (label: string) => this.tools.plugins.imageViewer(label) ?? stillViewer(label) };
    const result = foldThoughtMessages(this.agent.state.messages, options);
    if (!result.changed) return;
    this.store.archiveContext(this.agent.state.messages, [...this.thought.sources]);
    this.meter.rebase(this.agent.state.messages, list => foldThoughtMessages(list, options).messages, modelRoute(this.agent.state.model));
    this.agent.state.messages = result.messages;
    this.store.log('context_folded', { runId: this.runId, ...result.counts });
  }
  private stageTurn(messages: AgentMessage[], anchor?: ContextCheckpoint['anchor']) {
    this.completed = {
      messages: messages.slice(), seen: [...this.seen], sources: [...this.thought.sources],
      pendingInputs: this.pendingIndexes(messages), compactions: this.compactions.length,
      anchor, turns: (this.completed?.turns ?? 0) + 1,
    };
  }
  /** Save a failed thought as it stood after its last completed turn (ADR-0024). */
  private keepCompleted(generation: number): Set<string> | undefined {
    const completed = this.completed;
    if (!completed || this.store.settings().generation !== generation) return;
    try {
      this.restore({ identity: this.identity, generation, messages: completed.messages, sources: completed.sources, pendingInputs: completed.pendingInputs, anchor: completed.anchor });
      ensureCurrent(this.store, this.thought);
      if (completed.turns) this.fold();
      this.store.saveContext(this.checkpoint(), completed.seen, this.compactions.slice(0, completed.compactions));
      if (completed.turns) this.store.log('thought_turns_kept', { runId: this.runId, turns: completed.turns, batches: completed.seen.length });
      this.seen.clear();
      return new Set(completed.seen);
    } catch { return undefined; }
  }
  /** Persist an idle replacement without acknowledging events or changing an active thought's bookkeeping. */
  private saveIdleContext(messages: AgentMessage[], records: Record<string, unknown>[]) {
    const rollback = this.checkpoint();
    try {
      this.agent.state.messages = messages;
      this.store.saveContext(this.checkpoint(), [], records);
    } catch (error) { this.revert(rollback, rollback.generation); throw error; }
  }
  /** Start one summary of an idle snapshot. It keeps running while new thoughts append to the live context. */
  consolidate(): Promise<void> {
    return this.compactor.consolidate({
      isBusy: () => this.phase !== 'idle' || this.agent.state.isStreaming,
      prepare: generation => this.prepare(generation),
      getModel: () => this.agent.state.model,
      getMessages: () => this.agent.state.messages,
      budget: model => this.budget(model),
      saveIdleContext: (messages, records) => this.saveIdleContext(messages, records),
    });
  }
  async steer(observation: Observation): Promise<boolean> {
    const runId = this.runId;
    if (!this.streaming) return false;
    const interrupting = observation.events.filter(event => this.addressed(event) || this.isRecallOfObserved(event));
    // Declined here, the observation returns to pending and starts the next thought.
    if (interrupting.length && this.preempt(interrupting[0]!)) return false;
    const before = this.preemptions;
    const stale = () => { if (this.preemptions < this.config.limits.maxPreemptions) for (const event of interrupting) this.stale.add(eventChat(event)!); };
    stale();
    const message = await this.message(observation);
    // The run may have ended, or another begun, while images were downloading.
    if (!this.streaming || this.runId !== runId) return false;
    // The tools may also have finished meanwhile and the model begun deciding again without this message, which is not yet in its view.
    if (interrupting.length && this.preempt(interrupting[0]!, this.preemptions > before)) return false;
    stale();
    this.observations.push(...observation.events);
    this.display(monitor => monitor.observation(observation));
    this.agent.steer(message); return true;
  }
}
