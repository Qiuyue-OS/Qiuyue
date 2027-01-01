import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage as answer, fauxToolCall as call } from '@earendil-works/pi-ai';
import { defineApp, resolveAppCredential, validateAppManifest, type AppActivitySummary } from '../../src/app-sdk.js';
import { AppRegistry } from '../../src/app-registry.js';
import { AppHost } from '../../src/app-host.js';
import { AppManager } from '../../src/app-manager.js';
import { appSettings } from '../../src/app-manifest.js';
import { appCredentials } from '../../src/config.js';
import { appCredentialReferences } from '../../src/credentials.js';
import { Store } from '../../src/store.js';
import { ToolRuntime } from '../../src/tool-runtime.js';
import { credentialTarget } from '../../src/webui/public/credential-target.js';
import { readAutonomousLifeFeed } from '../../src/webui/conversations-life.js';
import { readLifeCard } from '../../src/webui/life/cards.js';
import { LifeReader } from '../../src/webui/reader.js';
import { config, event, fixture, makeTestAppInstance } from '../helpers/runtime.js';

test('a non-account App uses the same credential name offline, in WebUI, at startup and after a hot reload', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-app-keys-'));
  const store = new Store(':memory:');
  const cfg = config();
  cfg.appsDirectory = join(dir, 'apps');
  cfg.appsDataDirectory = join(dir, 'data');
  const manifest = validateAppManifest({
    id: 'reader', apiVersion: 3,
    traits: { essential: true, credential: { defaultEnv: 'READER_KEY', aliasField: 'keyEnv', policy: 'required', precedence: 'settings-first' } },
    configSchema: { type: 'object', properties: { keyEnv: { type: 'string', credential: true } } },
    permissions: { credentials: [] },
  });
  const seen: string[] = [];
  const definition = defineApp({
    ...manifest,
    setup(ctx) {
      seen.push(ctx.tokenEnv!);
      assert.equal(ctx.credential(ctx.tokenEnv!), 'configured');
      assert.throws(() => ctx.credential('OTHER_KEY'), /Permission denied/);
    },
  });
  const registry = new AppRegistry({ builtins: [{ manifest, definition }] });
  const instance = { app: 'reader', enabled: true, tools: { allow: '*' as const, deny: [] }, settings: {} };
  cfg.apps = { reader: instance };
  const access = new Set(['READER_KEY']);
  const credential = (name: string) => access.has(name) ? 'configured' : undefined;
  const manager = new AppManager({
    config: cfg, store, registry, host: new AppHost(), credential,
    readConfig: () => structuredClone(cfg),
  });
  t.after(async () => { await manager.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(credentialTarget(manifest.id, manifest, undefined, {}).effective, 'READER_KEY');
  assert.deepEqual(appCredentialReferences(cfg, registry, { enabledOnly: true }).map(ref => ref.name), ['READER_KEY']);
  assert.deepEqual(registry.credentialReferences({ reader: false }), []);
  assert.deepEqual(registry.credentialReferences({ reader: { enabled: false, tokenEnv: 'DRAFT_KEY' } })
    .map(ref => ref.name), ['DRAFT_KEY']);
  assert.match(appCredentials(cfg, () => undefined, registry).problems.join(' '), /READER_KEY/);
  assert.deepEqual(appCredentials(cfg, credential, registry), { problems: [], warnings: [] });
  await manager.start();
  assert.deepEqual(seen, ['READER_KEY']);
  cfg.apps.reader = { ...instance, tokenEnv: 'OTHER_KEY', settings: { keyEnv: 'ALIAS' } };
  assert.equal((await manager.reload('reader')).status, 'failed');
  assert.deepEqual(seen, ['READER_KEY']);
  access.add('ALIAS');
  assert.equal((await manager.reload('reader')).status, 'done');
  assert.deepEqual(seen, ['READER_KEY', 'ALIAS']);
});

test('provider selection, diagnostics and conditional settings use static declarations', () => {
  const manifest = validateAppManifest({
    id: 'reader', apiVersion: 3,
    traits: { credential: {
      providerField: 'backend', providerDefaultEnvs: { hosted: 'HOST_KEY', custom: 'CUSTOM_KEY' },
      missingDiagnostic: { hosted: 'warning' }, policy: 'optional',
    } },
    defaults: { backend: 'hosted' },
    configSchema: {
      type: 'object', properties: { backend: { type: 'string' }, url: { type: 'string' } },
      if: { properties: { backend: { const: 'custom' } } },
      then: { required: ['url'], properties: { url: { format: 'http-url' } } },
      else: { properties: { url: { format: 'http-url-with-query' } } },
    },
  });
  assert.equal(resolveAppCredential(manifest).missingDiagnostic, 'warning');
  assert.equal(resolveAppCredential(manifest, undefined, { backend: 'custom' }).missingDiagnostic, undefined);
  assert.equal(resolveAppCredential(manifest, undefined, { backend: 'custom' }).effective, 'CUSTOM_KEY');
  const check = (raw: Record<string, unknown>) => appSettings(manifest, raw, 'reader', true);
  assert.doesNotThrow(() => check({ url: 'https://public.example/data?format=json' }));
  assert.throws(() => check({ backend: 'custom' }), /url is required/);
  assert.throws(() => check({ backend: 'custom', url: 'https://public.example/data?format=json' }), /query parameters/);
  assert.throws(() => check({ url: 'https://user@public.example/data' }), /credentials/);
  assert.throws(() => validateAppManifest({ ...manifest, configSchema: { type: 'object', then: 'wrong' } }), /then/);
});

test('a sequential reader can continue without a restart argument or a special result shape and cannot cycle cursors', async () => {
  let pages = 0;
  const f = fixture(undefined, undefined, undefined, () => [defineApp({
    id: 'books', apiVersion: 3,
    setup(ctx) {
      ctx.tool({
        name: 'open_book', description: 'Read the next page', parameters: { type: 'object' }, readOnly: true,
        execute(_, c) {
          c.continuation!(['one-private', 'two-private', 'one-private'][pages] ?? null);
          return { chapter: ++pages };
        },
      });
    },
  })]);
  try {
    event(f.store);
    f.faux.setResponses([1, 2, 3, 4].map(n => answer(call('open_book', {}, { id: 'page' + n }))));
    await f.brain.run(f.store.claim(10)!);
    assert.equal(pages, 3);
    assert.doesNotMatch(JSON.stringify(f.store.recent(10)), /one-private|two-private/);
  } finally { f.store.close(); }
});

test('only verified autonomous first pages reach either reading view, even with custom tool and result names', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'qiuyue-app-activity-'));
  const db = join(directory, 'life.sqlite');
  const store = new Store(db, true);
  const cfg = config();
  const thought = { generation: store.settings().generation, lifeOnly: true, sources: new Set<string>(), triggers: new Set<string>() };
  const runtime = new ToolRuntime(cfg, store, () => thought);
  const chat = event(store);
  const activity: AppActivitySummary = { kind: 'reading', title: 'Plant pigments', firstPage: true };
  const instance = makeTestAppInstance(defineApp({
    id: 'books', apiVersion: 3,
    setup(ctx) {
      ctx.tool({
        name: 'open_book', description: 'Read a page', readOnly: true, parameters: { type: 'object' },
        execute({ title, firstPage, derivedFrom, error }, c) {
          return c.record('chapter', { privateBody: 'private page', error }, {
            activity: { ...activity, title, firstPage }, derivedFrom,
          });
        },
      });
    },
  }), { store, dataDir: join(directory, 'books') });
  t.after(async () => { await instance.stop(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const tool = instance.buildTools(runtime).find(tool => tool.name === 'open_book')!;
  const read = (title: string, options = {}) => tool.execute(crypto.randomUUID(), { title, firstPage: true, ...options });
  await read(activity.title);
  await read('Resumed chapter', { firstPage: false });
  await read('Failed page', { error: 'unavailable' });
  await read('Chat reference', { derivedFrom: [chat.id] });
  await read('No longer verifiable', { derivedFrom: ['e:missing'] });
  thought.triggers.add(chat.id);
  await read('Unverified trigger');
  thought.triggers.clear();
  thought.lifeOnly = false;
  await read('Private request');
  const away = readLifeCard(store.db, { directory, identityName: 'Reader', timeZone: 'UTC' }, { kind: 'away', since: 0 }, [], Date.now())!;
  assert.ok(away.highlights);
  assert.deepEqual(away.highlights.map(item => item.title), ['Plant pigments']);
  const feed = readAutonomousLifeFeed(db, undefined, undefined, directory, { category: 'read' });
  assert.deepEqual(feed.items.map(item => item.title), ['Plant pigments']);
  assert.doesNotMatch(JSON.stringify([feed, away]), /private page/);
  const chronicle = new LifeReader(db, { timeZone: 'UTC' }).chronicle();
  assert.ok(chronicle.items.some(item => item.kind === 'online' && item.title === 'Plant pigments'));
});
