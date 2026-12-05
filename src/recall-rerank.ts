import type { RecallRerankConfig } from './config.js';
import type { CredentialReader } from './credentials.js';
import type { Memory } from './domain.js';
import { tokenizeSearchTerms } from './store/memory.js';

const environmentCredential: CredentialReader = name => process.env[name];

const KIND_CHAR: Record<string, string> = {
  experience: 'E',
  note: 'N',
  fiction: 'F',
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

const RERANK_SYSTEM_PROMPT = `你是数字生命的「自发记忆候选精排过滤器」。
用户会给出当前聊天上下文（含最近几条前文与「当前消息」），以及 Stage-1 粗筛出的候选记忆（含 ID、类型、日期、人物、标题、可选召回线索与正文命中片段）。

任务：只挑选与「当前消息」**直接相关、能真实补充背景、共同往事、群梗/缩写含义、或聊到某人时的关键印象**的记忆 ID。

严格标准：
1. **宁缺毋滥，宁可返回 [] 也不要塞入无关记忆**：
   - 普通寒暄、哈哈/表情、单字附和、纯链接/bot提示、或仅因单字/谐音巧合命中的（如“老胡”撞“白胡椒/胡辣汤”、“鱼丸”撞“大肥鱼”），一律不选，直接返回 []。
   - 仅仅主题勉强沾边、但说的是完全不同的人或完全不同的事，不选。
2. **善用语境与线索**：结合前文、回复内容、人物称呼、外号、缩写以及正文命中片段判断；若聊到了当前未发言的人物，其相关人物印象（类型 I）可以选入。
3. **只输出纯 JSON 字符串数组**（如 ["a1b2c3d4"] 或 []），按相关性从高到低排序，最多不超过上限条数，不要输出解释或代码块标记。`;

const DESCRIBE_SYSTEM_PROMPT = `你是记忆索引线索生成助手。请为每条记忆写一句专门给「快速召回小模型」看的简短召回线索（description）。

要求：
1. 每条 40–90 字（不超过 120 字），单行、高信息密度，专门回答“聊到什么时应该想起这条记忆”。
2. 必须保留正文里的关键实体：具体人名/昵称/外号、作品/歌名/番名/地点/店名、缩写/黑话/群梗、具体事件/承诺/偏好。
3. 严禁编造原文没有的信息，不要写空泛套话（如“记录了一次有趣的聊天”）。
4. 只输出严格 JSON 对象：{"<id8>": "<description>", ...}，不要 markdown 代码块或额外说明。`;

function formatMonthDay(ms: number, timeZone = 'Asia/Shanghai'): string {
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

/** Parse a JSON array (or fallback 8-hex tokens) strictly allowlisted against candidate IDs. */
export function parseSelectedIds(raw: string, valid: ReadonlyMap<string, string>, limit: number): string[] {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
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
  return pick(cleaned.match(/\b[0-9a-f]{8}\b/gi) ?? []);
}

/** Parse a JSON object mapping short 8-hex IDs to clean single-line recall descriptions. */
export function parseDescriptionMap(raw: string, valid: ReadonlyMap<string, string>): Record<string, string> {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const out: Record<string, string> = {};
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        const full = valid.get(key.trim().replace(/^m:/, '').slice(0, 8).toLowerCase());
        if (full && typeof value === 'string') {
          const desc = safeSlice(value.trim().replace(/[\r\n]+/g, ' '), 160);
          if (desc) out[full] = desc;
        }
      }
    }
  } catch { /* return partial/empty */ }
  return out;
}

/** OpenAI-compatible fast chat model client for Stage-2 recall reranking and background description backfill. */
export class ChatRerankClient implements RecallReranker {
  constructor(
    private readonly config: RecallRerankConfig,
    private readonly request: typeof fetch = fetch,
    private readonly credential: CredentialReader = environmentCredential,
  ) {}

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
      temperature: 0,
      ...(this.config.disableThinking ? { enable_thinking: false } : {}),
    };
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
      const kindChar = KIND_CHAR[memory.kind] ?? '?';
      const date = formatMonthDay(memory.createdAt, req.timeZone);
      const people = candidate.people.slice(0, 4).join(',');
      const scoreTag = candidate.similarity !== undefined
        ? (candidate.source === 'both' ? `vec=${candidate.similarity.toFixed(2)}+lex` : `vec=${candidate.similarity.toFixed(2)}`)
        : 'lex';
      const title = safeSlice(memory.title.replace(/[\r\n]+/g, ' '), 60);
      const desc = memory.description ? `\n  线索: ${safeSlice(memory.description.replace(/[\r\n]+/g, ' '), 140)}` : '';
      const snippet = safeSlice(candidate.snippet.replace(/[\r\n]+/g, ' '), 180);
      return `- ${id8}|${kindChar}|${date}|${people}|${scoreTag}\n  标题: ${title}${desc}\n  片段: ${snippet}`;
    });
    const suppliedNote = req.suppliedPeople.length
      ? `已在视野中的发言人印象：${req.suppliedPeople.join('、')}（这些人的常驻印象已直接提供，无需重复选）\n`
      : '';
    const userPrompt = `最多挑选 ${req.limit} 条。\n${suppliedNote}=== 聊天上下文 ===\n${req.chatContext}\n\n=== 候选记忆 (${candidateLines.length}条) ===\n${candidateLines.join('\n')}`;
    const { content, inputTokens, cachedTokens } = await this.postChat(RERANK_SYSTEM_PROMPT, userPrompt, 200, this.config.timeoutMs, signal);
    return {
      selectedIds: parseSelectedIds(content, valid, req.limit),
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
      const people = item.people.slice(0, 6).join('、') || '无';
      const title = safeSlice(item.title.replace(/[\r\n]+/g, ' '), 80);
      const body = safeSlice(item.content.replace(/\s+/g, ' ').trim(), 1200);
      return `[${id8}] 类型:${item.kind} 人物:${people} 标题:${title}\n正文:${body}`;
    });
    const timeoutMs = Math.max(this.config.timeoutMs * 5, 15_000);
    const { content } = await this.postChat(DESCRIBE_SYSTEM_PROMPT, blocks.join('\n---\n'), 1800, timeoutMs, signal);
    return parseDescriptionMap(content, valid);
  }
}
