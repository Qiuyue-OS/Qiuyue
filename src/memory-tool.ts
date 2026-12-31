import type { AgentTool } from '@earendil-works/pi-agent-core';
import { validateToolArguments, type ToolCall } from '@earendil-works/pi-ai';
import type { DevelopmentLimits, MemoryInput, Store } from './store.js';

/** Pi prepares arguments before schema validation. Report repairable errors together without echoing the memory body. */
export function validatedMemoryTool(tool: AgentTool, store: Store, limits: DevelopmentLimits, allowFiction = true): AgentTool {
  return {
    ...tool,
    constrainedSampling: { type: 'json_schema', strict: 'prefer' },
    prepareArguments(raw) {
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const candidate = raw as { kind?: unknown; fictional?: unknown };
        if (!allowFiction && (candidate.kind === 'fiction' || candidate.fictional === true)) {
          throw new Error('Fictional daily life is disabled; fictional experiences and derived content cannot be saved.');
        }
        if (candidate.kind === 'fiction') raw = { ...candidate, kind: 'experience', fictional: true };
      }
      let args = raw; const problems: string[] = [];
      try { args = validateToolArguments(tool, { type: 'toolCall', id: 'memory-validation', name: tool.name, arguments: raw as ToolCall['arguments'] }); }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        problems.push(message.split('\n\nReceived arguments:')[0]!);
      }
      if (args && typeof args === 'object' && !Array.isArray(args)) {
        const check = store.inspectMemoryWrite(args as Partial<MemoryInput>, limits);
        // Rejected tool calls never reach writeMemory. Record the budget, never the proposed text.
        if (!problems.length && check.capacity) store.log('memory_scope_full', check.capacity);
        problems.push(...check.problems);
      }
      if (problems.length) throw new Error(`${problems.join('\n')}\nNothing was saved. Fix all reported fields. Copy source IDs exactly from evidence into sources; keep source IDs and #xxxxxxxx references out of content for every memory kind. Reread missing evidence with read_event, read_chat_record, or read_context. If evidence does not support a claim, omit the claim rather than substituting unrelated sources.`);
      return args as Record<string, unknown>;
    },
  };
}
