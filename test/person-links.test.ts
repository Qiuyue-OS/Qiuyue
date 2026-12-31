import { legacyV04 } from './legacy-v04/store.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fauxAssistantMessage as answer, fauxToolCall as call, type Message } from '@earendil-works/pi-ai';
import { Store } from '../src/store.js';
import { readTraceRows } from '../src/store/queries.js';
import { Monitor } from '../src/monitor.js';
import { canonicalLinkPair, normalizePersonRef } from '../src/store/person-links.js';
import { controlCommands, handleControl, requestControl } from '../src/control.js';
import { memoriesInView, SemanticRecall } from '../src/recall.js';
import { buildRuntimeSnapshot } from '../src/brain-observation.js';
import { applyRuntimeUpdate, parseRuntimeMessage } from '../src/runtime-context.js';
import { embeddingConfig, topics } from './embedding-helpers.js';
import { config, fixture, qqEvent } from './helpers.js';

const A = 'discord:user:7', B = 'telegram:user:42', C = 'qqbot:user:alice', D = 'local:user:visitor';
const pair = { refA: A, refB: B, reason: 'The two accounts continued the same introduction.' };
const scope = { scope: `person:${B}` };
const query = { query: '新番', subjects: [B] };
function observe(store: Store, actor: string, text: string, room: 'private' | 'group' = 'private', processed = true) {
  const [platform, , id] = actor.split(':');
  return store.receive({
    key: crypto.randomUUID(), kind: 'message', at: Date.now(), text, payload: {},
    source: {
      platform: platform!, accountId: '900', instance: `${platform}_main`, actor, own: false, addressed: true, attention: 'normal',
      conversation: `${platform}:900:${room}:${room === 'group' ? '123' : id}`, conversationType: room,
    },
  }, processed)!;
}
function acquaintance(store: Store) {
  const src = observe(store, A, 'Private statement: I drink jasmine tea.');
  const impression = store.writeMemory({
    kind: 'impression', scope: `person:${A}`, title: 'Tea', content: 'Likes jasmine tea', importance: 8, sources: [src.id],
  }, false);
  return { src, impression };
}
async function invoke(f: ReturnType<typeof fixture>, name: string, args: Record<string, unknown>) {
  f.brain.thought.lifeOnly = false; // Direct calls here simulate a social thought.
  const tool = f.tools.current().find(item => item.name === name)!;
  const result = await tool.execute('test', args);
  const block = result.content[0];
  assert.ok(block?.type === 'text');
  return JSON.parse(block.text);
}
const changes = (store: Store) => store.logs(100).filter(log => ['person_linked', 'person_unlinked'].includes(log.kind));
const provenance = (store: Store) => store.db.prepare('SELECT provenance FROM person_links WHERE person_a=? AND person_b=?').get(A, B)?.provenance;

test('person_links validates canonical refs, deduplicates undirected pairs, and resolves cyclic components safely', () => {
  assert.equal(normalizePersonRef('qq:user:123'), 'qq:user:123');
  assert.equal(normalizePersonRef('person:telegram:user:456'), 'telegram:user:456');
  assert.deepEqual(canonicalLinkPair('telegram:user:456', 'person:qq:user:123'), ['qq:user:123', 'telegram:user:456']);
  assert.throws(() => normalizePersonRef('123'), /Invalid person reference/);
  assert.throws(() => normalizePersonRef('person:global'), /Invalid person reference/);
  assert.throws(() => canonicalLinkPair('qq:user:123', 'person:qq:user:123'), /Cannot link a person reference to itself/);

  const store = new Store(':memory:');
  try {
    assert.deepEqual(store.linkedPersons('qq:user:123'), ['qq:user:123']);
    assert.deepEqual(store.listPersonLinks(), { links: [], groups: [] });

    // Undirected & idempotent creation.
    const first = store.linkPersons('telegram:user:456', 'qq:user:123');
    assert.equal(first.created, true);
    assert.deepEqual([first.personA, first.personB], ['qq:user:123', 'telegram:user:456']);
    assert.deepEqual(first.group, ['qq:user:123', 'telegram:user:456']);
    const duplicate = store.linkPersons('person:qq:user:123', 'person:telegram:user:456');
    assert.equal(duplicate.created, false);

    // Transitive link + explicit cycle (A-B-C-A) plus a separate component (D-E).
    store.linkPersons('telegram:user:456', 'discord:user:789');
    store.linkPersons('discord:user:789', 'qq:user:123');
    store.linkPersons('qq:user:1', 'telegram:user:2');

    assert.deepEqual(store.linkedPersons('telegram:user:456'), ['telegram:user:456', 'discord:user:789', 'qq:user:123']);
    assert.deepEqual(store.linkedPersons('person:qq:user:1'), ['qq:user:1', 'telegram:user:2']);
    const listed = store.listPersonLinks();
    assert.equal(listed.links.length, 4);
    assert.deepEqual(listed.groups, [
      ['discord:user:789', 'qq:user:123', 'telegram:user:456'],
      ['qq:user:1', 'telegram:user:2'],
    ]);

    // Unlink works regardless of argument order; removing one edge of the triangle keeps connectivity, removing two splits it.
    assert.equal(store.unlinkPersons('discord:user:789', 'qq:user:123').removed, true);
    assert.equal(store.unlinkPersons('qq:user:123', 'discord:user:789').removed, false);
    assert.deepEqual(store.linkedPersons('qq:user:123'), ['qq:user:123', 'discord:user:789', 'telegram:user:456']);
    assert.equal(store.unlinkPersons('telegram:user:456', 'discord:user:789').removed, true);
    assert.deepEqual(store.linkedPersons('qq:user:123'), ['qq:user:123', 'telegram:user:456']);
    assert.deepEqual(store.linkedPersons('discord:user:789'), ['discord:user:789']);
  } finally { store.close(); }
});

test('only the main model can link and unlink, and only operator changes bump generation', async () => {
  assert.ok(controlCommands.includes('person'));
  const f = fixture();
  try {
    for (const name of ['link_person', 'unlink_person']) {
      assert.equal(f.tools.declared().find(tool => tool.name === name)?.executionMode, 'sequential');
    }
    assert.ok(!f.reviewTools.current().some(tool => /person.*link|link.*person/i.test(tool.name)));

    const gen0 = f.store.settings().generation;
    const linked = handleControl(f.store, { args: ['person', 'link', 'qq:user:123', 'telegram:user:456'] }) as { created: boolean; group: string[] };
    assert.equal(linked.created, true);
    assert.deepEqual(linked.group, ['qq:user:123', 'telegram:user:456']);
    assert.equal(f.store.settings().generation, gen0 + 1);

    // Repeating an existing link is a no-op and does not bump generation.
    const repeat = handleControl(f.store, { args: ['person', 'link', 'person:telegram:user:456', 'person:qq:user:123'] }) as { created: boolean };
    assert.equal(repeat.created, false);
    assert.equal(f.store.settings().generation, gen0 + 1);

    // List all and list for one specific ref.
    const all = handleControl(f.store, { args: ['person', 'list'] }) as { links: unknown[]; groups: string[][] };
    assert.equal(all.links.length, 1);
    assert.deepEqual(all.groups, [['qq:user:123', 'telegram:user:456']]);
    const one = handleControl(f.store, { args: ['person', 'list', 'person:telegram:user:456'] }) as { person: string; linked: string[] };
    assert.deepEqual(one, { person: 'telegram:user:456', linked: ['telegram:user:456', 'qq:user:123'] });

    // Unlink bumps generation once.
    const unlinked = handleControl(f.store, { args: ['person', 'unlink', 'telegram:user:456', 'qq:user:123'] }) as { removed: boolean };
    assert.equal(unlinked.removed, true);
    assert.equal(f.store.settings().generation, gen0 + 2);
    const missing = handleControl(f.store, { args: ['person', 'unlink', 'telegram:user:456', 'qq:user:123'] }) as { removed: boolean };
    assert.equal(missing.removed, false);
    assert.equal(f.store.settings().generation, gen0 + 2);

    // Usage errors.
    assert.throws(() => handleControl(f.store, { args: ['person'] }), /Usage: person link/);
    assert.throws(() => handleControl(f.store, { args: ['person', 'link', 'qq:user:123'] }), /Usage: person link/);
    assert.throws(() => handleControl(f.store, { args: ['person', 'unlink', 'qq:user:123'] }), /Usage: person unlink/);
    assert.throws(() => handleControl(f.store, { args: ['person', 'link', 'bad-ref', 'qq:user:123'] }), /Invalid person reference/);
  } finally { f.store.close(); }

  // Works offline via requestControl against an existing SQLite database.
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-person-ctrl-'));
  try {
    const cfg = config();
    cfg.database = join(dir, 'life.sqlite');
    cfg.socket = join(dir, 'control.sock');
    new Store(cfg.database).close();
    const res = await requestControl(cfg, { args: ['person', 'link', 'qq:user:10', 'telegram:user:20'] }) as { created: boolean };
    assert.equal(res.created, true);
    const listed = await requestControl(cfg, { args: ['person', 'list'] }) as { groups: string[][] };
    assert.deepEqual(listed.groups, [['qq:user:10', 'telegram:user:20']]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('links require observed actors, retain original private sources and expose only relevant direct pairs', async () => {
  const f = fixture();
  const { store } = f;
  try {
    const { src, impression } = acquaintance(store);
    observe(store, A, `My other account is ${B}`);
    await assert.rejects(invoke(f, 'link_person', pair), /observed actor/);
    const b = observe(store, B, 'I also use the other account');
    f.brain.thought.triggers.add(b.id);
    store.setSetting('paused', true);
    await assert.rejects(invoke(f, 'link_person', pair), /paused/);
    store.setSetting('paused', false);
    for (const invalid of [{ refA: '7' }, { refB: `person:${A}` }, { reason: ' ' }, { sources: ['m:missing'] }]) {
      await assert.rejects(invoke(f, 'link_person', { ...pair, ...invalid }), /Invalid person|itself|reason|Source/);
    }
    assert.deepEqual(changes(store), []);
    assert.deepEqual(store.listPersonLinks().links, []);
    const generation = store.settings().generation;
    assert.equal((await invoke(f, 'link_person', pair)).created, true);
    assert.equal(store.settings().generation, generation);
    assert.deepEqual(JSON.parse(String(provenance(store))), { via: 'agent', sourceIds: [b.id] });
    assert.deepEqual(memoriesInView(f.cfg, store, undefined, [b]).development, [impression]);
    assert.equal((await invoke(f, 'recall', query))[0].id, impression.id);
    store.linkPersons(B, C);
    store.linkPersons(D, 'discord:user:99');
    const group = observe(store, B, 'Hello everyone', 'group');
    const runtime = buildRuntimeSnapshot({ config: f.cfg, store, observations: [group] });
    assert.deepEqual(runtime.personLinks, [{ personA: A, personB: B }, { personA: C, personB: B }]);
    assert.deepEqual((runtime.impressions as { conversations: string[] }[])[0]!.conversations, [src.source!.conversation]);
    const [found] = await invoke(f, 'recall', { id: impression.id });
    assert.deepEqual([found.scope, found.sources, found.conversations], [`person:${A}`, [src.id], [src.source!.conversation]]);
    assert.deepEqual(f.sent, []);
    assert.equal((await invoke(f, 'unlink_person', pair)).stillLinked, false);
    assert.deepEqual(await invoke(f, 'recall', scope), []);
    assert.deepEqual(await invoke(f, 'recall', query), []);
    assert.deepEqual(store.memory(impression.id), impression);
    assert.equal(store.settings().generation, generation);
  } finally { store.close(); }
});

test('unlink removes only a direct edge and reports alternate paths and repeated removals', async () => {
  const f = fixture();
  try {
    for (const ref of [A, B, C]) observe(f.store, ref, 'Hello');
    for (const [refA, refB] of [[A, B], [B, C], [C, A]]) await invoke(f, 'link_person', { ...pair, refA, refB });
    assert.deepEqual(await invoke(f, 'unlink_person', pair), { personA: A, personB: B, removed: true, stillLinked: true });
    assert.deepEqual(await invoke(f, 'unlink_person', pair), { personA: A, personB: B, removed: false, stillLinked: true });
    assert.equal((await invoke(f, 'unlink_person', { ...pair, refB: C })).stillLinked, false);
    assert.deepEqual(f.store.linkedPersons(A), [A]);
    assert.deepEqual(f.store.linkedPersons(B), [B, C]);
    assert.equal(changes(f.store).length, 5);
  } finally { f.store.close(); }
});

test('same thought refreshes reranking, both recall selectors and runtime impressions on link and final unlink', async () => {
  const store = new Store(':memory:');
  const cfg = embeddingConfig({ searchThreshold: 0.95, rerank: {
    enabled: true, baseUrl: 'https://rerank.example/v1', model: 'test', apiKeyEnv: 'MODEL_API_KEY',
    timeoutMs: 2000, candidates: 18, disableThinking: true, generateDescriptions: false,
  } });
  let reranks = 0;
  const recall = new SemanticRecall(cfg, store, topics(), undefined, {
    model: 'test', async select() { reranks++; return { selectedIds: [], latencyMs: 1 }; },
  });
  const f = fixture(undefined, store, recall);
  try {
    const { impression } = acquaintance(store);
    const weather = observe(store, B, '天气');
    store.writeMemory({ kind: 'experience', title: '天气', content: '天气很好', importance: 5, sources: [weather.id] }, false);
    recall.start(); await recall.idle();
    observe(store, B, '今天天气好吗', 'group', false);
    await recall.idle();
    const lookups = () => [call('recall', scope), call('recall', query)];
    const updates = (messages: Message[]) => messages.flatMap(m => {
      const update = parseRuntimeMessage(m);
      return update ? [update] : [];
    });
    let history: unknown[] = [];
    f.faux.setResponses([
      answer(lookups()),
      answer(call('link_person', pair)),
      ctx => {
        history = updates(ctx.messages);
        const linked = history.at(-1) as { personLinks: unknown; impressions: { upsert: { id: string }[] } };
        assert.deepEqual(linked.personLinks, [{ personA: A, personB: B }]);
        assert.equal(linked.impressions.upsert[0]!.id, impression.id);
        return answer([...lookups(), call('unlink_person', pair)]);
      },
      ctx => {
        const frames = updates(ctx.messages);
        assert.deepEqual(frames.slice(0, history.length), history);
        assert.deepEqual(frames.at(-1)?.personLinks, []);
        const state = frames.reduce((prev, frame) => applyRuntimeUpdate(prev, frame), {});
        assert.deepEqual(state.impressions, []);
        return answer(lookups());
      },
      ctx => {
        const results = ctx.messages.filter(m => m.role === 'toolResult' && m.toolName === 'recall').map(m => {
          assert.ok(m.role === 'toolResult' && !m.isError && m.content[0]?.type === 'text');
          return JSON.parse(m.content[0].text).map((entry: { id: string }) => entry.id);
        });
        assert.deepEqual(results, [[], [], [impression.id], [impression.id], [], []]);
        return answer('Done');
      },
    ]);
    await f.brain.run(store.claim(1)!);
    assert.equal(f.faux.state.callCount, 5);
    assert.equal(reranks, 3);
    assert.deepEqual(store.memory(impression.id), impression);
    assert.deepEqual(f.sent, []);
  } finally { await recall.stop(); store.close(); }
});

for (const unlink of [false, true]) test(`forget scrubs link evidence ${unlink ? 'even after unlink' : 'while retaining the edge'}`, async () => {
  const f = fixture();
  const { store } = f;
  try {
    const { src, impression } = acquaintance(store);
    const b = observe(store, B, 'My second account');
    const marker = `basis-${crypto.randomUUID()}`;
    const args = { ...pair, reason: marker, sources: [impression.id, b.id] };
    await invoke(f, 'link_person', args);
    assert.deepEqual(JSON.parse(String(provenance(store))), { via: 'agent', sourceIds: [impression.id, b.id] });
    if (unlink) await invoke(f, 'unlink_person', { ...args, sources: [src.id] });
    assert.equal(changes(store).length, unlink ? 2 : 1);
    for (const entry of changes(store)) assert.deepEqual(entry.data, {
      personA: A, personB: B, via: 'agent', sourceIds: entry.kind === 'person_linked' ? [impression.id, b.id] : [src.id],
    });
    legacyV04(store).forget(unlink ? src.id : impression.id);
    assert.equal(provenance(store), unlink ? undefined : null);
    assert.deepEqual(store.linkedPersons(B), unlink ? [B] : [B, A]);
    assert.equal(changes(store).length, unlink ? 2 : 1);
    for (const entry of changes(store)) assert.deepEqual(entry.data, { personA: A, personB: B, via: 'agent' });
  } finally { store.close(); }
});

test('rejected link arguments keep the reason out of validation errors, live tools and archived messages', async () => {
  const f = fixture();
  const monitor = new Monitor(f.cfg, f.store);
  const unsubscribe = f.brain.agent.subscribe(event => monitor.agentEvent(event));
  try {
    const reason = `OnlyInReason-${crypto.randomUUID()}`;
    observe(f.store, B, 'My other account', 'private', false);
    const batch = f.store.claim(1)!;
    monitor.startRun('rejected-link', batch);
    f.faux.setResponses([answer(call('link_person', { refA: B, reason })), answer('Done')]);
    await f.brain.run(batch);
    monitor.flush();
    assert.equal(monitor.snapshot().items.find(item => item.title === 'link_person')?.state, 'error');
    assert.ok(!JSON.stringify(monitor.snapshot()).includes(reason));
    assert.ok(!JSON.stringify(f.brain.agent.state.messages).includes(reason));
    assert.ok(!f.store.db.prepare('SELECT 1 FROM context_records WHERE instr(message,?)').get(reason));
    assert.deepEqual(changes(f.store), []);
  } finally { unsubscribe(); monitor.close(); f.store.close(); }
});

for (const explicit of [false, true]) for (const unlink of [false, true]) {
  test(`uncited private recall stays out of link history when opening a legacy database (${explicit ? 'B only' : 'default'}, ${unlink ? 'unlink' : 'keep'})`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'qiuyue-link-privacy-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'life.sqlite');
    const store = new Store(file);
    const f = fixture(undefined, store);
    const marker = `PrivateA-${crypto.randomUUID()}`;
    const a = observe(store, A, marker);
    const impression = store.writeMemory({ kind: 'impression', scope: `person:${A}`, title: 'Tea', content: marker, importance: 8, sources: [a.id] }, false);
    const other = store.writeMemory({ kind: 'impression', scope: `person:${C}`, title: 'Music', content: 'Plays piano', importance: 6, sources: [observe(store, C, 'I play piano').id] }, false);
    store.linkPersons(C, D);
    const b = observe(store, B, 'I use the other account too', 'private', false);
    const args = { refA: A, refB: B, ...(explicit ? { sources: [b.id] } : {}) };
    const evidence = { via: 'agent', sourceIds: [b.id] };
    const monitor = new Monitor(f.cfg, store);
    const unsubscribe = f.brain.agent.subscribe(event => monitor.agentEvent(event));
    try {
      const batch = store.claim(1)!;
      monitor.startRun('private-link', batch);
      f.faux.setResponses([
        answer(call('recall', { scope: `person:${A}` })),
        ctx => {
          const result = ctx.messages.find(message => message.role === 'toolResult' && message.toolName === 'recall');
          assert.ok(result && JSON.stringify(result).includes(marker));
          return answer(call('link_person', { ...args, reason: `A told me ${marker}` }));
        },
        ...(unlink ? [answer(call('unlink_person', { ...args, reason: `I misattributed ${marker}` }))] : []),
        answer('Done'),
      ]);
      await f.brain.run(batch);
      store.acknowledge(batch.batchId);
      monitor.flush();
      const items = monitor.snapshot().items.filter(item => item.title === 'link_person' || item.title === 'unlink_person');
      assert.equal(items.length, unlink ? 2 : 1);
      assert.ok(!JSON.stringify(items).includes(marker));
      // The recall itself may still show A. The assistant's tool arguments must never duplicate it.
      assert.ok(!JSON.stringify(store.recentAssistantMessages()).includes(marker));
      assert.ok(!JSON.stringify(changes(store)).includes(marker));
      if (!unlink) assert.deepEqual(JSON.parse(String(provenance(store))), evidence);
    } finally { unsubscribe(); monitor.close(); store.close(); }

    const offline = new Store(file);
    try { legacyV04(offline).forget(explicit ? a.id : impression.id); }
    finally { offline.close(); }

    const reopened = new Store(file);
    const restored = new Monitor(f.cfg, reopened);
    try {
      assert.ok(!JSON.stringify(restored.snapshot()).includes(marker));
      assert.deepEqual(reopened.linkedPersons(B), unlink ? [B] : [B, A]);
      if (unlink) assert.equal(provenance(reopened), undefined);
      else assert.deepEqual(JSON.parse(String(provenance(reopened))), evidence);
      assert.deepEqual(reopened.linkedPersons(C), [C, D]);
      assert.deepEqual(reopened.memory(other.id), other);
      assert.ok(reopened.event(b.id));
      assert.deepEqual(reopened.search(marker, 10, [], true), []);
      const traces = readTraceRows(reopened.db, 100).filter(row => row.kind === 'person_linked' || row.kind === 'person_unlinked');
      assert.ok(!JSON.stringify(traces).includes(marker));
      const agent = traces.filter(row => JSON.parse(row.data).via === 'agent');
      assert.deepEqual(agent.map(row => row.kind), unlink ? ['person_unlinked', 'person_linked'] : ['person_linked']);
      for (const row of agent) assert.deepEqual(JSON.parse(row.data), { personA: A, personB: B, ...evidence });
      for (const id of [a.id, impression.id]) assert.equal(handleControl(reopened, { args: ['memory', 'show', id] }), null);
      for (const args of [['logs'], ['person', 'list'], ['person', 'list', B]]) {
        assert.ok(!JSON.stringify(handleControl(reopened, { args })).includes(marker));
      }
    } finally { restored.close(); reopened.close(); }
  });
}

test('old v2 preserves manual links and restarts with the original provenance after a reverse duplicate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-link-upgrade-'));
  const file = join(dir, 'life.sqlite');
  try {
    const legacy = new Store(file);
    legacy.linkPersons(C, D);
    legacy.db.exec('ALTER TABLE person_links DROP COLUMN provenance');
    legacy.close();
    const store = new Store(file);
    const { src } = acquaintance(store);
    try {
      assert.equal(store.db.prepare('PRAGMA user_version').get()!.user_version, 2);
      assert.equal(store.db.prepare('SELECT provenance FROM person_links').get()!.provenance, null);
      assert.deepEqual(store.linkedPersons(D), [D, C]);
      assert.ok(store.unlinkPersons(D, C).removed);
      assert.ok(store.linkPersons(D, C).created);
      const f = fixture(undefined, store);
      observe(store, B, 'Hello');
      const before = changes(store).length;
      await invoke(f, 'link_person', { ...pair, sources: [src.id] });
      const duplicate = await invoke(f, 'link_person', { refA: B, refB: A, reason: 'Duplicate' });
      assert.equal(duplicate.created, false);
      assert.equal(changes(store).length, before + 1);
    } finally { store.close(); }
    const reopened = new Store(file);
    try {
      assert.deepEqual(JSON.parse(String(provenance(reopened))), { via: 'agent', sourceIds: [src.id] });
      assert.deepEqual(reopened.linkedPersons(B), [B, A]);
      assert.equal((await invoke(fixture(undefined, reopened), 'recall', query))[0].scope, `person:${A}`);
    } finally { reopened.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a corrected impression withdraws dependent judgments across linked accounts and preserves the evidence', () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  try {
    const cfg = config();
    const qqEvent1 = store.receive(qqEvent({ key: 'qq-secret', kind: 'message', at: 1000, text: '秘密口令草莓派', groupId: 100, actorId: 7, payload: {} }, store), true)!;
    const qqEvent2 = store.receive(qqEvent({ key: 'qq-keep', kind: 'message', at: 2000, text: '喜欢喝绿茶', groupId: 100, actorId: 7, payload: {} }, store), true)!;
    const tgEvent = store.receive({
      key: 'tg-hi', kind: 'message', at: 3000, text: '你好呀',
      source: { platform: 'telegram', accountId: '900', instance: 'tg_main', conversation: 'telegram:900:private:42', conversationType: 'private', actor: 'telegram:user:42', own: false, addressed: true, attention: 'normal' },
      payload: {},
    }, true)!;

    store.linkPersons('qq:user:7', 'telegram:user:42');
    const secretImp = store.writeMemory({ kind: 'impression', title: '秘密口令', content: '提过秘密口令草莓派', importance: 8, scope: 'person:qq:user:7', sources: [qqEvent1.id] }, false);
    const derived = store.writeMemory({ kind: 'understanding', title: '衍生理解', content: '记得他的草莓派口令', importance: 6, sources: [secretImp.id] }, false);
    const keptImp = store.writeMemory({ kind: 'impression', title: '喝茶习惯', content: '平时喜欢喝绿茶', importance: 5, scope: 'person:qq:user:7', sources: [qqEvent2.id] }, false);

    const before = memoriesInView(cfg, store, undefined, [tgEvent]);
    assert.deepEqual(new Set(before.development.map(m => m.id)), new Set([secretImp.id, keptImp.id]));

    const corrected = handleControl(store, { args: ['memory', 'correct', secretImp.id, '口味改成了苹果派'] }) as { id: string };
    assert.equal(store.memory(derived.id)?.active, false);
    assert.equal(store.memory(secretImp.id)?.active, false);
    assert.equal(store.event(qqEvent1.id)?.text, qqEvent1.text);
    assert.equal(store.search('草莓派', 10).length, 0);
    assert.ok(store.search('草莓派', 10, [], true).some(m => m.id === secretImp.id));
    assert.deepEqual(store.linkedPersons('telegram:user:42'), ['telegram:user:42', 'qq:user:7']);
    const after = memoriesInView(cfg, store, undefined, [tgEvent]);
    assert.deepEqual(new Set(after.development.map(m => m.id)), new Set([keptImp.id, corrected.id]));
    assert.deepEqual(after.listed, []);
  } finally { store.close(); }
});

test('existing SQLite v2 databases without person_links upgrade seamlessly in place', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-v2-compat-'));
  const dbPath = join(dir, 'life.sqlite');
  try {
    // Create a v2 database and drop person_links to simulate a pre-change v2 DB.
    const initial = new Store(dbPath);
    initial.db.exec('DROP TABLE person_links;');
    assert.equal(Number(initial.db.prepare('PRAGMA user_version').get()!.user_version), 2);
    initial.close();

    // Reopening initializes person_links cleanly while preserving user_version=2.
    const reopened = new Store(dbPath);
    try {
      assert.equal(Number(reopened.db.prepare('PRAGMA user_version').get()!.user_version), 2);
      assert.equal(reopened.linkPersons('qq:user:7', 'telegram:user:42').created, true);
      assert.deepEqual(reopened.linkedPersons('qq:user:7'), ['qq:user:7', 'telegram:user:42']);
    } finally { reopened.close(); }

    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(Number(ro.prepare('SELECT count(*) AS n FROM person_links').get()!.n), 1);
    } finally { ro.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
