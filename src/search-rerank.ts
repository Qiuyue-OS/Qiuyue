import type { Config, SearchRerankApi } from './config.js';
import type { CredentialReader } from './credentials.js';
import type { Memory } from './domain.js';
import { safeSlice, sanitizeUnicode, snippetAround } from './recall-rerank.js';
import { recordDay } from './record-format.js';

const kindsZh: Record<Memory['kind'], string> = {
  experience: '经历', note: '我的日记', fiction: '虚构', understanding: '理解',
  impression: '人物印象', habit: '个人习惯', practice: '惯例',
};
const kindsEn: Record<Memory['kind'], string> = {
  experience: 'experience', note: 'diary note', fiction: 'fiction', understanding: 'understanding',
  impression: 'impression', habit: 'personal habit', practice: 'practice',
};

/** Only locally constructed messages may be written to the recall trace. */
export class SearchRerankError extends Error {}

interface SearchCandidate { memory: Memory & { matchedLine?: string }; people: string[] }
export type SearchReranker = (query: string, candidates: SearchCandidate[], signal: AbortSignal) => Promise<number[]>;

/** Only a permutation of the input can change local search results. Scores are relative to this query. */
function orderOf(payload: unknown, count: number, api: SearchRerankApi): number[] {
  const results = api === 'dashscope'
    ? (payload as { output?: { results?: unknown } } | null)?.output?.results
    : (payload as { results?: unknown } | null)?.results;
  if (!Array.isArray(results) || results.length !== count || results.some(item =>
    !Number.isInteger(item?.index) || item.index < 0 || item.index >= count || !Number.isFinite(item.relevance_score)
  ) || new Set(results.map(item => item.index)).size !== count) {
    throw new SearchRerankError('Invalid search rerank response.');
  }
  return [...results]
    .sort((a, b) => b.relevance_score - a.relevance_score || a.index - b.index)
    .map(item => item.index);
}

/** Reorders fused deliberate-recall hits via a configured rerank endpoint. Never inherits the embedding provider's key. */
export function createSearchReranker(config: Config, credential: CredentialReader, request: typeof fetch = fetch): SearchReranker | undefined {
  const settings = config.embedding.searchRerank;
  if (!config.embedding.enabled || !settings?.enabled) return undefined;
  const zh = config.uiLanguage === 'zh';
  const kinds = zh ? kindsZh : kindsEn;
  const peopleSep = zh ? '、' : ', ';
  return async (query, candidates, signal) => {
    const key = credential(settings.apiKeyEnv);
    if (!key) throw new SearchRerankError('Missing search rerank credential.');
    const documents = candidates.map(({ memory, people }) => {
      const text = memory.content.length <= 600 ? memory.content : memory.matchedLine ?? snippetAround(memory.content, query, 600);
      return sanitizeUnicode([
        recordDay(memory.createdAt, config.timeZone), kinds[memory.fictional ? 'fiction' : memory.kind], safeSlice(people.join(peopleSep), 100),
        memory.title, memory.description, safeSlice(text, 600),
      ].filter(Boolean).join(' | '));
    });
    const day = recordDay(Date.now(), config.timeZone);
    const datedQuery = zh
      ? `今天是${day}。\n${safeSlice(query, 500)}`
      : `Today is ${day}.\n${safeSlice(query, 500)}`;
    const body = settings.api === 'dashscope'
      ? { model: settings.model, input: { query: datedQuery, documents }, parameters: { top_n: documents.length, return_documents: false } }
      : { model: settings.model, query: datedQuery, documents, top_n: documents.length, return_documents: false };
    const response = await request(settings.url, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(settings.timeoutMs)]),
    });
    if (!response.ok) throw new SearchRerankError(`Search rerank failed with HTTP ${response.status}.`);
    return orderOf(await response.json(), documents.length, settings.api);
  };
}
