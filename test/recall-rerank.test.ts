import { legacyV04 } from './legacy-v04/store.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fauxAssistantMessage as answer, fauxToolCall as call, type Message } from '@earendil-works/pi-ai';
import { Store } from '../src/store.js';
import { SemanticRecall, memoriesInViewAsync } from '../src/recall.js';
import {
  ChatRerankClient,
  parseDescriptionMap,
  parseSelectedIds,
  safeSlice,
  sanitizeUnicode,
  snippetAround,
  type DescribeItem,
  type RecallReranker,
  type RerankRequest,
} from '../src/recall-rerank.js';
import { replay } from '../src/replay.js';
import type { Embedder } from '../src/embedding.js';
import { event, fixture, qqEvent } from './helpers.js';
import { embeddingConfig, topics } from './embedding-helpers.js';

const updates = (messages: Message[]) => messages.flatMap(message =>
  message.role === 'user' && typeof message.content === 'string' && message.content.startsWith('<runtime_data>')
    ? [JSON.parse(message.content.slice('<runtime_data>'.length, message.content.lastIndexOf('</runtime_data>')))]
    : [],
);

const rerankConfig = (overrides: Partial<NonNullable<ReturnType<typeof embeddingConfig>['embedding']['rerank']>> = {}) =>
  embeddingConfig({
    rerank: {
      enabled: true,
      baseUrl: 'https://rerank.example/v1',
      model: 'qwen3.6-flash',
      apiKeyEnv: 'MODEL_API_KEY',
      timeoutMs: 2_000,
      candidates: 18,
      disableThinking: true,
      generateDescriptions: true,
      ...overrides,
    },
  });

test('unicode helpers preserve astral pairs, strip lone surrogates, and extract targeted snippets', () => {
  const stylized = 'ℑ𝔯𝔦𝔰🎵🌸你好世界';
  assert.equal(safeSlice(stylized, 4), 'ℑ𝔯𝔦𝔰');
  assert.equal(safeSlice(stylized, 6), 'ℑ𝔯𝔦𝔰🎵🌸');
  // Splitting a surrogate pair via UTF-16 slice leaves lone high/low surrogates; sanitizeUnicode removes both cleanly.
  const astral = '🎵';
  const broken = `${astral.slice(0, 1)}ok${astral.slice(1, 2)}`;
  assert.equal(sanitizeUnicode(broken), 'ok');
  assert.equal(safeSlice(broken, 10), 'ok');

  const long = `${'前面有很多铺垫内容，用来测试摘要窗口是否正确定位到关键词位置。'.repeat(4)}昨天群里聊到老胡和白胡椒的梗，大家都笑翻了。${'后面还有一大段收尾内容。'.repeat(4)}`;
  const snippet = snippetAround(long, '白胡椒', 40);
  assert.ok(snippet.includes('白胡椒'));
  assert.ok(snippet.startsWith('…') && snippet.endsWith('…'));
  assert.ok([...snippet].length <= 42);
});

test('parseSelectedIds and parseDescriptionMap enforce candidate allowlists, limits, and clean formatting', () => {
  const valid = new Map<string, string>([
    ['a1b2c3d4', 'm:a1b2c3d4-0000-0000-0000-000000000001'],
    ['deadbeef', 'm:deadbeef-0000-0000-0000-000000000002'],
    ['12345678', 'm:12345678-0000-0000-0000-000000000003'],
  ]);
  assert.deepEqual(
    parseSelectedIds('```json\n["m:a1b2c3d4", "ffffffff", "a1b2c3d4", "DEADBEEF", "12345678"]\n```', valid, 2),
    ['m:a1b2c3d4-0000-0000-0000-000000000001', 'm:deadbeef-0000-0000-0000-000000000002'],
  );
  assert.deepEqual(parseSelectedIds('[]', valid, 3), []);
  // Only an array says "nothing relevant": an empty reply or prose naming no candidate is not a selection at all.
  assert.equal(parseSelectedIds('', valid, 3), undefined);
  assert.equal(parseSelectedIds('  \n', valid, 3), undefined);
  assert.equal(parseSelectedIds('我需要先想一想这些记忆和聊天的关系', valid, 3), undefined);
  assert.deepEqual(parseSelectedIds('["a1b2c3d4", "dead', valid, 3), ['m:a1b2c3d4-0000-0000-0000-000000000001'], 'a reply cut off mid-array keeps what it had named');
  // Regex fallback when model emits prose instead of strict JSON.
  assert.deepEqual(parseSelectedIds('最相关的是 deadbeef 和 99999999', valid, 3), ['m:deadbeef-0000-0000-0000-000000000002']);

  const descs = parseDescriptionMap(
    '```json\n{"a1b2c3d4": "聊到夜曲副歌\\n破音时想起", "unknown1": "不应出现", "deadbeef": "  "}\n```',
    valid,
  );
  assert.deepEqual(descs, { 'm:a1b2c3d4-0000-0000-0000-000000000001': '聊到夜曲副歌 破音时想起' });

  // Line-by-line fallback rescues valid entries when one description contains an unescaped quote.
  const brokenJson = `{\n  "a1b2c3d4": "聊到"夜曲"破音时想起",\n  "deadbeef": "正常的一句摘要"\n}`;
  assert.deepEqual(parseDescriptionMap(brokenJson, valid), {
    'm:a1b2c3d4-0000-0000-0000-000000000001': '聊到"夜曲"破音时想起',
    'm:deadbeef-0000-0000-0000-000000000002': '正常的一句摘要',
  });
});

test('ChatRerankClient posts enable_thinking=false, parses select/describe responses, and surfaces HTTP status errors', async () => {
  const seen: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    seen.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string>, body });
    const userMsg = ((body.messages as { content: string }[])[1]?.content) ?? '';
    if (userMsg.includes('=== Candidate Memories')) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: '["a1b2c3d4", "ffffffff"]' } }],
        usage: { prompt_tokens: 320, prompt_tokens_details: { cached_tokens: 120 } },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"a1b2c3d4": "群友聊到夜曲副歌破音时的往事"}' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  const client = new ChatRerankClient(
    {
      enabled: true,
      baseUrl: 'https://rerank.example/v1/',
      model: 'qwen3.6-flash',
      apiKeyEnv: 'RERANK_KEY',
      timeoutMs: 2_000,
      candidates: 18,
      disableThinking: true,
      generateDescriptions: true,
    },
    fakeFetch,
    name => name === 'RERANK_KEY' ? 'secret-token' : undefined,
  );

  const memory = {
    id: 'm:a1b2c3d4-1111-2222-3333-444444444444',
    kind: 'experience' as const,
    title: '练夜曲',
    content: '练夜曲的副歌又破音了',
    description: '聊到练歌或夜曲副歌破音时想起',
    importance: 6,
    subjects: [],
    conversations: [],
    fictional: false,
    active: true,
    createdAt: Date.UTC(2026, 11, 5, 12, 0, 0),
    sources: [],
  };
  const selected = await client.select({
    chatContext: '[Before] 小明: 昨晚去KTV了\n[Current] 小红: 夜曲练得怎么样',
    suppliedPeople: ['小红'],
    candidates: [
      { memory, people: ['小明'], snippet: '练夜曲的副歌又破音了', similarity: 0.72, source: 'both' },
      { memory: { ...memory, fictional: true, id: 'm:11223344' }, people: [], snippet: '云上唱夜曲', source: 'lexical' },
    ],
    limit: 3,
    now: Date.UTC(2026, 11, 6, 4, 30, 0),
    timeZone: 'Asia/Shanghai',
  });
  assert.deepEqual(selected.selectedIds, [memory.id]);
  assert.equal(selected.inputTokens, 320);
  assert.equal(selected.cachedTokens, 120);
  assert.equal(seen[0]!.url, 'https://rerank.example/v1/chat/completions');
  assert.equal(seen[0]!.headers.Authorization, 'Bearer secret-token');
  assert.equal(seen[0]!.body.enable_thinking, false);
  assert.equal(seen[0]!.body.temperature, 0);
  const promptText = (seen[0]!.body.messages as { content: string }[])[1]!.content;
  assert.match(promptText, /Current time: 12-06 12:30/);
  assert.match(promptText, /a1b2c3d4\|E\|/);
  assert.match(promptText, /11223344\|F\|/);
  assert.match(promptText, /Cue: 聊到练歌或夜曲副歌破音时想起/);
  assert.match(promptText, /vec=0\.72\+lex/);
  assert.match(promptText, /Speaker impressions already in view \(do not re-select\): 小红/);

  const described = await client.describe([{
    id: memory.id,
    kind: 'experience',
    people: ['小明'],
    title: '练夜曲',
    content: '练夜曲的副歌又破音了',
  }]);
  assert.deepEqual(described, { [memory.id]: '群友聊到夜曲副歌破音时的往事' });

  const failing = new ChatRerankClient(
    {
      enabled: true,
      baseUrl: 'https://rerank.example/v1',
      model: 'qwen3.6-flash',
      apiKeyEnv: 'RERANK_KEY',
      timeoutMs: 2_000,
      candidates: 18,
      disableThinking: false,
      generateDescriptions: true,
    },
    (async (_url: string | URL | Request, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      assert.equal('enable_thinking' in payload, false, 'disableThinking=false must omit enable_thinking');
      return new Response('bad request', { status: 400 });
    }) as typeof fetch,
    () => undefined,
  );
  await assert.rejects(
    failing.select({ chatContext: 'hi', suppliedPeople: [], candidates: [{ memory, people: [], snippet: 'x', source: 'lexical' }], limit: 1 }),
    (error: unknown) => (error as { status?: number }).status === 400,
  );
});

test('all chat rerankers share the selection prompt while keeping endpoint thinking defaults', async () => {
  const memory = {
    id: 'm:a1b2c3d4-1111-2222-3333-444444444444', kind: 'experience' as const, title: '排练', content: '周五七点排练',
    importance: 6, subjects: [], conversations: [], fictional: false, active: true, createdAt: 1000, sources: [],
  };
  const req: RerankRequest = {
    chatContext: '[Current] 小红: 周五几点排练？', suppliedPeople: [], limit: 4,
    candidates: [{ memory, people: [], snippet: memory.content, source: 'lexical' }],
  };
  const config = rerankConfig({ baseUrl: 'https://api.deepseek.com/v1/', model: 'deepseek-flash' }).embedding.rerank!;
  const seen: { messages: { content: string }[]; thinking?: unknown; enable_thinking?: boolean; allowed_openai_params?: string[]; temperature: number; max_tokens: number }[] = [];
  const send: typeof fetch = async (_url, init) => {
    seen.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ message: { content: '["a1b2c3d4"]' } }] });
  };
  const client = new ChatRerankClient(config, send);
  assert.deepEqual((await client.select(req)).selectedIds, [memory.id]);
  await client.describe([{ ...memory, people: [] }]);
  const system = (index: number) => seen[index]!.messages[0]!.content;
  assert.match(system(0), /minimal set of memories/);
  assert.match(system(1), /recall-index cues/);
  for (const body of seen) {
    assert.deepEqual(body.thinking, { type: 'disabled' });
    assert.equal('enable_thinking' in body, false);
    assert.equal('allowed_openai_params' in body, false);
  }

  await new ChatRerankClient({ ...config, disableThinking: false, model: 'deepseek-v4-flash' }, send).select(req);
  assert.equal(system(2), system(0));
  assert.equal('thinking' in seen[2]!, false);
  assert.equal('enable_thinking' in seen[2]!, false);

  // A gateway can expose the same model name with its own thinking switch, while keeping the shared prompt.
  await new ChatRerankClient({ ...config, baseUrl: 'https://gateway.example/v1' }, send).select(req);
  await new ChatRerankClient(rerankConfig().embedding.rerank!, send).select(req);
  assert.equal(system(3), system(0));
  assert.equal(system(4), system(0));
  assert.equal(seen[3]!.enable_thinking, false);
  assert.equal('thinking' in seen[3]!, false);

  // Explicit thinkingFormat overrides the host default in both directions, for both select and describe.
  const customGateway = new ChatRerankClient({
    ...config, baseUrl: 'https://gateway.example/v1', model: 'fast-model',
    thinkingFormat: 'thinking', allowed_openai_params: ['thinking', 'temperature'],
    temperature: 0.2, maxTokens: 256, descriptionMaxTokens: 1024,
  }, send);
  await customGateway.select(req);
  await customGateway.describe([{ ...memory, people: [] }]);
  assert.deepEqual(seen.slice(0, 2).map(body => [body.temperature, body.max_tokens]), [[0, 200], [0, 1800]]);
  assert.deepEqual(seen.slice(5, 7).map(body => [body.temperature, body.max_tokens]), [[0.2, 256], [0.2, 1024]]);
  for (const body of seen.slice(5, 7)) {
    assert.deepEqual(body.thinking, { type: 'disabled' });
    assert.deepEqual(body.allowed_openai_params, ['thinking', 'temperature']);
    assert.equal('enable_thinking' in body, false);
  }
  await new ChatRerankClient({ ...config, thinkingFormat: 'enable_thinking', allowed_openai_params: [] }, send).select(req);
  assert.equal(seen[7]!.enable_thinking, false);
  assert.equal('allowed_openai_params' in seen[7]!, false);
  assert.equal('thinking' in seen[7]!, false);
  await new ChatRerankClient({ ...config, baseUrl: 'https://gateway.example/v1', thinkingFormat: 'thinking', disableThinking: false }, send).select(req);
  assert.equal('thinking' in seen[8]!, false);
  assert.equal('enable_thinking' in seen[8]!, false);
});

test('Store migrates v1 descriptions and keeps deleted legacy records out of search and backfill after reopening', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-desc-migration-'));
  const dbPath = join(dir, 'life.sqlite');
  try {
    // Seed a pre-v2 memories table without the description column and open it via Store to verify additive migration.
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        importance INTEGER NOT NULL,
        subjects TEXT NOT NULL,
        conversations_json TEXT NOT NULL,
        fictional INTEGER NOT NULL,
        supersedes TEXT,
        active INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        scope TEXT
      );
      INSERT INTO memories VALUES ('m:legacy-1', 'experience', '旧记录', '之前一起聊过摄影器材', 5, '[]', '[]', 0, NULL, 1, 1000, NULL);
    `);
    raw.close();

    let store = new Store(dbPath);
    try {
      const legacy = store.memory('m:legacy-1');
      assert.equal(legacy?.title, '旧记录');
      assert.equal(legacy?.description, undefined);
      assert.deepEqual(store.memoriesWithoutDescription(10).map(m => m.id), ['m:legacy-1']);

      // saveMemoryDescription updates rebuildable recall metadata without altering content or revision fields.
      assert.equal(store.saveMemoryDescription('m:legacy-1', '聊到佳能镜头或摄影器材\n时想起'), true);
      const updated = store.memory('m:legacy-1')!;
      assert.equal(updated.description, '聊到佳能镜头或摄影器材 时想起');
      assert.equal(updated.content, '之前一起聊过摄影器材');
      assert.equal(updated.createdAt, 1000);
      assert.equal(store.memoriesWithoutDescription(10).length, 0);

      // MemoryStore.search finds memories via keywords that only appear in description.
      assert.deepEqual(store.search('佳能镜头', 5).map(m => m.id), ['m:legacy-1']);

      // writeMemory accepts optional description, normalizes newlines, and rejects >240 code points.
      const src = event(store, '今天聊了外号');
      const withDesc = store.writeMemory({
        kind: 'experience',
        title: '群友外号',
        content: '大家管那个人叫老周',
        description: '提到暗夜骑士或老周的\n外号梗时想起',
        importance: 6,
        sources: [src.id],
      }, false);
      assert.equal(withDesc.description, '提到暗夜骑士或老周的 外号梗时想起');
      assert.deepEqual(store.search('暗夜骑士', 5).map(m => m.id), [withDesc.id]);

      assert.throws(() => store.writeMemory({
        kind: 'experience',
        title: '太长',
        content: '正文',
        description: '啊'.repeat(241),
        importance: 5,
        sources: [src.id],
      }, false), /240/);

      // Reopen the database as left by an older release (ADR-0042).
      legacyV04(store).forget(withDesc.id);
      store.close();
      store = new Store(dbPath);
      assert.equal(store.memory(withDesc.id), undefined);
      assert.deepEqual(store.search('暗夜骑士', 5, [], true), []);
      assert.equal(store.saveMemoryDescription(withDesc.id, '重写'), false);
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('spontaneous vector fallback never drops below calibrated embedding.threshold even on large low-similarity corpora', async () => {
  const store = new Store(':memory:');
  store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  // 25 background memories at sim = 0.59 (above old adaptive floor 0.56, below calibrated 0.65).
  const embedder: Embedder = {
    model: 'floor-check',
    async embed(texts) {
      return texts.map(text => {
        if (text.includes('触发噪声')) return Float32Array.from([1, 0, 0]);
        if (text.includes('高相关记忆')) return Float32Array.from([0.72, Math.sqrt(1 - 0.72 * 0.72), 0]);
        return Float32Array.from([0.59, Math.sqrt(1 - 0.59 * 0.59), 0]);
      });
    },
  };
  const recall = new SemanticRecall(embeddingConfig({ model: 'floor-check', threshold: 0.65 }), store, embedder);
  try {
    for (let i = 0; i < 25; i++) {
      const src = event(store, `背景消息 ${i}`);
      store.writeMemory({ kind: 'experience', title: `背景${i}`, content: `第${i}条无关的背景闲聊内容记录`, importance: 5, sources: [src.id] }, false);
    }
    recall.start(); await recall.idle();
    const noise = event(store, '触发噪声的随便一句话');
    await recall.idle();
    assert.deepEqual(recall.recall([noise]), [], 'low-similarity background memories (< 0.65) must not leak through adaptive drop');

    const srcGood = event(store, '真正相关的事件');
    const good = store.writeMemory({ kind: 'experience', title: '高相关', content: '这是一条高相关记忆的详细内容', importance: 6, sources: [srcGood.id] }, false);
    await recall.idle();
    assert.deepEqual(recall.recall([noise]).map(item => item.memory.id), [good.id]);
  } finally { await recall.stop(); store.close(); }
});

test('two-stage recall fuses vector + lexical + non-supplied/folded impressions, filters noise to [], and falls back with circuit breaker on error', async () => {
  const store = new Store(':memory:');
  store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const cfg = rerankConfig({ generateDescriptions: false });
  cfg.development.personChars = 10;

  const calls: RerankRequest[] = [];
  let mode: 'pick-all-relevant' | 'noise-empty' | 'fail-500' = 'pick-all-relevant';
  const reranker: RecallReranker = {
    model: 'qwen3.6-flash',
    async select(req) {
      calls.push(req);
      if (mode === 'fail-500') throw Object.assign(new Error('HTTP 500'), { status: 500 });
      if (mode === 'noise-empty') return { selectedIds: [], latencyMs: 12 };
      const picked = req.candidates
        .filter(c => c.memory.title === '群友B印象' || c.memory.title === '折叠住址' || c.memory.title === '缩写梗')
        .map(c => c.memory.id);
      return { selectedIds: picked, latencyMs: 15 };
    },
  };

  const recall = new SemanticRecall(cfg, store, topics(), undefined, reranker);
  try {
    const t0 = Date.now() - 120_000;
    const srcA = store.receive(qqEvent({ key: 's-a', kind: 'message', at: t0, text: 'A说了夜曲', groupId: 100, actorId: 7, payload: { sender: { nickname: '小七' } } }, store), true)!;
    const srcB = store.receive(qqEvent({ key: 's-b', kind: 'message', at: t0 + 1000, text: 'B爱看新番', groupId: 100, actorId: 8, payload: { sender: { nickname: '小八' } } }, store), true)!;

    // Supplied impression for speaker 7 (must be excluded from Stage-1 candidates).
    const impA1 = store.writeMemory({ kind: 'impression', title: '小七主印象', content: '爱聊夜曲的老朋友', importance: 9, scope: 'person:qq:user:7', sources: [srcA.id] }, false);
    // Folded impression for speaker 7 (overflows personChars=10 -> lands in listed, eligible for Stage-1 promotion!).
    const impA2 = store.writeMemory({ kind: 'impression', title: '折叠住址', content: '小七其实搬去杭州住了，离西湖很近', importance: 3, scope: 'person:qq:user:7', sources: [srcA.id] }, false);
    // Non-supplied impression for non-speaker 8 (mentioned in chat).
    const impB = store.writeMemory({ kind: 'impression', title: '群友B印象', content: '小八最爱聊新番和夜曲', importance: 7, scope: 'person:qq:user:8', sources: [srcB.id] }, false);
    // Lexical-only hit (different vector topic, matched by unique acronym in description/content), with raw numeric IDs that must not crowd out real names.
    const lexHit = store.writeMemory({ kind: 'experience', title: '缩写梗', content: '大家约好周末去玩XYZZY桌游', description: '聊到XYZZY桌游缩写时想起', importance: 5, subjects: ['1000000007', '99999999', '桌游局'], sources: [srcA.id] }, false);
    // Habit must NEVER enter Stage-1 candidates.
    const habit = store.writeMemory({ kind: 'habit', title: '习惯', content: '提到XYZZY和夜曲时保持礼貌', importance: 8, sources: [srcA.id] }, false);
    // Vector-strong experience for fallback verification.
    const song = store.writeMemory({ kind: 'experience', title: '练夜曲', content: '昨天练夜曲的副歌又破音了', importance: 6, sources: [srcA.id] }, false);

    recall.start(); await recall.idle();

    // Recent preceding message within 10 minutes should be included in chatContext as [Before].
    store.receive(qqEvent({ key: 'ctx-prev', kind: 'message', at: t0 + 60_000, text: '昨晚聊完小八之后', groupId: 100, actorId: 7, payload: { sender: { nickname: '小七' } } }, store), true)!;
    const msg = store.receive(qqEvent({ key: 'ctx-now', kind: 'message', at: t0 + 90_000, text: '小八最近也在玩XYZZY吗，还有杭州那首夜曲', groupId: 100, actorId: 7, payload: { sender: { nickname: '小七' } } }, store))!;
    await recall.idle();

    const view = await memoriesInViewAsync(cfg, store, recall, [msg], t0 + 90_000);
    assert.equal(calls.length, 1);
    const req = calls[0]!;
    assert.match(req.chatContext, /\[Before\] 小七: 昨晚聊完小八之后/);
    assert.match(req.chatContext, /\[Current\] 小七: 小八最近也在玩XYZZY吗/);
    assert.ok(req.suppliedPeople.includes('小七'));
    const candidateIds = new Set(req.candidates.map(c => c.memory.id));
    assert.equal(candidateIds.has(impA1.id), false, 'already-supplied impression must be excluded from Stage-1 candidates');
    assert.equal(candidateIds.has(habit.id), false, 'habits must never enter Stage-1 candidates');
    assert.equal(candidateIds.has(impB.id), true, 'non-supplied impression of mentioned person should enter Stage-1');
    assert.equal(candidateIds.has(impA2.id), true, 'folded impression should enter Stage-1 via lexical match on 杭州');
    assert.equal(candidateIds.has(lexHit.id), true, 'lexical acronym match should enter Stage-1');
    assert.deepEqual(req.candidates.find(c => c.memory.id === lexHit.id)?.people, ['桌游局'], 'unresolved bare numeric IDs must not crowd out real names');
    assert.equal(req.now, t0 + 90_000);

    // Promoted folded impression is removed from listed so it is not duplicated in impressionIndex.
    assert.deepEqual(new Set(view.recalled.map(r => r.memory.id)), new Set([impB.id, impA2.id, lexHit.id]));
    assert.equal(view.listed.some(m => m.id === impA2.id), false, 'promoted folded impression must leave listed');

    // Mode 2: noise message -> reranker returns [] -> 0 spontaneous recalls even though vector hits exist.
    mode = 'noise-empty';
    const emptyView = await memoriesInViewAsync(cfg, store, recall, [msg], t0 + 91_000);
    assert.deepEqual(emptyView.recalled, []);
    assert.equal(emptyView.listed.some(m => m.id === impA2.id), true, 'unpromoted folded impression stays in listed');

    // Mode 3: 2 consecutive 5xx failures fall back to thresholded vector recall and open 30s circuit breaker.
    mode = 'fail-500';
    const fallback1 = await memoriesInViewAsync(cfg, store, recall, [msg], t0 + 92_000);
    assert.deepEqual(fallback1.recalled.map(r => r.memory.id), [song.id]);
    const fallback2 = await memoriesInViewAsync(cfg, store, recall, [msg], t0 + 93_000);
    assert.deepEqual(fallback2.recalled.map(r => r.memory.id), [song.id]);
    const callsAfterTrip = calls.length;
    // 3rd call while circuit breaker is open skips reranker completely and uses vector fallback directly.
    const fallback3 = await memoriesInViewAsync(cfg, store, recall, [msg], t0 + 94_000);
    assert.deepEqual(fallback3.recalled.map(r => r.memory.id), [song.id]);
    assert.equal(calls.length, callsAfterTrip, 'circuit breaker must skip reranker during cooldown');

    const traces = store.logs(50).reverse().filter(log => log.kind === 'recall_reranked' || log.kind === 'recall_error');
    assert.deepEqual(traces.map(log => log.kind), ['recall_reranked', 'recall_reranked', 'recall_error', 'recall_error']);
    assert.deepEqual(traces[0]!.data, { candidates: req.candidates.length, selected: 3, latencyMs: 15 });
    assert.deepEqual(traces[1]!.data, { candidates: calls[1]!.candidates.length, selected: 0, latencyMs: 12 });
    for (const [i, trace] of traces.slice(2).entries()) {
      const { latencyMs } = trace.data as { latencyMs: number };
      assert.ok(Number.isInteger(latencyMs) && latencyMs >= 0);
      assert.deepEqual(trace.data, { stage: 'rerank', candidates: calls[i + 2]!.candidates.length, latencyMs, message: 'The rerank request failed: HTTP 500.' });
    }
  } finally { await recall.stop(); store.close(); }
});

test('automatic rerank measures timeout and HTTP fallback without logging private text or caller cancellation', async () => {
  const store = new Store(':memory:');
  store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: '900' });
  const cfg = rerankConfig({ generateDescriptions: false, timeoutMs: 25 });
  const caller = new AbortController();
  let calls = 0;
  const client = new ChatRerankClient(cfg.embedding.rerank!, async (_, init) => {
    calls++;
    if (calls === 3) return new Response('private provider reply', { status: 503 });
    return new Promise<Response>((_, reject) => {
      const guard = setTimeout(() => reject(new Error('timeout missing')), 1000);
      const signal = init!.signal!;
      signal.addEventListener('abort', () => { clearTimeout(guard); reject(signal.reason); }, { once: true });
      if (calls === 2) caller.abort();
    });
  }, () => 'private token');
  const recall = new SemanticRecall(cfg, store, topics(), undefined, client);
  try {
    const source = event(store, 'private source');
    const song = store.writeMemory({ kind: 'experience', title: 'private title', content: '夜曲 private text', importance: 6, sources: [source.id] }, false);
    recall.start();
    const msg = event(store, '夜曲 private message');
    await recall.idle();
    const attempt = (signal?: AbortSignal) => recall.recallWithRerank([msg], new Set(), ['private speaker'], Date.now(), signal);
    const baseline = recall.recall([msg]);
    assert.deepEqual(baseline.map(item => item.memory.id), [song.id]);
    assert.deepEqual(await attempt(), baseline);
    await assert.rejects(attempt(caller.signal), { name: 'AbortError' });
    assert.deepEqual(await attempt(), baseline);
    assert.deepEqual(await attempt(), baseline);
    assert.equal(calls, 3);
    const traces = store.logs(50).reverse().filter(log => log.kind === 'recall_reranked' || log.kind === 'recall_error');
    assert.deepEqual(traces.map(log => log.kind), ['recall_error', 'recall_error']);
    const [timeout, http] = traces.map(log => log.data as { latencyMs: number });
    assert.ok(timeout!.latencyMs >= 15);
    assert.deepEqual(timeout, { stage: 'rerank', candidates: 1, latencyMs: timeout!.latencyMs, message: 'TimeoutError' });
    assert.deepEqual(http, { stage: 'rerank', candidates: 1, latencyMs: http!.latencyMs, message: 'The rerank request failed: HTTP 503.' });
  } finally { await recall.stop(); store.close(); }
});

test('a rerank reply that is not a selection fails the call, so recall falls back to vectors instead of going silent', async () => {
  const memory = {
    id: 'm:a1b2c3d4-1111-2222-3333-444444444444', kind: 'experience' as const, title: '练夜曲', content: '练夜曲的副歌又破音了',
    importance: 6, subjects: [], conversations: [], fictional: false, active: true, createdAt: Date.UTC(2026, 11, 5, 12, 0, 0), sources: [],
  };
  const request = {
    chatContext: '[Current] 小红: 夜曲练得怎么样', suppliedPeople: [], limit: 3,
    candidates: [{ memory, people: [], snippet: '练夜曲的副歌又破音了', similarity: 0.72, source: 'vector' as const }],
  };
  // What an endpoint returns when reasoning used up max_tokens, when it refuses, and when it ignores the format.
  for (const message of [{ content: '' }, { content: null }, {}, { content: '这些记忆都需要再想想' }]) {
    const client = new ChatRerankClient(
      { enabled: true, baseUrl: 'https://rerank.example/v1', model: 'qwen3.6-flash', apiKeyEnv: 'RERANK_KEY', timeoutMs: 2_000, candidates: 18, disableThinking: true, generateDescriptions: false },
      (async () => new Response(JSON.stringify({ choices: [{ message, finish_reason: 'length' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch,
      () => 'secret-token',
    );
    await assert.rejects(client.select(request), /The rerank reply was not a selection/);
  }

  // Through SemanticRecall: the failed call is logged, the vector path answers, and two in a row open the breaker.
  const store = new Store(':memory:');
  store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const cfg = rerankConfig({ generateDescriptions: false });
  let calls = 0;
  const client = new ChatRerankClient(
    { ...cfg.embedding.rerank!, baseUrl: 'https://rerank.example/v1', apiKeyEnv: 'RERANK_KEY' },
    async () => Response.json({ choices: [{ message: { content: ++calls === 1 ? '' : 'private reply quoting a title' } }] }),
    () => 'secret-token',
  );
  const recall = new SemanticRecall(cfg, store, topics(), undefined, client);
  try {
    const t0 = Date.UTC(2026, 11, 6, 4, 0, 0);
    const src = store.receive(qqEvent({ key: 'src', kind: 'message', at: t0, text: '练歌', groupId: 100, actorId: 7, payload: { sender: { nickname: '小七' } } }, store), true)!;
    const song = store.writeMemory({ kind: 'experience', title: '练夜曲', content: '昨天练夜曲的副歌又破音了', importance: 6, sources: [src.id] }, false);
    recall.start();
    const msg = store.receive(qqEvent({ key: 'ask', kind: 'message', at: t0 + 60_000, text: '夜曲练得怎么样了', groupId: 100, actorId: 7, payload: { sender: { nickname: '小七' } } }, store), true)!;
    await recall.idle();
    assert.deepEqual(recall.recall([msg], t0 + 61_000).map(item => item.memory.id), [song.id], 'the vector path recalls this memory');

    const errors = () => store.logs(50).filter(log => log.kind === 'recall_error' && (log.data as { stage?: string }).stage === 'rerank');
    assert.deepEqual((await recall.recallWithRerank([msg], new Set(), [], t0 + 61_000)).map(item => item.memory.id), [song.id]);
    assert.equal(errors().length, 1);
    assert.match(String((errors()[0]!.data as { message: string }).message), /not a selection: empty content/);
    assert.deepEqual((await recall.recallWithRerank([msg], new Set(), [], t0 + 62_000)).map(item => item.memory.id), [song.id]);
    assert.equal(errors().length, 2);
    assert.doesNotMatch(JSON.stringify(errors()), /private reply|夜曲|小七/);
    const afterTrip = calls;
    assert.deepEqual((await recall.recallWithRerank([msg], new Set(), [], t0 + 63_000)).map(item => item.memory.id), [song.id]);
    assert.equal(calls, afterTrip, 'the breaker skips the reranker while it is open');
  } finally { await recall.stop(); store.close(); }
});

test('description backfill backs off on a reply that describes nothing, and asks one by one when the endpoint refuses a batch', async () => {
  const store = new Store(':memory:');
  store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const cfg = rerankConfig({ generateDescriptions: true });
  const batches: DescribeItem[][] = [];
  let mode: 'unparsable' | 'refuse-bad' = 'unparsable';
  const reranker: RecallReranker = {
    model: 'qwen3.6-flash',
    async select() { return { selectedIds: [], latencyMs: 1 }; },
    async describe(items) {
      batches.push(items);
      if (mode === 'unparsable') return {};
      if (items.some(item => item.title === '坏记录')) throw Object.assign(new Error('HTTP 422'), { status: 422 });
      return Object.fromEntries(items.map(item => [item.id, `线索：${item.title}`]));
    },
  };
  const describeErrors = () => store.logs(100).filter(log => log.kind === 'recall_error' && (log.data as { stage?: string }).stage === 'describe');
  const src = event(store, '来源消息');
  const good = Array.from({ length: 11 }, (_, index) => store.writeMemory({ kind: 'experience', title: `记忆${index}`, content: `第${index}件事`, importance: 5, sources: [src.id] }, false));
  const bad = store.writeMemory({ kind: 'experience', title: '坏记录', content: '会触发422', importance: 5, sources: [src.id] }, false);

  // A reply that describes nothing: one call, one log line, nothing set aside, and the pass stops instead of walking the store.
  let recall = new SemanticRecall(cfg, store, topics(), undefined, reranker, 0);
  try {
    recall.start();
    await recall.idle();
    assert.equal(batches.length, 1);
    assert.equal(batches[0]!.length, 8);
    assert.equal(describeErrors().length, 1);
    assert.match(String((describeErrors()[0]!.data as { message: string }).message), /described none of the 8 memories/);
    assert.equal(store.memoriesWithoutDescription(50).length, 12);
  } finally { await recall.stop(); }

  // A refused batch is asked about one memory at a time: the others get theirs, and only the refused one is set aside.
  mode = 'refuse-bad';
  batches.length = 0;
  recall = new SemanticRecall(cfg, store, topics(), undefined, reranker, 0);
  try {
    recall.start();
    await recall.idle();
    for (const memory of good) assert.equal(store.memory(memory.id)?.description, `线索：${memory.title}`);
    assert.equal(store.memory(bad.id)?.description, undefined);
    assert.deepEqual(batches.filter(items => items.some(item => item.id === bad.id)).map(items => items.length), [8, 1], 'the refused memory is sent in its batch and once alone');
    assert.equal(describeErrors().filter(log => (log.data as { memoryId?: string }).memoryId === bad.id).length, 1);
  } finally { await recall.stop(); store.close(); }
});

test('description backfill revalidates after the gap and before each single retry, and honors intervening edits', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = new Store(':memory:');
  const make = (title: string) => store.writeMemory({ kind: 'experience', title, content: title, importance: 5, sources: [event(store, title).id] }, false);
  const retired = make('retired'), revised = make('revised'), manual = make('manual'), keep = make('keep');
  for (let i = 0; i < 8; i++) make('first' + i);
  const calls: string[][] = [];
  const recall = new SemanticRecall(rerankConfig(), store, topics(), undefined, {
    model: 'test',
    async select() { return { selectedIds: [], latencyMs: 1 }; },
    async describe(items) {
      calls.push(items.map(item => item.title));
      if (calls.length === 2) throw Object.assign(new Error('retry separately'), { status: 422 });
      return Object.fromEntries(items.map(item => [item.id, 'automatic']));
    },
  });
  const turn = () => new Promise(resolve => setImmediate(resolve));
  try {
    recall.start(); await turn();
    assert.equal(calls[0]!.length, 8);
    store.retireMemory(retired.id);
    t.mock.timers.tick(1000); await turn();
    assert.deepEqual(calls[1], ['keep', 'manual', 'revised']);
    store.writeMemory({ kind: 'experience', title: 'new', content: 'new version', description: 'ready', importance: 5, sources: revised.sources, supersedes: revised.id }, false);
    assert.ok(store.saveMemoryDescription(manual.id, 'manual description'));
    for (let i = 0; i < 3; i++) { t.mock.timers.tick(1000); await turn(); }
    await recall.idle();
    assert.deepEqual(calls.slice(2), [['keep']]);
    assert.equal(store.memory(keep.id)?.description, 'automatic');
    assert.equal(store.saveMemoryDescription(manual.id, 'late reply'), false);
    assert.equal(store.memory(manual.id)?.description, 'manual description');
    assert.equal(store.saveMemoryDescription(revised.id, 'late reply'), false);
    assert.equal(store.memory(revised.id)?.description, undefined);
  } finally { await recall.stop(); store.close(); }
});

test('memory writes share a single description retry timer, including ones arriving during the failed call', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = new Store(':memory:');
  const src = event(store);
  const write = () => store.writeMemory({ kind: 'experience', title: 'title', content: 'test', importance: 5, sources: [src.id] }, false);
  let calls = 0;
  const recall = new SemanticRecall(rerankConfig(), store, topics(), undefined, {
    model: 'test',
    async select() { return { selectedIds: [], latencyMs: 1 }; },
    async describe(items) {
      calls++;
      if (calls === 1) { write(); throw new Error('offline'); }
      if (calls === 2) return {};
      return Object.fromEntries(items.map(item => [item.id, 'ready']));
    },
  }, 0);
  try {
    write(); recall.start(); await recall.idle();
    write(); write(); await recall.idle();
    t.mock.timers.tick(59_999); await recall.idle();
    assert.equal(calls, 1);
    t.mock.timers.tick(1); await recall.idle();
    assert.equal(calls, 2);
    write(); t.mock.timers.tick(119_999); await recall.idle();
    assert.equal(calls, 2);
    t.mock.timers.tick(1); await recall.idle();
    assert.equal(calls, 3);
    assert.equal(store.memoriesWithoutDescription(10).length, 0);
    write(); await recall.idle();
    assert.equal(calls, 4);
    t.mock.timers.tick(3_600_000); await recall.idle();
    assert.equal(calls, 4);
  } finally { await recall.stop(); store.close(); }
});

test('background description backfill populates missing descriptions on start and memory_written, and skips 4xx-rejected items', async () => {
  const store = new Store(':memory:');
  store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const cfg = rerankConfig({ generateDescriptions: true });
  const describedBatches: DescribeItem[][] = [];
  const reranker: RecallReranker = {
    model: 'qwen3.6-flash',
    async select() { return { selectedIds: [], latencyMs: 1 }; },
    async describe(items) {
      describedBatches.push(items);
      if (items.some(item => item.title === '坏记录')) {
        throw Object.assign(new Error('HTTP 422'), { status: 422 });
      }
      return Object.fromEntries(items.map(item => [item.id, `线索：${item.title}`]));
    },
  };
  const recall = new SemanticRecall(cfg, store, topics(), undefined, reranker);
  try {
    const src = event(store, '来源消息');
    const pre = store.writeMemory({ kind: 'experience', title: '已有记忆', content: '昨天聊了夜曲', importance: 5, sources: [src.id] }, false);
    const already = store.writeMemory({ kind: 'experience', title: '带线索记忆', content: '已有手动线索', description: '人工写的线索', importance: 5, sources: [src.id] }, false);
    const habit = store.writeMemory({ kind: 'habit', title: '习惯', content: '不要给习惯生成线索', importance: 5, sources: [src.id] }, false);

    recall.start();
    await recall.idle();
    assert.equal(store.memory(pre.id)?.description, '线索：已有记忆');
    assert.equal(store.memory(already.id)?.description, '人工写的线索');
    assert.equal(store.memory(habit.id)?.description, undefined);
    assert.equal(describedBatches.flat().some(item => item.id === already.id || item.id === habit.id), false);

    // Newly written memory triggers backfill automatically.
    const fresh = store.writeMemory({ kind: 'experience', title: '新记忆', content: '刚记住的事情', importance: 6, sources: [src.id] }, false);
    await recall.idle();
    assert.equal(store.memory(fresh.id)?.description, '线索：新记忆');

    // A 422-rejected batch is marked rejected and does not spin in an infinite retry loop.
    const bad = store.writeMemory({ kind: 'experience', title: '坏记录', content: '会触发422', importance: 5, sources: [src.id] }, false);
    await recall.idle();
    assert.equal(store.memory(bad.id)?.description, undefined);
    assert.equal(describedBatches.flat().filter(item => item.id === bad.id).length, 1);
  } finally { await recall.stop(); store.close(); }
});

test('PiBrain caches Stage-2 rerank across multi-turn tool loops and re-evaluates when steered with a new observation', async () => {
  const store = new Store(':memory:');
  store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const cfg = rerankConfig({ generateDescriptions: false });
  const src = event(store, '背景来源');
  const song = store.writeMemory({ kind: 'experience', title: '夜曲练歌', content: '昨天练夜曲副歌破音了', description: '聊夜曲时想起', importance: 6, sources: [src.id] }, false);
  const lunch = store.writeMemory({ kind: 'experience', title: '小笼包午饭', content: '地铁请大家吃小笼包', description: '聊小笼包时想起', importance: 6, sources: [src.id] }, false);

  let selectCalls = 0;
  const reranker: RecallReranker = {
    model: 'qwen3.6-flash',
    async select(req) {
      selectCalls++;
      const picked: string[] = [];
      if (req.chatContext.includes('夜曲') && req.candidates.some(c => c.memory.id === song.id)) picked.push(song.id);
      if (req.chatContext.includes('小笼包') && req.candidates.some(c => c.memory.id === lunch.id)) picked.push(lunch.id);
      return { selectedIds: picked, latencyMs: 5 };
    },
  };
  const recall = new SemanticRecall(cfg, store, topics(), undefined, reranker);
  const f = fixture(undefined, store, recall);
  try {
    recall.start(); await recall.idle();
    event(store, '那首夜曲练顺了吗');
    await recall.idle();

    // Two model turns within one thought (tool call -> final reply) must invoke reranker only ONCE.
    let turn1Recalled: { id: string; description?: string }[] | undefined;
    let turn1RuntimeCount = 0;
    let turn2RuntimeCount = 0;
    f.faux.setResponses([
      context => {
        const list = updates(context.messages as Message[]);
        turn1RuntimeCount = list.length;
        turn1Recalled = list.at(-1)?.recalled;
        return answer([call('find_tools', { query: 'nothing' })]);
      },
      context => {
        turn2RuntimeCount = updates(context.messages as Message[]).length;
        return answer('已经练顺啦');
      },
    ]);
    await f.brain.run(store.claim(20)!);
    assert.equal(selectCalls, 1, 'multi-turn thought with unchanged observations should reuse rerankCache');
    assert.equal(store.recalls(song.id)?.spontaneous, 1);
    assert.deepEqual(turn1Recalled?.map(item => item.id), [song.id]);
    assert.equal(turn1Recalled?.[0]?.description, undefined, 'internal recall description stays out of main runtime_data');
    assert.equal(turn2RuntimeCount, turn1RuntimeCount, 'unchanged runtime snapshot should not append a second runtime_data block');

    // A second thought on a new observation calls reranker again and picks the new topic.
    event(store, '中午去吃小笼包吗');
    await recall.idle();
    let secondDelta: unknown;
    f.faux.setResponses([
      context => {
        secondDelta = updates(context.messages as Message[]).at(-1)?.recalled;
        return answer('走呀');
      },
    ]);
    await f.brain.run(store.claim(20)!);
    assert.equal(selectCalls, 2);
    assert.equal(store.recalls(lunch.id)?.spontaneous, 1);
    const upsertedIds = Array.isArray(secondDelta)
      ? (secondDelta as { id: string }[]).map(item => item.id)
      : ((secondDelta as { upsert?: { id: string }[] } | undefined)?.upsert ?? []).map(item => item.id);
    assert.deepEqual(upsertedIds, [lunch.id]);
  } finally { await recall.stop(); store.close(); }
});

test('replay passes preceding 10-minute chat context and memory descriptions to a RecallReranker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-replay-rerank-'));
  const dbPath = join(dir, 'life.sqlite');
  const cfg = rerankConfig({ generateDescriptions: false });
  const store = new Store(dbPath);
  store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const start = Date.now() - 2 * 86_400_000;
  try {
    const src = store.receive(qqEvent({ key: 'rp-src', kind: 'message', at: start, text: '关于夜曲的聊天', groupId: 100, actorId: 7, payload: { sender: { nickname: '小七' } } }, store), true)!;
    const song = store.writeMemory({ kind: 'experience', title: '夜曲记录', content: '那次练夜曲破音了', description: '聊到夜曲练歌时想起', importance: 6, sources: [src.id] }, false);
    store.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(start + 1000, song.id);
    const embedder = topics();
    const indexer = new SemanticRecall(cfg, store, embedder);
    indexer.start(); await indexer.idle(); await indexer.stop();

    // Preceding message 2 minutes before trigger (should be injected as [Before]).
    store.receive(qqEvent({ key: 'rp-prev', kind: 'message', at: start + 86_400_000 - 120_000, text: '刚才说到唱歌来着', groupId: 100, actorId: 8, payload: { sender: { nickname: '小八' } } }, store), true)!;
    // Trigger 1: relevant -> reranker picks song.
    const ask = store.receive(qqEvent({ key: 'rp-ask', kind: 'message', at: start + 86_400_000, text: '夜曲怎么样了', groupId: 100, actorId: 8, payload: { sender: { nickname: '小八' } } }, store), true)!;
    // Trigger 2: noise -> reranker rejects ([]).
    const noise = store.receive(qqEvent({ key: 'rp-noise', kind: 'message', at: start + 86_400_000 + 30_000, text: '哈哈夜曲表情包', groupId: 100, actorId: 8, payload: { sender: { nickname: '小八' } } }, store), true)!;
    store.close();

    const seenReqs: RerankRequest[] = [];
    const reranker: RecallReranker = {
      model: 'qwen3.6-flash',
      async select(req) {
        seenReqs.push(req);
        if (req.chatContext.includes('[Current] 小八: 夜曲怎么样了')) return { selectedIds: [song.id], latencyMs: 3 };
        return { selectedIds: [], latencyMs: 3 };
      },
    };
    const report = await replay(dbPath, cfg, embedder, [
      { id: 'hit', triggers: [ask.id], gold: [song.id] },
      { id: 'noise', triggers: [noise.id], gold: [] },
    ], reranker);

    assert.equal(seenReqs.length, 2);
    assert.match(seenReqs[0]!.chatContext, /\[Before\] 小八: 刚才说到唱歌来着/);
    assert.equal(seenReqs[0]!.candidates.find(c => c.memory.id === song.id)?.memory.description, '聊到夜曲练歌时想起');
    assert.equal(report.results[0]!.outcome, 'recalled');
    assert.equal(report.results[1]!.recalled, 0);
    assert.equal(report.results[1]!.other, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
