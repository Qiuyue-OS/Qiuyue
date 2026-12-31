import { requireIndependentKey } from './subscription.js';
import type { RecallRerankConfig, RerankThinkingFormat } from './config.js';
import type { CredentialReader } from './credentials.js';
import type { Memory } from './domain.js';
import { tokenizeSearchTerms } from './store/memory.js';
import { loadPromptTemplate } from './prompts/registry.js';
import { DEFAULT_TIME_ZONE } from './record-format.js';

const environmentCredential: CredentialReader = name => process.env[name];

const KIND_CHAR: Record<string, string> = {
  experience: 'E',
  note: 'N',
  understanding: 'U',
  impression: 'I',
};

/** Strip any unpaired UTF-16 surrogates so strict JSON APIs never reject truncated emoji or stylized Unicode text. */
export function sanitizeUnicode(text: string): string {
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

/** Code-point truncation that never splits a UTF-16 surrogate pair (e.g. emoji or stylized Unicode nicknames). */
export function safeSlice(text: string, maxCodePoints: number): string {
  const chars = [...text];
  return sanitizeUnicode(chars.length <= maxCodePoints ? text : chars.slice(0, maxCodePoints).join(''));
}

/** Extract a clean excerpt around the first matching 2+ character query token, or from the start of content. */
export function snippetAround(content: string, query: string, maxChars = 160): string {
  const clean = content.replace(/\s+/g, ' ').trim();
  const terms = tokenizeSearchTerms(query).map(item => item.term).filter(term => [...term].length >= 2);
  const lower = clean.toLowerCase();
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0) {
      const prefix = [...clean.slice(0, idx)];
      const startCodePoints = Math.max(0, prefix.length - 35);
      const chars = [...clean];
      const endCodePoints = Math.min(chars.length, startCodePoints + maxChars);
      const body = sanitizeUnicode(chars.slice(startCodePoints, endCodePoints).join(''));
      return `${startCodePoints > 0 ? '…' : ''}${body}${endCodePoints < chars.length ? '…' : ''}`;
    }
  }
  const chars = [...clean];
  return chars.length > maxChars ? `${sanitizeUnicode(chars.slice(0, maxChars).join(''))}…` : sanitizeUnicode(clean);
}

export interface RerankCandidate {
  memory: Memory;
  people: string[];
  snippet: string;
  similarity?: number;
  source: 'vector' | 'lexical' | 'both';
}

export interface RerankRequest {
  chatContext: string;
  suppliedPeople: string[];
  candidates: RerankCandidate[];
  limit: number;
  now?: number;
  timeZone?: string;
}

export interface RerankResult {
  selectedIds: string[];
  latencyMs: number;
  inputTokens?: number;
  cachedTokens?: number;
}

export interface DescribeItem {
  id: string;
  kind: string;
  people: string[];
  title: string;
  content: string;
}

/** Stage-2 semantic reranker and optional background recall-description generator. */
export interface RecallReranker {
  readonly model: string;
  select(request: RerankRequest, signal?: AbortSignal): Promise<RerankResult>;
  describe?(items: DescribeItem[], signal?: AbortSignal): Promise<Record<string, string>>;
}

const RERANK_SYSTEM_PROMPT = loadPromptTemplate('auxiliary/recall-rerank.md').trim();
const DESCRIBE_SYSTEM_PROMPT = loadPromptTemplate('auxiliary/memory-describe.md').trim();

class InvalidSelection extends Error {}

/** Provider replies, JSON parser errors and transport messages can all quote private input. */
export function rerankErrorMessage(error: unknown) {
  if (error instanceof InvalidSelection) return error.message;
  if (error instanceof Error && error.name === 'TimeoutError') return 'TimeoutError';
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
    ? `The rerank request failed: HTTP ${status}.` : 'The rerank request failed.';
}

function formatMonthDay(ms: number, timeZone = DEFAULT_TIME_ZONE): string {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', { timeZone, month: '2-digit', day: '2-digit' })
        .formatToParts(ms)
        .map(part => [part.type, part.value]),
    );
    if (parts.month && parts.day) return `${parts.month}-${parts.day}`;
  } catch { /* fall through */ }
  return new Date(ms).toISOString().slice(5, 10);
}

function formatLocalDateTime(ms: number, timeZone = DEFAULT_TIME_ZONE): string {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', { timeZone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
        .formatToParts(ms)
        .map(part => [part.type, part.value]),
    );
    if (parts.month && parts.day && parts.hour && parts.minute) {
      return `${parts.month}-${parts.day} ${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}`;
    }
  } catch { /* fall through */ }
  return new Date(ms).toISOString().slice(5, 16).replace('T', ' ');
}

/**
 * Parse a JSON array (or fallback 8-hex tokens) strictly allowlisted against candidate IDs.
 * Returns undefined when the reply is not a selection at all: empty, or neither an array nor text naming a candidate.
 * Only an array, `[]` included, says that nothing is relevant.
 */
export function parseSelectedIds(raw: string, valid: ReadonlyMap<string, string>, limit: number): string[] | undefined {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  if (!cleaned) return undefined;
  const pick = (items: Iterable<string>) => {
    const out: string[] = [];
    for (const item of items) {
      const short = item.trim().replace(/^m:/, '').slice(0, 8).toLowerCase();
      const full = valid.get(short);
      if (full && !out.includes(full)) out.push(full);
      if (out.length >= limit) break;
    }
    return out;
  };
  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) return pick(parsed.map(item => String(item)));
  } catch { /* fallback below */ }
  const named = pick(cleaned.match(/\b[0-9a-f]{8}\b/gi) ?? []);
  return named.length ? named : undefined;
}

/** Parse a JSON object mapping short 8-hex IDs to clean single-line recall descriptions, with per-line fallback when one entry breaks JSON quoting. */
export function parseDescriptionMap(raw: string, valid: ReadonlyMap<string, string>): Record<string, string> {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const out: Record<string, string> = {};
  const record = (rawKey: string, rawVal: string) => {
    const full = valid.get(rawKey.trim().replace(/^m:/, '').slice(0, 8).toLowerCase());
    if (!full) return;
    const desc = safeSlice(rawVal.trim().replace(/[\r\n]+/g, ' '), 160);
    if (desc) out[full] = desc;
  };
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === 'string') record(key, value);
      }
      return out;
    }
  } catch { /* fallback below */ }
  for (const line of cleaned.split(/\r?\n/)) {
    const match = /^\s*"(?:m:)?([0-9a-f]{8})"\s*:\s*"(.+)"\s*,?\s*$/i.exec(line);
    if (!match) continue;
    const [, id8, body] = match;
    try {
      record(id8!, JSON.parse(`"${body}"`) as string);
    } catch {
      record(id8!, body!.replace(/\\"/g, '"'));
    }
  }
  return out;
}

/** OpenAI-compatible fast chat model client for Stage-2 recall reranking and background description backfill. */
export class ChatRerankClient implements RecallReranker {
  private readonly thinkingFormat: RerankThinkingFormat;

  constructor(
    private readonly config: RecallRerankConfig,
    private readonly request: typeof fetch = fetch,
    private readonly credential: CredentialReader = environmentCredential,
  ) {
    requireIndependentKey(config.apiKeyEnv, 'recall reranking');
    this.thinkingFormat = config.thinkingFormat
      ?? (new URL(config.baseUrl).hostname === 'api.deepseek.com' ? 'thinking' : 'enable_thinking');
  }

  get model() { return this.config.model; }

  private async postChat(
    system: string,
    user: string,
    maxTokens: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ content: string; inputTokens?: number; cachedTokens?: number }> {
    const key = this.credential(this.config.apiKeyEnv);
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: [
        { role: 'system', content: sanitizeUnicode(system) },
        { role: 'user', content: sanitizeUnicode(user) },
      ],
      max_tokens: maxTokens,
      temperature: this.config.temperature ?? 0,
    };
    if (this.config.allowed_openai_params?.length) body.allowed_openai_params = this.config.allowed_openai_params;
    if (this.config.disableThinking) {
      // Some endpoints expect thinking: { type: "disabled" } rather than enable_thinking: false.
      if (this.thinkingFormat === 'thinking') body.thinking = { type: 'disabled' };
      else body.enable_thinking = false;
    }
    const response = await this.request(`${this.config.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) {
      throw Object.assign(new Error(`The rerank request failed: HTTP ${response.status}.`), { status: response.status });
    }
    const payload = await response.json() as {
      choices?: { message?: { content?: unknown } }[];
      usage?: {
        prompt_tokens?: unknown;
        prompt_tokens_details?: { cached_tokens?: unknown };
        prompt_cache_hit_tokens?: unknown;
        cache_read_input_tokens?: unknown;
      };
    } | null;
    const content = typeof payload?.choices?.[0]?.message?.content === 'string' ? payload.choices[0].message.content : '';
    const usage = payload?.usage;
    const inputTokens = typeof usage?.prompt_tokens === 'number' ? usage.prompt_tokens : undefined;
    const cachedRaw = usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? usage?.cache_read_input_tokens;
    const cachedTokens = typeof cachedRaw === 'number' ? cachedRaw : undefined;
    return { content, ...(inputTokens === undefined ? {} : { inputTokens }), ...(cachedTokens === undefined ? {} : { cachedTokens }) };
  }

  async select(req: RerankRequest, signal?: AbortSignal): Promise<RerankResult> {
    if (!req.candidates.length || req.limit <= 0) return { selectedIds: [], latencyMs: 0 };
    const started = performance.now();
    const valid = new Map<string, string>();
    const candidateLines = req.candidates.map(candidate => {
      const { memory } = candidate;
      const id8 = memory.id.slice(2, 10).toLowerCase();
      valid.set(id8, memory.id);
      const kindChar = memory.fictional ? 'F' : KIND_CHAR[memory.kind] ?? '?';
      const date = formatMonthDay(memory.createdAt, req.timeZone);
      const people = candidate.people.slice(0, 4).join(',');
      const scoreTag = candidate.similarity !== undefined
        ? (candidate.source === 'both' ? `vec=${candidate.similarity.toFixed(2)}+lex` : `vec=${candidate.similarity.toFixed(2)}`)
        : 'lex';
      const title = safeSlice(memory.title.replace(/[\r\n]+/g, ' '), 60);
      const desc = memory.description ? `\n  Cue: ${safeSlice(memory.description.replace(/[\r\n]+/g, ' '), 140)}` : '';
      const snippet = safeSlice(candidate.snippet.replace(/[\r\n]+/g, ' '), 180);
      return `- ${id8}|${kindChar}|${date}|${people}|${scoreTag}\n  Title: ${title}${desc}\n  Snippet: ${snippet}`;
    });
    const nowLine = `Current time: ${formatLocalDateTime(req.now ?? Date.now(), req.timeZone)}\n`;
    const suppliedNote = req.suppliedPeople.length
      ? `Speaker impressions already in view (do not re-select): ${req.suppliedPeople.join(', ')}\n`
      : '';
    const userPrompt = `${nowLine}Select at most ${req.limit} memories.\n${suppliedNote}=== Chat Context ===\n${req.chatContext}\n\n=== Candidate Memories (${candidateLines.length}) ===\n${candidateLines.join('\n')}`;
    const { content, inputTokens, cachedTokens } = await this.postChat(RERANK_SYSTEM_PROMPT, userPrompt, this.config.maxTokens ?? 200, this.config.timeoutMs, signal);
    const selectedIds = parseSelectedIds(content, valid, req.limit);
    // An empty or unreadable reply (reasoning that used up the output, a refusal, prose) is a failed call, not "nothing relevant".
    if (!selectedIds) throw new InvalidSelection(`The rerank reply was not a selection: ${content.trim() ? 'invalid format' : 'empty content'}.`);
    return {
      selectedIds,
      latencyMs: Math.round(performance.now() - started),
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(cachedTokens === undefined ? {} : { cachedTokens }),
    };
  }

  async describe(items: DescribeItem[], signal?: AbortSignal): Promise<Record<string, string>> {
    if (!items.length) return {};
    const valid = new Map<string, string>();
    const blocks = items.map(item => {
      const id8 = item.id.slice(2, 10).toLowerCase();
      valid.set(id8, item.id);
      const people = item.people.slice(0, 6).join(', ') || 'none';
      const title = safeSlice(item.title.replace(/[\r\n]+/g, ' '), 80);
      const body = safeSlice(item.content.replace(/\s+/g, ' ').trim(), 1200);
      return `[${id8}] kind:${item.kind} people:${people} title:${title}\ncontent:${body}`;
    });
    const timeoutMs = this.config.descriptionTimeoutMs ?? Math.max(this.config.timeoutMs * 5, 15_000);
    const { content } = await this.postChat(DESCRIBE_SYSTEM_PROMPT, blocks.join('\n---\n'), this.config.descriptionMaxTokens ?? 1800, timeoutMs, signal);
    return parseDescriptionMap(content, valid);
  }
}
