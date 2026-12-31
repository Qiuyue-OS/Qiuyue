import test from 'node:test';
import assert from 'node:assert/strict';
import { fauxAssistantMessage as answer, fauxToolCall as call, getCurrentTools, type Message } from '@earendil-works/pi-ai';
import { event, fixture } from './helpers.js';
import { pruneToolResults } from '../src/context.js';
import { createModelBackend } from '../src/model.js';
import { handleControl } from '../src/control.js';
import { buildRuntimeSnapshot } from '../src/brain-observation.js';
import { applyRuntimeUpdate, runtimeUpdate } from '../src/runtime-context.js';
import { eventRef } from '../src/store.js';

const results = (messages: Message[]) => messages.filter(message => message.role === 'toolResult');

test('remember accepts an old fiction call as a flagged episode without offering a separate kind', async t => {
  const f = fixture();
  t.after(() => f.store.close());
  f.brain.thought.lifeOnly = false;
  const remember = f.tools.current().find(tool => tool.name === 'remember')!;
  const legacy = { kind: 'fiction', content: 'A walk on the moon.', fictional: false };
  const prepared = await remember.prepareArguments!(legacy);
  assert.deepEqual(prepared, { ...legacy, kind: 'experience', fictional: true });
  await remember.execute('legacy', prepared);
  const [saved] = f.store.search('moon', 1);
  assert.equal(saved?.kind, 'experience');
  assert.equal(saved?.fictional, true);
  assert.deepEqual(f.store.notedSince(0), []);
  f.cfg.life.allowFiction = false;
  f.restart();
  const disabled = f.tools.current().find(tool => tool.name === 'remember')!;
  for (const args of [legacy, prepared]) assert.throws(() => disabled.prepareArguments!(args), /Fictional daily life is disabled/);
});

test('a shortened recall keeps the fictional flag on each fictional excerpt', () => {
  const entries = [
    { id: 'm:old', kind: 'fiction', content: '旧'.repeat(3500) },
    { id: 'm:new', kind: 'experience', fictional: true, content: '新'.repeat(3500) },
  ];
  const result: Message = { role: 'toolResult', toolCallId: 'old', toolName: 'recall', content: [{ type: 'text', text: JSON.stringify(entries) }], isError: false, timestamp: 1 };
  const [pruned] = pruneToolResults([result], 0).messages;
  assert.ok(pruned?.role === 'toolResult' && pruned.content[0]?.type === 'text');
  const { memories } = JSON.parse(pruned.content[0].text);
  assert.equal(memories.length, 2);
  assert.ok(memories.every((entry: { preview: boolean; fictional: boolean }) => entry.preview && entry.fictional));
});

test('remember distinguishes an action receipt from missing, revised and valid sources without saving', async t => {
  const f = fixture();
  t.after(() => f.store.close());
  const { store } = f;
  f.brain.thought.lifeOnly = false;
  const source = event(store);
  const action = store.beginAction('send', 'send', {}, [source.id]).action;
  store.finishAction(action.id, 'success', {});
  const base = { kind: 'note' as const, title: 'Test', content: 'Old', importance: 5, sources: [source.id] };
  const old = store.writeMemory(base, false);
  const current = store.writeMemory({ ...base, content: 'New', supersedes: old.id }, false);
  const sources = [action.id, 'a:unknown', old.id, eventRef(source.id)];
  const checked = store.inspectMemoryWrite({ sources });
  assert.deepEqual(checked.sources, [source.id]);
  assert.equal(checked.problems.length, 3);
  assert.ok(checked.problems[0]!.includes(action.id));
  assert.match(checked.problems[0]!, /action receipt.*evidence.*events or memories/i);
  assert.equal(checked.problems[1], 'Source does not exist or has been deleted: a:unknown');
  assert.match(checked.problems[2]!, new RegExp(`revised.*${old.id}.*${current.id}`));
  const remember = f.tools.current().find(tool => tool.name === 'remember')!;
  assert.match(remember.description, /event.*memory.*action/i);
  assert.throws(() => remember.prepareArguments!({ ...base, sources }), /action receipt[\s\S]*a:unknown[\s\S]*revised[\s\S]*Nothing was saved/);
  await assert.rejects(remember.execute('invalid', { ...base, sources }), /action receipt/);
  assert.equal(store.status().memories, 2);
});

test('near-full development budgets include title-only impressions and clear when space returns', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { cfg, store } = fixture();
  t.after(() => store.close());
  const source = event(store);
  const scope = `person:${source.source!.actor}`;
  const group = `conversation:${source.source!.conversation}`;
  const base = { title: 'Entry', importance: 5, sources: [source.id] };
  const write = (kind: 'habit' | 'practice' | 'impression', scope: string, length: number) =>
    store.writeMemory({ ...base, kind, scope, content: '🙂'.repeat(length) }, false);
  const first = write('impression', scope, 100);
  const second = write('impression', scope, 78);
  write('habit', 'global', 100);
  write('practice', 'global', 78);
  write('practice', group, 200);
  write('impression', 'person:qq:user:999', 200);
  const snapshot = (scopeChars: number) => buildRuntimeSnapshot({
    config: { ...cfg, development: { ...cfg.development, scopeChars, personChars: 100, entryChars: 100 } },
    store, observations: [source],
  });
  const near = snapshot(200);
  assert.equal((near.impressionIndex as unknown[]).length, 1);
  assert.deepEqual(near.developmentBudgets, [
    { kind: 'impression', scope, used: 178, remaining: 22, limit: 200 },
    { kind: 'practice', scope: group, used: 200, remaining: 0, limit: 200 },
  ]);
  const promoted = buildRuntimeSnapshot({
    config: { ...cfg, development: { ...cfg.development, scopeChars: 200, entryChars: 100 } },
    store, observations: [source],
    memoryView: { development: [first], listed: [], recalled: [{ memory: second, line: second.content, similarity: 1 }] },
  });
  assert.deepEqual(promoted.developmentBudgets, [{ kind: 'impression', scope, used: 178, remaining: 22, limit: 200 }]);
  const { developmentBudgets, ...original } = near;
  const plenty = snapshot(300);
  assert.equal(JSON.stringify(plenty), JSON.stringify(original));
  assert.equal(JSON.stringify(plenty), JSON.stringify(snapshot(2000)));
  const delta = runtimeUpdate(plenty, near)!;
  assert.deepEqual(delta.developmentBudgets, []);
  assert.equal(runtimeUpdate(plenty, applyRuntimeUpdate(near, delta)), undefined);
});

test('remember reports remaining characters after each write and frees the superseded entry', async t => {
  const f = fixture();
  t.after(() => f.store.close());
  f.cfg.development.scopeChars = 200;
  f.cfg.development.entryChars = 100;
  f.restart();
  const source = event(f.store);
  const base = { kind: 'impression', scope: `person:${source.source!.actor}`, sources: [source.id] };
  const save = (length: number) => call('remember', { ...base, content: '🙂'.repeat(length) });
  let supersedes: string;
  f.reviewFaux.setResponses([
    answer([save(100), save(78), save(10)]),
    ctx => {
      const written = results(ctx.messages).map(result => {
        const block = result.content[0]!;
        assert.ok(!result.isError && block.type === 'text');
        return JSON.parse(block.text);
      });
      assert.deepEqual(written.map(entry => entry.remainingChars), [undefined, 22, 12]);
      supersedes = written[1].id;
      return answer(call('remember', { ...base, content: '字'.repeat(91), supersedes }));
    },
    ctx => {
      const last = results(ctx.messages).at(-1)!;
      assert.equal(last.isError, true);
      assert.match(JSON.stringify(last.content), /90 characters left/);
      return answer(call('remember', { ...base, content: '字'.repeat(90), supersedes }));
    },
    ctx => {
      const last = results(ctx.messages).at(-1)!;
      assert.equal(last.isError, false);
      const block = last.content[0]!;
      assert.ok(block.type === 'text');
      assert.equal(JSON.parse(block.text).remainingChars, 0);
      return answer('Done');
    },
  ]);
  await f.reviewer.review({ batchId: 'test', events: [source] });
  assert.equal(f.store.development([base.scope]).length, 3);
});

test('remember requests strict schemas only on providers that support them, without a network request', async () => {
  const f = fixture();
  try {
    const remember = f.reviewTools.current().find(tool => tool.name === 'remember')!;
    for (const supportsStrictMode of [false, true]) {
      const backend = createModelBackend({ provider: 'test-gateway', id: 'review', apiKeyEnv: 'TEST', api: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1', input: ['text', 'image'], contextWindow: 1048576, maxTokens: 4096, compat: { supportsStrictMode } }, () => 'test');
      let definition: any; let network = false;
      await (await backend.stream(backend.model, { messages: [{ role: 'user', content: 'Synthetic schema check', timestamp: 1 }], tools: [remember] }, {
        onPayload(payload) {
          definition = (payload as any).tools.find((tool: any) => tool.function.name === 'remember').function;
          throw new Error('Checked payload; stop before transport');
        },
        fetch: async () => { network = true; throw new Error('Unexpected network request'); },
      })).result();
      assert.equal(network, false); assert.ok(definition);
      assert.equal(definition.strict, supportsStrictMode ? true : undefined);
      assert.ok(definition.parameters.required.includes('kind'));
      if (supportsStrictMode) {
        assert.equal(definition.parameters.additionalProperties, false);
        assert.ok(definition.parameters.required.includes('supersedes'));
        assert.ok(definition.parameters.properties.supersedes.anyOf.some((schema: any) => schema.type === 'null'));
      }
    }
  } finally { f.store.close(); }
});

test('a review receives the configured memory budgets and can recover a pruned record', async () => {
  const f = fixture();
  try {
    f.cfg.development.personChars = 500; f.cfg.development.scopeChars = 1500; f.cfg.development.entryChars = 170; f.restart();
    const source = event(f.store);
    const original: Message = { role: 'toolResult', toolCallId: 'old', toolName: 'read_chat_record', content: [{ type: 'text', text: `Beginning\n${'Evidence\n'.repeat(3000)}The original source is ${source.id}\nEnd` }], isError: false, timestamp: 1 };
    const [id] = f.store.archiveContext([original], [source.id]);
    const pruned = pruneToolResults([original], 0);
    assert.match(JSON.stringify(pruned.messages), new RegExp(`read_context.*${id}`));
    f.reviewFaux.setResponses([
      context => {
        const tools = getCurrentTools(context.messages);
        assert.ok(tools.some(tool => tool.name === 'read_context'));
        const remember = tools.find(tool => tool.name === 'remember')!;
        assert.match(remember.description, /500/); assert.match(remember.description, /1500/); assert.match(remember.description, /says one thing in at most 170 characters/);
        assert.match(remember.description, /kind/);
        return answer(call('read_context', { id: id! }));
      },
      context => {
        const result = results(context.messages).at(-1)!;
        assert.equal(result.isError, false);
        assert.match(JSON.stringify(result.content), /Beginning/);
        assert.match(JSON.stringify(result.content), /nextOffset/);
        return answer('Reviewed');
      },
    ]);
    await f.reviewer.review({ batchId: 'review:test', events: [source] });
  } finally { f.store.close(); }
});

test('a review gets concise combined memory errors before retrying a valid write', async () => {
  const f = fixture();
  try {
    const source = event(f.store);
    const invalid = { title: 'Someone', content: 'PRIVATE_BODY_'.repeat(1000), importance: 5, scope: 'person:qq:user:7', sources: ['#00000000', '#ffffffff'] };
    f.reviewFaux.setResponses([
      answer(call('remember', invalid)),
      context => {
        const result = results(context.messages).at(-1)!;
        const text = JSON.stringify(result.content);
        assert.equal(result.isError, true);
        assert.match(text, /kind/); assert.match(text, /#00000000/); assert.match(text, /#ffffffff/);
        assert.doesNotMatch(text, /PRIVATE_BODY_|Received arguments/);
        assert.ok(text.length < 2000, text);
        return answer(call('remember', { ...invalid, kind: 'impression', content: 'x'.repeat(601), sources: [source.id, '#00000000', '#ffffffff'] }));
      },
      context => {
        const result = results(context.messages).at(-1)!;
        const text = JSON.stringify(result.content);
        assert.equal(result.isError, true);
        assert.match(text, /601/); assert.match(text, /at most 200 characters/);
        assert.match(text, /#00000000/); assert.match(text, /#ffffffff/);
        assert.equal(f.store.development(['person:qq:user:7']).length, 0);
        return answer(call('remember', { kind: 'impression', title: 'Someone', content: 'Said hello', importance: 5, scope: 'person:qq:user:7', sources: [source.id], supersedes: null, subjects: null, fictional: null }));
      },
      context => {
        assert.equal(results(context.messages).at(-1)!.isError, false);
        assert.equal(f.store.development(['person:qq:user:7']).length, 1);
        return answer('Reviewed');
      },
    ]);
    await f.reviewer.review({ batchId: 'review:test', events: [source] });
  } finally { f.store.close(); }
});

test('direct memory writes report every invalid source and the available character budget without writing', () => {
  const f = fixture();
  try {
    const source = event(f.store);
    const base = { kind: 'practice' as const, title: 'Style', content: 'x'.repeat(50), importance: 5, sources: [source.id] };
    f.store.writeMemory(base, false, { entryChars: 60, scopeChars: 60 });
    assert.throws(() => f.store.writeMemory({ ...base, content: 'y'.repeat(30), sources: [source.id, '#00000000', '#ffffffff'] }, false, { entryChars: 60, scopeChars: 60 }), error => {
      const text = String(error);
      assert.match(text, /#00000000/); assert.match(text, /#ffffffff/);
      assert.match(text, /80 characters.*60/); assert.match(text, /10 characters/);
      return true;
    });
    assert.equal(f.store.development(['global']).length, 1);
  } finally { f.store.close(); }
});

test('memory budgets count Unicode code points consistently before and after storage', async () => {
  const f = fixture();
  try {
    f.cfg.development.personChars = 40; f.cfg.development.scopeChars = 40; f.restart();
    const source = event(f.store);
    const remember = f.reviewTools.current().find(tool => tool.name === 'remember')!;
    const args = { kind: 'impression' as const, title: 'P7', content: '🙂'.repeat(40), importance: 5, scope: 'person:qq:user:7', sources: [source.id] };
    await remember.prepareArguments!(args);
    const impression = f.store.writeMemory(args, false, f.cfg.development);
    assert.deepEqual(f.store.inspectMemoryWrite({ ...args, supersedes: impression.id }, f.cfg.development).problems, []);
    assert.match(f.store.inspectMemoryWrite({ ...args, content: args.content + '字', supersedes: impression.id }, f.cfg.development).problems.join('\n'), /41 characters.*limit of 40/);
    const practice = { ...args, kind: 'practice' as const, scope: 'global', content: '🙂'.repeat(30) };
    f.store.writeMemory(practice, false, f.cfg.development);
    f.store.writeMemory({ ...practice, content: '🙂'.repeat(10) }, false, f.cfg.development);
    assert.match(f.store.inspectMemoryWrite({ ...practice, content: '字' }, f.cfg.development).problems.join('\n'), /41 characters.*limit of 40/);
    const note = { ...args, kind: 'note' as const, title: '🙂'.repeat(200), content: '🙂'.repeat(12_000) };
    await remember.prepareArguments!(note);
    const saved = f.store.writeMemory(note, false);
    assert.throws(() => f.store.writeMemory({ ...note, content: note.content + '字' }, false), /too long/);
    assert.throws(() => handleControl(f.store, { args: ['memory', 'correct', saved.id, note.content + '字'] }), /too long/);
    assert.doesNotThrow(() => handleControl(f.store, { args: ['memory', 'correct', saved.id, note.content] }));
  } finally { f.store.close(); }
});
