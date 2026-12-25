import { readFileSync } from 'node:fs';

export type PromptTemplateId =
  | 'kernel/protocol.md'
  | 'kernel/policy.default.md'
  | 'tasks/review.md'
  | 'tasks/review-chats.md'
  | 'tasks/revisit.md'
  | 'tasks/compaction.md'
  | 'tasks/life-wake.md'
  | 'auxiliary/recall-rerank.md'
  | 'auxiliary/memory-describe.md';

export interface PromptTemplateSpec {
  readonly id: PromptTemplateId;
  readonly layer: 'kernel' | 'policy' | 'task' | 'auxiliary';
  readonly editableByOperator: boolean;
  readonly requiredPlaceholders: readonly string[];
}

export const PROMPT_TEMPLATE_SPECS: readonly PromptTemplateSpec[] = [
  { id: 'kernel/protocol.md', layer: 'kernel', editableByOperator: false, requiredPlaceholders: ['{{persona}}', '{{policy}}', '<!-- current-context -->'] },
  { id: 'kernel/policy.default.md', layer: 'policy', editableByOperator: true, requiredPlaceholders: [] },
  { id: 'tasks/review.md', layer: 'task', editableByOperator: false, requiredPlaceholders: ['{{chatsSection}}', '{{notedSection}}'] },
  { id: 'tasks/review-chats.md', layer: 'task', editableByOperator: false, requiredPlaceholders: ['{{chats}}'] },
  { id: 'tasks/revisit.md', layer: 'task', editableByOperator: false, requiredPlaceholders: ['{{listed}}'] },
  { id: 'tasks/compaction.md', layer: 'task', editableByOperator: false, requiredPlaceholders: ['{{target}}', '{{outputLimit}}', '{{removedCount}}', '{{pinnedNote}}', '{{recentIds}}'] },
  { id: 'tasks/life-wake.md', layer: 'task', editableByOperator: false, requiredPlaceholders: ['<!-- section:local-time -->', '<!-- section:first-today -->', '<!-- section:calendar -->', '<!-- section:plans -->', '<!-- section:no-pursuits -->', '<!-- section:fiction -->', '<!-- section:diary -->', '<!-- section:surfaced -->', '<!-- section:online-activities -->'] },
  { id: 'auxiliary/recall-rerank.md', layer: 'auxiliary', editableByOperator: false, requiredPlaceholders: [] },
  { id: 'auxiliary/memory-describe.md', layer: 'auxiliary', editableByOperator: false, requiredPlaceholders: [] },
];

const cache = new Map<PromptTemplateId, string>();

/** Load a built-in prompt Markdown template relative to this module (works identically in src/ and dist/). */
export function loadPromptTemplate(id: PromptTemplateId): string {
  const existing = cache.get(id);
  if (existing !== undefined) return existing;
  const text = readFileSync(new URL(`./${id}`, import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
  cache.set(id, text);
  return text;
}

/** Literal single-pass placeholder replacement immune to String.prototype.replace `$&` / `$$` patterns. */
export function renderPromptTemplate(template: string, values: Readonly<Record<string, string>>): string {
  let out = template;
  for (const [key, value] of Object.entries(values)) {
    const token = `{{${key}}}`;
    if (out.includes(token)) out = out.split(token).join(value);
  }
  return out;
}

/** Parse `<!-- section:name -->` blocks from a multi-section prompt file. */
export function parsePromptSections(template: string): Record<string, string> {
  const sections: Record<string, string> = {};
  const matches = [...template.matchAll(/^<!-- section:([a-z0-9-]+) -->\s*$/gm)];
  for (let i = 0; i < matches.length; i++) {
    const current = matches[i]!;
    const name = current[1]!;
    const bodyStart = current.index! + current[0].length;
    const bodyEnd = i + 1 < matches.length ? matches[i + 1]!.index! : template.length;
    sections[name] = template.slice(bodyStart, bodyEnd).trim();
  }
  return sections;
}

/** Verify every registered built-in prompt template loads cleanly and contains all required placeholders. */
export function validatePromptRegistry(): Record<PromptTemplateId, string> {
  const loaded = {} as Record<PromptTemplateId, string>;
  for (const spec of PROMPT_TEMPLATE_SPECS) {
    const text = loadPromptTemplate(spec.id);
    if (!text.trim()) throw new Error(`Built-in prompt template "${spec.id}" must not be empty.`);
    for (const token of spec.requiredPlaceholders) {
      if (!text.includes(token)) {
        throw new Error(`Built-in prompt template "${spec.id}" is missing required marker ${token}.`);
      }
    }
    loaded[spec.id] = text;
  }
  return loaded;
}
