import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { fauxAssistantMessage as answer, fauxToolCall as call, normalizeContext } from '@earendil-works/pi-ai';
import { ActionNotDispatchedError, NativeApiError, defineApp } from '../../src/app-sdk.js';
import { PiBrain } from '../../src/brain.js';
import { runCli } from '../../src/cli.js';
import { controlSocketProblem, loadConfig } from '../../src/config.js';
import { serveControl } from '../../src/control.js';
import { createModelBackend, type ModelConfig } from '../../src/model.js';
import { Store } from '../../src/store.js';
import { loadUiLanguage } from '../../src/ui-language.js';
import { forReview } from '../../src/tools.js';
import { classifyError } from '../../src/webui/diagnostics.js';
import { OperatorFiles } from '../../src/webui/files.js';
import { config, createTools, deferred, event, fixture, chatEvent, textMsg } from '../helpers/runtime.js';
import { TestWebUi } from '../helpers/webui-server.js';

const parameters = { type: 'object', properties: {} };
const never = () => new Promise<never>(() => {});

test('cancelling a read stops waiting even when the App ignores the signal', { timeout: 3000 }, async () => {
  const f = fixture(undefined, undefined, undefined, () => [defineApp({
    id: 'slow', apiVersion: 3,
    setup(ctx) {
      ctx.tool({ name: 'slow_read', description: 'Read', parameters, readOnly: true, execute: never });
    },
  })]);
  try {
    f.brain.thought.lifeOnly = false;
    for (const deadline of [60_000, null]) {
      f.cfg.limits.toolTimeoutMs = deadline;
      const parent = new AbortController();
      const work = f.tools.current().find(tool => tool.name === 'slow_read')!.execute('read', {}, parent.signal);
      await tick();
      parent.abort(new Error('Stop reading'));
      await assert.rejects(work, /Stop reading/);
    }
    assert.equal(f.store.actions().length, 0);
  } finally { await f.plugins.stop(); f.store.close(); }
});

test('a stalled read-only app tool times out and the same thought continues', { timeout: 3000 }, async () => {
  let signal: AbortSignal | undefined;
  const f = fixture(undefined, undefined, undefined, () => [defineApp({
    id: 'slow', apiVersion: 3,
    setup(ctx) {
      ctx.tool({ name: 'slow_read', description: 'Look up a note', parameters, readOnly: true,
        execute: (_, request) => { signal = request.signal; return never(); } });
    },
  })]);
  try {
    assert.equal(f.cfg.limits.runTimeoutMs, null);
    f.cfg.limits.toolTimeoutMs = 40;
    event(f.store);
    f.faux.setResponses([
      answer(call('slow_read', {})),
      context => {
        const result = context.messages.find(m => m.role === 'toolResult');
        assert.ok(result?.isError);
        assert.match(JSON.stringify(result.content), /timed out.*40 ms/i);
        return answer('Done');
      },
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(signal?.aborted, true);
    assert.equal(f.store.dailyCalls(), 2);
    assert.equal(f.store.hourlyActions(), 0);
  } finally { await f.plugins.stop(); f.store.close(); }
});

for (const name of ['deliver', 'custom_send', 'secondary_send', 'peer_send', 'prepared_send', 'capability_send']) {
  test(`${name} times out with one unknown receipt, deduplicates, and accepts a late confirmation`, { timeout: 3000 }, async () => {
    let sent = 0, signal: AbortSignal | undefined;
    const confirmation = deferred<string>();
    const send = (s: AbortSignal) => { signal = s; sent++; return confirmation.promise; };
    const f = fixture(undefined, undefined, undefined, () => [defineApp({
      id: 'sender', apiVersion: 3, provides: ['messaging.sendText'],
      setup(ctx) {
        ctx.catalog({ version: '1', actions: [{ name: 'deliver', readOnly: false, inputSchema: parameters }],
          execute: (_, _args, s) => send(s) });
        ctx.capability!('messaging.sendText', { execute: (_, req) => req.dispatch('deliver', {}) });
      },
    }), defineApp({
      id: 'caller', apiVersion: 3,
      setup(ctx) {
        const tool = { description: 'Send', parameters };
        ctx.tool({ ...tool, name: 'custom_send', execute: (_, req) => req.action('custom', {}, send) });
        ctx.tool({ ...tool, name: 'secondary_send', execute: () => ctx.recordAction('secondary', {}, send) });
        ctx.tool({ ...tool, name: 'peer_send', execute: (_, req) => req.apps.action('sender', 'deliver', {}) });
        ctx.tool({ ...tool, name: 'prepared_send', execute: (_, req) =>
          req.apps.perform('post', {}, dispatch => dispatch('sender', 'deliver', {})) });
        ctx.tool({ ...tool, name: 'capability_send', execute: (_, req) =>
          req.apps.invokeCapability!('sender', 'messaging.sendText', {}) });
      },
    })]);
    try {
      f.cfg.limits.toolTimeoutMs = 40;
      f.brain.thought.lifeOnly = false;
      const tool = f.tools.current().find(item => item.name === name)!;
      const first = await tool.execute('first', {});
      const receipt = JSON.parse((first.content[0] as { text: string }).text);
      assert.equal(receipt.outcome.status, 'unknown');
      assert.match(receipt.outcome.result.message, /timed out.*40 ms.*verify/i);
      assert.equal(signal?.aborted, true);
      const retry = await tool.execute('retry', {});
      const reused = JSON.parse((retry.content[0] as { text: string }).text);
      assert.equal(reused.reused, true);
      assert.deepEqual(reused.outcome, receipt.outcome);
      assert.equal(sent, 1);
      assert.deepEqual(f.store.actions().map(a => a.status), ['unknown']);
      confirmation.resolve('delivered');
      await tick();
      assert.deepEqual(f.store.actions().map(a => [a.id, a.status, a.result]), [[receipt.outcome.id, 'success', 'delivered']]);
    } finally { await f.plugins.stop(); f.store.close(); }
  });
}

for (const stop of ['cancelThought', 'preemption']) {
  test(`a detached action still records connection reset after ${stop} in the next turn`, { timeout: 3000 }, async () => {
    const deciding = deferred(), fail = deferred();
    let action!: Promise<unknown>, dispatchSignal!: AbortSignal;
    const f = fixture(undefined, undefined, undefined, () => [defineApp({
      id: 'queue', apiVersion: 3,
      setup(ctx) {
        ctx.tool({ name: 'queue_post', parameters, description: 'Post in the background', execute() {
          action = ctx.recordAction('post', {}, async signal => {
            dispatchSignal = signal;
            await fail.promise;
            throw new Error('connection reset');
          });
          return 'queued';
        } });
      },
    })]);
    const message = (text: string) => f.store.receive(chatEvent({
      key: crypto.randomUUID(), kind: 'message', at: Date.now(), text, actorId: 7,
      payload: { message_type: 'private', message: textMsg(text) },
    }, f.store));
    try {
      f.faux.setResponses([
        answer(call('queue_post', {})),
        async (_context, options) => {
          deciding.resolve();
          await new Promise(resolve => options?.signal?.addEventListener('abort', resolve, { once: true }));
          return answer('', { stopReason: 'aborted' });
        },
      ]);
      message('Start');
      const run = f.brain.run(f.store.claim(10)!);
      await deciding.promise;
      assert.equal(dispatchSignal.aborted, false);
      if (stop === 'cancelThought') {
        f.brain.cancelThought();
        await assert.rejects(run, /abort/i);
      } else {
        message('Wait');
        assert.equal(await f.brain.steer(f.store.claim(10)!), false);
        await run;
        assert.ok(f.store.logs().some(entry => entry.kind === 'thought_preempted'));
      }
      assert.equal(dispatchSignal.aborted, true);
      fail.resolve();
      await action;
      assert.deepEqual(f.store.actions().map(a => [a.status, a.result]), [['unknown', { message: 'connection reset' }]]);
    } finally { fail.resolve(); await f.plugins.stop(); f.store.close(); }
  });
}

function sendingTool(dispatch: (signal: AbortSignal) => Promise<unknown>) {
  const f = fixture(undefined, undefined, undefined, () => [defineApp({
    id: 'sender', apiVersion: 3,
    setup(ctx) {
      ctx.tool({ name: 'post', parameters, description: 'Send a post', execute: (_, request) => request.action('send', {}, dispatch) });
    },
  })]);
  f.brain.thought.lifeOnly = false;
  return { ...f, tool: f.tools.current().find(item => item.name === 'post')! };
}

for (const stop of ['operator stop', 'tool timeout']) {
  test(`an App confirming it never sent on ${stop} records a definite failure`, { timeout: 3000 }, async () => {
    const entered = deferred();
    const f = sendingTool(signal => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new ActionNotDispatchedError('Not sent.')), { once: true });
      entered.resolve();
    }));
    try {
      if (stop === 'operator stop') {
        event(f.store);
        f.faux.setResponses([answer(call('post', {}))]);
        const run = f.brain.run(f.store.claim(10)!);
        await entered.promise;
        f.brain.cancelThought();
        await assert.rejects(run, /abort/i);
      } else {
        f.cfg.limits.toolTimeoutMs = 40;
        const result = await f.tool.execute('timed', {});
        assert.deepEqual(result.details, { outcome: 'failed' });
      }
      await tick();
      assert.deepEqual(f.store.actions().map(a => [a.status, a.result]), [['failed', { message: 'Not sent.' }]]);
    } finally { await f.plugins.stop(); f.store.close(); }
  });
}

for (const late of ['unknown', 'rejected', 'audited']) {
  test(`a late ${late} result respects the existing timeout receipt and operator resolution`, async () => {
    const release = deferred();
    const f = sendingTool(async () => {
      await release.promise;
      if (late === 'unknown') throw new Error('connection reset');
      throw new NativeApiError({ reason: 'refused' }, 'Rejected', 'failed');
    });
    try {
      f.cfg.limits.toolTimeoutMs = 40;
      await f.tool.execute('timed', {});
      const [action] = f.store.actions();
      assert.ok(action && action.status === 'unknown');
      if (late === 'audited') {
        f.store.resolveUnknownAction({ actionId: action.id, status: 'success', reasonCode: 'confirmed_remote_effect',
          evidence: 'Synthetic delivery log', operator: 'cli' });
      }
      const before = f.store.actionById(action.id);
      release.resolve();
      await tick();
      const after = f.store.actionById(action.id);
      if (late === 'rejected') assert.deepEqual([after?.status, after?.result], ['failed', { reason: 'refused' }]);
      else assert.deepEqual(after, before);
    } finally { release.resolve(); await f.plugins.stop(); f.store.close(); }
  });
}

test('a tool ignoring the operator stop remains bounded by its original deadline', { timeout: 3000 }, async () => {
  const entered = deferred();
  let signal!: AbortSignal;
  const f = sendingTool(s => { signal = s; entered.resolve(); return never(); });
  try {
    f.cfg.limits.toolTimeoutMs = 80;
    const parent = new AbortController();
    const start = performance.now();
    const work = f.tool.execute('stuck', {}, parent.signal);
    await entered.promise;
    parent.abort();
    assert.equal(signal.aborted, true);
    const result = await work;
    assert.ok(performance.now() - start >= 79);
    assert.match(JSON.stringify(result), /timed out after 80 ms/i);
    assert.deepEqual(f.store.actions().map(a => a.status), ['unknown']);
  } finally { await f.plugins.stop(); f.store.close(); }
});

test('a slow custom peer query ends preparation without dispatch and cannot send later', { timeout: 3000 }, async () => {
  let sent = 0, signal: AbortSignal | undefined;
  const release = deferred();
  const f = fixture(undefined, undefined, undefined, () => [defineApp({
    id: 'peer', apiVersion: 3,
    setup(ctx) {
      ctx.tool({ name: 'lookup', description: 'Read', parameters, readOnly: true,
        execute: (_, req) => { signal = req.signal; return release.promise; } });
      ctx.tool({ name: 'send', description: 'Send', parameters, execute: () => { sent++; } });
    },
  }), defineApp({
    id: 'prepare', apiVersion: 3,
    setup(ctx) {
      ctx.tool({ name: 'prepare_send', description: 'Send', parameters, execute: (_, req) =>
        req.apps.perform('post', {}, async dispatch => {
          try { await req.apps.query('peer', 'lookup', {}); } catch { /* attempt a late dispatch */ }
          return dispatch('peer', 'send', {});
        }) });
      ctx.tool({ name: 'no_action', description: 'Wait', parameters, execute: never });
    },
  })]);
  try {
    f.cfg.limits.toolTimeoutMs = 40;
    f.brain.thought.lifeOnly = false;
    const run = (name: string) => f.tools.current().find(t => t.name === name)!.execute('id', {});
    const first = await run('prepare_send');
    assert.match(JSON.stringify(first), /No external action was dispatched/);
    assert.equal(signal?.aborted, true);
    release.resolve();
    await tick();
    await assert.rejects(run('no_action'), /No external action was dispatched/);
    assert.equal(sent, 0);
    assert.deepEqual(f.store.actions().map(a => a.status), ['failed']);
  } finally { await f.plugins.stop(); f.store.close(); }
});

test('null lets a slow app call finish, and a late read cannot append an experience after timeout', async () => {
  const f = fixture(undefined, undefined, undefined, () => [defineApp({
    id: 'notes', apiVersion: 3,
    setup(ctx) {
      ctx.tool({ name: 'read_note', parameters, description: 'Read', readOnly: true, async execute(_, request) {
        await delay(80);
        return request.record('note', 'finished');
      } });
    },
  })]);
  try {
    f.brain.thought.lifeOnly = false;
    const tool = f.tools.current().find(item => item.name === 'read_note')!;
    f.cfg.limits.toolTimeoutMs = 30;
    await assert.rejects(tool.execute('timed', {}), /timed out/);
    f.cfg.limits.toolTimeoutMs = null;
    const result = await tool.execute('unlimited', {});
    assert.match(JSON.stringify(result), /finished/);
    assert.equal(f.store.recent(10).filter(item => item.kind === 'app:notes:note').length, 1);
  } finally { await f.plugins.stop(); f.store.close(); }
});

function profile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wait-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  const path = join(dir, 'config.json');
  writeFileSync(join(dir, raw.personaFile), 'Test');
  const save = () => writeFileSync(path, JSON.stringify(raw));
  return { dir, raw, path, save };
}

test('older configs inherit both timeouts, null disables them, and invalid values name the field', t => {
  const { path, raw, save } = profile(t);
  delete raw.limits.modelIdleTimeoutMs;
  delete raw.limits.toolTimeoutMs;
  save();
  const { limits } = loadConfig(path);
  assert.equal(limits.modelIdleTimeoutMs, 120_000);
  assert.equal(limits.toolTimeoutMs, 300_000);
  for (const key of ['modelIdleTimeoutMs', 'toolTimeoutMs'] as const) {
    for (const value of [0, -1, 1.2, '120', false]) {
      raw.limits[key] = value;
      save();
      assert.throws(() => loadConfig(path), new RegExp(`${key} must be a positive integer or null`));
    }
    raw.limits[key] = null;
    save();
    assert.equal(loadConfig(path).limits[key], null);
  }
});

test('validate, run and the management page agree on UTF-8 socket paths and Linux accepts 107 bytes',
  { skip: process.platform !== 'linux' }, async t => {
    const { dir, path, raw, save } = profile(t);
    const files = new OperatorFiles(path);
    const valid = '路' + 'x'.repeat(107 - Buffer.byteLength(dir + '/路'));
    raw.socket = valid;
    save();
    const socket = loadConfig(path).socket;
    assert.equal(Buffer.byteLength(socket), 107);
    assert.equal(files.runtimePaths().socket, socket);
    await using server = await serveControl(socket, () => ({}));
    assert.equal(server.address(), socket);
    raw.socket += 'x';
    const mask = process.umask();
    t.after(() => { process.umask(mask); loadUiLanguage(join(dir, 'missing')); });
    for (const lang of ['en', 'zh']) {
      raw.uiLanguage = lang;
      save();
      let message = '';
      for (const command of ['validate', 'run']) {
        await assert.rejects(runCli([command, '--config', path]), (error: Error) => {
          message ||= error.message;
          assert.equal(error.message, message);
          assert.ok(message.includes(socket + 'x'));
          assert.match(message, lang === 'en' ? /shorter "socket"/ : /socket.*更短/);
          return true;
        });
      }
      assert.throws(() => files.check(raw), { message });
      assert.equal(files.runtimePaths().socket, socket + 'x');
      assert.equal(files.check({ ...raw, socket: valid }).socket, socket);
    }
    assert.equal(controlSocketProblem('x'.repeat(103), 'darwin'), undefined);
    assert.ok(controlSocketProblem('x'.repeat(104), 'darwin'));
    assert.equal(controlSocketProblem('x'.repeat(512), 'win32'), undefined);
  });

const context = normalizeContext({ messages: [{ role: 'user', content: 'hello', timestamp: 1 }] });
const streamHeaders = { 'content-type': 'text/event-stream' };
const chunk = (text: string, finish = false) => 'data: ' + JSON.stringify({
  id: 'test', object: 'chat.completion.chunk', model: 'test',
  choices: [{ index: 0, delta: { content: text }, finish_reason: finish ? 'stop' : null }],
}) + '\n\n';
const done = chunk('done', true) + 'data: [DONE]\n\n';

test('a local model gets one idle interval before data and between chunks, including retry backoff', { timeout: 10000 }, async t => {
  const ms = 220;
  let requests = 0, closed = 0;
  const server = createServer(async (req, res) => {
    req.resume();
    requests++;
    res.on('close', () => closed++);
    if (req.url === '/silent/chat/completions') return;
    if (req.url === '/retry/chat/completions') {
      res.writeHead(503, { 'retry-after': '2', 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(200, streamHeaders);
    if (req.url === '/stalled/chat/completions') { res.write(chunk('start')); return; }
    if (req.url === '/slow/chat/completions') {
      // No parsed token for longer than the limit. Even an incomplete SSE frame is incoming data.
      for (const part of ['da', 'ta', ': ', '{"choices":', '[]}\n\n']) {
        res.write(part);
        await delay(70);
      }
    }
    if (req.url === '/disabled/chat/completions') await delay(ms + 100);
    res.end(done);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await server[Symbol.asyncDispose](); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const run = async (path: string, modelIdleTimeoutMs: number | null = ms) => {
    const { model, stream } = createModelBackend({
      provider: 'local', api: 'openai-completions', apiKeyEnv: 'LOCAL', id: 'test', maxRetries: 3,
      baseUrl: `http://127.0.0.1:${address.port}/${path}`, input: ['text', 'image'], contextWindow: 131072, maxTokens: 8192,
    }, () => 'synthetic', { modelIdleTimeoutMs });
    const start = performance.now();
    const reply = await stream(model, context, { signal: AbortSignal.timeout(4000) }).result();
    return { reply, time: performance.now() - start };
  };
  assert.equal((await run('warmup', null)).reply.stopReason, 'stop');
  for (const path of ['stalled', 'silent', 'retry']) {
    const before = requests;
    const { reply, time } = await run(path);
    assert.equal(reply.stopReason, 'error');
    assert.match(reply.errorMessage!, /model stopped sending data.*220 ms/i);
    assert.equal(classifyError(reply.errorMessage), 'network');
    assert.deepEqual(reply.content, []);
    assert.ok(time >= ms - 5 && time < 2 * ms, `${path} took ${time} ms`);
    assert.equal(requests - before, 1);
  }
  for (const path of ['slow', 'disabled']) {
    const { reply, time } = await run(path, path === 'disabled' ? null : ms);
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    assert.ok(time > ms);
    assert.match(JSON.stringify(reply.content), /done/);
  }
  assert.equal(closed, requests);
});

test('main, review and compaction use the configured idle timeout without retrying a stall', { timeout: 8000 }, async t => {
  const cfg = config();
  const model: ModelConfig = {
    provider: 'test', api: 'openai-completions', apiKeyEnv: 'TEST', id: 'main', maxRetries: 3,
    baseUrl: 'https://example.invalid/v1', input: ['text', 'image'], contextWindow: 131072, maxTokens: 8192,
  };
  cfg.model = model;
  cfg.review = { model: { ...model, id: 'review' } };
  cfg.limits.modelIdleTimeoutMs = 160;
  cfg.limits.contextTokens = 64000;
  Object.assign(cfg.compaction, { contextTokens: 131072, keepRecentTokens: 1500, retries: 3,
    summaryMaxTokens: 512, model: { ...model, id: 'summary' } });
  const store = new Store(':memory:');
  t.after(() => store.close());
  let stall = false;
  const stalled: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (!stall) return new Response(done, { headers: streamHeaders });
    stalled.push(JSON.parse(String(init.body)).model);
    // Ignore cancellation to exercise the thought boundary independently of transport cooperation.
    return never();
  });
  const social = { execute: async () => assert.fail('unexpected action') };
  let main!: PiBrain, review!: PiBrain;
  main = new PiBrain(cfg, store, createTools(cfg, store, social, () => main.thought), undefined, undefined, undefined, () => 'test');
  review = new PiBrain(cfg, store, forReview(createTools(cfg, store, social, () => review.thought)), undefined, undefined, undefined, () => 'test', 'review');
  for (let index = 0; index < 5; index++) {
    event(store, 'Context ' + index + ' word'.repeat(2000));
    await main.run(store.claim(20)!);
  }
  stall = true;
  event(store);
  const observation = store.claim(20)!;
  const idle = /model stopped sending data.*160 ms/i;
  await assert.rejects(main.run(observation), idle);
  await assert.rejects(review.review(observation), idle);
  cfg.compaction.idleRatio = .001;
  await assert.rejects(main.consolidate(), idle);
  assert.deepEqual(stalled, ['main', 'review', 'summary']);
});

test('the management page opens an overlong socket configuration and can save a shorter one',
  { skip: process.platform === 'win32' }, async t => {
    const { path, raw, save } = profile(t);
    raw.socket = 'x'.repeat(112);
    save();
    const ui = new TestWebUi(path, 'synthetic', TestWebUi.paths(path));
    const server = await ui.listen('127.0.0.1', 0);
    try {
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const url = `http://127.0.0.1:${address.port}/api/config`;
      const headers = { authorization: 'Bearer synthetic', 'content-type': 'application/json' };
      const broken = await (await fetch(url, { headers })).json() as { hash: string; error: string };
      assert.match(broken.error, /shorter "socket"/);
      const check = await fetch(url + '/check', { method: 'POST', headers, body: JSON.stringify({ raw }) });
      assert.deepEqual(await check.json(), { valid: false, error: broken.error });
      raw.socket = 'short.sock';
      const saveConfig = () => fetch(url, { method: 'PUT', headers, body: JSON.stringify({ hash: broken.hash, raw }) });
      const store = new Store(ui.paths.database);
      const release = store.acquireDaemon();
      try { assert.equal((await saveConfig()).status, 409); }
      finally { release(); store.close(); }
      const repair = await saveConfig();
      assert.equal(repair.status, 200, await repair.text());
      assert.ok(loadConfig(path).socket.endsWith('/short.sock'));
    } finally { await ui.closeServer(server); }
  });
