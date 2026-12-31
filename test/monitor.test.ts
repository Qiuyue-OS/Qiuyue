import { legacyV04 } from './legacy-v04/store.js';
import { beginAction } from './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels, fauxProvider, fauxAssistantMessage as answer, fauxText, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai';
import { Monitor, type DisplayPacket } from '../src/monitor.js';
import { Credentials, createRedactionSecretSource, redactionSecrets } from '../src/credentials.js';
import { controlEndpoint } from '../src/platform-io.js';
import { Store } from '../src/store.js';
import { PiBrain } from '../src/brain.js';
import { createTools } from './helpers.js';

import { callControl, handleControl, serveControl, type ControlRequest } from '../src/control.js';
import { followDisplay } from '../src/display-client.js';
import { DisplayModel } from '../src/tui.js';
import { config, deferred, event, fixture, textMsg } from './helpers.js';

export async function waitFor(predicate: () => boolean, message = 'condition', ms = 2500) {
  const deadline = Date.now() + ms;
  while (!predicate()) { if (Date.now() > deadline) assert.fail(`Timed out waiting for ${message}`); await new Promise(resolve => setTimeout(resolve, 10)); }
}

test('display notices describe committed records only, and broken observers cannot fail actions', () => {
  const store = new Store(':memory:'); const monitor = new Monitor(config(), store);
  const packets: DisplayPacket[] = []; monitor.subscribe(undefined, packet => packets.push(packet));
  try {
    const before = packets.length;
    assert.throws(() => store.transaction(() => { event(store, 'rolled back'); throw new Error('rollback'); }), /rollback/);
    monitor.flush();
    assert.equal(packets.length, before);
    assert.equal(store.pending(), 0);
    store.subscribe(() => { throw new Error('viewer failure'); });
    const source = event(store, 'committed');
    const attempt = beginAction(store, 'action:1', "qq_main__send_group_msg", { message: 'committed' }, [source.id]);
    store.finishAction(attempt.action.id, 'unknown', { reason: 'receipt lost' });
    assert.equal(store.actionById(attempt.action.id)?.status, 'unknown');
    const item = monitor.snapshot().items.find(item => item.id === attempt.action.id);
    assert.equal(item?.state, 'unknown');
    assert.ok(JSON.stringify(packets).includes('committed'));
    assert.ok(!JSON.stringify(packets).includes('rolled back'));
  } finally { monitor.close(); store.close(); }
});

test('real Pi deltas, queued steering and tool execution appear live while unknown actions remain unknown', async () => {
  const cfg = config(); const store = new Store(':memory:'); const monitor = new Monitor(cfg, store);
  const packets: DisplayPacket[] = []; monitor.subscribe(undefined, packet => packets.push(packet));
  const faux = fauxProvider({ tokensPerSecond: 200, tokenSize: { min: 1, max: 1 } });
  const models = createModels(); models.setProvider(faux.provider);
  const entered = deferred(); const release = deferred();
  let brain: PiBrain;
  const tools = createTools(cfg, store, { execute: async () => { entered.resolve(); await release.promise; throw new Error('receipt lost'); } }, () => brain.thought);
  brain = new PiBrain(cfg, store, tools, { model: faux.getModel(), stream: models.streamSimple.bind(models) }, monitor);
  const source = event(store, 'First message');
  const batch = store.claim(10)!;
  faux.setResponses([
    answer([fauxThinking('private-thought-never-publish'), fauxText('This is public text appearing one character at a time.'), fauxToolCall("qq_main__send_group_msg", { group_id: 100, message: textMsg('Hello') })]),
    answer('Stay quiet'),
  ]);
  const running = brain.run(batch);
  try {
    await waitFor(() => packets.some(packet => packet.type === 'event' && packet.change.type === 'item' && packet.change.item.type === 'assistant' && packet.change.item.state === 'streaming'), 'live partial text');
    assert.equal(store.event(source.id)?.status, 'processing');
    await entered.promise;
    assert.ok(monitor.snapshot().items.some(item => item.type === 'tool' && item.state === 'running'));
    const busy = monitor.snapshot().status.busy!;
    assert.equal(busy.stage, 'tool'); assert.equal(busy.tool, 'qq_main__send_group_msg');
    assert.equal(busy.requestCount, 1); assert.ok(busy.lastOutputAt! >= busy.requestStartedAt!);
    assert.ok(busy.outputChunks! > 0);
    const stages = packets.flatMap(packet => packet.type === 'event' && packet.change.type === 'status' && packet.change.status.busy ? [packet.change.status.busy.stage] : []);
    assert.ok(stages.includes('thinking') && stages.includes('writing'), stages.join());
    event(store, 'New message from another setting', 200);
    const steering = store.claim(10)!;
    assert.equal(await brain.steer(steering), true);
    assert.equal(monitor.snapshot().items.find(item => item.id === steering.batchId)?.state, 'queued');
    release.resolve(); await running;
    const snapshot = monitor.snapshot();
    assert.equal(snapshot.items.find(item => item.id === steering.batchId)?.state, 'accepted');
    assert.ok(snapshot.items.some(item => item.type === 'action' && item.state === 'unknown'));
    assert.ok(snapshot.items.some(item => item.type === 'tool' && item.state === 'error'));
    assert.equal(snapshot.status.phase, 'Idle');
    assert.equal(snapshot.status.busy, undefined);
    const run = snapshot.items.find(item => item.type === 'run')!;
    assert.ok(run.text.includes('First message'));
    assert.equal(run.state, 'unknown'); assert.match(run.summary!, /1 unknown/);
    assert.ok(!JSON.stringify(packets).includes('private-thought-never-publish'));
    assert.equal(store.pending(), 0);
    assert.equal(snapshot.items.find(item => item.id === source.id)?.state, 'processed');
    const restored = new Monitor(cfg, store);
    assert.ok(restored.snapshot().items.some(item => item.type === 'tool' && item.text.includes('group_id') && item.details?.includes('unknown')));
    restored.close();
  } finally { release.resolve(); await running.catch(() => {}); monitor.close(); store.close(); }
});

test('request timing and output activity are independent of the run, tools, and QQ traffic', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const store = new Store(':memory:'); const monitor = new Monitor(config(), store);
  try {
    event(store, 'The trigger');
    monitor.startRun('timing', store.claim(10)!);
    t.mock.timers.tick(1000); monitor.requestStarted();
    let busy = monitor.snapshot().status.busy!;
    assert.equal(busy.since, 100_000); assert.equal(busy.requestStartedAt, 101_000);
    assert.equal(busy.stage, 'waiting'); assert.equal(busy.lastOutputAt, undefined);
    t.mock.timers.tick(2000);
    const partial = answer([fauxThinking('do-not-expose-this-reasoning')]);
    monitor.agentEvent({ type: 'message_update', message: partial, assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'do-not-expose-this-reasoning', partial } });
    busy = monitor.snapshot().status.busy!;
    assert.equal(busy.lastOutputAt, 103_000); assert.equal(busy.outputChunks, 1);
    assert.equal(busy.requestStartedAt, 101_000);
    assert.ok(!JSON.stringify(monitor.snapshot()).includes('do-not-expose-this-reasoning'));
    t.mock.timers.tick(5000); event(store, 'New QQ traffic'); store.log('connection_opened', {});
    assert.equal(monitor.snapshot().status.busy!.lastOutputAt, 103_000);
    monitor.agentEvent({ type: 'tool_execution_start', toolCallId: 'read', toolName: 'read_event', args: {} });
    t.mock.timers.tick(800);
    monitor.agentEvent({ type: 'tool_execution_end', toolCallId: 'read', toolName: 'read_event', isError: false, result: { content: [] } });
    assert.equal(monitor.snapshot().items.find(item => item.id === 'tool:read')!.durationMs, 800);
    monitor.requestStarted(); busy = monitor.snapshot().status.busy!;
    assert.equal(busy.since, 100_000); assert.equal(busy.requestStartedAt, 108_800);
    assert.equal(busy.requestCount, 2); assert.equal(busy.lastOutputAt, undefined); assert.equal(busy.outputChunks, 0);
    assert.equal(busy.completedTools, 1); assert.equal(busy.lastCompletedTool, 'read_event');
    monitor.endRun();
    assert.match(monitor.snapshot().items.find(item => item.type === 'run')!.summary!, /No external action/);
  } finally { monitor.close(); store.close(); }
});

test('bounded replay restores missed events, detects gaps and never replays forgotten content', () => {
  const cfg = config(); const store = new Store(':memory:'); const monitor = new Monitor(cfg, store, 3);
  const view = new DisplayModel(); monitor.subscribe(undefined, packet => view.apply(packet));
  try {
    const erased = event(store, 'erase-this-content');
    const cursor = monitor.snapshot().cursor;
    event(store, 'missed-one'); monitor.flush();
    const replay: DisplayPacket[] = []; const stop = monitor.subscribe(cursor, packet => replay.push(packet)); stop();
    assert.ok(replay.some(packet => packet.type === 'event'));
    assert.ok(!replay.some(packet => packet.type === 'snapshot'));
    for (let index = 0; index < 10; index++) event(store, `overflow-${index}`);
    monitor.flush();
    const gap: DisplayPacket[] = []; monitor.subscribe(cursor, packet => gap.push(packet))();
    assert.equal(gap[0]?.type, 'snapshot');
    assert.ok(gap[0]?.type === 'snapshot' && gap[0].reason);
    legacyV04(store).forget(erased.id);
    assert.ok(!JSON.stringify([...view.items.values()]).includes('erase-this-content'));
    const reconnect: DisplayPacket[] = []; monitor.subscribe(cursor, packet => reconnect.push(packet))();
    assert.equal(reconnect[0]?.type, 'snapshot');
    assert.ok(!JSON.stringify(reconnect).includes('erase-this-content'));
    const current: DisplayPacket[] = []; monitor.subscribe(monitor.snapshot().cursor, packet => current.push(packet))();
    assert.deepEqual(current.map(packet => packet.type), ['ready']);
    const restarted = new Monitor(cfg, store);
    assert.ok(!JSON.stringify(restarted.snapshot()).includes('erase-this-content')); restarted.close();
  } finally { monitor.close(); store.close(); }
});

test('a reentrant replay freezes its ready cursor and drains later changes once in order', () => {
  const store = new Store(':memory:'); const monitor = new Monitor(config(), store);
  try {
    const cursor = monitor.snapshot().cursor;
    monitor.embodimentState('thinking');
    const packets: DisplayPacket[] = [];
    const stop = monitor.subscribe(cursor, packet => {
      packets.push(packet);
      if (packet.type === 'event' && packet.cursor.seq === 1) monitor.embodimentState('acting');
      if (packet.type === 'ready') monitor.embodimentState('resting');
      if (packet.type === 'event' && packet.cursor.seq === 2) monitor.embodimentState('idle');
    });
    monitor.embodimentState('reviewing'); stop();
    assert.deepEqual(packets.map(p => `${p.type}:${p.cursor.seq}`), ['event:1', 'ready:1', 'event:2', 'event:3', 'event:4', 'event:5']);
  } finally { monitor.close(); store.close(); }
});

test('forget during replay discards both the old ring and changes staged by the callback', () => {
  const store = new Store(':memory:'); const monitor = new Monitor(config(), store);
  try {
    const cursor = monitor.snapshot().cursor;
    event(store, 'retained'); monitor.flush();
    const erased = event(store, 'private-replay-marker'); monitor.flush();
    const packets: DisplayPacket[] = [];
    monitor.subscribe(cursor, packet => {
      packets.push(packet);
      if (packet.type === 'event' && packet.cursor.seq === 1) {
        monitor.embodimentState({ phase: 'acting', activity: 'private-staged-marker' });
        legacyV04(store).forget(erased.id);
      }
    })();
    assert.deepEqual(packets.map(p => `${p.type}:${p.cursor.seq}`), ['event:1', 'snapshot:6', 'ready:6']);
    assert.doesNotMatch(JSON.stringify(packets), /private-(replay|staged)-marker/);
  } finally { monitor.close(); store.close(); }
});

test('an asynchronous observer forgets in-flight replay and can unsubscribe while waiting', async () => {
  const store = new Store(':memory:'); const monitor = new Monitor(config(), store);
  const release = deferred();
  try {
    const cursor = monitor.snapshot().cursor;
    event(store, 'retained'); monitor.flush();
    const erased = event(store, 'private-async-marker'); monitor.flush();
    const packets: DisplayPacket[] = [];
    monitor.subscribe(cursor, async packet => {
      packets.push(packet);
      if (packet.type === 'event') await release.promise;
    });
    const stopped: DisplayPacket[] = [];
    monitor.subscribe(cursor, async packet => { stopped.push(packet); await release.promise; })();
    legacyV04(store).forget(erased.id); release.resolve();
    await waitFor(() => packets.at(-1)?.type === 'ready');
    assert.deepEqual(packets.map(p => `${p.type}:${p.cursor.seq}`), ['event:1', 'snapshot:5', 'ready:5']);
    assert.doesNotMatch(JSON.stringify(packets), /private-async-marker/);
    assert.equal(stopped.length, 1);
  } finally { release.resolve(); monitor.close(); store.close(); }
});

test('a forget during staged delivery invalidates the rest and all concurrent live deliveries', () => {
  const store = new Store(':memory:'); const monitor = new Monitor(config(), store);
  try {
    const erased = event(store, 'to delete'); const cursor = monitor.snapshot().cursor;
    const packets: DisplayPacket[] = [];
    monitor.subscribe(cursor, packet => {
      packets.push(packet);
      if (packet.type === 'ready') {
        monitor.embodimentState('thinking');
        monitor.embodimentState({ phase: 'acting', activity: 'staged-marker' });
      } else if (packet.type === 'event') legacyV04(store).forget(erased.id);
    })();
    assert.deepEqual(packets.map(p => p.type), ['ready', 'event', 'snapshot']);
    assert.doesNotMatch(JSON.stringify(packets), /staged-marker|to delete/);

    const live: DisplayPacket[] = [];
    monitor.subscribe(undefined, packet => {
      if (packet.type === 'event' && packet.change.type === 'item' && packet.change.item.type === 'environment') legacyV04(store).forget(packet.change.item.id);
    });
    monitor.subscribe(undefined, packet => live.push(packet));
    event(store, 'private-live-marker');
    assert.equal(live.at(-1)?.type, 'snapshot');
    assert.doesNotMatch(JSON.stringify(live), /private-live-marker/);
  } finally { monitor.close(); store.close(); }
});

test('forget from a run or resolution callback cannot publish stale observations or queued store notices', () => {
  const store = new Store(':memory:'); const monitor = new Monitor(config(), store);
  try {
    const incoming = event(store, 'private-run-marker');
    const packets: DisplayPacket[] = [];
    const stop = monitor.subscribe(undefined, packet => {
      packets.push(packet);
      if (packet.type === 'event' && packet.change.type === 'item' && packet.change.item.type === 'run') legacyV04(store).forget(incoming.id);
    });
    monitor.startRun('run-id', { batchId: 'batch-id', events: [incoming] });
    stop();
    const clean = packets.findLastIndex(p => p.type === 'snapshot');
    assert.ok(clean > 0);
    assert.doesNotMatch(JSON.stringify([packets.slice(clean), monitor.snapshot()]), /private-run-marker/);

    const source = event(store, 'private-source-marker');
    const { action } = store.beginAction('key', 'send', { text: 'private-action-marker' }, [source.id]);
    store.finishAction(action.id, 'unknown', { message: 'private-receipt-marker' });
    packets.length = 0;
    monitor.subscribe(undefined, packet => {
      packets.push(packet);
      if (packet.type === 'event' && packet.change.type === 'item' && packet.change.item.title === 'action_resolved') legacyV04(store).forget(source.id);
    });
    store.resolveUnknownAction({ actionId: action.id, status: 'success', reasonCode: 'confirmed_remote_effect', evidence: 'private-evidence-marker' });
    const reset = packets.findLastIndex(p => p.type === 'snapshot');
    assert.ok(reset > 0);
    assert.doesNotMatch(JSON.stringify([packets.slice(reset), monitor.snapshot()]), /private-\w+-marker/);
  } finally { monitor.close(); store.close(); }
});

test('forget in the first monitor suppresses a deleted thought trace for the second monitor', () => {
  const { cfg, store } = fixture();
  const first = new Monitor(cfg, store), second = new Monitor(cfg, store);
  try {
    const source = event(store);
    const memory = store.writeMemory({ kind: 'experience', title: 'private-recall-marker', content: 'A memory', importance: 5, sources: [source.id] }, false);
    first.subscribe(undefined, packet => {
      if (packet.type === 'event' && packet.change.type === 'item' && packet.change.item.title === 'thought_xray') legacyV04(store).forget(memory.id);
    });
    const packets: DisplayPacket[] = [];
    second.subscribe(second.snapshot().cursor, packet => packets.push(packet));
    store.log('thought_xray', { stage: 'prepared', runId: 'test', recalled: [{ id: memory.id, title: memory.title }] });
    assert.equal(store.memory(memory.id), undefined);
    assert.ok(packets.some(packet => packet.type === 'snapshot' && packet.items.some(item => item.title === 'memory_forgotten')));
    assert.doesNotMatch(JSON.stringify([packets, second.snapshot(), store.logs()]), /private-recall-marker|thought_xray/);
  } finally { first.close(); second.close(); store.close(); }
});

test('staging overflow replaces missed changes with one current snapshot and resumes live delivery', () => {
  const store = new Store(':memory:'); const monitor = new Monitor(config(), store);
  try {
    const packets: DisplayPacket[] = [];
    monitor.subscribe(undefined, packet => {
      packets.push(packet);
      if (packets.length === 1) for (let n = 0; n < 520; n++) monitor.embodimentState(n % 2 ? 'acting' : 'thinking');
    });
    monitor.embodimentState('idle');
    assert.deepEqual(packets.map(p => `${p.type}:${p.cursor.seq}`), ['snapshot:0', 'snapshot:520', 'ready:520', 'event:521']);
    const reset = packets[1]!;
    assert.ok(reset.type === 'snapshot' && reset.items.some(item => item.embodiment?.phase === 'acting'));
  } finally { monitor.close(); store.close(); }
});

test('the initial snapshot includes embodiment even after count and byte eviction or forget', () => {
  const store = new Store(':memory:'); const monitor = new Monitor(config(), store);
  try {
    const phase = () => monitor.snapshot().items.find(item => item.id === 'embodiment:state')?.embodiment?.phase;
    assert.equal(phase(), 'idle');
    monitor.embodimentState('acting');
    const first = event(store, 'first');
    for (let n = 0; n < 220; n++) event(store, `line ${n}`);
    assert.equal(phase(), 'acting');
    for (let n = 0; n < 20; n++) event(store, `${n}` + 'x'.repeat(31_000));
    assert.equal(phase(), 'acting');
    legacyV04(store).forget(first.id);
    assert.equal(phase(), 'idle');
  } finally { monitor.close(); store.close(); }
});

test('a forget reaches connected viewers as the next packet, a snapshot, so they do not see a gap', () => {
  const store = new Store(':memory:'); const monitor = new Monitor(config(), store);
  const packets: DisplayPacket[] = []; monitor.subscribe(undefined, packet => packets.push(packet));
  try {
    const source = event(store, 'Forget this line'); monitor.flush();
    const before = packets.length; const seq = packets.at(-1)!.cursor.seq;
    legacyV04(store).forget(source.id);
    // A viewer over the socket drops the connection when a sequence number is skipped, and would keep the forgotten text on screen.
    const next = packets[before]!;
    assert.equal(next.type, 'snapshot'); assert.equal(next.cursor.seq, seq + 1);
    assert.match(String((next as Extract<DisplayPacket, { type: 'snapshot' }>).reason), /forgotten/i);
    assert.ok(!JSON.stringify(next).includes('Forget this line'));
  } finally { monitor.close(); store.close(); }
});

test("the status keeps the conversations' context usage when a review reports its own", () => {
  const store = new Store(':memory:'); const monitor = new Monitor(config(), store);
  try {
    store.log('context_budget', { owner: 'main', tokens: 150_000, inputBudget: 180_000 });
    store.log('context_budget', { owner: 'review', tokens: 4321, inputBudget: 60_000 });
    const { status } = monitor.snapshot();
    assert.equal(status.contextTokens, 150_000); assert.equal(status.inputBudget, 180_000);
  } finally { monitor.close(); store.close(); }
});

test('traffic cannot evict the active trigger from the monitor or a connected viewer', () => {
  const store = new Store(':memory:'); const monitor = new Monitor(config(), store); const view = new DisplayModel();
  monitor.subscribe(undefined, packet => view.apply(packet));
  try {
    const source = event(store, 'Keep this trigger');
    monitor.startRun('pinned', store.claim(10)!);
    for (let index = 0; index < 230; index++) event(store, `Incoming ${index}`);
    monitor.flush();
    assert.equal(monitor.snapshot().items.find(item => item.id === 'run:pinned')?.text.includes('Keep this trigger'), true);
    assert.equal(view.items.get('run:pinned')?.text.includes('Keep this trigger'), true);
    assert.ok(monitor.snapshot().items.length <= 200); assert.ok(view.items.size <= 200);
    legacyV04(store).forget(source.id);
    assert.ok(!JSON.stringify(monitor.snapshot()).includes('Keep this trigger'));
    assert.ok(!JSON.stringify([...view.items.values()]).includes('Keep this trigger'));
  } finally { monitor.close(); store.close(); }
});

test('display projection strips credentials, reasoning, images and terminal control sequences', () => {
  const cfg = config(); const old = process.env[cfg.model.apiKeyEnv]; process.env[cfg.model.apiKeyEnv] = 'test-display-secret';
  const store = new Store(':memory:'); const monitor = new Monitor(cfg, store);
  try {
    event(store, 'hello\x1b]52;c;malicious\x07\x1b[2J test-display-secret');
    const attempt = beginAction(store, 'private', "qq_main__get_credentials", { access_token: 'other-credential', message: 'test-display-secret' }, []);
    store.finishAction(attempt.action.id, 'success', { cookie: 'cookie-value' });
    monitor.startRun('run:test', { batchId: 'batch:test', events: [] });
    monitor.agentEvent({ type: 'tool_execution_update', toolCallId: 't:0', toolName: 'partial', args: {}, partialResult: { content: [{ type: 'text', text: 'Public progress' }], details: { private: 'tool-private-data' } } });
    monitor.agentEvent({ type: 'tool_execution_end', toolCallId: 't:1', toolName: 'credentials', isError: false, result: { content: [{ type: 'text', text: '{"access_token":"hidden-in-json"}' }, { type: 'image', data: 'image-bytes', mimeType: 'image/png' }] } });
    const serialized = JSON.stringify(monitor.snapshot());
    for (const value of ['test-display-secret', 'other-credential', 'cookie-value', 'hidden-in-json', 'image-bytes', 'tool-private-data', '\\u001b', 'malicious']) assert.ok(!serialized.includes(value), value);
    assert.ok(serialized.includes('<REDACTED>'));
    assert.ok(Buffer.byteLength(serialized) < 1_000_000);
  } finally { monitor.close(); store.close(); if (old === undefined) delete process.env[cfg.model.apiKeyEnv]; else process.env[cfg.model.apiKeyEnv] = old; }
});

test('monitor replay and live events hide saved, overriding and unavailable App credentials', t => {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-credentials-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = config();
  cfg.credentialsFile = join(dir, 'credentials.json');
  cfg.apps.offline = { app: 'uninstalled', enabled: false, tokenEnv: 'APP_TOKEN',
    settings: { cookieEnv: 'APP_COOKIE' }, tools: { allow: '*', deny: [] } };
  writeFileSync(cfg.credentialsFile, JSON.stringify({ version: 1, credentials: { WEBUI_TOKEN: 'value92Saved', DISABLED: 'previous73' }, changes: [] }));
  const credentials = new Credentials({ file: cfg.credentialsFile }, { WEBUI_TOKEN: 'value92', APP_TOKEN: 'app76', APP_COOKIE: 'cookie81', DISABLED: '' });
  const store = new Store(':memory:');
  const text = 'value92Saved value92 app76 cookie81 previous73';
  event(store, 'before ' + text);
  const monitor = new Monitor(cfg, store, 2000, credentials.get, undefined, redactionSecrets(cfg, credentials));
  try {
    const packets: DisplayPacket[] = [];
    monitor.subscribe(undefined, packet => packets.push(packet));
    event(store, 'after ' + text);
    monitor.flush();
    const output = JSON.stringify(packets);
    assert.ok(!/value92|Saved|app76|cookie81|previous73/.test(output), 'monitor exposed a credential');
    assert.match(output, /before <REDACTED>( <REDACTED>){4}/);
    assert.match(output, /after <REDACTED>( <REDACTED>){4}/);
  } finally { monitor.close(); store.close(); }
});

for (const trigger of ['snapshot', 'subscribe', 'notice']) test(`a credential change before ${trigger} replaces cached items and invalidates the display replay cursor`, t => {
  const store = new Store(':memory:');
  let secrets = ['modelBefore'];
  const monitor = new Monitor(config(), store, 2000, undefined, undefined, () => secrets);
  t.after(() => { monitor.close(); store.close(); });
  const original: DisplayPacket[] = [];
  monitor.subscribe(undefined, packet => original.push(packet));
  const cursor = monitor.snapshot().cursor;
  const text = 'Ticket 56 modelFuture bridgeFuture';
  const { action } = store.beginAction('cached', 'send', { text }, []);
  store.finishAction(action.id, 'unknown', { message: text });
  monitor.flush();
  assert.match(JSON.stringify(original), /modelFuture.*bridgeFuture/);
  const before = monitor.snapshot().cursor;
  original.length = 0;
  secrets = [...secrets, 'modelFuture', 'bridgeFuture'];
  const fresh: DisplayPacket[] = [];
  if (trigger === 'snapshot') monitor.snapshot();
  if (trigger === 'subscribe') monitor.subscribe(undefined, packet => fresh.push(packet))();
  if (trigger === 'notice') event(store, 'After rotation ' + text);
  assert.equal(original[0]?.type, 'snapshot');
  assert.match(JSON.stringify(original[0]), /Ticket 56 <REDACTED> <REDACTED>/);
  const replay: DisplayPacket[] = [];
  for (const from of [cursor, before]) monitor.subscribe(from, packet => replay.push(packet))();
  assert.equal(replay.filter(item => item.type === 'snapshot').length, 2);
  const after = monitor.snapshot();
  assert.equal(after.items.find(item => item.id === action.id)?.state, 'unknown');
  assert.doesNotMatch(JSON.stringify([original, fresh, replay, after]), /modelFuture|bridgeFuture|modelBefore/);
  assert.equal(original.filter(item => item.type === 'snapshot').length, 1);
});

test('a credential change keeps the active run and re-filters live and queued output absent from history', t => {
  const store = new Store(':memory:');
  const secrets: string[] = [];
  const monitor = new Monitor(config(), store, 2000, undefined, undefined, () => secrets);
  t.after(() => { monitor.close(); store.close(); });
  event(store, 'Trigger futureLiveValue');
  monitor.startRun('in-flight', store.claim(10)!);
  monitor.agentEvent({ type: 'tool_execution_start', toolCallId: 'read', toolName: 'read_event', args: { query: 'Live futureLiveValue' } });
  const partial = answer('Queued futureLiveValue');
  monitor.agentEvent({ type: 'message_update', message: partial, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'queued', partial } });
  secrets.push('futureLiveValue');
  const fresh = monitor.snapshot();
  assert.equal(fresh.status.busy?.runId, 'in-flight');
  assert.match(fresh.items.find(item => item.id === 'tool:read')!.text, /Live <REDACTED>/);
  assert.equal(fresh.items.find(item => item.type === 'assistant')?.text, 'Queued <REDACTED>');
  assert.doesNotMatch(JSON.stringify(fresh), /futureLiveValue/);
  monitor.agentEvent({ type: 'tool_execution_end', toolCallId: 'read', toolName: 'read_event', isError: false, result: { content: [] } });
  assert.equal(monitor.snapshot().status.busy?.completedTools, 1);
  monitor.endRun();
  assert.equal(monitor.snapshot().status.lastRun?.id, 'in-flight');
});

test('a credential change discards the undelivered portion of an asynchronous display replay', async t => {
  const store = new Store(':memory:');
  const secrets: string[] = [];
  const monitor = new Monitor(config(), store, 2000, undefined, undefined, () => secrets);
  const release = deferred();
  t.after(() => { release.resolve(); monitor.close(); store.close(); });
  const cursor = monitor.snapshot().cursor;
  event(store, 'Before');
  event(store, 'Ticket 57 rotatedValue');
  const packets: DisplayPacket[] = [];
  monitor.subscribe(cursor, async packet => {
    packets.push(packet);
    if (packet.type === 'event') await release.promise;
  });
  secrets.push('rotatedValue');
  // No other notification or viewer prompts a refresh before this reader resumes.
  release.resolve();
  await waitFor(() => packets.at(-1)?.type === 'ready');
  assert.deepEqual(packets.map(packet => packet.type), ['event', 'snapshot', 'ready']);
  assert.match(JSON.stringify(packets), /Ticket 57 <REDACTED>/);
  assert.doesNotMatch(JSON.stringify(packets), /rotatedValue/);
});

test('a running monitor remembers previous credentials and picks up same-sized replacements and newly configured environment names', t => {
  const dir = mkdtempSync(join(tmpdir(), 'live-monitor-'));
  const previous = process.env;
  process.env = { ...previous, LIVE_MODEL_KEY: 'envBefore' };
  t.after(() => { process.env = previous; rmSync(dir, { recursive: true, force: true }); });
  let cfg = config();
  cfg.credentialsFile = join(dir, 'credentials.json');
  cfg.model.apiKeyEnv = 'LIVE_MODEL_KEY';
  const save = (model: string, bridge: string) => writeFileSync(cfg.credentialsFile, JSON.stringify({
    version: 1, credentials: { LIVE_MODEL_KEY: model, BRIDGE_TOKEN: bridge }, changes: [],
  }));
  save('fileBefore', 'bridgeBefore');
  const initial = new Credentials({ file: cfg.credentialsFile });
  const live = createRedactionSecretSource(() => cfg, initial.paths, initial);
  const store = new Store(':memory:');
  const monitor = new Monitor(cfg, store, 2000, initial.get, undefined, live);
  t.after(() => { monitor.close(); store.close(); });
  const packets: DisplayPacket[] = [];
  monitor.subscribe(undefined, packet => packets.push(packet));
  save('fileDuring', 'bridgeDuring');
  process.env.LIVE_MODEL_KEY = 'envDuring';
  event(store, 'First fileBefore fileDuring bridgeBefore bridgeDuring envBefore envDuring');
  monitor.flush();
  cfg = structuredClone(cfg);
  cfg.apps.offline = { app: 'uninstalled', enabled: false, settings: { cookieEnv: 'LIVE_OFFLINE_COOKIE' }, tools: { allow: '*', deny: [] } };
  process.env.LIVE_OFFLINE_COOKIE = 'appOverride';
  save('fileDuringLonger', 'bridgeAfter');
  event(store, 'Next fileDuringLonger fileDuring bridgeBefore bridgeDuring bridgeAfter appOverride');
  monitor.flush();
  cfg.model.apiKeyEnv = 'LIVE_OTHER_MODEL';
  process.env.LIVE_OTHER_MODEL = 'otherOverride';
  writeFileSync(cfg.credentialsFile, '{');
  event(store, 'Editing fileBefore otherOverride HTTP: [["Cookie","sid=private-monitor');
  monitor.flush();
  save('fileRecovered', 'bridgeAfter');
  event(store, 'Recovered fileRecovered fileDuringLonger');
  monitor.flush();
  const output = JSON.stringify([packets, monitor.snapshot()]);
  assert.ok(!/fileBefore|fileDuring|Longer|bridgeBefore|bridgeDuring|bridgeAfter|envBefore|envDuring|appOverride|otherOverride|private-monitor|fileRecovered/.test(output));
  assert.match(output, /First( <REDACTED>){6}/);
  assert.match(output, /Next( <REDACTED>){6}/);
  assert.match(output, /Editing( <REDACTED>){2} HTTP/);
  assert.match(output, /Recovered( <REDACTED>){2}/);
  assert.equal(initial.get('LIVE_MODEL_KEY'), 'envBefore');
  assert.equal(new Credentials(initial.paths).get('LIVE_MODEL_KEY'), 'envDuring');
});

test('display projection also strips the keys of a separate review or compaction model', () => {
  const cfg = config();
  cfg.review = { model: { ...cfg.model, apiKeyEnv: 'REVIEW_MODEL_KEY' } }; cfg.compaction.model = { ...cfg.model, apiKeyEnv: 'COMPACTION_MODEL_KEY' };
  const keys: Record<string, string> = { REVIEW_MODEL_KEY: 'review-display-secret', COMPACTION_MODEL_KEY: 'compaction-display-secret' };
  const store = new Store(':memory:'); const monitor = new Monitor(cfg, store, 2000, name => keys[name]);
  try {
    event(store, 'keys review-display-secret and compaction-display-secret');
    const serialized = JSON.stringify(monitor.snapshot());
    for (const value of Object.values(keys)) assert.ok(!serialized.includes(value), value);
    assert.ok(serialized.includes('<REDACTED>'));
  } finally { monitor.close(); store.close(); }
});

test('socket viewers reconnect without starting another Agent and management commands remain available', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-display-')); const path = join(dir, 'control.sock');
  const store = new Store(':memory:'); const cfg = config(); let monitor = new Monitor(cfg, store);
  let server = await serveControl(path, request => handleControl(store, request), monitor);
  const packets: DisplayPacket[] = []; const connections: boolean[] = [];
  const stop = followDisplay(path, packet => packets.push(packet), connected => connections.push(connected), 20);
  try {
    await waitFor(() => connections.includes(true), 'viewer connection');
    event(store, 'First connection'); monitor.flush();
    await waitFor(() => JSON.stringify(packets).includes('First connection'), 'live socket event');
    await callControl(path, { args: ['pause'] });
    assert.equal(store.settings().paused, true);
    const before = packets.filter(packet => packet.type === 'snapshot').length;
    server.closeClients(); await new Promise<void>(resolve => server.close(() => resolve())); monitor.close();
    monitor = new Monitor(cfg, store);
    event(store, 'New event after restart');
    server = await serveControl(path, request => handleControl(store, request), monitor);
    await waitFor(() => packets.filter(packet => packet.type === 'snapshot').length > before, 'restart snapshot');
    assert.ok(JSON.stringify(packets.at(-2)).includes('New event after restart') || JSON.stringify(packets).includes('New event after restart'));
    stop();
    assert.equal((await callControl(path, { args: ['status'] }) as { paused: boolean }).paused, true);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM settings WHERE key='daemon'").get()!.n, 0);
  } finally { stop(); monitor.close(); server.closeClients(); await new Promise<void>(resolve => server.close(() => resolve())); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('slow socket viewers are disconnected without failing committed perception', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-slow-display-')); const path = join(dir, 'control.sock');
  const store = new Store(':memory:'); const monitor = new Monitor(config(), store);
  const server = await serveControl(path, request => handleControl(store, request), monitor);
  const viewer = createConnection(controlEndpoint(path)); viewer.on('error', () => {});
  try {
    await once(viewer, 'connect');
    viewer.write(JSON.stringify({ args: ['subscribe'] }) + '\n');
    await once(viewer, 'data'); viewer.pause();
    for (let index = 0; index < 150; index++) event(store, `${index}:` + 'big'.repeat(10000));
    monitor.flush();
    assert.equal(store.pending(), 150);
    assert.ok(Buffer.byteLength(JSON.stringify(monitor.snapshot())) < 600_000);
    assert.equal((await callControl(path, { args: ['status'] }) as { pendingEvents: number }).pendingEvents, 150);
    let connections = 1;
    for (let attempt = 0; connections > 0 && attempt < 50; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      connections = await new Promise<number>((resolve, reject) => server.getConnections((error, count) => error ? reject(error) : resolve(count)));
    }
    assert.equal(connections, 0);
  } finally { viewer.destroy(); monitor.close(); server.closeClients(); await new Promise<void>(resolve => server.close(() => resolve())); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('logs --follow emits valid live UTF-8 NDJSON and stopping the viewer leaves the daemon alive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-follow-cli-')); const path = join(dir, 'control.sock');
  const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  raw.socket = path; raw.database = join(dir, 'must-not-create.sqlite');
  writeFileSync(join(dir, raw.personaFile), 'Qiuyue'); writeFileSync(join(dir, 'config.json'), JSON.stringify(raw));
  const store = new Store(':memory:'); const monitor = new Monitor(config(), store);
  const server = await serveControl(path, request => handleControl(store, request), monitor,
    { configPath: join(dir, 'config.json'), database: raw.database });
  // A status probe may connect first. Charge the entire ownership handshake to
  // the socket that actually subscribes, starting when the server accepted it.
  const subscription = deferred<{ acceptedAt: number; identified: boolean }>();
  let subscriptionCount = 0;
  server.on('connection', socket => {
    const acceptedAt = performance.now();
    let identified = false;
    let pending = '';
    socket.on('data', chunk => {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop()!;
      for (const line of lines) {
        const request: ControlRequest = JSON.parse(line);
        if (request.args[0] === 'status' && request.identify === true) identified = true;
        if (request.args[0] === 'subscribe') {
          subscriptionCount++;
          subscription.resolve({ acceptedAt, identified });
        }
      }
    });
  });
  // Windows terminates the process directly instead of delivering a JS SIGINT.
  const observer = process.platform === 'win32' ? [] : ['--import', new URL('./fixtures/observe-follow-stop.mjs', import.meta.url).href];
  const child = spawn(process.execPath, [
    '--import', 'tsx', ...observer, fileURLToPath(new URL('../src/cli.ts', import.meta.url)),
    'logs', '--follow', '--config', join(dir, 'config.json'),
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  let output = ''; let errors = ''; child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { errors += chunk; });
  let offset = 0;
  const waitForPacket = (match: (packet: DisplayPacket) => boolean, label: string, ms?: number) => waitFor(() => {
    assert.ok(child.exitCode === null && child.signalCode === null, `CLI exited while waiting for ${label}: ${errors}`);
    for (let end; (end = output.indexOf('\n', offset)) !== -1;) {
      const packet = JSON.parse(output.slice(offset, end));
      offset = end + 1;
      if (match(packet)) return true;
    }
    return false;
  }, label, ms);
  const publishAndRead = (text: string) => {
    const record = event(store, text);
    monitor.flush();
    return waitForPacket(packet => packet.type === 'event' && packet.change.type === 'item'
      && packet.change.item.id === record.id && packet.change.item.text === text, 'CLI live record');
  };
  try {
    const viewer = await Promise.race([
      subscription.promise,
      exited.then(() => undefined),
      once(AbortSignal.timeout(15_000), 'abort').then(() => undefined),
    ]);
    assert.ok(viewer, `CLI failed to subscribe during startup: ${errors}`);
    assert.ok(viewer.identified, 'CLI must verify ownership on the subscription connection');
    const remaining = 2500 - (performance.now() - viewer.acceptedAt);
    assert.ok(remaining > 0, 'Timed out waiting for CLI handshake');
    await waitForPacket(packet => packet.type === 'ready', 'CLI handshake', remaining);
    await publishAndRead('CLI 实时中文消息');
    // Only publish this after the first complete event reached stdout.
    await publishAndRead('CLI 后续中文消息');
    assert.ok(child.kill('SIGINT'), 'CLI must still be following when the viewer stops it');
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'CLI shutdown');
    const [code, signal] = await exited;
    await closed;
    if (process.platform === 'win32') {
      assert.equal(signal, 'SIGINT', 'Windows must report the requested viewer termination');
    } else {
      assert.equal(code, 0);
      assert.match(errors, /^follow: drained after SIGINT$/m);
    }
    const packets = output.trim().split('\n').map(line => JSON.parse(line));
    assert.ok(packets.some(packet => packet.type === 'snapshot'));
    assert.ok(packets.some(packet => packet.type === 'ready'));
    assert.ok(packets.some(packet => packet.type === 'event'));
    assert.equal(subscriptionCount, 1, 'Both events must arrive on the original subscription');
    assert.equal(existsSync(raw.database), false);
    assert.equal((await callControl(path, { args: ['status'] }) as { pendingEvents: number }).pendingEvents, 2);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    monitor.close(); server.closeClients(); await new Promise<void>(resolve => server.close(() => resolve()));
    store.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('forgetting while a model response is in flight prevents old content returning to the display', async () => {
  const cfg = config(); const store = new Store(':memory:'); const monitor = new Monitor(cfg, store);
  const faux = fauxProvider(); const models = createModels(); models.setProvider(faux.provider);
  const entered = deferred(); const release = deferred(); let brain: PiBrain;
  const tools = createTools(cfg, store, { execute: async () => ({}) }, () => brain.thought);
  brain = new PiBrain(cfg, store, tools, { model: faux.getModel(), stream: models.streamSimple.bind(models) }, monitor);
  const source = event(store, 'erase-in-flight');
  faux.setResponses([async () => { entered.resolve(); await release.promise; return answer('erase-in-flight'); }]);
  const running = brain.run(store.claim(10)!);
  try {
    await entered.promise;
    const cursor = monitor.snapshot().cursor;
    legacyV04(store).forget(source.id);
    release.resolve(); await assert.rejects(running);
    const after: DisplayPacket[] = []; monitor.subscribe(cursor, packet => after.push(packet))();
    assert.ok(!JSON.stringify(after).includes('erase-in-flight'));
    assert.ok(!JSON.stringify(monitor.snapshot()).includes('erase-in-flight'));
  } finally { release.resolve(); await running.catch(() => {}); monitor.close(); store.close(); }
});

test('display subscription failures preserve the endpoint error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-refused-viewer-')); const path = join(dir, 'control.sock');
  const server = createServer(socket => socket.once('data', () => socket.end(JSON.stringify({ ok: false, error: 'Unknown command. Use help to view management commands.' }) + '\n')));
  server.listen(controlEndpoint(path)); await once(server, 'listening');
  let message = '';
  const stop = followDisplay(path, () => {}, (_connected, text) => { message = text; }, 1000);
  try { await waitFor(() => message === 'Unknown command. Use help to view management commands.', 'endpoint error'); }
  finally { stop(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); }
});

test('a replay larger than the slow-viewer limit still reaches the viewer that asked for it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-replay-')); const path = join(dir, 'control.sock');
  const cursor = { instanceId: 'test', seq: 0 };
  const replay = { subscribe(_cursor: unknown, listener: (packet: unknown) => void) { for (let n = 0; n < 4; n++) listener({ type: 'event', cursor, change: 'x'.repeat(600_000) }); listener({ type: 'ready', cursor }); return () => {}; } } as unknown as Monitor;
  const server = await serveControl(path, () => ({}), replay);
  try {
    const ready = await new Promise<boolean>(resolve => {
      const socket = createConnection(controlEndpoint(path)); let received = '';
      socket.setEncoding('utf8'); socket.on('connect', () => socket.write(JSON.stringify({ args: ['subscribe'] }) + '\n'));
      socket.on('data', chunk => { received += chunk; if (received.includes('"type":"ready"')) { socket.destroy(); resolve(true); } });
      socket.on('close', () => resolve(false)); socket.on('error', () => resolve(false));
    });
    assert.equal(ready, true);
  } finally { server.closeClients(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); }
});

test('Monitor records structured actionCount and lastRun on endRun and clears lastRun after forget', () => {
  const cfg = config(); const store = new Store(':memory:'); const monitor = new Monitor(cfg, store);
  try {
    const incoming = event(store, 'quiet-hello');
    const obs = { batchId: 'b1', at: Date.now(), events: [incoming] };
    monitor.startRun('r-silent', obs);
    monitor.endRun('done');

    const snap = monitor.snapshot();
    const runItem = snap.items.find(item => item.id === 'run:r-silent');
    assert.equal(runItem?.state, 'done');
    assert.equal(runItem?.actionCount, 0);
    assert.equal(snap.status.lastRun?.id, 'r-silent');
    assert.equal(snap.status.lastRun?.state, 'done');
    assert.equal(snap.status.lastRun?.actionCount, 0);
    assert.deepEqual(snap.status.lastRun?.eventIds, [incoming.id]);

    // ADR-0003: forgetting must also clear cached lastRun metadata.
    legacyV04(store).forget(incoming.id);
    assert.equal(monitor.snapshot().status.lastRun, undefined);
  } finally { monitor.close(); store.close(); }
});

test('live chat events retain the sender receipt and link thought errors to the failed run', () => {
  const store = new Store(':memory:');
  const monitor = new Monitor(config(), store);
  try {
    const message = store.receive({
      key: 'msg:m1', kind: 'message', at: Date.now(), text: 'hello', payload: {},
      source: {
        platform: 'local', accountId: 'default', instance: 'local_main', conversation: 'local:default:private:main',
        conversationType: 'private', actor: 'local:user:owner', messageId: 'm1', own: false, addressed: true, attention: 'normal',
      },
    })!;
    assert.equal(monitor.snapshot().items.find(item => item.id === message.id)?.messageId, 'm1');
    monitor.startRun('r1', { batchId: 'b1', events: [message] });
    monitor.endRun('error');
    store.log('thought_error', { message: 'rate limit' });
    assert.equal(monitor.snapshot().items.find(item => item.title === 'thought_error')?.runId, 'r1');
  } finally { monitor.close(); store.close(); }
});
