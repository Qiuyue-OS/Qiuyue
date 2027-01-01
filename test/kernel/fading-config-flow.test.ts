import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readMemoryFading } from '../../src/config.js';
import { SemanticRecall, memoriesInView, memoriesInViewAsync, type RecallReranker } from '../../src/recall.js';
import type { RerankRequest } from '../../src/recall-rerank.js';
import { replay } from '../../src/replay.js';
import { Store } from '../../src/store.js';
import { LifeReader } from '../../src/webui/reader.js';
import { embeddingConfig, topics } from '../helpers/embedding-helpers.js';
import { event } from '../helpers/runtime.js';

const DAY = 86_400_000;
const now = Date.now();

function episode(store: Store, source: string, age: number, title: string) {
  const memory = store.writeMemory({
    title, kind: 'experience', content: title + ' jasmine original', description: 'Short account',
    importance: 5, sources: [source],
  }, false);
  store.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(now - age * DAY, memory.id);
  return memory;
}

for (const mode of ['vector', 'rerank', 'fallback']) {
  test(`custom half-life and detail thresholds apply on the ${mode} path`, async t => {
    const requests: RerankRequest[] = [];
    const reranker: RecallReranker | undefined = mode === 'vector' ? undefined : {
      model: 'synthetic',
      async select(request) {
        requests.push(request);
        if (mode === 'fallback') throw new Error('simulated timeout');
        return { selectedIds: request.candidates.map(c => c.memory.id), latencyMs: 1 };
      },
    };
    const cfg = embeddingConfig({ limit: 8, threshold: 0.65, ...(reranker && { rerank: {
      enabled: true, baseUrl: 'https://unused.invalid', model: reranker.model, apiKeyEnv: 'NO_KEY',
      timeoutMs: 1000, candidates: 18, disableThinking: true, generateDescriptions: false,
    } }) });
    cfg.memory.fading = readMemoryFading({ normalHalfLifeDays: 4, fullThreshold: 0.9, summaryThreshold: 0.6, cueThreshold: 0.25 });
    const store = new Store(':memory:', true, cfg.timeZone, cfg.memory.fading);
    const recall = new SemanticRecall(cfg, store, {
      model: 'synthetic',
      async embed(texts) { return texts.map(text => Float32Array.from(text.startsWith('Lexical') ? [0, 1] : [1, 0])); },
    }, reranker);
    t.after(async () => { await recall.stop(); store.close(); });
    const source = event(store, 'Source');
    store.acknowledge(store.claim(1)!.batchId);
    // At the configured half-life these have strengths 1, .84, .59 and .18.
    const full = episode(store, source.id, 0, 'Park');
    const summary = episode(store, source.id, 1, 'Kiosk');
    const cue = episode(store, source.id, 3, 'Stairs');
    const dormant = episode(store, source.id, 10, 'River');
    const lexical = episode(store, source.id, 3, 'Lexical');
    recall.start();
    const trigger = event(store, 'jasmine');
    await recall.idle();
    const view = await memoriesInViewAsync(cfg, store, recall, [trigger], now);
    assert.deepEqual(view.recalled.map(hit => [hit.memory.id, hit.memory.content]), [
      [full.id, full.content], [summary.id, summary.description], [cue.id, cue.title],
      ...(mode === 'rerank' ? [[lexical.id, lexical.title]] : []),
    ]);
    if (reranker) {
      assert.equal(requests.length, 1);
      const candidates = requests[0]!.candidates;
      assert.ok(!candidates.some(c => c.memory.id === dormant.id));
      const textOnly = candidates.find(c => c.memory.id === lexical.id);
      assert.equal(textOnly?.source, 'lexical');
      assert.equal(textOnly?.snippet, lexical.title);
    }
    assert.equal((await recall.search('jasmine', 8)).find(item => item.id === dormant.id)?.content, dormant.content);
  });
}

test('spontaneous and deliberate ranking weights independently control relevance versus familiarity', async () => {
  for (const weight of [0, 1]) {
    const cfg = embeddingConfig({ limit: 2, threshold: 0.65 });
    cfg.memory.fading = readMemoryFading({ recallWeightFloor: weight, deliberateWeight: weight });
    const store = new Store(':memory:', true, cfg.timeZone, cfg.memory.fading);
    const recall = new SemanticRecall(cfg, store, {
      model: 'synthetic',
      async embed(texts) { return texts.map(text => Float32Array.from(text.startsWith('Recent') ? [0.8, 0.6] : [1, 0])); },
    });
    try {
      const source = event(store, 'Source');
      store.acknowledge(store.claim(1)!.batchId);
      const exact = episode(store, source.id, 21, 'Earlier');
      const recent = episode(store, source.id, 0, 'Recent');
      recall.start();
      const query = event(store, 'orchard');
      await recall.idle();
      assert.equal(recall.recall([query], now)[0]?.memory.id, weight ? exact.id : recent.id);
      assert.equal((await recall.search(query.text, 2))[0]?.id, weight ? recent.id : exact.id);
      assert.equal((await recall.search(query.text, 2, [], true))[0]?.id, exact.id);
    } finally { await recall.stop(); store.close(); }
  }
});

test('existing entries follow the selected profile consistently in recall, management and replay', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fading-profile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'life.sqlite');
  const seed = new Store(path);
  const person = 'chat:user:7';
  const source = event(seed, '天气');
  seed.acknowledge(seed.claim(1)!.batchId);
  const trip = episode(seed, source.id, 21, '天气');
  const fact = seed.writeMemory({ kind: 'impression', scope: 'person:' + person, title: 'Jasmine',
    content: 'Likes jasmine tea', importance: 5, sources: [source.id] }, false);
  seed.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(now - 21 * DAY, fact.id);
  const earned = episode(seed, source.id, 80, '初春天气');
  const reinforcedAt = now - 30 * DAY;
  seed.db.prepare('UPDATE memories SET stability_days=120,last_reinforced_at=? WHERE id=?').run(reinforcedAt, earned.id);
  seed.db.prepare(`INSERT INTO memory_changes(memory_id,at,operation,stability_days,last_reinforced_at,active)
    VALUES (?,?,'confirm',120,?,1)`).run(earned.id, reinforcedAt, reinforcedAt);
  const trigger = event(seed, '今天天气怎么样');
  seed.close();

  const embedder = topics();
  for (const [settings, tripDetail, impressionDetail, earnedDetail] of [
    [{ normalHalfLifeDays: 4, understandingMultiplier: 1, highHalfLifeDays: 5, veryHighHalfLifeDays: 6, maxHalfLifeDays: 7 }, 'dormant', 'dormant', 'dormant'],
    [{ normalHalfLifeDays: 4, understandingMultiplier: 4 }, 'dormant', 'summary', 'full'],
    [{ normalHalfLifeDays: 60 }, 'full', 'full', 'full'],
    [{}, 'summary', 'summary', 'full'],
  ] as const) {
    const cfg = embeddingConfig();
    cfg.memory.fading = readMemoryFading(settings);
    const store = new Store(path, true, cfg.timeZone, cfg.memory.fading);
    const recall = new SemanticRecall(cfg, store, embedder);
    try {
      recall.start();
      const current = event(store, trigger.text);
      await recall.idle();
      const view = memoriesInView(cfg, store, recall, [current], now);
      const item = view.recalled.find(hit => hit.memory.id === trip.id);
      assert.equal(item ? item.memory.detail ?? 'full' : 'dormant', tripDetail);
      assert.equal(view.recalled.some(hit => hit.memory.id === earned.id), earnedDetail === 'full');
      const whole = impressionDetail === 'full', listed = impressionDetail === 'summary';
      assert.equal(view.development.some(m => m.id === fact.id), whole);
      assert.equal(view.listed.some(m => m.id === fact.id), listed);
      const reader = new LifeReader(path, cfg);
      const tripView = reader.memory(trip.id), factView = reader.memory(fact.id), earnedView = reader.memory(earned.id);
      assert.equal(tripView?.recallDetail, tripDetail);
      assert.equal(tripView?.halfLifeDays, cfg.memory.fading.normalHalfLifeDays);
      assert.equal(factView?.recallDetail, impressionDetail);
      assert.equal(factView?.halfLifeDays, cfg.memory.fading.normalHalfLifeDays * cfg.memory.fading.understandingMultiplier);
      assert.equal(earnedView?.recallDetail, earnedDetail);
      assert.equal(earnedView?.halfLifeDays, earnedDetail === 'dormant' ? 7 : 120);
      assert.equal(store.memory(earned.id)?.stabilityDays, 120);
      const personEntry = reader.people().people.find(p => p.personRef === person);
      assert.deepEqual([personEntry?.inViewCount, personEntry?.foldedCount], [Number(whole), Number(listed)]);
      const profile = reader.personDetail(person)?.impressions[0];
      assert.deepEqual([profile?.inView, profile?.listed], [whole, listed]);
    } finally { await recall.stop(); store.close(); }
    const report = await replay(path, cfg, embedder, [
      { id: 'trip', triggers: [trigger.id], gold: [trip.id], query: trip.title },
      { id: 'fact', triggers: [trigger.id], gold: [fact.id], query: fact.title },
      { id: 'earned', triggers: [trigger.id], gold: [earned.id], query: earned.title },
    ]);
    assert.deepEqual(report.results.map(r => r.outcome), [
      tripDetail === 'dormant' ? 'findable' : 'recalled',
      impressionDetail === 'full' ? 'supplied' : impressionDetail === 'summary' ? 'listed' : 'findable',
      earnedDetail === 'full' ? 'recalled' : 'findable',
    ]);
  }
});
