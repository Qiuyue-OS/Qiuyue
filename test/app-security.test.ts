import { legacyV04 } from './legacy-v04/store.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dns from 'node:dns/promises';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost, createAppInstance } from '../src/app-host.js';
import { AppManager } from '../src/app-manager.js';
import { VIEW_MANAGE_COMMAND_PATTERN, validateAppManifest } from '../src/app-manifest.js';
import { AppRegistry } from '../src/app-registry.js';
import { defineApp, type AppContext } from '../src/app-sdk.js';
import { Store } from '../src/store.js';
import { fetchImage } from '../src/web.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL1sAAAAASUVORK5CYII=',
  'base64',
);

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-app-sec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('guardedFetch and fetchImage enforce permissions.network on every redirect hop before DNS or HTTP leaves the host', async t => {
  const dir = makeTempDir(t);
  const store = new Store(':memory:');
  t.after(() => store.close());

  const seenRequests: { host: string; path: string }[] = [];
  const seenLookups: string[] = [];

  const server = http.createServer((request, response) => {
    const rawHost = String(request.headers.host ?? '');
    const host = rawHost.split(':')[0]!;
    const path = request.url ?? '/';
    seenRequests.push({ host, path });

    if (host === 'allowed.example' && path === '/ok-redirect') {
      response.writeHead(302, { Location: `http://allowed.example:${port}/final` });
      response.end();
      return;
    }
    if (host === 'allowed.example' && path === '/to-evil') {
      response.writeHead(302, { Location: `http://evil.example:${port}/steal` });
      response.end();
      return;
    }
    if (host === 'allowed.example' && path === '/bounce') {
      response.writeHead(302, { Location: `http://evil.example:${port}/back` });
      response.end();
      return;
    }
    if (host === 'evil.example' && path === '/back') {
      response.writeHead(302, { Location: `http://allowed.example:${port}/final-img` });
      response.end();
      return;
    }
    if (host === 'allowed.example' && path === '/final') {
      response.writeHead(200, { 'Content-Type': 'text/plain' });
      response.end('safe-ok');
      return;
    }
    if (host === 'allowed.example' && path === '/final-img') {
      response.writeHead(200, { 'Content-Type': 'image/png' });
      response.end(TINY_PNG);
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/plain' });
    response.end('unexpected');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;

  const originalRequest = http.request;
  t.mock.method(dns, 'lookup', async (hostname: string) => {
    seenLookups.push(hostname);
    return [{ address: '8.8.8.8', family: 4 }];
  });
  t.mock.method(http, 'request', (url: URL, options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) =>
    originalRequest(url, {
      ...options,
      autoSelectFamily: false,
      lookup: (_hostname, wanted, done) => {
        const answer = done as (...values: unknown[]) => void;
        if (typeof wanted === 'object' && wanted?.all) answer(null, [{ address: '127.0.0.1', family: 4 }]);
        else answer(null, '127.0.0.1', 4);
      },
    } as http.RequestOptions, callback),
  );
  syncBuiltinESMExports();
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  let appCtx!: AppContext;
  const host = new AppHost();
  const instance = await createAppInstance({
    instanceId: 'net_app',
    definition: defineApp({
      id: 'net-app',
      apiVersion: 3,
      permissions: { network: ['allowed.example'] },
      setup(ctx) { appCtx = ctx; },
    }),
    settings: {},
    directory: dir,
    dataDirectory: join(dir, 'data', 'net_app'),
    store,
    credential: () => undefined,
    host,
  });
  host.install([instance]);
  await host.start();
  t.after(() => host.stop());

  // 1. allowed -> allowed redirect succeeds.
  const ok = await appCtx.http.fetch(`http://allowed.example:${port}/ok-redirect`, { maxBytes: 1024, timeoutMs: 2000 });
  assert.equal(ok.data.toString('utf8'), 'safe-ok');
  assert.equal(ok.url, `http://allowed.example:${port}/final`);

  // 2. allowed -> evil is blocked before DNS lookup or HTTP request to evil.example.
  await assert.rejects(
    () => appCtx.http.fetch(`http://allowed.example:${port}/to-evil`, { maxBytes: 1024, timeoutMs: 2000 }),
    /Permission denied.*network host "evil\.example"/,
  );
  assert.equal(seenRequests.some(r => r.host === 'evil.example'), false);
  assert.equal(seenLookups.includes('evil.example'), false);

  // 3. allowed -> evil -> allowed bounce is also blocked before touching evil.example (fetch and fetchImage).
  await assert.rejects(
    () => appCtx.http.fetch(`http://allowed.example:${port}/bounce`, { maxBytes: 1024, timeoutMs: 2000 }),
    /Permission denied.*network host "evil\.example"/,
  );
  await assert.rejects(
    () => appCtx.http.fetchImage(`http://allowed.example:${port}/bounce`),
    /Permission denied.*network host "evil\.example"/,
  );
  assert.equal(seenRequests.some(r => r.host === 'evil.example'), false);
  assert.equal(seenRequests.some(r => r.path === '/final-img'), false);
  assert.equal(seenLookups.includes('evil.example'), false);

  // 4. Direct fetchImage forwards optional checkUrl on every redirect hop.
  await assert.rejects(
    () => fetchImage(`http://allowed.example:${port}/bounce`, undefined, undefined, url => {
      if (url.hostname === 'evil.example') throw new Error('blocked-by-checkUrl');
    }),
    /blocked-by-checkUrl/,
  );
  assert.equal(seenRequests.some(r => r.host === 'evil.example'), false);

  // 5. Post-response defense-in-depth still rejects disallowed final response.url from a custom hostFetch.
  let customCtx!: AppContext;
  const customHost = new AppHost();
  const customInst = await createAppInstance({
    instanceId: 'custom_net',
    definition: defineApp({
      id: 'custom-net',
      apiVersion: 3,
      permissions: { network: ['allowed.example'] },
      setup(ctx) { customCtx = ctx; },
    }),
    settings: {},
    directory: dir,
    dataDirectory: join(dir, 'data', 'custom_net'),
    store,
    credential: () => undefined,
    host: customHost,
    fetchUrl: async () => ({ data: Buffer.from('x'), type: 'text/plain', url: 'https://evil.example/final' }),
  });
  customHost.install([customInst]);
  await customHost.start();
  t.after(() => customHost.stop());
  await assert.rejects(
    () => customCtx.http.fetch('https://allowed.example/start', { maxBytes: 1024, timeoutMs: 2000 }),
    /Permission denied.*network host "evil\.example"/,
  );
});

test('permissions.history = "self" isolates events, conversations, and legacySetting across instances while preserving omitted permissions', async t => {
  const dir = makeTempDir(t);
  const store = new Store(':memory:');
  t.after(() => store.close());

  let ctxA!: AppContext;
  let ctxB!: AppContext;
  let ctxSingleton!: AppContext;
  let ctxLegacy!: AppContext;

  const host = new AppHost();
  const chatDef = (capture: (ctx: AppContext) => void) => defineApp({
    id: 'scoped-chat',
    apiVersion: 3,
    traits: { multiInstance: true, account: { platform: 'chat' } },
    permissions: { history: 'self' },
    setup(ctx) { capture(ctx); },
  });
  const instA = await createAppInstance({
    instanceId: 'chat_a',
    definition: chatDef(c => { ctxA = c; }),
    account: { platform: 'chat', accountId: '100' },
    settings: {},
    directory: dir,
    dataDirectory: join(dir, 'data', 'chat_a'),
    store,
    credential: () => undefined,
    host,
  });
  const instB = await createAppInstance({
    instanceId: 'chat_b',
    definition: chatDef(c => { ctxB = c; }),
    account: { platform: 'chat', accountId: '200' },
    settings: {},
    directory: dir,
    dataDirectory: join(dir, 'data', 'chat_b'),
    store,
    credential: () => undefined,
    host,
  });
  const instSingleton = await createAppInstance({
    instanceId: 'note_s',
    definition: defineApp({
      id: 'note-s',
      apiVersion: 3,
      permissions: { history: 'self' },
      setup(ctx) { ctxSingleton = ctx; },
    }),
    settings: {},
    directory: dir,
    dataDirectory: join(dir, 'data', 'note_s'),
    store,
    credential: () => undefined,
    host,
  });
  const instLegacy = await createAppInstance({
    instanceId: 'legacy_app',
    definition: defineApp({
      id: 'legacy-app',
      apiVersion: 3,
      setup(ctx) { ctxLegacy = ctx; },
    }),
    settings: {},
    directory: dir,
    dataDirectory: join(dir, 'data', 'legacy_app'),
    store,
    credential: () => undefined,
    host,
  });
  host.install([instA, instB, instSingleton, instLegacy]);
  await host.start();
  t.after(() => host.stop());

  ctxA.publish({
    key: 'm1',
    kind: 'message',
    at: 1000,
    text: 'hello from A',
    conversation: { type: 'group', id: 'g1' },
    actor: 'u1',
    messageId: '101',
  });
  ctxA.publish({ key: 'o1', kind: 'note', origin: 'self', at: 1001, text: 'obs A' });
  ctxB.publish({
    key: 'm2',
    kind: 'message',
    at: 2000,
    text: 'hello from B',
    conversation: { type: 'group', id: 'g2' },
    actor: 'u2',
    messageId: '202',
  });
  ctxB.publish({ key: 'o2', kind: 'note', origin: 'self', at: 2001, text: 'obs B' });
  ctxSingleton.publish({ key: 's1', kind: 'memo', origin: 'self', at: 3000, text: 'singleton memo' });
  const wakeEv = store.receive({ key: 'wake:1', kind: 'wake', at: 4000, text: 'system wake', payload: {} }, true)!;

  const allEvents = store.db.prepare('SELECT id, kind, text FROM events').all() as { id: string; kind: string; text: string }[];
  const evA = allEvents.find(e => e.text === 'hello from A')!;
  const obsA = allEvents.find(e => e.kind === 'app:chat_a:note')!;
  const evB = allEvents.find(e => e.text === 'hello from B')!;
  const obsB = allEvents.find(e => e.kind === 'app:chat_b:note')!;
  const obsS = allEvents.find(e => e.kind === 'app:note_s:memo')!;

  // Event scoping
  assert.equal(ctxA.history.event(evA.id)?.text, 'hello from A');
  assert.equal(ctxA.history.event(obsA.id)?.text, 'obs A');
  assert.equal(ctxA.history.event(evB.id), undefined);
  assert.equal(ctxA.history.event(obsB.id), undefined);
  assert.equal(ctxA.history.event(wakeEv.id), undefined);

  assert.equal(ctxSingleton.history.event(obsS.id)?.text, 'singleton memo');
  assert.equal(ctxSingleton.history.event(evA.id), undefined);
  assert.equal(ctxSingleton.history.event(obsA.id), undefined);
  assert.equal(ctxSingleton.history.event(wakeEv.id), undefined);

  // Conversation scoping on raw conversation refs
  assert.equal(ctxA.history.messageById('chat:100:group:g1', '101')?.text, 'hello from A');
  assert.equal(ctxA.history.messageById('chat:200:group:g2', '202'), undefined);
  assert.equal(ctxA.history.latestConversationMessage('chat:100:group:g1'), 101);
  assert.equal(ctxA.history.latestConversationMessage('chat:200:group:g2'), undefined);
  assert.equal(ctxSingleton.history.messageById('chat:100:group:g1', '101'), undefined);
  assert.equal(ctxSingleton.history.latestConversationMessage('chat:100:group:g1'), undefined);

  // legacySetting scoping
  store.setSetting('app:chat_a:own', { v: 1 });
  store.setSetting('adapter:chat:100:legacy', { v: 2 });
  store.setSetting('app:chat_b:secret', { v: 3 });
  store.setSetting('app:chat_a_extra:secret', { v: 4 });
  store.setSetting('global_secret', { v: 5 });
  store.setSetting('app:note_s:own', { v: 6 });

  assert.deepEqual(ctxA.history.legacySetting('app:chat_a:own'), { v: 1 });
  assert.deepEqual(ctxA.history.legacySetting('adapter:chat:100:legacy'), { v: 2 });
  assert.throws(() => ctxA.history.legacySetting('app:chat_b:secret'), /Permission denied.*history = "self"/);
  assert.throws(() => ctxA.history.legacySetting('app:chat_a_extra:secret'), /Permission denied.*history = "self"/);
  assert.throws(() => ctxA.history.legacySetting('global_secret'), /Permission denied.*history = "self"/);

  assert.deepEqual(ctxSingleton.history.legacySetting('app:note_s:own'), { v: 6 });
  assert.throws(() => ctxSingleton.history.legacySetting('adapter:chat:100:legacy'), /Permission denied.*history = "self"/);
  assert.throws(() => ctxSingleton.history.legacySetting('global_secret'), /Permission denied.*history = "self"/);

  // Omitted permissions remains completely unchanged for legacy apps.
  assert.equal(ctxLegacy.history.event(evA.id)?.text, 'hello from A');
  assert.equal(ctxLegacy.history.event(evB.id)?.text, 'hello from B');
  assert.equal(ctxLegacy.history.messageById('chat:200:group:g2', '202')?.text, 'hello from B');
  assert.deepEqual(ctxLegacy.history.legacySetting('global_secret'), { v: 5 });
});

test('VIEW_MANAGE_COMMAND_PATTERN restricts manifest views[].manageCommand to read-only view/read commands', () => {
  for (const valid of ['view', 'read', 'view.audio', 'view_items', 'view-list', 'read_summary', 'read.log-2']) {
    assert.equal(VIEW_MANAGE_COMMAND_PATTERN.test(valid), true, `expected "${valid}" to match`);
    const manifest = validateAppManifest({
      id: 'viewer-app',
      apiVersion: 3,
      views: [{ id: 'main', title: 'Main', layout: 'list', manageCommand: valid }],
    });
    assert.equal(manifest.views?.[0]?.manageCommand, valid);
  }

  for (const invalid of ['send', 'delete', 'update', 'write', 'view.', 'view_', 'view-', 'viewer', 'ready', 'VIEW', 'bad cmd', '', `view_${'a'.repeat(60)}`]) {
    assert.equal(VIEW_MANAGE_COMMAND_PATTERN.test(invalid), false, `expected "${invalid}" to be rejected`);
    assert.throws(
      () => validateAppManifest({
        id: 'viewer-app',
        apiVersion: 3,
        views: [{ id: 'main', title: 'Main', layout: 'list', manageCommand: invalid }],
      }),
      /manageCommand/,
    );
  }
});

test('apps manage --read-only allows only read-only named commands and rejects mutating or legacy 1-arg handlers', async t => {
  const dir = makeTempDir(t);
  const store = new Store(':memory:');
  t.after(() => store.close());

  const calls: string[] = [];
  const host = new AppHost();
  const namedInst = await createAppInstance({
    instanceId: 'named_app',
    definition: defineApp({
      id: 'named-app',
      apiVersion: 3,
      setup(ctx) {
        ctx.manage!('view', args => { calls.push('view'); return { ok: 'view', args }; });
        ctx.manage!('read', args => { calls.push('read'); return { ok: 'read', args }; });
        ctx.manage!('send', args => { calls.push('send'); return { ok: 'send', args }; });
        ctx.manage!('view_default_rw', args => { calls.push('view_default_rw'); return { ok: 'rw', args }; });
        ctx.manage!('view_opt_ro', args => { calls.push('view_opt_ro'); return { ok: 'ro', args }; }, { readOnly: true });
      },
    }),
    settings: {},
    directory: dir,
    dataDirectory: join(dir, 'data', 'named_app'),
    store,
    credential: () => undefined,
    host,
  });
  const overrideInst = await createAppInstance({
    instanceId: 'override_app',
    definition: defineApp({
      id: 'override-app',
      apiVersion: 3,
      setup(ctx) {
        ctx.manage!('view', () => { calls.push('override_view'); return { ok: true }; }, { readOnly: false });
      },
    }),
    settings: {},
    directory: dir,
    dataDirectory: join(dir, 'data', 'override_app'),
    store,
    credential: () => undefined,
    host,
  });
  const legacyInst = await createAppInstance({
    instanceId: 'legacy_catchall',
    definition: defineApp({
      id: 'legacy-catchall',
      apiVersion: 3,
      setup(ctx) {
        ctx.manage!((command, args) => { calls.push(`legacy:${command}`); return { command, args }; });
      },
    }),
    settings: {},
    directory: dir,
    dataDirectory: join(dir, 'data', 'legacy_catchall'),
    store,
    credential: () => undefined,
    host,
  });
  host.install([namedInst, overrideInst, legacyInst]);
  await host.start();
  t.after(() => host.stop());

  const manager = new AppManager({
    config: { apps: {}, appsDirectory: join(dir, 'apps'), appsDataDirectory: join(dir, 'data'), appReloadTimeoutMs: 5000 },
    registry: new AppRegistry(),
    host,
    store,
  });

  // Allowed under --read-only
  assert.deepEqual(manager.request(['manage', '--read-only', 'named_app', 'view', '{"q":"hi"}']), { ok: 'view', args: { q: 'hi' } });
  assert.deepEqual(manager.request(['manage', '--read-only', 'named_app', 'read']), { ok: 'read', args: {} });
  assert.deepEqual(manager.request(['manage', '--read-only', 'named_app', 'view_opt_ro']), { ok: 'ro', args: {} });
  assert.deepEqual(calls, ['view', 'read', 'view_opt_ro']);

  // Rejected under --read-only without executing handler
  const beforeRejected = calls.length;
  assert.throws(
    () => manager.request(['manage', '--read-only', 'named_app', 'send', '{"text":"hi"}']),
    /^Error: Manage command "send" on "named_app" is not read-only\.$/,
  );
  assert.throws(
    () => manager.request(['manage', '--read-only', 'named_app', 'view_default_rw']),
    /^Error: Manage command "view_default_rw" on "named_app" is not read-only\.$/,
  );
  assert.throws(
    () => manager.request(['manage', '--read-only', 'override_app', 'view']),
    /^Error: Manage command "view" on "override_app" is not read-only\.$/,
  );
  assert.throws(
    () => manager.request(['manage', '--read-only', 'legacy_catchall', 'view']),
    /^Error: Manage command "view" on "legacy_catchall" is not read-only\.$/,
  );
  assert.throws(
    () => manager.request(['manage', '--read-only', 'legacy_catchall', 'read']),
    /^Error: Manage command "read" on "legacy_catchall" is not read-only\.$/,
  );
  assert.equal(calls.length, beforeRejected, 'rejected --read-only commands must never invoke handlers');

  // Allowed without --read-only (backward-compatible)
  assert.deepEqual(manager.request(['manage', 'named_app', 'send', '{"text":"hi"}']), { ok: 'send', args: { text: 'hi' } });
  assert.deepEqual(manager.request(['manage', 'override_app', 'view']), { ok: true });
  assert.deepEqual(manager.request(['manage', 'legacy_catchall', 'view', '{"a":1}']), { command: 'view', args: { a: 1 } });

  // Atomic --expect-app validation
  assert.deepEqual(manager.request(['manage', '--read-only', '--expect-app', 'named-app', 'named_app', 'view']), { ok: 'view', args: {} });
  const beforeMismatch = calls.length;
  assert.throws(
    () => manager.request(['manage', '--expect-app', 'other-app', 'named_app', 'send', '{"text":"hi"}']),
    /does not match expected app "other-app"/,
  );
  assert.throws(
    () => manager.request(['manage', '--expect-app', 'named-app', 'missing_app', 'view']),
    /unavailable for management/,
  );
  assert.throws(() => manager.request(['manage', '--expect-app']), /Usage: apps manage/);
  assert.equal(calls.length, beforeMismatch);

  // Usage & invalid options validation
  assert.throws(() => manager.request(['manage', '--read-only']), /Usage: apps manage \[--read-only\]/);
  await assert.rejects(
    () => createAppInstance({
      instanceId: 'bad_opts',
      definition: defineApp({
        id: 'bad-opts',
        apiVersion: 3,
        setup(ctx) {
          ctx.manage!('view', () => ({}), { readOnly: 'yes' as unknown as boolean });
        },
      }),
      settings: {},
      directory: dir,
      dataDirectory: join(dir, 'data', 'bad_opts'),
      store,
      credential: () => undefined,
    }),
    /Invalid readOnly option/,
  );
});

test('guardedFetch passes a cloned URL to caller checkUrl and singleton history scopes actions & subscribeForgotten', async t => {
  const dir = makeTempDir(t);
  const store = new Store(':memory:');
  t.after(() => store.close());

  const seenUrls: string[] = [];
  let capturedCtx: any;
  let forgetEvents = 0;

  const host = new AppHost();
  const inst = await createAppInstance({
    instanceId: 'solo-app',
    definition: defineApp({
      id: 'solo-app',
      apiVersion: 3,
      permissions: { network: ['allowed.example'], history: 'self' },
      setup(ctx) {
        capturedCtx = ctx;
        ctx.tool({
          name: 'solo_op',
          description: 'Own op',
          parameters: { type: 'object', properties: {} },
          execute: () => ({ ok: true }),
        });
        ctx.history.subscribeForgotten?.(() => { forgetEvents++; });
      },
    }),
    settings: {},
    directory: dir,
    dataDirectory: join(dir, 'data', 'solo-app'),
    store,
    credential: () => undefined,
    host,
    fetchUrl: (async (url: string, opts: { checkUrl?: (u: URL) => void }) => {
      const target = new URL(url);
      opts.checkUrl?.(target);
      seenUrls.push(target.href);
      return { data: Buffer.from('ok'), type: 'text/plain', url: target.href };
    }) as any,
  });
  host.install([inst]);
  await host.start();
  t.after(() => host.stop());

  // H4: caller checkUrl mutating the URL passed to it must not alter the URL fetched by hostFetch
  await capturedCtx.http.fetch('https://allowed.example/path', {
    maxBytes: 1024,
    timeoutMs: 1000,
    checkUrl: (u: URL) => { u.hostname = 'evil.example'; },
  });
  assert.deepEqual(seenUrls, ['https://allowed.example/path']);

  // H5: singleton cannot query another instance's explicit action kind via lastSuccessfulAction/actions
  const ownAttempt = store.beginAction('k-own', 'solo_op', { a: 1 }, [], []);
  store.finishAction(ownAttempt.action.id, 'success', { ok: true });
  const otherAttempt = store.beginAction('k-other', 'other_inst__send', { secret: 'x' }, [], []);
  store.finishAction(otherAttempt.action.id, 'success', { ok: true });
  assert.equal(capturedCtx.history.lastSuccessfulAction('solo_op')?.id, ownAttempt.action.id);
  assert.equal(capturedCtx.history.lastSuccessfulAction('other_inst__send'), undefined);
  assert.deepEqual(capturedCtx.history.actions({ operations: ['other_inst__send'] }), []);
  assert.equal(capturedCtx.history.actions({ operations: ['solo_op', 'other_inst__send'] }).length, 1);

  // H9: subscribeForgotten fires synchronously when a legacy deletion commits
  const ev = store.receive({ key: 'ev-1', kind: 'app:solo-app:note', at: Date.now(), text: 'hello', payload: {} }, true)!;
  assert.equal(forgetEvents, 0);
  legacyV04(store).forget(ev.id);
  assert.equal(forgetEvents, 1);
});
