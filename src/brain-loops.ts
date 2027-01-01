import type { BeforeToolCallResult } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { stableJson } from './brain-observation.js';
import { isValidToolName } from './context.js';
import { RUNTIME_FRAMES } from './prompts/runtime-frames.js';
import type { PluginTool } from './tool-runtime.js';
import type { ThoughtContext, ToolSet } from './tools.js';

/** Tools whose own execution checks live state for no-op updates (so A -> B -> A remains allowed in one thought). */
const stateCheckedTools = new Set(['set_activity', 'update_pursuit', 'link_person', 'unlink_person']);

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
  readonly calls: ToolCall[] = [];
  readonly names: string[] = [];
  needsFollowUp = false;
  malformed?: 'mixed' | 'text' | 'retry' | 'failed';

  constructor(private readonly tools: ToolSet, private readonly getThought: () => ThoughtContext) {}

  observe() {
    this.repeatedCalls.clear();
    this.callCursors.clear();
    this.batchContinuationKeys.clear();
  }

  invalidateRecall() {
    for (const key of this.repeatedCalls) if (key.startsWith('recall:')) this.repeatedCalls.delete(key);
  }

  startBatch(message: AssistantMessage, remaining: number) {
    // Pi can abort a prepared batch without calling afterToolCall.
    this.inFlightCalls.clear();
    this.inFlightKeys.clear();
    this.batchContinuationKeys.clear();
    this.needsFollowUp = false;
    this.calls.length = this.names.length = 0;
    if (message.stopReason === 'error' || message.stopReason === 'aborted') return;
    for (const block of message.content) {
      if (block.type !== 'toolCall') continue;
      this.calls.push(block);
      if (isValidToolName(block.name)) this.names.push(block.name);
    }
    // Strip unnamed calls but keep real tools and visible replies. Only an otherwise empty turn gets one retry.
    if (this.calls.length === this.names.length) this.malformed = undefined;
    else if (this.names.length) this.malformed = 'mixed';
    else if (message.content.some(block => block.type === 'text' && block.text.trim())) this.malformed = 'text';
    else this.malformed = this.malformed === 'retry' || !remaining ? 'failed' : 'retry';
  }

  get endsTurn() { return this.malformed === 'text' || this.malformed === 'failed'; }
  get onlyUnnamed() { return this.malformed === 'retry' || this.malformed === 'failed'; }

  release(callId: string, tool: string, args: unknown) {
    const key = this.inFlightKeys.get(callId) ?? `${tool}:${stableJson(args)}`;
    this.inFlightKeys.delete(callId);
    this.inFlightCalls.delete(key);
    return key;
  }

  succeeded(key: string, tool: string, args: unknown, result: { content: unknown; details?: unknown }) {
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
  before(callId: string, tool: string, args: unknown): BeforeToolCallResult | undefined {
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
