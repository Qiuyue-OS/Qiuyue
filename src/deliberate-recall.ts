import type { RecallEntry } from './recall-presentation.js';
import { estimateTokens } from './context.js';

export const MAX_RECALL_IDS = 16;

/** Keep the original array contract when possible. Never slice serialized JSON or split a code point. */
export function recallPage(entries: RecallEntry[], budget: number, offset = 0) {
  if (!offset && estimateTokens(entries) <= budget) return entries;
  if (!entries.length) return [];
  const page = (count: number) => ({
    memories: entries.slice(0, count),
    remainingIds: entries.slice(count).map(entry => entry.id),
  });
  if (!offset) {
    // Prefer whole records, reserving space for every continuation ID.
    let count = 0;
    while (count < entries.length && estimateTokens(page(count + 1)) <= budget) count++;
    if (count) return page(count);
  }
  const first = entries[0]!;
  const chars = [...first.content];
  if (offset >= chars.length) throw new Error('End of memory. Use a smaller offset.');
  const rest = page(1).remainingIds;
  const chunk = (end: number) => ({
    memories: [{ ...first, content: chars.slice(offset, end).join(''), offset, nextOffset: end < chars.length ? end : null }],
    remainingIds: rest,
  });
  let low = offset, high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(chunk(mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  if (low === offset) throw new Error('Insufficient space for a memory page. Retry one id alone in a fresh context.');
  return chunk(low);
}
