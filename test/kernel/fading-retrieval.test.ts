import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { fauxAssistantMessage as answer, fauxToolCall as call } from '@earendil-works/pi-ai';
import { buildRuntimeSnapshot } from '../../src/brain-observation.js';
import { SemanticRecall, memoriesInView, memoriesInViewAsync, type RecallReranker } from '../../src/recall.js';
import type { RerankRequest } from '../../src/recall-rerank.js';
import { Store } from '../../src/store.js';
import { embeddingConfig } from '../helpers/embedding-helpers.js';
import { event, fixture } from '../helpers/runtime.js';

const DAY = 86_400_000;
const now = Date.now();

function scenario(t: TestContext, reranker?: RecallReranker) {
  const config = embeddingConfig({ limit: 8, threshold: 0.65, ...(reranker && { rerank: {
    enabled: true, baseUrl: 'https://unused.invalid', model: reranker.model, apiKeyEnv: 'NO_KEY', timeoutMs: 1000,
    candidates: 18, disableThinking: true, generateDescriptions: false,
  } }) });
  config.memory.recentEvents = 0;
  const store = new Store(':memory:');
  const source = event(store, 'An independent source');
  store.acknowledge(store.claim(1)!.batchId);
  const write = (age: number, title: string, options: Partial<Parameters<Store['writeMemory']>[0]> = {}) => {
    const entry = store.writeMemory({ kind: 'experience', title, content: title + ' hidden-body', description: 'A concise account',
      subjects: ['hidden-actor'], importance: 5, sources: [source.id], ...options }, false);
    store.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(now - age * DAY, entry.id);
    return entry;
  };
  const recall = new SemanticRecall(config, store, {
    model: 'synthetic',
    // Identical vector scores leave ordering up to strength. The lexical branch must cope without vector help too.
    async embed(texts) { return texts.map(text => Float32Array.from(text.includes('LexOnly') ? [0, 1] : [1, 0])); },
  }, reranker);
  t.after(async () => { await recall.stop(); store.close(); });
  return { config, store, recall, write };
}

test('semantic recall ranks equal matches by strength and limits detail without losing deliberate search', async t => {
  const { store, recall, config, write } = scenario(t);
  const dormant = write(90, 'Retired railway station');
  const cue = write(30, 'A quiet train');
  const summary = write(14, 'First crossing');
  const clear = write(1, 'New route');
  recall.start();
  const observation = event(store, 'How was the trip?');
  await recall.idle();
  const view = memoriesInView(config, store, recall, [observation], now);
  assert.deepEqual(view.recalled.map(({ memory }) => memory.id), [clear.id, summary.id, cue.id]);
  const runtime = buildRuntimeSnapshot({ config, store, observations: [observation], memoryView: view });
  const items = runtime.recalled as Record<string, unknown>[];
  assert.match(String(items[0]?.content), /hidden-body/);
  assert.equal(items[1]?.content, 'A concise account');
  assert.equal(items[1]?.createdAt, new Date(now - 14 * DAY).toISOString().slice(0, 7));
  assert.deepEqual(items[1]?.subjects, ['hidden-actor']);
  assert.doesNotMatch(JSON.stringify(items[1]), /hidden-body|matchedLine/);
  assert.equal(items[2]?.detail, 'cue');
  assert.doesNotMatch(JSON.stringify(items[2]), /hidden-|concise|matchedLine|stabilityDays|strengthScale/);
  assert.doesNotMatch(JSON.stringify(runtime), /Retired railway/);
  const found = await recall.search(dormant.title, 6);
  assert.equal(found.find(entry => entry.id === dormant.id)?.content, dormant.content);
  assert.equal(store.memory(cue.id)?.content, cue.content);
});

for (const route of ['vector', 'rerank', 'fallback'] as const) {
  test(`specific evidence permits at most one dormant cue on ${route}, including an impression beyond the index`, async t => {
    const requests: RerankRequest[] = [];
    const { config, store, recall, write } = scenario(t, route === 'vector' ? undefined : {
      model: 'reranker',
      async select(request) {
        requests.push(request);
        if (route === 'fallback') throw new Error('offline');
        return { selectedIds: request.candidates.map(item => item.memory.id), latencyMs: 1 };
      },
    });
    const diary = write(120, 'Whispering Sands');
    const impression = write(120, '雾海茶社的故事', { kind: 'impression', scope: 'person:chat:user:7', standing: false });
    const other = write(120, 'Unrelated old memory', { content: 'Last time I said a silver mirror was at the lake.' });
    const dated = write(120, 'Earlier walk', { content: 'Saw Alicia at Yuelin on 2025-02-12.' });
    recall.start();
    const view = async (text: string) => {
      const trigger = event(store, text);
      await recall.idle();
      return memoriesInViewAsync(config, store, recall, [trigger], now);
    };
    const ordinary = await view('Hi, how are you?');
    assert.deepEqual([ordinary.recalled, ordinary.development, ordinary.listed], [[], [], []]);
    const triggered = await view('记得雾海茶社的故事吗？');
    assert.deepEqual(triggered.recalled.map(item => item.memory.id), [impression.id]);
    assert.doesNotMatch(JSON.stringify(triggered), /hidden-|concise account/);
    const both = await view('雾海茶社的故事 or Whispering Sands?');
    assert.equal(both.recalled.length, 1);
    assert.ok([diary.id, impression.id].includes(both.recalled[0]!.memory.id));
    assert.deepEqual((await view('You said “a silver mirror was at the lake”')).recalled.map(item => item.memory.id), [other.id]);
    assert.deepEqual((await view('2025年2月12日 Yuelin Alicia')).recalled.map(item => item.memory.id), [dated.id]);
    if (route !== 'vector') {
      assert.ok(requests.length);
      for (const { candidates } of requests) {
        assert.equal(candidates.length, 1);
        assert.doesNotMatch(JSON.stringify(candidates), /hidden-|concise account|a silver mirror/);
      }
    }
  });
}

test('lexical candidates respect dormancy, and a delayed reranker cannot revive retired or weakened entries', async t => {
  let mutate: () => void = () => {};
  const requests: RerankRequest[] = [];
  const { config, store, recall, write } = scenario(t, {
    model: 'fake',
    async select(request) {
      requests.push(request);
      mutate();
      return { selectedIds: request.candidates.map(c => c.memory.id), latencyMs: 1 };
    },
  });
  const dormant = write(120, 'LexOnly anniversary', { content: 'LexOnly hidden-body codename' });
  const faded = write(30, 'LexOnly concert', { content: 'LexOnly hidden-body codename' });
  const fresh = write(1, 'LexOnly story', { content: 'LexOnly visible codename' });
  const visible = write(1, 'Standing request', { kind: 'impression', scope: 'person:chat:user:7', standing: true });
  recall.start();
  const trigger = event(store, 'codename');
  await recall.idle();
  const view = () => memoriesInViewAsync(config, store, recall, [trigger], now);
  const first = await view();
  assert.equal(first.recalled.some(item => item.memory.id === dormant.id), false);
  const candidate = requests[0]?.candidates.find(item => item.memory.id === faded.id);
  assert.equal(candidate?.source, 'lexical');
  assert.doesNotMatch(JSON.stringify(candidate), /hidden-|concise account/);
  assert.equal(first.development[0]?.id, visible.id);
  mutate = () => { store.retireMemory(visible.id); store.retireMemory(faded.id); store.weakenMemory(fresh.id); };
  const after = await view();
  assert.deepEqual(after.recalled, []);
  assert.deepEqual(after.development, []);
  assert.ok(store.memory(fresh.id)?.active);
});

test('dormant impressions and practices fade without evicting boundaries or losing storage budget', t => {
  const { config, store, write } = scenario(t);
  const scope = 'person:chat:user:7';
  const writeFact = (title: string, standing: boolean) => write(360, title, { kind: 'impression', scope, standing });
  const faded = writeFact('Old preference', false);
  const standing = writeFact('Standing boundary', true);
  config.development.personChars = 5;
  write(1, 'A competing fact', { kind: 'impression', scope, importance: 10, standing: false, content: 'Fact' });
  const stalePractice = write(300, 'Old greeting', { kind: 'practice', scope: 'global' });
  const habit = write(300, 'Habit', { kind: 'habit', scope: 'global' });
  config.development.entryChars = 100;
  config.development.scopeChars = 120;
  const trigger = event(store);
  const current = () => buildRuntimeSnapshot({
    config, store, observations: [trigger], memoryView: memoriesInView(config, store, undefined, [trigger], now),
  });
  const snapshot = current();
  assert.doesNotMatch(JSON.stringify(snapshot), /Old preference|Old greeting/);
  assert.match(JSON.stringify(snapshot.impressions), /Standing boundary hidden-body/);
  assert.match(JSON.stringify(snapshot.myHabits), /Habit hidden-body/);
  const budgets = snapshot.developmentBudgets as { scope: string; used: number }[];
  assert.equal(budgets.find(item => item.scope === scope)?.used, standing.content.length + faded.content.length + 'Fact'.length);
  assert.equal(budgets.find(item => item.scope === 'global' && item.used === stalePractice.content.length)?.used, stalePractice.content.length);
  store.weakenMemory(habit.id);
  assert.doesNotMatch(JSON.stringify(current().myHabits), /hidden-body/);
  store.weakenMemory(habit.id);
  assert.deepEqual(current().myHabits, []);
});

test('a steered thought cannot add a second dormant cue before starting a new thought', async t => {
  const { store, recall, write } = scenario(t);
  const second = write(150, 'Marble clocktower');
  const first = write(300, 'Seaglass observatory');
  const f = fixture(undefined, store, recall);
  f.cfg.memory.recentEvents = 0;
  recall.start();
  event(store, 'Remember Seaglass observatory?');
  await recall.idle();
  f.faux.setResponses([
    async context => {
      assert.ok(JSON.stringify(context.messages).includes(first.id));
      event(store, 'Marble clocktower too?', 200);
      await recall.idle();
      assert.ok(await f.brain.steer(store.claim(10)!));
      return answer(call('set_activity', { activity: 'Walk' }));
    },
    context => {
      assert.ok(!JSON.stringify(context.messages).includes(second.id));
      return answer('Done');
    },
  ]);
  await f.brain.run(store.claim(10)!);
  assert.equal(store.recalls(first.id)?.spontaneous, 1);
  assert.equal(store.recalls(second.id), undefined);
  event(store, 'Marble clocktower again?', 200);
  await recall.idle();
  f.faux.setResponses([context => { assert.ok(JSON.stringify(context.messages).includes(second.id)); return answer('Done'); }]);
  await f.brain.run(store.claim(10)!);
});
