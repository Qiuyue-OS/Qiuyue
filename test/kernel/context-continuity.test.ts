import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createModels, fauxAssistantMessage as answer, fauxText, fauxToolCall as call, getCurrentSystemPrompt, getCurrentTools, toToolDeclaration, type FauxResponseFactory, type Message } from '@earendil-works/pi-ai';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../../src/store.js';
import { handleControl } from '../../src/control.js';
import { HEALTHY } from '../../src/attention-health.js';
import { LifeRuntime } from '../../src/runtime.js';
import { CHATGPT } from '../../src/oauth-store.js';
import { PiBrain } from '../../src/brain.js';
import { createTools } from '../../src/tools.js';
import { Credentials, createRedactionSecretSource, redactionSecrets } from '../../src/credentials.js';
import { actionSummary } from '../../src/runtime-context.js';
import { contextRecordId, estimatedContextTokens, textTokens, estimateTokens, portableMessages } from '../../src/context.js';
import { deferred, event, fixture, textMsg } from '../helpers/runtime.js';

const snapshots = (messages: Message[]) => messages.filter(message => message.role === 'user' && typeof message.content === 'string' && message.content.startsWith('<runtime_data>'));
const isSummary = (messages: Message[]) => messages.at(-1)?.role === 'user' && typeof messages.at(-1)?.content === 'string' && (messages.at(-1)!.content as string).startsWith('Internal working context consolidation:');
function smallWindow(f: ReturnType<typeof fixture>) {
  // The faux provider's usage omits tool schemas. Keep this pressure fixture
  // small and test the complete catalog separately at the actual request seam.
  f.cfg.apps.chat_main!.tools = { allow: ['send_message', 'send_private', 'react', 'nudge_member', 'get_message', 'get_member'], deny: [] };
  // This fixed-size pressure scenario exercises core exchanges, independently of optional gallery tools.
  f.cfg.apps.gallery!.enabled = false;
  f.restart();
  // Keep a fixed amount of conversation space above instructions and schemas.
  // Prompt edits must not turn the fixture's idle threshold into permanent pressure.
  f.cfg.limits.outputReserveTokens = 4096;
  const fixed = textTokens(f.brain.agent.state.systemPrompt) + estimateTokens(f.tools.current().map(toToolDeclaration));
  f.cfg.limits.contextTokens = f.cfg.limits.outputReserveTokens + f.cfg.limits.contextSafetyTokens + Math.ceil((fixed + 700) / 0.7);
  f.cfg.compaction.keepRecentTokens = 1500;
  f.cfg.compaction.summaryMaxTokens = 512;
  f.cfg.compaction.retries = 0;
}
/**
 * A thought whose words stay in the working context. A reply keeps only its actions (ADR-0024), so the long text rides in
 * a send, which ends the thought as the old reply did. The label ends the text, past the part of it a runtime snapshot
 * previews, so a snapshot never shows it; a counter keeps each send its own.
 */
let sends = 0;
const longSend = (label: string, repeat = 1100) => answer(call('chat_main__send_message', { group_id: 100, message: textMsg(`${++sends} ${'old working fact '.repeat(repeat)}${label}`) }));

test('unknown actions use the same bounded recent window and redaction as other receipts', async () => {
  const { store, brain, faux, sent } = fixture();
  try {
    const { action } = store.beginAction('old', 'send', {
      text: 'Ticket 88', options: [{ headers: { Cookie: 'session=private-arg' }, payload: '{"apiKey":"private-json"}' }],
    }, [], [], null, undefined, true);
    store.finishAction(action.id, 'unknown', { message: [
      'Cookie: first=private-a; second=private-b',
      'Authorization: Digest username="private-c", response="private-d"',
      'Outcome still unconfirmed',
    ].join('\r\n') });
    for (let i = 0; i < 12; i++) {
      const next = store.beginAction('new-' + i, 'send', { i }, [], [], null, undefined, true).action;
      store.finishAction(next.id, 'success', { ok: true });
    }
    assert.ok(!store.actions(10).some(item => item.id === action.id));
    let request: Message[] = [];
    event(store, 'What is pending?');
    faux.setResponses([context => { request = snapshots(context.messages); return answer('Wait for verification'); }]);
    await brain.run(store.claim(10)!);
    const content = request[0]?.content;
    assert.ok(typeof content === 'string');
    const data = JSON.parse(content.slice('<runtime_data>'.length, -'</runtime_data>'.length));
    const shown = data.actualActions.find((item: { id: string }) => item.id === action.id);
    assert.equal(shown, undefined);
    assert.doesNotMatch(JSON.stringify(request), /private-/);
    const original = store.actionById(action.id)!;
    const inspected = store.inspectActionRedacted(action.id)!.action;
    const summary = actionSummary(original, 240);
    assert.deepEqual(summary, {
      id: action.id, kind: action.kind, createdAt: action.createdAt, status: 'unknown',
      args: inspected.args, result: inspected.result,
    });
    assert.match(JSON.stringify(summary), /Outcome still unconfirmed/);
    assert.deepEqual(actionSummary({ ...original, result: { message: 'Cookie: ' + 'private-'.repeat(100) } }, 40).result,
      { message: 'Cookie: [redacted]' }, 'redact before truncating');
    assert.equal(original.status, 'unknown');
    assert.match(JSON.stringify(original.result), /private-d/);
    assert.deepEqual(sent, []);
  } finally { store.close(); }
});

test('runtime_data removes header arrays and bare credentials before previewing recent receipts', async t => {
  const { cfg, store, tools, faux } = fixture();
  const dir = mkdtempSync(join(tmpdir(), 'runtime-receipts-'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  cfg.credentialsFile = join(dir, 'credentials.json');
  const active = 'opaqueValue95', saved = active + 'Old';
  const encoded = '{"value":"private-whole"}';
  writeFileSync(cfg.credentialsFile, JSON.stringify({ version: 1, credentials: { WEBUI_TOKEN: saved, OLD_JSON_KEY: encoded }, changes: [] }));
  const credentials = new Credentials({ file: cfg.credentialsFile }, { WEBUI_TOKEN: active });
  const secrets = redactionSecrets(cfg, credentials);
  const models = createModels();
  models.setProvider(faux.provider);
  const brain = new PiBrain(cfg, store, tools, { model: faux.getModel(), stream: models.streamSimple.bind(models) },
    undefined, undefined, credentials.get, 'main', undefined, secrets);
  const pairs = [['Cookie', 'a=private-a; b=' + 'private-b'.repeat(300)], ['Authorization', 'Digest username="private-u", response="private-r"'], ['Host', 'example.org']];
  const previous = event(store, 'Previous exchange');
  store.acknowledge(store.claim(1)!.batchId);
  const sent = store.beginAction('sent', 'chat_main__send_message', { group_id: 100, message: textMsg('Sent'), note: saved },
    [previous.id], [previous.id], null, 'chat:900:group:100').action;
  store.finishAction(sent.id, 'success', { note: active, headers: pairs });
  const pending = (headers: unknown, index: number) => {
    const { action } = store.beginAction('old-' + index, 'send', { headers, index, note: saved }, []);
    store.finishAction(action.id, 'unknown', { message: JSON.stringify(headers), note: active, extra: encoded });
    return action.id;
  };
  const older = [pairs, pairs.flat(), pairs.map(([name, value]) => ({ name, value })), pairs.map(([key, val]) => ({ key, val }))].map(pending);
  const recent = pending(pairs, 4);
  event(store, 'Any unconfirmed attempts?');
  let request: Message[] = [];
  faux.setResponses([context => { request = structuredClone(context.messages); return answer('Wait for verification'); }]);
  await brain.run(store.claim(10)!);
  const content = snapshots(request)[0]?.content;
  assert.ok(typeof content === 'string');
  assert.ok(!/private-|opaqueValue95|\[redacted\]Old/.test(content), 'credentials reached runtime_data');
  const seed = request.filter(item => item.role === 'assistant' || item.role === 'toolResult');
  assert.match(JSON.stringify(seed), /Sent/);
  assert.ok(!/private-|opaqueValue95|\[redacted\]Old/.test(JSON.stringify(seed)), 'a replayed receipt bypassed the runtime filter');
  const data = JSON.parse(content.slice('<runtime_data>'.length, -'</runtime_data>'.length));
  for (const id of [...older, recent]) {
    const shown = data.actualActions.find((item: { id: string }) => item.id === id);
    const inspected = store.inspectActionRedacted(id, secrets)!.action;
    assert.equal(shown.status, 'unknown');
    assert.deepEqual(shown.args, inspected.args);
    assert.deepEqual(shown.result, inspected.result);
    assert.equal(shown.args.note, '[redacted]');
    assert.equal(shown.result.note, '[redacted]');
    assert.equal(shown.result.extra, '[redacted]');
    assert.match(shown.result.message, /example.org/, 'redaction must precede truncation');
  }
});

test('runtime_data and both inspect_actions views clean prefixed and cut-off headers before previewing them', async t => {
  const { store, brain, faux, tools } = fixture();
  t.after(() => store.close());
  const remote = 'private-header;' + 'x'.repeat(10000);
  const node = 'Upstream HTTP error: ' + JSON.stringify({
    message: JSON.stringify({ rawHeaders: ['Cookie', 'sid=private-nested', 'X-Trace', 'OK-logline'] }), id: 25,
  });
  const fetch = 'Fetch: ' + JSON.stringify(JSON.stringify([['Authorization', 'custom private-double']]));
  const fragments = [
    node, node.slice(0, node.indexOf('private-nested') + 'private-nested'.length),
    fetch, fetch.slice(0, -5),
    JSON.stringify({ headers: [{ value: 'private-reverse', comment: 'y'.repeat(400), name: 'Cookie' }] }).slice(0, 400),
    'Fetch: [["Cookie","sid=private-fetch"],["Host","example.org"]]',
    'Node: {"rawHeaders":["Set-Cookie","sid=private-node"]}',
    'HAR: [{"name":"Cookie","value":"sid=private-har"}]',
    `[["Authorization","custom ${remote}`,
    `{"rawHeaders":["Host","example.org","Cookie","sid=${remote}`,
    `[{"key":"Proxy-Authorization","val":"custom ${remote}`,
    `HAR: {"value":"sid=${remote}","name":"Cookie"`,
  ];
  const ids: string[] = [];
  let runtime = '';
  // Exercise every shape in the recent window, including the delta after the first ten.
  for (const [i, fragment] of fragments.entries()) {
    const { action } = store.beginAction('partial-' + i, 'send', { text: fragment }, []);
    store.finishAction(action.id, 'unknown', { message: fragment });
    ids.push(action.id);
    if (ids.length % 10 && ids.length < fragments.length) continue;
    event(store, 'Check the receipts');
    faux.setResponses([context => { runtime = JSON.stringify(snapshots(context.messages)); return answer('Wait for confirmation'); }]);
    await brain.run(store.claim(10)!);
  }
  const inspect = tools.current().find(tool => tool.name === 'inspect_actions')!;
  const summary = JSON.stringify((await inspect.execute('summary', {})).content);
  for (const id of ids) {
    const detail = JSON.stringify((await inspect.execute('detail', { id })).content);
    for (const view of [runtime, summary, detail]) {
      assert.ok(view.includes(id) && view.includes('[redacted]'));
      assert.ok(!view.includes('private-') && !view.includes('x'.repeat(40)), 'a header reached the model');
    }
  }
  assert.match(runtime, /example\.org/);
  for (const view of [runtime, summary]) assert.match(view, /OK-logline/);
});

test('one running brain and inspector follow file rotation without losing the startup credentials', async t => {
  const { cfg, store, plugins, faux } = fixture();
  const dir = mkdtempSync(join(tmpdir(), 'rotating-brain-'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  cfg.credentialsFile = join(dir, 'credentials.json');
  const save = (version: string) => writeFileSync(cfg.credentialsFile, JSON.stringify({
    version: 1, credentials: { MODEL_API_KEY: 'opaqueModel' + version, BRIDGE_TOKEN: 'opaqueBridge' + version }, changes: [],
  }));
  save('First');
  const initial = new Credentials({ file: cfg.credentialsFile }, {});
  const secrets = createRedactionSecretSource(() => cfg, initial.paths, initial);
  const models = createModels();
  models.setProvider(faux.provider);
  let brain: PiBrain;
  const tools = createTools(cfg, store, () => brain.thought, undefined, plugins, secrets);
  brain = new PiBrain(cfg, store, tools, { model: faux.getModel(), stream: models.streamSimple.bind(models) },
    undefined, undefined, initial.get, 'main', undefined, secrets);
  const inspect = tools.current().find(tool => tool.name === 'inspect_actions')!;
  const think = async () => {
    event(store, 'Check pending actions');
    let runtime = '';
    faux.setResponses([context => { runtime = JSON.stringify(snapshots(context.messages)); return answer('Wait for confirmation'); }]);
    await brain.run(store.claim(10)!);
    return runtime;
  };
  await think();
  const record = (version: string) => {
    save(version);
    const text = `Ticket ${version} opaqueModelFirst opaqueBridgeFirst opaqueModel${version} opaqueBridge${version}`;
    const { action } = store.beginAction('attempt-' + version, 'send', { text }, []);
    store.finishAction(action.id, 'unknown', { message: text });
    return action.id;
  };
  const first = record('Second');
  const runtime = await think();
  assert.ok(runtime.includes(first) && runtime.includes('Ticket Second'));
  assert.ok(!runtime.includes('opaque'), 'rotated credential reached runtime_data');
  record('Third');
  const summary = JSON.stringify((await inspect.execute('summary', {})).content);
  assert.ok(summary.includes('Ticket Third') && !summary.includes('opaque'), 'summary used outdated credentials');
  const last = record('Fourth');
  const detail = JSON.stringify((await inspect.execute('detail', { id: last })).content);
  assert.ok(detail.includes('Ticket Fourth') && !detail.includes('opaque'), 'detail used outdated credentials');
  assert.equal(initial.get('MODEL_API_KEY'), 'opaqueModelFirst');
});

for (const restart of [false, true]) test(`credential registration cleans cached runtime data and inspection results ${restart ? 'across an endpoint handoff' : 'in the same brain'}`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rotating-history-'));
  const database = join(dir, 'life.sqlite');
  let f = fixture(undefined, new Store(database));
  t.after(() => { f.store.close(); rmSync(dir, { recursive: true, force: true }); });
  const file = join(dir, 'credentials.json');
  const save = (credentials: Record<string, string>) => writeFileSync(file, JSON.stringify({ version: 1, credentials, changes: [] }));
  const modelKey = 'opaqueModelFuture', bridgeKey = 'opaqueBridgeFuture';
  const content = 'Ticket 52 ' + modelKey + ' ' + bridgeKey;
  const start = (endpoint: string) => {
    const { cfg, store, faux, plugins } = f;
    cfg.credentialsFile = file;
    const initial = new Credentials({ file }, {});
    const secrets = createRedactionSecretSource(() => cfg, initial.paths, initial);
    const models = createModels();
    models.setProvider(faux.provider);
    let brain: PiBrain;
    const tools = createTools(cfg, store, () => brain.thought, undefined, plugins, secrets);
    brain = new PiBrain(cfg, store, tools, { model: { ...faux.getModel(), baseUrl: endpoint }, stream: models.streamSimple.bind(models) },
      undefined, undefined, initial.get, 'main', undefined, secrets);
    return brain;
  };
  const archived = () => f.store.db.prepare('SELECT id,message,source_ids FROM context_records').all();
  const pending = (key: string) => {
    const { action } = f.store.beginAction(key, 'send', { text: content, attempt: key }, []);
    f.store.finishAction(action.id, 'unknown', { message: content });
    return action.id;
  };
  save({ MODEL_API_KEY: 'startup' });
  let brain = start('https://before.example');
  const first = pending('first');
  event(f.store, 'Inspect the pending action');
  f.faux.setResponses([
    answer([call('inspect_actions', {}), call('inspect_actions', { id: first }), call('set_activity', { activity: 'Verifying' })]),
    answer('Waiting'),
  ]);
  await brain.run(f.store.claim(10)!);
  const prior = archived().filter(row => String(row.message).includes(modelKey));
  assert.ok(prior.some(row => String(row.message).includes('<runtime_data>')));
  assert.equal(prior.filter(row => String(row.message).includes('inspect_actions')).length, 2);
  let checkpointIds: string[] = [];
  const next = async () => {
    event(f.store, 'Any news?');
    let sent: Message[] = [];
    f.faux.setResponses([context => {
      sent = structuredClone(context.messages);
      checkpointIds = JSON.parse(String(f.store.db.prepare('SELECT data FROM working_context').get()!.data)).messageIds;
      return answer('Wait');
    }]);
    await brain.run(f.store.claim(10)!);
    return sent;
  };
  const warm = await next();
  save({ MODEL_API_KEY: 'unrelated' });
  const unchanged = await next();
  assert.equal(JSON.stringify(unchanged.slice(0, warm.length)), JSON.stringify(warm));
  assert.ok(JSON.stringify(unchanged).includes(modelKey));
  // An earlier handoff may have left a plain-text copy reachable via read_context.
  const inspections = unchanged.filter(message => message.role === 'toolResult' && message.toolName === 'inspect_actions');
  const [handoff] = f.store.archiveContext(portableMessages(inspections, { flattenToolCalls: true }), []);
  assert.ok(JSON.stringify(f.store.contextRecord(handoff!)).includes(modelKey));
  save({ MODEL_API_KEY: modelKey, BRIDGE_TOKEN: bridgeKey });
  if (restart) {
    f.store.close();
    f = fixture(undefined, new Store(database));
    brain = start('https://after.example');
  }
  const second = pending('second');
  assert.notEqual(second, first);
  const sent = await next();
  assert.ok(!/opaque(Model|Bridge)Future/.test(JSON.stringify(sent)), 'a cached credential reached the model');
  const updates = snapshots(sent).map(message => JSON.parse(String(message.content).slice('<runtime_data>'.length, -'</runtime_data>'.length)));
  assert.equal(updates[0].format, 'snapshot');
  assert.equal(updates[0].actualActions[0].id, first);
  assert.equal(updates[0].actualActions[0].status, 'unknown');
  assert.equal(updates[0].actualActions[0].args.text, 'Ticket 52 [redacted] [redacted]');
  assert.equal(updates.at(-1).format, 'delta');
  assert.deepEqual(updates.at(-1).actualActions.upsert.map((action: { id: string }) => action.id), [second]);
  const results = sent.filter(message => message.role === 'toolResult' && message.toolName === 'inspect_actions');
  assert.equal(results.length, 2);
  for (const result of results) assert.ok(JSON.stringify(result).includes(first) && JSON.stringify(result).includes('Ticket 52'));
  assert.ok(!/opaque(Model|Bridge)Future/.test(JSON.stringify(archived())), 'an old context record still contained a credential');
  assert.match(JSON.stringify(f.store.contextRecord(handoff!)), /Ticket 52/);
  for (const row of prior) {
    const record = f.store.contextRecord(String(row.id))!;
    assert.deepEqual(record.sources, JSON.parse(String(row.source_ids)));
    assert.match(JSON.stringify(record.message), /Ticket 52/);
    const replacement = contextRecordId(record.message);
    assert.ok(checkpointIds.includes(replacement), 'the checkpoint must be refreshed before dispatch');
    assert.deepEqual(f.store.contextRecord(replacement)?.sources, record.sources, 'the replacement keeps its original sources');
  }
  assert.equal(f.store.actionById(first)?.status, 'unknown');
  assert.equal(f.store.logs(100).some(row => row.kind === 'context_model_handoff'), restart);
  const budget = f.store.logs(100).find(row => row.kind === 'context_budget')!.data as { basis: string };
  assert.equal(budget.basis, restart ? 'estimate' : 'usage');
  const again = await next();
  assert.equal(JSON.stringify(again.slice(0, sent.length)), JSON.stringify(sent));
});

test('rotation between tool calls also cleans clipped previews and inspection pages before the next request', async t => {
  const { cfg, store, faux, plugins } = fixture();
  t.after(() => store.close());
  const secrets: string[] = [];
  const models = createModels();
  models.setProvider(faux.provider);
  let brain: PiBrain;
  const tools = createTools(cfg, store, () => brain.thought, undefined, plugins, () => secrets);
  brain = new PiBrain(cfg, store, tools, { model: faux.getModel(), stream: models.streamSimple.bind(models) },
    undefined, undefined, undefined, 'main', undefined, () => secrets);
  const value = 'lateRotation\\value';
  const { action } = store.beginAction('preview', 'send', { text: 'Ticket 53 ' + value }, []);
  store.finishAction(action.id, 'unknown', { message: 'Receipt ' + value + ' ' + 'x'.repeat(9000) });
  let before: Message[] = [], after: Message[] = [];
  event(store, 'Inspect the receipt');
  faux.setResponses([
    answer([call('inspect_actions', {}), call('inspect_actions', { id: action.id })]),
    context => {
      before = structuredClone(context.messages);
      secrets.push(value);
      return answer(call('set_activity', { activity: 'Checking' }));
    },
    context => { after = structuredClone(context.messages); return answer('Wait'); },
  ]);
  await brain.run(store.claim(10)!);
  assert.ok(snapshots(before).some(message => JSON.stringify(message).includes('lateRotation')));
  assert.equal(before.filter(message => message.role === 'toolResult' && JSON.stringify(message).includes('lateRotation')).length, 2);
  assert.ok(after.some(message => JSON.stringify(message).includes('Ticket 53')));
  assert.equal(after.filter(message => message.role === 'toolResult' && message.toolName === 'inspect_actions').length, 2);
  assert.ok(!JSON.stringify(after).includes('lateRotation'), 'a paginated or previewed value reached the next request');
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM context_records WHERE instr(message,'lateRotation')").get()!.n, 0);
});

test('new runs preserve the exact preceding request prefix and what earlier replies did, not what they said', async () => {
  const f = fixture(); let prefix: Message[] = [];
  try {
    event(f.store, 'Talk about the Moon first');
    f.faux.setResponses([context => {
      prefix = structuredClone(context.messages);
      assert.doesNotMatch(getCurrentSystemPrompt(context.messages), /<runtime_data>|\d{4}-\d{2}-\d{2}T/);
      return answer([fauxText('Judgment only in the previous model reply: discuss lunar maria next.'), call('chat_main__nudge_member', { group_id: 100, user_id: 7 })]);
    }]);
    await f.brain.run(f.store.claim(20)!);
    event(f.store, 'Continue the conversation', 200);
    f.faux.setResponses([context => {
      assert.deepEqual(context.messages.slice(0, prefix.length), prefix);
      assert.doesNotMatch(JSON.stringify(context.messages), /Judgment only in the previous model reply/);
      assert.match(JSON.stringify(context.messages), /chat_main__nudge_member/);
      // The first message came in its own observation, so no delta repeats it as a recent event.
      assert.equal(snapshots(context.messages).length, 1);
      return answer('Continue');
    }]);
    await f.brain.run(f.store.claim(20)!);
  } finally { f.store.close(); }
});

test('tool turns append changed state without rewriting prior snapshots or repeating unchanged state', async () => {
  const f = fixture(); let prefix: Message[] = [];
  try {
    const source = event(f.store, 'Read first, then record the activity');
    f.faux.setResponses([
      context => { prefix = structuredClone(context.messages); return answer(call('read_event', { id: source.id })); },
      context => {
        assert.deepEqual(context.messages.slice(0, prefix.length), prefix);
        assert.equal(snapshots(context.messages).length, 1);
        return answer(call('set_activity', { activity: 'Researching lunar maria' }));
      },
      context => {
        assert.deepEqual(context.messages.slice(0, prefix.length), prefix);
        const states = snapshots(context.messages);
        assert.equal(states.length, 2);
        assert.match(JSON.stringify(states.at(-1)), /Researching lunar maria/);
        assert.equal(context.messages.at(-2)?.role, 'toolResult');
        return answer('Rest');
      },
    ]);
    await f.brain.run(f.store.claim(20)!);
  } finally { f.store.close(); }
});

test('budget pressure produces a handoff summary and retains the latest observation and durable state', async () => {
  const f = fixture(); let summaries = 0; let calls = 0;
  try {
    // A send's preview stays in each full snapshot, so leave room for the ten a snapshot shows.
    smallWindow(f); f.cfg.limits.contextTokens += 1500;
    const source = event(f.store, 'An earlier source');
    f.store.setActivity('Keep researching lunar maria', [source.id]);
    f.store.schedule('Watch the Moon together tomorrow', 'commitment', Date.now() + 86400000, [source.id]);
    f.faux.setResponses(Array.from({ length: 40 }, () => context => {
      calls++;
      if (isSummary(context.messages)) {
        summaries++;
        assert.match(JSON.stringify(context.messages), /Judgment found only in old exchanges/);
        return answer('Handoff: the judgment found only in old exchanges merits discussion; verify experiences by source ID.');
      }
      assert.ok(estimatedContextTokens(context.messages) < f.cfg.limits.contextTokens);
      assert.match(JSON.stringify(snapshots(context.messages).at(-1)), /Keep researching lunar maria/);
      assert.match(JSON.stringify(snapshots(context.messages).at(-1)), /Watch the Moon together tomorrow/);
      return longSend('Judgment found only in old exchanges.', 600);
    }));
    for (let index = 0; index < 8; index++) {
      const latest = event(f.store, `Latest observation ${index}`);
      await f.brain.run(f.store.claim(20)!);
      assert.match(JSON.stringify(f.brain.agent.state.messages), new RegExp(latest.id));
    }
    assert.ok(summaries > 0);
    assert.equal(f.store.dailyCalls(), calls);
    assert.equal(calls, 8 + summaries);
    assert.equal(f.store.logs(100).filter(log => log.kind === 'context_compacted').length, summaries);
    assert.match(JSON.stringify(f.brain.agent.state.messages), /Handoff:/);
    assert.equal(f.store.event(source.id)?.status, 'processed');
  } finally { f.store.close(); }
});

function memoryFrom(store: Store, sourceId: string) {
  return store.writeMemory({ kind: 'experience', title: 'Meeting', content: 'Meeting on Friday', importance: 5, sources: [sourceId] }, false);
}

test('an operator correction starts a fresh working context while keeping the original observation', async () => {
  const f = fixture();
  try {
    const source = event(f.store, 'The meeting is on Friday');
    const memory = memoryFrom(f.store, source.id);
    f.faux.setResponses([answer('Old judgment only in model exchanges')]);
    await f.brain.run(f.store.claim(20)!);
    handleControl(f.store, { args: ['memory', 'correct', memory.id, 'Meeting moved to Monday'] });
    event(f.store, 'When is the meeting?');
    f.faux.setResponses([context => {
      assert.doesNotMatch(JSON.stringify(context.messages), /Old judgment only in model exchanges/);
      assert.match(JSON.stringify(context.messages), /Meeting moved to Monday/);
      assert.equal(snapshots(context.messages).length, 1);
      return answer('Continue');
    }]);
    await f.brain.run(f.store.claim(20)!);
    assert.equal(f.store.event(source.id)?.text, source.text);
  } finally { f.store.close(); }
});

test('retirement during summarization invalidates its result before any further model call', async () => {
  const f = fixture(); const entered = deferred(); const release = deferred();
  try {
    smallWindow(f);
    const source = event(f.store, 'The meeting is on Friday');
    const memory = memoryFrom(f.store, source.id);
    f.faux.setResponses([longSend('Previous statement')]);
    await f.brain.run(f.store.claim(20)!);
    event(f.store, 'Trigger consolidation');
    let furtherCalls = 0;
    f.faux.setResponses([
      async context => {
        assert.ok(isSummary(context.messages)); entered.resolve(); await release.promise;
        return answer('Old summary that must not be retained');
      },
      () => { furtherCalls++; return answer('Must not be called'); },
    ]);
    const work = f.brain.run(f.store.claim(20)!);
    const rejected = assert.rejects(work, /state changed/);
    await entered.promise;
    handleControl(f.store, { args: ['memory', 'retire', memory.id] });
    release.resolve(); await rejected;
    assert.equal(furtherCalls, 0);
    assert.doesNotMatch(JSON.stringify(f.brain.agent.state.messages), /Old summary that must not be retained/);
    f.store.releaseClaims();
    f.faux.setResponses([answer('Recover from the current state')]);
    await f.brain.run(f.store.claim(20)!);
  } finally { release.resolve(); f.store.close(); }
});

test('a summary lost to a transport error fails the run and keeps the previous window without acknowledging new observations', async () => {
  const f = fixture();
  try {
    smallWindow(f);
    event(f.store, 'Previous observation');
    f.faux.setResponses([longSend('Judgment not yet saved to long-term memory.')]);
    await f.brain.run(f.store.claim(20)!);
    const source = event(f.store, 'New observation triggering consolidation');
    f.faux.setResponses([context => {
      assert.ok(isSummary(context.messages));
      return { ...answer('Partial summary'), stopReason: 'error', errorMessage: 'gateway timeout' };
    }]);
    await assert.rejects(f.brain.run(f.store.claim(20)!), /continuity summary was not generated completely: gateway timeout/);
    assert.equal(f.store.event(source.id)?.status, 'processing');
    assert.equal(f.store.processedCount(), 1);
    assert.equal(f.store.dailyCalls(), 2);
    assert.doesNotMatch(JSON.stringify(f.brain.agent.state.messages), /Partial summary/);
    assert.match(JSON.stringify(f.brain.agent.state.messages), /Judgment not yet saved to long-term memory/);
    f.store.releaseClaims();
    f.faux.setResponses([answer('Complete replacement summary preserving the earlier judgment'), answer('Read again')]);
    await f.brain.run(f.store.claim(20)!);
  } finally { f.store.close(); }
});

test('observations arriving during summarization are steered into the same run and acknowledged after consumption', async () => {
  const f = fixture(); const entered = deferred(); const release = deferred();
  try {
    smallWindow(f);
    event(f.store, 'Previous observation');
    f.faux.setResponses([longSend('Previous working record.')]);
    await f.brain.run(f.store.claim(20)!);
    event(f.store, 'Start the next run');
    f.faux.setResponses([
      async context => {
        assert.ok(isSummary(context.messages)); entered.resolve(); await release.promise;
        return answer('Handoff summary of the previous working record');
      },
      answer('Ready to continue'),
      context => {
        assert.match(JSON.stringify(context.messages), /New observation arriving during summarization/);
        return answer('Considered together');
      },
    ]);
    const work = f.brain.run(f.store.claim(20)!);
    await entered.promise;
    const latest = event(f.store, 'New observation arriving during summarization', 200);
    assert.equal(await f.brain.steer(f.store.claim(20)!), true);
    assert.equal(f.store.event(latest.id)?.status, 'processing');
    release.resolve(); await work;
    assert.equal(f.store.event(latest.id)?.status, 'processed');
    assert.equal(f.store.processedCount(), 3);
  } finally { release.resolve(); f.store.close(); }
});

test('summary requests reuse the original system, tools and verbatim history prefix with bounded output', async () => {
  const f = fixture(); let prefix: Message[] = [];
  try {
    smallWindow(f); event(f.store, 'Previous observation');
    f.faux.setResponses([ (context, options) => {
      prefix = structuredClone(context.messages);
      assert.equal(options?.maxTokens, f.cfg.limits.outputReserveTokens);
      return longSend('Previous judgment');
    } ]);
    await f.brain.run(f.store.claim(20)!);
    event(f.store, 'Continue');
    f.faux.setResponses([
      (context, options) => {
        assert.ok(isSummary(context.messages));
        assert.equal(getCurrentSystemPrompt(context.messages), getCurrentSystemPrompt(prefix));
        assert.deepEqual(getCurrentTools(context.messages), getCurrentTools(prefix));
        assert.deepEqual(context.messages.slice(1, prefix.length), prefix.slice(1));
        assert.ok(options!.maxTokens! < f.cfg.compaction.summaryMaxTokens);
        return answer('The earlier judgment is still verifiable; continue the current topic.');
      }, answer('Continue'),
    ]);
    await f.brain.run(f.store.claim(20)!);
    const summary = JSON.stringify(f.brain.agent.state.messages);
    assert.match(summary, /Original record IDs: ctx:/);
  } finally { f.store.close(); }
});

test('SQLite checkpoints restore the compacted window, source records and tools after reopening', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-context-')); const path = join(dir, 'life.sqlite');
  let f = fixture(undefined, new Store(path));
  try {
    smallWindow(f); event(f.store, 'Observation before restart');
    f.faux.setResponses([answer(call("find_tools", { names: ['chat_main__get_member'] })), longSend('Judgment only in working history')]);
    await f.brain.run(f.store.claim(20)!);
    event(f.store, 'Trigger compaction');
    f.faux.setResponses([answer('Handoff summary that must survive restart.'), answer('Run completed')]);
    await f.brain.run(f.store.claim(20)!);
    const recordId = JSON.stringify(f.brain.agent.state.messages).match(/ctx:[0-9a-f]{64}/)![0];
    assert.ok(f.store.contextRecord(recordId));
    f.store.close(); f = fixture(undefined, new Store(path)); smallWindow(f); f.store.recover();
    event(f.store, 'Observation after restart');
    f.faux.setResponses([context => {
      assert.match(JSON.stringify(context.messages), /Handoff summary that must survive restart/);
      assert.ok(getCurrentTools(context.messages).some(tool => tool.name === "chat_main__get_member"));
      return answer(call('read_context', { id: recordId }));
    }, context => {
      assert.ok(context.messages.some(message => message.role === 'toolResult' && message.toolName === 'read_context' && !message.isError));
      return answer('Recovery completed');
    }]);
    await f.brain.run(f.store.claim(20)!);
  } finally { f.store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('checkpoint write failure keeps the prior window and observation acknowledgement atomic', async () => {
  const f = fixture();
  try {
    event(f.store, 'Acknowledged observation'); f.faux.setResponses([answer('Previous complete window')]);
    await f.brain.run(f.store.claim(20)!);
    const previous = f.store.db.prepare('SELECT data FROM working_context').get()!.data;
    f.store.db.exec("CREATE TRIGGER reject_checkpoint BEFORE INSERT ON working_context BEGIN SELECT RAISE(ABORT,'checkpoint write failure'); END;");
    const next = event(f.store, 'Unacknowledged observation'); f.faux.setResponses([answer('Window that must not be committed')]);
    await assert.rejects(f.brain.run(f.store.claim(20)!), /checkpoint write failure/);
    assert.equal(f.store.processedCount(), 1); assert.equal(f.store.event(next.id)?.status, 'processing');
    assert.equal(f.store.db.prepare('SELECT data FROM working_context').get()!.data, previous);
    assert.match(JSON.stringify(f.brain.agent.state.messages), /Acknowledged observation/);
    assert.doesNotMatch(JSON.stringify(f.brain.agent.state.messages), /Unacknowledged observation|Window that must not be committed/);
    f.store.db.exec('DROP TRIGGER reject_checkpoint'); f.store.releaseClaims();
    f.faux.setResponses([answer('Committed after reprocessing')]); await f.brain.run(f.store.claim(20)!);
    assert.equal(f.store.processedCount(), 2);
  } finally { f.store.close(); }
});

test('pressure can be resolved by pruning old tool output without a summary call', async () => {
  const f = fixture({ execute: async () => ({ content: 'raw original '.repeat(1000) }) });
  try {
    smallWindow(f); f.cfg.limits.contextTokens += 4000; event(f.store, 'Read a large result');
    // She does something beside reading, so what she read stays (a thought of lookups alone leaves none, ADR-0024).
    f.faux.setResponses([answer([call("chat_main__get_message", { message_id: 1 }), call('set_activity', { activity: 'Reading' })]), answer('Finished reading')]);
    await f.brain.run(f.store.claim(20)!);
    const originalResult = f.brain.agent.state.messages.find(message => message.role === 'toolResult')!;
    const originalId = (await import('../../src/context.js')).contextRecordId(originalResult);
    // Set pressure explicitly; smaller runtime deltas no longer fill the old fixed window in two runs.
    // The last reply took no action and left no turn; its usage is in the trace.
    const usage = (f.store.logs().find(log => log.kind === 'thought_turn_completed')!.data as { usage: { input: number; cacheRead: number; cacheWrite: number; output: number } }).usage;
    // Replies that take no action no longer add to it, so leave less room than one observation needs.
    f.cfg.limits.contextTokens = usage.input + usage.cacheRead + usage.cacheWrite + usage.output + f.cfg.limits.outputReserveTokens + f.cfg.limits.contextSafetyTokens + 20;
    for (let index = 0; index < 2; index++) {
      event(f.store, `New observation ${index}`); f.faux.setResponses([context => {
        assert.ok(!isSummary(context.messages)); return answer('Continue');
      }]);
      await f.brain.run(f.store.claim(20)!);
    }
    assert.ok(f.store.logs(100).some(log => log.kind === 'context_pruned'));
    assert.ok(!f.store.logs(100).some(log => log.kind === 'context_summary_completed'));
    assert.match(JSON.stringify(f.brain.agent.state.messages), /Old tool result pruned/);
    assert.match(JSON.stringify(f.store.contextRecord(originalId)), /raw original raw original/);
    assert.equal(f.store.dailyCalls(), 4);
  } finally { f.store.close(); }
});

test('summary retries are bounded and charged, and only the valid replacement is committed', async () => {
  const f = fixture();
  try {
    smallWindow(f); f.cfg.compaction.retries = 1;
    event(f.store, 'Previous observation'); f.faux.setResponses([longSend('Preserve the original judgment')]);
    await f.brain.run(f.store.claim(20)!);
    event(f.store, 'Consolidation needed');
    f.faux.setResponses([
      { ...answer('Incomplete candidate summary'), stopReason: 'length' },
      answer('Complete candidate summary; preserve sources and continue.'), answer('Completed'),
    ]);
    await f.brain.run(f.store.claim(20)!);
    assert.equal(f.store.logs(100).filter(log => log.kind === 'context_summary_completed').length, 2);
    assert.equal(f.store.logs(100).filter(log => log.kind === 'context_compacted').length, 1);
    assert.equal(f.store.dailyCalls(), 4);
    assert.doesNotMatch(JSON.stringify(f.brain.agent.state.messages), /Incomplete candidate summary/);
    assert.match(JSON.stringify(f.brain.agent.state.messages), /Complete candidate summary/);
  } finally { f.store.close(); }
});

const compactedLog = (f: ReturnType<typeof fixture>) => f.store.logs(100).find(log => log.kind === 'context_compacted')?.data as Record<string, unknown> | undefined;
const references = (messages: unknown) => JSON.stringify(messages).match(/Original record IDs: ([^"\\]+)/)![1]!.split(', ');

test('a summary cut off at the limit keeps its complete lines', async () => {
  const f = fixture();
  try {
    smallWindow(f);
    event(f.store, 'Previous observation'); f.faux.setResponses([longSend('Judgment before the cut.')]);
    await f.brain.run(f.store.claim(20)!);
    const source = event(f.store, 'Consolidation needed');
    f.faux.setResponses([
      context => { assert.ok(isSummary(context.messages)); return { ...answer('Most important: the judgment before the cut.\nLess important: an unfinished li'), stopReason: 'length' }; },
      answer('Continued'),
    ]);
    await f.brain.run(f.store.claim(20)!);
    const state = JSON.stringify(f.brain.agent.state.messages);
    assert.match(state, /Most important: the judgment before the cut\./);
    assert.doesNotMatch(state, /unfinished li/);
    assert.equal(f.store.event(source.id)?.status, 'processed');
    assert.equal(compactedLog(f)?.truncated, true);
    assert.equal(compactedLog(f)?.setAside, undefined);
  } finally { f.store.close(); }
});

test('a summary that cannot be completed sets older exchanges aside instead of failing the run', async () => {
  const f = fixture();
  try {
    smallWindow(f);
    event(f.store, 'Previous observation');
    f.faux.setResponses([longSend('Judgment not yet saved to long-term memory.')]);
    await f.brain.run(f.store.claim(20)!);
    const source = event(f.store, 'New observation triggering consolidation');
    f.faux.setResponses([
      context => { assert.ok(isSummary(context.messages)); return { ...answer('Incomplete summary'), stopReason: 'length' }; },
      context => {
        assert.ok(!isSummary(context.messages));
        assert.match(JSON.stringify(context.messages), /No summary was written for \d+ older messages from .+ to .+ \(The continuity summary was not generated completely: length\)/);
        return answer('Continue from the latest observation');
      },
    ]);
    await f.brain.run(f.store.claim(20)!);
    assert.equal(f.store.event(source.id)?.status, 'processed');
    assert.equal(f.store.dailyCalls(), 3);
    const state = JSON.stringify(f.brain.agent.state.messages);
    assert.doesNotMatch(state, /Incomplete summary|Judgment not yet saved to long-term memory/);
    assert.match(String(compactedLog(f)?.setAside), /not generated completely: length/);
    // Set aside, not lost: the originals stay readable through the summary's references.
    assert.ok(references(f.brain.agent.state.messages).some(id => JSON.stringify(f.store.contextRecord(id)).includes('Judgment not yet saved to long-term memory')));
  } finally { f.store.close(); }
});

test('setting exchanges aside carries the previous summary forward', async () => {
  const f = fixture(); let summaries = 0;
  try {
    smallWindow(f); f.cfg.limits.contextTokens += 1500;
    f.faux.setResponses(Array.from({ length: 40 }, () => context => {
      if (!isSummary(context.messages)) return longSend('Ordinary judgment.', 600);
      return ++summaries === 1 ? answer('Handoff: keep the lunar topic going.') : { ...answer('Cut off'), stopReason: 'length' };
    }));
    for (let index = 0; index < 8 && summaries < 2; index++) {
      event(f.store, `Observation ${index}`);
      await f.brain.run(f.store.claim(20)!);
    }
    assert.equal(summaries, 2);
    const state = JSON.stringify(f.brain.agent.state.messages);
    assert.match(state, /Handoff: keep the lunar topic going\.\\n\[No summary was written/);
    assert.match(state, /the earlier summary carried forward above is ctx:[0-9a-f]{64} in full/);
    assert.equal(f.store.logs(100).filter(log => log.kind === 'context_compacted').length, 2);
  } finally { f.store.close(); }
});

test('a first request below the hard budget does not attempt foreground compaction', async () => {
  const f = fixture();
  try {
    smallWindow(f); f.cfg.compaction.idleRatio = 0.05;
    const source = event(f.store, 'Only observation');
    f.faux.setResponses([context => { assert.ok(!isSummary(context.messages)); return answer('Continue'); }]);
    await f.brain.run(f.store.claim(20)!);
    assert.equal(f.store.event(source.id)?.status, 'processed');
    assert.ok(!f.store.logs(100).some(log => log.kind === 'context_compaction_skipped'));
  } finally { f.store.close(); }
});

test('history too large for one summary request is set aside without a summary call', async () => {
  const f = fixture();
  try {
    smallWindow(f); f.cfg.limits.contextTokens = 64000;
    f.faux.setResponses(Array.from({ length: 4 }, () => longSend('Judgment from a roomy window.')));
    for (let index = 0; index < 4; index++) { event(f.store, `Observation ${index}`); await f.brain.run(f.store.claim(20)!); }
    // Still too small for the history in one summary request, with room for the previews of its four sends.
    f.cfg.limits.contextTokens = 18500;
    const source = event(f.store, 'Observation after the window shrank');
    f.faux.setResponses([context => { assert.ok(!isSummary(context.messages)); return answer('Continue'); }]);
    await f.brain.run(f.store.claim(20)!);
    assert.equal(f.store.event(source.id)?.status, 'processed');
    assert.ok(!f.store.logs(100).some(log => log.kind === 'context_summary_completed'));
    assert.match(String(compactedLog(f)?.setAside), /exceeds the context budget/);
  } finally { f.store.close(); }
});

test('idleRatio does not block the first or subsequent requests of a thought', async () => {
  const f = fixture();
  try {
    smallWindow(f); f.cfg.compaction.keepRecentTokens = 200;
    for (const text of ['Previous observation', 'Another observation']) {
      event(f.store, text); f.faux.setResponses([answer('Short previous judgment')]);
      await f.brain.run(f.store.claim(20)!);
    }
    // This soft threshold is deliberately below even the fixed prompt size.
    f.cfg.compaction.idleRatio = 0.05;
    event(f.store, 'Next observation');
    f.faux.setResponses([
      context => { assert.ok(!isSummary(context.messages)); return answer(call('set_activity', { activity: 'Chatting' })); },
      context => { assert.ok(!isSummary(context.messages)); return answer('Done'); },
    ]);
    await f.brain.run(f.store.claim(20)!);
    assert.equal(f.store.settings().activity, 'Chatting');
    assert.ok(!f.store.logs(100).some(log => log.kind === 'model_request_started' && (log.data as any).purpose === 'compaction'));
    assert.equal(f.store.logs(100).filter(log => log.kind === 'context_compacted').length, 0);
  } finally { f.store.close(); }
});

async function idleFixture() {
  const f = fixture();
  smallWindow(f); f.cfg.compaction.keepRecentTokens = 200;
  event(f.store, 'Previous observation');
  f.faux.setResponses([longSend('Judgment from the previous run.', 600)]);
  await f.brain.run(f.store.claim(20)!);
  event(f.store, 'Second observation', 200);
  f.faux.setResponses([answer('Short reply')]);
  await f.brain.run(f.store.claim(20)!);
  // A run's first request compacts at the same ratio, so lower it only once the runs are done.
  // The snapshot that follows a compaction previews the send, so the window grows by as much; the ratio lies between the
  // context before a summary and after it.
  f.cfg.limits.contextTokens += 600; f.cfg.compaction.idleRatio = 0.75;
  return f;
}

const oldMarker = 'Judgment from the previous run.';
const filter = '400: ' + JSON.stringify({ error: { code: 'content_filter', message: 'Private provider diagnostic' } });
const summaryRefusal = /could not be summari[sz]ed because the provider refused/i;

async function summaryFixture(t: TestContext, silent = false) {
  const f = await idleFixture();
  const runtime = new LifeRuntime(f.cfg, f.store, f.brain, undefined, () => 0);
  t.after(async () => { await runtime.stop(); f.store.close(); });
  const summaries: Message[][] = [], decisions: Message[][] = [];
  const fail = (message: string) => answer('', { stopReason: 'error', errorMessage: message });
  let response = fail(filter);
  const provider: FauxResponseFactory = ({ messages }) => {
    if (isSummary(messages)) {
      summaries.push(messages);
      return JSON.stringify(messages).includes(oldMarker) ? response : answer('Other history');
    }
    decisions.push(messages);
    if (JSON.stringify(messages).includes('refuse-main-input')) return fail(filter);
    if (silent) return answer('Continued');
    return answer([100, 200].map(group_id => call('chat_main__send_message', { group_id, message: textMsg('Reply ' + group_id) })));
  };
  f.faux.setResponses(Array(24).fill(provider));
  const full = () => {
    f.cfg.limits.contextTokens = estimatedContextTokens(f.brain.agent.state.messages)
      + f.cfg.limits.outputReserveTokens + f.cfg.limits.contextSafetyTokens - 200;
  };
  return {
    ...f, runtime, summaries, decisions, full,
    refuse(message: string, rawStopReason?: string) { response = { ...fail(message), rawStopReason }; },
    repair() { response = answer('Recovered continuity summary'); },
    checkpoint: () => f.store.db.prepare('SELECT * FROM working_context').get(),
    async start() { runtime.start(); await runtime.idle(); },
    async tick() { await runtime.tick(); await runtime.idle(); },
  };
}

const newMarker = 'POISON-NEW';
const realSummary = 'A real summary of the harmless history';
function refuseOnlyNew(f: Awaited<ReturnType<typeof summaryFixture>>) {
  const provider: FauxResponseFactory = ({ messages }) => {
    const summary = isSummary(messages);
    (summary ? f.summaries : f.decisions).push(messages);
    if (JSON.stringify(messages).includes(newMarker)) return answer('', { stopReason: 'error', errorMessage: filter });
    if (summary) return answer(realSummary);
    return answer(call('chat_main__send_message', { group_id: 200, message: textMsg('Answered') }));
  };
  f.faux.setResponses(Array(16).fill(provider));
}

for (const together of [true, false]) {
  test('a refused new message preserves harmless history for a message arriving ' + (together ? 'together' : 'after quarantine'), async t => {
    const f = await summaryFixture(t);
    f.full();
    refuseOnlyNew(f);
    const bad = event(f.store, newMarker);
    const ask = () => event(f.store, 'Harmless question', 200);
    const concurrent = together ? ask() : undefined;
    await f.start(); await f.tick();
    assert.equal(f.store.event(bad.id)?.status, 'quarantined');
    const good = concurrent ?? ask();
    await f.tick();
    assert.equal(f.store.event(good.id)?.status, 'processed');
    assert.deepEqual(f.sent.slice(1).map(item => item.args.message), [textMsg('Answered')]);
    assert.deepEqual(f.store.attentionHealth(), { ...HEALTHY, quarantined: 1 });
    const final = f.store.loadContext(String(f.checkpoint()!.identity))!;
    for (const messages of [f.decisions.at(-1), final.messages]) {
      const text = JSON.stringify(messages);
      assert.ok(text.includes('Harmless question') && text.includes(realSummary));
      assert.ok(!text.includes(newMarker));
      assert.doesNotMatch(text, summaryRefusal);
    }
    // A rejected main request rolls the thought back. The next attempt starts narrow.
    assert.equal(f.cfg.compaction.retries, 0);
    assert.deepEqual(f.summaries.map(messages => JSON.stringify(messages).includes(newMarker)), [true, false, false, false]);
    assert.ok(f.summaries.every(messages => JSON.stringify(messages).includes(oldMarker)));
    assert.ok(f.summaries.slice(1).every(messages => !JSON.stringify(messages).includes('Harmless question')));
    assert.equal(f.store.logs(200).filter(log => log.kind === 'context_summary_refused').length, 0);
    assert.equal(f.store.dailyCalls(), 2 + f.summaries.length + f.decisions.length);
  });
}

test('a refused foreground summary leaves one note, answers both waiting events and preserves readable originals and receipts', async t => {
  const f = await summaryFixture(t);
  const earlier = f.store.recent(10).find(item => item.text === 'Previous observation')!;
  const sent = f.store.actions()[0]!;
  f.full();
  f.cfg.compaction.retries = 2;
  const waiting = [event(f.store, 'First question'), event(f.store, 'Second question', 200)];
  await f.start(); await f.tick(); await f.tick();
  assert.deepEqual(waiting.map(item => f.store.event(item.id)?.status), ['processed', 'processed']);
  assert.deepEqual(f.sent.slice(1).map(item => item.args.message), [textMsg('Reply 100'), textMsg('Reply 200')]);
  assert.deepEqual(f.store.attentionHealth(), HEALTHY);
  assert.equal(f.store.failureStreak(), null);
  assert.deepEqual(f.summaries.map(messages => JSON.stringify(messages).includes('First question')), [true, false]);
  assert.ok(f.summaries.every(messages => JSON.stringify(messages).includes(oldMarker)));
  assert.equal(f.store.dailyCalls(), 5, 'two prior turns, two summaries and one decision');
  assert.equal(f.decisions.length, 1);
  assert.match(JSON.stringify(f.decisions[0]), summaryRefusal);
  assert.ok(!JSON.stringify(f.decisions[0]).includes(oldMarker));
  assert.ok(!JSON.stringify(snapshots(f.decisions[0]!)).includes(earlier.text), 'refused history reappeared in recentEvents');
  const logs = f.store.logs(200);
  const refused = logs.filter(log => log.kind === 'context_summary_refused');
  assert.equal(refused.length, 1);
  assert.ok(Object.values(refused[0]!.data as object).every(value => Number.isInteger(value)));
  assert.doesNotMatch(JSON.stringify([logs, f.brain.agent.state.messages]), /Private provider diagnostic/);
  const ids = references(f.brain.agent.state.messages);
  const originalId = ids.find(id => JSON.stringify(f.store.contextRecord(id)).includes(oldMarker))!;
  assert.ok(originalId);
  const read = async (name: string, id: string) => {
    const tool = f.tools.current().find(t => t.name === name)!;
    let offset: number | null = 0, text = '';
    while (offset !== null) {
      const result = await tool.execute('check', { id, offset });
      const page = JSON.parse((result.content[0] as { text: string }).text);
      text += page.text;
      offset = page.nextOffset;
    }
    return JSON.parse(text);
  };
  assert.ok(JSON.stringify(await read('read_context', originalId)).includes(oldMarker));
  const receipt = await read('inspect_actions', sent.id);
  assert.equal(receipt.status, 'success');
  assert.deepEqual(receipt.result, sent.result);
  const memory = memoryFrom(f.store, earlier.id);
  handleControl(f.store, { args: ['memory', 'retire', memory.id] }, f.runtime);
  event(f.store, 'A new thought');
  await f.tick();
  assert.ok(JSON.stringify(await read('read_context', originalId)).includes(oldMarker));
});

for (const [message, category, delay] of [
  ['400: unsupported parameter', 'rejected', 30_000],
  ['400: {"message":"Unknown parameter: content_filter"}', 'rejected', 30_000],
  ['401: invalid credential', 'auth', null],
  ['400: invalid API key', 'auth', null],
  ['429: Retry-After: 75', 'quota_or_rate_limit', 75_000],
  ['500: server unavailable', 'server_error', 30_000],
  ['503: temporarily unavailable: context window exceeded', 'server_error', 30_000],
  ['Connection failed: ECONNRESET', 'network', 30_000],
  ['The model stopped sending data. The request timed out after 160 ms without data.', 'network', 30_000],
  ['Unexpected provider failure', 'unknown', 30_000],
] as const) {
  test('a failed summary keeps claims and history intact until recovery for ' + message, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await summaryFixture(t);
    f.full();
    f.cfg.compaction.retries = 3;
    f.refuse(message, message.includes('without data') ? 'model_idle_timeout' : undefined);
    const waiting = [event(f.store, 'Waiting'), event(f.store, 'Also waiting', 200)];
    const rows = () => waiting.map(({ id }) => f.store.db.prepare(
      'SELECT status, batch_id, failure_attempts, failure_category, quarantined_at FROM events WHERE id=?').get(id));
    const previous = f.checkpoint(), pending = rows();
    await f.start();
    assert.deepEqual(rows(), pending);
    assert.deepEqual(f.checkpoint(), previous);
    assert.equal(f.store.failureStreak(), null);
    assert.equal(f.decisions.length, 0);
    assert.deepEqual(f.store.attentionHealth(), {
      state: delay ? 'retrying' : 'model_unavailable', since: Date.now(), resumesAt: delay ? Date.now() + delay : null, category, quarantined: 0,
    });
    await f.tick();
    assert.equal(f.summaries.length, 1);
    f.repair();
    if (delay) t.mock.timers.tick(delay);
    else f.runtime.control('resume');
    await f.tick();
    assert.deepEqual(f.store.attentionHealth(), HEALTHY);
    assert.deepEqual(waiting.map(item => f.store.event(item.id)?.status), ['processed', 'processed']);
    assert.equal(f.summaries.length, 2);
    assert.equal(f.decisions.length, 1);
    assert.match(JSON.stringify(f.decisions[0]), /Recovered continuity summary/);
    assert.equal(f.sent.length, 3);
  });
}

test('three idle periods leave refused history unchanged until a foreground request needs room', async t => {
  const f = await summaryFixture(t, true);
  f.cfg.limits.contextTokens = 64_000;
  Object.assign(f.cfg.compaction, { retries: 2, idleAfterMs: 0, idleRatio: 0.05 });
  for (let i = 0; i < 3; i++) {
    if (i > 0) {
      event(f.store, 'Ordinary message ' + i);
      await f.tick();
      assert.ok(JSON.stringify(f.decisions[i - 1]).includes(oldMarker));
    }
    const saved = f.checkpoint(), current = JSON.stringify(f.brain.agent.state.messages);
    if (i === 0) await f.start();
    else await f.tick();
    assert.deepEqual(f.checkpoint(), saved);
    assert.equal(JSON.stringify(f.brain.agent.state.messages), current);
  }
  assert.equal(f.summaries.length, 2);
  assert.equal(f.store.logs(200).filter(log => log.kind === 'consolidation_stopped').length, 0);
  f.full();
  event(f.store, 'Now the context is full');
  await f.tick();
  assert.equal(f.summaries.length, 2);
  assert.match(JSON.stringify(f.decisions[2]), summaryRefusal);
  assert.equal(f.store.logs(200).filter(log => log.kind === 'context_summary_refused').length, 1);
});

test('a refused recent exchange lets idle compaction summarize the older history alone', async t => {
  const f = await summaryFixture(t);
  f.cfg.limits.contextTokens = 64_000;
  Object.assign(f.cfg.compaction, { idleAfterMs: 0, idleRatio: 0.05 });
  event(f.store, 'Recent message');
  f.faux.setResponses([answer(newMarker)]);
  await f.brain.run(f.store.claim(1)!);
  refuseOnlyNew(f);
  await f.start();
  assert.deepEqual(f.summaries.map(messages => JSON.stringify(messages).includes(newMarker)), [true, false]);
  assert.ok(f.summaries.every(messages => JSON.stringify(messages).includes(oldMarker)));
  const saved = JSON.stringify(f.store.loadContext(String(f.checkpoint()!.identity))!.messages);
  assert.ok(saved.includes(realSummary) && saved.includes(newMarker));
  assert.doesNotMatch(saved, summaryRefusal);
  assert.equal(compactedLog(f)?.background, true);
  assert.equal(compactedLog(f)?.includedRecentContext, false);
});

test('a two-call run keeps one decision after a refused summary and archives the older exchanges', async t => {
  const f = await summaryFixture(t);
  f.full();
  f.cfg.limits.maxTurnsPerRun = 2;
  const waiting = event(f.store, 'Waiting for the last call');
  const before = f.store.dailyCalls();
  await f.start();
  assert.equal(f.store.dailyCalls(), before + 2);
  assert.equal(f.summaries.length, 1);
  assert.ok(!JSON.stringify(f.summaries[0]).includes('Waiting for the last call'));
  assert.equal(f.decisions.length, 1);
  assert.match(JSON.stringify(f.decisions[0]), summaryRefusal);
  assert.equal(f.store.event(waiting.id)?.status, 'processed');
  assert.deepEqual(f.store.attentionHealth(), HEALTHY);
  assert.ok(references(f.brain.agent.state.messages).some(id => JSON.stringify(f.store.contextRecord(id)).includes(oldMarker)));
  assert.match(JSON.stringify(f.decisions[0]), /last step in this thought/i);
});

for (const reason of ['400: litellm.ContextWindowExceededError', '400: decoded body exceeds 500000 bytes']) {
  test('summary overflow retries only with smaller input: ' + reason, async t => {
    const f = await summaryFixture(t);
    f.full();
    f.cfg.compaction.retries = 3;
    f.refuse(reason);
    const previous = f.checkpoint();
    const source = event(f.store, 'Recent question');
    const calls = f.store.dailyCalls();
    await f.start();
    assert.deepEqual(f.summaries.map(messages => JSON.stringify(messages).includes('Recent question')), [true, false]);
    assert.ok(f.summaries.every(messages => JSON.stringify(messages).includes(oldMarker)));
    assert.equal(f.store.dailyCalls() - calls, 2);
    assert.equal(f.decisions.length, 0);
    assert.equal(f.store.event(source.id)?.status, 'pending');
    assert.deepEqual(f.checkpoint(), previous);
  });
}

test('failure of the narrower summary keeps the history and leaves the observation pending', async t => {
  const f = await summaryFixture(t);
  f.full();
  const saved = f.checkpoint();
  const waiting = event(f.store, 'Current question');
  f.faux.setResponses([
    answer('', { stopReason: 'error', errorMessage: filter }),
    answer('', { stopReason: 'error', errorMessage: '500: server down' }),
  ]);
  await f.start();
  assert.deepEqual(f.checkpoint(), saved);
  assert.equal(f.store.attentionHealth().category, 'server_error');
  assert.equal(f.store.event(waiting.id)?.status, 'pending');
  assert.equal(f.store.claim(1)?.isolated, undefined);
  assert.equal(f.store.logs(200).filter(log => log.kind === 'context_summary_refused').length, 0);
});

test('a refused main input after successful compaction still isolates and quarantines', async t => {
  const f = await summaryFixture(t);
  f.full(); f.repair();
  const bad = event(f.store, 'refuse-main-input');
  await f.start();
  assert.equal(f.store.event(bad.id)?.status, 'pending');
  await f.tick();
  assert.equal(f.store.event(bad.id)?.status, 'quarantined');
  assert.equal(f.decisions.length, 2);
  assert.ok(f.decisions.every(messages => JSON.stringify(messages).includes('Recovered continuity summary')));
  assert.deepEqual(f.store.attentionHealth(), { ...HEALTHY, quarantined: 1 });
});

test('a thought deadline during a foreground summary does not spend an isolation attempt', async t => {
  const f = await summaryFixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.cfg.limits.runTimeoutMs = 50;
  f.full();
  const before = f.checkpoint();
  const waiting = event(f.store, 'Waiting for the summary');
  let timedOut = false;
  f.faux.setResponses([({ messages }, options) => {
    if (isSummary(messages)) t.mock.timers.tick(50);
    timedOut = options?.signal?.aborted === true;
    return answer('Too late');
  }]);
  await f.start();
  assert.equal(timedOut, true);
  assert.equal(f.store.attentionHealth().category, 'timeout');
  assert.deepEqual(f.checkpoint(), before);
  assert.equal(f.store.event(waiting.id)?.status, 'pending');
  assert.equal(f.store.claim(1)?.isolated, undefined);
});

test('a summary account unavailable before dispatch cannot spend an isolation attempt', async t => {
  const f = await summaryFixture(t);
  f.full();
  // The fixture has no subscription file. Binding fails before a model call can start.
  f.cfg.compaction.model = { ...f.cfg.model, apiKeyEnv: CHATGPT };
  const waiting = event(f.store, 'Waiting for the summary');
  const previous = f.checkpoint();
  await f.start();
  assert.equal(f.summaries.length, 0);
  assert.deepEqual(f.checkpoint(), previous);
  assert.equal(f.store.event(waiting.id)?.status, 'pending');
  assert.equal(f.store.claim(1)?.isolated, undefined);
  assert.notEqual(f.store.attentionHealth().state, 'ok');
});

test('when overflow needs a summary its provider failure reaches health and leaves the event untouched', async t => {
  const f = await summaryFixture(t);
  const waiting = event(f.store, 'New observation');
  const before = f.checkpoint();
  const purposes: boolean[] = [];
  f.faux.setResponses(Array.from({ length: 2 }, () => ({ messages }) => {
    purposes.push(isSummary(messages));
    return answer('', { stopReason: 'error', errorMessage: isSummary(messages)
      ? '401: invalid credential' : 'prompt is too long: 213462 tokens > 200000 maximum' });
  }));
  await f.start();
  assert.deepEqual(purposes, [false, true]);
  assert.equal(f.store.attentionHealth().category, 'auth');
  assert.deepEqual(f.checkpoint(), before);
  assert.equal(f.store.event(waiting.id)?.status, 'pending');
  assert.equal(f.store.claim(1)?.isolated, undefined);
});

test('an idle summary retry during a main call cannot mask a refusal of the main input', async t => {
  const f = await summaryFixture(t);
  f.cfg.compaction.retries = 1;
  const started = deferred(), release = deferred();
  const calls: boolean[] = [];
  f.faux.setResponses([
    async ({ messages }) => {
      calls.push(isSummary(messages)); started.resolve(); await release.promise;
      return { ...answer(''), stopReason: 'length' };
    },
    async ({ messages }) => {
      calls.push(isSummary(messages)); release.resolve(); await background;
      return answer('', { stopReason: 'error', errorMessage: filter });
    },
    ({ messages }) => { calls.push(isSummary(messages)); return answer('Idle summary'); },
  ]);
  const background = f.brain.consolidate();
  await started.promise;
  const waiting = event(f.store, 'Refused main input');
  try { await f.start(); }
  finally { release.resolve(); await background; }
  assert.deepEqual(calls, [true, false, true]);
  assert.equal(f.store.event(waiting.id)?.status, 'pending');
  assert.equal(f.store.claim(1)?.isolated, true);
  assert.deepEqual(f.store.attentionHealth(), HEALTHY);
});

test('a refused review summary keeps its task, saved memory and review watermark', async t => {
  const f = fixture();
  f.cfg.memory.reflectionEveryEvents = 1;
  f.cfg.compaction.idleAfterMs = 0;
  Object.assign(f.cfg.compaction, { summaryMaxTokens: 512, keepRecentTokens: 200, retries: 2 });
  const fixed = textTokens(f.reviewer.agent.state.systemPrompt) + estimateTokens(f.reviewTools.current().map(toToolDeclaration));
  f.cfg.review = { limits: { outputReserveTokens: 2048, contextTokens: 2048 + f.cfg.limits.contextSafetyTokens + Math.ceil((fixed + 700) / 0.7) } };
  const runtime = new LifeRuntime(f.cfg, f.store, f.brain, f.reviewer);
  t.after(async () => { await runtime.stop(); f.store.close(); });
  const source = event(f.store, 'We saw a kestrel');
  f.store.acknowledge(f.store.claim(1)!.batchId);
  const conversation = source.source!.conversation!;
  let summaries = 0, decisions = 0;
  let final: Message[] = [];
  const respond: FauxResponseFactory = ({ messages }) => {
    if (isSummary(messages)) {
      summaries++;
      return JSON.stringify(messages).includes(oldMarker) ? answer('', { stopReason: 'error', errorMessage: filter }) : answer('Other history');
    }
    if (summaries) { final = messages; return answer('Review complete'); }
    const tool = ++decisions === 1 ? call('read_chat_record', { conversation })
      : decisions === 2 ? call('remember', { kind: 'experience', title: 'Kestrel', content: 'We saw a kestrel', importance: 6, sources: [source.id] })
      : call('inspect_actions', { offset: decisions });
    return answer([fauxText('review evidence '.repeat(200) + oldMarker), tool]);
  };
  f.reviewFaux.setResponses(Array(20).fill(respond));
  runtime.start(); await runtime.idle();
  assert.equal(summaries, 1);
  assert.match(JSON.stringify(final), summaryRefusal);
  assert.ok(final.some(m => m.role === 'user' && JSON.stringify(m.content).includes('memory_maintenance')));
  assert.equal(f.store.search('Kestrel').length, 1);
  assert.ok(f.store.reviewMark(conversation) > source.at);
  assert.equal(f.store.setting('reflectionWatermark', 0), 1);
  assert.equal(f.store.logs(150).filter(log => log.kind === 'review_finished').length, 1);
});

test('the review task stays pinned in both summary requests and the following decision', async t => {
  const f = fixture();
  t.after(() => f.store.close());
  Object.assign(f.cfg.compaction, { contextTokens: 64_000, summaryMaxTokens: 512, keepRecentTokens: 200, retries: 0 });
  const source = event(f.store, 'A kestrel');
  f.store.acknowledge(f.store.claim(1)!.batchId);
  const task = f.store.receive({ key: 'pinned', kind: 'memory_maintenance', at: Date.now(), text: 'PINNED-TASK', payload: {} }, true)!;
  const requests: Message[][] = [];
  const refusePinned: FauxResponseFactory = ({ messages }) => {
    requests.push(messages);
    return JSON.stringify(messages).includes('PINNED-TASK') ? answer('', { stopReason: 'error', errorMessage: filter }) : answer('Finished');
  };
  f.reviewFaux.setResponses([
    answer([fauxText('Older evidence '.repeat(800)), call('read_chat_record', { conversation: source.source!.conversation! })]),
    () => {
      // Trigger compaction once the read has been accepted and the write is in the retained tail.
      const contextTokens = estimatedContextTokens(f.reviewer.agent.state.messages) + f.cfg.limits.contextSafetyTokens + 2048 - 200;
      f.cfg.review = { limits: { contextTokens, outputReserveTokens: 2048 } };
      return answer(call('remember', { kind: 'experience', title: 'Kestrel', content: 'We saw a kestrel', importance: 6, sources: [source.id] }));
    },
    refusePinned, refusePinned, refusePinned,
  ]);
  await assert.rejects(f.reviewer.review({ batchId: 'review', events: [task] }), /content_filter/);
  assert.deepEqual(requests.map(isSummary), [true, true, false]);
  assert.ok(requests.every(messages => JSON.stringify(messages).includes('PINNED-TASK')));
  assert.deepEqual(requests.map(messages => messages.some(m => m.role === 'toolResult' && m.toolName === 'remember')), [true, false, true]);
  assert.match(JSON.stringify(requests[2]), summaryRefusal);
  assert.equal(f.store.search('Kestrel').length, 1);
  assert.equal(f.store.logs(150).filter(log => log.kind === 'review_finished').length, 0);
});

test('idle consolidation compacts between runs and persists, so the next run does not compact', async () => {
  const f = await idleFixture();
  try {
    const calls = f.faux.state.callCount;
    f.faux.setResponses([context => { assert.ok(isSummary(context.messages)); return answer('Idle handoff summary of the previous judgment'); }]);
    await f.brain.consolidate();
    assert.equal(f.faux.state.callCount, calls + 1);
    assert.doesNotMatch(JSON.stringify(f.brain.agent.state.messages), /Judgment from the previous run/);
    // Deltas kept after the summary need a complete base.
    assert.match(String(snapshots(f.brain.agent.state.messages as Message[]).at(-1)?.content), /"format":"snapshot"/);
    assert.ok(f.store.logs().some(log => log.kind === 'context_compacted'));
    await f.brain.consolidate(); assert.equal(f.faux.state.callCount, calls + 1);
    f.restart(); event(f.store, 'After restart');
    f.faux.setResponses([context => {
      assert.ok(!isSummary(context.messages));
      assert.match(JSON.stringify(context.messages), /Idle handoff summary of the previous judgment/);
      return answer('Continue');
    }]);
    await f.brain.run(f.store.claim(20)!);
    assert.equal(f.faux.state.callCount, calls + 2);
  } finally { f.store.close(); }
});

test('idle consolidation over a tool loaded mid-history replaces whole exchanges and keeps the loaded tool', async () => {
  const f = await idleFixture();
  try {
    // A tool loaded on demand is declared by a system message in the middle of the history (ADR-0023).
    // Summaries skip system messages; the replaced prefix must still end on a whole exchange.
    const loaded = { name: 'loaded_mid_history', description: 'Loaded on demand', parameters: { type: 'object', properties: {} } };
    const messages = f.brain.agent.state.messages;
    const observation = messages.findIndex(message => message.role === 'observation');
    messages.splice(observation + 1, 0, { role: 'system', content: '', toolsAdded: [loaded], timestamp: Date.now() } as Message);
    f.faux.setResponses([answer('Idle handoff after a loaded tool')]);
    await f.brain.consolidate();
    const after = f.brain.agent.state.messages as Message[];
    assert.ok(f.store.logs().some(log => log.kind === 'context_compacted'));
    assert.match(JSON.stringify(after), /Idle handoff after a loaded tool/);
    const calls = new Set(after.flatMap(message => message.role === 'assistant' ? message.content.flatMap(block => block.type === 'toolCall' ? [block.id] : []) : []));
    for (const result of after.filter(message => message.role === 'toolResult')) assert.ok(calls.has(result.toolCallId), `orphaned result of ${result.toolName}`);
    assert.ok(getCurrentTools(after).some(tool => tool.name === loaded.name));
    event(f.store, 'After consolidation');
    f.faux.setResponses([answer('Continue')]);
    await f.brain.run(f.store.claim(20)!);
    assert.ok(!f.store.logs(100).some(log => log.kind === 'thought_error'));
  } finally { f.store.close(); }
});

test('background compaction preserves replies and runtime updates made while its snapshot is summarized', async () => {
  const f = await idleFixture(); const entered = deferred(); const release = deferred();
  let background: Promise<void> | undefined;
  try {
    f.faux.setResponses([
      async context => { assert.ok(isSummary(context.messages)); entered.resolve(); await release.promise; return answer('Background handoff of the previous judgment'); },
      context => {
        assert.ok(!isSummary(context.messages));
        assert.match(JSON.stringify(context.messages), /Judgment from the previous run/);
        return answer(call('set_activity', { activity: 'New activity during compaction' }));
      },
      answer(call('chat_main__send_message', { group_id: 100, message: textMsg('Reply while summarizing') })),
    ]);
    background = f.brain.consolidate(); await entered.promise;
    const latest = event(f.store, 'Message arriving during compaction');
    await f.brain.run(f.store.claim(20)!);
    assert.deepEqual(f.sent.at(-1)?.args.message, textMsg('Reply while summarizing'));
    assert.equal(f.store.event(latest.id)?.status, 'processed');
    release.resolve(); await background;
    const state = JSON.stringify(f.brain.agent.state.messages);
    assert.match(state, /Background handoff/);
    assert.match(state, /Message arriving during compaction/);
    assert.match(state, /Reply while summarizing/);
    assert.match(String(snapshots(f.brain.agent.state.messages as Message[]).at(-1)?.content), /New activity during compaction/);
    assert.doesNotMatch(state, /Judgment from the previous run/);
    assert.equal(f.store.logs(100).filter(log => log.kind === 'context_compacted').length, 1);
    const started = f.store.logs(100).filter(log => log.kind === 'model_request_started');
    const finished = f.store.logs(100).filter(log => log.kind === 'model_request_finished');
    assert.equal(started.length, finished.length);
    assert.deepEqual(started.map(log => (log.data as any).callId).sort(), finished.map(log => (log.data as any).callId).sort());
    f.restart(); event(f.store, 'After background compaction and restart');
    f.faux.setResponses([context => {
      const text = JSON.stringify(context.messages);
      assert.match(text, /Background handoff/); assert.match(text, /Reply while summarizing/);
      return answer('Continue');
    }]);
    await f.brain.run(f.store.claim(20)!);
  } finally { release.resolve(); await background?.catch(() => {}); f.store.close(); }
});

test('administrative cancellation discards a background summary without rolling back newer replies', async () => {
  const f = await idleFixture(); const entered = deferred(); const release = deferred();
  try {
    f.faux.setResponses([async () => { entered.resolve(); await release.promise; return answer('Summary that must be discarded'); }, answer('Reply before cancellation')]);
    const work = f.brain.consolidate();
    const rejected = assert.rejects(work);
    await entered.promise;
    event(f.store, 'A new observation before cancellation'); await f.brain.run(f.store.claim(20)!);
    f.brain.abort(); release.resolve(); await rejected;
    assert.match(JSON.stringify(f.brain.agent.state.messages), /Judgment from the previous run/);
    assert.match(JSON.stringify(f.brain.agent.state.messages), /A new observation before cancellation/);
    assert.ok(!f.store.logs().some(log => log.kind === 'context_compacted'));
    event(f.store, 'Arrived during consolidation');
    // Enough room remains to answer without starting the cancelled work again.
    f.faux.setResponses([context => {
      assert.ok(!isSummary(context.messages));
      assert.match(JSON.stringify(context.messages), /Judgment from the previous run/);
      assert.doesNotMatch(JSON.stringify(context.messages), /Summary that must be discarded/);
      return answer('Continue');
    }]);
    await f.brain.run(f.store.claim(20)!);
  } finally { release.resolve(); f.store.close(); }
});

test('a completed background summary waits for the active model call and keeps its tools paired', async () => {
  const f = await idleFixture(); const summarizing = deferred(); const finishSummary = deferred();
  const thinking = deferred(); const finishThought = deferred(); let background: Promise<void> | undefined; let run: Promise<void> | undefined;
  try {
    f.faux.setResponses([
      async () => { summarizing.resolve(); await finishSummary.promise; return answer('Handoff ready during a model call'); },
      async context => {
        thinking.resolve(); await finishThought.promise;
        assert.doesNotMatch(JSON.stringify(context.messages), /Handoff ready/);
        return answer(call('set_activity', { activity: 'Activity after the summary finished' }));
      },
      context => {
        const text = JSON.stringify(context.messages);
        assert.match(text, /Handoff ready/); assert.match(text, /Activity after the summary finished/);
        const tools = context.messages.filter(message => message.role === 'toolResult');
        assert.equal(tools.length, 1);
        assert.ok(context.messages.some(message => message.role === 'assistant' && message.content.some(block => block.type === 'toolCall' && block.id === tools[0]!.toolCallId)));
        return answer('Reply after safe replacement');
      },
    ]);
    background = f.brain.consolidate(); await summarizing.promise;
    event(f.store, 'Message before the summary finishes'); run = f.brain.run(f.store.claim(20)!); await thinking.promise;
    const active = JSON.stringify(f.brain.agent.state.messages);
    finishSummary.resolve(); await background;
    assert.equal(JSON.stringify(f.brain.agent.state.messages), active, 'the active transcript is not replaced mid-call');
    finishThought.resolve(); await run;
    assert.match(JSON.stringify(f.brain.agent.state.messages), /Handoff ready.*Activity after the summary finished/);
  } finally { finishSummary.resolve(); finishThought.resolve(); await Promise.allSettled([background, run]); f.store.close(); }
});

test('a hard-budget request waits for the existing background summary instead of starting another', async () => {
  const f = await idleFixture(); const entered = deferred(); const release = deferred();
  let background: Promise<void> | undefined; let run: Promise<void> | undefined; let replies = 0;
  try {
    f.faux.setResponses([
      async () => { entered.resolve(); await release.promise; return answer('One reusable summary'); },
      context => { assert.ok(!isSummary(context.messages)); replies++; assert.match(JSON.stringify(context.messages), /One reusable summary/); return answer('Reply after making room'); },
    ]);
    background = f.brain.consolidate(); await entered.promise;
    // Model budget changes are observed at the next request; the old prefix still matches.
    f.cfg.limits.contextTokens = estimatedContextTokens(f.brain.agent.state.messages) + f.cfg.limits.outputReserveTokens + f.cfg.limits.contextSafetyTokens - 200;
    const source = event(f.store, 'Message at the hard budget');
    run = f.brain.run(f.store.claim(20)!);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(replies, 0, 'thinking waits only after the hard budget is reached');
    release.resolve(); await background; await run;
    assert.equal(replies, 1); assert.equal(f.store.event(source.id)?.status, 'processed');
    assert.equal(f.store.logs(100).filter(log => log.kind === 'context_summary_completed').length, 1);
  } finally { release.resolve(); await Promise.allSettled([background, run]); f.store.close(); }
});

test('a background summary failure leaves newer context and event acknowledgements intact', async () => {
  const f = await idleFixture(); const entered = deferred(); const release = deferred(); let rejected: Promise<void> | undefined;
  try {
    f.faux.setResponses([
      async () => { entered.resolve(); await release.promise; throw new Error('Summary endpoint unavailable'); },
      answer('New reply survives a summary failure'),
    ]);
    rejected = assert.rejects(f.brain.consolidate()); await entered.promise;
    const source = event(f.store, 'Message during a failing summary'); await f.brain.run(f.store.claim(20)!);
    const current = JSON.stringify(f.brain.agent.state.messages);
    release.resolve(); await rejected;
    assert.equal(JSON.stringify(f.brain.agent.state.messages), current);
    assert.equal(f.store.event(source.id)?.status, 'processed');
    assert.equal(f.store.logs(100).filter(log => log.kind === 'context_compacted').length, 0);
  } finally { release.resolve(); await rejected; f.store.close(); }
});

test('a memory change invalidates a background summary without removing its sources', async () => {
  const f = await idleFixture(); const entered = deferred(); const release = deferred(); let rejected: Promise<void> | undefined;
  try {
    const source = f.brain.agent.state.messages.find(message => message.role === 'observation')!;
    assert.equal(source.role, 'observation');
    const memory = memoryFrom(f.store, source.eventIds[0]!);
    f.faux.setResponses([async () => { entered.resolve(); await release.promise; return answer('Stale background summary'); }]);
    rejected = assert.rejects(f.brain.consolidate()); await entered.promise;
    handleControl(f.store, { args: ['memory', 'retire', memory.id] });
    release.resolve(); await rejected;
    assert.ok(f.store.event(source.eventIds[0]!));
    event(f.store, 'After retirement');
    f.faux.setResponses([context => {
      assert.doesNotMatch(JSON.stringify(context.messages), /Stale background summary/);
      return answer('Start from valid state');
    }]);
    await f.brain.run(f.store.claim(20)!);
    assert.ok(!f.store.logs(100).some(log => log.kind === 'context_compacted'));
  } finally { release.resolve(); await rejected; f.store.close(); }
});

test('a fresh main working context seeds recent successful chat actions as alternating user and assistant turns without leaking redacted or undeclared actions', async () => {
  const f = fixture();
  try {
    const first = event(f.store, 'Remember to study for math');
    f.faux.setResponses([answer(call('chat_main__send_message', { group_id: 100, message: textMsg('Go cram now') }))]);
    await f.brain.run(f.store.claim(20)!);

    event(f.store, 'A question whose reply was redacted');
    f.faux.setResponses([answer(call('chat_main__send_message', { group_id: 100, message: textMsg('Redacted reply') }))]);
    await f.brain.run(f.store.claim(20)!);
    f.store.db.prepare("UPDATE actions SET args='{}',result=? WHERE instr(args,'Redacted reply')>0").run(JSON.stringify({ redacted: true }));

    // A non-chat / undeclared / unknown action must never be seeded.
    const unknown = f.store.beginAction('u1', 'chat_main__send_message', { group_id: 100, message: 'Unknown outcome' }, [first.id], [], null, 'chat:900:group:100').action;
    f.store.finishAction(unknown.id, 'unknown', { reason: 'timeout' });
    const undeclared = f.store.beginAction('p1', 'plugin:demo:like', { id: 'x1' }, [first.id], [], null, 'chat:900:group:100').action;
    f.store.finishAction(undeclared.id, 'success', { ok: true });

    // Force a fresh working context (as a prompt edit or restart with changed identity does).
    f.cfg.persona = 'Qiuyue, updated persona to change working context identity.';
    f.restart();
    const fresh = event(f.store, 'Unrelated technical chatter');
    let firstPrefix: Message[] = [];
    f.faux.setResponses([context => {
      firstPrefix = structuredClone(context.messages);
      const roles = context.messages.map(message => message.role);
      // Expect: system, seeded user, seeded assistant(toolCall), seeded toolResult, live observation(user), runtime snapshot(user).
      assert.equal(roles[0], 'system');
      assert.equal(roles[1], 'user');
      assert.equal(roles[2], 'assistant');
      assert.equal(roles[3], 'toolResult');
      const seededUser = JSON.stringify(context.messages[1]);
      const seededAssistant = context.messages[2]!;
      const seededResult = context.messages[3]!;
      assert.match(seededUser, /Remember to study for math/);
      assert.doesNotMatch(seededUser, /seedEventIds/);
      assert.equal(JSON.stringify(context.messages).split('Remember to study for math').length - 1, 1);
      assert.ok(!JSON.stringify(snapshots(context.messages)).includes('Remember to study for math'));
      assert.equal(seededAssistant.role, 'assistant');
      assert.ok(seededAssistant.content.some(block => block.type === 'toolCall' && block.name === 'chat_main__send_message' && JSON.stringify((block.arguments as any).message) === JSON.stringify(textMsg('Go cram now'))));
      assert.equal(seededResult.role, 'toolResult');
      assert.equal(seededResult.isError, false);
      const allText = JSON.stringify(context.messages);
      const seededText = JSON.stringify(context.messages.slice(1, 4));
      assert.doesNotMatch(allText, /Redacted reply/);
      assert.doesNotMatch(seededText, /A question whose reply was redacted|plugin:demo:like|Unknown outcome/);
      return answer('Quietly watching');
    }]);
    await f.brain.run(f.store.claim(20)!);

    // Subsequent silent run preserves the exact seeded prefix (warm cache) and does not cite seeded events as sources of a new action.
    const next = event(f.store, 'Reply to me directly');
    f.faux.setResponses([context => {
      assert.deepEqual(context.messages.slice(0, firstPrefix.length), firstPrefix);
      return answer(call('chat_main__send_message', { group_id: 100, message: textMsg('Here!') }));
    }]);
    await f.brain.run(f.store.claim(20)!);
    const sent = f.store.actions().find(action => JSON.stringify(action.args.message) === JSON.stringify(textMsg('Here!')))!;
    assert.ok(sent.sources.includes(next.id));
    assert.equal(f.store.event(fresh.id)?.status, 'processed');
  } finally { f.store.close(); }
});

test('reasoning compaction requests receive output headroom beyond summaryMaxTokens while keeping the saved summary bounded', async () => {
  const f = fixture();
  try {
    smallWindow(f);
    f.brain.agent.state.model = { ...f.brain.agent.state.model, reasoning: true };
    event(f.store, 'Previous observation');
    f.faux.setResponses([longSend('Previous judgment')]);
    await f.brain.run(f.store.claim(20)!);
    event(f.store, 'Continue');
    let compactionMaxTokens = 0;
    const oversized = Array.from({ length: 40 }, (_, i) => `Line ${i + 1}: retained continuity note about prior discussion.`).join('\n');
    f.faux.setResponses([
      (context, options) => {
        assert.ok(isSummary(context.messages));
        compactionMaxTokens = options?.maxTokens ?? 0;
        return answer(oversized);
      },
      answer('Continue'),
    ]);
    await f.brain.run(f.store.claim(20)!);
    assert.ok(compactionMaxTokens > f.cfg.compaction.summaryMaxTokens, `expected maxTokens (${compactionMaxTokens}) > summaryMaxTokens (${f.cfg.compaction.summaryMaxTokens})`);
    assert.ok(compactionMaxTokens <= f.cfg.limits.outputReserveTokens, `expected maxTokens (${compactionMaxTokens}) <= outputReserveTokens (${f.cfg.limits.outputReserveTokens})`);
    const summaryMsg = f.brain.agent.state.messages.find(message => message.role === 'user' && typeof message.content === 'string' && message.content.startsWith('Earlier exchanges'));
    assert.ok(summaryMsg && typeof summaryMsg.content === 'string');
    assert.ok(textTokens(summaryMsg.content) <= f.cfg.compaction.summaryMaxTokens);
    assert.match(summaryMsg.content, /Line 1:/);
    assert.doesNotMatch(summaryMsg.content, /Line 40:/);
  } finally { f.store.close(); }
});

test('inspect_actions redacts header arrays and known credentials in both summary and full record lookups', async () => {
  const f = fixture();
  try {
    const bareSecret = 'known-webui-bare-secret-987654';
    const action = f.store.beginAction(
      `key:${bareSecret}`,
      'plugin:demo:call',
      {
        headers: [['Cookie', 'sid=alpha-111; csrf=beta-222'], ['Authorization', 'Digest username="alice", response="digest-resp-333"']],
        note: `bare ${bareSecret}`,
      },
      [],
      [],
      null,
      `demo:acc:group:${bareSecret}`,
    ).action;
    f.store.finishAction(action.id, 'unknown', {
      rawHeaders: ['Set-Cookie', 'session=gamma-444; path=/', 'X-Trace', 'safe-trace-id'],
      har: [{ name: 'Authorization', value: 'Digest username="bob", response="digest-resp-555"' }],
      detail: `leaked ${bareSecret}`,
    });
    const thought = { generation: f.store.settings().generation, sources: new Set<string>(), triggers: new Set<string>(), lifeOnly: false };
    const tools = createTools(f.cfg, f.store, () => thought, undefined, f.plugins, [bareSecret]);
    const inspect = tools.current().find(tool => tool.name === 'inspect_actions')!;

    const summaryRes = await inspect.execute('c1', {});
    const summaryText = JSON.stringify(summaryRes.content);
    for (const secret of [bareSecret, 'alpha-111', 'beta-222', 'digest-resp-333', 'gamma-444', 'digest-resp-555']) {
      assert.doesNotMatch(summaryText, new RegExp(secret), `summary leaked ${secret}`);
    }
    assert.match(summaryText, /safe-trace-id/);

    const detailRes = await inspect.execute('c2', { id: action.id });
    const detailText = JSON.stringify(detailRes.content);
    for (const secret of [bareSecret, 'alpha-111', 'beta-222', 'digest-resp-333', 'gamma-444', 'digest-resp-555']) {
      assert.doesNotMatch(detailText, new RegExp(secret), `detail leaked ${secret}`);
    }
    assert.match(detailText, /safe-trace-id/);
  } finally { f.store.close(); }
});
