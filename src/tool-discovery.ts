import { toToolDeclaration, type ToolResultMessage } from '@earendil-works/pi-ai';
import { estimateTokens } from './context.js';
import type { PluginTool, ToolResult } from './tool-runtime.js';

interface Lookup {
  names: string[];
  documentationOffset?: number;
}

interface Match {
  name: string;
  status: 'available' | 'deferred' | 'loaded';
  description?: string;
  documentation?: unknown;
}

const PAGE_CHARS = 4000;
// Leave room for the tool result envelope and the next runtime update.
const NEXT_TURN_RESERVE = 512;

/** Later tool results can consume space that was free when find_tools ran.
 * Correct only this turn's lookup replies before Pi archives or replays them. */
export function postponeLoads(results: ToolResultMessage[], declared: ReadonlySet<string>) {
  for (const result of results) {
    const block = result.content[0];
    if (block?.type !== 'text') continue;
    const reply = JSON.parse(block.text) as { tools: Match[]; hint?: string; note?: string };
    for (const item of reply.tools) {
      if (!declared.has(item.name)) item.status = 'deferred';
    }
    delete reply.note;
    reply.hint = 'Other results used the remaining input budget. No new tools loaded. Ask for one name separately after compaction.';
    block.text = JSON.stringify(reply);
    result.details = {};
  }
}

/** The declaration includes the full schema. Keep bulky reference material out of the same turn. */
function reference(tool: PluginTool, offset: number | undefined, room: number) {
  const documentation = tool.documentation?.();
  const json = JSON.stringify(documentation);
  if (json === undefined) return undefined;
  if (offset === undefined) {
    if (json.length <= PAGE_CHARS && estimateTokens(documentation) <= room) return documentation;
    return { totalChars: json.length, nextOffset: 0 };
  }
  if (offset < json.length && /[\uDC00-\uDFFF]/.test(json[offset]!)) throw new Error('Use nextOffset to start at a character boundary.');
  let end = Math.min(json.length, offset + PAGE_CHARS);
  while (end > offset) {
    if (end < json.length && /[\uD800-\uDBFF]/.test(json[end - 1]!)) end--;
    const page = { text: json.slice(offset, end), offset, totalChars: json.length, nextOffset: end < json.length ? end : null };
    if (end > offset && estimateTokens(page) <= room) return page;
    end = offset + Math.floor((end - offset) / 2);
  }
  if (offset >= json.length) return { text: '', offset, totalChars: json.length, nextOffset: null };
  throw new Error('No room for documentation in this context. Retry after compaction.');
}

export function findTools(
  { names, documentationOffset }: Lookup, tools: PluginTool[], deferred: Set<string>, loaded: Set<string>, remaining: number,
): ToolResult {
  if (documentationOffset !== undefined && names.length !== 1) throw new Error('Ask about one tool at a time with documentationOffset.');
  const matches = new Map<string, PluginTool>();
  const unknown: { name: string; similar: string[] }[] = [];
  for (const asked of new Set(names)) {
    // A bare operation is unambiguous only when a single permitted account offers it.
    const bare = tools.filter(tool => tool.name.endsWith(`__${asked}`));
    const match = tools.find(tool => tool.name === asked) ?? (bare.length === 1 ? bare[0] : undefined);
    if (match) matches.set(match.name, match);
    else {
      const word = asked.toLowerCase().replace(/^.*__/, '');
      unknown.push({ name: asked, similar: tools.filter(tool => tool.name.toLowerCase().includes(word)).slice(0, 5).map(tool => tool.name) });
    }
  }

  const found: Match[] = [...matches.keys()].map(name => ({
    name, status: deferred.has(name) && !loaded.has(name) ? 'deferred' : 'available',
  }));
  // Price complete declarations before spending any spare room on prose. A large
  // operation that cannot fit must not prevent a later, smaller one from loading.
  let room = remaining - NEXT_TURN_RESERVE - estimateTokens({ tools: found, unknown });
  const hints: string[] = [];
  if (unknown.length) hints.push('An unknown tool does not exist or the operator has not enabled it.');
  if (documentationOffset === undefined) {
    for (const item of found) {
      if (item.status !== 'deferred') continue;
      const cost = estimateTokens(toToolDeclaration(matches.get(item.name)!));
      if (cost > room) continue;
      room -= cost;
      item.status = 'loaded';
    }
    if (found.some(item => item.status === 'deferred')) {
      hints.push('Deferred tools exceed the remaining input budget. Try one name after compaction. To read its documentation without loading it, pass documentationOffset 0.');
    }
  }
  for (const item of found) {
    const tool = matches.get(item.name)!;
    const cost = estimateTokens(tool.description);
    if (cost <= room && tool.description.length <= PAGE_CHARS) {
      item.description = tool.description;
      room -= cost;
    }
    item.documentation = reference(tool, documentationOffset, room);
    if (item.documentation !== undefined) room -= estimateTokens(item.documentation);
  }

  const additions = found.filter(item => item.status === 'loaded');
  const text = JSON.stringify({
    tools: found,
    ...(unknown.length ? { unknown } : {}),
    ...(hints.length ? { hint: hints.join(' ') } : {}),
    ...(additions.length ? { note: 'Loaded tools are callable from your next step and stay available.' } : {}),
  });
  for (const { name } of additions) loaded.add(name);
  // A load changes the transcript, so keep its lookup with the thought (ADR-0024).
  return { content: [{ type: 'text', text }], details: additions.length ? { loaded: true } : {} };
}
