import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fauxAssistantMessage as answer, fauxToolCall as call } from '@earendil-works/pi-ai';
import { Store } from '../src/store.js';
import { memoryKinds, type Memory } from '../src/domain.js';
import { handleControl, requestControl } from '../src/control.js';
import { recallDetail, retrievability, reinforcedStability } from '../src/memory-strength.js';
import { runCli } from '../src/cli.js';
import { readMemoryFading } from '../src/config.js';
import { event, config, fixture } from './helpers.js';

const day = 86_400_000;
function sandbox(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, 'life.sqlite') };
}

function write(store: Store, source: string, kind: Memory['kind'] = 'experience') {
  return store.writeMemory({
    title: 'Jasmine garden', content: 'Met by the jasmine garden', kind, importance: 5, sources: [source],
    ...(kind === 'impression' && { scope: 'person:qq:user:7' }),
  }, false);
}

test('strength uses elapsed time, not access counts, and stable impressions differ from passing details', () => {
  const base = { createdAt: 0, importance: 5 };
  for (const [importance, days] of [[2, 2], [5, 14], [7, 90], [10, 365]] as const) {
    assert.equal(retrievability({ ...base, importance }, days * day), 0.5);
  }
  assert.equal(retrievability({ ...base, kind: 'understanding' }, 28 * day), 0.5);
  assert.equal(retrievability({ ...base, kind: 'impression', standing: true }, 9999 * day), 1);
  assert.equal(retrievability({ ...base, kind: 'habit' }, 9999 * day), 1);
  assert.equal(retrievability(base, -1), 1);
  assert.deepEqual([0.65, 0.3, 0.08, 0.079].map(r => recallDetail(r)), ['full', 'summary', 'cue', 'dormant']);
  assert.equal(reinforcedStability({ ...base, stabilityDays: 3500 }, 'confirm', 4000 * day), 3650);
});

test('all kinds can be weakened, retired, inspected and restored across reopen without touching evidence or commitments', t => {
  const { path } = sandbox(t);
  let store = new Store(path);
  try {
    const a = event(store, 'Jasmine garden'), b = event(store, 'Separate conversation', 200);
    const items = memoryKinds.map(kind => write(store, a.id, kind));
    const ids = items.map(m => m.id);
    const other = write(store, b.id);
    const wake = store.schedule('Meet again', 'commitment', Date.now() + day, ids);
    const action = store.beginAction('history', 'send', { text: 'See you' }, ids).action;
    store.finishAction(action.id, 'unknown', { code: 'timeout' });
    const raw = store.actionById(action.id);
    const controls = (op: string, ...ids: string[]) => handleControl(store, { args: ['memory', op, ...ids] });
    const before = store.settings().generation;
    assert.throws(() => controls('weaken', ids[0]!, 'invalid'));
    assert.equal(store.settings().generation, before);
    assert.equal(store.memory(ids[0]!)?.strengthScale, undefined);
    controls('weaken', ...ids);
    for (const id of ids) assert.equal(store.memory(id)?.strengthScale, 0.2);
    controls('retire', ...ids);
    assert.equal(store.settings().generation, before + 2);
    store.close();
    store = new Store(path);
    assert.deepEqual(store.search('Jasmine').map(m => m.id), [other.id]);
    assert.equal(store.search('Jasmine', 20, [], true).length, items.length + 1);
    assert.deepEqual(store.development(['global','person:qq:user:7']), []);
    assert.throws(() => controls('restore', ids[0]!, other.id));
    for (const id of ids) {
      assert.equal(store.memory(id)?.retired, true);
      assert.deepEqual(store.memory(id)?.sources, [a.id]);
    }
    controls('restore', ...ids);
    assert.equal(store.search('Jasmine', 20).length, items.length + 1);
    assert.deepEqual(store.wakes().map(w => w.id), [wake.id]);
    assert.deepEqual(store.actionById(action.id), raw);
    assert.ok(store.event(a.id) && store.event(b.id));
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM tombstones').get()!.n, 0);
    assert.equal(store.setting('forgetSeq', 0), 0);
  } finally { store.close(); }
});

test('corrections are atomic, preserve earlier versions, and prevent restoring invalidated judgments', () => {
  const store = new Store(':memory:');
  try {
    const fact = write(store, event(store).id);
    const conclusion = write(store, fact.id, 'understanding');
    store.retireMemory(conclusion.id);
    const correct = () => handleControl(store, { args: ['memory', 'correct', fact.id, 'Met by the lake'] }) as Memory;
    store.db.exec("CREATE TRIGGER fail_revision BEFORE INSERT ON events WHEN new.kind='memory_revision' BEGIN SELECT RAISE(ABORT,'retry'); END;");
    assert.throws(correct, /retry/);
    assert.equal(store.memory(fact.id)?.active, true);
    assert.equal(store.memory(conclusion.id)?.retired, true);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE kind='operator_correction'").get()!.n, 0);
    store.db.exec('DROP TRIGGER fail_revision');
    const current = correct();
    assert.equal(current.supersedes, fact.id);
    assert.equal(current.title, 'Met by the lake');
    assert.equal(store.memory(fact.id)?.title, 'Jasmine garden');
    for (const id of [fact.id, conclusion.id]) {
      assert.throws(() => store.restoreMemory(id), /retired entry/);
      assert.equal(store.memory(id)?.active, false);
    }
    assert.equal(store.memory(current.id)?.active, true);
    assert.equal(store.memory(fact.id)?.content, fact.content);
  } finally { store.close(); }
});

test('a deliberate lookup reinforces only when actually cited, once per thought', async t => {
  const { path } = sandbox(t);
  const store = new Store(path);
  try {
    const f = fixture(undefined, store);
    const old = event(store, 'Tea');
    store.acknowledge(store.claim(1)!.batchId);
    const used = write(store, old.id), ignored = write(store, old.id);
    const lastMonth = Date.now() - 30 * day;
    store.db.prepare('UPDATE memories SET created_at=?').run(lastMonth);
    event(store, 'What do you remember?');
    const cite = (content: string) => call('remember', { kind: 'note', content, sources: [used.id] });
    f.faux.setResponses([
      answer(call('recall', { ids: [used.id, ignored.id] })),
      answer([cite('The tea was warm'), cite('Remember that walk')]), answer('Done'),
    ]);
    await f.brain.run(store.claim(1)!);
    assert.equal(store.memory(used.id)?.stabilityDays, 14 * 1.2);
    assert.equal(store.memory(ignored.id)?.lastReinforcedAt, undefined);
    assert.equal(store.recalls(ignored.id)?.deliberate, 1);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM memory_changes WHERE operation='use'").get()!.n, 1);
    for (let i=0; i<100; i++) store.noteRecalled('spontaneous', [{id: ignored.id}]);
    assert.equal(store.memory(ignored.id)?.stabilityDays, undefined);
    assert.ok(retrievability(store.memory(ignored.id)!) < 0.25);
  } finally { store.close(); }
});

test('only a decision that received fresh evidence can corroborate a memory', async t => {
  const f = fixture();
  const { store, brain, faux } = f;
  t.after(() => store.close());
  f.cfg.memory.recentEvents = 0;
  const original = write(store, event(store, 'A garden').id);
  store.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(Date.now() - 14 * day, original.id);
  const evidence = event(store, 'We went to the jasmine garden again');
  store.acknowledge(store.claim(10)!.batchId);
  event(store, 'What happened?');
  const read = () => call('read_event', { id: evidence.id });
  const record = (content: string) => call('remember', {
    kind: 'experience', content, sources: [original.id, evidence.id], confirms: original.id,
  });
  faux.setResponses([answer([read(), record('Not seen yet')]), c => {
    assert.ok(JSON.stringify(c.messages).includes(evidence.text));
    assert.equal(store.memory(original.id)?.lastReinforcedAt, undefined);
    return answer(record('We went to the garden together'));
  }, answer('Done')]);
  await brain.run(store.claim(1)!);
  assert.equal(store.memory(original.id)?.stabilityDays, 21);
});

for (const mode of ['refused', 'accepted', 'chat page', 'receipt'] as const) {
  test(`confirmation requires the supporting event in an accepted decision (${mode})`, async t => {
    const f = fixture();
    const { store, brain, faux } = f;
    t.after(() => store.close());
    f.cfg.memory.recentEvents = 0;
    const m = write(store, event(store, 'Earlier').id);
    store.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(Date.now() - 14 * day, m.id);
    const b = event(store, 'Jasmine garden confirmation');
    store.acknowledge(store.claim(10)!.batchId);
    const action = store.beginAction('inspect', 'example', {}, [b.id]).action;
    store.finishAction(action.id, 'success', { ok: true });
    event(store, 'Check it');
    const read = mode === 'chat page' ? call('read_chat_record', { conversation: b.source!.conversation!, query: 'Jasmine' })
      : mode === 'receipt' ? call('inspect_actions', {}) : call('read_event', { id: b.id });
    const shown = mode === 'accepted' || mode === 'chat page';
    faux.setResponses([answer(read),
      ...(mode === 'refused' ? [answer('', { stopReason: 'error', errorMessage: '400: {"error":{"code":"content_filter"}}' })] : []),
      c => {
        assert.equal(JSON.stringify(c.messages).includes(b.text), shown);
        return answer(call('remember', { kind: 'experience', content: 'Walk', sources: [m.id, b.id], confirms: m.id }));
      }, answer('Done')]);
    await brain.run(store.claim(1)!);
    assert.equal(store.memory(m.id)?.stabilityDays, shown ? 21 : undefined);
  });
}

test('rewording the same evidence retains the strength of an older, weakened memory', () => {
  const store = new Store(':memory:');
  try {
    const first = write(store, event(store).id);
    store.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(Date.now() - 100 * day, first.id);
    const prior = store.weakenMemory(first.id);
    const revised = store.writeMemory({ ...prior, content: 'A walk by the jasmine garden', supersedes: prior.id }, false, undefined, true);
    const now = Date.now();
    assert.ok(revised.createdAt > prior.createdAt);
    assert.equal(retrievability(revised, now), retrievability(prior, now));
    assert.equal(revised.lastReinforcedAt, undefined);
  } finally { store.close(); }
});

test('separate confirmations strengthen after spacing, independent of repeated cues and access logs', async t => {
  const { path } = sandbox(t);
  let store = new Store(path);
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  try {
    let f = fixture(undefined, store);
    const a = event(store, 'The garden is lovely');
    store.acknowledge(store.claim(1)!.batchId);
    const m = write(store, a.id);
    const confirm = async (source: string, label: string) => {
      f.faux.setResponses([answer(call('remember', { kind: 'experience', content: label, sources: [m.id, source], confirms: m.id })), answer('Done')]);
      await f.brain.run(store.claim(1)!);
    };
    t.mock.timers.tick(14 * day);
    const first = event(store, 'We met in the garden again');
    await confirm(first.id, 'First confirmation');
    assert.equal(store.memory(m.id)?.stabilityDays, 21);
    t.mock.timers.tick(10_000);
    await confirm(event(store, 'Yes, the garden').id, 'Same burst');
    assert.equal(store.memory(m.id)?.lastReinforcedAt, start + 14 * day);
    store.close(); store = new Store(path);
    f = fixture(undefined, store);
    t.mock.timers.setTime(start + 35 * day);
    event(store, 'Read the earlier exchange');
    f.faux.setResponses([answer(call('read_event', { id: first.id })),
      answer(call('remember', { kind:'note', content:'Rereading', sources:[m.id,first.id], confirms:m.id })), answer('Done')]);
    await f.brain.run(store.claim(1)!);
    assert.equal(store.memory(m.id)?.stabilityDays, 21);
    await confirm(event(store, 'That same garden again').id, 'Second confirmation');
    assert.equal(store.memory(m.id)?.stabilityDays, 31.5);
    assert.equal(store.memory(m.id)?.createdAt, start);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM memory_changes WHERE operation='confirm'").get()!.n, 2);
  } finally { store.close(); }
});

test('retiring an experience through Pi keeps its history explicitly labelled on recall and across restart', async t => {
  const { path } = sandbox(t);
  let store = new Store(path);
  try {
    const a = event(store, 'An experience');
    const m = write(store, a.id);
    const f = fixture(undefined, store);
    f.faux.setResponses([answer(call('retire_memory', {id:m.id})), answer('Done')]);
    await f.brain.run(store.claim(1)!);
    assert.equal(store.memory(m.id)?.retired, true);
    store.close(); store = new Store(path);
    const r = fixture(undefined, store);
    event(store, 'Check history');
    r.faux.setResponses([answer(call('recall', {id:m.id})), c => {
      const response = c.messages.filter(item=>item.role==='toolResult' && item.toolName==='recall').at(-1);
      const block = response?.role === 'toolResult' && response.content[0];
      assert.ok(block && block.type === 'text');
      const [entry] = JSON.parse(block.text);
      assert.equal(entry.id, m.id);
      assert.equal(entry.historical, true);
      assert.equal(entry.active, false);
      assert.equal(entry.content, m.content);
      return answer('Done');
    }]);
    await r.brain.run(store.claim(1)!);
    assert.equal(store.memory(m.id)?.active, false);
  } finally {store.close();}
});

test('older databases start with original strength and only verifiable retirements can be restored', t => {
  const { path } = sandbox(t);
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA user_version=2;
    CREATE TABLE memories(id TEXT PRIMARY KEY,kind TEXT,title TEXT,content TEXT,importance INTEGER,subjects TEXT,conversations_json TEXT,fictional INTEGER,supersedes TEXT,active INTEGER,created_at INTEGER,scope TEXT,description TEXT);
    CREATE TABLE trace(id INTEGER PRIMARY KEY,at INTEGER,kind TEXT,data TEXT);
    INSERT INTO memories VALUES ('m:was','note','Old','Old',5,'[]','[]',0,NULL,0,0,NULL,NULL),
      ('m:retired','habit','Old habit','Old habit',4,'[]','[]',0,NULL,0,0,'global',NULL),
      ('m:dependent','habit','Old habit','Old habit',4,'[]','[]',0,NULL,0,0,'global',NULL),
      ('m:new','note','Revised','Revised',5,'[]','[]',0,'m:was',1,5,NULL,NULL);
    CREATE TABLE sources(owner_id TEXT,source_id TEXT,PRIMARY KEY(owner_id,source_id));
    INSERT INTO sources VALUES('m:dependent','m:was');
    INSERT INTO trace VALUES(1,3,'memory_retired','{"id":"m:retired"}');
    INSERT INTO trace VALUES(2,3,'memory_retired','{"id":"m:dependent"}');
    CREATE TABLE memory_recalls(memory_id TEXT PRIMARY KEY,spontaneous INTEGER,deliberate INTEGER,last_at INTEGER);
    INSERT INTO memory_recalls VALUES ('m:new',400,100,999999);`);
  db.close();
  const store = new Store(path);
  try {
    assert.throws(()=>store.restoreMemory('m:was'), /retired entry/);
    assert.throws(()=>store.restoreMemory('m:dependent'), /retired entry/);
    assert.equal(store.restoreMemory('m:retired').active, true);
    assert.equal(retrievability(store.memory('m:new')!, 14 * day + 5), 0.5);
  } finally { store.close(); }
});

test('effective weights and reinforcement gap are local to each Store', t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const curve = readMemoryFading({ normalHalfLifeDays: 7, useWeight: 0.5, confirmationWeight: 0.75, reinforcementGapHours: 4 });
  const store = new Store(':memory:', true, undefined, curve);
  const disabled = new Store(':memory:', true, undefined, readMemoryFading({ useWeight: 0, confirmationWeight: 0 }));
  t.after(() => { store.close(); disabled.close(); });
  const entries = [store, disabled].map(s => {
    const memory = write(s, event(s).id);
    const cite = (confirm: boolean) => {
      const source = event(s, 'Another trip');
      s.writeMemory({ kind: 'note', title: 'Garden', content: 'Another trip', importance: 5, sources: [memory.id, source.id] }, false, undefined, false, {
        reinforced: new Set(), observed: new Set([source.id]), deliberate: new Set([memory.id]), confirms: confirm ? memory.id : undefined,
      });
      return s.memory(memory.id)!;
    };
    return cite;
  });
  t.mock.timers.tick(7 * day);
  assert.equal(entries[0]!(false).stabilityDays, 10.5);
  assert.equal(entries[1]!(false).lastReinforcedAt, undefined);
  t.mock.timers.tick(3 * 3_600_000);
  assert.equal(entries[0]!(true).lastReinforcedAt, start + 7 * day);
  t.mock.timers.tick(11 * day);
  assert.equal(entries[0]!(true).stabilityDays, 10.5 * 1.75);
  assert.equal(entries[1]!(true).lastReinforcedAt, undefined);
});

test('a large familiarity weight preserves a more precise phrase match in text lookup', () => {
  const store = new Store(':memory:', true, undefined, readMemoryFading({ deliberateWeight: 1 }));
  try {
    const exact = write(store, event(store).id);
    store.db.prepare('UPDATE memories SET created_at=?').run(Date.now() - 90 * day);
    store.writeMemory({ title: 'Jasmine tea', kind: 'experience', content: 'Tasting jasmine tea', importance: 5, sources: [event(store).id] }, false);
    assert.equal(store.search('jasmine garden')[0]?.id, exact.id);
  } finally { store.close(); }
});

test('offline CLI edits retain history and reject the obsolete operation before any offline writes', async t => {
  const { dir, path } = sandbox(t);
  const cfgPath = join(dir,'config.json');
  writeFileSync(join(dir,'persona.md'),'Fixture');
  writeFileSync(cfgPath, JSON.stringify({personaFile:'persona.md', database:'life.sqlite', socket:'control.sock', memory: { fading: { weakenFactor: 0.4 } },
    model:{provider:'openai',id:'gpt-4o-mini',apiKeyEnv:'MODEL_API_KEY'}}));
  const store = new Store(path);
  const note = write(store, event(store, 'Garden').id);
  store.close();
  const run = async (...args:string[]) => {
    const lines:string[] = [];
    await runCli(['memory',...args,'--config',cfgPath], {log: line=>lines.push(line)});
    return JSON.parse(lines.join(''));
  };
  await assert.rejects(run('forget',note.id,'--yes'), /removed|移除/);
  const cfg = config();
  await assert.rejects(requestControl(cfg,{args:['memory','forget',note.id]}), /removed|移除/);
  assert.equal((await run('weaken',note.id)).strengthScale,0.4);
  assert.equal((await run('retire',note.id)).active,false);
  assert.equal((await run('restore',note.id)).active,true);
  assert.equal((await run('show',note.id)).content,note.content);
});
