import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { isContextOverflow, type AssistantMessage, type ToolCall, type ToolResultMessage } from '@earendil-works/pi-ai';
import { stableJson } from './brain-observation.js';
import { contextRecordId } from './context.js';
import type { EnvironmentEvent } from './domain.js';
import { recalledEntries, type RecallEntry } from './recall-presentation.js';
import type { Store } from './store.js';
import { ensureCurrent, isLookup, type ThoughtContext, type ToolSet } from './tools.js';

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

/** A lookup counts as read only once a decision has accepted the page (ADR-0024, ADR-0027). */
export class LookupReads {
  private readonly failedReviewReads = new Map<string, string>();
  /** Next contiguous offset, zero for a preview only, null once the whole memory was presented. */
  private readonly readThrough = new Map<string, number | null>();
  /** Presented byte-slice ranges of archived recall records read via read_context during a review. */
  private readonly readContextProgress = new Map<string, { ranges: [number, number][]; applied: Set<number> }>();

  constructor(private readonly store: Store, private readonly getThought: () => ThoughtContext) {}

  trackReview(tools: ToolSet, toolCalls: readonly ToolCall[], results: readonly ToolResultMessage[], noopCalls: ReadonlySet<string>) {
    // Pi returns results in call order, even when parallel tools finish out of order.
    for (const [index, result] of results.entries()) {
      if (!isLookup(tools, result.toolName) || noopCalls.has(result.toolCallId)) continue;
      for (const target of reviewTargets(this.store, result, toolCalls[index]?.arguments ?? {})) {
        const key = stableJson([result.toolName, target]);
        if (result.isError) this.failedReviewReads.set(key, result.toolName);
        else this.failedReviewReads.delete(key);
      }
    }
  }

  private advanceReadThrough(item: RecallEntry, ids: Set<string>) {
    this.getThought().sources.add(item.id);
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

  commit(pendingInputs: ReadonlySet<AgentMessage>, pendingRequest: readonly AgentMessage[], signal: AbortSignal) {
    const thought = this.getThought();
    const pages: { recordId: string; ids: string[] }[] = [];
    const ids = new Set<string>();
    const touchedRecords = new Set<string>();
    const pendingRecalls: ToolResultMessage[] = [];
    for (const message of pendingInputs) {
      if (message.role !== 'toolResult' || message.isError || !pendingRequest.includes(message)) continue;
      ensureCurrent(this.store, thought, signal);
      if (thought.reviewing && message.toolName === 'read_context') {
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
    if (pages.length || ids.size) this.store.acceptRecallPages(pages, ids, thought.reviewing);
  }

  requireCompletedReview(last: AssistantMessage | undefined, contextTokens: number, observations: readonly EnvironmentEvent[]) {
    if (!last || last.stopReason !== 'stop' || last.content.some(block => block.type === 'toolCall') || isContextOverflow(last, contextTokens)) {
      throw new Error('Review stopped before a complete decision consumed the final results.');
    }
    if (this.failedReviewReads.size) throw new Error(`Unresolved review lookups: ${[...new Set(this.failedReviewReads.values())].join(', ')}`);
    for (const event of observations) {
      const ids = event.payload.revisit;
      if (Array.isArray(ids) && ids.some(id => this.readThrough.get(id) !== null)) throw new Error('Review stopped with unread memories.');
    }
  }
}
