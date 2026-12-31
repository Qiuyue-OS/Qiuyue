import { qqEvent } from './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fauxAssistantMessage as answer, fauxToolCall as call, type Message } from '@earendil-works/pi-ai';
import { Store } from '../src/store.js';
import { handleControl } from '../src/control.js';
import { EmbeddingClient, SemanticRecall, adaptiveThreshold, contextBoost, fadingPenalty, memoriesInView, memoryLines, queryText } from '../src/recall.js';
import type { Embedder } from '../src/embedding.js';
import { deferred, event, fixture } from './helpers.js';
import { topics, embeddingConfig } from './embedding-helpers.js';

const updates = (messages: Message[]) => messages.flatMap(message => message.role === 'user' && typeof message.content === 'string' && message.content.startsWith('<runtime_data>')
  ? [JSON.parse(message.content.slice('<runtime_data>'.length, message.content.lastIndexOf('</runtime_data>')))] : []);

/** Each memory rests on its own source, so forgetting one leaves the others. */
const remember = (store: Store, title: string, content: string, kind: 'note' | 'experience' | 'habit' = 'note') =>
  store.writeMemory({ kind, title, content, importance: 5, sources: [event(store, `source of ${title}`).id] }, false);
const vectorRows = (store: Store) => store.db.prepare('SELECT memory_id, model FROM memory_vectors ORDER BY memory_id, chunk').all().map(row => [String(row.memory_id), String(row.model)]);
test('memories are embedded line by line, and messages without placeholders, mentions, or her names', () => {
  assert.deepEqual(memoryLines({ content: '傍晚的群聊小记：\n1. 群友们聊新番聊得很热闹，大家都在追\\n2. 太好了\r\n3. 地铁说下次带小笼包来群里分享' }), ['1. 群友们聊新番聊得很热闹，大家都在追', '3. 地铁说下次带小笼包来群里分享']);
  assert.deepEqual(memoryLines({ content: ' 短句 ' }), ['短句']);
  assert.equal(queryText('[Quoted message -42][@900] 秋月姐姐你看[face 212][face 9999][image]这个', { 212: '托腮' }, ['秋月', '秋月姐姐']), '你看 托腮 这个');
  assert.equal(queryText('[face 1][record]', {}, []), '');
});

test('what people say calls up the memory and line it is about, never development, their shared group alone, or her own messages', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const song = remember(store, '日记', '晚上的小记：\n1. 练夜曲的副歌又破音了，有点烦\n2. 群友们一直在聊新番，聊得很热闹');
  const lunch = remember(store, '午饭', '地铁请大家吃小笼包，说下次还请', 'experience');
  const habit = remember(store, '习惯', '有人提到夜曲时我会多说两句', 'habit');
  const embedder = topics();
  const recall = new SemanticRecall(embeddingConfig(), store, embedder);
  const one = new SemanticRecall(embeddingConfig({ limit: 1 }), store, topics());
  try {
    recall.start(); await recall.idle();
    // Development is embedded for deliberate search, though it is supplied by scope and never called to mind.
    assert.deepEqual(new Set(vectorRows(store).map(([id]) => id)), new Set([song.id, lunch.id, habit.id]));
    assert.ok(embedder.calls.flat().includes('日记：1. 练夜曲的副歌又破音了，有点烦'));
    const asked = event(store, '秋月姐姐，昨天那首夜曲练得怎么样了');
    const mine = store.receive(qqEvent({ key: 'mine', kind: 'message', at: Date.now(), text: '小笼包真好吃', groupId: 100, actorId: 900, payload: {} }, store))!;
    const chat = event(store, '今天随便聊聊');
    await recall.idle();
    assert.ok(embedder.calls.flat().includes('，昨天那首夜曲练得怎么样了'));
    assert.ok(!embedder.calls.flat().includes('小笼包真好吃'));
    assert.deepEqual(recall.recall([asked]).map(item => [item.memory.id, item.line]), [[song.id, '1. 练夜曲的副歌又破音了，有点烦']]);
    // Every message here and both memories share group 100; only what is said brings one up.
    assert.deepEqual(recall.recall([chat, mine]), []);
    one.start(); await one.idle();
    const both = event(store, '夜曲练完去吃小笼包吧');
    await Promise.all([recall.idle(), one.idle()]);
    assert.deepEqual(new Set(recall.recall([both]).map(item => item.memory.id)), new Set([song.id, lunch.id]));
    assert.equal(one.recall([both]).length, 1);
    assert.deepEqual(one.recall([asked]), [], 'a message that arrived before it started was never embedded');
  } finally { await Promise.all([recall.stop(), one.stop()]); store.close(); }
});

test('a correction replaces what is recalled, forgetting removes vectors, a restart reuses them, and another model starts over', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const song = remember(store, '日记', '练夜曲的副歌又破音了，有点烦');
  const lunch = remember(store, '午饭', '地铁请大家吃小笼包，说下次还请');
  let recall = new SemanticRecall(embeddingConfig(), store, topics());
  try {
    recall.start(); await recall.idle();
    const corrected = handleControl(store, { args: ['memory', 'correct', song.id, '练夜曲终于不破音了，开心'] }) as { id: string };
    const asked = event(store, '夜曲练得怎么样');
    await recall.idle();
    assert.deepEqual(recall.recall([asked]).map(item => item.memory.id), [corrected.id]);
    store.forget(corrected.id);
    assert.deepEqual(vectorRows(store), [[lunch.id, 'topics']]);
    assert.deepEqual(recall.recall([asked]), []);
    await recall.stop();
    const again = topics();
    recall = new SemanticRecall(embeddingConfig(), store, again); recall.start(); await recall.idle();
    assert.deepEqual(again.calls, [], 'vectors saved before a restart are reused');
    const food = event(store, '下次还吃小笼包'); await recall.idle();
    assert.deepEqual(recall.recall([food]).map(item => item.memory.id), [lunch.id]);
    assert.deepEqual(again.calls, [['下次还吃小笼包']]);
    await recall.stop();
    const other = topics('other');
    recall = new SemanticRecall(embeddingConfig({ model: 'other' }), store, other); recall.start(); await recall.idle();
    assert.deepEqual(vectorRows(store), [[lunch.id, 'other']]);
    assert.deepEqual(other.calls, [['午饭：地铁请大家吃小笼包，说下次还请']]);
  } finally { await recall.stop(); store.close(); }
});

test('an unreachable endpoint leaves thoughts without recall and logs once, and a rejected memory does not hold up the rest', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  let down = true;
  const embedder = topics('topics', texts => down ? new Error('connect ECONNREFUSED') : texts.some(text => text.includes('坏')) ? Object.assign(new Error('HTTP 400'), { status: 400 }) : undefined);
  const errors = () => store.logs(50).filter(log => log.kind === 'recall_error').map(log => log.data as { stage: string; memoryId?: string });
  let recall = new SemanticRecall(embeddingConfig(), store, embedder);
  try {
    recall.start(); await recall.idle();
    const first = event(store, '夜曲练得怎么样'); const second = event(store, '小笼包好吃吗');
    await recall.idle();
    assert.deepEqual(recall.recall([first, second]), []);
    assert.deepEqual(errors().map(error => error.stage), ['message']);
    // Indexing still tries, and messages wait out the pause rather than each failing again.
    const song = remember(store, '日记', '练夜曲的副歌又破音了，有点烦');
    await recall.idle();
    assert.deepEqual(errors().map(error => error.stage), ['memory', 'message']);
    assert.equal(embedder.calls.length, 2);
    await recall.stop();
    down = false;
    const bad = remember(store, '坏日记', '这一条的内容会被接口拒绝掉');
    recall = new SemanticRecall(embeddingConfig(), store, embedder); recall.start(); await recall.idle();
    assert.deepEqual(vectorRows(store).map(([id]) => id), [song.id]);
    assert.equal(errors()[0]?.memoryId, bad.id);
  } finally { await recall.stop(); store.close(); }
});

test('a deliberate search finds memories by meaning and by exact words, earlier versions on request, and words alone when the endpoint is down', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  let down = false;
  const base = topics('topics', () => down ? new Error('connect ECONNREFUSED') : undefined);
  // Treat "肖邦演奏" as semantically aligned with "夜曲" despite zero shared lexical tokens.
  const embedder: Embedder = {
    model: base.model,
    embed: (texts, signal) => base.embed(texts.map(text => text.replaceAll('肖邦演奏', '夜曲')), signal),
  };
  const recall = new SemanticRecall(embeddingConfig(), store, embedder);
  // Every memory here names a topic, so a query without one is unlike all of them.
  const song = remember(store, '日记', '练夜曲的副歌又破音了，有点烦');
  const habit = remember(store, '习惯', '有人提到夜曲时我会多说两句', 'habit');
  const repo = store.writeMemory({ kind: 'note', title: '仓库', content: '地铁开源了 dixiatielu 的仓库，大家顺便聊起新番', importance: 5, subjects: ['1397749594'], sources: [event(store, 'repo').id] }, false);
  try {
    recall.start(); await recall.idle();
    // Chinese word segmentation lets lexical search find segmented Chinese terms directly.
    assert.deepEqual(new Set(store.search('夜曲练习').map(memory => memory.id)), new Set([song.id, habit.id]));
    // A synonym with zero lexical overlap misses text search, while semantic search finds it with its matched line.
    assert.equal(store.search('肖邦演奏').length, 0);
    const byMeaning = await recall.search('肖邦演奏', 8);
    assert.deepEqual(new Set(byMeaning.map(memory => memory.id)), new Set([song.id, habit.id]));
    assert.equal(byMeaning.find(memory => memory.id === song.id)?.matchedLine, '练夜曲的副歌又破音了，有点烦');
    // Names and QQ numbers come from text search, with no matched line.
    for (const query of ['dixiatielu', '1397749594']) assert.deepEqual((await recall.search(query, 8)).map(memory => [memory.id, memory.matchedLine]), [[repo.id, undefined]]);
    // Found both ways ranks above what only one way finds first: song by meaning, and repo by its name, which its importance puts ahead in text search.
    const both = store.writeMemory({ kind: 'note', title: '伴奏', content: 'dixiatielu 给夜曲写了一段伴奏', importance: 2, sources: [event(store, 'accompaniment').id] }, false);
    await recall.idle();
    const fused = await recall.search('肖邦演奏 dixiatielu', 8);
    assert.equal(fused[0]?.id, both.id);
    assert.deepEqual(new Set(fused.map(memory => memory.id)), new Set([both.id, song.id, habit.id, repo.id]));
    const corrected = handleControl(store, { args: ['memory', 'correct', song.id, '练夜曲终于不破音了，开心'] }) as { id: string };
    await recall.idle();
    assert.deepEqual(new Set((await recall.search('肖邦演奏', 8)).map(memory => memory.id)), new Set([corrected.id, habit.id, both.id]));
    assert.ok((await recall.search('肖邦演奏', 8, [], true)).some(memory => memory.id === song.id));
    await assert.rejects(recall.search('肖邦演奏', 8, [], false, AbortSignal.abort()));
    down = true;
    assert.deepEqual(new Set((await recall.search('dixiatielu', 8)).map(memory => memory.id)), new Set([repo.id, both.id]));
    assert.deepEqual(await recall.search('肖邦演奏', 8), []);
    assert.equal(store.logs(10).filter(log => log.kind === 'recall_error' && (log.data as { stage: string }).stage === 'search').length, 1);
  } finally { await recall.stop(); store.close(); }
});

test('the recall tool searches by meaning when embedding is on, and records what it found as sources', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const song = remember(store, '日记', '练夜曲的副歌又破音了，有点烦');
  const recall = new SemanticRecall(embeddingConfig(), store, topics());
  const f = fixture(undefined, store, recall);
  try {
    recall.start(); await recall.idle();
    const tool = f.tools.current().find(item => item.name === 'recall')!;
    assert.match(tool.description, /by meaning and by exact words/);
    assert.doesNotMatch(fixture().tools.current().find(item => item.name === 'recall')!.description, /by meaning/);
    f.brain.thought.lifeOnly = false; f.brain.thought.generation = store.settings().generation;
    const result = await tool.execute('call-1', { query: '夜曲练习' }, undefined);
    const found = JSON.parse((result.content[0] as { text: string }).text) as { id: string; matchedLine?: string }[];
    assert.deepEqual(found.map(memory => [memory.id, memory.matchedLine]), [[song.id, '练夜曲的副歌又破音了，有点烦']]);
    assert.ok(f.brain.thought.sources.has(song.id));
    // A search that found it counts as a deliberate recall, noted by ID alone.
    assert.deepEqual({ ...store.recalls(song.id), lastAt: 0 }, { spontaneous: 0, deliberate: 1, lastAt: 0 });
    assert.deepEqual(store.logs().find(log => log.kind === 'memory_recalled')?.data, { how: 'deliberate', memories: [{ id: song.id }] });
  } finally { await recall.stop(); store.close(); }
});

test('the embeddings client posts the model and texts and returns vectors in input order', async () => {
  const requests: { url: string; init: RequestInit }[] = [];
  let reply = (): Response => Response.json({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] });
  const client = new EmbeddingClient({ ...embeddingConfig().embedding, baseUrl: 'https://embed.example/v1/', model: 'm', apiKeyEnv: 'TEST_EMBEDDING_KEY' }, (async (url: string, init: RequestInit) => { requests.push({ url, init }); return reply(); }) as typeof fetch);
  process.env.TEST_EMBEDDING_KEY = 'secret';
  try {
    assert.deepEqual((await client.embed(['a', 'b'])).map(vector => [...vector]), [[1, 0], [0, 1]]);
    assert.equal(requests[0]!.url, 'https://embed.example/v1/embeddings');
    assert.equal((requests[0]!.init.headers as Record<string, string>).Authorization, 'Bearer secret');
    assert.deepEqual(JSON.parse(String(requests[0]!.init.body)), { model: 'm', input: ['a', 'b'] });
    reply = () => new Response('busy', { status: 503 });
    await assert.rejects(client.embed(['a']), (error: Error & { status?: number }) => error.status === 503 && /HTTP 503/.test(error.message));
    reply = () => Response.json({ data: [{ index: 0, embedding: [1, 0] }] });
    await assert.rejects(client.embed(['a', 'b']), /invalid format/);
    reply = () => Response.json({ data: [{ index: 0, embedding: [1, 0] }, { index: 1, embedding: [1] }] });
    await assert.rejects(client.embed(['a', 'b']), /invalid format/);
  } finally { delete process.env.TEST_EMBEDDING_KEY; }
});

test('a thought sees the memories its messages call up, with the matching line, instead of everything from the same group', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const song = remember(store, '日记', '晚上的小记：\n1. 练夜曲的副歌又破音了，有点烦\n2. 群友们一直在聊新番');
  remember(store, '午饭', '地铁请大家吃小笼包，说下次还请');
  const recall = new SemanticRecall(embeddingConfig(), store, topics());
  const f = fixture(undefined, store, recall);
  try {
    recall.start(); await recall.idle();
    event(store, '那首夜曲你练得怎么样了');
    await recall.idle();
    let seen: unknown;
    f.faux.setResponses([context => { seen = updates(context.messages as Message[]).at(-1)?.recalled; return answer('Remembered'); }]);
    await f.brain.run(store.claim(20)!);
    assert.deepEqual((seen as { id: string; matchedLine: string }[]).map(item => [item.id, item.matchedLine]), [[song.id, '1. 练夜曲的副歌又破音了，有点烦']]);
  } finally { await recall.stop(); store.close(); }
});

test('what comes to mind is counted once a thought, with how alike it was, and the count goes when the memory is forgotten', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const song = remember(store, '日记', '练夜曲的副歌又破音了，有点烦');
  const lunch = remember(store, '午饭', '地铁请大家吃小笼包，说下次还请');
  const recall = new SemanticRecall(embeddingConfig(), store, topics());
  const f = fixture(undefined, store, recall);
  const noted = () => store.logs(50).filter(log => log.kind === 'memory_recalled').reverse().map(log => log.data as { how: string; runId?: string; memories: { id: string; similarity?: number }[] });
  try {
    recall.start(); await recall.idle();
    event(store, '那首夜曲你练得怎么样了'); await recall.idle();
    // Two model calls in one thought read the same recollection; it came to mind once.
    f.faux.setResponses([answer(call('set_activity', { activity: 'Chatting' })), answer('Done')]);
    await f.brain.run(store.claim(20)!);
    assert.equal(f.faux.state.callCount, 2);
    assert.deepEqual({ ...store.recalls(song.id), lastAt: 0 }, { spontaneous: 1, deliberate: 0, lastAt: 0 });
    assert.equal(store.recalls(lunch.id), undefined);
    assert.equal(noted().length, 1);
    assert.deepEqual(noted()[0]!.memories.map(memory => memory.id), [song.id]);
    assert.ok(noted()[0]!.memories[0]!.similarity! >= embeddingConfig().embedding.threshold && noted()[0]!.runId);
    // The next thought it comes up in counts again; a thought nothing comes up in notes nothing.
    event(store, '夜曲的副歌怎么唱'); await recall.idle();
    f.faux.setResponses([answer('Again')]); await f.brain.run(store.claim(20)!);
    event(store, '今天天气不错'); await recall.idle();
    f.faux.setResponses([answer('Quiet')]); await f.brain.run(store.claim(20)!);
    assert.equal(store.recalls(song.id)?.spontaneous, 2); assert.equal(noted().length, 2);
    // Its text was never in the trace, and its count leaves with it (ADR-0003).
    assert.doesNotMatch(JSON.stringify(noted()), /夜曲|破音/);
    store.forget(song.id);
    assert.equal(store.recalls(song.id), undefined);
    assert.equal(Number(store.db.prepare('SELECT count(*) AS n FROM memory_recalls').get()!.n), 0);
  } finally { await recall.stop(); store.close(); }
});

test('adaptive threshold rescues strong low-baseline matches, suppresses high-baseline noise, and caps spontaneous notes', async () => {
  assert.equal(adaptiveThreshold([0.4, 0.5, 0.6], 0.65), 0.65, 'small corpora use the configured baseline');
  // Low background (median 0.42, small MAD): adaptive threshold drops to the clamped floor (0.56).
  const low = adaptiveThreshold([...Array.from({ length: 24 }, (_, i) => 0.40 + (i % 5) * 0.01), 0.59], 0.65);
  assert.ok(low < 0.60 && low >= 0.56, `expected low adaptive threshold, got ${low}`);
  // High background (median 0.61, MAD ~0.03): adaptive threshold rises above baseline up to the clamped ceiling (0.68).
  const high = adaptiveThreshold([...Array.from({ length: 24 }, (_, i) => 0.56 + (i % 5) * 0.025), 0.67], 0.65);
  assert.ok(high >= 0.67 && high <= 0.681, `expected high adaptive threshold, got ${high}`);

  // Spontaneous recall caps note/fiction to 1 slot so experiences are not crowded out.
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const note1 = remember(store, '日记一', '练夜曲副歌又卡壳了', 'note');
  const note2 = remember(store, '日记二', '今晚继续练夜曲副歌', 'note');
  const fiction = store.writeMemory({ kind: 'experience', fictional: true, title: '想象', content: '在月亮上练夜曲', importance: 6, sources: [] }, true);
  const exp = remember(store, '群聊', '群里聊起夜曲怎么唱', 'experience');
  const recall = new SemanticRecall(embeddingConfig({ limit: 3 }), store, topics());
  try {
    recall.start(); await recall.idle();
    const asked = event(store, '夜曲怎么样了');
    await recall.idle();
    const got = recall.recall([asked]).map(item => item.memory.id);
    assert.equal(got.filter(id => id === note1.id || id === note2.id || id === fiction.id).length, 1);
    assert.ok(got.includes(exp.id));
    // Deliberate search still returns both notes and the fictional episode.
    const searched = (await recall.search('夜曲练习', 8)).map(memory => memory.id);
    assert.ok(searched.includes(note1.id) && searched.includes(note2.id) && searched.includes(exp.id) && searched.includes(fiction.id));
  } finally { await recall.stop(); store.close(); }
});

test('quoted messages enrich incoming recall queries, long messages are truncated, and a rejected message does not wipe its batch', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const song = remember(store, '经历', '练夜曲的副歌又破音了，有点烦', 'experience');
  const embedder = topics('topics', texts => texts.some(text => text.includes('BAD_INPUT')) ? Object.assign(new Error('HTTP 422'), { status: 422 }) : undefined);
  const recall = new SemanticRecall(embeddingConfig(), store, embedder);
  try {
    recall.start(); await recall.idle();
    const original = store.receive(qqEvent({ key: 'q-orig', kind: 'message', at: Date.now(), text: '那首夜曲怎么样了', groupId: 100, actorId: 7, payload: { message_id: 777, message_type: 'group', message: [{ type: 'text', data: { text: '那首夜曲怎么样了' } }] } }, store))!;
    const reply = store.receive(qqEvent({ key: 'q-reply', kind: 'message', at: Date.now() + 100, text: '[Quoted message 777]确实', groupId: 100, actorId: 8, payload: { message_id: 778, message_type: 'group', message: [{ type: 'reply', data: { id: '777' } }, { type: 'text', data: { text: '确实' } }] } }, store))!;
    await recall.idle();
    assert.ok(original.id);
    assert.deepEqual(recall.recall([reply]).map(item => item.memory.id), [song.id]);
    assert.ok(embedder.calls.flat().includes('那首夜曲怎么样了 确实'));

    // One 422-rejected message in a burst is isolated; the sibling message still embeds and recall is not paused.
    const bad = event(store, 'BAD_INPUT 触发422');
    const longGood = event(store, `夜曲${'啊'.repeat(1500)}`);
    await recall.idle();
    assert.deepEqual(recall.recall([bad]), []);
    assert.deepEqual(recall.recall([longGood]).map(item => item.memory.id), [song.id]);
    assert.ok(embedder.calls.flat().some(text => text.startsWith('夜曲') && text.length === 1000));
    const errs = store.logs(20).filter(log => log.kind === 'recall_error').map(log => log.data as { eventId?: string });
    assert.ok(errs.some(err => err.eventId === bad.id));
  } finally { await recall.stop(); store.close(); }
});

test('fading gradually recedes old low-importance trivia from spontaneous recall while preserving high-importance, recalled, and deliberate recall', async () => {
  const DAY = 86_400_000;
  const now = Date.now();
  // Pure helper invariants: zero within grace period, grows with age, resists high importance and recalls, strictly bounded.
  assert.equal(fadingPenalty({ importance: 1, createdAt: now - 2 * DAY, spontaneous: 0, deliberate: 0 }, now), 0);
  const oldTrivia = fadingPenalty({ importance: 1, createdAt: now - 90 * DAY, spontaneous: 0, deliberate: 0 }, now);
  const oldImportant = fadingPenalty({ importance: 9, createdAt: now - 90 * DAY, spontaneous: 0, deliberate: 0 }, now);
  const oldRecalled = fadingPenalty({ importance: 1, createdAt: now - 90 * DAY, spontaneous: 3, deliberate: 2, lastRecalledAt: now - 5 * DAY }, now);
  assert.ok(oldTrivia > 0.08 && oldTrivia <= 0.11, `expected bounded trivia penalty, got ${oldTrivia}`);
  assert.ok(oldImportant < 0.02, `expected low high-importance penalty, got ${oldImportant}`);
  assert.ok(oldRecalled < oldTrivia / 4, `expected recalled memory to resist fading, got ${oldRecalled} vs ${oldTrivia}`);

  // End-to-end: cosine similarity 0.70 against threshold 0.65 -> old trivia fades out, while important & recalled stay in view.
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const embedder: Embedder = {
    model: 'fading-test',
    async embed(texts) {
      return texts.map(text => {
        if (text.includes('触发词')) return Float32Array.from([1, 0, 0]);
        if (text.includes('琐事') || text.includes('重要') || text.includes('常想')) return Float32Array.from([0.70, Math.sqrt(1 - 0.70 * 0.70), 0]);
        return Float32Array.from([0, 0, 1]);
      });
    },
  };
  const cfg = embeddingConfig({ model: 'fading-test', threshold: 0.65, searchThreshold: 0.55, limit: 5 });
  const recall = new SemanticRecall(cfg, store, embedder);
  try {
    const src = event(store, '旧消息', 200);
    const trivia = store.writeMemory({ kind: 'experience', title: '琐事', content: '九十天前的一点小琐事记录', importance: 1, sources: [src.id] }, false);
    const important = store.writeMemory({ kind: 'experience', title: '重要', content: '九十天前的一次重要约定记录', importance: 9, sources: [src.id] }, false);
    const recalled = store.writeMemory({ kind: 'experience', title: '常想', content: '九十天前但经常被提起的琐事', importance: 1, sources: [src.id] }, false);
    for (const m of [trivia, important, recalled]) store.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(now - 90 * DAY, m.id);
    store.db.prepare('INSERT INTO memory_recalls(memory_id,spontaneous,deliberate,last_at) VALUES (?,?,?,?)').run(recalled.id, 4, 2, now - 2 * DAY);
    recall.start(); await recall.idle();
    // Ask from a different group/actor so contextual boost is 0.
    const query = store.receive(qqEvent({ key: 'fade-q', kind: 'message', at: now, text: '聊聊触发词吧', groupId: 100, actorId: 8, payload: {} }, store))!;
    await recall.idle();
    const got = recall.recall([query], now).map(item => item.memory.id);
    assert.ok(!got.includes(trivia.id), 'old low-importance trivia should recede from spontaneous recall');
    assert.ok(got.includes(important.id), 'old high-importance memory should resist fading');
    assert.ok(got.includes(recalled.id), 'frequently/recently recalled memory should resist fading');
    // At day 1 (before fading), the trivia WOULD have come to mind spontaneously.
    assert.ok(recall.recall([query], now - 89 * DAY).some(item => item.memory.id === trivia.id));
    // Even after fading, deliberate recall still finds the trivia reliably!
    const deliberate = (await recall.search('触发词', 8)).map(memory => memory.id);
    assert.ok(deliberate.includes(trivia.id));
  } finally { await recall.stop(); store.close(); }
});

test('contextual boost gently prioritizes shared conversation and present/linked actors without isolating groups (ADR-0001)', async () => {
  const ctx = { conversations: new Set(['qq:900:group:100']), actors: new Set(['qq:user:7', 'telegram:user:42']) };
  assert.equal(contextBoost({ conversations: [], subjects: [] }, ctx), 0);
  assert.equal(contextBoost({ conversations: ['qq:900:group:100'], subjects: [] }, ctx), 0.015);
  assert.equal(contextBoost({ conversations: [], subjects: ['telegram:user:42'] }, ctx), 0.02);
  assert.equal(contextBoost({ conversations: ['qq:900:group:100'], subjects: ['qq:user:7'] }, ctx), 0.03);

  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  store.linkPersons('qq:user:7', 'telegram:user:42');
  const embedder: Embedder = {
    model: 'ctx-test',
    async embed(texts) {
      return texts.map(text => {
        if (text.includes('咖啡')) return Float32Array.from([1, 0, 0]);
        if (text.includes('远群强相关')) return Float32Array.from([0.92, Math.sqrt(1 - 0.92 * 0.92), 0]);
        if (text.includes('同人历史')) return Float32Array.from([0.74, Math.sqrt(1 - 0.74 * 0.74), 0]);
        if (text.includes('别群相近')) return Float32Array.from([0.75, Math.sqrt(1 - 0.75 * 0.75), 0]);
        return Float32Array.from([0, 1, 0]);
      });
    },
  };
  const cfg = embeddingConfig({ model: 'ctx-test', threshold: 0.65, limit: 2 });
  const recall = new SemanticRecall(cfg, store, embedder);
  try {
    const srcOther = store.receive(qqEvent({ key: 'ctx-other', kind: 'message', at: Date.now(), text: '别群聊过', groupId: 200, actorId: 8, payload: {} }, store))!;
    const srcSame = store.receive(qqEvent({ key: 'ctx-same', kind: 'message', at: Date.now(), text: '同群聊过', groupId: 100, actorId: 7, payload: {} }, store))!;
    const shared = store.writeMemory({ kind: 'experience', title: '同人历史', content: '同人历史里提过一起喝拿铁的事', importance: 5, subjects: ['qq:user:7'], sources: [srcSame.id] }, false);
    const nearOther = store.writeMemory({ kind: 'experience', title: '别群相近', content: '别群相近的话题里提过美式', importance: 5, subjects: ['qq:user:8'], sources: [srcOther.id] }, false);
    const strongOther = store.writeMemory({ kind: 'experience', title: '远群强相关', content: '远群强相关的手冲咖啡体验记录', importance: 5, subjects: ['qq:user:8'], sources: [srcOther.id] }, false);
    const unrelated = store.writeMemory({ kind: 'experience', title: '无关', content: '完全无关的雨天散步记录', importance: 5, subjects: ['qq:user:7'], sources: [srcSame.id] }, false);
    recall.start(); await recall.idle();
    // Telegram user 42 is linked to qq:user:7; asking from another chat still boosts shared history with qq:user:7, while strongOther (0.92) still ranks #1!
    const tgAsk = store.receive({
      key: 'tg-ctx-ask', kind: 'message', at: Date.now(), text: '今天想喝咖啡',
      source: { platform: 'telegram', accountId: '900', instance: 'tg_main', conversation: 'telegram:900:private:42', conversationType: 'private', actor: 'telegram:user:42', own: false, addressed: true, attention: 'normal' },
      payload: {},
    })!;
    await recall.idle();
    const got = recall.recall([tgAsk]).map(item => item.memory.id);
    assert.deepEqual(got, [strongOther.id, shared.id], 'strong cross-group memory ranks #1, and linked-actor shared history beats nearOther (0.74+0.02 > 0.75)');
    assert.ok(!got.includes(unrelated.id) && !got.includes(nearOther.id));
  } finally { await recall.stop(); store.close(); }
});

test('short-burst message aggregation combines consecutive same-actor messages within 45s and resets across gaps, other actors, self, or completed thoughts', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  // Needs BOTH "昨天" and "小笼包" to exceed threshold 0.65 (each alone scores 0.50).
  const embedder: Embedder = {
    model: 'burst-test',
    async embed(texts) {
      return texts.map(text => {
        const a = text.includes('昨天') ? 1 : 0;
        const b = text.includes('小笼包') ? 1 : 0;
        const c = a || b ? 0 : 1;
        return Float32Array.from([a, b, c]);
      });
    },
  };
  const cfg = embeddingConfig({ model: 'burst-test', threshold: 0.85, limit: 3 });
  const recall = new SemanticRecall(cfg, store, embedder);
  try {
    const shop = remember(store, '小笼包', '昨天大家推荐了春熙路老字号小笼包店', 'experience');
    recall.start(); await recall.idle();
    const t0 = Date.now();
    const say = (key: string, text: string, actorId: number, at: number) =>
      store.receive(qqEvent({ key, kind: 'message', at, text, groupId: 100, actorId, payload: {} }, store))!;

    // Fragmented two-line burst within 45s: neither message alone reaches 0.85 (each is 0.707), combined reaches 1.0!
    const m1 = say('b1', '昨天那个', 7, t0);
    const m2 = say('b2', '你说的那家小笼包店', 7, t0 + 8_000);
    await recall.idle();
    assert.deepEqual(recall.recall([m1]), []);
    assert.deepEqual(recall.recall([m1, m2]).map(item => item.memory.id), [shop.id]);
    assert.deepEqual(recall.recall([m2]).map(item => item.memory.id), [shop.id]);

    // Gap > 45s does NOT aggregate.
    const m3 = say('b3', '昨天那个', 7, t0 + 100_000);
    const m4 = say('b4', '你说的那家小笼包店', 7, t0 + 150_000);
    await recall.idle();
    assert.deepEqual(recall.recall([m3, m4]), []);

    // Intervening message from another actor breaks the burst.
    const m5 = say('b5', '昨天那个', 7, t0 + 200_000);
    say('b5-other', '插句话', 8, t0 + 202_000);
    const m6 = say('b6', '你说的那家小笼包店', 7, t0 + 204_000);
    await recall.idle();
    assert.deepEqual(recall.recall([m5, m6]), []);

    // Intervening message from self breaks the burst.
    const m7 = say('b7', '昨天那个', 7, t0 + 300_000);
    say('b7-self', '怎么啦', 900, t0 + 302_000);
    const m8 = say('b8', '你说的那家小笼包店', 7, t0 + 304_000);
    await recall.idle();
    assert.deepEqual(recall.recall([m7, m8]), []);

    // Once a burst is observed/processed by a thought, the next turn starts fresh.
    const m9 = say('b9', '昨天那个', 7, t0 + 400_000);
    store.acknowledge(store.claim(20)!.batchId);
    const m10 = say('b10', '你说的那家小笼包店', 7, t0 + 403_000);
    await recall.idle();
    assert.deepEqual(recall.recall([m10]), []);
    void m9;
  } finally { await recall.stop(); store.close(); }
});

test('memoriesInView unifies cross-platform linked person impressions under one logical person budget (ADR-0001)', () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  try {
    const cfg = embeddingConfig();
    cfg.development.personChars = 25;
    cfg.development.people = 2;
    const qqMsg = store.receive(qqEvent({ key: 'link-qq', kind: 'message', at: 1000, text: 'hi from qq', groupId: 100, actorId: 7, payload: {} }, store), true)!;
    const tgMsg = store.receive({
      key: 'link-tg', kind: 'message', at: 2000, text: 'hi from tg',
      source: { platform: 'telegram', accountId: '900', instance: 'tg_main', conversation: 'telegram:900:private:42', conversationType: 'private', actor: 'telegram:user:42', own: false, addressed: true, attention: 'normal' },
      payload: {},
    }, true)!;
    const otherMsg = store.receive(qqEvent({ key: 'link-other', kind: 'message', at: 3000, text: 'hi from other', groupId: 100, actorId: 8, payload: {} }, store), true)!;

    // Link a 3-way cycle: qq:user:7 <-> telegram:user:42 <-> discord:user:99 <-> qq:user:7.
    store.linkPersons('qq:user:7', 'telegram:user:42');
    store.linkPersons('telegram:user:42', 'discord:user:99');
    store.linkPersons('discord:user:99', 'qq:user:7');

    const impQQ = store.writeMemory({ kind: 'impression', title: 'QQ印象', content: 'QQ上爱聊夜曲的老朋友', importance: 9, scope: 'person:qq:user:7', sources: [qqMsg.id] }, false);
    const impTG = store.writeMemory({ kind: 'impression', title: 'TG印象', content: 'TG上常分享摄影作品', importance: 7, scope: 'person:telegram:user:42', sources: [tgMsg.id] }, false);
    const impDC = store.writeMemory({ kind: 'impression', title: 'DC印象', content: 'Discord上经常一起打联机游戏', importance: 4, scope: 'person:discord:user:99', sources: [qqMsg.id] }, false);
    const impOther = store.writeMemory({ kind: 'impression', title: 'P8印象', content: '爱吃小笼包', importance: 6, scope: 'person:qq:user:8', sources: [otherMsg.id] }, false);

    // When telegram:user:42 speaks alone, impressions from ALL linked refs are unified and budgeted to personChars=25.
    const viewTG = memoriesInView(cfg, store, undefined, [tgMsg]);
    assert.deepEqual(viewTG.development.map(m => m.id).sort(), [impQQ.id, impTG.id].sort(), 'top two entries fit within 25 chars (11 + 10 <= 25)');
    assert.deepEqual(viewTG.listed.map(m => m.id), [impDC.id], 'overflow entry goes into impressionIndex');

    // When BOTH qq:user:7 and telegram:user:42 appear with qq:user:8, linked accounts take only ONE of development.people=2 slots (so P8 still fits) and emit no duplicates.
    const viewBoth = memoriesInView(cfg, store, undefined, [otherMsg, qqMsg, tgMsg]);
    const devIds = viewBoth.development.map(m => m.id);
    assert.equal(new Set(devIds).size, devIds.length, 'no duplicate impressions');
    assert.deepEqual(new Set(devIds), new Set([impQQ.id, impTG.id, impOther.id]));
    assert.deepEqual(viewBoth.listed.map(m => m.id), [impDC.id]);
  } finally { store.close(); }
});

test('failed or retried thoughts do not increment memory_recalls until a turn actually succeeds', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const song = remember(store, '日记', '练夜曲的副歌又破音了，有点烦');
  const recall = new SemanticRecall(embeddingConfig(), store, topics());
  const f = fixture(undefined, store, recall);
  const noted = () => store.logs(50).filter(log => log.kind === 'memory_recalled');
  try {
    recall.start(); await recall.idle();
    event(store, '那首夜曲你练得怎么样了');
    await recall.idle();
    // Simulate repeated failed thoughts retrying the same pending observation (like a gateway/tool-history error loop).
    for (let i = 0; i < 3; i++) {
      f.faux.setResponses([answer('', { stopReason: 'error', errorMessage: 'A tool result is missing its corresponding model action.' })]);
      await assert.rejects(f.brain.run(store.claim(20)!), /missing its corresponding model action/);
      store.releaseClaims();
    }
    assert.equal(store.recalls(song.id), undefined, 'failed thoughts must not record memory_recalls');
    assert.equal(noted().length, 0, 'failed thoughts must not log memory_recalled trace entries');
    // Once a retry finally completes cleanly, the recollection is counted exactly once.
    f.faux.setResponses([answer('终于好了')]);
    await f.brain.run(store.claim(20)!);
    assert.equal(store.recalls(song.id)?.spontaneous, 1);
    assert.equal(noted().length, 1);
  } finally { await recall.stop(); store.close(); }
});

test('4xx-rejected messages and in-flight embeddings are not re-queued on claim, releaseClaims, or acknowledge broadcasts', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  let releaseInFlight!: () => void;
  const inFlightGate = new Promise<void>(resolve => { releaseInFlight = resolve; });
  let inFlightStarted!: () => void;
  const inFlightReady = new Promise<void>(resolve => { inFlightStarted = resolve; });
  const calls: string[][] = [];
  const embedder: Embedder = {
    model: 'reject-loop-test',
    async embed(texts) {
      calls.push([...texts]);
      if (texts.some(t => t.includes('SLOW_MSG'))) {
        inFlightStarted();
        await inFlightGate;
      }
      if (texts.some(t => t.includes('BAD_422'))) {
        throw Object.assign(new Error('The embedding request failed: HTTP 422.'), { status: 422 });
      }
      return texts.map(() => Float32Array.from([1, 0, 0]));
    },
  };
  const recall = new SemanticRecall(embeddingConfig({ model: 'reject-loop-test' }), store, embedder);
  try {
    recall.start(); await recall.idle();
    // 1. A 422-rejected message followed by another actor (evicting it from bursts) must never be retried on claim/releaseClaims/acknowledge.
    const t0 = Date.now();
    const bad = store.receive(qqEvent({ key: 'r-bad', kind: 'message', at: t0, text: 'BAD_422 测试', groupId: 100, actorId: 7, payload: {} }, store))!;
    store.receive(qqEvent({ key: 'r-other', kind: 'message', at: t0 + 1000, text: '另一个人说话', groupId: 100, actorId: 8, payload: {} }, store))!;
    await recall.idle();
    const callsAfterFirst = calls.length;
    const badErrors = () => store.logs(50).filter(log => log.kind === 'recall_error' && (log.data as { eventId?: string }).eventId === bad.id);
    assert.equal(badErrors().length, 1);

    for (let i = 0; i < 4; i++) {
      store.claim(20);
      store.releaseClaims();
    }
    store.acknowledge(store.claim(20)!.batchId);
    await recall.idle();
    assert.equal(calls.length, callsAfterFirst, '422-rejected message must not trigger new embedding calls on status broadcasts');
    assert.equal(badErrors().length, 1, '422-rejected message must log recall_error only once');

    // 2. An in-flight message evicted from bursts by another actor must not be duplicated when claim() broadcasts its status.
    const slow = store.receive(qqEvent({ key: 'r-slow', kind: 'message', at: t0 + 5000, text: 'SLOW_MSG 正在嵌入', groupId: 100, actorId: 7, payload: {} }, store))!;
    await inFlightReady;
    store.receive(qqEvent({ key: 'r-evict', kind: 'message', at: t0 + 6000, text: '打断连发', groupId: 100, actorId: 8, payload: {} }, store))!;
    store.claim(20);
    store.releaseClaims();
    releaseInFlight();
    await recall.idle();
    const slowCalls = calls.flat().filter(text => text.includes('SLOW_MSG'));
    assert.equal(slowCalls.length, 1, 'in-flight message must not be re-queued on claim/releaseClaims');
    assert.equal(recall.queries([slow]).length, 1);
  } finally { await recall.stop(); store.close(); }
});

test('only explicit historical searches backfill inactive versions after an embedding model change', async () => {
  const store = new Store(':memory:');
  const cfg = embeddingConfig({ model: 'one', searchThreshold: 0.8 });
  cfg.database = ':memory:';
  const { inspectHealth } = await import('../src/health.js');
  const mapped = (model: string, calls: string[][]): Embedder => ({
    model,
    async embed(texts) {
      calls.push(texts);
      // Different embedding spaces: reusing an old vector would rank the opposite topic.
      return texts.map(text => Float32Array.from(/cello|strings/.test(text) === (model === 'one') ? [1, 0] : [0, 1]));
    },
  });
  const item = remember(store, 'Music', 'cello', 'experience');
  let recall = new SemanticRecall(cfg, store, mapped('one', []));
  try {
    recall.start();
    await recall.idle();
    const active = store.writeMemory({ kind: 'experience', title: 'Hike', content: 'mountain', importance: 6, sources: item.sources, supersedes: item.id }, false);
    await recall.idle();
    assert.deepEqual(store.search('strings', 8, [], true), []);
    assert.equal((await recall.search('strings', 8, [], true))[0]?.id, item.id);
    await recall.stop();

    cfg.embedding.model = 'two';
    const calls: string[][] = [];
    recall = new SemanticRecall(cfg, store, mapped('two', calls));
    recall.start();
    await recall.idle();
    assert.equal(recall.loadedVectorMemoryCount, 1);
    assert.deepEqual(await recall.search('strings', 8), []);
    assert.deepEqual(vectorRows(store), [[active.id, 'two']]);
    assert.ok(!calls.flat().some(text => text.includes('cello')));
    const before = inspectHealth(cfg, store);
    assert.equal(before.embeddings.unindexedCount, 0);
    assert.equal(before.embeddings.totalMemories, 1);
    assert.equal(before.embeddings.indexedMemories, 1);
    assert.equal((await recall.search('strings', 8, [], true))[0]?.matchedLine, 'cello');
    assert.equal((await recall.search('trail', 8))[0]?.id, active.id);
    assert.equal(recall.loadedVectorMemoryCount, 1);
    assert.equal(inspectHealth(cfg, store).embeddings.indexedMemories, 1);
    await recall.stop();
    recall = new SemanticRecall(cfg, store, mapped('two', calls));
    recall.start();
    await recall.idle();
    assert.equal((await recall.search('strings', 8, [], true))[0]?.id, item.id);
    assert.equal(calls.flat().filter(text => text.includes('cello')).length, 1);
    assert.equal(recall.loadedVectorMemoryCount, 1);
    store.forget(item.id);
    assert.deepEqual(await recall.search('strings', 8, [], true), []);
    assert.ok(!store.memoryVectors('two').some(row => row.memoryId === item.id));
  } finally { await recall.stop(); store.close(); }
});

test('a historical search has a bounded backfill and never revives an item forgotten between batches', async () => {
  const store = new Store(':memory:');
  const cfg = embeddingConfig();
  cfg.database = ':memory:';
  const inactive = (content: string) => {
    const item = remember(store, 'Archived', content, 'habit');
    store.retireMemory(item.id);
    return item;
  };
  const old = inactive('夜曲 archive');
  const longest = inactive(Array.from({ length: 40 }, (_, i) => '夜曲 line number ' + i).join('\n'));
  const embedder = topics();
  const recall = new SemanticRecall(cfg, store, embedder);
  try {
    recall.start();
    await recall.idle();
    assert.deepEqual(embedder.calls, []);
    await recall.search('夜曲', 8, [], true);
    assert.equal(embedder.calls.length, 5, 'one query plus four batches');
    assert.equal(store.memoryVectors('topics', { memoryIds: [longest.id] }).length, 40);
    assert.equal(store.memoryVectors('topics', { memoryIds: [old.id] }).length, 0);
    await recall.search('夜曲', 8, [], true);
    assert.equal(store.memoryVectors('topics', { memoryIds: [old.id] }).length, 1);
    assert.equal(recall.loadedVectorMemoryCount, 0);
  } finally { await recall.stop(); }
  const removed = inactive(Array.from({ length: 20 }, (_, i) => '夜曲 private detail ' + i).join('\n'));
  const during = topics('topics', texts => {
    if (texts.some(t => t.includes('private detail 0'))) store.forget(removed.id);
    return undefined;
  });
  const next = new SemanticRecall(cfg, store, during);
  try {
    next.start();
    await next.idle();
    const hits = await next.search('夜曲', 8, [], true);
    assert.ok(!hits.some(hit => hit.id === removed.id));
    assert.ok(!store.memory(removed.id));
    assert.ok(!during.calls.flat().some(text => text.includes('private detail 10')));
    assert.deepEqual(store.memoryVectors('topics', { memoryIds: [removed.id] }), []);
    assert.equal(next.loadedVectorMemoryCount, 0);
  } finally { await next.stop(); store.close(); }
});

test('historical lookup keeps lexical results on unavailable vectors and omits retired items from health warnings', async () => {
  const store = new Store(':memory:');
  const cfg = embeddingConfig();
  cfg.database = ':memory:';
  const item = remember(store, 'Archive', 'retained line', 'habit');
  store.log('recall_error', { stage: 'memory', memoryId: item.id, message: 'rejected' });
  store.retireMemory(item.id);
  const { inspectHealth } = await import('../src/health.js');
  const recall = new SemanticRecall(cfg, store, topics('topics', texts => texts.includes('retained') ? undefined : new Error('offline')));
  try {
    recall.start();
    await recall.idle();
    assert.deepEqual((await recall.search('retained', 8, [], true)).map(hit => hit.id), [item.id]);
    assert.equal(recall.loadedVectorMemoryCount, 0);
    assert.equal(inspectHealth(cfg, store).embeddings.rejectedCount, 0);
    assert.deepEqual(await recall.search('retained', 8), []);
  } finally { await recall.stop(); store.close(); }
});

test('concurrent historical searches after model switch share backfill, isolate single-waiter cancellation, retry transient failure and respect model switch/stop', async () => {
  const { fauxAssistantMessage: answer, fauxToolCall: call } = await import('@earendil-works/pi-ai');
  const { fixture } = await import('./helpers.js');
  const store = new Store(':memory:', true);
  const cfg = embeddingConfig({ model: 'model-v1', searchThreshold: 0.8 });
  cfg.database = ':memory:';
  const mOldA = remember(store, 'OldA', 'cello concerto rehearsal', 'experience');
  const mOldB = remember(store, 'OldB', 'telescope aurora watching', 'experience');
  store.acknowledge(store.claim(10)!.batchId);
  store.writeMemory({ kind: 'experience', title: 'NewA', content: 'hiking trail', importance: 6, sources: mOldA.sources, supersedes: mOldA.id }, false);
  store.writeMemory({ kind: 'experience', title: 'NewB', content: 'bakery bread', importance: 6, sources: mOldB.sources, supersedes: mOldB.id }, false);

  const vectorOf = (text: string) =>
    /cello|symphony/i.test(text) ? Float32Array.from([1, 0, 0])
      : /telescope|stargaze/i.test(text) ? Float32Array.from([0, 1, 0])
        : Float32Array.from([0, 0, 1]);

  let recall = new SemanticRecall(cfg, store, { model: 'model-v1', embed: async texts => texts.map(vectorOf) });
  recall.start();
  await recall.idle();
  await recall.stop();

  // Switch to model-v2 with gated historical backfill to prove concurrent PiBrain queries await shared backfill
  // while keeping query embedding concurrent.
  cfg.embedding.model = 'model-v2';
  let inFlightQueries = 0, peakQueries = 0, historicalEmbedCalls = 0;
  let releaseFill!: () => void;
  const fillStarted = new Promise<void>(resolve => { releaseFill = resolve; });
  let unblockFill!: () => void;
  const fillGate = new Promise<void>(resolve => { unblockFill = resolve; });
  let gateArmed = true;

  const v2Embedder: Embedder = {
    model: 'model-v2',
    async embed(texts, signal) {
      signal?.throwIfAborted();
      const isHistoricalDoc = texts.some(t => t.startsWith('OldA：') || t.startsWith('OldB：'));
      if (isHistoricalDoc) {
        historicalEmbedCalls++;
        if (gateArmed) {
          gateArmed = false;
          releaseFill();
          await fillGate;
        }
      } else if (texts.some(t => /symphony|stargaze/.test(t))) {
        inFlightQueries++;
        peakQueries = Math.max(peakQueries, inFlightQueries);
        await new Promise(r => setTimeout(r, 15));
        inFlightQueries--;
      }
      signal?.throwIfAborted();
      return texts.map(vectorOf);
    },
  };
  recall = new SemanticRecall(cfg, store, v2Embedder);
  const f = fixture(undefined, store, recall);
  f.cfg.embedding = cfg.embedding;
  try {
    recall.start();
    await recall.idle();
    assert.equal(recall.loadedVectorMemoryCount, 2);

    // 1. Concurrent PiBrain parallel recall({ historical: true }) calls: BOTH find their pure-semantic targets!
    event(store, 'Find both old memories by meaning');
    let q1Ids: string[] = [], q2Ids: string[] = [];
    f.faux.setResponses([
      answer([
        call('recall', { query: 'symphony', historical: true }, { id: 'q1' }),
        call('recall', { query: 'stargaze', historical: true }, { id: 'q2' }),
      ]),
      ctx => {
        const r1 = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'q1');
        const r2 = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'q2');
        q1Ids = r1?.role === 'toolResult' && r1.content[0]?.type === 'text' ? JSON.parse(r1.content[0].text).map((x: any) => x.id) : [];
        q2Ids = r2?.role === 'toolResult' && r2.content[0]?.type === 'text' ? JSON.parse(r2.content[0].text).map((x: any) => x.id) : [];
        return answer('Done');
      },
    ]);
    const runPromise = f.brain.run(store.claim(10)!);
    await fillStarted;
    unblockFill();
    await runPromise;
    assert.ok(peakQueries >= 2, 'concurrent query embeddings stay parallel');
    assert.ok(q1Ids.includes(mOldA.id), 'first concurrent historical query finds OldA');
    assert.ok(q2Ids.includes(mOldB.id), 'second concurrent historical query waits for backfill and finds OldB');
    assert.equal(historicalEmbedCalls, 2, 'each missing historical memory embedded once');
  } finally {
    unblockFill();
    await recall.stop();
  }

  // 2. Single-waiter cancellation must not abort peer waiter; transient failure clears for retry; model switch & stop clean up.
  const mOldC = remember(store, 'OldC', 'glacier kayak expedition', 'experience');
  store.writeMemory({ kind: 'experience', title: 'NewC', content: 'city tram', importance: 6, sources: mOldC.sources, supersedes: mOldC.id }, false);
  let failOnce = true;
  let fillCStarted!: () => void;
  const cStarted = new Promise<void>(r => { fillCStarted = r; });
  let releaseC!: () => void;
  const cGate = new Promise<void>(r => { releaseC = r; });
  let currentModel = 'model-v3';
  const dynamicEmbedder: Embedder = {
    get model() { return currentModel; },
    async embed(texts, signal) {
      signal?.throwIfAborted();
      if (texts.some(t => t.includes('OldC'))) {
        if (failOnce) { failOnce = false; throw new Error('temporary 503'); }
        fillCStarted();
        await cGate;
      }
      signal?.throwIfAborted();
      return texts.map(t => /glacier|kayak|fjord/i.test(t) ? Float32Array.from([1, 0, 0]) : Float32Array.from([0, 1, 0]));
    },
  };
  cfg.embedding.model = 'model-v3';
  const recall3 = new SemanticRecall(cfg, store, dynamicEmbedder);
  try {
    recall3.start();
    await recall3.idle();
    // Transient failure during shared backfill reports incomplete backlog and retries cleanly next time.
    const failed = await recall3.searchWithStatus('fjord', 8, [], true);
    assert.equal(failed.hits.length, 0);
    assert.ok(failed.unindexedHistoricalCount > 0, 'transient backfill failure reports incomplete backlog');
    assert.equal(failed.historicalProgressed, false);

    // Waiter 1 aborts while Waiter 2 stays alive: Waiter 2 still completes and finds OldC!
    const ac1 = new AbortController();
    const p1 = recall3.searchWithStatus('fjord', 8, [], true, ac1.signal);
    const p2 = recall3.searchWithStatus('fjord', 8, [], true);
    await cStarted;
    ac1.abort();
    await assert.rejects(p1);
    releaseC();
    const res2 = await p2;
    assert.ok(res2.hits.some(h => h.id === mOldC.id), 'peer waiter survives single-waiter cancellation');

    // Model switch mid-flight does not write stale vectors; stop() settles cleanly.
    const mOldD = remember(store, 'OldD', 'volcano observatory log', 'experience');
    store.writeMemory({ kind: 'experience', title: 'NewD', content: 'library desk', importance: 6, sources: mOldD.sources, supersedes: mOldD.id }, false);
    let dStarted!: () => void;
    const dReady = new Promise<void>(r => { dStarted = r; });
    let releaseD!: () => void;
    const dGate = new Promise<void>(r => { releaseD = r; });
    currentModel = 'model-v4';
    const recall4 = new SemanticRecall(cfg, store, {
      get model() { return currentModel; },
      async embed(texts, signal) {
        signal?.throwIfAborted();
        if (texts.some(t => t.includes('OldD'))) { dStarted(); await dGate; }
        signal?.throwIfAborted();
        return texts.map(() => Float32Array.from([1, 0, 0]));
      },
    });
    try {
      recall4.start();
      await recall4.idle();
      const pendingStop = recall4.searchWithStatus('lava', 8, [], true);
      await dReady;
      currentModel = 'model-v5';
      releaseD();
      await pendingStop;
      assert.equal(store.memoryVectors('model-v4', { memoryIds: [mOldD.id] }).length, 0, 'stale model-v4 vector not saved after switch');
    } finally {
      releaseD();
      await recall4.stop();
    }
  } finally {
    releaseC();
    await recall3.stop();
    store.close();
  }
});

test('HISTORY_BATCHES backlog reports incomplete historical index across multi-batch, reverse-order and serial searches until drained', async () => {
  const { fauxAssistantMessage: answer, fauxToolCall: call } = await import('@earendil-works/pi-ai');
  const { fixture } = await import('./helpers.js');
  const store = new Store(':memory:', true);
  const cfg = embeddingConfig({ model: 'batch-v2', searchThreshold: 0.8 });
  cfg.database = ':memory:';
  const baseAt = Date.now() - 60_000;
  // Create 6 retired historical memories (exceeding HISTORY_BATCHES=4): oldest (#0) is aurora, newest (#5) is lantern.
  const topicsList = [
    'aurora polar lights',
    'botanical orchid glasshouse',
    'ceramic kiln glaze',
    'desert canyon dune',
    'espresso roast grinder',
    'lantern festival harbor',
  ];
  const ids: string[] = [];
  for (let i = 0; i < topicsList.length; i++) {
    const m = remember(store, `Hist${i}`, topicsList[i]!, 'habit');
    store.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(baseAt + i * 1000, m.id);
    store.retireMemory(m.id);
    ids.push(m.id);
  }
  const embedder: Embedder = {
    model: 'batch-v2',
    async embed(texts) {
      return texts.map(t => {
        if (/aurora|northern/i.test(t)) return Float32Array.from([1, 0, 0]);
        if (/lantern|harbor|pier/i.test(t)) return Float32Array.from([0, 1, 0]);
        return Float32Array.from([0, 0, 1]);
      });
    },
  };
  const recall = new SemanticRecall(cfg, store, embedder);
  const f = fixture(undefined, store, recall);
  f.cfg.embedding = cfg.embedding;
  try {
    recall.start();
    await recall.idle();
    event(store, 'Find oldest aurora and newest lantern across history');
    let turn1Oldest: any = null, turn1Newest: any = null, turn2Oldest: any = null, turn3RepeatBlocked = false;
    f.faux.setResponses([
      // Reverse-order concurrent search: oldest (#0) searched alongside newest (#5).
      answer([
        call('recall', { query: 'northern', historical: true }, { id: 'old1' }),
        call('recall', { query: 'pier', historical: true }, { id: 'new1' }),
      ]),
      ctx => {
        const rOld = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'old1');
        const rNew = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'new1');
        turn1Oldest = JSON.parse((rOld as any).content[0].text);
        turn1Newest = JSON.parse((rNew as any).content[0].text);
        // Repeat the exact same historical search on Turn 2 to drain remaining 2 memories!
        return answer(call('recall', { query: 'northern', historical: true }, { id: 'old2' }));
      },
      ctx => {
        const rOld2 = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'old2');
        turn2Oldest = JSON.parse((rOld2 as any).content[0].text);
        // Once drained (unindexedHistoricalCount === 0), a 3rd identical call must be blocked by skipRepeated!
        return answer(call('recall', { query: 'northern', historical: true }, { id: 'old3' }));
      },
      ctx => {
        const rOld3 = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'old3');
        turn3RepeatBlocked = Boolean(rOld3?.role === 'toolResult' && rOld3.isError);
        return answer('Done');
      },
    ]);
    await f.brain.run(store.claim(10)!);
    // Pass 1 indexed newest 4 (#5..#2): newest matched, oldest not yet indexed -> MUST warn incomplete (2 remaining)!
    assert.equal(turn1Oldest.historicalIndexIncomplete, true);
    assert.equal(turn1Oldest.unindexedHistoricalCount, 2);
    assert.deepEqual(turn1Oldest.memories, []);
    assert.equal(turn1Newest.historicalIndexIncomplete, true);
    assert.equal(turn1Newest.unindexedHistoricalCount, 2);
    assert.ok(turn1Newest.memories.some((m: any) => m.id === ids[5]));
    // Pass 2 drained remaining 2 (#1..#0): returns normal array containing oldest (#0)!
    assert.ok(Array.isArray(turn2Oldest), 'once drained, recall returns plain array');
    assert.ok(turn2Oldest.some((m: any) => m.id === ids[0]), 'pure-semantic match finds oldest memory on pass 2');
    // Pass 3 was blocked & terminated by skipRepeated (so Turn 4 handler never ran and callCount === 3).
    assert.equal(f.faux.state.callCount, 3, 'repeating after index is complete is blocked by skipRepeated');
    assert.equal(turn3RepeatBlocked, false);
  } finally {
    await recall.stop();
    store.close();
  }
});

for (const order of ['forward', 'reverse'] as const) {
  for (const cut of ['before-save', 'mid-backfill'] as const) {
    test(`handoff F-02 deterministic gate (${order}, ${cut}): real PiBrain parallel historical queries hit both targets on turn 1, embed each once, and isolate single-waiter abort`, async () => {
      const store = new Store(':memory:');
      const cfg = embeddingConfig({ searchThreshold: 0.5 });
      cfg.embedding.model = 'embed-v1';
      // Strictly orthogonal 4D vectors with zero lexical overlap between queries and memories.
      const vectorOf = (text: string) => {
        if (/alpha_old|query_one/i.test(text)) return Float32Array.from([1, 0, 0, 0]);
        if (/beta_old|query_two/i.test(text)) return Float32Array.from([0, 1, 0, 0]);
        if (/alpha_new/i.test(text)) return Float32Array.from([0, 0, 1, 0]);
        return Float32Array.from([0, 0, 0, 1]);
      };

      // 1. Create M1 and M2 under embed-v1 and supersede both so they become historical.
      const r1 = new SemanticRecall(cfg, store, { model: 'embed-v1', embed: async texts => texts.map(vectorOf) });
      const m1 = remember(store, 'M1', 'alpha_old unique archive', 'experience');
      store.writeMemory({ kind: 'experience', title: 'M1-new', content: 'alpha_new replacement', importance: 6, sources: m1.sources, supersedes: m1.id }, false);
      const m2 = remember(store, 'M2', 'beta_old unique archive', 'experience');
      store.writeMemory({ kind: 'experience', title: 'M2-new', content: 'beta_new replacement', importance: 6, sources: m2.sources, supersedes: m2.id }, false);
      // Acknowledge setup events so recall.observe does not embed setup chat lines.
      while (true) { const b = store.claim(50); if (!b) break; store.acknowledge(b.batchId); }
      r1.start();
      await r1.idle();
      await r1.stop();

      // Confirm zero lexical hits for both pure-semantic queries.
      assert.deepEqual(store.search('query_one', 8, [], true), []);
      assert.deepEqual(store.search('query_two', 8, [], true), []);

      // 2. Switch to embed-v2 with deterministic event gates (zero sleep racing).
      cfg.embedding.model = 'embed-v2';
      const firstQuery = order === 'forward' ? 'query_one' : 'query_two';
      const secondQuery = order === 'forward' ? 'query_two' : 'query_one';
      const embedCounts = new Map<string, number>();
      let activeTools = 0, peakConcurrentTools = 0;

      const gateReached = deferred();
      const releaseFill = deferred();
      const secondQueryEmbedded = deferred();
      const firstQueryStarted = deferred();
      let observedM2PersistedAtCut = false;
      let observedM1MissingAtCut = false;

      const v2Embedder: Embedder = {
        model: 'embed-v2',
        async embed(texts, signal) {
          signal?.throwIfAborted();
          const isM1 = texts.some(t => t.startsWith('M1：'));
          const isM2 = texts.some(t => t.startsWith('M2：'));
          if (isM1) embedCounts.set('M1', (embedCounts.get('M1') ?? 0) + 1);
          if (isM2) embedCounts.set('M2', (embedCounts.get('M2') ?? 0) + 1);

          if (texts.length === 1 && texts[0] === firstQuery) {
            firstQueryStarted.resolve();
            return [vectorOf(firstQuery)];
          }
          if (texts.length === 1 && texts[0] === secondQuery) {
            // Ensure first query has reached the target backfill point before second query enters fillHistoricalIndex!
            await gateReached.promise;
            observedM2PersistedAtCut = store.memoryVectors('embed-v2', { memoryIds: [m2.id] }).length > 0;
            observedM1MissingAtCut = store.memoryVectors('embed-v2', { memoryIds: [m1.id] }).length === 0;
            secondQueryEmbedded.resolve();
            return [vectorOf(secondQuery)];
          }
          if (cut === 'before-save' && isM2) {
            // Hold BEFORE saving M2 (missingHistoricalMemories order is [M2, M1]).
            gateReached.resolve();
            await releaseFill.promise;
          } else if (cut === 'mid-backfill' && isM1) {
            // M2 has already been persisted to memory_vectors; hold mid-embed of M1!
            gateReached.resolve();
            await releaseFill.promise;
          }
          signal?.throwIfAborted();
          return texts.map(vectorOf);
        },
      };

      const r2 = new SemanticRecall(cfg, store, v2Embedder);
      const f = fixture(undefined, store, r2);
      f.cfg.embedding = cfg.embedding;
      f.brain.agent.subscribe(ev => {
        if (ev.type === 'tool_execution_start' && ev.toolName === 'recall') {
          activeTools++;
          peakConcurrentTools = Math.max(peakConcurrentTools, activeTools);
        } else if (ev.type === 'tool_execution_end' && ev.toolName === 'recall') {
          activeTools--;
        }
      });

      try {
        r2.start();
        await r2.idle();
        event(store, 'Parallel historical semantic search');
        let rOneIds: string[] = [], rTwoIds: string[] = [];
        f.faux.setResponses([
          answer([
            call('recall', { query: firstQuery, historical: true }, { id: 'c1' }),
            call('recall', { query: secondQuery, historical: true }, { id: 'c2' }),
          ]),
          ctx => {
            const firstRes = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'c1');
            const secondRes = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'c2');
            const firstIds = firstRes?.role === 'toolResult' && firstRes.content[0]?.type === 'text' ? JSON.parse(firstRes.content[0].text).map((x: any) => x.id) : [];
            const secondIds = secondRes?.role === 'toolResult' && secondRes.content[0]?.type === 'text' ? JSON.parse(secondRes.content[0].text).map((x: any) => x.id) : [];
            rOneIds = order === 'forward' ? firstIds : secondIds;
            rTwoIds = order === 'forward' ? secondIds : firstIds;
            return answer('Done');
          },
        ]);

        const runPromise = f.brain.run(store.claim(10)!);
        await firstQueryStarted.promise;
        await secondQueryEmbedded.promise;
        // Let the second query enter fillHistoricalIndex and wait on the shared promise before releasing the gate.
        await new Promise<void>(resolve => setImmediate(resolve));
        releaseFill.resolve();
        await runPromise;

        assert.ok(peakConcurrentTools >= 2, 'PiBrain must run both recall calls concurrently');
        if (cut === 'before-save') {
          assert.equal(observedM2PersistedAtCut, false, 'before-save cut: M2 must not be persisted yet');
          assert.equal(observedM1MissingAtCut, true, 'before-save cut: M1 must not be persisted yet');
        } else {
          assert.equal(observedM2PersistedAtCut, true, 'mid-backfill cut: M2 must already be persisted');
          assert.equal(observedM1MissingAtCut, true, 'mid-backfill cut: M1 must still be mid-embed');
        }
        assert.deepEqual(rOneIds, [m1.id], 'Q1 must hit M1 on first turn');
        assert.deepEqual(rTwoIds, [m2.id], 'Q2 must hit M2 on first turn');
        assert.equal(embedCounts.get('M1'), 1, 'M1 must be embedded exactly once');
        assert.equal(embedCounts.get('M2'), 1, 'M2 must be embedded exactly once');
      } finally {
        releaseFill.resolve();
        await r2.stop();
        store.close();
      }
    });
  }
}

test('handoff F-02: aborting one concurrent recall tool waiter mid-backfill does not disrupt peer recall tool waiter', async () => {
  const store = new Store(':memory:');
  const cfg = embeddingConfig({ searchThreshold: 0.5 });
  cfg.embedding.model = 'embed-v1';
  const vectorOf = (text: string) => {
    if (/alpha_old|query_one/i.test(text)) return Float32Array.from([1, 0, 0, 0]);
    if (/beta_old|query_two/i.test(text)) return Float32Array.from([0, 1, 0, 0]);
    return Float32Array.from([0, 0, 1, 0]);
  };
  const r1 = new SemanticRecall(cfg, store, { model: 'embed-v1', embed: async texts => texts.map(vectorOf) });
  const m1 = remember(store, 'M1', 'alpha_old abort test', 'experience');
  store.writeMemory({ kind: 'experience', title: 'M1-new', content: 'newer 1', importance: 6, sources: m1.sources, supersedes: m1.id }, false);
  const m2 = remember(store, 'M2', 'beta_old abort test', 'experience');
  store.writeMemory({ kind: 'experience', title: 'M2-new', content: 'newer 2', importance: 6, sources: m2.sources, supersedes: m2.id }, false);
  while (true) { const b = store.claim(50); if (!b) break; store.acknowledge(b.batchId); }
  r1.start(); await r1.idle(); await r1.stop();

  cfg.embedding.model = 'embed-v2';
  const m1GateReached = deferred();
  const releaseM1 = deferred();
  const embedCounts = new Map<string, number>();
  const r2 = new SemanticRecall(cfg, store, {
    model: 'embed-v2',
    async embed(texts, signal) {
      signal?.throwIfAborted();
      if (texts.some(t => t.startsWith('M1：'))) {
        embedCounts.set('M1', (embedCounts.get('M1') ?? 0) + 1);
        m1GateReached.resolve();
        await releaseM1.promise;
      } else if (texts.some(t => t.startsWith('M2：'))) {
        embedCounts.set('M2', (embedCounts.get('M2') ?? 0) + 1);
      }
      signal?.throwIfAborted();
      return texts.map(vectorOf);
    },
  });
  const f = fixture(undefined, store, r2);
  f.cfg.embedding = cfg.embedding;
  try {
    r2.start();
    await r2.idle();
    f.brain.thought.lifeOnly = false;
    const recallTool = f.tools.current().find(t => t.name === 'recall')!;
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    // Waiter 1 starts backfill (M2 saved, pauses on M1); Waiter 2 joins mid-backfill; Waiter 1 aborts!
    const p1 = recallTool.execute('w1', { query: 'query_two', historical: true }, ac1.signal);
    await m1GateReached.promise;
    const p2 = recallTool.execute('w2', { query: 'query_one', historical: true }, ac2.signal);
    await new Promise<void>(resolve => setImmediate(resolve));
    ac1.abort();
    await assert.rejects(p1);
    releaseM1.resolve();
    const res2 = await p2;
    const parsed2 = JSON.parse((res2.content[0] as { text: string }).text);
    assert.deepEqual(parsed2.map((x: any) => x.id), [m1.id], 'surviving waiter still hits M1 after peer abort');
    assert.equal(embedCounts.get('M1'), 1);
    assert.equal(embedCounts.get('M2'), 1);
  } finally {
    releaseM1.resolve();
    await r2.stop();
    store.close();
  }
});
