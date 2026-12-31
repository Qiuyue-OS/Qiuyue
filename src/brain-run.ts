import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { ThoughtTimeoutError } from './attention-health.js';
import { ToolLoops } from './brain-loops.js';
import { LookupReads } from './brain-reads.js';
import { RunRequests } from './brain-requests.js';
import type { ThoughtXray } from './brain-xray.js';
import type { Config } from './config.js';
import type { ContextCheckpoint } from './context.js';
import { ambientEvent, eventChat, ownEvent, type EnvironmentEvent, type Observation } from './domain.js';
import type { ModelOwner } from './model-config.js';
import type { Recollection } from './recall.js';
import type { Store } from './store.js';
import type { CompactionExchange } from './subscription.js';
import type { ThoughtContext, ToolSet } from './tools.js';

/** One primary thought or one review. Pi's callbacks share this object only for that run. */
export class BrainRun {
  readonly runId = crypto.randomUUID();
  thought: ThoughtContext;
  readonly observations: EnvironmentEvent[];
  readonly requests: RunRequests;
  readonly loops: ToolLoops;
  readonly reads: LookupReads;
  xray?: ThoughtXray;

  readonly controller = new AbortController();
  readonly seen = new Set<string>();
  /** The tools the reply being carried out calls. */
  batch: string[] = [];
  batchNeedsFollowUp = false;
  /** Tool call IDs in this thought that only looked something up, and those of every other call; a thought of lookups alone leaves none of them (ADR-0024). */
  readonly lookupCalls = new Set<string>();
  readonly otherCalls = new Set<string>();
  /** Memories this thought has already been counted as calling to mind. */
  readonly broughtToMind = new Set<string>();
  /** Spontaneous recollections staged for the prepared request; committed only after a turn completes cleanly. */
  readonly pendingRecalls = new Map<string, number>();
  /** A thought may bring back one dormant cue, even across steering and retries. */
  dormantCueId?: string;
  pendingDormantCueId?: string;
  /** Cached Stage-2 reranked recollections for the current observation set so multi-turn tool loops do not re-call the reranker. */
  rerankCache?: { key: string; recalled: Recollection[] };
  readonly requestSources = new Set<string>();
  pendingRequest: AgentMessage[] = [];
  pendingRoute = '';
  readonly compactions: Record<string, unknown>[] = [];
  /** Where the thought is: preparing a model request, waiting on the model, or acting on its answer. */
  phase: 'idle' | 'preparing' | 'calling' | 'acting' = 'idle';
  /** Chats this thought has acted in or was started from (ADR-0002). */
  readonly engaged = new Set<string>();
  /** Chats where an addressed message arrived while tools ran; actions there not yet started are stale. */
  readonly stale = new Set<string>();
  summarizing = false;
  preempted = false;
  skipped = false;
  callStartedAt = 0;
  /** Only ledger outcomes from the current turn's own tool invocations. */
  readonly actionCalls = new Set<string>();
  /** The thought as it stood after its last completed turn, which a later failed call does not undo (ADR-0024). */
  completed?: { messages: AgentMessage[]; seen: string[]; sources: string[]; pendingInputs?: number[]; compactions: number; anchor: ContextCheckpoint['anchor']; turns: number };
  lastAssistant?: AssistantMessage;
  /** The encrypted history sent with the latest model call, and whether the provider refused it. */
  nativeReplay?: CompactionExchange;
  /** Consecutive turns in the active thought whose reply held only unnamed tool calls. */
  invalidToolTurns = 0;
  invalidToolError?: string;

  constructor(
    { config, store, owner, tools }: { config: Config; store: Store; owner: ModelOwner; tools: ToolSet },
    generation: number,
    observation: Observation,
    readonly mode: 'thought' | 'fresh' | 'review',
  ) {
    this.observations = [...observation.events];
    // A thought cites what it had in view, not everything the working context has held since it began (ADR-0017).
    this.thought = { generation, sources: new Set(), triggers: new Set(), lifeOnly: mode !== 'review' };
    if (mode === 'review') {
      this.thought.reviewing = true;
      this.thought.reviewMarks = new Map();
      if (this.observations.some(event => Array.isArray(event.payload.revisit))) this.thought.revisiting = true;
    } else {
      for (const event of this.observations) {
        if (ownEvent(event) || ambientEvent(event)) continue;
        const chat = eventChat(event);
        if (chat !== undefined) this.engaged.add(chat);
      }
    }
    this.requests = new RunRequests(config, store, owner, this.runId, this.controller.signal);
    this.loops = new ToolLoops(tools, () => this.thought);
    this.reads = new LookupReads(store, () => this.thought);
  }

  get timeoutError(): ThoughtTimeoutError | undefined {
    const reason = this.controller.signal.reason;
    return reason instanceof ThoughtTimeoutError ? reason : undefined;
  }

  /** A message to the digital life in a chat this thought is engaged in: anything in a private chat, or a mention of or reply to it in a group. */
  addressed(event: EnvironmentEvent): boolean {
    const chat = eventChat(event);
    return event.kind === 'message' && chat !== undefined && this.engaged.has(chat) && event.source?.addressed === true;
  }
  /** A recall notice targeting a message this thought is currently deciding on (ADR-0002). */
  isRecallOfObserved(event: EnvironmentEvent): boolean {
    const type = event.source?.message?.type;
    if (type ? type !== 'retract' : !event.kind.includes('recall')) return false;
    const chat = eventChat(event);
    // A steered message can already be in view before the first action engages its conversation.
    if (!chat) return false;
    const targetId = event.source?.messageId ?? event.payload.message_id;
    if (targetId === undefined || targetId === null) return false;
    const target = String(targetId);
    return this.observations.some(observed =>
      observed.kind === 'message'
      && eventChat(observed) === chat
      && String(observed.source?.messageId ?? observed.payload.message_id ?? '') === target,
    );
  }
}
