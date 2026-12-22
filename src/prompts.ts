import { readFileSync } from 'node:fs';
import type { AppActivity } from './app-sdk.js';

export interface PromptConfig {
  persona: string;
  life: { allowFiction: boolean };
  systemPrompt?: string;
}
export interface ActivityPrompt extends AppActivity { plugin: string; instructions: string }
export interface DeferredTool { name: string; summary: string }

export const builtinSystemPrompt = readFileSync(new URL('./prompts/system.md', import.meta.url), 'utf8');
// Separates operator instructions from generated runtime state.
const currentContext = '\n<!-- current-context -->';
/** An operator's template must keep the places the program fills and splits. */
export function checkSystemPrompt(template: string) {
  if (!template.includes('{{persona}}')) throw new Error('The system prompt must keep {{persona}}, where the persona file goes.');
  if (!template.trimEnd().includes(currentContext)) throw new Error('The system prompt is missing its current-context boundary.');
}
checkSystemPrompt(builtinSystemPrompt);

/** The tools a model must ask for before it can call them, each by its name and what it does (ADR-0023). */
function onDemand(tools: readonly DeferredTool[]) {
  return tools.length ? `\n\nTools loaded on demand. These are yours to use like any other, but their parameters are declared only once you ask: call find_tools with the names you want, several at once, and they are callable from your next step and stay available until unused across compaction. A call to one you have not loaded fails as not found; call find_tools first to load it.\n${tools.map(tool => `- ${tool.name}: ${tool.summary}`).join('\n')}` : '';
}

/** Brief platform-specific guidance contributed by enabled adapters/plugins. */
function platformGuidance(notes: readonly string[]) {
  return notes.length ? `\n\n## Platform Notes\n${notes.map(note => `- ${note}`).join('\n')}` : '';
}

/** The preview and the model share the exact same expansion and separators. */
export function systemPromptParts(
  config: PromptConfig,
  activities: readonly ActivityPrompt[] = [],
  deferred: readonly DeferredTool[] = [],
  platformNotes: readonly string[] = [],
) {
  const template = (config.systemPrompt ?? builtinSystemPrompt).trimEnd();
  const prompt = template.replace(currentContext, '')
    .replace(/<!-- allow-fiction -->(.*?)<!-- \/allow-fiction -->/gs, (_match, text: string) => config.life.allowFiction ? text : '');
  const marker = '{{persona}}';
  const offset = prompt.indexOf(marker);
  const before = offset < 0 ? prompt : prompt.slice(0, offset);
  const after = offset < 0 ? '' : prompt.slice(offset + marker.length);
  const persona = offset < 0 ? '' : config.persona;
  const notes = platformGuidance(platformNotes);
  const guidance = activities.length ? '\n\nOnline activity guidance from enabled plugins. These are possibilities, not assignments; choose according to your persona, interests, and current situation. Autonomous life still follows the life-mode switch. Each entry lists its currently available activity tools.' : '';
  const entries = activities.map(({ plugin, activity, tools, instructions }) =>
    `\n\n### ${activity} (${plugin})\nAvailable tools: ${tools.join(', ')}\n${instructions}`);
  const directory = onDemand(deferred);
  const text = before + persona + after + notes + guidance + entries.join('') + directory;
  return { text, base: before + after, persona, notes, guidance, entries, directory };
}

export function systemInstructions(...args: Parameters<typeof systemPromptParts>): string {
  return systemPromptParts(...args).text;
}
