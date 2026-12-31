import { DEEPSEEK, DeepSeekTurnInterrupted } from './deepseek-store.js';
import { CHATGPT, credentialReady, subscription } from './oauth-store.js';
import { SubscriptionPolicy } from './subscription.js';
import { environmentCredential, readRedactionSecrets, redactKnownValues, redactionSecrets, type CredentialReader, type RedactionSecrets } from './credentials.js';
import { Agent, type AgentMessage, type AgentTool, type BeforeToolCallResult, type StreamFn } from '@earendil-works/pi-agent-core';
import { createModelBackend, initialThinkingLevel, modelBudget, modelRoute, modelUse, requiresThoughtSignatures, shouldMergeConsecutiveUsers, withMedia, withToolLoader, type ModelOwner } from './model.js';
import { createInitialSystemMessage, getCurrentSystemPrompt, getCurrentTools, isContextOverflow, toToolDeclaration, type AssistantMessage, type Model, type ToolResultMessage } from '@earendil-works/pi-ai';
import type { Config } from './config.js';
import { ThoughtTimeoutError } from './attention-health.js';
import { classifyError } from './failure-policy.js';
import { systemInstructions } from './prompts.js';
import { RUNTIME_FRAMES } from './prompts/runtime-frames.js';
import { toolExecution, type Monitor } from './monitor.js';
import type { Action, EnvironmentEvent, Observation } from './domain.js';
import { eventChat } from './domain.js';
import { Store, digest } from './store.js';
import { legacyChatDelivery, redactActionRecord } from './store/conversations.js';
import { DEFAULT_MAX_REQUEST_IMAGE_BYTES, fitRequestImages, normalizeImageBlocks } from './image.js';
import { ensureCurrent, FIND_TOOLS, isLookup, type ThoughtContext, type ToolSet } from './tools.js';
import { stillViewer, type PluginTool } from './tool-runtime.js';
import { fitNewLoads } from './tool-discovery.js';
import { contextRecordId, estimatedContextTokens, foldEarlierImages, foldImages, foldNoopCalls, foldReplies, IMAGE_TOKENS, isNativeSummary, isValidToolName, messageTokens, portableMessages, pruneToolResults, stripInvalidToolCalls, TokenMeter, toModelMessages, type ContextCheckpoint } from './context.js';
import { applyRuntimeUpdate, boundRuntimeDelta, parseRuntimeMessage, runtimeContextTokens, runtimeEvidence, runtimeUpdate, withoutEventPreviews, type RuntimeSnapshot } from './runtime-context.js';
import { memoriesInView, memoriesInViewAsync, type MemoryView, type SemanticRecall } from './recall.js';
import {
  buildObservationMessage,
  buildRuntimeSnapshot,
  buildSeedTurns,
  snapshotForTail,
  runtimeMessage,
  shownRuntimeSnapshot,
} from './brain-observation.js';
import { ContextCompactor, foldThoughtMessages, isPayloadTooLarge } from './brain-compaction.js';
import { ChatHistory } from './brain-loops.js';
import { recordRequestFinished } from './brain-requests.js';
import { BrainRun } from './brain-run.js';
import { ThoughtXray } from './brain-xray.js';
import { historyDue } from './native-compaction.js';

const OMITTED_LOOKUP = 'The provider refused this content, so it was left out. Answer without it or look elsewhere.';

export interface Brain {
  readonly streaming: boolean;
  subscriptionRefusal?(purpose: 'thinking' | 'compaction'): string | undefined;
  readonly thought: ThoughtContext;
  run(observation: Observation, options?: { freshContext: true }): Promise<void>;
  review(observation: Observation): Promise<void>;
  steer(observation: Observation): Promise<boolean>;
  consolidate(): Promise<void>;
  maintenanceDue?(): boolean;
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

export class PiBrain implements Brain {
  /** Pi keeps the transcript, loaded tools and provider session between thoughts (ADR-0004). */
  readonly agent: Agent;
  // Idle compaction uses the last observations and sources. The scheduler reads review handoffs after review returns.
  private state: BrainRun | Pick<BrainRun, 'thought' | 'observations'> = {
    thought: { generation: 0, sources: new Set(), triggers: new Set(), lifeOnly: true },
    observations: [],
  };
  /** The identity and management generation decide when to replace the entire working context. */
  private identity: string;
  private contextGeneration = -1;
  private sessionId: string = crypto.randomUUID();
  /** Measured usage and the last runtime frame are the baseline for the next request, even after a restart. */
  private readonly meter = new TokenMeter();
  private runtimeSnapshot?: RuntimeSnapshot;
  // An unlink on the last turn still needs to withdraw detached impressions in the next delta.
  private personGroupSplit = false;
  // An idle replacement or a rejected request can persist inputs before a decision uses them.
  // Track the actual messages, so a later cut cannot transfer discarded candidates.
  private readonly pendingInputs = new Set<AgentMessage>();
  // Rescan the shared archive and cached prefix only when the set of secrets changes.
  private checkedSecrets: readonly string[] = [];
  /** Silent chat loops span several thoughts and mark tools for later unloading at compaction (ADR-0024). */
  private readonly history: ChatHistory;
  /** Preemptions since a decision was last carried out as made. */
  private preemptions = 0;
  /** Subscription refusals and an in-progress background summary can outlast the thought that started them. */
  private readonly policy = new SubscriptionPolicy();
  private readonly compactor: ContextCompactor;

  get thought() { return this.state.thought; }
  set thought(value: ThoughtContext) { this.state.thought = value; }

  private get active() { return this.state instanceof BrainRun ? this.state : undefined; }

  private requireRun() {
    const run = this.active;
    if (!run) throw new Error('No active thought or review.');
    return run;
  }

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
    const summary = compactionBackend ?? (config.compaction.model ? createModelBackend(use.compaction, credential, { requireVision: false, modelIdleTimeoutMs: config.limits.modelIdleTimeoutMs }) : undefined);
    const summaryBackend = summary && { model: summary.model, stream: loading(summary.stream) };
    if (!model.input.includes('image')) throw new Error('Select a model that supports image input.');
    tools.perceiveWith(model);
    this.identity = contextIdentity(config, tools);
    this.history = new ChatHistory(owner, tools);
    this.compactor = new ContextCompactor({
      config, store, owner, credential, meter: this.meter, stream, summaryBackend,
      getIdentity: () => this.identity,
      getSessionId: () => this.sessionId,
      getSubscription: () => this.active?.requests.session,
      getThought: () => this.thought,
      getRunId: () => this.requireRun().runId,
      getCompactions: () => this.requireRun().compactions,
      canSummarize: () => this.requireRun().requests.remaining > 1,
      setRuntimeSnapshot: (snapshot, message) => { this.runtimeSnapshot = snapshot; this.pendingInputs.add(message); },
      omitEventPreviews: ids => {
        // Preserve the view's identity. Only a new snapshot changes which
        // memories prepareRequest counts as selected for the current thought.
        const view = this.runtimeSnapshot;
        if (view) view.recentEvents = withoutEventPreviews(view, ids).recentEvents;
      },
      pendingInputs: this.pendingInputs,
      startRequest: (target, purpose, attempt) => this.requireRun().requests.start(target, purpose, attempt),
      finishRequest: (response, aborted) => this.requireRun().requests.finish(response, aborted),
      recordRequestFinished: (request, response, aborted) => recordRequestFinished(store, request, response, aborted),
      notifyCompacting: () => this.display(monitor => monitor.requestStarted('compacting')),
      runtimeContext: thinking => this.runtimeContext(thinking),
      imageViewer: label => this.tools.plugins.imageViewer(label) ?? stillViewer(label),
      deferredToolNames: () => new Set(this.tools.deferred().map(item => item.name)),
      blockedLoopTools: () => new Set(this.history.loopingTools),
      syncDeclaredTools: (messages, unloaded) => {
        this.tools.loading.restore(getCurrentTools(toModelMessages(messages)).map(tool => tool.name));
        this.agent.state.tools = this.declaredTools();
        for (const name of unloaded) this.history.loopingTools.delete(name);
      },
    });
    const initialThinking = initialThinkingLevel(model, use.thinking.thinkingLevel ?? 'off');
    const mergeUsers = shouldMergeConsecutiveUsers(use.thinking, model);
    const endsThought = (name: string, details?: unknown) => name === 'resume_rest' || tools.plugins.endsThought(name, details);
    this.agent = new Agent({
      initialState: { model, systemPrompt: this.instructions(), tools: this.declaredTools(), thinkingLevel: initialThinking },
      sessionId: this.sessionId,
      thinkingBudgets: use.thinking.thinkingBudgets,
      maxRetryDelayMs: use.thinking.maxRetryDelayMs ?? 60_000,
      streamFn: async (target, context, options) => {
        const run = this.requireRun();
        const session = run.requests.session;
        if (session) await session.wait(options?.signal);
        // Snapshot only current-run observations in Pi's prepared input. Queued steering
        // and earlier checkpoints are not new input. Record these IDs only at HTTP dispatch.
        const batches = session?.deepSeekGeneration ? run.pendingRequest.flatMap(message =>
          message.role === 'observation' && run.seen.has(message.batchId) ? [message.batchId] : []) : undefined;
        run.nativeReplay = this.compactor.replay(run.pendingRequest, target);
        return stream(target, context, {
          ...(run.nativeReplay && { nativeCompaction: run.nativeReplay }),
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
        const run = this.requireRun();
        if (run.requests.session) await run.requests.session.wait(signal);
        (isLookup(this.tools, toolCall.name) ? run.lookupCalls : run.otherCalls).add(toolCall.id);
        return (await this.skipStale(toolCall.name, args))
          ?? run.loops.before(toolCall.id, toolCall.name, args, run.batch);
      },
      // All calls must succeed and end the thought. A memory saved alongside a reply or a return to rest can end with it (ADR-0028).
      afterToolCall: async ({ toolCall, args, isError, result }) => {
        const run = this.requireRun();
        const key = run.loops.release(toolCall.id, toolCall.name, args);
        if (isError) return;
        const normalized = await normalizeImageBlocks(result.content, this.agent.state.model);
        const contentPatch = normalized.changed ? { content: normalized.content } : undefined;
        // A find_tools that loaded a tool changed what is declared, and its result is where the declaration stands.
        if (toolCall.name === FIND_TOOLS && (result.details as { loaded?: unknown } | undefined)?.loaded === true) { run.lookupCalls.delete(toolCall.id); run.otherCalls.add(toolCall.id); }
        if ((result.details as { noop?: unknown } | undefined)?.noop === true) {
          run.loops.noopCalls.add(toolCall.id);
          return { ...contentPatch, terminate: true };
        }
        run.loops.succeeded(key, toolCall.name, args, result);
        if (endsThought(toolCall.name, result.details) || (toolCall.name === 'remember' && run.batch.some(name => endsThought(name)))) {
          return { ...contentPatch, terminate: true };
        }
        return contentPatch;
      },
      prepareRequest: async ({ context, model: currentModel }, signal) => {
        const run = this.requireRun();
        run.pendingRequest = [];
        const first = run.requests.turns === 0;
        // Observations steered in for stale chats have entered by now.
        run.phase = 'preparing'; run.stale.clear(); run.skipped = false;
        this.display(monitor => monitor.preparingRequest());
        ensureCurrent(store, run.thought, signal);
        run.pendingRecalls.clear();
        const memoryView = await this.resolveThinkingMemoryView(signal)
          ?? memoriesInView(this.config, store, this.recall, run.observations);
        ensureCurrent(store, run.thought, signal);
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
          store.log('invalid_tool_calls_stripped', { runId: run.runId, owner, phase: 'request', removed: sanitized.changed });
        }
        // Replies before the newest observation belong to turns already answered; their actions stay, or what she noted when there were none (ADR-0024).
        const latest = messages.findLastIndex(message => message.role === 'observation');
        const foldEarlier = (list: AgentMessage[]) => {
          const dropped = foldNoopCalls(list, run.loops.noopCalls);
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
            store.log('context_folded', { runId: run.runId, images: earlyImages.changed, ...(earlyImages.media ? { media: earlyImages.media } : {}), early: true });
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
          store.log('context_images_resized', { runId: run.runId, owner, beforeBytes: fitted.beforeBytes, afterBytes: fitted.afterBytes, resized: fitted.resized });
        }
        ensureCurrent(store, run.thought, signal);
        // Main thoughts use the full budget while idle compaction runs separately.
        // Reviews have no idle period, so still make room on their first request.
        const limit = owner === 'review' && first ? Math.floor(budget * config.compaction.idleRatio) : budget;
        const shrunk = await this.compactor.shrink(messages, limit, budget, currentModel, runtime, signal);
        messages = shrunk.messages;
        if (shrunk.measured.tokens > budget) throw new Error('Required state or the latest observation exceeds the context budget; reduce the batch size or organize pending items.');
        const selection = this.runtimeSnapshot !== view ? this.runtimeSnapshot : visible;
        // Re-selected memories already present in the prefix are still relevant to this thought.
        run.requestSources.clear();
        for (const item of runtimeEvidence(selection, 'selection')) run.requestSources.add(item.id);
        for (const message of this.pendingInputs) {
          if (!messages.includes(message)) continue;
          const data = parseRuntimeMessage(message);
          if (data) for (const item of runtimeEvidence(data, 'presentation')) run.requestSources.add(item.id);
          if ('seedEventIds' in message && Array.isArray(message.seedEventIds)) {
            for (const id of message.seedEventIds) run.requestSources.add(id);
            if ('seedActionIds' in message && Array.isArray(message.seedActionIds)) {
              for (const id of message.seedActionIds) {
                for (const source of store.actionById(id)?.sources ?? []) run.requestSources.add(source);
              }
            }
          }
          if ('summarySources' in message && Array.isArray(message.summarySources)) {
            for (const id of message.summarySources) if (typeof id === 'string') run.requestSources.add(id);
          }
        }
        const recalled = new Set((selection.recalled as { id: string }[]).map(item => item.id));
        for (const { memory, similarity } of memoryView.recalled) {
          if (recalled.has(memory.id) && !run.broughtToMind.has(memory.id)) run.pendingRecalls.set(memory.id, similarity);
        }
        run.xray?.prepare(selection, run.observations, run.pendingRecalls);
        // A summary can spend the penultimate call. Use only space left in the prepared request for the reminder.
        const hint = !run.thought.reviewing && run.requests.remaining === 1
          ? runtimeMessage({ format: 'delta', lastStep: RUNTIME_FRAMES.lastThoughtStep }) : undefined;
        const request = hint && shrunk.measured.tokens + messageTokens(hint) <= budget ? [...messages, hint] : messages;
        const measured = request === messages ? shrunk.measured : this.meter.measure(request, route);
        store.log('context_budget', { runId: run.runId, owner, ...measured, inputBudget: budget, outputReserveTokens: modelUse(config, owner).limits.outputReserveTokens, safetyTokens: config.limits.contextSafetyTokens });
        if (run.requests.session) await run.requests.session.wait(signal);
        ensureCurrent(store, run.thought, signal);
        // A preemption that came during preparation ends the thought before its call; what preparation did is kept.
        if (run.preempted) this.agent.abort(); else run.requests.start(currentModel, owner === 'main' ? 'thought' : 'review');
        // Pi keeps its event transcript separately from the prepared request context.
        run.pendingRequest = messages.slice(); run.pendingRoute = route;
        this.agent.state.messages = messages.slice();
        run.phase = 'calling'; run.callStartedAt = Date.now();
        if (!run.preempted) this.display(monitor => monitor.requestStarted());
        return { context: { ...context, messages: request } };
      },
      finishTurn: ({ message }) => {
        const run = this.requireRun();
        if (!['error', 'aborted'].includes(message.stopReason)) {
          const toolCalls = message.content.filter(block => block.type === 'toolCall');
          const hasInvalid = toolCalls.some(block => !isValidToolName(block.name));
          const hasValid = toolCalls.some(block => isValidToolName(block.name));
          const hasText = message.content.some(block => block.type === 'text' && block.text.trim().length > 0);
          if (hasInvalid && !hasValid) {
            if (hasText) {
              run.invalidToolTurns = 0;
              return { action: 'end' };
            }
            run.invalidToolTurns++;
            const exhausted = run.invalidToolTurns >= 2 || (config.limits.maxTurnsPerRun !== null && run.requests.turns >= config.limits.maxTurnsPerRun);
            if (exhausted) {
              run.invalidToolError = 'Model returned malformed tool calls without a tool name.';
              return { action: 'end' };
            }
            return undefined;
          }
          run.invalidToolTurns = 0;
        }
        return run.requests.remaining === 0 ? { action: 'end' } : undefined;
      },
    });
    // Pi appends the declaration delta only after this batch. Count earlier
    // loads in the same reply even before they enter the transcript.
    tools.loading.setBudget(() => this.discoveryBudget(false)());
    this.agent.subscribe(async event => {
      const run = this.requireRun();
      this.display(monitor => monitor.agentEvent(event));
      if (event.type === 'message_start' && event.message.role === 'observation') {
        run.loops.observe(run.requests.turns > 0 && this.owner === 'main' && !run.thought.lifeOnly);
        run.seen.add(event.message.batchId);
        for (const source of event.message.eventIds) run.thought.sources.add(source);
        for (const source of event.message.recordEventIds ?? []) run.thought.sources.add(source);
        for (const source of event.message.recordActionSources ?? []) run.thought.sources.add(source);
        run.thought.triggers = new Set(event.message.eventIds);
        run.thought.lifeOnly &&= event.message.lifeOnly;
        store.log('observation_entered', { runId: run.runId, batchId: event.message.batchId });
      }
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        run.actionCalls.clear();
        run.loops.startBatch();
        if (!['error', 'aborted'].includes(event.message.stopReason)) {
          if (run.timeoutError) throw run.timeoutError;
          if (run.requests.session) await run.requests.session.wait(run.controller.signal);
        }
        run.lastAssistant = event.message;
        run.requests.finish(event.message);
        if (event.message.stopReason !== 'error' && event.message.stopReason !== 'aborted') {
          // Commit before any tool runs. Never remove evidence a previous turn explicitly read.
          for (const source of run.requestSources) run.thought.sources.add(source);
          if (event.message.stopReason !== 'length' && !isContextOverflow(event.message, this.contextTokens)) {
            run.reads.commit(this.pendingInputs, run.pendingRequest, run.controller.signal);
            this.pendingInputs.clear();
            if (run.thought.reviewMarks?.size) {
              ensureCurrent(store, run.thought, run.controller.signal);
              for (const [chat, through] of run.thought.reviewMarks) store.markReviewed(chat, through);
              run.thought.reviewMarks.clear();
            }
          }
        }
        run.phase = 'acting';
        run.batch = event.message.content.flatMap(block => block.type === 'toolCall' && isValidToolName(block.name) ? [block.name] : []);
        run.batchNeedsFollowUp = false;
        if (run.batch.includes('recall')) run.thought.recallBudget = this.recallOutputBudget(event.message);
      }
      if (event.type === 'tool_execution_end') {
        // Pi ends a batch only if every result terminates it. The transcript omits this flag.
        if (run.batch.length && event.result?.terminate !== true) run.batchNeedsFollowUp = true;
        run.xray?.endTool(event.toolCallId, event.result?.details);
      }
      if (event.type === 'tool_execution_start') {
        if (isValidToolName(event.toolName)) {
          run.xray?.startTool(event.toolCallId, event.toolName);
          const chat = this.tools.plugins.chatTarget(event.toolName, event.args); if (chat) run.engaged.add(chat);
        }
      }
      if (event.type === 'turn_end' && event.message.role === 'assistant' && !['error', 'aborted'].includes(event.message.stopReason)) {
        const toolCalls = event.message.content.filter(block => block.type === 'toolCall');
        try {
          // Pi can report an aborted tool as a finished result. A partial batch commits only dispatched actions.
          if (run.timeoutError) throw run.timeoutError;
          if (run.requests.session) await run.requests.session.wait(run.controller.signal);
        }
        catch (error) {
          // Pi has settled the batch, but has not admitted queued steering yet.
          // Preserve only actual actions, never skipped calls or stale model text.
          const calls = toolCalls.filter(call => run.actionCalls.has(call.id));
          if (calls.length) {
            const receipts = event.toolResults.filter(result => run.actionCalls.has(result.toolCallId));
            this.stageTurn([...run.pendingRequest, { ...event.message, content: calls }, ...receipts]);
          }
          throw error;
        }
        if (run.thought.reviewing) run.reads.trackReview(tools, toolCalls, event.toolResults, run.loops.noopCalls);
        const hasInvalid = toolCalls.some(block => !isValidToolName(block.name));
        const hasValid = toolCalls.some(block => isValidToolName(block.name));
        const hasText = event.message.content.some(block => block.type === 'text' && block.text.trim().length > 0);
        if (hasInvalid && !hasValid && !hasText) {
          store.log('thought_turn_completed', { ...subscription(use.thinking.apiKeyEnv), runId: run.runId, callId: run.requests.lastCallId, owner, toolCalls: event.toolResults.length, usage: event.message.usage, invalidToolCalls: true });
          return;
        }
        if (!run.skipped) this.preemptions = 0;
        ensureCurrent(store, run.thought);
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
              run.otherCalls.delete(result.toolCallId);
              run.lookupCalls.add(result.toolCallId);
            }
          }
        }
        // Read-only App tools can record a reading without being available to a review.
        // A tool declaration or a receipt is never an expendable lookup (ADR-0008).
        const available = event.toolResults.length ? this.tools.current() : [];
        for (const result of event.toolResults) {
          if (run.actionCalls.has(result.toolCallId) || run.loops.noopCalls.has(result.toolCallId)) continue;
          if (result.toolName === FIND_TOOLS && (result.details as { loaded?: boolean } | undefined)?.loaded) continue;
          const tool = available.find(item => item.name === result.toolName) as PluginTool | undefined;
          if (isLookup(this.tools, result.toolName) || tool?.readOnly) this.pendingInputs.add(result);
        }
        this.recordPendingRecalls();
        const sanitized = hasInvalid ? stripInvalidToolCalls(this.agent.state.messages) : undefined;
        const cleanMessages = sanitized?.changed ? sanitized.messages : this.agent.state.messages;
        const committedMessages = this.withDeclaredToolUpdate(cleanMessages);
        if (!hasInvalid) this.meter.observe(run.pendingRequest, event.message, run.pendingRoute);
        store.archiveContext(committedMessages, [...run.thought.sources]);
        this.stageTurn(committedMessages, hasInvalid ? undefined : this.meter.anchor);
        store.log('thought_turn_completed', { ...subscription(use.thinking.apiKeyEnv), runId: run.runId, callId: run.requests.lastCallId, owner, toolCalls: event.toolResults.length, usage: event.message.usage });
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
  get streaming() { return this.agent.state.isStreaming && !this.active?.preempted; }
  private display(update: (monitor: Monitor) => void) { if (this.monitor) { try { update(this.monitor); } catch {} } }
  cancelCompaction(): boolean { return this.compactor.cancelBackground(); }
  cancelThought(deadline?: { timeoutMs: number }) {
    this.active?.controller.abort(deadline && new ThoughtTimeoutError(deadline.timeoutMs));
    this.agent.abort();
  }
  abort() { this.compactor.cancelBackground(); this.cancelThought(); }
  private instructions() { return systemInstructions(this.config, this.activityPrompts(), this.tools.deferred(), this.tools.plugins.platformNotes()); }
  /** Read-only management preview, using this brain's actual tool permissions. */
  activityPrompts() { return this.tools.plugins.activityPrompts(new Set(this.tools.current().map(tool => tool.name))); }

  private recordTurnLimit(actedChat = false): boolean {
    const run = this.requireRun();
    if (run.requests.remaining > 0 || !run.lastAssistant || run.preempted) return false;
    if (!run.batchNeedsFollowUp && !this.agent.hasQueuedMessages()) return false;
    this.store.log('thought_turn_limit', { runId: run.runId, owner: this.owner, calls: run.requests.turns, actedChat });
    return true;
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
    const run = this.requireRun();
    const { budget } = this.budget(this.agent.state.model);
    const input = [...run.pendingRequest, response];
    const usage = response.usage;
    const used = Math.max(this.meter.measure(input, run.pendingRoute).tokens, usage.input + usage.cacheRead + usage.cacheWrite + usage.output);
    const pruned = pruneToolResults(input, 0);
    const prefix = pruned.changed ? Math.min(used, estimatedContextTokens(pruned.messages)) : used;
    // Leave room for the next runtime delta and the framing of every result.
    return Math.max(0, Math.floor((budget - prefix - 256) / run.batch.length) - 32);
  }

  private recordPendingRecalls() {
    const run = this.requireRun();
    if (!run.pendingRecalls.size) return;
    const fresh = [...run.pendingRecalls.entries()]
      .filter(([id]) => !run.broughtToMind.has(id))
      .map(([id, similarity]) => ({ id, similarity }));
    run.pendingRecalls.clear();
    if (!fresh.length) return;
    for (const item of fresh) run.broughtToMind.add(item.id);
    this.store.noteRecalled('spontaneous', fresh, { runId: run.runId, ...(this.owner === 'review' ? { reviewing: true } : {}) });
  }
  private async resolveThinkingMemoryView(signal?: AbortSignal) {
    const run = this.requireRun();
    if (this.owner !== 'main' || !this.recall?.rerankEnabled) return undefined;
    const key = run.observations.map(event => event.id).join(',');
    if (run.rerankCache?.key === key) {
      const active = this.store.activeMemories(run.rerankCache.recalled.map(item => item.memory.id));
      const recalled = run.rerankCache.recalled.filter(item => active.has(item.memory.id));
      const { development, listed, personLinks } = memoriesInView(this.config, this.store, undefined, run.observations);
      const recalledIds = new Set(recalled.map(item => item.memory.id));
      return { recalled, development, personLinks, listed: listed.filter(memory => !recalledIds.has(memory.id)) };
    }
    const view = await memoriesInViewAsync(this.config, this.store, this.recall, run.observations, Date.now(), signal);
    run.rerankCache = { key, recalled: view.recalled };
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
        // Redaction cannot edit an opaque prefix. Invalidate its binding in
        // the same transaction and rebuild from the sanitized originals.
        const marker = messages.find(isNativeSummary);
        if (marker?.native.recordIds.some(id => updates.has(id))) {
          marker.native.binding = '';
          this.compactor.cancelBackground();
          this.store.db.exec("UPDATE working_context SET data=json_set(data,'$.native.binding','') WHERE json_type(data,'$.native')='object'");
        }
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
  private runtimeContext(thinking = false, memoryView?: MemoryView, secrets = readRedactionSecrets(this.secrets)): RuntimeSnapshot {
    const runtime = buildRuntimeSnapshot({
      config: this.config, store: this.store, recall: this.recall, observations: this.state.observations, secrets,
      actionPerKindCap: action => this.isPrimaryChatAction(action) ? undefined : 2,
      ...(thinking ? { shown: this.runtimeSnapshot } : {}),
      ...(memoryView ? { memoryView } : {}),
    });
    // Recent event previews can quote the same archived reading the fresh trial is testing.
    if (this.active?.mode === 'fresh') runtime.recentEvents = [];
    return runtime;
  }
  private message(observation: Observation) {
    return buildObservationMessage({
      config: this.config, store: this.store, tools: this.tools, model: this.agent.state.model,
      contextTokens: this.contextTokens, thought: this.thought, observation, signal: this.requireRun().controller.signal,
    });
  }

  private declaredTools(): AgentTool[] {
    const tools = this.tools.declared();
    if (this.owner !== 'main' && ![CHATGPT, DEEPSEEK].includes(modelUse(this.config, this.owner).thinking.apiKeyEnv)) return tools;
    return tools.map(tool => ({
      ...tool,
      execute: async (callId, ...args) => {
        // Pi prepares the entire parallel batch before invoking any tool.
        const session = this.active?.requests.session;
        if (session) await session.wait(args[1]);
        if (this.owner !== 'main') return tool.execute(callId, ...args);
        return toolExecution.run({ runId: this.active?.runId ?? '', callId }, () => tool.execute(callId, ...args));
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
    this.history.clear();
  }
  /** Called only while the runtime has stopped dispatch and drained both brains. */
  refreshTools(): boolean {
    if (this.active && this.active.phase !== 'idle') throw new Error('Cannot replace tools during a thought.');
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
    this.history.rebuild(restoredMessages);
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
    const run = this.requireRun();
    if (!run.requests.remaining) return;
    const model = this.agent.state.model;
    return this.compactor.recoverOverflow({
      last: run.lastAssistant,
      preempted: run.preempted,
      signal: run.controller.signal,
      model,
      budget: this.budget(model),
      messages: this.agent.state.messages,
      applyShrunk: shrunk => { this.agent.state.messages = shrunk; run.lastAssistant = undefined; },
      continueRun: async () => {
        await this.agent.continue();
        return !this.agent.state.errorMessage && !run.preempted && !run.controller.signal.aborted;
      },
    });
  }

  /** Retry just the rejected model call. Completed turns, their actual receipts,
   * queued observations and pending lookups remain in Pi's transcript. */
  private async recoverNativeReplay() {
    const run = this.requireRun();
    const replay = run.nativeReplay;
    const last = run.lastAssistant;
    if (!replay?.rejected || !replay.previous || last?.stopReason !== 'error' || run.preempted
      || run.controller.signal.aborted || last.content.some(block => block.type === 'toolCall')) return;
    this.compactor.rejectReplay(replay.previous);
    if (run.requests.remaining < 2) return;
    const messages = this.agent.state.messages;
    if (messages.at(-1) !== last || !messages.some(isNativeSummary)) return;
    this.agent.state.messages = messages.slice(0, -1);
    run.lastAssistant = undefined;
    await this.agent.continue();
  }

  /** Continue Pi's prepared exchange, never the calls that produced its results. */
  private async recoverRequest(rollback?: ContextCheckpoint) {
    const run = this.requireRun();
    await this.recoverOverflow();
    for (let retries = 0; ; retries++) {
      await this.recoverNativeReplay();
      // The item was refused, not the lookups. The next thought rebuilds the summary.
      if (run.nativeReplay?.rejected) return;
      const last = run.lastAssistant;
      if (last?.stopReason !== 'error' || isPayloadTooLarge(last) || isContextOverflow(last, this.contextTokens)
        || classifyError(last.errorMessage) !== 'rejected') return;
      const refused = run.pendingRequest.filter((m): m is ToolResultMessage => m.role === 'toolResult' && this.pendingInputs.has(m));
      if (!refused.length) return;

      // Pruning or resizing can give the live request a different object from the
      // archived original. Match only unaccepted results, even if call IDs repeat.
      const ids = new Set(refused.map(m => m.toolCallId));
      const omit = (message: AgentMessage): AgentMessage => {
        if (message.role !== 'toolResult' || !this.pendingInputs.has(message) || !ids.has(message.toolCallId)) return message;
        return { ...message, details: undefined, content: [{ type: 'text', text: OMITTED_LOOKUP }] };
      };
      this.agent.state.messages = run.pendingRequest.map(omit);
      // Even the last refusal must leave a safe checkpoint. The original was
      // archived at turn completion, with its sources for forgetting.
      if (!run.completed && rollback) run.completed = { ...rollback, anchor: rollback.anchor, seen: [], compactions: 0, turns: 0 };
      if (run.completed) {
        run.completed.messages = run.completed.messages.map(omit);
        run.completed.pendingInputs = this.pendingIndexes(run.completed.messages);
      }
      if (refused.some(m => m.toolName === 'read_chat_record')) run.thought.reviewMarks?.clear();
      if (retries >= 2 || !run.requests.remaining || run.preempted || run.controller.signal.aborted) return;
      this.store.log('lookup_content_omitted', {
        runId: run.runId, owner: this.owner, tools: [...new Set(refused.map(m => m.toolName))], results: refused.length,
        images: refused.reduce((n, m) => n + m.content.filter(block => block.type === 'image').length, 0),
      });
      run.controller.signal.throwIfAborted();
      run.lastAssistant = undefined;
      this.agent.state.tools = this.declaredTools();
      await this.agent.continue();
    }
  }

  private beginRun(generation: number, observation: Observation, mode: BrainRun['mode']) {
    const { config, store, owner, tools, history } = this;
    const run = new BrainRun({ config, store, owner, tools, history }, generation, observation, mode);
    this.state = run;
    return run;
  }

  private endRun(run: BrainRun) {
    // Keep the public handoff for tools, idle compaction and the review scheduler, without a bound account or call budget.
    delete run.thought.checkTool;
    delete run.thought.recallBudget;
    this.agent.clearAllQueues();
    this.state = { thought: run.thought, observations: run.observations };
  }

  private personLinksChanged(split: boolean) {
    this.personGroupSplit ||= split;
    const run = this.active;
    if (run) {
      run.rerankCache = undefined;
      run.loops.invalidateRecall();
    }
  }

  private async prompt(observation: Observation, rollback?: ContextCheckpoint) {
    const run = this.requireRun();
    const session = run.requests.session;
    const message = await this.message(observation);
    run.controller.signal.throwIfAborted();
    await this.agent.prompt(message);
    if (session) await session.wait(run.controller.signal);
    await this.recoverRequest(rollback);
    if (session) await session.wait(run.controller.signal);
  }

  async run(observation: Observation, options?: { freshContext: true }) {
    const generation = this.store.settings().generation;
    this.prepare(generation);
    const rollback = this.checkpoint();
    if (options?.freshContext) this.resetContext();
    const run = this.beginRun(generation, observation, options?.freshContext ? 'fresh' : 'thought');
    run.thought.onPersonLinksChanged = this.personLinksChanged.bind(this);
    if (this.owner === 'main') run.xray = new ThoughtXray(this.store, run.runId, this.secrets);
    this.display(monitor => monitor.startRun(run.runId, observation));
    let outcome: 'done' | 'error' | 'interrupted' = 'done';
    let turnLimit = false;
    // Unlike the loop breaker, the trace covers the whole run, including actions before a steered observation.
    let actedChat = false;
    let unsubscribe: (() => void) | undefined;
    try {
      const session = run.requests.bind(this.credential);
      if (session) run.thought.checkTool = session.check;
      unsubscribe = this.store.subscribe(notice => {
        if (notice.kind !== 'action' || !['success', 'unknown'].includes(notice.action.status)) return;
        const tool = toolExecution.getStore();
        if (tool?.runId !== run.runId) return;
        run.actionCalls.add(tool.callId);
        if (notice.action.status === 'success' && this.isPrimaryChatAction(notice.action)) actedChat = true;
      });
      await this.prompt(observation, rollback);
      // A preempted thought ends without its unfinished call and is saved like any other (ADR-0002).
      if (run.preempted) this.agent.state.messages = this.agent.state.messages.filter(item => !(item.role === 'assistant' && item.stopReason === 'aborted'));
      else if (this.agent.state.errorMessage) throw new Error(this.agent.state.errorMessage);
      else if (run.invalidToolError) throw new Error(run.invalidToolError);
      run.controller.signal.throwIfAborted();
      ensureCurrent(this.store, run.thought);
      if (!run.preempted && this.owner === 'main' && !run.thought.lifeOnly) {
        run.loops.recordChatThought();
      }
      // Commit any final-turn tool declarations before folding, background compaction, and checkpointing.
      this.agent.state.messages = this.withDeclaredToolUpdate(this.agent.state.messages);
      this.agent.state.tools = this.declaredTools();
      turnLimit = this.recordTurnLimit(actedChat);
      // The next thought decides again, so a preempted one leaves what it was looking at for it to fold.
      this.fold(!run.preempted, !run.preempted && !turnLimit);
      if (this.compactor.hasReadySummary) this.agent.state.messages = this.compactor.applyBackground(this.agent.state.messages, this.runtimeContext(), undefined, this.budget(this.agent.state.model).budget);
      this.store.saveContext(this.checkpoint(), [...run.seen], run.compactions);
    }
    catch (error) {
      const timeout = run.timeoutError;
      outcome = run.controller.signal.aborted && !timeout ? 'interrupted' : 'error';
      // An operator's stop discards the thought (ADR-0002); a failed call undoes nothing the thought already did (ADR-0024).
      const committed = outcome === 'interrupted' ? undefined : this.keepCompleted(generation);
      if (!committed) this.revert(rollback, generation);
      const session = run.requests.session;
      if (session && !session.session) {
        const pending = [...session.sentBatches].filter(id => !committed?.has(id));
        if (pending.length) {
          try { session.check(); } catch { throw new DeepSeekTurnInterrupted(run.runId, pending); }
        }
      }
      throw timeout ?? error;
    }
    finally {
      unsubscribe?.();
      run.requests.finish(undefined, run.preempted || run.controller.signal.aborted);
      this.display(monitor => monitor.endRun(run.preempted ? 'interrupted' : outcome));
      this.endRun(run);
      run.xray?.settle(outcome, turnLimit);
    }
  }

  /** A memory review runs apart from the conversations, in a working context of its own that starts from runtime state and ends with it; nothing steers into it (ADR-0012). */
  async review(observation: Observation) {
    const generation = this.store.settings().generation;
    this.resetContext();
    const run = this.beginRun(generation, observation, 'review');
    this.store.log('review_started', { runId: run.runId, eventIds: observation.events.map(event => event.id) });
    try {
      const session = run.requests.bind(this.credential);
      if (session) run.thought.checkTool = session.check;
      await this.prompt(observation);
      if (this.agent.state.errorMessage) throw new Error(this.agent.state.errorMessage);
      if (run.invalidToolError) throw new Error(run.invalidToolError);
      run.controller.signal.throwIfAborted();
      ensureCurrent(this.store, run.thought);
      this.recordTurnLimit();
      run.reads.requireCompletedReview(run.lastAssistant, this.contextTokens, run.observations);
      this.store.log('review_finished', { runId: run.runId, calls: run.requests.turns });
    }
    catch (error) { throw run.timeoutError ?? error; }
    finally {
      run.requests.finish();
      for (const compacted of run.compactions) this.store.log('context_compacted', compacted);
      this.endRun(run);
      this.resetContext();
    }
  }

  /** Stop a thought whose model is deciding without a newer addressed message; a call already answered is left to its tools. */
  private preempt(event: EnvironmentEvent, counted = false): boolean {
    const run = this.requireRun();
    if (run.phase !== 'preparing' && run.phase !== 'calling') return false;
    if (!counted) { if (this.preemptions >= this.config.limits.maxPreemptions) return false; this.preemptions++; }
    run.preempted = true;
    if (run.xray) run.xray.preemptedByEventId = event.id;
    this.store.log('thought_preempted', { runId: run.runId, phase: run.phase, eventId: event.id, ...(run.phase === 'calling' ? { callMs: Date.now() - run.callStartedAt } : {}) });
    if (run.phase === 'calling') this.agent.abort();
    return true;
  }
  /** A message, sticker, reaction, or poke not yet sent when an addressed message arrived in its chat is skipped, so the model decides again. */
  private async skipStale(tool: string, args: unknown): Promise<BeforeToolCallResult | undefined> {
    const run = this.requireRun();
    const chat = this.tools.plugins.chatTarget(tool, args, true);
    if (!chat || !run.stale.has(chat)) return;
    if (!run.skipped) {
      if (this.preemptions >= this.config.limits.maxPreemptions) return;
      run.skipped = true; this.preemptions++;
      this.store.log('thought_preempted', { runId: run.runId, phase: 'acting', chat });
    }
    return { block: true, reason: RUNTIME_FRAMES.staleBlockReason(chat) };
  }
  /** `ended`: the thought came to its own end, so lookups that led to nothing else leave with it. */
  private fold(everything = true, ended = false) {
    const run = this.requireRun();
    const acted = [...run.otherCalls].some(id => !run.loops.noopCalls.has(id));
    const options = { everything, noopCalls: run.loops.noopCalls, ...(ended && !acted ? { lookupCalls: run.lookupCalls } : {}), imageViewer: (label: string) => this.tools.plugins.imageViewer(label) ?? stillViewer(label) };
    const result = foldThoughtMessages(this.agent.state.messages, options);
    if (!result.changed) return;
    this.store.archiveContext(this.agent.state.messages, [...run.thought.sources]);
    this.meter.rebase(this.agent.state.messages, list => foldThoughtMessages(list, options).messages, modelRoute(this.agent.state.model));
    this.agent.state.messages = result.messages;
    this.store.log('context_folded', { runId: run.runId, ...result.counts });
  }
  private stageTurn(messages: AgentMessage[], anchor?: ContextCheckpoint['anchor']) {
    const run = this.requireRun();
    run.completed = {
      messages: messages.slice(), seen: [...run.seen], sources: [...run.thought.sources],
      pendingInputs: this.pendingIndexes(messages), compactions: run.compactions.length,
      anchor, turns: (run.completed?.turns ?? 0) + 1,
    };
  }
  /** Save a failed thought as it stood after its last completed turn (ADR-0024). */
  private keepCompleted(generation: number): Set<string> | undefined {
    const run = this.requireRun();
    const completed = run.completed;
    if (!completed || this.store.settings().generation !== generation) return;
    try {
      this.restore({ identity: this.identity, generation, messages: completed.messages, sources: completed.sources, pendingInputs: completed.pendingInputs, anchor: completed.anchor });
      ensureCurrent(this.store, run.thought);
      if (completed.turns) this.fold();
      this.store.saveContext(this.checkpoint(), completed.seen, run.compactions.slice(0, completed.compactions));
      if (completed.turns) this.store.log('thought_turns_kept', { runId: run.runId, turns: completed.turns, batches: completed.seen.length });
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
  maintenanceDue() {
    const marker = this.agent.state.messages.find(isNativeSummary);
    return !!marker && historyDue(marker.native, this.budget(this.agent.state.model).budget, this.config.memory.retentionDays);
  }
  /** Start one summary of an idle snapshot. It keeps running while new thoughts append to the live context. */
  consolidate(): Promise<void> {
    return this.compactor.consolidate({
      isBusy: () => (this.active?.phase ?? 'idle') !== 'idle' || this.agent.state.isStreaming,
      prepare: generation => this.prepare(generation),
      getModel: () => this.agent.state.model,
      getMessages: () => this.agent.state.messages,
      budget: model => this.budget(model),
      saveIdleContext: (messages, records) => this.saveIdleContext(messages, records),
    });
  }
  async steer(observation: Observation): Promise<boolean> {
    const run = this.active;
    if (!run || !this.streaming) return false;
    const interrupting = observation.events.filter(event => run.addressed(event) || run.isRecallOfObserved(event));
    // Declined here, the observation returns to pending and starts the next thought.
    if (interrupting.length && this.preempt(interrupting[0]!)) return false;
    const before = this.preemptions;
    const stale = () => { if (this.preemptions < this.config.limits.maxPreemptions) for (const event of interrupting) run.stale.add(eventChat(event)!); };
    stale();
    const message = await this.message(observation);
    // The run may have ended, or another begun, while images were downloading.
    if (!this.streaming || this.active !== run) return false;
    // The tools may also have finished meanwhile and the model begun deciding again without this message, which is not yet in its view.
    if (interrupting.length && this.preempt(interrupting[0]!, this.preemptions > before)) return false;
    stale();
    run.observations.push(...observation.events);
    this.display(monitor => monitor.observation(observation));
    this.agent.steer(message); return true;
  }
}
