import { createHash } from 'node:crypto';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { describeMedia, EVENT_MEDIA_VIEWER, isMedia, labelsEventMedia, mediaIn, mediaTokens, type MediaContent } from './media.js';
import { getCurrentSystemMessage, getSystemMessageText, type AssistantMessage, type ImageContent, type Message, type SystemMessage, type TextContent, type ToolCall, type ToolResultMessage, type UserMessage } from '@earendil-works/pi-ai';
import { RUNTIME_FRAMES } from './prompts/runtime-frames.js';
import { recallPreview } from './recall-presentation.js';

export const SUMMARY_PREFIX = RUNTIME_FRAMES.summaryPrefix;
export const IMAGE_TOKENS = 2000;

export type ContinuitySummary = UserMessage & {
  summarySources?: string[];
  /** Local exclusions for automatic event previews, never evidence of a model read. */
  omittedPreviewIds?: string[];
};

/** Framing and references are part of the saved summary's limit, not extra generation space. */
export function summaryEnvelope(ids: string[]) {
  const framing = `${SUMMARY_PREFIX} (historical material; use read_context to retrieve originals):\n`;
  const references = `\nOriginal record IDs: ${ids.slice(-8).join(', ')}`;
  return { framing, references, reserve: textTokens(framing + references) + 16 };
}

/** Provider-independent estimate: CJK needs more tokens than the same number of ASCII characters. */
export function textTokens(text: string): number {
  return Math.ceil(textTokenWeight(text));
}
/** Keep fractional ASCII costs until all sections of one string have been counted. */
export function textTokenWeight(text: string): number {
  let tokens = 0;
  for (const part of text.match(/[\x00-\x7f]+|[^\x00-\x7f]/gu) ?? []) {
    tokens += part.charCodeAt(0) < 128 ? part.length / 4 : /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(part) ? 1 : 2;
  }
  return tokens;
}
export function estimateTokens(value: unknown): number { return textTokens(JSON.stringify(value) ?? '') + 8; }
/** Keep whole lines from the start while they fit; an unfinished final line is dropped first. */
export function fitLines(text: string, limit: number, complete = true): string {
  const source = text.trim();
  let kept = 0, weight = 0;
  for (let start = 0; start < source.length;) {
    const newline = source.indexOf('\n', start);
    if (newline === -1 && !complete) break;
    const end = newline === -1 ? source.length : newline;
    // Include the separator before each subsequent line. Round only the prefix.
    weight += textTokenWeight(source.slice(kept, end));
    if (Math.ceil(weight) > limit) break;
    kept = end;
    start = end + 1;
  }
  return source.slice(0, kept).trimEnd();
}
function userContentBlocks(content: UserMessage['content']): (TextContent | ImageContent)[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
}
/** Merge adjacent user messages cleanly at the LLM wire boundary for strict role-alternation templates. */
export function mergeConsecutiveUserMessages(messages: Message[]): Message[] {
  const merged: Message[] = [];
  for (const message of messages) {
    const previous = merged.at(-1);
    if (message.role === 'user' && previous?.role === 'user') {
      const content = typeof previous.content === 'string' && typeof message.content === 'string'
        ? `${previous.content}\n\n${message.content}`
        : [...userContentBlocks(previous.content), ...userContentBlocks(message.content)];
      merged[merged.length - 1] = { role: 'user', content, timestamp: message.timestamp };
    } else {
      merged.push(message);
    }
  }
  return merged;
}
export function toModelMessages(messages: AgentMessage[], options?: { mergeUsers?: boolean }): Message[] {
  const converted = messages.map(message =>
    message.role === 'observation' || (message.role === 'user' && ('seedEventIds' in message || 'summarySources' in message || 'omittedPreviewIds' in message))
      ? { role: 'user', content: message.content, timestamp: message.timestamp } : message) as Message[];
  return options?.mergeUsers ? mergeConsecutiveUserMessages(converted) : converted;
}
function contentTokens(content: unknown): number {
  if (typeof content === 'string') return textTokens(content);
  if (!Array.isArray(content)) return estimateTokens(content);
  return content.reduce((sum, block) => sum + (block.type === 'image' ? IMAGE_TOKENS : isMedia(block) ? mediaTokens(block) : block.type === 'text' ? textTokens(block.text) : block.type === 'thinking' ? textTokens(block.thinking) : estimateTokens(block)) + 4, 0);
}
export function messageTokens(message: AgentMessage): number {
  if (message.role === 'system') return estimateTokens(message);
  return 12 + contentTokens(message.content);
}
interface ContextHeader { system: string; tools: NonNullable<SystemMessage['toolsAdded']> }

/** Resolve declarations once: Pi's current system message already includes the effective tools. */
export function contextHeader(messages: readonly AgentMessage[]): ContextHeader {
  const head = getCurrentSystemMessage(messages);
  return { system: head ? getSystemMessageText(head) : '', tools: head?.toolsAdded ?? [] };
}

export function bodyTokens(messages: readonly AgentMessage[], from = 0) {
  let tokens = 0;
  for (let i = from; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role !== 'system') tokens += messageTokens(message);
  }
  return tokens;
}

function estimateContext(messages: AgentMessage[], { system, tools }: ContextHeader) {
  return textTokens(system) + estimateTokens(tools) + bodyTokens(messages);
}

export function estimatedContextTokens(messages: AgentMessage[]): number {
  return estimateContext(messages, contextHeader(messages));
}
function hash(value: unknown) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
const mediaDigests = new WeakMap<MediaContent, string>();
const imageDigests = new WeakMap<ImageContent, string>();
function isImageBlock(block: unknown): block is ImageContent {
  return typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'image' && typeof (block as { data?: unknown }).data === 'string';
}
/** Binary blocks stand in a surface by a digest taken once, so megabytes are not hashed again at every measurement. */
function surfaceContent(content: unknown): unknown {
  if (!Array.isArray(content) || !content.some(block => isMedia(block) || isImageBlock(block))) return content;
  return content.map(block => {
    if (isMedia(block)) {
      let digest = mediaDigests.get(block);
      if (!digest) mediaDigests.set(block, digest = createHash('sha256').update(block.data).digest('hex'));
      return { type: 'media', mimeType: block.mimeType, digest };
    }
    if (isImageBlock(block)) {
      let digest = imageDigests.get(block);
      if (!digest) imageDigests.set(block, digest = createHash('sha256').update(block.data).digest('hex'));
      return { type: 'image', mimeType: block.mimeType, digest };
    }
    return block;
  });
}
function messageDigest(message: AgentMessage) {
  const role = message.role === 'observation' ? 'user' : message.role;
  return hash({ role, content: surfaceContent(message.content),
    ...(message.role === 'toolResult' ? { toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError } : {}) });
}
export interface TokenAnchor { header: string; prefix: string[]; tokens: number }
export interface TokenMeasurement { tokens: number; measuredTokens: number; estimatedTokens: number; basis: 'usage' | 'estimate' }

/** A measured request plus its output is reusable only while its complete prefix and header match. */
export class TokenMeter {
  constructor(public anchor?: TokenAnchor) {}
  /** Return the first unmeasured position, ignoring system deltas already priced in the header. */
  private prefixEnd(messages: AgentMessage[], route: string, { system, tools }: ContextHeader) {
    const anchor = this.anchor;
    if (!anchor || anchor.header !== hash([route, system, tools])) return;
    let index = 0;
    for (const digest of anchor.prefix) {
      while (messages[index]?.role === 'system') index++;
      const message = messages[index++];
      if (!message || messageDigest(message) !== digest) return;
    }
    return index;
  }
  measure(messages: AgentMessage[], route: string, header = contextHeader(messages)): TokenMeasurement {
    const end = this.prefixEnd(messages, route, header);
    if (this.anchor && end !== undefined) {
      const extra = bodyTokens(messages, end);
      return { tokens: this.anchor.tokens + extra, measuredTokens: this.anchor.tokens, estimatedTokens: extra, basis: 'usage' };
    }
    const tokens = estimateContext(messages, header);
    return { tokens, measuredTokens: 0, estimatedTokens: tokens, basis: 'estimate' };
  }
  /**
   * Carry the measured base across a fold, which works message by message: the anchored messages as folded, at the
   * measured total less the estimate of what the fold took out. Folding most thoughts' last reply would otherwise leave
   * every next request on an estimate alone.
   */
  rebase(messages: AgentMessage[], fold: (messages: AgentMessage[]) => AgentMessage[], route: string) {
    const anchor = this.anchor;
    if (!anchor) return;
    const end = this.prefixEnd(messages, route, contextHeader(messages));
    if (end === undefined) return;
    const anchored: AgentMessage[] = [];
    for (let i = 0; i < end; i++) if (messages[i]!.role !== 'system') anchored.push(messages[i]!);
    const folded = fold(anchored);
    const removed = bodyTokens(anchored) - bodyTokens(folded);
    this.anchor = { header: anchor.header, prefix: folded.map(messageDigest), tokens: Math.max(0, anchor.tokens - removed) };
  }
  observe(request: AgentMessage[], response: AssistantMessage, route: string) {
    const usage = response.usage;
    const tokens = usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
    if (response.stopReason === 'error' || response.stopReason === 'aborted' || !Number.isFinite(tokens) || tokens <= 0
      || Math.min(usage.input, usage.cacheRead, usage.cacheWrite, usage.output) < 0) return;
    const { system, tools } = contextHeader(request);
    const prefix: string[] = [];
    for (const message of request) if (message.role !== 'system') prefix.push(messageDigest(message));
    prefix.push(messageDigest(response));
    this.anchor = { header: hash([route, system, tools]), prefix, tokens: Math.ceil(tokens) };
  }
  reset() { this.anchor = undefined; }
}

function compactSnippet(text: string, limit: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  const head = Math.floor(limit * 0.55);
  const tail = Math.max(0, limit - head - 30);
  const metadata = trimmed.match(/(?:sourceId|actionId|outcome|status|reused)[^\n]{0,160}/g)?.slice(-4).join('; ') ?? '';
  return `${trimmed.slice(0, head)}\n...${metadata ? ` [${metadata}] ` : ''}${trimmed.slice(trimmed.length - tail)}`;
}

function summarizeFlattenedResult(result: ToolResultMessage): string {
  const text = result.content.filter((block): block is TextContent => block.type === 'text').map(block => block.text).join('\n').trim();
  const images = result.content.filter(block => block.type === 'image').length;
  const media = mediaIn(result.content).map(describeMedia);
  const parts = [
    ...(text ? [compactSnippet(text, 1200)] : []),
    ...(images ? [`[${images} image${images > 1 ? 's' : ''} omitted across model handoff]`] : []),
    ...(media.length ? [`[${media.join(', ')} omitted across model handoff]`] : []),
  ];
  return parts.join(' ') || '[empty result]';
}

const isPersonLink = (name: string) => name === 'link_person' || name === 'unlink_person';

/** The model may quote an uncited private memory when explaining a link. Never log that argument. */
export function visibleToolArguments(name: string, args: ToolCall['arguments']) {
  if (!isPersonLink(name) || !args || typeof args !== 'object' || !('reason' in args)) return args;
  const { reason: _reason, ...visible } = args;
  return visible;
}

/** Pi's validation errors can repeat the entire original arguments object. */
export function visibleToolResult(name: string, isError: boolean, content: ToolResultMessage['content']) {
  if (!isError || !isPersonLink(name) || content[0]?.type !== 'text') return content;
  const raw = content[0].text;
  const text = raw.startsWith('Invalid arguments for tool ') ? 'Invalid person link arguments.' : raw.split('\n\nReceived arguments:')[0]!;
  return text === raw ? content : [{ type: 'text' as const, text }];
}

function withoutLinkReasons(message: AgentMessage): AgentMessage {
  if (message.role === 'toolResult') {
    const content = visibleToolResult(message.toolName, message.isError, message.content);
    return content === message.content ? message : { ...message, content };
  }
  if (message.role !== 'assistant' || !message.content.some(block => block.type === 'toolCall' && isPersonLink(block.name)
    && (block.argumentsError || block.arguments?.reason !== undefined))) return message;
  return { ...message, content: message.content.map(block => {
    if (block.type !== 'toolCall' || !isPersonLink(block.name)) return block;
    const { argumentsError: _error, ...call } = block;
    return { ...call, arguments: visibleToolArguments(call.name, call.arguments) };
  }) };
}

/**
 * Messages sent to another model/endpoint cannot replay provider-specific reasoning or opaque signatures.
 * When `flattenToolCalls` is set (for targets like Gemini 3+/4+ that reject unsigned historical function calls),
 * historical tool-call/result exchanges are converted into compact plain-text user notes while preserving
 * system messages, observations, runtime snapshots, and action outcomes. Originals stay intact.
 */
export function portableMessages(messages: AgentMessage[], options?: { flattenToolCalls?: boolean }): AgentMessage[] {
  messages = messages.map(withoutLinkReasons);
  if (!options?.flattenToolCalls) {
    return messages.flatMap((message): AgentMessage[] => {
      if (message.role !== 'assistant') return [message];
      const content = message.content.flatMap<AssistantMessage['content'][number]>(block => {
        if (block.type === 'thinking') return [];
        if (block.type === 'text') return [{ type: 'text' as const, text: block.text }];
        const { thoughtSignature: _signature, ...portable } = block;
        return [portable];
      });
      return content.length ? [{ ...message, content }] : [];
    });
  }

  const resultsById = new Map<string, ToolResultMessage>();
  for (const message of messages) {
    if (message.role === 'toolResult') resultsById.set(message.toolCallId, message);
  }
  const consumedResults = new Set<string>();
  const output: AgentMessage[] = [];

  for (const message of messages) {
    if (message.role === 'toolResult') {
      if (consumedResults.has(message.toolCallId)) continue;
      output.push({
        role: 'user',
        content: `[Prior tool result flattened across model handoff]\n- ${message.toolName} => ${message.isError ? 'error' : 'ok'}: ${summarizeFlattenedResult(message)}`,
        timestamp: message.timestamp,
      });
      continue;
    }
    if (message.role !== 'assistant') {
      output.push(message);
      continue;
    }
    const textBlocks = message.content.filter((block): block is TextContent => block.type === 'text' && block.text.length > 0)
      .map(block => ({ type: 'text' as const, text: block.text }));
    const calls = message.content.filter((block): block is ToolCall => block.type === 'toolCall');
    if (textBlocks.length) output.push({ ...message, content: textBlocks });
    if (calls.length) {
      let timestamp = message.timestamp;
      const lines = calls.map(toolCall => {
        const result = resultsById.get(toolCall.id);
        if (result) {
          consumedResults.add(toolCall.id);
          timestamp = Math.max(timestamp, result.timestamp);
        }
        const args = compactSnippet(JSON.stringify(toolCall.arguments ?? {}), 600);
        const status = result ? (result.isError ? 'error' : 'ok') : 'unrecorded';
        const outcome = result ? summarizeFlattenedResult(result) : '[no tool result recorded]';
        return `- ${toolCall.name}(${args}) => ${status}: ${outcome}`;
      });
      output.push({
        role: 'user',
        content: `[Prior tool exchange flattened across model handoff]\n${lines.join('\n')}`,
        timestamp,
      });
    }
  }
  return output;
}

const FOLDED: string = RUNTIME_FRAMES.foldedMediaPrefix;
// This lookup belongs to the live binary block. Never serialize a plugin object, a resolver
// or viewer metadata into the multimodal payload sent to the model.
const imageViewers = new WeakMap<ImageContent, string>();
export function rememberImageViewer(image: ImageContent, viewer: string | undefined) {
  if (viewer && typeof viewer === 'string' && viewer.length <= 256 && /^[A-Za-z][\w-]{0,63}(?: [^\[\]\x00-\x1f\x7f]+)?$/u.test(viewer)) {
    imageViewers.set(image, viewer);
  }
  return image;
}
const DRAWING_ID_RE = /drawing:[0-9a-f-]{36}/;
const VIDEO_STILL_RE = /^Still at [\d:]+ of video \d+ from event /;
function defaultImageViewer(label: unknown): string {
  const text = typeof label === 'object' && label !== null && (label as TextContent).type === 'text' ? (label as TextContent).text : '';
  const drawing = DRAWING_ID_RE.exec(text);
  if (drawing) return `view_drawing with id ${drawing[0]}`;
  if (VIDEO_STILL_RE.test(text)) return EVENT_MEDIA_VIEWER;
  return 'view_event_image';
}
/** The note left where an image was: which viewer tool brings it back without retaining raw base64. */
function foldedImage(image: ImageContent, label: unknown, imageViewer?: (label: string) => string | undefined, prefix = FOLDED): TextContent {
  if (!imageViewers.has(image) && imageViewer && typeof label === 'object' && label !== null && (label as TextContent).type === 'text') {
    rememberImageViewer(image, imageViewer((label as TextContent).text));
  }
  return { type: 'text', text: `${prefix} view it again with ${imageViewers.get(image) ?? defaultImageViewer(label)}]` };
}
/** The note left where media was: what it was and, when it came from an event, how to perceive it again. */
function foldedMedia(block: MediaContent, label: unknown, prefix = FOLDED): TextContent {
  const again = typeof label === 'object' && label !== null && (label as TextContent).type === 'text' && labelsEventMedia((label as TextContent).text);
  return { type: 'text', text: `${prefix} it was ${describeMedia(block)}${again ? `; ${EVENT_MEDIA_VIEWER} brings it back` : ''}]` };
}
function withoutBinaryBytes<T>(content: T[]): T[] {
  if (!content.some(block => isMedia(block) || isImageBlock(block))) return content;
  return content.map((block, index, blocks) => {
    if (isMedia(block)) return foldedMedia(block, blocks[index - 1]) as T;
    if (isImageBlock(block)) return foldedImage(block, blocks[index - 1]) as T;
    return block;
  });
}
/**
 * Only persist visible messages; thinking blocks, tool-private details, and raw binary bytes (images, audio, video, PDF)
 * are never written to append-only `context_records` (ADR-0029). Each image or media block is stored as the folded note
 * naming the viewer tool that retrieves it; live in-flight images needed across a mid-thought preemption/restart are held
 * transiently on the single `working_context` row via `PendingImageRef`.
 */
export function persistableMessage(message: AgentMessage): AgentMessage {
  message = withoutLinkReasons(message);
  if (message.role === 'assistant') return { ...message, content: message.content.filter(block => block.type !== 'thinking') };
  if (message.role === 'toolResult') return { ...message, details: undefined, content: withoutBinaryBytes(message.content) };
  if (message.role === 'observation') { const content = withoutBinaryBytes(message.content); return content === message.content ? message : { ...message, content }; }
  if (message.role === 'user' && Array.isArray(message.content)) { const content = withoutBinaryBytes(message.content); return content === message.content ? message : { ...message, content }; }
  return message;
}
/** Transient pointer to an in-flight inline image held on the single `working_context` row until the thought ends. */
export interface PendingImageRef { msg: number; block: number; mimeType: string; data: string }
/** Extract still-live inline images from a working context, preferring newest blocks when bounded by `maxTotalBytes`. */
export function extractPendingImages(messages: readonly AgentMessage[], maxTotalBytes: number): PendingImageRef[] {
  const refs: PendingImageRef[] = [];
  let totalBytes = 0;
  for (let msg = 0; msg < messages.length; msg++) {
    const message = messages[msg]!;
    if ((message.role !== 'observation' && message.role !== 'toolResult' && message.role !== 'user') || !Array.isArray(message.content)) continue;
    for (let block = 0; block < message.content.length; block++) {
      const item = message.content[block];
      if (!isImageBlock(item) || !item.data.length) continue;
      refs.push({ msg, block, mimeType: item.mimeType, data: item.data });
      totalBytes += item.data.length;
    }
  }
  if (totalBytes <= maxTotalBytes) return refs;
  const kept: PendingImageRef[] = [];
  let used = 0;
  for (let i = refs.length - 1; i >= 0; i--) {
    const ref = refs[i]!;
    if (used + ref.data.length > maxTotalBytes) continue;
    kept.push(ref);
    used += ref.data.length;
  }
  return kept.reverse();
}
/** Rehydrate transient in-flight images onto archived messages while leaving legacy inline-image records intact. */
export function rehydratePendingImages(messages: AgentMessage[], pendingImages?: readonly PendingImageRef[]): AgentMessage[] {
  if (!pendingImages?.length) return messages;
  const result = messages.slice();
  const cloned = new Set<number>();
  for (const ref of pendingImages) {
    if (!Number.isInteger(ref.msg) || !Number.isInteger(ref.block) || ref.msg < 0 || ref.msg >= result.length) continue;
    const current = result[ref.msg]!;
    if (!Array.isArray(current.content) || ref.block < 0 || ref.block >= current.content.length) continue;
    const slot = current.content[ref.block];
    // Only rehydrate slots persisted as folded placeholders; legacy inline-image rows stay untouched.
    if (!slot || typeof slot !== 'object' || slot.type !== 'text' || !slot.text.startsWith(FOLDED)) continue;
    if (!cloned.has(ref.msg)) {
      result[ref.msg] = { ...current, content: current.content.slice() } as AgentMessage;
      cloned.add(ref.msg);
    }
    const viewer = / view it again with ([^\]]+)\]$/.exec(slot.text)?.[1];
    (result[ref.msg]!.content as unknown[])[ref.block] = rememberImageViewer({ type: 'image', mimeType: ref.mimeType, data: ref.data }, viewer);
  }
  return result;
}
export function contextRecordId(message: AgentMessage): string { return `ctx:${hash(persistableMessage(message))}`; }
/** Replace every result of one tool with a pointer to its archived original, keeping the first line as a label. */
export function foldToolResults(messages: AgentMessage[], toolName: string): { messages: AgentMessage[]; changed: number } {
  let changed = 0;
  const folded = messages.map(message => {
    if (message.role !== 'toolResult' || message.toolName !== toolName) return message;
    const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
    if (text.startsWith(FOLDED)) return message;
    changed++;
    return { ...message, content: [{ type: 'text' as const, text: `${FOLDED} read it again with ${toolName}, or read_context ${contextRecordId(message)} for this exact result]\n${text.split('\n', 1)[0]}` }] };
  });
  return { messages: folded, changed };
}
/** What opens every observation. A reply holding it has gone on to write an observation of its own. */
export const OBSERVATION_PREFIX = 'New environment observations';
/** How much of a reply that called no tool stays as a note to herself. */
export const REPLY_NOTE_CHARS = 400;
const programText = new RegExp(`${OBSERVATION_PREFIX} \\(|</?runtime_data>`);
/** Normalize a silent self-note so repeated boilerplate drops regardless of minor punctuation or casing drift. */
function normalizeSilentNote(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[。！!？?.,…~～]+$/u, '');
}
// Only discard a whole closing formula. A note can start with one and still contain a decision (ADR-0024).
function isClosingFormula(text: string): boolean {
  return /^testing (?:silent|finished|done|restraint|complete)(?:; nothing needs to be sent)?$/.test(text)
    || /^no tools? (?:needed|calls?)(?:[,.;] ending (?:the )?thought)?$/.test(text)
    || /^(?:end(?:ing)? (?:the )?thought|thought ended)$/.test(text)
    || /^i(?:'ve| have) marked (?:the|this) message as read(?: and will stay quiet)?$/.test(text);
}
/**
 * What stays of a reply that called no tool: her words, as a note to herself (ADR-0024). Nothing stays of a reply that
 * said nothing, ran to the output limit, wrote meta-protocol boilerplate, or wrote what only the program writes; those
 * are how a reply runs away.
 */
function replyNote(message: AssistantMessage): TextContent | undefined {
  if (message.stopReason === 'length') return;
  const blocks = message.content.filter((block): block is TextContent => block.type === 'text');
  const text = blocks.map(block => block.text).join('').trim();
  if (!text || programText.test(text)) return;
  const note = [...text].slice(0, REPLY_NOTE_CHARS).join('');
  return blocks.length === 1 && blocks[0]!.text === note ? blocks[0]! : { type: 'text', text: note };
}
/**
 * Keep of a reply what it did, or what she noted when it did nothing (ADR-0024). A reply that called tools keeps only
 * its calls, whose results follow it; its text and thoughts leave. A reply that called none keeps its text on first
 * appearance; repeated copies of an already-kept silent note leave at the tail so verbatim boilerplate cannot accumulate
 * without disturbing earlier cached turns.
 */
export function foldReplies(messages: AgentMessage[]): { messages: AgentMessage[]; changed: number } {
  let changed = 0;
  const seenSilentNotes = new Set<string>();
  const folded = messages.flatMap((original): AgentMessage[] => {
    const message = withoutLinkReasons(original);
    if (message.role !== 'assistant') {
      if (message !== original) changed++;
      return [message];
    }
    const calls = message.content.filter(block => block.type === 'toolCall');
    if (calls.length) {
      if (message === original && calls.length === message.content.length) return [message];
      changed++;
      return [{ ...message, content: calls }];
    }
    const note = replyNote(message);
    if (!note) {
      changed++;
      return [];
    }
    const normalized = normalizeSilentNote(note.text);
    if (isClosingFormula(normalized) || seenSilentNotes.has(normalized)) {
      changed++;
      return [];
    }
    seenSilentNotes.add(normalized);
    if (message.content.length === 1 && message.content[0] === note) return [message];
    changed++;
    return [{ ...message, content: [note] }];
  });
  return { messages: folded, changed };
}
/** Whether a provider-emitted tool name is non-empty and safe to replay to LLM APIs. */
export function isValidToolName(name: unknown): name is string {
  return typeof name === 'string' && name.trim().length > 0;
}
/**
 * Remove malformed tool calls with empty/blank names together with their paired tool results so provider glitches
 * (such as Gemini/LiteLLM emitting `function.name = ""`) never poison the working context or cause permanent 400
 * replay loops. Preserves valid tool calls in mixed replies and any visible text.
 */
export function stripInvalidToolCalls(messages: AgentMessage[]): { messages: AgentMessage[]; changed: number } {
  const invalidCallIds = new Set<string>();
  let hasInvalid = false;
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'toolCall' && !isValidToolName(block.name)) {
          hasInvalid = true;
          if (block.id) invalidCallIds.add(block.id);
        }
      }
    } else if (message.role === 'toolResult' && !isValidToolName(message.toolName)) {
      hasInvalid = true;
    }
  }
  if (!hasInvalid) return { messages, changed: 0 };
  let changed = 0;
  const cleaned = messages.flatMap((message): AgentMessage[] => {
    if (message.role === 'toolResult') {
      if (!isValidToolName(message.toolName) || (message.toolCallId && invalidCallIds.has(message.toolCallId))) {
        changed++;
        return [];
      }
      return [message];
    }
    if (message.role === 'assistant') {
      if (!message.content.some(block => block.type === 'toolCall' && !isValidToolName(block.name))) {
        return [message];
      }
      changed++;
      const kept = message.content.filter(block => !(block.type === 'toolCall' && !isValidToolName(block.name)));
      const hasValidToolCall = kept.some(block => block.type === 'toolCall');
      const hasVisibleText = kept.some(block => block.type === 'text' && block.text.trim().length > 0);
      if (!hasValidToolCall && !hasVisibleText) return [];
      const stopReason = !hasValidToolCall && message.stopReason === 'toolUse' ? 'stop' : message.stopReason;
      return [{ ...message, content: kept, stopReason }];
    }
    return [message];
  });
  return { messages: cleaned, changed };
}
/**
 * Drop calls that did nothing from a finished thought before they can teach the model to repeat them (ADR-0024): no-op
 * and repeated calls, and the lookups of a thought that did nothing else. Removes each flagged call with its paired
 * result so assistant/toolResult pairing stays intact; what a reply said beside a dropped call leaves with it.
 */
export function foldNoopCalls(messages: AgentMessage[], noopCallIds: ReadonlySet<string>): { messages: AgentMessage[]; changed: number } {
  if (!noopCallIds.size) return { messages, changed: 0 };
  let changed = 0;
  const folded = messages.flatMap((message): AgentMessage[] => {
    if (message.role === 'toolResult') {
      if (!noopCallIds.has(message.toolCallId)) return [message];
      changed++;
      return [];
    }
    if (message.role === 'assistant') {
      if (!message.content.some(block => block.type === 'toolCall' && noopCallIds.has(block.id))) return [message];
      const kept = message.content.filter(block => block.type === 'toolCall' && !noopCallIds.has(block.id));
      changed++;
      return kept.length ? [{ ...message, content: kept }] : [];
    }
    return [message];
  });
  return { messages: folded, changed };
}
/** Total base64 bytes of inline images and media across a message list. */
export function inlineBinaryBytes(messages: readonly AgentMessage[]): number {
  let total = 0;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === 'image' || isMedia(block)) total += block.data.length;
    }
  }
  return total;
}

/** Total estimated token cost of inline images and media across a message list. */
export function inlineVisualTokens(messages: readonly AgentMessage[]): number {
  let total = 0;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === 'image') total += IMAGE_TOKENS;
      else if (isMedia(block)) total += mediaTokens(block);
    }
  }
  return total;
}

function hasInlineVisual(message: AgentMessage): boolean {
  return (message.role === 'observation' || message.role === 'toolResult' || message.role === 'user')
    && Array.isArray(message.content)
    && message.content.some(block => block.type === 'image' || isMedia(block));
}

/**
 * Replace every image in observations and tool results with a note; the label before each names its event and index, or the face it shows.
 * Audio, video and documents go the same way (ADR-0029): their note says what they were, as the label before it says where they came from.
 */
export function foldImages(
  messages: AgentMessage[],
  imageViewer: (label: string) => string | undefined = () => undefined,
  prefix = FOLDED,
): { messages: AgentMessage[]; changed: number; media: number } {
  let changed = 0; let media = 0;
  const folded = messages.map(message => {
    if (!hasInlineVisual(message)) return message;
    return { ...message, content: (message.content as any[]).map((block, index, blocks) => {
      if (isMedia(block)) { media++; return foldedMedia(block, blocks[index - 1], prefix); }
      if (block.type !== 'image') return block;
      changed++;
      return foldedImage(block, blocks[index - 1], imageViewer, prefix);
    }) };
  });
  return { messages: folded as AgentMessage[], changed, media };
}

/**
 * Fold earlier inline images/media strictly before `latestObservation` so steered turns and repeated photo preemptions
 * cannot accumulate unbounded visual payloads and force unnecessary compaction or dropped summaries:
 * 1. Messages before the last completed assistant turn have already been seen by the model and are folded immediately.
 * 2. If total inline visual tokens or binary bytes still exceed budget, oldest messages before `latestObservation` are
 *    folded first while always preserving `latestObservation` (and keeping a recent single preempted image within budget, ADR-0002).
 */
export function foldEarlierImages(
  messages: AgentMessage[],
  options: {
    latestObservation: number;
    maxVisualTokens: number;
    maxBinaryBytes: number;
    imageViewer?: (label: string) => string | undefined;
  },
): { messages: AgentMessage[]; changed: number; media: number } {
  const { latestObservation, maxVisualTokens, maxBinaryBytes, imageViewer } = options;
  if (latestObservation <= 0) return { messages, changed: 0, media: 0 };
  const result = messages.slice();
  let changed = 0;
  let media = 0;

  const foldAt = (index: number) => {
    const target = result[index]!;
    if (!hasInlineVisual(target)) return false;
    const folded = foldImages([target], imageViewer);
    if (!folded.changed && !folded.media) return false;
    result[index] = folded.messages[0]!;
    changed += folded.changed;
    media += folded.media;
    return true;
  };

  // Pass 1: fold images/media from turns already answered by an assistant before the newest observation.
  let lastAssistant = -1;
  for (let i = latestObservation - 1; i >= 0; i--) {
    if (result[i]?.role === 'assistant') { lastAssistant = i; break; }
  }
  for (let i = 0; i < lastAssistant; i++) {
    foldAt(i);
  }

  // Pass 2: if remaining inline visual payload still exceeds visual budget, fold oldest earlier messages before latestObservation.
  let visualTokens = inlineVisualTokens(result);
  let binaryBytes = inlineBinaryBytes(result);
  for (let i = Math.max(0, lastAssistant); i < latestObservation && (visualTokens > maxVisualTokens || binaryBytes > maxBinaryBytes); i++) {
    if (!hasInlineVisual(result[i]!)) continue;
    const beforeTok = inlineVisualTokens([result[i]!]);
    const beforeBytes = inlineBinaryBytes([result[i]!]);
    if (foldAt(i)) {
      visualTokens -= beforeTok;
      binaryBytes -= beforeBytes;
    }
  }

  return changed || media ? { messages: result, changed, media } : { messages, changed: 0, media: 0 };
}
export interface ContextCheckpoint {
  identity: string;
  generation: number;
  messages: AgentMessage[];
  sources: string[];
  /** Synthetic inputs awaiting their first accepted decision, indexed in messages before any handoff. */
  pendingInputs?: number[];
  anchor?: TokenAnchor;
  /** Stable session ID for provider prompt-cache affinity; rotated on reset or cross-model handoff. */
  sessionId?: string;
  /** Model route that produced this checkpoint, used to detect cross-model Working Context handoffs. */
  route?: string;
}

export type StoredContext = Omit<ContextCheckpoint, 'messages'> & {
  messageIds: string[];
  pendingImages?: PendingImageRef[];
};

/** Restore 0.5.0 checkpoints from their local records, never the provider payload.
 * Rehydrate images before expanding the prefix: their indexes refer to the saved window.
 * The next successful save writes only ordinary messages. */
export function restoreContext(saved: StoredContext, read: (id: string) => AgentMessage | undefined): ContextCheckpoint | undefined {
  const { messageIds, pendingImages, native, ...checkpoint } = saved as StoredContext & {
    native?: { index: number; recordIds: string[] };
  };
  const records: AgentMessage[] = [];
  for (const id of messageIds) {
    const message = read(id);
    if (!message) return;
    records.push(message);
  }
  const messages = rehydratePendingImages(records, pendingImages);
  if (!native) return { ...checkpoint, messages };

  const { index, recordIds } = native;
  const marker = messages[index];
  if (!Number.isInteger(index) || marker?.role !== 'user' || !Array.isArray(recordIds) || !recordIds.length) {
    throw new Error('Invalid archived working context.');
  }
  const history = recordIds.map(id => {
    const message = read(id);
    if (!message) throw new Error('Missing record from the archived working context.');
    return message;
  });
  // Flatten each exchange on its own: tool call IDs can repeat across turns.
  const restored = exchangeBlocks(history).flatMap(block => portableMessages(block, { flattenToolCalls: true }));
  if ('summarySources' in marker || 'omittedPreviewIds' in marker || checkpoint.pendingInputs?.includes(index)) {
    restored.push({ ...marker, content: `Earlier records: ${recordIds.slice(-8).join(', ')}` });
  }
  const pendingInputs = checkpoint.pendingInputs?.map(i => i < index ? i : i + restored.length - 1);
  return {
    ...checkpoint, pendingInputs, anchor: undefined, sessionId: undefined,
    messages: [...messages.slice(0, index), ...restored, ...messages.slice(index + 1)],
  };
}

/** An assistant call and all its results form one indivisible block. */
export function exchangeBlocks(messages: AgentMessage[]): AgentMessage[][] {
  const blocks: AgentMessage[][] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'toolResult') {
      const previous = blocks.at(-1);
      if (previous?.[0]?.role !== 'assistant') throw new Error('A tool result is missing its corresponding model action.');
      previous.push(message);
    } else blocks.push([message]);
  }
  return blocks;
}
/** Unload deferred tools no longer referenced by the retained exchanges (ADR-0023). */
export function pruneSystemTools(
  system: SystemMessage,
  kept: readonly AgentMessage[],
  deferredNames: ReadonlySet<string>,
): { system: SystemMessage; unloaded: string[] } {
  if (!system.toolsAdded?.length || !deferredNames.size) return { system, unloaded: [] };
  const activeInKept = new Set<string>();
  for (const message of kept) {
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'toolCall') activeInKept.add(block.name);
      }
    } else if (message.role === 'toolResult') {
      activeInKept.add(message.toolName);
      if (message.toolName === 'find_tools' && !message.isError) {
        const block = message.content[0];
        if (block?.type === 'text') {
          try {
            const parsed = JSON.parse(block.text) as { tools?: { name?: unknown; status?: unknown }[] };
            if (Array.isArray(parsed.tools)) {
              for (const item of parsed.tools) {
                if (item?.status === 'loaded' && typeof item.name === 'string') activeInKept.add(item.name);
              }
            }
          } catch {}
        }
      }
    }
  }
  const unloaded: string[] = [];
  const nextTools = system.toolsAdded.filter(tool => {
    if (!deferredNames.has(tool.name)) return true;
    if (!activeInKept.has(tool.name)) {
      unloaded.push(tool.name);
      return false;
    }
    return true;
  });
  if (!unloaded.length) return { system, unloaded };
  return { system: { ...system, toolsAdded: nextTools }, unloaded };
}

export function compactionSplit(
  messages: AgentMessage[], recentTokens: number, inputBudget: number, summaryTokens: number, reviewing = false,
  replacement?: {
    supersedes: (message: AgentMessage) => boolean;
    /** Earliest unpresented lookup. A newer observation may have arrived after it. */
    pending?: AgentMessage;
    snapshot: (tail: AgentMessage[], available: number) => AgentMessage;
  },
): { system: SystemMessage; pinned: AgentMessage[]; removed: AgentMessage[]; kept: AgentMessage[] } {
  const system = getCurrentSystemMessage(messages)!;
  // A review has one permanent prompt rather than new observations that advance the protected tail.
  const pinned = reviewing ? messages.filter(message => message.role === 'observation') : [];
  const blocks = exchangeBlocks(reviewing ? messages.filter(message => message.role !== 'observation') : messages);
  const latestObservation = blocks.findLastIndex(block => block[0]?.role === 'observation');
  const room = inputBudget - estimatedContextTokens([system, ...pinned]) - summaryTokens;
  // Keep the original prefix for archiving and summarization. Only charge the tail for what will survive.
  const body = replacement ? blocks.map(block => replacement.supersedes(block[0]!) ? [] : block) : blocks;
  const lastExchange = body.findLastIndex(block => block.length > 0);
  const pending = replacement?.pending;
  const firstPending = pending ? body.findIndex(block => block.includes(pending)) : -1;
  const latestRequired = firstPending >= 0 ? firstPending : replacement ? lastExchange : blocks.length - 2;
  const protectedStart = Math.max(0, latestObservation < 0 ? latestRequired : Math.min(latestObservation, latestRequired));
  let start = protectedStart;
  const cost = (block: AgentMessage[]) => block.reduce((sum, message) => sum + messageTokens(message), 0);
  let tokens = body.slice(start).reduce((sum, block) => sum + cost(block), 0);
  const rebuild = () => {
    const kept = body.slice(start).flat();
    const snapshot = replacement?.snapshot([...pinned, ...kept], room - tokens);
    if (snapshot) kept.push(snapshot);
    return { kept, total: tokens + (snapshot ? messageTokens(snapshot) : 0) };
  };
  let tail = rebuild();
  const target = Math.min(room, recentTokens) - (tail.total - tokens);
  while (start > 0 && tokens < target) tokens += cost(body[--start]!);
  if (start < protectedStart) tail = rebuild();
  while (start < protectedStart && tail.total > room) {
    tokens -= cost(body[start++]!);
    tail = rebuild();
  }
  if (tail.total > room) throw new Error('Required state, the latest observation, or complete tool exchanges exceed the context budget; reduce the batch size or organize pending items.');
  return { system, pinned, removed: blocks.slice(0, start).flat(), kept: tail.kept };
}

/** Prune only old, large results when called under pressure; retain IDs, outcome metadata and paired calls. */
export function pruneToolResults(messages: AgentMessage[], recentTokens: number): { messages: AgentMessage[]; changed: number } {
  let tokens = 0; let boundary = messages.length;
  while (boundary > 0 && tokens < recentTokens) tokens += messageTokens(messages[--boundary]!);
  let changed = 0;
  const lastAssistant = messages.findLastIndex(message => message.role === 'assistant');
  const last = messages[lastAssistant];
  const latestObservation = messages.findLastIndex(message => message.role === 'observation');
  // A call is pending only in the current turn. A thought that ended on a call (its silent last reply folded, ADR-0024) is history.
  const pendingCall = lastAssistant > latestObservation && last?.role === 'assistant' && last.content.some(block => block.type === 'toolCall') ? lastAssistant : -1;
  const pruned = messages.map((message, index) => {
    const oversizedBoundary = index === boundary && index < latestObservation;
    if (index >= boundary && !oversizedBoundary || pendingCall >= 0 && index >= pendingCall || message.role !== 'toolResult' || messageTokens(message) < 1000) return message;
    const id = contextRecordId(message);
    const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
    if (text.includes('[Old tool result pruned;')) return message;
    changed++;
    const preview = recallPreview(message, id);
    if (preview) return { ...message, content: [{ type: 'text' as const, text: preview }] };
    const metadata = text.match(/(?:sourceId|actionId|outcome|status|reused|truncated)[^\n]{0,250}/g)?.slice(-8).join('\n') ?? '';
    return { ...message, content: [{ type: 'text' as const, text: `${text.slice(0, 500)}\n[Old tool result pruned; use read_context to read the full result ${id}]\n${metadata}\n${text.slice(-500)}` }] };
  });
  return { messages: pruned, changed };
}
