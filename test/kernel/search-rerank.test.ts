import assert from 'node:assert/strict';
import test from 'node:test';
import type { SearchRerankConfig } from '../../src/config.js';
import { SemanticRecall, type RecallReranker } from '../../src/recall.js';
import { createSearchReranker } from '../../src/search-rerank.js';
import { Store } from '../../src/store.js';
import { embeddingConfig, topics } from '../helpers/embedding-helpers.js';
import { event, fixture } from '../helpers/runtime.js';

const flatUrl = 'https://rerank.example/v1/rerank';
const nestedUrl = 'https://rerank.example/api/rerank';
const searchRerank: SearchRerankConfig = {
  enabled: true, api: 'flat', url: flatUrl, model: 'reranker-v1', apiKeyEnv: 'SEARCH_KEY', timeoutMs: 2000,
};
const config = (overrides: Partial<SearchRerankConfig> = {}) => embeddingConfig({ searchRerank: { ...searchRerank, ...overrides } });
const answerFlat = (indices: number[]) => Response.json({
  results: indices.map((index, rank) => ({ index, relevance_score: 1 / (rank + 1) })),
});
const answerNested = (indices: number[]) => Response.json({
  output: { results: indices.map((index, rank) => ({ index, relevance_score: 1 / (rank + 1) })) },
});
function seed(store: Store, title: string, importance: number) {
  return store.writeMemory({
    kind: 'experience', title, content: title + '练习夜曲，记录今天的进度。', importance,
    description: title + '的演奏', subjects: ['小林'], sources: [event(store, 'unrelated source ' + title).id],
  }, false);
}

test('flat search reranking reorders only fused deliberate results, preserving lines, sources and spontaneous selection', async () => {
  const store = new Store(':memory:');
  const a = seed(store, '甲', 9), b = seed(store, '乙', 4);
  seed(store, '丙', 1);
  const cfg = config();
  cfg.embedding.rerank = { ...cfg.embedding.rerank!, enabled: true, generateDescriptions: false };
  let chats = 0;
  const chat: RecallReranker = { model: 'test', async select() { chats++; return { selectedIds: [a.id], latencyMs: 1 }; } };
  const posts: { url: string; init: RequestInit }[] = [];
  const rerank = createSearchReranker(cfg, name => name === 'SEARCH_KEY' ? 'secret' : undefined, async (url, init) => {
    posts.push({ url: String(url), init: init! });
    return answerFlat([1, 0]);
  });
  const recall = new SemanticRecall(cfg, store, topics(), chat, undefined, rerank);
  const f = fixture(undefined, store, recall);
  try {
    recall.start();
    const asked = event(store, '今天夜曲练得怎么样？');
    await recall.idle();
    const spontaneous = await recall.recallWithRerank([asked], new Set(), []);
    assert.deepEqual(spontaneous.map(x => x.memory.id), [a.id]);
    assert.equal(posts.length, 0);
    const hits = await recall.search('夜曲', 2);
    assert.equal(chats, 1);
    assert.equal(posts.length, 1);
    const { url, init } = posts[0]!;
    assert.equal(url, flatUrl);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer secret');
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, 'reranker-v1');
    assert.equal(body.top_n, 2);
    assert.equal(body.return_documents, false);
    assert.match(body.query, /^Today is \d{4}-\d{2}-\d{2}\.\n夜曲$/);
    assert.equal(body.documents.length, 2);
    assert.ok(!JSON.stringify(body).includes(asked.text));
    for (const [index, memory] of hits.entries()) {
      const doc = body.documents[1 - index];
      assert.ok(doc.includes(' | experience | ') && doc.includes(memory.title) && doc.includes(memory.description!) && doc.includes(memory.content) && doc.includes('小林'));
      assert.ok(!doc.includes(memory.id) && !doc.includes(memory.sources[0]!));
      assert.equal(memory.matchedLine, memory.content);
      assert.deepEqual(memory.sources, store.memory(memory.id)!.sources);
    }
    assert.equal(new Set(hits.map(x => x.id)).size, 2);
    assert.equal(store.logs().filter(x => x.kind === 'search_reranked').length, 1);
    const logged = JSON.stringify(store.logs().filter(x => x.kind === 'search_reranked'));
    assert.match(logged, /"firstChanged":true/);
    assert.doesNotMatch(logged, /夜曲|secret|小林/);

    f.brain.thought.lifeOnly = false;
    f.brain.thought.generation = store.settings().generation;
    const tool = f.tools.current().find(t => t.name === 'recall')!;
    await tool.execute('id', { id: b.id }, undefined);
    await tool.execute('scope', { scope: 'global' }, undefined);
    await recall.search('夜曲', 1);
    await recall.search('不存在的短语', 8);
    assert.equal(posts.length, 1, 'direct reads and zero or one hit do not call the endpoint');
  } finally { await recall.stop(); store.close(); }
});

test('search reranking strips lone surrogates and truncates query and document text by code point', async () => {
  const store = new Store(':memory:');
  try {
    const memory = { ...seed(store, '甲', 1), title: 'a\udc00b', description: 'c\ud800d', content: '𝔯'.repeat(601) };
    const rerank = createSearchReranker(config(), () => 'secret', async (_, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.query.split('\n')[1], '𝔯'.repeat(500));
      assert.ok(body.documents[0].endsWith(` | ab | cd | ${'𝔯'.repeat(600)}`));
      return answerFlat([0]);
    })!;
    await rerank('𝔯'.repeat(501), [{ memory, people: [] }], new AbortController().signal);
  } finally { store.close(); }
});

test('nested search reranking keeps the request text in English regardless of uiLanguage', async () => {
  const store = new Store(':memory:');
  const a = store.writeMemory({
    kind: 'experience', title: '甲', content: '甲练习夜曲，记录今天的进度。', importance: 9,
    description: '甲的演奏', subjects: ['小林', '阿明'], sources: [event(store, 'unrelated source 甲').id],
  }, false);
  const b = seed(store, '乙', 4);
  const cfg = config({ api: 'nested', url: nestedUrl, model: 'nested-reranker' });
  cfg.uiLanguage = 'zh';
  const posts: { url: string; body: any }[] = [];
  const rerank = createSearchReranker(cfg, () => 'secret', async (url, init) => {
    posts.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return answerNested([1, 0]);
  });
  const recall = new SemanticRecall(cfg, store, topics(), undefined, undefined, rerank);
  try {
    const hits = await recall.search('夜曲', 2);
    assert.deepEqual(hits.map(x => x.id), [b.id, a.id]);
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.url, nestedUrl);
    assert.equal(posts[0]!.body.model, 'nested-reranker');
    assert.deepEqual(posts[0]!.body.parameters, { top_n: 2, return_documents: false });
    assert.match(posts[0]!.body.input.query, /^Today is \d{4}-\d{2}-\d{2}\.\n夜曲$/);
    assert.equal(posts[0]!.body.input.documents.length, 2);
    assert.ok(posts[0]!.body.input.documents.some((doc: string) => doc.includes(' | experience | 小林, 阿明 | ')));
  } finally { await recall.stop(); store.close(); }
});

test('search reranking is opt-in, rejects invalid permutations and missing keys, and falls back without pausing other retrieval', async () => {
  const store = new Store(':memory:');
  seed(store, '甲', 8); seed(store, '乙', 4);
  const cfg = config();
  assert.equal(createSearchReranker(embeddingConfig(), () => 'key'), undefined);
  assert.equal(createSearchReranker({ ...cfg, embedding: { ...cfg.embedding, enabled: false } }, () => 'key'), undefined);
  const replies = [
    answerFlat([1]), answerFlat([0, 0]), answerFlat([1, 2]), answerFlat([-1, 0]), answerFlat([0.5, 1]),
    answerNested([1, 0]),
    Response.json({ results: [{ index: 0 }, { index: 1 }] }),
    new Response('private provider text', { status: 503 }), new Response('bad JSON'),
  ];
  const baseline = new SemanticRecall(cfg, store, topics());
  const search = createSearchReranker(cfg, () => 'key', async () => replies.shift() ?? answerFlat([1, 0]));
  const recall = new SemanticRecall(cfg, store, topics(), undefined, undefined, search);
  const missingKeyCalls: string[] = [];
  const unauthed = createSearchReranker(cfg, name => { missingKeyCalls.push(name); return name === 'MODEL_API_KEY' ? 'embed-key' : undefined; });
  const recallUnauthed = new SemanticRecall(cfg, store, topics(), undefined, undefined, unauthed);
  try {
    const expected = await baseline.search('夜曲', 8);
    assert.deepEqual(await recallUnauthed.search('夜曲', 8), expected);
    assert.deepEqual(missingKeyCalls, ['SEARCH_KEY']);
    const count = replies.length;
    for (let i = 0; i < count; i++) assert.deepEqual(await recall.search('夜曲', 8), expected);
    const errors = store.logs(50).filter(entry => entry.kind === 'recall_error');
    assert.equal(errors.length, count + 1);
    assert.ok(errors.every(entry => (entry.data as { stage: string }).stage === 'search_rerank'));
    assert.doesNotMatch(JSON.stringify(errors), /private provider text|夜曲|embed-key/);
    assert.deepEqual(await recall.search('夜曲', 8), expected.reverse());
  } finally { await baseline.stop(); await recall.stop(); await recallUnauthed.stop(); store.close(); }
});

test('timeout and successful reranking both drop newly retired hits, and caller cancellation rejects', async () => {
  const cfg = config({ timeoutMs: 20 });
  const store = new Store(':memory:');
  const a = seed(store, '甲', 9), b = seed(store, '乙', 5), c = seed(store, '丙', 2);
  const caller = new AbortController();
  let calls = 0;
  const search = createSearchReranker(cfg, () => 'key', async (_, init) => {
    if (++calls === 1) {
      store.retireMemory(c.id);
      return new Promise<Response>((_, reject) => {
        const guard = setTimeout(() => reject(new Error('no timeout')), 1000);
        init!.signal!.addEventListener('abort', () => { clearTimeout(guard); reject(init!.signal!.reason); });
      });
    }
    if (calls === 2) caller.abort();
    else store.retireMemory(b.id);
    return answerFlat([1, 0]);
  });
  const recall = new SemanticRecall(cfg, store, topics(), undefined, undefined, search);
  try {
    assert.deepEqual((await recall.search('夜曲', 8)).map(x => x.id), [a.id, b.id]);
    assert.match(JSON.stringify(store.logs().filter(x => x.kind === 'recall_error')), /TimeoutError/);
    await assert.rejects(recall.search('夜曲', 8, [], false, caller.signal), { name: 'AbortError' });
    assert.deepEqual((await recall.search('夜曲', 8)).map(x => x.id), [a.id]);
    assert.equal(store.logs(50).filter(x => x.kind === 'recall_error').length, 1);
  } finally { await recall.stop(); store.close(); }
});
