import { legacyV04 } from './legacy-v04/store.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Socket, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import sharp from 'sharp';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { html } from '../src/webui/public/lib.js';
import { AppViewModal } from '../src/webui/public/pages/apps.js';
import { createModels, fauxAssistantMessage as answer, fauxProvider, fauxThinking, fauxToolCall as call } from '@earendil-works/pi-ai';
import { createLocalChatApp, type LocalChatManageSendResult } from '../packages/local-chat/index.js';
import { AppHost } from '../src/app-host.js';
import { PiBrain } from '../src/brain.js';
import { Credentials, createRedactionSecretSource } from '../src/credentials.js';
import { handleControl, serveControl } from '../src/control.js';
import { Monitor, type DisplayItem } from '../src/monitor.js';
import { SemanticRecall } from '../src/recall.js';
import { Store } from '../src/store.js';
import { createTools } from '../src/tools.js';
import { LiveMirror, type LivePacket } from '../src/webui/daemon.js';
import * as reply from '../src/webui/public/reply-status.js';
import { WebUi } from '../src/webui/server.js';
import { embeddingConfig, topics } from './embedding-helpers.js';
import { deferred, event, fixture, makeTestAppInstance, textMsg } from './helpers.js';

const secret = 'test-credential-never-project';
const savedSecret = 'saved-value-6349';

function xray(items: DisplayItem[]) {
  return items.filter(item => item.type === 'system' && item.title === 'thought_xray').map(item => JSON.parse(item.text));
}

async function localBrain(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'thought-xray-'));
  const cfg = embeddingConfig();
  cfg.database = join(dir, 'life.sqlite');
  cfg.socket = join(dir, 'control.sock');
  cfg.credentialsFile = join(dir, 'credentials.json');
  writeFileSync(cfg.credentialsFile, JSON.stringify({ version: 1, credentials: { MODEL_API_KEY: savedSecret }, changes: [] }));
  const credentials = new Credentials({ file: cfg.credentialsFile }, { MODEL_API_KEY: secret });
  cfg.apps = { local_main: { app: 'local-chat', enabled: true, accountId: 'desk', settings: {}, tools: { allow: '*', deny: [] } } };
  const secrets = createRedactionSecretSource(() => cfg, credentials.paths, credentials);
  const store = new Store(cfg.database);
  const host = new AppHost();
  const instance = makeTestAppInstance(createLocalChatApp(), {
    instanceId: 'local_main', account: { platform: 'local', accountId: 'desk' }, store, host, dataDir: join(dir, 'local_main'),
  });
  host.install([instance]);
  const monitor = new Monitor(cfg, store, 2000, credentials.get, undefined, secrets);
  const recall = new SemanticRecall(cfg, store, topics());
  recall.start();
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  let brain: PiBrain;
  const tools = createTools(cfg, store, () => brain.thought, recall, host);
  brain = new PiBrain(cfg, store, tools, { model: faux.getModel(), stream: models.streamSimple.bind(models) }, monitor, recall, credentials.get, 'main', undefined, secrets);
  const send = (text: string, args: Record<string, unknown> = {}) => {
    const msg = host.manage('local_main', 'send', { text, senderId: 'alice', ...args }) as LocalChatManageSendResult;
    return store.messageById(msg.conversation, msg.messageId)!;
  };
  t.after(async () => {
    await recall.stop();
    monitor.close();
    await instance.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, cfg, brain, store, monitor, send, recall, faux, tools };
}

test('a silent local thought projects only bounded spontaneous recall, active development and pursuits, erased on forget', async t => {
  const { cfg, brain, store, monitor, send, recall, faux } = await localBrain(t);
  const original = send('早上练了一首夜曲');
  store.setAside([original.id]);
  const basis = { sources: [original.id], importance: 6 };
  const memory = store.writeMemory({ ...basis, kind: 'experience', title: 'Morning nocturne',
    content: `早上练习夜曲，很开心 ${secret} ${'🎵'.repeat(180)}\nPRIVATE-UNMATCHED-LINE` }, false);
  const habit = store.writeMemory({ ...basis, kind: 'habit', title: 'Leave a pause', content: 'Omitted habit body' }, false);
  const practice = store.writeMemory({ ...basis, kind: 'practice', title: 'Take turns', content: 'Omitted practice body' }, false);
  const scope = 'person:local:user:alice';
  const impression = store.writeMemory({ ...basis, scope, kind: 'impression', title: 'Likes music', content: 'Omitted impression body' }, false);
  const pursuit = store.updatePursuit({ title: 'Piano', progress: 'Omitted progress', fictional: false }, basis.sources, false);
  const group = send('今天夜曲弹得怎么样？', { roomType: 'group', roomId: 'cafe' });
  await recall.idle();
  faux.setResponses([answer([fauxThinking('secret-model-reasoning'), { type: 'text', text: 'unsent-model-text' }])]);
  await brain.run(store.claim(10)!);
  const snapshot = monitor.snapshot();
  const cards = xray(snapshot.items);
  assert.equal(cards.length, 2);
  const [prepared, settled] = cards;
  assert.equal(prepared.stage, 'prepared');
  assert.deepEqual(prepared.observationEventIds, [group.id]);
  assert.deepEqual(prepared.conversations, ['local:desk:group:cafe']);
  assert.equal(prepared.recalled[0].id, memory.id);
  assert.equal(prepared.recalled[0].title, memory.title);
  assert.equal(prepared.recalled[0].kind, 'experience');
  assert.ok(prepared.recalled[0].similarity > 0.9);
  assert.match(prepared.recalled[0].matchedLine, /夜曲/);
  assert.ok([...prepared.recalled[0].matchedLine].length <= 120);
  assert.deepEqual(prepared.activeDevelopment, {
    habits: [{ id: habit.id, title: habit.title }],
    practices: [{ id: practice.id, title: practice.title }],
    impressions: [{ id: impression.id, title: impression.title, scope }],
  });
  assert.equal(prepared.impressionIndexCount, 0);
  assert.deepEqual(prepared.activePursuits, [{ id: pursuit.id, title: pursuit.title }]);
  assert.equal(settled.stage, 'settled');
  assert.equal(settled.runId, prepared.runId);
  assert.equal(settled.outcome, 'silent');
  assert.equal(settled.requestCount, 1);
  assert.ok(settled.durationMs >= 0);
  assert.deepEqual(settled.actionKinds, []);
  assert.deepEqual(settled.memoriesWritten, []);
  const persisted = store.logs(100).filter(log => log.kind === 'thought_xray');
  assert.equal(persisted.length, 2);
  assert.doesNotMatch(JSON.stringify([cards, persisted]), /test-credential|PRIVATE-UNMATCHED|Omitted|secret-model|unsent-model/);

  // A new snapshot and replay from a stale cursor must both drop the title.
  const packets: unknown[] = [];
  legacyV04(store).forget(memory.id);
  monitor.subscribe(snapshot.cursor, packet => packets.push(packet))();
  const rebuilt = new Monitor(cfg, store);
  try {
    assert.doesNotMatch(JSON.stringify([packets, monitor.snapshot(), rebuilt.snapshot(), store.logs(100)]), /Morning nocturne/);
  } finally { rebuilt.close(); }
});

test('persisted summaries remove credential-shaped text, media and internal reasoning even before the monitor projects them', async t => {
  const { cfg, brain, store, send, faux } = await localBrain(t);
  writeFileSync(cfg.credentialsFile, JSON.stringify({ version: 1, credentials: {
    MODEL_API_KEY: 'rotatedModel928', BRIDGE_KEY: 'rotatedBridge314',
  }, changes: [] }));
  const original = send('source');
  store.setAside([original.id]);
  const titles = [
    `Reference ${secret} and ${savedSecret}`,
    'After reload rotatedModel928 and rotatedBridge314',
    'Authorization: Bearer hidden-header-value',
    'A note {"api_key":"hidden-json-value"}',
    'Download https://example.test/a?token=hidden-url-token',
    'data:image/png;base64,aW1hZ2VidWZmZXI=',
    'Cookie: sid=hidden-cookie-value',
    'Context <think>hidden-reasoning</think>',
  ];
  for (const title of titles) {
    store.writeMemory({ kind: 'practice', title, content: 'A routine.', importance: 5, sources: [original.id] }, false);
  }
  send('new message');
  let runtime = '';
  faux.setResponses([context => {
    runtime = JSON.stringify(context.messages.filter(message => message.role === 'user' && typeof message.content === 'string' && message.content.startsWith('<runtime_data>')));
    return answer('');
  }]);
  await brain.run(store.claim(10)!);
  const prepared = store.logs(50).find(entry => entry.kind === 'thought_xray' && (entry.data as { stage: string }).stage === 'prepared')?.data as {
    activeDevelopment: { practices: unknown[] };
  };
  assert.equal(prepared.activeDevelopment.practices.length, titles.length);
  assert.ok(!JSON.stringify(prepared).includes(savedSecret), 'saved credential persisted in thought_xray');
  assert.match(JSON.stringify(prepared), /Reference <REDACTED> and <REDACTED>/);
  assert.match(JSON.stringify(prepared), /After reload <REDACTED> and <REDACTED>/);
  assert.doesNotMatch(JSON.stringify(prepared), /hidden-|aW1hZ2VidWZmZXI/);
  assert.ok(runtime.includes('After reload') && ![secret, savedSecret, 'rotatedModel928', 'rotatedBridge314'].some(value => runtime.includes(value)),
    'development in runtime_data exposed a credential');
});

test('persisted X-Ray titles with complete or truncated HTTP header arrays are withheld in full', async t => {
  const { brain, store, send, faux } = await localBrain(t);
  const original = send('source');
  store.setAside([original.id]);
  const prose = 'I found a cookie and a token in the drawer.';
  const trace = '{"headers":[{"name":"X-Trace","value":"OK"}]}';
  const node = 'HTTP: ' + JSON.stringify({ message: JSON.stringify({ rawHeaders: ['Cookie', 'sid=hidden-nested'] }) });
  const fetch = 'Fetch: ' + JSON.stringify(JSON.stringify([['Authorization', 'custom hidden-double']]));
  const headers = [
    node, node.slice(0, -5), fetch, fetch.slice(0, -5),
    '{"headers":[{"value":"hidden-reverse","comment":"cut',
    '[["Cookie","sid=hidden-fetch"]]',
    '{"rawHeaders":["Cookie","sid=hidden-node","Authorization","custom hidden-auth"]}',
    '[{"name":"Cookie","value":"sid=hidden-har"}]',
    '[{"value":"sid=hidden-first","comment":"a note","name":"Cookie"}]',
    'Status: [{"val":"hidden-val","key":"Proxy-Authorization"',
    'Truncated: [["Set-Cookie","sid=hidden-end',
  ];
  store.writeMemory({ kind: 'habit', title: trace, content: 'Checking traces.', importance: 5, sources: [original.id] }, false);
  for (const title of [prose, ...headers]) {
    store.writeMemory({ kind: 'practice', title, content: 'A routine.', importance: 5, sources: [original.id] }, false);
  }
  send('new message');
  faux.setResponses([answer('')]);
  await brain.run(store.claim(10)!);
  const prepared = store.logs(50).find(entry => entry.kind === 'thought_xray' && (entry.data as { stage: string }).stage === 'prepared')?.data as {
    activeDevelopment: { practices: { title: string }[]; habits: { title: string }[] };
  };
  const titles = prepared.activeDevelopment.practices.map(item => item.title);
  assert.ok(titles.includes(prose));
  assert.ok(prepared.activeDevelopment.habits.some(item => item.title === trace));
  assert.equal(titles.filter(title => title === '<REDACTED>').length, headers.length);
  assert.ok(!JSON.stringify(prepared).includes('hidden-'));
});

test('request counts reflect calls that started even when a model budget stops the thought', async t => {
  const { brain, cfg, monitor, store, send } = await localBrain(t);
  cfg.limits.modelCallsPerDay = 0;
  send('Can you hear me?');
  await assert.rejects(brain.run(store.claim(10)!), /budget/);
  const settled = xray(monitor.snapshot().items).at(-1);
  assert.equal(settled.outcome, 'error');
  assert.equal(settled.requestCount, 0);
  assert.equal(store.dailyCalls(), 0);
});

test('a telemetry write failure cannot turn an accepted message into a retry', async t => {
  const { brain, store, send, faux } = await localBrain(t);
  const source = send('Hello');
  store.db.exec(`CREATE TEMP TRIGGER unavailable_xray BEFORE INSERT ON trace
    WHEN NEW.kind = 'thought_xray' BEGIN SELECT RAISE(ABORT, 'diagnostic sink offline'); END`);
  faux.setResponses([answer(call('local_main__send_message', { text: 'Welcome' }))]);
  await brain.run(store.claim(10)!);
  assert.equal(store.event(source.id)?.status, 'processed');
  assert.deepEqual(store.actions().map(action => action.status), ['success']);
});

test('an offline forget clears durable projections even without a running brain or monitor', async t => {
  const { cfg, brain, store, send, faux } = await localBrain(t);
  const source = send('Hello');
  faux.setResponses([answer(call('remember', { kind: 'experience', title: 'A private title', content: 'A detail', sources: [source.id] })), answer('')]);
  await brain.run(store.claim(10)!);
  const offline = new Store(cfg.database);
  try {
    assert.match(JSON.stringify(offline.logs(50)), /A private title/);
    legacyV04(offline).forget(source.id);
    assert.doesNotMatch(JSON.stringify(offline.logs(50)), /A private title|thought_xray/);
    const rebuilt = new Monitor(cfg, offline);
    try { assert.deepEqual(xray(rebuilt.snapshot().items), []); }
    finally { rebuilt.close(); }
  } finally { offline.close(); }
});

test('the live WebUI stream carries preemption, tool and memory summaries and resets on forget', async t => {
  const { dir, cfg, brain, store, monitor, send, faux } = await localBrain(t);
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ database: cfg.database, socket: cfg.socket }));
  const control = await serveControl(cfg.socket, request => handleControl(store, request), monitor, { configPath, database: cfg.database });
  const ui = new WebUi(configPath, 'test-token', { database: cfg.database, socket: cfg.socket, log: join(dir, 'daemon.log') });
  const server = await ui.listen('127.0.0.1', 0);
  const controller = new AbortController();
  let work: Promise<unknown> | undefined;
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/live`, {
      headers: { Authorization: 'Bearer test-token' }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
    });
    assert.equal(response.status, 200);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let received = '';
    const next = async (predicate: (packet: LivePacket) => boolean) => {
      while (true) {
        while (!received.includes('\n\n')) {
          const { done, value } = await reader.read();
          assert.ok(!done, 'SSE closed early');
          received += value;
        }
        const end = received.indexOf('\n\n');
        const frame = received.slice(0, end);
        received = received.slice(end + 2);
        if (!frame.startsWith('data: ')) continue;
        const packet = JSON.parse(frame.slice(6)) as LivePacket;
        if (predicate(packet)) return packet;
      }
    };
    const nextTrace = async () => {
      const packet = await next(p => p.type === 'change' && p.change.type === 'item' && p.change.item.title === 'thought_xray');
      assert.ok(packet.type === 'change' && packet.change.type === 'item');
      return xray([packet.change.item])[0];
    };
    await next(p => p.type === 'snapshot' && p.connected || p.type === 'connection' && p.connected);
    const group = { roomType: 'group', roomId: 'table' };
    const first = send('What time is it?', group);
    const started = deferred();
    faux.setResponses([async (_, options) => {
      started.resolve();
      await new Promise(resolve => options?.signal?.addEventListener('abort', resolve, { once: true }));
      return answer('withdrawn decision');
    }]);
    work = brain.run(store.claim(10)!);
    await started.promise;
    const prepared = await nextTrace();
    assert.deepEqual(prepared.observationEventIds, [first.id]);
    const second = send('Actually, remember that I love matcha.', { ...group, addressed: true, senderId: 'bob' });
    const batch = store.claim(10)!;
    assert.equal(await brain.steer(batch), false);
    store.releaseBatch(batch.batchId);
    await work;
    work = undefined;
    const interrupted = await nextTrace();
    assert.equal(interrupted.outcome, 'preempted');
    assert.equal(interrupted.runId, prepared.runId);
    assert.equal(interrupted.preemptedByEventId, second.id);
    faux.setResponses([
      answer([
        fauxThinking('private-reasoning'),
        call('remember', { kind: 'experience', title: 'Bob enjoys matcha', content: 'unprojected-memory-body', sources: [second.id] }),
      ]),
      answer(call('local_main__send_message', { room_id: 'table', text: 'unprojected-tool-argument' })),
    ]);
    await brain.run(store.claim(10)!);
    const retried = await nextTrace();
    const settled = await nextTrace();
    assert.deepEqual(retried.observationEventIds, [second.id]);
    assert.equal(settled.runId, retried.runId);
    assert.notEqual(retried.runId, prepared.runId);
    assert.equal(settled.outcome, 'acted');
    assert.deepEqual(settled.actionKinds, ['remember', 'local_main__send_message']);
    assert.equal(settled.requestCount, 2);
    assert.equal(settled.memoriesWritten.length, 1);
    const remembered = settled.memoriesWritten[0];
    assert.equal(remembered.title, 'Bob enjoys matcha');
    assert.equal(store.memory(remembered.id)?.kind, remembered.kind);
    assert.doesNotMatch(JSON.stringify(settled), /unprojected|private-reasoning/);
    send('Bye!', group);
    faux.setResponses([answer('')]);
    await brain.run(store.claim(10)!);
    assert.equal((await nextTrace()).stage, 'prepared');
    assert.equal((await nextTrace()).outcome, 'silent');

    legacyV04(store).forget(remembered.id);
    const reset = await next(p => p.type === 'snapshot' && p.items.some(item => item.title === 'memory_forgotten'));
    assert.doesNotMatch(JSON.stringify(reset), /Bob enjoys matcha|thought_xray/);
  } finally {
    controller.abort();
    if (work) {
      brain.cancelThought();
      await work.catch(() => {});
    }
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await ui.closeAsync();
    control.closeClients();
    await new Promise<void>(resolve => control.close(() => resolve()));
  }
});

test('LiveMirror refresh ignores late socket errors from a replaced follower and keeps streaming live changes', async t => {
  const { dir, cfg, store, monitor, send } = await localBrain(t);
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, '{}');
  const owner = { configPath, database: cfg.database };
  const control = await serveControl(cfg.socket, request => handleControl(store, request), monitor, owner);
  const mirror = new LiveMirror(cfg.socket, 300, owner);
  const origDestroy = Socket.prototype.destroy;
  let injected = false;
  try {
    await t.waitFor(() => assert.equal(mirror.connected, true), { timeout: 5000 });
    const packets: LivePacket[] = [];
    let unsubscribe: (() => void) | undefined;
    // Simulate a Windows Named Pipe teardown emitting ECONNRESET after the old follower was stopped.
    Socket.prototype.destroy = function (this: Socket, err?: Error) {
      const res = origDestroy.call(this, err);
      if (!err && !injected && this.listenerCount('error') > 0) {
        injected = true;
        setTimeout(() => {
          if (this.listenerCount('error') > 0) {
            this.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
          }
        }, 10);
      }
      return res;
    };
    try {
      unsubscribe = mirror.subscribe(packet => packets.push(packet));
    } finally {
      Socket.prototype.destroy = origDestroy;
    }
    try {
      await t.waitFor(() => assert.ok(packets.some(p => p.type === 'snapshot' && p.connected)), { timeout: 5000 });
      await new Promise(resolve => setTimeout(resolve, 40));
      assert.equal(injected, true);
      assert.equal(mirror.connected, true);
      assert.equal(packets.some(p => p.type === 'connection' && !p.connected), false);
      const msg = send('live change after refresh');
      await t.waitFor(() => assert.ok(
        packets.some(p => p.type === 'change' && p.change.type === 'item' && p.change.item.id === msg.id),
      ), { timeout: 5000 });
    } finally {
      unsubscribe?.();
    }
  } finally {
    Socket.prototype.destroy = origDestroy;
    mirror.close();
    control.closeClients();
    await new Promise<void>(resolve => control.close(() => resolve()));
  }
});

test('a local upload reaches vision, folds, reopens through view_event_image and never enters a thought trace', async t => {
  const { dir, brain, store, send, faux, tools } = await localBrain(t);
  const token = crypto.randomUUID() + '.png';
  const image = await sharp({ create: { width: 12, height: 8, channels: 3, background: '#4fa978' } }).png().toBuffer();
  const staging = join(dir, 'local_main', '.staging');
  mkdirSync(staging, { recursive: true });
  writeFileSync(join(staging, token), image);
  const source = send('', { uploadTokens: [token] });
  faux.setResponses([context => {
    assert.match(JSON.stringify(context.messages), /"type":"image"/);
    assert.match(JSON.stringify(context.messages), /"mimeType":"image\/png"/);
    return answer('');
  }]);
  await brain.run(store.claim(10)!);
  const folded = JSON.stringify(brain.agent.state.messages);
  assert.match(folded, /view it again with view_event_image/);
  assert.doesNotMatch(folded, /"type":"image"/);
  const view = tools.current().find(tool => tool.name === 'view_event_image')!;
  const result = await view.execute('review', { id: source.id, index: 0 });
  assert.ok(result.content.some(block => block.type === 'image' && block.mimeType === 'image/png'));
  const traces = JSON.stringify(store.logs(50).filter(log => log.kind === 'thought_xray'));
  assert.ok(!traces.includes(token) && !traces.includes(image.toString('base64')));
  assert.doesNotMatch(traces, /base64|image\/png|local-upload/);
});

test('resolving an unrelated action during inspect_actions leaves the current thought silent', async t => {
  const { brain, store, monitor, send, faux } = await localBrain(t);
  const { action } = store.beginAction('old', 'unrelated_send', { text: 'previous attempt' }, []);
  store.finishAction(action.id, 'unknown', { message: 'Missing receipt' });
  send('What happened?');
  brain.agent.subscribe(event => {
    if (event.type === 'tool_execution_start' && event.toolName === 'inspect_actions') {
      store.resolveUnknownAction({ actionId: action.id, status: 'success', reasonCode: 'confirmed_remote_effect', evidence: 'Remote receipt' });
    }
  });
  faux.setResponses([answer(call('inspect_actions', {})), answer('')]);
  await brain.run(store.claim(10)!);
  assert.equal(store.actionById(action.id)?.status, 'success');
  const snapshot = monitor.snapshot();
  const settled = xray(snapshot.items).at(-1);
  assert.equal(settled.outcome, 'silent');
  assert.deepEqual(settled.actionKinds, ['inspect_actions']);
  assert.equal(snapshot.status.lastRun?.actionCount, 0);
  assert.equal(snapshot.items.find(item => item.id === action.id)?.runId, undefined);
});

test('a background action started while a tool awaits delivery does not change the thought outcome', async () => {
  const entered = deferred(), delivered = deferred();
  const f = fixture({ execute: async () => { entered.resolve(); await delivered.promise; return { message_id: 42 }; } });
  const source = event(f.store);
  f.faux.setResponses([answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('Hello') })), answer('')]);
  const work = f.brain.run(f.store.claim(10)!);
  try {
    await Promise.race([entered.promise, work]);
    assert.equal(f.store.actions()[0]?.status, 'pending');
    const { action } = f.store.beginAction('job', 'background_job', {}, [source.id], [source.id]);
    f.store.finishAction(action.id, 'unknown', { message: 'Missing receipt' });
    delivered.resolve();
    await work;
    const settled = f.store.logs().find(log => log.kind === 'thought_xray')!.data as { outcome: string; actionKinds: string[] };
    assert.equal(settled.outcome, 'acted');
    assert.deepEqual(settled.actionKinds, ['qq_main__send_group_msg']);
  } finally { delivered.resolve(); await work.catch(() => {}); f.store.close(); }
});

test('a lost action receipt stays unknown, without exposing transport errors or guessing silence', async () => {
  let attempts = 0;
  const f = fixture({ execute: async () => { attempts++; throw new Error('private-transport-error'); } });
  try {
    // The second thought gets a reused receipt, with no new ledger notification.
    for (const text of ['Hello', 'Did you send it?']) {
      event(f.store, text);
      f.faux.setResponses([answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('outgoing') })), answer('')]);
      await f.brain.run(f.store.claim(10)!);
    }
    assert.equal(attempts, 1);
    const trace = f.store.logs(50).filter(item => item.kind === 'thought_xray').map(item => item.data as { outcome?: string });
    assert.deepEqual(trace.flatMap(item => item.outcome ? [item.outcome] : []), ['unknown', 'unknown']);
    assert.doesNotMatch(JSON.stringify(trace), /private-transport-error|outgoing/);
  } finally { f.store.close(); }
});

test('an operator interruption is distinct from preemption, and a late result cannot restore forgotten data', async t => {
  const { brain, store, monitor, send, faux } = await localBrain(t);
  for (const forget of [false, true]) {
    const source = send('a message');
    const entered = deferred();
    faux.setResponses([async (_, options) => {
      entered.resolve();
      await new Promise(resolve => options?.signal?.addEventListener('abort', resolve, { once: true }));
      return answer('');
    }]);
    const work = brain.run(store.claim(10)!);
    await entered.promise;
    if (forget) legacyV04(store).forget(source.id);
    brain.cancelThought();
    await assert.rejects(work);
    const trace = xray(monitor.snapshot().items);
    if (forget) assert.deepEqual(trace, []);
    else {
      assert.equal(trace.at(-1).outcome, 'interrupted');
      assert.equal(trace.at(-1).preemptedByEventId, undefined);
    }
  }
});

test('the drawer pairs only structured X-Ray traces by run, limits to five and discards previous snapshots', () => {
  const runs = reply.thoughtXrayRuns;
  const trace = (index: number, stage: string) => ({
    type: 'system', title: 'thought_xray', at: 100 + index,
    text: JSON.stringify({
      stage, runId: 'run-' + index, observationEventIds: ['e' + index], conversations: ['local:desk:group:tea'],
      recalled: [{ id: 'm' + index, title: 'Sweets', matchedLine: 'Cream', similarity: 0.84, content: 'forbidden' }],
      activeDevelopment: { habits: [{ id: 'h', title: 'Consider others', body: 'forbidden' }] },
      outcome: 'silent', actionKinds: ['remember'], memoriesWritten: [], private: 'forbidden',
    }),
  });
  const items = Array.from({ length: 7 }, (_, i) => [trace(i, 'prepared'), trace(i, 'settled')]).flat();
  const cards = runs([...items, { ...trace(8, 'prepared'), type: 'assistant' }, { ...trace(9, 'prepared'), text: 'invalid' }]);
  assert.deepEqual(cards.map(card => card.runId), ['run-6', 'run-5', 'run-4', 'run-3', 'run-2']);
  assert.equal(cards[0]?.recalled[0]?.matchedLine, 'Cream');
  assert.equal(cards[0]?.outcome, 'silent');
  assert.doesNotMatch(JSON.stringify(cards), /forbidden/);
  const reset = runs([...items, { type: 'system', title: 'memory_forgotten' }, trace(8, 'prepared')]);
  assert.equal(reset.length, 1);
  assert.equal(reset[0]?.runId, 'run-8');
  assert.equal(reset[0]?.outcome, undefined);
});

test('group status separates debounce, rest, addressing and silence from other rooms and failed actions', () => {
  const status = reply.computeRoomReplyStatus as (args: Record<string, unknown>) => { kind: string; label: string; detail: string };
  const source = 'local:desk:group:tea';
  const incoming = { id: 'e1', messageId: 'm1', type: 'environment', eventKind: 'message', source, at: 150, state: 'pending' };
  const run = { type: 'run', runId: 'r1', eventIds: ['e1'], at: 200, state: 'done', outcome: 'silent', actionCount: 0 };
  const out = { type: 'action', source, state: 'success', at: 260, actionKind: 'local_main__send_message' };
  const view = { id: 'm1', roomId: 'tea', roomType: 'group', direction: 'incoming', createdAt: new Date(150).toISOString(), addressed: false };
  const check = (items: unknown[], extra: Record<string, unknown> = {}, display = {}) => status({
    instance: { instanceId: 'local_main', appId: 'local-chat', accountId: 'desk' }, roomId: 'tea', viewItems: [view], live: { connected: true, status: display, items }, ...extra,
  });
  const waiting = check([incoming, { ...out, source: 'local:desk:private:tea' }]);
  assert.equal(waiting.kind, 'received');
  assert.match(waiting.label, /batch|合批/i);
  assert.doesNotMatch(waiting.detail, /silent|silence|沉默|不回复/i);
  assert.doesNotMatch(check([incoming], { viewItems: [{ ...view, addressed: true }] }).label, /batch|合批/i);
  assert.equal(check([incoming], {}, { paused: true }).kind, 'paused');
  assert.equal(check([incoming, { ...run, state: 'running' }]).kind, 'thinking');
  assert.equal(check([incoming, run]).kind, 'silent');
  assert.equal(check([incoming, run]).detail, '', 'the silence label already conveys the outcome');
  assert.equal(check([incoming, run], { viewItems: [] }).kind, 'silent');
  assert.equal(check([incoming, { ...run, outcome: 'turn_limit' }]).kind, 'turn_limit');
  assert.doesNotMatch(check([incoming, { ...run, outcome: undefined }]).label, /chose|选择/i);
  assert.equal(check([incoming, run, out]).kind, 'replied');
  assert.equal(check([incoming, { ...out, state: 'unknown' }]).kind, 'unknown');
  assert.equal(check([incoming, { ...out, state: 'failed' }]).kind, 'error');
  assert.equal(check([incoming, { ...out, state: 'failed', text: 'HTTP 503' }]).detail, 'HTTP 503');
  assert.match(check([incoming, { id: 'embodiment:state', embodiment: { resting: true } }]).detail, /rest|休息/i);
});

function mountChat(t: TestContext, fetch: (url: string, options: RequestInit) => Promise<Response>) {
  const { window, document } = parseHTML('<html><body><main></main></body></html>');
  const mount = document.querySelector('main')!;
  const root = document.body;
  class Reader {
    result = '';
    onload?: () => void;
    readAsDataURL(file: File) { this.result = 'data:' + file.type + ';base64,aW1hZ2U='; this.onload?.(); }
  }
  const globals = { window, document, FileReader: Reader, addEventListener() {}, removeEventListener() {} };
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.assign(globalThis, globals);
  t.mock.method(globalThis, 'fetch', fetch);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => {
    render(null, mount);
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const instance = {
    instanceId: 'local_main', appId: 'local-chat', accountId: 'desk', name: 'Local Chat',
    views: [{ id: 'messages', title: 'Messages', layout: 'list' }],
  };
  const show = async (items: unknown[] = [], overview = {}) => {
    await act(() => { render(html`<${AppViewModal} instance=${instance} overview=${overview} live=${{ connected: true, items }} />`, mount); });
    // Keep the first module load inside act so it flushes the view's effects.
    if (root.querySelector('.app-dialog-loader')) await act(async () => { await import('../src/webui/public/pages/apps/view.js'); await setImmediate(); });
    await act(() => setImmediate());
  };
  const click = async (selector: string) => {
    const button = root.querySelector<HTMLElement>(selector);
    assert.ok(button, selector);
    await act(async () => { button.click(); await setImmediate(); });
    await act(() => setImmediate());
  };
  const dispatch = async (selector: string, type: string, props = {}) => {
    const node = root.querySelector<HTMLElement>(selector)!;
    await act(async () => {
      node.dispatchEvent(Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), props));
      await setImmediate();
    });
  };
  return { root, show, click, dispatch };
}

test('Thought X-Ray requests only context totals when open and links to the inspector', async t => {
  const requests: string[] = [];
  const { root, show, click } = mountChat(t, async url => {
    if (!url.startsWith('/api/context/')) return Response.json({ data: { items: [] } });
    requests.push(url);
    return Response.json({ available: true, tokens: 1000, contextBudget: 4000, utilizationPct: 25,
      categories: [{ id: 'system', label: 'System instructions', tokens: 900 }] });
  });
  await show();
  assert.deepEqual(requests, []);
  await click('.local-chat-xray-toggle');
  assert.deepEqual(requests, ['/api/context/breakdown?summary=1']);
  assert.match(root.querySelector('.context-strip')!.textContent!, /25.0%.*System instructions/s);
  assert.equal(root.querySelector('.context-strip a')!.getAttribute('href'), '#/persona/prompt/context');
  await click('.local-chat-xray-toggle');
  assert.equal(root.querySelector('.context-strip'), null);
});

test('group composer switches identities, isolates private drafts and stages selected, dropped and pasted images', async t => {
  const token = '12345678-1234-1234-1234-123456789abc.png';
  const requests: [string, any][] = [];
  const { root, show, click, dispatch } = mountChat(t, async (url, options) => {
    if (options.method === 'POST') {
      requests.push([url, JSON.parse(String(options.body))]);
      return Response.json(url.endsWith('/uploads') ? { token } : { messageId: 'm1', conversation: 'local:desk:group:cafe_group' });
    }
    return Response.json({ data: { items: [], roomDetails: [], rooms: ['main'] } });
  });
  await show();
  const form = '.local-chat-composer';
  const textarea = form + ' textarea';
  assert.equal(root.querySelectorAll('.local-chat-guide li button').length, 4);
  assert.equal(root.querySelector('.local-chat-speakers'), null);
  root.querySelector<HTMLTextAreaElement>(textarea)!.value = 'private draft';
  await dispatch(textarea, 'input');
  await click('.local-chat-add-group');
  assert.equal(root.querySelector<HTMLTextAreaElement>(textarea)!.value, '');
  assert.doesNotMatch(root.querySelector(form)!.textContent!, /priority|stay silent|优先处理|不回复/i);
  assert.equal(root.querySelectorAll('.local-chat-speakers button').length, 3);
  assert.equal(root.querySelector<HTMLInputElement>('input[name="senderId"]')?.value, 'alice');
  await click('.local-chat-speakers button:nth-child(2)');
  assert.equal(root.querySelector<HTMLInputElement>('input[name="senderId"]')?.value, 'bob');
  assert.equal(root.querySelector<HTMLInputElement>('input[name="senderName"]')?.value, 'Bob');
  assert.ok(!root.querySelector<HTMLInputElement>('input[name="addressed"]')!.checked);
  const png = new File(['image'], 'sample.png', { type: 'image/png' });
  const files = { files: [png] };
  await dispatch(textarea, 'paste', { clipboardData: files });
  await dispatch(form, 'drop', { dataTransfer: files });
  const picker = form + ' input[type=file]';
  Object.defineProperty(root.querySelector(picker), 'files', { value: [png] });
  await dispatch(picker, 'change');
  assert.equal(root.querySelectorAll('.local-chat-attachments img').length, 3);
  await dispatch(form, 'drop', { dataTransfer: { files: [png, png] } });
  assert.equal(root.querySelectorAll('.local-chat-attachments img').length, 3);
  await click('.local-chat-attachments button');
  await click('.local-chat-attachments button');
  const toggle = root.querySelector<HTMLInputElement>('input[name="addressed"]')!;
  toggle.checked = true;
  await dispatch('input[name="addressed"]', 'change');
  await dispatch(form, 'submit');
  assert.deepEqual(requests, [
    ['/api/apps/local_main/local-chat/uploads', { filename: 'sample.png', mimeType: 'image/png', dataBase64: 'aW1hZ2U=' }],
    ['/api/apps/local_main/local-chat', { roomId: 'cafe_group', roomType: 'group', addressed: true, senderId: 'bob', senderName: 'Bob', text: '', uploadTokens: [token] }],
  ]);
  assert.equal(root.querySelectorAll('.local-chat-attachments img').length, 0);
});

test('chat renders trusted images and voice, shows memory evidence, and invalidates open previews when forgotten', async t => {
  const uuid = '12345678-1234-1234-1234-123456789abc';
  const item = { id: 'm1', roomId: 'main', title: 'Photo caption', media: [
    { ref: 'local-upload:local_main:' + uuid + '.png' }, { ref: 'drawing:' + uuid }, { ref: 'voice:' + uuid },
    { ref: 'local-upload:elsewhere:' + uuid + '.png', url: 'https://attacker.invalid/' },
  ] };
  let forgotten = false;
  const { root, show, click } = mountChat(t, async url => url.startsWith('/api/memory/')
    ? Response.json({ sources: [], memory: { id: 'm1', title: 'Memory evidence', kind: 'experience', content: 'Details' } })
    : Response.json({ data: { items: forgotten ? [] : [item] } }));
  const traces = [
    { stage: 'prepared', runId: 'r1', recalled: [{ id: 'm1', title: 'Night sky', matchedLine: 'A full moon', similarity: 0.8 }],
      activeDevelopment: { habits: [{ id: 'h1', title: 'Have tea' }] } },
    { stage: 'settled', runId: 'r1', outcome: 'acted', actionKinds: ['remember'], memoriesWritten: [{ id: 'm2', title: 'New note' }] },
  ].map(row => ({ type: 'system', title: 'thought_xray', text: JSON.stringify(row) }));
  await show(traces);
  const images = [...root.querySelectorAll<HTMLImageElement>('.local-chat-media img')];
  assert.deepEqual(images.map(image => image.src), [
    '/api/apps/local_main/local-chat/media/' + uuid + '.png', '/api/gallery/drawing%3A' + uuid + '/image?thumbnail=true',
  ]);
  assert.equal(root.querySelector('audio[controls]')?.getAttribute('src'), '/api/apps/local_main/local-chat/media/voice%3A' + uuid);
  assert.doesNotMatch(root.innerHTML, /attacker/);
  await click('.local-chat-media button:nth-child(2)');
  assert.equal(root.querySelector('.feed-lightbox img')?.getAttribute('src'), '/api/gallery/drawing%3A' + uuid + '/image');
  await click('.feed-lightbox .card-head button');
  await click('.local-chat-xray-toggle');
  const card = root.querySelector('.thought-xray-card');
  assert.ok(card);
  for (const value of ['Night sky', 'A full moon', '80%', 'Have tea', 'Save memory', 'New note']) assert.ok(card.textContent!.includes(value), value);
  assert.doesNotMatch(card.textContent!, /remember/);
  const details = card.querySelector<HTMLDetailsElement>('.tech-details')!;
  assert.equal(details.hasAttribute('open'), false);
  details.open = true;
  await act(async () => { details.dispatchEvent(new document.defaultView!.Event('toggle')); });
  assert.match(details.textContent!, /remember/);
  await click('.thought-xray-recall button');
  assert.match(root.textContent!, /Memory evidence/);
  forgotten = true;
  await show([{ type: 'system', title: 'memory_forgotten', id: 'trace:9' }]);
  assert.doesNotMatch(root.textContent!, /Night sky|Memory evidence|Have tea|Photo caption|New note/);
  assert.equal(root.querySelector('.local-chat-media'), null);
});

test('local chat workbench uses unified header, symmetric inline sender bar, and repositions guide once messages exist', async t => {
  let viewItems: unknown[] = [];
  let reloads = 0;
  const requests: [string, any][] = [];
  const { root, show, click, dispatch } = mountChat(t, async (url, options) => {
    if (options.method === 'POST') {
      requests.push([url, JSON.parse(String(options.body))]);
      return Response.json({ messageId: 'm-sent', conversation: 'local:desk:private:main' });
    }
    if (url.startsWith('/api/context/')) return Response.json({ available: false });
    reloads++;
    return Response.json({ data: { items: viewItems, rooms: ['main', 'lounge'], roomDetails: [] } });
  });
  await show();
  // Unified header with badge and action controls; redundant modal footer removed.
  assert.equal(root.querySelector('.local-chat-modal .modal-foot'), null);
  assert.equal(root.querySelector('.local-chat-instance-badge')?.textContent, 'Local Chat');
  assert.ok(root.querySelector('.modal-head-actions .local-chat-xray-toggle'));
  assert.ok(root.querySelector('.modal-head-actions .modal-close-btn'));
  // Empty state renders inline guide inside empty-wrap and no separate side-by-side sender box in fields.
  assert.ok(root.querySelector('.local-chat-empty-wrap .local-chat-guide.is-inline'));
  assert.equal(root.querySelector('.local-chat-composer-fields input'), null);
  const senderInput = root.querySelector<HTMLInputElement>('.local-chat-composer-bar .local-chat-sender-pill input')!;
  assert.ok(senderInput);
  senderInput.value = 'Qiuyue Friend';
  await dispatch('.local-chat-composer-bar .local-chat-sender-pill input', 'input');
  const textarea = root.querySelector<HTMLTextAreaElement>('.local-chat-composer textarea')!;
  textarea.value = 'Hello redesigned workbench';
  await dispatch('.local-chat-composer textarea', 'input');
  await dispatch('.local-chat-composer', 'submit');
  assert.deepEqual(requests, [
    ['/api/apps/local_main/local-chat', { roomId: 'main', roomType: 'private', senderName: 'Qiuyue Friend', text: 'Hello redesigned workbench' }],
  ]);
  // Header Search button toggles toolbar; Refresh reloads view; X-Ray header + body render cleanly.
  assert.equal(root.querySelector<HTMLElement>('.app-view-toolbar')?.hidden, true);
  await click('.modal-head-actions button[aria-label="Search"]');
  assert.equal(root.querySelector<HTMLElement>('.app-view-toolbar')?.hidden, false);
  const beforeReload = reloads;
  viewItems = [{ id: 'm1', roomId: 'main', direction: 'incoming', title: 'Hello redesigned workbench', subtitle: 'Qiuyue Friend' }];
  await click('.modal-head-actions button[aria-label="Refresh"]');
  assert.ok(reloads > beforeReload);
  assert.equal(root.querySelector('.local-chat-empty-wrap'), null);
  assert.ok(root.querySelector('.local-chat-rooms .local-chat-guide.is-menu'));
  assert.equal(root.querySelectorAll('.local-chat-guide li button').length, 4);
  await click('.local-chat-xray-toggle');
  assert.ok(root.querySelector('.thought-xray-head'));
  assert.ok(root.querySelector('.thought-xray-body'));
});

test('X-Ray labels invocations without inferring a receipt and clears retained traces across database changes', async t => {
  const { root, show, click } = mountChat(t, async () => Response.json({ data: { items: [] } }));
  const instanceMeta = [{ instanceId: 'desk', appId: 'local-chat' }, { instanceId: 'other', appId: 'local-chat' }];
  const overview = { instanceMeta, forgetRevision: { dbId: 'a', forgetSeq: 1 } };
  const rows = ['acted', 'error', 'unknown', 'interrupted', 'preempted'].flatMap((outcome, index) => [
    { stage: 'prepared', conversations: ['local:desk:group:tea'], recalled: [{ id: 'm:old', title: 'Old note' }] },
    { stage: 'settled', outcome, actionKinds: ['desk__send_message', 'other__send_message', 'recall', 'remember'], memoriesWritten: [] },
  ].map(trace => ({ type: 'system', title: 'thought_xray', text: JSON.stringify({ runId: 'run-' + index, ...trace }) })));
  await show(rows, overview);
  await click('.local-chat-xray-toggle');
  assert.equal(root.querySelectorAll('.thought-xray-card').length, 5);
  for (const card of root.querySelectorAll('.thought-xray-card')) {
    const visible = card.textContent!;
    assert.match(visible, /Group chat/);
    assert.match(visible, /Old note/);
    assert.match(visible, /Search memories.*Save memory.*No new memories/s);
    assert.doesNotMatch(visible, /Sent|Responded|__send_message|local:desk|run-|remember/);
    assert.doesNotMatch(visible, /desk|other|Technical details/);
    for (const n of [1, 2]) assert.ok(visible.includes('Send message · Local Chat · Account ' + n));
    assert.equal(Boolean(card.querySelector('a[href="#/workbench/health"]')), card.getAttribute('data-outcome') === 'unknown');
  }
  await show(rows, { instanceMeta, forgetRevision: { dbId: 'b', forgetSeq: 0 } });
  assert.doesNotMatch(root.textContent!, /Old note|Search memories/);
  await show(rows.map(item => ({ ...item })), { instanceMeta, forgetRevision: { dbId: 'b', forgetSeq: 0 } });
  assert.match(root.textContent!, /Old note/);
});
