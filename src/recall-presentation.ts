import type { ToolResultMessage } from '@earendil-works/pi-ai';

export interface RecallEntry {
  active?: boolean;
  historical?: boolean;
  preview?: true;
  fictional?: boolean;
  kind?: string;
  id: string;
  content: string;
  offset?: number;
  nextOffset?: number | null;
}

/** Read from the presented text, including archived results whose private details were stripped. */
export function recalledEntries(message: ToolResultMessage): RecallEntry[] {
  if (message.toolName !== 'recall' || message.isError) return [];
  const block = message.content[0];
  if (block?.type !== 'text') return [];
  try {
    const value = JSON.parse(block.text);
    const entries = Array.isArray(value) ? value : value?.memories;
    return Array.isArray(entries) ? entries.filter(item => typeof item?.id === 'string' && typeof item.content === 'string') : [];
  } catch {
    // Older text-only pointers do not identify the boundaries of individual entries.
    return [];
  }
}

/** Keep the two ends of a lookup as individually attributable excerpts. Never
 * copy an omitted entry's ID, or infer provenance from words in memory content. */
export function recallPreview(message: ToolResultMessage, recordId: string, limit = 400): string | undefined {
  const entries = recalledEntries(message);
  const first = entries[0], last = entries.at(-1);
  if (!first || !last) return;
  const start = [...first.content];
  const head = start.slice(0, limit).join('');
  const tail = [...last.content].slice(-limit).join('');
  const excerpt = (entry: RecallEntry, content: string) => ({
    id: entry.id, content, preview: true,
    ...(entry.active === false || entry.historical ? { active: false, historical: true } : {}),
    ...(entry.fictional || entry.kind === 'fiction' ? { fictional: true } : {}),
  });
  const memories = first === last
    ? [excerpt(first, start.length <= limit * 2 ? first.content : head + '…' + tail)]
    : [excerpt(first, head), excerpt(last, tail)];
  const block = message.content[0];
  const note = first.preview && block?.type === 'text' ? JSON.parse(block.text).note
    : `[Old tool result pruned; use read_context to read the full result ${recordId}]`;
  return JSON.stringify({ memories, note });
}
