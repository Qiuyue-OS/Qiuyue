import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, Model, UserMessage } from '@earendil-works/pi-ai';
import type { Config } from './config.js';
import { estimateTokens, exchangeBlocks, fitLines, messageTokens, portableMessages, summaryEnvelope, textTokens, type NativeCheckpoint } from './context.js';
import { modelRoute } from './model-config.js';
import { CHATGPT, RESOURCE } from './oauth-store.js';
import { renderCompactionTaskPrompt } from './prompts/runtime-frames.js';
import { digest, type Store } from './store.js';
import type { BoundModelSession } from './subscription.js';

/** Explicit triggers have been verified on this one transport. */
export function nativeRoute(config: Config, model: Model<any>) {
  return config.compaction.strategy !== 'summary' && !config.compaction.model && config.model.apiKeyEnv === CHATGPT
    && model.provider === 'openai' && model.id === 'gpt-6.3-astra' && model.api === 'openai-responses'
    && model.baseUrl === RESOURCE;
}

/** A credential rotation within the same registration keeps its generation, a new login does not. */
export function nativeBinding(config: Config, model: Model<any>, session?: BoundModelSession) {
  if (!nativeRoute(config, model) || !session?.session) return;
  return digest([modelRoute(model), CHATGPT, session.session.accountId, session.session.generation]);
}

export function historyDue(history: Pick<NativeCheckpoint, 'oldestAt' | 'historyTokens'>, budget: number, days: number) {
  // Bound a rebuild even when the working window has been compacted many times.
  // Leave at least one window for a single large cut and one retention sweep of slack.
  return history.historyTokens > Math.max(budget, Math.min(512_000, budget * 2))
    || history.oldestAt <= Date.now() - days * 86_400_000 + 3_600_000;
}

export function extendHistory(store: Store, previous: NativeCheckpoint | undefined, ids: string[], tokens: number) {
  const row = store.db.prepare('SELECT min(at) AS oldest FROM context_records WHERE id IN (SELECT value FROM json_each(?))')
    .get(JSON.stringify(ids));
  return {
    recordIds: [...(previous?.recordIds ?? []), ...ids],
    oldestAt: Math.min(previous?.oldestAt ?? Infinity, Number(row?.oldest ?? Date.now())),
    historyTokens: (previous?.historyTokens ?? 0) + tokens,
  };
}

export function summaryText(response: AssistantMessage, limit: number) {
  const written = response.stopReason === 'error' || response.stopReason === 'aborted' || response.content.some(item => item.type === 'toolCall')
    ? '' : response.content.flatMap(item => item.type === 'text' ? [item.text] : []).join('\n').trim();
  const text = fitLines(written, limit, response.stopReason === 'stop');
  return { text, truncated: text !== written };
}

// A single old observation (especially a runtime snapshot) can exceed the
// entire target window. Split only flattened, text-only material.
function splitText(text: string, limit: number): string[] {
  if (textTokens(text) <= limit) return [text];
  let mid = Math.floor(text.length / 2);
  if (/[\uDC00-\uDFFF]/.test(text[mid]!)) mid++;
  return [...splitText(text.slice(0, mid), limit), ...splitText(text.slice(mid), limit)];
}

/** Rebuild from the local archive, never by asking a departed provider to
 * decrypt an item. Flatten historical calls into notes so no signature,
 * executable tool or unpaired result crosses the endpoint boundary. */
export async function rebuildHistory(
  store: Store, ids: string[], budget: number, summaryLimit: number,
  send: (request: AgentMessage[], limit: number) => Promise<AssistantMessage>,
): Promise<string> {
  const { framing, references, reserve } = summaryEnvelope(ids);
  const limit = summaryLimit - reserve;
  if (!ids.length || limit < 64) throw new Error('Cannot rebuild the native working context within the summary limit.');
  const directive = (count: number, end: number): UserMessage => ({
    role: 'user', timestamp: Date.now(),
    content: renderCompactionTaskPrompt({ target: Math.floor(limit * 0.6), outputLimit: limit, removedCount: count,
      hasPinned: false, recentIds: ids.slice(Math.max(0, end - 12), end) }),
  });
  const blocks = exchangeBlocks(ids.map(id => {
    const record = store.contextRecord(id);
    if (!record) throw new Error('A record needed to rebuild the native working context is unavailable.');
    return record.message;
  }));
  // A small target window may need several passes. Only a complete new
  // summary can displace the previous checkpoint. Never commit a partial pass.
  const headroom = messageTokens(directive(ids.length, ids.length)) + estimateTokens([]) + 64;
  const maxPart = budget - headroom - summaryLimit - 32;
  if (maxPart < 64) throw new Error('The configured window cannot hold a rolling summary.');
  let end = 0;
  const parts = blocks.flatMap(block => {
    end += block.length;
    return portableMessages(block, { flattenToolCalls: true }).flatMap(message => {
      if (messageTokens(message) <= maxPart) return [{ message, end }];
      const raw = typeof message.content === 'string' ? message.content
        : message.content.flatMap(item => item.type === 'text' ? [item.text] : []).join('\n');
      return splitText(raw, maxPart).map(content => ({
        message: { role: 'user', content, timestamp: message.timestamp } as AgentMessage, end,
      }));
    });
  });
  let summary = '';
  for (let index = 0; index < parts.length;) {
    const request: AgentMessage[] = summary ? [{ role: 'user', content: framing + summary, timestamp: Date.now() }] : [];
    let remaining = budget - headroom - (request.length ? messageTokens(request[0]!) : 0);
    while (index < parts.length) {
      const next = parts[index]!.message;
      const cost = messageTokens(next);
      if (cost > remaining) break;
      request.push(next);
      remaining -= cost;
      index++;
    }
    request.push(directive(request.length, parts[index - 1]!.end));
    const response = await send(request, limit);
    const { text } = summaryText(response, limit);
    if (!text || response.stopReason !== 'stop') {
      throw new Error(response.errorMessage ?? 'The native working context could not be rebuilt completely.');
    }
    summary = text;
  }
  if (!summary) throw new Error('The native working context has no recoverable history.');
  return framing + summary + references;
}
