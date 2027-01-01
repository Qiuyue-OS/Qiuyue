import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Type } from 'typebox';
import { config, makeTestAppInstance, chatEvent } from '../helpers/runtime.js';
import { Store } from '../../src/store.js';
import { defineApp } from '../../src/app-sdk.js';
import { AppHost, createAppInstance } from '../../src/app-host.js';
import { AppRegistry } from '../../src/app-registry.js';
import { AppManager } from '../../src/app-manager.js';
import { loadExternalAppModule } from '../../src/app-loader.js';
import { compactCatalogSchema } from '../../src/app-native.js';
import { MOCK_QQ_CATALOG, MOCK_QQ_MANIFEST, createMockQqApp } from '../helpers/mock-qq-app.js';
import { ActionNotDispatchedError, definitelyFailed, isActionNotDispatched, isNativeApiError, NativeApiError, nativeErrorResult } from '../../src/platform.js';
import { telegramCatalog, response, bind, makeTelegramInstance } from '../../packages/telegram/test/fixture.js';

test('catalog compaction preserves literal fields and removes only schema prose', () => {
  const input = Type.Object({ title: Type.String({ description: 'title prose' }), description: Type.String(), choice: { const: { title: 'literal', description: 'data' } } as any });
  const compact = compactCatalogSchema(input);
  assert.ok(compact.properties.title); assert.ok(compact.properties.description);
  assert.equal(compact.properties.title.description, undefined);
  assert.deepEqual(compact.properties.choice.const, { title: 'literal', description: 'data' });
});

test('one host exposes every QQ mock and Telegram operation and routes each account without parameter loss', async () => {
  const sent: { action: string; params: Record<string, unknown> }[] = [];
  class MockQqApiError extends NativeApiError {
    override definitelyFailed(): boolean { return true; }
  }
  const calls: { operation: string; args: any }[] = [];
  const tgFetcher = (async (url: string, init?: RequestInit) => {
    const operation = String(url).split('/').at(-1)!; const args = JSON.parse(String(init?.body)); calls.push({ operation, args });
    return response(operation === 'getMe' ? { id: 900, username: 'example_bot' } : operation === 'getWebhookInfo' ? { url: '' } : { message_id: 56, chat: { id: -100123, type: 'channel' }, extra: { preserved: true } });
  }) as typeof fetch;

  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-dual-host-'));
  const store = new Store(':memory:');
  const host = new AppHost();
  const qqInstance = await createAppInstance({
    definition: createMockQqApp({
      social: {
        execute: async (action, params) => {
          sent.push({ action, params });
          if (action === 'set_diy_online_status') {
            throw new MockQqApiError({ status: 'failed', retcode: 100, wording: 'set status fail', data: null }, 'set status fail');
          }
          return { message_id: -24, extra: { preserved: true } };
        },
      },
    }),
    instanceId: 'qq_main',
    account: { platform: 'qq', accountId: '900' },
    settings: { ...(MOCK_QQ_MANIFEST.defaults as Record<string, unknown>), groups: [] },
    permissions: { allow: '*', deny: [] },
    directory: dir,
    dataDirectory: join(dir, 'qq_main'),
    store,
    credential: () => undefined,
    host,
  });
  const tgBuilt = await makeTelegramInstance(store, host, tgFetcher, { dataDir: dir, token: '900:dummy_test_token' });
  host.install([qqInstance, tgBuilt.instance]);
  try {
    const h = bind(store, host); await host.start();
    for (const action of MOCK_QQ_CATALOG.actions) assert.ok(h.tools.some(tool => tool.name === `qq_main__${action.name}`), action.name);
    for (const action of telegramCatalog.actions) assert.ok(h.tools.some(tool => tool.name === `tg_main__${action.name}`), action.name);
    const qqArgs = { group_id: 100, message: [{ type: 'text', data: { text: 'qq' } }], auto_escape: false };
    const qqRes = await h.run('qq_main__send_group_msg', qqArgs);
    assert.equal(qqRes.outcome.status, 'success');
    assert.equal(qqRes.outcome.result.message_id, -24);
    assert.deepEqual(sent.find(item => item.action === 'send_group_msg')?.params, qqArgs);
    const args = { chat_id: '@example_channel', text: 'telegram', reply_parameters: { message_id: 12, quote: 'nested' }, disable_notification: true };
    const result = await h.run('tg_main__sendMessage', args);
    assert.equal(result.outcome.status, 'success'); assert.deepEqual(result.outcome.result.extra, { preserved: true });
    assert.deepEqual(calls.find(call => call.operation === 'sendMessage')!.args, args);
    assert.equal(store.actionById(result.outcome.id)!.conversation, 'telegram:900:channel:-100123');
    assert.ok(store.actions().some(action => action.kind === 'qq_main__send_group_msg' && action.conversation === 'qq:900:group:100'));
    const statusRes = await h.run('qq_main__set_diy_online_status', { face_id: 21, wording: 'Listening to music' });
    assert.equal(statusRes.outcome.status, 'failed');
    assert.equal(statusRes.outcome.result.retcode, 100);
    assert.equal(store.actions().find(action => action.kind === 'qq_main__set_diy_online_status')?.status, 'failed');
  } finally {
    await host.stop(); store.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('binding a canonical chat account preserves records and separates another account', () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('chat_main', { platform: 'chat', accountId: String(900) });
  const event = store.receive(chatEvent({ key: 'old', kind: 'message', at: 123, groupId: 100, actorId: 7, text: 'legacy', payload: { message_id: 1, message: [{ type: 'text', data: { text: 'legacy' } }] } }, store))!;
  const memory = store.writeMemory({ kind: 'impression', scope: 'person:chat:user:7', title: 'Friend', content: 'Likes music', importance: 5, sources: [event.id] }, false);
  const action = store.beginAction('old-action', 'chat_main__send_message', { group_id: 100, message: 'hello' }, [event.id], [], null, 'chat:900:group:100').action;
  store.finishAction(action.id, 'success', { message_id: 2 }); store.setSetting('reviewMarks', { 'chat:900:group:100': 100 });
  try {
    store.bindPlatformAccount('chat_main', { platform: 'chat', accountId: '900' });
    assert.deepEqual(store.event(event.id)!.payload, event.payload);
    assert.equal(store.event(event.id)!.source!.conversation, 'chat:900:group:100');
    const migrated = store.development(['person:chat:user:7'])[0]!; assert.equal(migrated.id, memory.id); assert.deepEqual(migrated.sources, [event.id]);
    assert.equal(store.actionById(action.id)!.conversation, 'chat:900:group:100');
    assert.equal(store.setting<any>('reviewMarks')['chat:900:group:100'], 100);
    store.bindPlatformAccount('chat_main', { platform: 'chat', accountId: '900' });
    assert.throws(() => store.bindPlatformAccount('chat_main', { platform: 'chat', accountId: '901' }), /another platform account/);
    store.bindPlatformAccount('other', { platform: 'chat', accountId: '901' });
    assert.equal(store.conversationRecord('chat:901:group:100', 0, 10).events.length, 0);
    assert.equal(store.conversationRecord('chat:900:group:100', 0, 10).events[0]!.id, event.id);
  } finally { store.close(); }
});

test('third-party apps register native catalogs through SDK v3 and obey permissions and revocation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-native-app-'));
  const store = new Store(':memory:');
  const appDir = join(dir, 'example');
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, 'app.json'), JSON.stringify({
    id: 'example',
    apiVersion: 3,
    name: 'Example',
    version: '1.0.0',
    traits: { multiInstance: true, account: { platform: 'discord', required: true } },
  }));
  writeFileSync(join(appDir, 'index.mjs'), `export default {
    id: 'example',
    apiVersion: 3,
    traits: { multiInstance: true, account: { platform: 'discord', required: true } },
    setup(ctx) {
      ctx.catalog({
        version: 'fixture-1',
        actions: [
          { name: 'sendMessage', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, readOnly: false },
          { name: 'deleteMessage', inputSchema: { type: 'object' }, readOnly: false },
        ],
        execute: async (operation, args) => ({ operation, args }),
      });
      ctx.onStart(() => {
        ctx.publish({ key: 'hello', kind: 'message', text: 'Hello', payload: { original: true }, conversation: { type: 'channel', id: '12345678901234567890' }, actor: '98765432109876543210' });
      });
      ctx.onDispose(() => { globalThis.__testAdapterStopped = (globalThis.__testAdapterStopped ?? 0) + 1; });
      ctx.tool({
        name: 'cross_platform',
        parameters: { type: 'object' },
        description: 'Send through a registered app instance',
        execute: (_args, call) => call.apps.action('discord_main', 'sendMessage', { text: 'hello' }),
      });
    },
  };`);
  const loaded = await loadExternalAppModule('example', appDir, AbortSignal.timeout(5000));
  const host = new AppHost();
  const instance = await createAppInstance({
    definition: loaded.definition,
    instanceId: 'discord_main',
    account: { platform: 'discord', accountId: '18446744073709551615' },
    settings: {},
    permissions: { allow: '*', deny: ['deleteMessage'] },
    directory: appDir,
    dataDirectory: join(dir, 'data', 'discord_main'),
    store,
    credential: () => undefined,
    host,
    onCleanup: loaded.cleanup,
  });
  host.install([instance]);
  try {
    const h = bind(store, host); await host.start();
    assert.ok(!h.tools.some(tool => tool.name === 'discord_main__deleteMessage'));
    assert.equal((await h.run('discord_main__cross_platform')).outcome.status, 'success');
    assert.ok(store.claim(10)!.events.some(event => event.source?.actor === 'discord:user:98765432109876543210'));
    await host.stop();
    assert.equal((globalThis as any).__testAdapterStopped, 1);
    delete (globalThis as any).__testAdapterStopped;
    await assert.rejects(h.run('discord_main__sendMessage', { text: 'late' }), /shutting down|stopping|stopped|unavailable/);
  } finally { await host.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('an app catalog that names its frequent operations has the others loaded on demand; one that names none defers nothing', () => {
  const store = new Store(':memory:');
  const buildHost = (frequent?: string[]) => {
    const host = new AppHost();
    host.install([makeTestAppInstance(defineApp({
      id: 'discord',
      apiVersion: 3,
      traits: { multiInstance: true, account: { platform: 'discord', required: true } },
      setup(ctx) {
        ctx.catalog({
          version: 'fixture-1',
          ...(frequent ? { frequent } : {}),
          actions: [
            { name: 'sendMessage', inputSchema: { type: 'object' }, readOnly: false },
            { name: 'getGuild', inputSchema: { type: 'object' }, readOnly: true },
          ],
          execute: async () => ({}),
        });
      },
    }), { instanceId: 'discord_main', account: { platform: 'discord', accountId: '1' }, store, host })]);
    return host;
  };
  const deferred = (host: AppHost) => bind(store, host).tools.filter(tool => (tool as { defer?: boolean }).defer).map(tool => tool.name);
  try {
    assert.deepEqual(deferred(buildHost()), []);
    assert.deepEqual(deferred(buildHost(['sendMessage'])), ['discord_main__getGuild']);
    assert.throws(() => buildHost(['sendMesage']), /must list operations/i);
  } finally { store.close(); }
});

test('messages on another platform recall the same memories and review finds canonical impressions', async () => {
  const { SemanticRecall } = await import('../../src/recall.js');
  const store = new Store(':memory:'); const cfg = config(); cfg.apps = {};
  const original = store.receive(chatEvent({ key: 'original', kind: 'message', at: Date.now(), groupId: 100, actorId: 7, text: 'music', payload: {} }, store))!;
  const memory = store.writeMemory({ kind: 'experience', title: 'Music', content: 'We talked about a song yesterday.', importance: 5, sources: [original.id] }, false);
  const recall = new SemanticRecall(cfg, store, { model: 'fixture', embed: async texts => texts.map(() => new Float32Array([1, 0])) });
  try {
    recall.start(); await recall.idle();
    const message = store.receive(chatEvent({ key: 'telegram', kind: 'message', at: Date.now(), text: 'The same song again', payload: {}, source: { platform: 'telegram', accountId: '900', instance: 'tg_main', conversation: 'telegram:900:private:7', conversationType: 'private', actor: 'telegram:user:7', own: false, addressed: true, attention: 'normal' } }, store))!;
    await recall.idle(); assert.equal(recall.recall([message])[0]!.memory.id, memory.id);
    store.writeMemory({ kind: 'impression', title: 'Friend', content: 'Enjoys the same song', importance: 5, scope: 'person:telegram:user:7', sources: [message.id] }, false);
    assert.deepEqual(store.impressionsIn([{ conversation: message.source!.conversation!, since: 0 }], 10), ['telegram:user:7']);
    const own = store.receive(chatEvent({ ...message, key: 'own', source: { ...message.source!, own: true, actor: 'telegram:user:900' } }, store))!; await recall.idle(); assert.equal(recall.queries([own]).length, 0);
  } finally { await recall.stop(); store.close(); }
});

test('a configured essential account that cannot connect stops startup, while an optional app that fails is only left out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-essential-'));
  const store = new Store(':memory:');
  try {
    const essentialDef = defineApp({
      id: 'essential-chat',
      apiVersion: 3,
      traits: { essential: true, multiInstance: true, account: { platform: 'chat', required: true } },
      setup(ctx) {
        ctx.onStart(async () => { throw new Error('Chat session closed'); });
      },
    });
    const optionalDef = defineApp({
      id: 'optional',
      apiVersion: 3,
      traits: { essential: false },
      setup(ctx) {
        ctx.onStart(async () => { throw new Error('broken startup'); });
      },
    });
    const registry = new AppRegistry({
      builtins: [
        { manifest: essentialDef, definition: () => essentialDef },
        { manifest: optionalDef, definition: () => optionalDef },
      ],
    });
    const host1 = new AppHost();
    const mgr1 = new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data1'),
        appReloadTimeoutMs: 5000,
        apps: { chat_main: { app: 'essential-chat', enabled: true, accountId: '900', tools: { allow: '*', deny: [] }, settings: {} } },
      },
      registry,
      host: host1,
      store,
    });
    await assert.rejects(mgr1.start(), /Chat session closed/);

    const host2 = new AppHost();
    const mgr2 = new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data2'),
        appReloadTimeoutMs: 5000,
        apps: { optional: { app: 'optional', enabled: true, tools: { allow: '*', deny: [] }, settings: {} } },
      },
      registry,
      host: host2,
      store,
    });
    await mgr2.start();
    assert.equal(mgr2.status().apps.find(item => item.instanceId === 'optional')?.state, 'failed');
    assert.deepEqual(host2.installed().map(item => item.instanceId), []);
    await mgr2.stop();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('bundled cross-realm native errors classify definitelyFailed and preserve response while unknown errors stay unknown (ADR-0008)', () => {
  // Simulate bundled external app classes that do not share instanceof with host src/platform.ts.
  class BundledNotDispatched extends Error {
    readonly dispatched = false;
  }
  class BundledNativeApiError extends Error {
    constructor(readonly response: unknown, message: string, private readonly outcome: 'failed' | 'unknown') { super(message); }
    definitelyFailed(): boolean { return this.outcome === 'failed'; }
  }
  class ThrowingClassifierError extends Error {
    response = { status: 500 };
    definitelyFailed(): boolean { throw new Error('broken classifier'); }
  }

  const hostNotDispatched = new ActionNotDispatchedError('invalid');
  assert.equal(hostNotDispatched.dispatched, false);
  assert.equal(isActionNotDispatched(hostNotDispatched), true);
  assert.equal(definitelyFailed(hostNotDispatched), true);

  const bundledNotDispatched = new BundledNotDispatched('missing upload');
  assert.equal(isActionNotDispatched(bundledNotDispatched), true);
  assert.equal(definitelyFailed(bundledNotDispatched), true);

  const bundled4xx = new BundledNativeApiError({ status: 403, code: 50013 }, 'Forbidden', 'failed');
  assert.equal(isNativeApiError(bundled4xx), true);
  assert.equal(definitelyFailed(bundled4xx), true);
  assert.deepEqual(nativeErrorResult(bundled4xx), { status: 403, code: 50013 });

  const bundled5xx = new BundledNativeApiError({ status: 503 }, 'Service Unavailable', 'unknown');
  assert.equal(isNativeApiError(bundled5xx), true);
  assert.equal(definitelyFailed(bundled5xx), false);
  assert.deepEqual(nativeErrorResult(bundled5xx), { status: 503 });

  // Unrecognized errors, plain objects, and throwing classifiers stay conservatively unknown (ADR-0008).
  assert.equal(definitelyFailed(new Error('network timeout')), false);
  assert.equal(definitelyFailed({ dispatched: false }), false);
  assert.equal(definitelyFailed(new ThrowingClassifierError('boom')), false);
  assert.deepEqual(nativeErrorResult(new Error('plain error')), { message: 'plain error' });
});
