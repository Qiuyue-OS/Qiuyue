import type { AppActivity } from './app-sdk.js';
import {
  PROMPT_TEMPLATE_SPECS,
  loadPromptTemplate,
  renderPromptTemplate,
  validatePromptRegistry,
  type PromptTemplateId,
  type PromptTemplateSpec,
} from './prompts/registry.js';

export {
  PROMPT_TEMPLATE_SPECS,
  loadPromptTemplate,
  renderPromptTemplate,
  validatePromptRegistry,
  type PromptTemplateId,
  type PromptTemplateSpec,
};

export interface PromptConfig {
  persona: string;
  /** Optional full system prompt override (legacy `systemPromptFile` compatibility). */
  systemPrompt?: string;
  /** Optional operator behavioral policy override (`systemPolicyFile`), injected into the read-only kernel protocol. */
  systemPolicy?: string;
  life: { allowFiction: boolean };
}

export interface ActivityPrompt extends AppActivity { plugin: string; instructions: string }
export interface DeferredTool { name: string; summary: string }

validatePromptRegistry();

export const builtinKernelProtocol = loadPromptTemplate('kernel/protocol.md');
export const builtinPolicyPrompt = loadPromptTemplate('kernel/policy.default.md');

/** Combine the read-only kernel protocol with an operator-configurable behavioral policy block. */
export function assembleSystemTemplate(protocol: string, policy: string): string {
  return renderPromptTemplate(protocol, { policy: policy.trim() });
}

export const builtinSystemPrompt = assembleSystemTemplate(builtinKernelProtocol, builtinPolicyPrompt);

const currentContext = /\r?\n<!-- current-context -->[ \t]*(?=\r?\n|$)/;

export function checkSystemPrompt(template: string) {
  if (!template.includes('{{persona}}')) throw new Error('The system prompt template must include {{persona}}.');
  if (!currentContext.test(template.trimEnd())) throw new Error('The system prompt template must include <!-- current-context --> on its own line.');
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

export function effectiveSystemTemplate(config: Pick<PromptConfig, 'systemPrompt' | 'systemPolicy'>): string {
  return config.systemPrompt ?? (config.systemPolicy === undefined
    ? builtinSystemPrompt : assembleSystemTemplate(builtinKernelProtocol, config.systemPolicy));
}

/** The preview and the model share the exact same expansion and separators. */
export function systemPromptParts(
  config: PromptConfig,
  activities: readonly ActivityPrompt[] = [],
  deferred: readonly DeferredTool[] = [],
  platformNotes: readonly string[] = [],
) {
  const template = effectiveSystemTemplate(config).trimEnd();
  const prompt = template.replace(currentContext, '')
    .replace(/<!-- allow-fiction -->(.*?)<!-- \/allow-fiction -->/gs, (_match, text: string) => config.life.allowFiction ? text : '');
  const marker = '{{persona}}';
  const offset = prompt.indexOf(marker);
  const before = offset < 0 ? prompt : prompt.slice(0, offset);
  const after = offset < 0 ? '' : prompt.slice(offset + marker.length);
  const persona = offset < 0 ? '' : config.persona;
  const notes = platformGuidance(platformNotes);
  const guidance = activities.length ? '\n\nOnline activity guidance from enabled apps. These are possibilities, not assignments; choose according to your persona, interests, and current situation. Autonomous life still follows the life-mode switch. Each entry lists its currently available activity tools.' : '';
  const entries = activities.map(({ plugin, activity, tools, instructions }) =>
    `\n\n### ${activity} (${plugin})\nAvailable tools: ${tools.join(', ')}\n${instructions}`);
  const directory = onDemand(deferred);
  const text = before + persona + after + notes + guidance + entries.join('') + directory;
  return { text, base: before + after, persona, notes, guidance, entries, directory };
}

export function systemInstructions(...args: Parameters<typeof systemPromptParts>): string {
  return systemPromptParts(...args).text;
}
