import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai';
import {
  estimateTokens, IMAGE_TOKENS, messageTokens, SUMMARY_PREFIX, textTokens, textTokenWeight,
  TokenMeter, toModelMessages, type ContextCheckpoint,
} from './context.js';
import { readRedactionSecrets, type RedactionSecrets } from './credentials.js';
import { isMedia, mediaTokens } from './media.js';
import { systemPromptParts, type ActivityPrompt, type DeferredTool, type PromptConfig } from './prompts.js';
import { redactActionPayload, redactActionText } from './store/conversations.js';

function shares(tokens: number, total: number, budget: number | null) {
  return { share: total ? tokens / total : 0, budgetShare: budget ? tokens / budget : null };
}

export function itemizeSystemPrompt(
  config: PromptConfig,
  activities: readonly ActivityPrompt[] = [],
  deferred: readonly DeferredTool[] = [],
  platformNotes: readonly string[] = [],
  contextBudget: number | null = null,
) {
  const { text, base, persona, notes, guidance, entries, directory } = systemPromptParts(config, activities, deferred, platformNotes);
  const totalTokens = textTokens(text);
  const sections = [
    { id: 'base', category: 'base', label: 'System template', content: base },
    { id: 'persona', category: 'persona', label: 'Core persona · persona.md', content: persona },
    ...(notes ? [{ id: 'platformNotes', category: 'platformNotes', label: 'Platform notes', content: notes }] : []),
    ...(guidance ? [{ id: 'guidance', category: 'guidance', label: 'Activity introduction', content: guidance }] : []),
    ...entries.map((content, index) => {
      const { plugin, activity } = activities[index]!;
      return { id: `activity-${index}`, category: 'activity', label: `${plugin} · ${activity}`, content };
    }),
    ...(directory ? [{ id: 'deferredTools', category: 'deferredTools', label: 'Deferred tool directory', content: directory }] : []),
  ];
  // Round only the running total: charging a rounded-up token to every separator adds up across Apps.
  let weight = 0;
  const blocks = sections.map(section => {
    const previous = Math.ceil(weight);
    weight += textTokenWeight(section.content);
    const tokens = Math.ceil(weight) - previous;
    return { ...section, chars: section.content.length, tokens, ...shares(tokens, totalTokens, contextBudget) };
  });
  return { text, totalChars: text.length, totalTokens, blocks, contextBudget, budgetShare: contextBudget ? totalTokens / contextBudget : null };
}

const labels = {
  system: 'System instructions', tools: 'Declared tool schemas', summary: 'Continuity summary',
  runtime_data: 'Runtime data', observations: 'Observations & chat records', images: 'Images', media: 'Audio, video & documents',
  calls: 'Assistant tool calls', notes: 'Internal notes', results: 'Tool results',
};
const runtimeLabels = {
  myHabits: 'Personal habits', practices: 'Practices', impressions: 'Impressions', impressionIndex: 'Impression index',
  recalled: 'Recalled memories', pursuits: 'Pursuits', activeCommitmentsAndPlans: 'Commitments & plans',
  actualActions: 'Actions', recentEvents: 'Recent events', other: 'Other state & framing',
};
type Category = keyof typeof labels;
type RuntimeKey = keyof typeof runtimeLabels;
type Cost = { tokens: number; count: number };

function add<K extends string>(map: Map<K, Cost>, key: K, tokens: number, count = 1) {
  const previous = map.get(key) ?? { tokens: 0, count: 0 };
  map.set(key, { tokens: previous.tokens + tokens, count: previous.count + count });
}

function runtimeFields(text: string) {
  if (!text.startsWith('<runtime_data>') || !text.endsWith('</runtime_data>')) return;
  try {
    const data = JSON.parse(text.slice('<runtime_data>'.length, -'</runtime_data>'.length));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, unknown>;
  } catch { /* Incomplete or historical text remains an ordinary user message. */ }
}

/** Charge the fields as written in each snapshot or delta, never the reconstructed state. */
function chargeRuntime(fields: Record<string, unknown>, tokens: number, detail: Map<RuntimeKey, Cost>) {
  let remaining = tokens;
  for (const key of Object.keys(runtimeLabels) as RuntimeKey[]) {
    if (key === 'other' || !Object.hasOwn(fields, key)) continue;
    const cost = Math.min(remaining, textTokens(`"${key}":${JSON.stringify(fields[key])}`));
    add(detail, key, cost);
    remaining -= cost;
  }
  add(detail, 'other', remaining);
}

const recentLimit = 40;
const previewLimit = 500;

/** Serialized receipts and App descriptions can themselves quote a key or inline media. */
export function maskInlineData(text: string) {
  return text.replace(/\bsk-[\w-]{4,}/gi, '[redacted]')
    .replace(/(?:data:[\w+./-]+;base64,|base64:\/\/)[a-z0-9+/=_-]+/gi, '[media]')
    .replace(/("(?:data|dataBase64|base64|bytes)"\s*:\s*")[^"]*"/gi, '$1[omitted]"');
}

/** Only show visible content. Opaque signatures, private details and media bytes never enter a preview. */
function previewMessage(message: AgentMessage, fields: Record<string, unknown> | undefined, secrets: readonly string[]) {
  const clean = (text: string) => redactActionText(text, secrets);
  const payload = (value: unknown) => JSON.stringify(redactActionPayload(value, secrets), (key, part) =>
    typeof part === 'string' && /^(?:data|dataBase64|base64|bytes)$/i.test(key) ? '[omitted]' : part);
  let preview: string;
  if (message.role === 'system') {
    const names = [...(message.toolsAdded ?? []).map(tool => '+' + tool.name), ...(message.toolsRemoved ?? []).map(tool => '-' + tool.name)];
    preview = [clean(getCurrentSystemPrompt([message])), clean(names.join(', '))].filter(Boolean).join('\n');
  } else if (fields) {
    preview = payload(fields);
  } else if (typeof message.content === 'string') {
    preview = clean(message.content);
  } else {
    const parts = message.content.map(block => {
      if (isMedia(block)) return `[media ${clean(block.mimeType)} ~${mediaTokens(block)} tok]`;
      if (block.type === 'image') return `[image ~${IMAGE_TOKENS} tok]`;
      if (block.type === 'toolCall') return `${clean(block.name)}(${payload(block.arguments)})`;
      return block.type === 'text' ? clean(block.text) : '';
    });
    if (message.role === 'toolResult') parts.unshift(clean(message.toolName));
    preview = parts.join('\n');
  }
  preview = maskInlineData(preview).replace(/[A-Za-z0-9+/_-]{80,}={0,2}/g, '[omitted]');
  return preview.length <= previewLimit ? preview : preview.slice(0, previewLimit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

interface WorkingContextOptions {
  contextBudget?: number | null;
  secrets: RedactionSecrets;
  includeItems?: boolean;
}

export function itemizeWorkingContext(
  checkpoint: Pick<ContextCheckpoint, 'messages' | 'generation' | 'anchor' | 'route'> & { updatedAt: number },
  { contextBudget = null, secrets, includeItems = true }: WorkingContextOptions,
) {
  const { messages, generation, updatedAt, anchor, route } = checkpoint;
  const redactions = includeItems ? readRedactionSecrets(secrets) : [];
  const costs = new Map<Category, Cost>();
  const detail = new Map<RuntimeKey, Cost>();
  const formats = { snapshot: 0, delta: 0 };
  const items: { index: number; category: Category; tokens: number | null; preview: string; format?: string }[] = [];

  // Pi replays additions and removals. Charging every historical header would count schemas repeatedly.
  const transcript = toModelMessages(messages);
  const system = getCurrentSystemPrompt(transcript);
  const tools = getCurrentTools(transcript);
  add(costs, 'system', textTokens(system), system ? 1 : 0);
  add(costs, 'tools', estimateTokens(tools), tools.length);

  for (const [index, message] of messages.entries()) {
    let category: Category;
    let fields: Record<string, unknown> | undefined;
    let format: 'snapshot' | 'delta' | undefined;
    // A system change is shown in transcript order but priced once in the effective header above.
    let tokens: number | null = null;
    if (message.role === 'system') category = message.content ? 'system' : 'tools';
    else {
      tokens = messageTokens(message);
      if (message.role === 'toolResult') category = 'results';
      else if (message.role === 'assistant') category = message.content.some(block => block.type === 'toolCall') ? 'calls' : 'notes';
      else if (message.role === 'user' && typeof message.content === 'string' && message.content.startsWith(SUMMARY_PREFIX)) category = 'summary';
      else if (message.role === 'user' && typeof message.content === 'string' && (fields = runtimeFields(message.content))) {
        category = 'runtime_data';
        format = fields.format === 'delta' ? 'delta' : 'snapshot';
        formats[format]++;
        chargeRuntime(fields, tokens, detail);
      } else category = 'observations';
      // Keep message and block framing with the enclosing message. Folded media is just its surviving text.
      let body = tokens;
      if (Array.isArray(message.content)) for (const block of message.content) {
        if (block.type === 'image') { add(costs, 'images', IMAGE_TOKENS); body -= IMAGE_TOKENS; }
        else if (isMedia(block)) { const cost = mediaTokens(block); add(costs, 'media', cost); body -= cost; }
      }
      add(costs, category, body);
    }
    if (includeItems && index >= messages.length - recentLimit) {
      items.push({ index: index + 1, category, tokens, format, preview: previewMessage(message, fields, redactions) });
    }
  }

  const totalTokens = [...costs.values()].reduce((sum, cost) => sum + cost.tokens, 0);
  const measurement = anchor && route !== undefined ? new TokenMeter(anchor).measure(messages, route)
    : { basis: 'estimate' as const, tokens: totalTokens, measuredTokens: 0, estimatedTokens: totalTokens };
  const categories = [...costs].map(([id, cost]) => ({
    id, category: id, label: labels[id], ...cost, ...shares(cost.tokens, totalTokens, contextBudget),
    ...(id === 'runtime_data' ? {
      formats,
      detail: [...detail].map(([key, part]) => ({
        id: key, category: id, label: runtimeLabels[key], ...part, ...shares(part.tokens, totalTokens, contextBudget),
      })),
    } : {}),
  }));
  return {
    available: true as const, generation, updatedAt, messageCount: messages.length, contextBudget, ...measurement,
    utilizationPct: contextBudget ? measurement.tokens / contextBudget * 100 : null,
    totalTokens, categories, items,
  };
}
