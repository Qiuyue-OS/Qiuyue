import type { AgentMessage, BeforeToolCallResult } from '@earendil-works/pi-agent-core';
import { stableJson } from './brain-observation.js';
import type { ModelOwner } from './model-config.js';
import { RUNTIME_FRAMES } from './prompts/runtime-frames.js';
import type { Store } from './store.js';
import type { PluginTool } from './tool-runtime.js';
import { isLookup, type ThoughtContext, type ToolSet } from './tools.js';

/** Tools whose own execution checks live state for no-op updates (so A -> B -> A remains allowed in one thought). */
const stateCheckedTools = new Set(['set_activity', 'update_pursuit', 'link_person', 'unlink_person']);
/** Cross-thought sliding window and silent-only use threshold for blocking runaway non-chat tool loops (ADR-0024). */
const SNOWBALL_WINDOW = 6;
const SNOWBALL_THRESHOLD = 4;

/** The sliding window follows the working context across thoughts and restarts (ADR-0024). */
export class ChatHistory {
  /** Recent chat-triggered observations' tool summaries for cross-thought snowball loop detection (ADR-0024). */
  private recentChatThoughts: { actedChat: boolean; tools: Set<string> }[] = [];
  /** Tools that tripped the snowball breaker and should be unloaded on compaction if deferred. */
  readonly loopingTools = new Set<string>();

  constructor(private readonly owner: ModelOwner, private readonly tools: ToolSet) {}

  clear() {
    this.recentChatThoughts = [];
    this.loopingTools.clear();
  }

  silentUses(tool: string) {
    return this.recentChatThoughts.filter(entry => !entry.actedChat && entry.tools.has(tool)).length;
  }

  isSnowballCandidate(tool: string): boolean {
    return this.owner === 'main'
      && tool !== 'remember'
      && tool !== 'retire_memory'
      && tool !== 'resume_rest' // Each new wake can legitimately end in a silent return to rest.
      && !this.tools.plugins.endsThought(tool, undefined)
      && !isLookup(this.tools, tool);
  }

  record(actedChat: boolean, tools: ReadonlySet<string>) {
    this.recentChatThoughts.push({ actedChat, tools: new Set(tools) });
    if (this.recentChatThoughts.length > SNOWBALL_WINDOW) {
      this.recentChatThoughts.splice(0, this.recentChatThoughts.length - SNOWBALL_WINDOW);
    }
  }

  rebuild(messages: readonly AgentMessage[]) {
    this.clear();
    if (this.owner !== 'main') return;
    let current: { lifeOnly: boolean; actedChat: boolean; tools: Set<string> } | undefined;
    const flush = () => {
      if (current && !current.lifeOnly) this.record(current.actedChat, current.tools);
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
}

/** In-flight reservations last one batch. Repeats and cursors last until a new observation. */
export class ToolLoops {
  /** Tool calls already completed since the latest observation in this thought, to stop in-thought repeat loops. */
  private readonly repeatedCalls = new Set<string>();
  /** Block stationary and cycling cursors, scoped to one observation and tool signature. */
  private readonly callCursors = new Map<string, Set<string>>();
  /** Stateful continuation keys already executed in the current assistant batch, blocking same-batch duplicates. */
  private readonly batchContinuationKeys = new Set<string>();
  private readonly inFlightCalls = new Set<string>();
  private readonly inFlightKeys = new Map<string, string>();
  /** Tool call IDs in this thought that were no-ops or blocked repeats, folded out when the thought ends (ADR-0024). */
  readonly noopCalls = new Set<string>();
  private thoughtActedChat = false;
  private readonly thoughtSnowballTools = new Set<string>();

  constructor(
    private readonly history: ChatHistory,
    private readonly tools: ToolSet,
    private readonly store: Store,
    private readonly runId: string,
    private readonly getThought: () => ThoughtContext,
  ) {}

  recordChatThought() {
    this.history.record(this.thoughtActedChat, this.thoughtSnowballTools);
  }

  observe(previousChat: boolean) {
    if (previousChat) {
      this.recordChatThought();
      this.thoughtActedChat = false;
      this.thoughtSnowballTools.clear();
    }
    this.repeatedCalls.clear();
    this.callCursors.clear();
    this.batchContinuationKeys.clear();
  }

  invalidateRecall() {
    for (const key of this.repeatedCalls) if (key.startsWith('recall:')) this.repeatedCalls.delete(key);
  }

  startBatch() {
    // Pi can abort a prepared batch without calling afterToolCall.
    this.inFlightCalls.clear();
    this.inFlightKeys.clear();
    this.batchContinuationKeys.clear();
  }

  before(callId: string, tool: string, args: unknown, batch: readonly string[]) {
    return this.skipSnowball(callId, tool, batch) ?? this.skipRepeated(callId, tool, args);
  }

  release(callId: string, tool: string, args: unknown) {
    const key = this.inFlightKeys.get(callId) ?? `${tool}:${stableJson(args)}`;
    this.inFlightKeys.delete(callId);
    this.inFlightCalls.delete(key);
    return key;
  }

  succeeded(key: string, tool: string, args: unknown, result: { content: unknown; details?: unknown }) {
    if (this.tools.plugins.endsThought(tool, result.details)) {
      this.thoughtActedChat = true;
    } else if (this.history.isSnowballCandidate(tool)) {
      this.thoughtSnowballTools.add(tool);
    }
    if (!this.repeatable(tool, args, result.details)) {
      const nextCursor = this.continuationCursor(tool, result.details);
      const cursors = this.callCursors.get(key);
      if (nextCursor !== undefined && !cursors?.has(nextCursor)) {
        if (cursors) cursors.add(nextCursor);
        else this.callCursors.set(key, new Set([nextCursor]));
        this.batchContinuationKeys.add(key);
      } else {
        this.repeatedCalls.add(key);
      }
    }
  }

  /** Block a non-chat tool that has snowballed across consecutive silent chat turns without sending any chat action (ADR-0024). */
  private skipSnowball(callId: string, tool: string, batch: readonly string[]): BeforeToolCallResult | undefined {
    if (this.getThought().lifeOnly || !this.history.isSnowballCandidate(tool)) return;
    if (this.thoughtActedChat || batch.some(name => this.tools.plugins.endsThought(name, undefined))) return;
    const recentSilentUses = this.history.silentUses(tool);
    if (recentSilentUses < SNOWBALL_THRESHOLD) return;
    this.noopCalls.add(callId);
    this.history.loopingTools.add(tool);
    this.store.log('tool_loop_detected', { runId: this.runId, tool, recentSilentUses, window: SNOWBALL_WINDOW });
    return {
      block: true,
      reason: RUNTIME_FRAMES.snowballBlockReason(tool),
      terminate: true,
    };
  }

  private repeatable(tool: string, args: unknown, details?: unknown): boolean {
    return stateCheckedTools.has(tool) || this.tools.plugins.endsThought(tool, details)
      || (details as { repeatable?: unknown } | undefined)?.repeatable === true
      || (tool === 'read_chat_record' && !!this.getThought().reviewing && !(args as { from?: unknown } | undefined)?.from);
  }
  /** Extract an advancing cursor from a sequential read-only stateful reader so same-args continuation can proceed across turns without loosening write or same-batch dedup. */
  private continuationCursor(toolName: string, details: unknown): string | undefined {
    const tool = this.tools.current().find(item => item.name === toolName) as PluginTool | undefined;
    if (!tool || tool.readOnly !== true || tool.executionMode === 'parallel') return undefined;
    const cursor = (details as { continuationCursor?: unknown } | undefined)?.continuationCursor;
    return typeof cursor === 'string' && cursor ? cursor : undefined;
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
}
