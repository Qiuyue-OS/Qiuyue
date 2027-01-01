import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { setImmediate } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { Credentials } from '../src/credentials.js';
import { validateAppManifest } from '../src/app-manifest.js';
import { computeAppIntegrity, writeAppsLockfile } from '../src/app-pkg.js';
import { appCredentialPolicy, credentialTarget } from '../src/webui/public/credential-target.js';
import { appCredentials, loadConfig, resolveDefaultGalleryDirectory } from '../src/config.js';
import { html, setLang, Toasts } from '../src/webui/public/lib.js';
import {
  accountIdGuidance,
  AppsPage,
  AppViewModal,
  appViewAudioUrl,
  externalServiceHint,
  generateShortObjectId,
  requiresCredentialToEnable,
  safeAudioUrl,
  safeExternalUrl,
} from '../src/webui/public/pages/apps.js';
import { PageSections } from '../src/webui/public/navigation.js';
import { parseRoute } from '../src/webui/public/routes.js';
import { dialogModule } from '../src/webui/public/pages/apps/dialog.js';
import { inspectConfig } from '../src/webui/inspect.js';
import { WebUi } from '../src/webui/server.js';
import { LifeReader } from '../src/webui/reader.js';
import { AppManager } from '../src/app-manager.js';
import { AppRegistry } from '../src/app-registry.js';
import { AppHost } from '../src/app-host.js';
import { createBuiltinAppRegistrations } from '../src/apps/index.js';
import { createTools } from '../src/tools.js';
import { contextIdentity } from '../src/brain.js';
import { LifeRuntime } from '../src/runtime.js';
import { Store } from '../src/store.js';
import { handleControl, serveControl } from '../src/control.js';
import { createMockQqRegistration, installStaticMockQqApp } from './mock-qq-app.js';
import { deferred } from './helpers.js';
import { packageCatalogText } from './package-catalog.js';

const token = 'apps-phase5-test-token-0123456789';
const packagesDir = fileURLToPath(new URL('../packages/', import.meta.url));

type CallFn = (
  path: string,
  init?: { method?: string; body?: unknown; headers?: Record<string, string> },
) => Promise<{ status: number; body: any }>;

async function withAppsPage(
  work: (ctx: { call: CallFn; dir: string; port: number; configPath: string }) => Promise<void>,
  configMutator?: (base: Record<string, any>) => Record<string, any>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-webui-apps-'));
  installExternalPackage(dir, 'discord', true);
  installExternalPackage(dir, 'telegram', true);
  installStaticMockQqApp(join(dir, 'apps'));
  const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  base.apps.discord_main = {
    app: 'discord',
    enabled: false,
    accountId: '1234567890123456789',
    tokenEnv: 'DISCORD_BOT_TOKEN',
    tools: { allow: '*', deny: [] },
    settings: {},
  };
  base.apps.telegram_main = {
    app: 'telegram',
    enabled: false,
    accountId: '123456789',
    tokenEnv: 'TELEGRAM_BOT_TOKEN',
    tools: { allow: '*', deny: [] },
    settings: { receive: 'polling' },
  };
  base.apps.qq_main = {
    app: 'snowluma',
    enabled: true,
    accountId: '123456789',
    tokenEnv: 'SNOWLUMA_TOKEN',
    tools: { allow: '*', deny: [] },
    settings: {
      url: 'ws://127.0.0.1:3001',
      groups: [],
      maxStreamBytes: 32_000_000,
      features: { stickers: true, faces: true, qzoneShare: true },
    },
  };
  writeFileSync(join(dir, base.personaFile), 'Qiuyue, a thoughtful digital life.\n');
  const finalConfig = configMutator ? configMutator(base) : base;
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify(finalConfig, null, 2) + '\n');
  writeFileSync(
    join(dir, 'credentials.json'),
    JSON.stringify({
      version: 1,
      credentials: {
        MODEL_API_KEY: 'sk-model-secret-value-9999',
        SNOWLUMA_TOKEN: 'snowluma-raw-secret-token-7777',
        BILIBILI_COOKIE: 'SESSDATA=raw-secret-bili-cookie-8888',
      },
      changes: [],
    }),
  );
  const app = new WebUi(configPath, token, WebUi.paths(configPath));
  const server = await app.listen('127.0.0.1', 0);
  const port = (server.address() as AddressInfo).port;
  const call: CallFn = async (path, init = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: init.method ?? 'GET',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.method && init.method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
      body: init.body === undefined ? (init.method && init.method !== 'GET' ? '{}' : undefined) : JSON.stringify(init.body),
    });
    const text = await response.text();
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* HTML or plain text */ }
    return { status: response.status, body };
  };
  try {
    await work({ call, dir, port, configPath });
  } finally {
    app.close();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function installExternalPackage(dir: string, appId: string, poison = true) {
  const dest = join(dir, 'apps', appId);
  mkdirSync(dest, { recursive: true });
  copyFileSync(join(packagesDir, appId, 'app.json'), join(dest, 'app.json'));
  writeFileSync(join(dest, 'catalog.json'), packageCatalogText(appId));
  if (poison) {
    writeFileSync(
      join(dest, 'index.mjs'),
      `throw new Error("ADR-0020 violation: WebUI must never execute ${appId}/index.mjs");\n`,
    );
  }
}

test('independent Apps supply static management text and only tool labels enter the overview', () => withAppsPage(async ({ call, dir, configPath }) => {
  const folder = join(dir, 'apps', 'reader-test');
  mkdirSync(folder, { recursive: true });
  const label = { en: 'Book', zh: '书籍' };
  const operations = { read: { en: 'Read section', zh: '阅读章节' } };
  const management = { label, operations, nameZh: '阅读器', fieldsZh: { privatePath: { title: '书库路径' } } };
  writeFileSync(join(folder, 'app.json'), JSON.stringify({
    id: 'reader-test', apiVersion: 3, traits: { multiInstance: true }, management,
    configSchema: { type: 'object', properties: { privatePath: { type: 'string' } } },
  }));
  writeFileSync(join(folder, 'index.mjs'), 'throw Error("Offline management must not load the App")');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.apps.books = { app: 'reader-test', settings: { privatePath: 'private-books' } };
  writeFileSync(configPath, JSON.stringify(config));
  const apps = (await call('/api/apps')).body;
  assert.deepEqual(apps.templates.find((item: any) => item.id === 'reader-test').manifest.management, management);
  const meta = (await call('/api/overview')).body.instanceMeta.find((item: any) => item.instanceId === 'books');
  assert.deepEqual(meta, { instanceId: 'books', appId: 'reader-test', singleton: false, management: { label, operations } });
  assert.equal((await call('/api/apps/reader-test/diagnose', { method: 'POST', body: {} })).status, 404);
}));

test('overview publishes only enabled widget links and resolves the gallery model role from static declarations', () => withAppsPage(async ({ call, dir, configPath }) => {
  installExternalPackage(dir, 'voice-tts');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.apps.voice_main = { app: 'voice-tts', settings: { voice: 'private-choice' } };
  config.apps.voice_off = { app: 'voice-tts', enabled: false };
  writeFileSync(configPath, JSON.stringify(config));
  const overview = (await call('/api/overview')).body;
  assert.deepEqual(overview.appModelLinks, [
    { role: 'drawing', capability: 'image-generation' },
    { role: 'app:voice_main:speech', capability: 'speech-synthesis' },
    { role: 'app:voice_off:speech', capability: 'speech-synthesis' },
  ]);
  const find = (id: string) => overview.instanceMeta.find((item: any) => item.instanceId === id);
  assert.deepEqual(find('voice_main').widgets, [
    { id: 'recent', title: { en: 'Recent voice clips', zh: '最近合成的语音' }, view: 'library' },
  ]);
  assert.equal(find('voice_off').widgets, undefined);
  assert.doesNotMatch(JSON.stringify(overview.instanceMeta), /private-choice|configSchema|tokenEnv/);
}));

test('GET /api/apps lists built-in + external templates and instances without executing external code (ADR-0020)', () => withAppsPage(async ({ call, dir }) => {
  // Install real external packages with poison index.mjs + one broken external app
  installExternalPackage(dir, 'bilibili', true);
  installExternalPackage(dir, 'voice-tts', true);
  mkdirSync(join(dir, 'apps/corrupt-app'), { recursive: true });
  writeFileSync(join(dir, 'apps/corrupt-app/app.json'), '{not-valid-json');
  writeFileSync(join(dir, 'apps/corrupt-app/index.mjs'), 'throw new Error("must never execute");');

  const res = await call('/api/apps');
  assert.equal(res.status, 200);
  const body = res.body;
  const serialized = JSON.stringify(body);
  // ADR-0003 / ADR-0020: raw credential secrets must NEVER appear in API output
  assert.ok(!serialized.includes('snowluma-raw-secret-token-7777'));
  assert.ok(!serialized.includes('SESSDATA=raw-secret-bili-cookie-8888'));
  assert.ok(!serialized.includes('sk-model-secret-value-9999'));

  assert.equal(body.daemonRunning, false);
  assert.equal(body.appsDirectory, join(dir, 'apps'));
  assert.equal(body.appsDataDirectory, join(dir, 'data/apps'));
  assert.equal(body.appReloadTimeoutMs, 120_000);
  assert.ok(typeof body.configHash === 'string' && body.configHash.length === 64);

  // Templates include all 4 built-ins + 5 valid external apps (discord, telegram, mock snowluma, bilibili, voice-tts)
  const templateIds = body.templates.map((tpl: any) => tpl.id);
  for (const id of ['snowluma', 'telegram', 'discord', 'drawing', 'gallery', 'web-reader', 'web-search', 'bilibili', 'voice-tts']) {
    assert.ok(templateIds.includes(id), `template ${id} discovered`);
  }
  const biliTpl = body.templates.find((tpl: any) => tpl.id === 'bilibili');
  assert.equal(biliTpl.origin, 'external');
  assert.equal(biliTpl.category, 'social');
  assert.equal(biliTpl.hasCatalog, true);
  assert.equal(biliTpl.catalogActionCount, 7);
  assert.equal(biliTpl.catalogSource?.name, 'Bilibili App');
  assert.equal(biliTpl.traits.multiInstance, true);
  assert.equal(biliTpl.traits.reload, 'hot');

  // Discovery diagnostic isolates broken external app without breaking healthy apps
  assert.ok(body.diagnostics.some((d: any) => d.id === 'corrupt-app' && d.origin === 'external'));

  // Configured instances + auto-enabled unconfigured singletons (`gallery` omitted below!)
  const qq = body.instances.find((i: any) => i.instanceId === 'qq_main');
  assert.equal(qq.appId, 'snowluma');
  assert.equal(qq.origin, 'external');
  assert.equal(qq.category, 'chat');
  assert.equal(qq.enabled, true);
  assert.equal(qq.essential, true);
  assert.deepEqual(qq.account, { platform: 'qq', accountId: '123456789' });
  assert.equal(qq.tokenEnv, 'SNOWLUMA_TOKEN');
  assert.equal(qq.tokenStatus.set, true);
  assert.equal(qq.tokenStatus.source, 'file');
  assert.equal(qq.tokenStatus.maskedValue, '••••7777');
  assert.equal(qq.reloadMode, 'restart');
  assert.equal(qq.restartRequired, true);
  assert.equal(qq.state, 'stopped');
  assert.equal(qq.hasCatalog, true);
  assert.ok(qq.toolCount > 0);

  // Unconfigured defaultEnabled singleton (`gallery`) automatically surfaces in instances!
  const gallery = body.instances.find((i: any) => i.instanceId === 'gallery');
  assert.ok(gallery, 'auto-enabled unconfigured singleton gallery must appear');
  assert.equal(gallery.configured, false);
  assert.equal(gallery.autoEnabled, true);
  assert.equal(gallery.enabled, true);
  assert.equal(gallery.reloadMode, 'hot');

  // Frontend asset integrity: apps.js served, legacy plugins.js returns 404
  assert.equal((await call('/app/pages/apps.js')).status, 200);
  assert.match((await call('/')).body, /"@qiuyue-os\/app-sdk\/credential":"\/app\/sdk-credential.js"/);
  assert.equal((await call('/app/sdk-credential.js')).body, readFileSync(new URL(import.meta.resolve('@qiuyue-os/app-sdk/credential')), 'utf8'));
  assert.equal((await call('/app/sdk-credential.js', { headers: { Authorization: '' } })).status, 401);
  assert.equal((await call('/app/pages/apps.js', { headers: { Authorization: '' } })).status, 401);
  assert.equal((await call('/app/pages/apps/permissions.js?retry=1')).status, 200);
  assert.equal((await call('/app/pages/apps/permissions.js', { headers: { Authorization: '' } })).status, 401);
  assert.equal((await call('/app/pages/plugins.js')).status, 404);
}, base => {
  const next = structuredClone(base);
  delete next.apps.gallery; // verify auto-enabled default singleton discovery
  return next;
}));

test('GET /api/apps/:appId/catalog uniformly serves snowluma, telegram, discord, and external apps (bilibili)', () => withAppsPage(async ({ call, dir }) => {
  installExternalPackage(dir, 'bilibili', true);
  installExternalPackage(dir, 'xiaohongshu', true);

  // External chat app: snowluma
  const qq = await call('/api/apps/snowluma/catalog');
  assert.equal(qq.status, 200);
  assert.ok(qq.body.source?.name);
  assert.ok(Array.isArray(qq.body.actions) && qq.body.actions.some((a: any) => a.name === 'send_group_msg'));
  assert.ok(Array.isArray(qq.body.frequent) && qq.body.frequent.includes('send_group_msg'));

  // External chat app: telegram
  const tg = await call('/api/apps/telegram/catalog');
  assert.equal(tg.status, 200);
  assert.ok(Array.isArray(tg.body.actions) && tg.body.actions.some((a: any) => a.name === 'sendMessage'));

  // External chat app: discord
  const dc = await call('/api/apps/discord/catalog');
  assert.equal(dc.status, 200);
  assert.equal(dc.body.source?.name, 'Discord REST API');
  assert.ok(Array.isArray(dc.body.actions) && dc.body.actions.some((a: any) => a.name === 'createMessage'));

  // External: bilibili (with poison index.mjs!)
  const bili = await call('/api/apps/bilibili/catalog');
  assert.equal(bili.status, 200);
  assert.equal(bili.body.source?.name, 'Bilibili App');
  assert.deepEqual(
    bili.body.actions.map((a: any) => a.name),
    ['browse', 'following', 'read', 'history', 'keep', 'like', 'share'],
  );

  // External: xiaohongshu (with poison index.mjs!)
  const xhs = await call('/api/apps/xiaohongshu/catalog');
  assert.equal(xhs.status, 200);
  assert.ok(xhs.body.actions.some((a: any) => a.name === 'share'));

  // Clean 404 for unknown app or built-in without catalog
  assert.equal((await call('/api/apps/nonexistent/catalog')).status, 404);
  assert.equal((await call('/api/apps/gallery/catalog')).status, 404);
  assert.equal((await call('/api/apps/drawing/catalog')).status, 404);
}));

test('instance CRUD endpoints create, update (permissions & snowluma.features), validate, and delete multi-instance apps', () => withAppsPage(async ({ call, dir, configPath }) => {
  installExternalPackage(dir, 'bilibili', true);

  // Auth / CSRF / Content-Type checks
  assert.equal((await call('/api/apps/instances', { method: 'POST', body: { instanceId: 'bili_main', app: 'bilibili' }, headers: { Authorization: '' } })).status, 401);
  assert.equal((await call('/api/apps/instances', { method: 'POST', body: { instanceId: 'bili_main', app: 'bilibili' }, headers: { Origin: 'http://evil.example' } })).status, 403);
  assert.equal((await call('/api/apps/instances', { method: 'POST', body: { instanceId: 'bili_main', app: 'bilibili' }, headers: { 'Content-Type': 'text/plain' } })).status, 415);

  let appsRes = await call('/api/apps');
  let configHash = appsRes.body.configHash;

  // Reject invalid instance IDs (`__`, `all`, bad pattern)
  assert.equal((await call('/api/apps/instances', { method: 'POST', body: { instanceId: 'bili__bad', app: 'bilibili', hash: configHash } })).status, 400);
  assert.equal((await call('/api/apps/instances', { method: 'POST', body: { instanceId: 'all', app: 'bilibili', hash: configHash } })).status, 400);
  assert.equal((await call('/api/apps/instances', { method: 'POST', body: { instanceId: 'BadCase', app: 'bilibili', hash: configHash } })).status, 400);

  // Create external multi-instance app `bili_main` with accountId, tokenEnv, tools.deny, and settings
  const createdBili = await call('/api/apps/instances', {
    method: 'POST',
    body: {
      instanceId: 'bili_main',
      app: 'bilibili',
      enabled: true,
      accountId: '2334455',
      tokenEnv: 'BILIBILI_COOKIE',
      tools: { allow: '*', deny: ['like'] },
      settings: { requestsPerDay: 90, favoriteFolderId: 0 },
      hash: configHash,
    },
  });
  assert.equal(createdBili.status, 200);
  assert.equal(createdBili.body.instanceId, 'bili_main');
  assert.equal(createdBili.body.reloadMode, 'hot');
  assert.equal(createdBili.body.restartRequired, false);
  configHash = createdBili.body.hash;

  // Reject duplicate instance ID with 409
  assert.equal((await call('/api/apps/instances', {
    method: 'POST',
    body: { instanceId: 'bili_main', app: 'bilibili', hash: configHash },
  })).status, 409);

  // Reject duplicate `${platform}:${accountId}` across two instances (ADR-0031)
  const dupAccount = await call('/api/apps/instances', {
    method: 'POST',
    body: {
      instanceId: 'bili_alt',
      app: 'bilibili',
      enabled: true,
      accountId: '2334455',
      tokenEnv: 'BILIBILI_ALT_COOKIE',
      hash: configHash,
    },
  });
  assert.equal(dupAccount.status, 400);
  assert.match(dupAccount.body.error, /Duplicate platform account/);

  // Create a second distinct Bilibili account `bili_alt`
  const createdAlt = await call('/api/apps/instances', {
    method: 'POST',
    body: {
      instanceId: 'bili_alt',
      app: 'bilibili',
      enabled: true,
      accountId: '9988776',
      tokenEnv: 'BILIBILI_ALT_COOKIE',
      tools: { allow: ['browse', 'read', 'history'], deny: [] },
      settings: { requestsPerDay: 45 },
      hash: configHash,
    },
  });
  assert.equal(createdAlt.status, 200);
  configHash = createdAlt.body.hash;

  // Reject unknown catalog operation in tools.deny
  const badToolPerm = await call('/api/apps/instances/bili_main', {
    method: 'PUT',
    body: { tools: { allow: '*', deny: ['nonexistent_op'] }, hash: configHash },
  });
  assert.equal(badToolPerm.status, 400);
  assert.match(badToolPerm.body.error, /Unknown operation/);

  // Update `qq_main` with `settings.features` toggles & `tools.deny` (preserving other settings!)
  const updatedQq = await call('/api/apps/instances/qq_main', {
    method: 'PUT',
    body: {
      tools: { allow: '*', deny: ['send_poke', 'delete_msg'] },
      settings: {
        url: 'ws://127.0.0.1:3001',
        groups: [123456789, 987654321],
        maxStreamBytes: 32000000,
        features: { stickers: true, faces: false, qzoneShare: false },
      },
      hash: configHash,
    },
  });
  assert.equal(updatedQq.status, 200);
  assert.equal(updatedQq.body.restartRequired, true);
  assert.deepEqual(updatedQq.body.instance.settings.features, { stickers: true, faces: false, qzoneShare: false });
  assert.deepEqual(updatedQq.body.instance.tools.deny, ['delete_msg', 'send_poke']);
  configHash = updatedQq.body.hash;

  // Enabling essential external chat app (`discord_main`) without its required credential is blocked (400)
  const missingDiscordKey = await call('/api/apps/instances/discord_main', {
    method: 'PUT',
    body: {
      enabled: true,
      accountId: '1234567890123456789',
      tools: { allow: ['getChannelMessages', 'createMessage'], deny: [] },
      hash: configHash,
    },
  });
  assert.equal(missingDiscordKey.status, 400);
  assert.match(missingDiscordKey.body.error, /DISCORD_BOT_TOKEN/);
  assert.match(missingDiscordKey.body.error, /草稿/);

  // Saving as disabled draft (`enabled: false`) still works without credentials
  const draftDiscord = await call('/api/apps/instances/discord_main', {
    method: 'PUT',
    body: {
      enabled: false,
      accountId: '1234567890123456789',
      tools: { allow: ['getChannelMessages', 'createMessage'], deny: [] },
      hash: configHash,
    },
  });
  assert.equal(draftDiscord.status, 200);
  configHash = draftDiscord.body.hash;

  // Once DISCORD_BOT_TOKEN is saved in credentials, enabling `discord_main` succeeds cleanly
  const secretsBefore = await call('/api/secrets');
  assert.equal((await call('/api/secrets', {
    method: 'PUT',
    body: { name: 'DISCORD_BOT_TOKEN', value: 'discord-test-bot-token-value', revision: secretsBefore.body.revision },
  })).status, 200);

  // Update `discord_main` with valid 64-bit Snowflake & tool allowlist
  const updatedDiscord = await call('/api/apps/instances/discord_main', {
    method: 'PUT',
    body: {
      enabled: true,
      accountId: '1234567890123456789',
      tools: { allow: ['getChannelMessages', 'createMessage'], deny: [] },
      hash: configHash,
    },
  });
  assert.equal(updatedDiscord.status, 200);
  assert.deepEqual(updatedDiscord.body.instance.tools, { allow: ['createMessage', 'getChannelMessages'], deny: [] });
  configHash = updatedDiscord.body.hash;

  // Stale hash refused with 409
  const stale = await call('/api/apps/instances/bili_main', {
    method: 'PUT',
    body: { enabled: false, hash: '0'.repeat(64) },
  });
  assert.equal(stale.status, 409);

  // Singleton cannot be deleted (must be disabled instead)
  const delSingleton = await call('/api/apps/instances/gallery', {
    method: 'DELETE',
    body: { hash: configHash },
  });
  assert.equal(delSingleton.status, 400);
  assert.match(delSingleton.body.error, /Singleton/);

  // Delete multi-instance entry `bili_alt` cleanly
  const deleted = await call('/api/apps/instances/bili_alt', {
    method: 'DELETE',
    body: { hash: configHash },
  });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.deleted, true);

  // Verify config on disk loads cleanly and reflects all edits
  const reloadedCfg = loadConfig(configPath);
  assert.ok(reloadedCfg.apps.bili_main);
  assert.equal(reloadedCfg.apps.bili_alt, undefined);
  assert.deepEqual(reloadedCfg.apps.qq_main!.settings.features, { stickers: true, faces: false, qzoneShare: false });
  assert.deepEqual(reloadedCfg.apps.qq_main!.tools.deny, ['delete_msg', 'send_poke']);

  // Verify GET /api/apps reflects static toolNames & allowedOperationCount for external bili_main
  appsRes = await call('/api/apps');
  const biliView = appsRes.body.instances.find((i: any) => i.instanceId === 'bili_main');
  assert.equal(biliView.allowedOperationCount, 6);
  assert.equal(biliView.catalogActionCount, 7);
  assert.ok(biliView.toolNames.includes('bili_main__read'));
  assert.ok(!biliView.toolNames.includes('bili_main__like'));
}));

test('POST /api/apps/reload enforces offline 409 and returns structured hot vs restartRequired results', () => withAppsPage(async ({ call, dir, configPath }) => {
  // Offline daemon -> 409
  const offline = await call('/api/apps/reload', { method: 'POST', body: { target: 'all' } });
  assert.equal(offline.status, 409);

  // Install a hot-reloadable external app (`pulse`)
  mkdirSync(join(dir, 'apps/pulse'), { recursive: true });
  writeFileSync(join(dir, 'apps/pulse/app.json'), JSON.stringify({
    id: 'pulse',
    apiVersion: 3,
    name: 'Pulse',
    version: '1.0.0',
    category: 'utility',
    defaultEnabled: true,
    traits: { multiInstance: false, reload: 'hot', essential: false },
  }));
  writeFileSync(join(dir, 'apps/pulse/index.mjs'), `export default {
    id: 'pulse',
    apiVersion: 3,
    setup(ctx) {
      ctx.tool({
        name: 'pulse_ping',
        description: 'Ping',
        parameters: { type: 'object', properties: {} },
        readOnly: true,
        execute: () => ({ ok: true }),
      });
    },
  };`);

  const cfg = loadConfig(configPath);
  const store = new Store(cfg.database);
  const host = new AppHost();
  const social = { execute: async () => ({}) };
  const registry = new AppRegistry({
    appsDirectory: cfg.appsDirectory,
    builtins: [
      ...createBuiltinAppRegistrations({
        store,
        host,
        embedding: cfg.embedding,
        defaultGalleryDir: () => resolveDefaultGalleryDirectory(cfg),
      }),
      createMockQqRegistration({ social }),
    ],
  });
  const thought = { generation: 0, sources: new Set<string>(), triggers: new Set<string>(), lifeOnly: false };
  const tools = createTools(cfg, store, () => thought, undefined, host);
  let identity = contextIdentity(cfg, tools);
  const brain = { thought, streaming: false, run: async () => {}, review: async () => {}, steer: async () => false, consolidate: async () => {}, abort: () => {}, cancelCompaction: () => false, cancelThought: () => {} };
  const runtime = new LifeRuntime(cfg, store, brain, brain);
  const manager = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    readConfig: () => loadConfig(configPath),
  });
  manager.connect(
    runtime,
    () => { const next = contextIdentity(cfg, tools), changed = next !== identity; identity = next; return changed; },
  );
  const controlServer = await serveControl(cfg.socket, req => handleControl(store, req, runtime, manager, { config: cfg, configPath }));
  try {
    await manager.start();

    // 1. Live daemon status surfaced in GET /api/apps
    const liveList = await call('/api/apps');
    assert.equal(liveList.body.daemonRunning, true);
    const livePulse = liveList.body.instances.find((i: any) => i.instanceId === 'pulse');
    assert.equal(livePulse.state, 'running');
    assert.equal(livePulse.reloadMode, 'hot');

    // 2. Restart-required app (`qq_main`) refuses hot reload with structured restart_required result
    const qqReload = await call('/api/apps/reload', { method: 'POST', body: { target: 'qq_main' } });
    assert.equal(qqReload.status, 200);
    assert.equal(qqReload.body.status, 'restart_required');
    assert.equal(qqReload.body.restartRequired, true);
    assert.deepEqual(qqReload.body.skippedRestartRequired, ['qq_main']);

    // 3. Modify both `pulse` (hot) and `qq_main` (restart) in config, then reload target: 'all'
    const upd1 = await call('/api/apps/instances/pulse', {
      method: 'PUT',
      body: { enabled: false, hash: liveList.body.configHash },
    });
    assert.equal(upd1.status, 200);
    const upd2 = await call('/api/apps/instances/qq_main', {
      method: 'PUT',
      body: { tools: { allow: '*', deny: ['send_poke'] }, hash: upd1.body.hash },
    });
    assert.equal(upd2.status, 200);

    const allReload = await call('/api/apps/reload', { method: 'POST', body: {} });
    assert.equal(allReload.status, 200);
    assert.equal(allReload.body.target, 'all');
    assert.equal(allReload.body.status, 'done');
    assert.ok(allReload.body.changed.includes('pulse'));
    assert.ok(allReload.body.skippedRestartRequired.includes('qq_main'));
  } finally {
    await manager.stop();
    await runtime.stop();
    controlServer.closeClients();
    await new Promise<void>(resolve => controlServer.close(() => resolve()));
    store.close();
  }
}));

test('GET /api/secrets auto-discovers credentials across built-in and external multi-instance apps without revealing secrets', () => withAppsPage(async ({ call, dir }) => {
  installExternalPackage(dir, 'bilibili', true);
  installExternalPackage(dir, 'voice-tts', true);

  let hash = (await call('/api/apps')).body.configHash;
  const bili1 = await call('/api/apps/instances', {
    method: 'POST',
    body: { instanceId: 'bili_main', app: 'bilibili', enabled: true, accountId: '1001', tokenEnv: 'BILIBILI_COOKIE', hash },
  });
  assert.equal(bili1.status, 200);
  hash = bili1.body.hash;

  const bili2 = await call('/api/apps/instances', {
    method: 'POST',
    body: { instanceId: 'bili_alt', app: 'bilibili', enabled: true, accountId: '1002', tokenEnv: 'BILIBILI_ALT_COOKIE', hash },
  });
  assert.equal(bili2.status, 200);
  hash = bili2.body.hash;

  const voice = await call('/api/apps/instances', {
    method: 'POST',
    body: { instanceId: 'voice_main', app: 'voice-tts', enabled: true, tokenEnv: 'MY_VOICE_TOKEN', hash },
  });
  assert.equal(voice.status, 200);
  hash = voice.body.hash;

  // Explicitly enabling web-search (without provider override) retains backward-compatible DEEPSEEK_API_KEY discovery.
  const searchOn = await call('/api/apps/instances/web-search', {
    method: 'PUT',
    body: { enabled: true, hash },
  });
  assert.equal(searchOn.status, 200);

  const secretsRes = await call('/api/secrets');
  assert.equal(secretsRes.status, 200);
  const rawJson = JSON.stringify(secretsRes.body);
  assert.ok(!rawJson.includes('snowluma-raw-secret-token-7777'));
  assert.ok(!rawJson.includes('SESSDATA=raw-secret-bili-cookie-8888'));

  const byName = new Map<string, any>(secretsRes.body.entries.map((entry: any) => [entry.name, entry]));
  // Enabled apps surface in /api/secrets
  assert.ok(byName.get('SNOWLUMA_TOKEN')?.usedBy.includes('app:qq_main'));
  assert.equal(byName.get('SNOWLUMA_TOKEN')?.set, true);
  assert.equal(byName.get('SNOWLUMA_TOKEN')?.value, '••••7777');
  assert.ok(byName.get('DEEPSEEK_API_KEY')?.usedBy.includes('app:web-search'));
  // Disabled apps without stored secrets do not pollute /api/secrets
  assert.equal(byName.get('TELEGRAM_BOT_TOKEN'), undefined);
  assert.equal(byName.get('DISCORD_BOT_TOKEN'), undefined);

  // External multi-instance apps
  assert.ok(byName.get('BILIBILI_COOKIE')?.usedBy.includes('app:bili_main'));
  assert.equal(byName.get('BILIBILI_COOKIE')?.set, true);
  assert.ok(byName.get('BILIBILI_COOKIE')?.appRefs.some((r: any) => r.instanceId === 'bili_main' && r.origin === 'external'));
  assert.ok(byName.get('BILIBILI_ALT_COOKIE')?.usedBy.includes('app:bili_alt'));
  assert.equal(byName.get('BILIBILI_ALT_COOKIE')?.set, false);
  assert.ok(byName.get('MY_VOICE_TOKEN')?.usedBy.includes('app:voice_main'));
  assert.ok(byName.get('VOICE_TTS_API_KEY')?.usedBy.includes('app:voice_main'));
}));

function mountView(t: TestContext) {
  const { window, document } = parseHTML('<html><body><main></main></body></html>');
  const mount = document.querySelector('main')!;
  const root = document.body;
  const globals = { window, document, addEventListener() {}, removeEventListener() {} };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  t.after(() => {
    render(null, mount);
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  return { window, mount, root };
}

test('App settings translate option text while keeping the original values in fields and array rows', async t => {
  const { mount, root, window } = mountView(t);
  const { SchemaFields } = await import('../src/webui/public/pages/apps/schema.js');
  const mode = {
    type: 'string', title: 'Mode', enum: ['auto', 'manual', 'legacy'],
    enumLabels: { manual: { en: 'Manual', zh: '手动' }, auto: { en: 'Automatic', zh: '自动' } },
  };
  const schema = { type: 'object', properties: {
    mode, rows: { type: 'array', items: { type: 'object', properties: { mode } } },
    legacy: { type: 'string', enum: ['plain'] },
  } };
  let value = { mode: 'auto', rows: [{ mode: 'auto' }] };
  const show = () => render(html`<${SchemaFields} schema=${schema} validation=${{}} value=${value}
    onChange=${(next: typeof value) => { value = next; }} />`, mount);
  for (const lang of ['zh', 'en']) {
    setLang(lang);
    show();
    assert.equal(root.querySelector('#schema-legacy option')!.textContent, 'plain');
    for (const id of ['schema-mode', 'schema-rows-0-mode']) {
      const select = root.querySelector<HTMLSelectElement>('#' + id)!;
      const options = [...select.querySelectorAll('option')];
      assert.deepEqual(options.map(o => o.value), mode.enum);
      assert.deepEqual(options.map(o => o.textContent), lang === 'zh'
        ? ['自动', '手动', 'legacy'] : ['Automatic', 'Manual', 'legacy']);
      if (lang === 'zh') {
        options[1]!.selected = true;
        select.dispatchEvent(new window.Event('change', { bubbles: true }));
        show();
      }
    }
    assert.deepEqual(value, { mode: 'manual', rows: [{ mode: 'manual' }] });
  }
});

test('app dialogs load on demand, retry a failed import and keep open drafts mounted', async t => {
  const { mount, root } = mountView(t);
  setLang('en');
  const attempts: string[] = [];
  const first = deferred();
  const dialogs = dialogModule(async (suffix: string) => {
    attempts.push(suffix);
    if (attempts.length === 1) {
      await first.promise;
      throw new Error('Private loader details');
    }
    return { Editor: () => html`<input id="child" />` };
  });
  const Editor = dialogs.dialog('Editor');
  const show = (open: boolean) => act(() => {
    render(html`<div><input id="parent" />${open && html`<${Editor} />`}</div>`, mount);
  });
  await show(false);
  assert.equal(attempts.length, 0);
  const parent = root.querySelector<HTMLInputElement>('#parent')!;
  parent.value = 'unsaved settings';
  await show(true);
  assert.match(root.querySelector('[role="status"]')!.textContent!, /Loading/);
  await act(async () => { first.resolve(); await setImmediate(); });
  assert.match(root.querySelector('[role="alert"]')!.textContent!, /Could not open/);
  assert.doesNotMatch(root.textContent!, /Private loader details/);
  const retry = root.querySelector<HTMLButtonElement>('.modal-body button')!;
  assert.equal(retry.textContent, 'Retry');
  await act(() => { retry.click(); });
  await act(() => setImmediate());
  assert.deepEqual(attempts, ['', '?retry=1']);
  const child = root.querySelector<HTMLInputElement>('#child')!;
  child.value = 'unsaved edits';
  await show(true);
  assert.equal(root.querySelector<HTMLInputElement>('#child')!.value, 'unsaved edits');
  await show(false);
  assert.equal(root.querySelector<HTMLInputElement>('#parent')!.value, 'unsaved settings');
  await show(true);
  assert.ok(root.querySelector('#child'));
  assert.equal(attempts.length, 2, 'a reopened dialog reuses its loaded code');
});

test('switching from wildcard to allowlist keeps default-denied operations off until explicitly selected', t => withAppsPage(async ({ call, dir, port, configPath }) => {
  const path = join(dir, 'apps/snowluma/catalog.json');
  const catalog = JSON.parse(readFileSync(path, 'utf8'));
  catalog.defaultDeny = ['delete_msg'];
  writeFileSync(path, JSON.stringify(catalog));
  const instance = async () => (await call('/api/apps')).body.instances.find((item: any) => item.instanceId === 'qq_main');
  const before = await instance();
  const preview = inspectConfig(loadConfig(configPath));
  assert.equal(before.allowedOperationCount, catalog.actions.length - 1);
  assert.ok(preview.tools.includes('qq_main__send_group_msg'));
  assert.ok(!preview.tools.includes('qq_main__delete_msg'));

  const { mount, root, window } = mountView(t);
  const request = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) => url.startsWith('/')
    ? request(`http://127.0.0.1:${port}${url}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...init?.headers } })
    : request(url, init));
  const button = (label: string) => [...root.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;
  const checkbox = () => root.querySelector<HTMLInputElement>('input[aria-label="delete_msg"]')!;
  const open = async () => {
    const card = [...root.querySelectorAll('.app-card')].find(el => el.textContent?.includes('qq_main'))!;
    [...card.querySelectorAll('button')].find(b => b.textContent?.includes('Permissions'))!.click();
    await t.waitFor(() => assert.ok(checkbox()));
  };
  const save = async () => {
    button('Save permissions').click();
    await t.waitFor(() => assert.ok(!root.querySelector('.modal')));
  };
  render(html`<${AppsPage} />`, mount);
  await t.waitFor(() => assert.ok(root.textContent?.includes('qq_main')));
  await open();
  assert.ok(!checkbox().checked && checkbox().disabled);
  await act(() => button('Allowlist only').click());
  assert.ok(!checkbox().checked && !checkbox().disabled);
  await save();
  const saved = await instance();
  assert.ok(saved.tools.allow.includes('send_group_msg'));
  assert.ok(!saved.tools.allow.includes('delete_msg'));
  assert.deepEqual(before.toolNames, saved.toolNames);

  await open();
  await act(() => {
    checkbox().checked = true;
    checkbox().dispatchEvent(new window.Event('change'));
  });
  await save();
  assert.ok((await instance()).toolNames.includes('qq_main__delete_msg'));
}));

test('a restore clears Local Chat private views while preserving the room and unsent draft', async t => {
  const { window, mount, root } = mountView(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = mkdtempSync(join(tmpdir(), 'local-chat-restore-'));
  const database = join(dir, 'life.sqlite');
  const store = new Store(database);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const reader = new LifeReader(database);
  const memory = store.writeMemory({ kind: 'experience', fictional: true, title: 'Private memory', content: 'Memory details', importance: 5, sources: [] }, true);
  const instance = { instanceId: 'local_main', appId: 'local-chat', accountId: 'desk', name: 'Local Chat',
    views: [{ id: 'messages', title: 'Messages', layout: 'list' }], composer: { binding: 'desk-binding', platform: 'local', view: 'messages', groups: true, imageUploads: true, xray: true,
      defaultRoom: 'main', defaultSenderId: 'owner', defaultSenderName: '' }, };
  const item = { id: 'photo', roomId: 'lounge', title: 'Private photo',
    mediaRef: 'local-upload:local_main:12345678-1234-1234-1234-123456789abc.png' };
  const reads: string[] = [];
  const delayed = deferred();
  const originalId = reader.databaseId();
  let databaseId = originalId;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (options.method === 'POST') assert.ok(!('signal' in options), 'a read refresh must not cancel a write');
    if (url === '/api/control') return Response.json(handleControl(store, JSON.parse(String(options.body))));
    if (url === '/api/context/breakdown?summary=1') return Response.json(reader.contextBreakdown({ secrets: [], includeItems: false }));
    if (url.startsWith('/api/memory/')) return Response.json(reader.memory(memory.id));
    if (url.endsWith('/composer')) return Response.json({ messageId: 'pending', conversation: 'local:desk:private:lounge' });
    const roomId = new URL(url, 'http://localhost').searchParams.get('roomId')!;
    reads.push(roomId);
    const refreshing = databaseId !== originalId;
    if (refreshing) await delayed.promise;
    return Response.json({ data: { roomId, rooms: ['main', 'lounge'], items: roomId === 'lounge' && !refreshing ? [item] : [] },
      mediaRules: { route: 'local-chat', upload: ['local-upload'], audio: ['voice'], artwork: ['drawing'] } });
  });
  const show = async () => {
    const status = store.settings();
    const overview = { status, daemon: { running: true }, databaseId };
    const items = databaseId === originalId
      ? [{ type: 'system', title: 'thought_xray', text: JSON.stringify({ stage: 'prepared', runId: 'r1', recalled: [memory] }) }]
      : [];
    const live = { connected: true, status, items };
    await act(() => { render(html`<${AppViewModal} instance=${instance} live=${live} overview=${overview} />`, mount); });
    // Keep the first module load inside act so it flushes the view's effects.
    if (root.querySelector('.app-dialog-loader')) await act(async () => { await import('../src/webui/public/pages/apps/view.js'); await setImmediate(); });
    await act(() => setImmediate());
  };
  const click = async (selector: string) => act(async () => { root.querySelector<HTMLElement>(selector)!.click(); await setImmediate(); });
  const draft = () => root.querySelector<HTMLTextAreaElement>('.local-chat-composer textarea')!;
  const type = (value: string) => act(() => { draft().value = value; draft().dispatchEvent(new window.Event('input')); });
  const checkDraft = () => {
    assert.equal(root.querySelector<HTMLInputElement>('.app-view-room-input')?.value, 'lounge');
    assert.match(root.querySelector('.local-chat-target')!.textContent!, /lounge/);
    assert.equal(draft().value, 'A draft waiting in the lounge');
  };
  await show();
  handleControl(store, { args: ['pause'] });
  await show();
  await click('.local-chat-rooms .kind-pill:nth-child(3)');
  await type('Already sent');
  await act(async () => { root.querySelector('form.local-chat-composer')!.dispatchEvent(new window.Event('submit')); await setImmediate(); });
  await type('A draft waiting in the lounge');
  const generation = store.settings().generation;
  assert.match(root.querySelector('.local-chat-status button')!.textContent!, /Resume thinking/);
  await click('.local-chat-status button');
  await show();
  assert.equal(store.settings().paused, false);
  assert.ok(store.settings().generation > generation);
  assert.equal(reader.databaseId(), originalId);
  assert.equal(root.querySelector('.local-chat-status')?.getAttribute('data-reply-kind'), 'received');
  checkDraft();
  handleControl(store, { args: ['life', 'on'] });
  await show();
  checkDraft();
  assert.deepEqual(reads, ['main', 'lounge', 'lounge']);
  await click('.local-chat-xray-toggle');
  await click('.thought-xray-recall button');
  await click('.local-chat-image');
  assert.match(root.textContent!, /Memory details/);
  assert.ok(root.querySelector('.feed-lightbox img'));

  // A restore invalidates private views even when the open memory survives it.
  databaseId = 'restored';
  await show();
  assert.deepEqual(reads, ['main', 'lounge', 'lounge', 'lounge']);
  assert.equal(root.querySelector('.feed-lightbox, .local-chat-image, .mem-prose-box'), null);
  assert.doesNotMatch(root.textContent!, /Private photo|Private memory|Memory details/);
  assert.equal(root.querySelector('.local-chat-status')?.getAttribute('data-reply-kind'), 'idle');
  checkDraft();
  await act(async () => { delayed.resolve(); await setImmediate(); });
  checkDraft();
});

test('a mounted RSS view drops cards and ignores stale reads when the database is replaced', async t => {
  const { mount, root } = mountView(t);
  const instance = { instanceId: 'rss_main', appId: 'rss', name: 'RSS', views: [
    { id: 'feeds', title: 'Feeds', layout: 'list' }, { id: 'history', title: 'History', layout: 'cards' },
  ] };
  const delayed = deferred();
  let reads = 0;
  const pending: AbortSignal[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, { signal }: RequestInit) => {
    if (url.startsWith('/api/apps/rss_main/view/feeds?')) return Response.json({ data: { items: [] } });
    assert.match(url, /^\/api\/apps\/rss_main\/view\/history\?/);
    const items = ++reads === 1 ? [{ title: 'First private article' }] : reads === 2 ? [{ title: 'Second private article' }] : [];
    if (reads === 2) {
      if (signal) pending.push(signal);
      await delayed.promise;
    }
    return Response.json({ data: { items, total: items.length } });
  });
  const show = async (databaseId: string) => {
    const live = { connected: false, items: [] };
    const overview = { databaseId };
    await act(() => { render(html`<${AppViewModal} instance=${instance} live=${live} overview=${overview} />`, mount); });
    // Keep the first module load inside act so it flushes the view's effects.
    if (root.querySelector('.app-dialog-loader')) await act(async () => { await import('../src/webui/public/pages/apps/view.js'); await setImmediate(); });
    await act(() => setImmediate());
  };
  await show('original');
  await act(() => { root.querySelector<HTMLElement>('[role="tab"]:last-child')!.click(); });
  await act(() => setImmediate());
  assert.match(root.textContent!, /First private article/);
  await show('restored');
  assert.equal(reads, 2);
  assert.doesNotMatch(root.textContent!, /private article/);
  await show('restored');
  assert.equal(reads, 2, 'a poll of the same database must not discard the replacement request');
  assert.deepEqual(pending.map(signal => signal.aborted), [false]);
  await show('restored-again');
  assert.equal(reads, 3);
  assert.deepEqual(pending.map(signal => signal.aborted), [true]);
  assert.equal(root.querySelector('[role="tab"].active')?.textContent, 'History');
  await act(async () => { delayed.resolve(); await setImmediate(); });
  assert.doesNotMatch(root.textContent!, /private article/);
});

test('AppsPage, ConfigPage, and ModelsPage render cleanly in both English and Chinese against live WebUI APIs', () => withAppsPage(async ({ call, dir, port }) => {
  installExternalPackage(dir, 'bilibili', true);
  const hash = (await call('/api/apps')).body.configHash;
  const created = await call('/api/apps/instances', {
    method: 'POST',
    body: {
      instanceId: 'bili_main',
      app: 'bilibili',
      enabled: true,
      accountId: '554433',
      tokenEnv: 'BILIBILI_COOKIE',
      tools: { allow: '*', deny: ['like'] },
      hash,
    },
  });
  assert.equal(created.status, 200);

  const { parseHTML } = await import('linkedom');
  const { render } = await import('preact');
  const prevGlobals = {
    window: (globalThis as any).window,
    document: (globalThis as any).document,
    location: (globalThis as any).location,
    fetch: globalThis.fetch,
    addEventListener: (globalThis as any).addEventListener,
    removeEventListener: (globalThis as any).removeEventListener,
    history: (globalThis as any).history,
  };
  const baseFetch = globalThis.fetch;

  const { window, document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  (globalThis as any).window = window;
  (globalThis as any).document = document;
  (globalThis as any).location = { hash: '#/apps', reload() {} };
  (globalThis as any).history = { replaceState() {} };
  (globalThis as any).addEventListener = (type: string, fn: (...args: any[]) => void) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type)!.add(fn);
  };
  (globalThis as any).removeEventListener = (type: string, fn: (...args: any[]) => void) => {
    listeners.get(type)?.delete(fn);
  };
  globalThis.fetch = ((input: any, init?: any) => {
    const url = typeof input === 'string' && input.startsWith('/') ? `http://127.0.0.1:${port}${input}` : input;
    return baseFetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) },
    });
  }) as typeof fetch;

  const waitUntil = async (predicate: () => boolean, label: string, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(predicate(), `Timed out waiting for: ${label}\nHTML: ${document.getElementById('root')?.innerHTML.slice(0, 600)}`);
  };

  try {
    const lib = await import('../src/webui/public/lib.js' as any);
    const { AppsPage } = await import('../src/webui/public/pages/apps.js' as any);
    const { ConfigPage } = await import('../src/webui/public/pages/config.js' as any);
    const { ModelsPage } = await import('../src/webui/public/pages/models.js' as any);
    const mountRoot = document.getElementById('root')!;
    const root = document.body;

    for (const lang of ['en', 'zh'] as const) {
      lib.setLang(lang);

      // 1. Render AppsPage & verify cards, category bar, templates, and modals
      const sections = lib.html`<${PageSections} route=${parseRoute('#/apps')} />`;
      render(lib.html`<${AppsPage} sections=${sections} />`, mountRoot);
      await waitUntil(() => root.innerHTML.includes('qq_main'), `${lang}: qq_main card rendered`);
      const htmlText = root.innerHTML;
      assert.ok(htmlText.includes('telegram_main'), `${lang}: telegram_main card rendered`);
      assert.ok(htmlText.includes('discord_main'), `${lang}: discord_main card rendered`);
      assert.ok(htmlText.includes('bili_main'), `${lang}: external bili_main card rendered`);
      assert.equal(root.querySelector('h1')?.textContent, lang === 'zh' ? '应用' : 'Apps');
      assert.equal(root.querySelector('.apps-head [aria-selected=true]')?.textContent, lang === 'zh' ? '应用与账号' : 'Apps & accounts');
      assert.ok(root.querySelector('.apps-head a[href="#/participation"]'));
      assert.ok(htmlText.includes(lang === 'zh' ? '线上生活' : 'Social'), `${lang}: social category filter`);
      assert.ok(htmlText.includes(lang === 'zh' ? '应用市场' : 'App marketplace'), `${lang}: unified catalog tab`);
      assert.equal(root.querySelectorAll('.page-sections').length, 0, 'Apps opens directly on its own tabs');
      assert.ok(root.querySelector('.app-card a[href="#/participation/telegram/telegram_main"]'), 'disabled chat accounts can configure rules');
      assert.equal(root.querySelector('.app-card a[href*="bili_main"]'), null);

      // Verify Permissions buttons render for all 4 catalog-bearing instances (QQ, Telegram, Discord, Bilibili)
      const permLabel = lang === 'zh' ? '接口权限' : 'Permissions';
      const permButtons = [...root.querySelectorAll('button')].filter((b: any) => b.textContent.includes(permLabel));
      assert.equal(permButtons.length, 4, `${lang}: Permissions button rendered for qq_main, telegram_main, discord_main, bili_main`);

      // Open universal Permissions modal for external `bili_main`
      const biliCard = [...root.querySelectorAll('.app-card')].find((el: any) => el.textContent.includes('bili_main')) as any;
      assert.ok(biliCard, `${lang}: found bili_main card`);
      const biliPermBtn = [...biliCard.querySelectorAll('button')].find((b: any) => b.textContent.includes(permLabel)) as any;
      assert.ok(biliPermBtn);
      biliPermBtn.click();
      await waitUntil(() => root.innerHTML.includes('bili_main__read'), `${lang}: external bilibili catalog operations rendered`);
      assert.ok(root.innerHTML.includes('Bilibili App'), `${lang}: catalog source provenance rendered`);
      assert.ok(root.querySelector('.perm-table'), `${lang}: permissions table renders with .perm-table alignment class`);
      assert.ok(root.querySelector('.perm-table .perm-check-cell input[type="checkbox"]'), `${lang}: checkbox cell aligns via .perm-check-cell`);
      assert.ok(root.querySelector('.perm-table .perm-op-name'), `${lang}: operation name + frequent badge align via .perm-op-name`);
      assert.ok(root.querySelector('.perm-table td.nowrap .badge'), `${lang}: access badge renders inside nowrap cell`);

      // Close permissions modal, then open Configure on `qq_main` to verify snowluma.settings.features toggles!
      const closeBtn = root.querySelector('.modal button[aria-label]') as any;
      closeBtn?.click();
      await waitUntil(() => !root.querySelector('.modal'), `${lang}: permissions modal closed`);

      const qqCard = [...root.querySelectorAll('.app-card')].find((el: any) => el.textContent.includes('qq_main')) as any;
      assert.ok(qqCard, `${lang}: found qq_main card`);
      const editLabel = lang === 'zh' ? '配置' : 'Configure';
      const qqEditBtn = [...qqCard.querySelectorAll('button')].find((b: any) => b.textContent.includes(editLabel)) as any;
      assert.ok(qqEditBtn, `${lang}: found qq_main edit button`);
      qqEditBtn.click();
      await waitUntil(() => root.innerHTML.includes(lang === 'zh' ? '功能开关' : 'QQ Companion Features'), `${lang}: third-party features fieldset rendered`);
      assert.ok(root.innerHTML.includes('Stickers'), `${lang}: stickers toggle rendered from external app.json schema`);
      assert.ok(root.innerHTML.includes('Qzone Share'), `${lang}: qzoneShare toggle rendered from external app.json schema`);
      assert.ok(root.querySelector('.modal a[href="#/participation/qq/qq_main"]'), 'chat settings link to the saved account');

      // Close edit modal, open "+ Add instance" wizard
      (root.querySelector('.modal button[aria-label]') as any)?.click();
      await waitUntil(() => !root.querySelector('.modal'), `${lang}: edit modal closed`);
      const addLabel = lang === 'zh' ? '添加实例' : 'Add instance';
      const addBtn = [...root.querySelectorAll('.page-head button')].find((b: any) => b.textContent.includes(addLabel)) as any;
      assert.ok(addBtn, `${lang}: found Add instance button`);
      addBtn.click();
      await waitUntil(() => root.innerHTML.includes('add-instance-id'), `${lang}: Add Instance wizard rendered`);
      assert.ok(root.innerHTML.includes('bilibili'), `${lang}: external bilibili template selectable in Add Instance wizard`);
      [...root.querySelectorAll<HTMLButtonElement>('.app-picker-tile')]
        .find(tile => tile.querySelector('.mono')?.textContent === 'discord')!.click();
      await waitUntil(() => !!root.querySelector('#add-discord-intents'), `${lang}: Discord settings`);
      assert.ok(root.querySelector('.modal a[href="#/participation/discord"]'), 'rules are available before creating an account');
      const help = (key: string) => root.querySelector('#add-discord-' + key)!.closest('.field')!.querySelector('.field-help')!.textContent!;
      assert.match(help('apiBaseUrl'), lang === 'zh' ? /默认.*https:\/\/discord.com/ : /defaults to https:\/\/discord.com/);
      assert.match(help('intents'), lang === 'zh' ? /默认.*65025/ : /default 65025/);
      assert.match(help('maxFileBytes'), lang === 'zh' ? /附件.*字节/ : /bytes.*attachment/);
      const bili = [...root.querySelectorAll<HTMLButtonElement>('.app-picker-tile')]
        .find(tile => tile.querySelector('.mono')?.textContent === 'bilibili')!;
      bili.click();
      await waitUntil(() => !!root.querySelector('#add-bilibili-cookieEnv'), `${lang}: Bilibili credential field`);
      const cookie = root.querySelector<HTMLInputElement>('#add-bilibili-cookieEnv')!;
      cookie.value = 'CUSTOM_COOKIE';
      cookie.dispatchEvent(new window.Event('input', { bubbles: true }));
      await waitUntil(() => !!root.querySelector('[data-secret-env="CUSTOM_COOKIE"]'), `${lang}: custom cookie target`);
      assert.match(cookie.closest('.field')!.textContent!, lang === 'zh' ? /tokenEnv 留空/ : /tokenEnv is blank/);
      // No default is prefilled over the alias: the instance name stays blank and shows what will be used.
      const tokenEnv = root.querySelector<HTMLInputElement>('#add-token-env')!;
      assert.equal(tokenEnv.value, '');
      assert.equal(tokenEnv.getAttribute('placeholder'), 'CUSTOM_COOKIE');

      // Unmount AppsPage cleanly (clears polling interval)
      render(null, mountRoot);
      await waitUntil(() => mountRoot.innerHTML === '', `${lang}: AppsPage unmounted`);

      // 2. Render ConfigPage & verify appsDirectory + no redundant top-level nav links in secondary sidebar
      render(lib.html`<${ConfigPage} />`, mountRoot);
      await waitUntil(() => root.innerHTML.includes('field-appsDirectory'), `${lang}: ConfigPage loaded`);
      assert.equal(root.querySelector('.toc-links'), null, `${lang}: ConfigPage secondary sidebar must not duplicate primary sidebar links`);
      assert.equal(root.querySelector('.toc a[href="#/persona"], .toc a[href="#/apps"], .toc a[href="#/models"]'), null, `${lang}: ConfigPage .toc must not repeat Persona/Apps/Models links`);
      assert.ok(root.innerHTML.includes('field-appsDataDirectory'), `${lang}: appsDataDirectory field rendered`);
      assert.ok(root.innerHTML.includes('field-appReloadTimeoutMs'), `${lang}: appReloadTimeoutMs field rendered`);
      assert.ok(root.querySelector('.config-results a[href="#/participation"]')?.textContent?.includes(lang === 'zh' ? '群聊参与' : 'Group participation'));
      const fields = Array.from(root.querySelectorAll('[id^="field-life."]'), item => item.id).sort();
      assert.deepEqual(fields, ['field-life.allowFiction', 'field-life.freeTime.enabled', 'field-life.freeTime.perDay']);
      assert.equal(root.querySelector('#field-systemPromptFile'), null);
      assert.ok(!root.innerHTML.includes('field-adapters'), `${lang}: legacy adapters field removed`);
      render(null, mountRoot);
      await waitUntil(() => mountRoot.innerHTML === '', `${lang}: ConfigPage unmounted`);

      // 3. Render ModelsPage with subtab="credentials" & verify app credentials appear inside full-width .table-wrap
      render(lib.html`<${ModelsPage} subtab="credentials" />`, mountRoot);
      await waitUntil(() => root.innerHTML.includes('BILIBILI_COOKIE'), `${lang}: ModelsPage credentials loaded`);
      assert.ok(root.querySelector('.table-wrap > .credential-table'), `${lang}: credential table is wrapped in .table-wrap for full card width`);
      assert.ok(root.innerHTML.includes('app:bili_main'), `${lang}: app instance usage badge shown`);
      assert.ok(!root.innerHTML.includes('raw-secret-bili-cookie'), `${lang}: raw secret never rendered`);
      render(null, mountRoot);
      await waitUntil(() => mountRoot.innerHTML === '', `${lang}: ModelsPage unmounted`);
    }
  } finally {
    try { render(null, document.getElementById('root')!); } catch { /* ignore */ }
    (globalThis as any).window = prevGlobals.window;
    (globalThis as any).document = prevGlobals.document;
    (globalThis as any).location = prevGlobals.location;
    globalThis.fetch = prevGlobals.fetch;
    (globalThis as any).addEventListener = prevGlobals.addEventListener;
    (globalThis as any).removeEventListener = prevGlobals.removeEventListener;
    (globalThis as any).history = prevGlobals.history;
  }
}));

test('GET /api/apps detects env-only fallback credentials on disabled singletons and preserves unset rawTokenEnv in InstanceEditorModal', async () => {
  const prevModelKey = process.env.MODEL_API_KEY;
  const prevDeepseekKey = process.env.DEEPSEEK_API_KEY;
  process.env.MODEL_API_KEY = 'env-only-model-secret-4321';
  process.env.DEEPSEEK_API_KEY = 'env-only-deepseek-secret-8765';
  try {
    await withAppsPage(async ({ call, dir, port, configPath }) => {
      // Remove MODEL_API_KEY from credentials.json so it exists ONLY in process.env
      writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ version: 1, credentials: {}, changes: [] }));

      // Install external voice-tts (declares schema credential field apiKeyEnv, no traits.account)
      installExternalPackage(dir, 'voice-tts', true);

      // Create voice_main without top-level tokenEnv (relies on settings.apiKeyEnv default 'VOICE_TTS_API_KEY')
      const initial = await call('/api/apps');
      assert.equal(initial.status, 200);
      const serialized = JSON.stringify(initial.body);
      assert.ok(!serialized.includes('env-only-model-secret-4321'), 'env secret must never leak');
      assert.ok(!serialized.includes('env-only-deepseek-secret-8765'), 'env secret must never leak');

      // 1. Disabled drawing & web-search without explicit tokenEnv still detect env-only fallback credentials
      const drawing = initial.body.instances.find((i: any) => i.instanceId === 'drawing');
      assert.equal(drawing.enabled, false);
      assert.equal(drawing.rawTokenEnv, null);
      assert.equal(drawing.tokenEnv, 'MODEL_API_KEY');
      assert.equal(drawing.tokenStatus.set, true);
      assert.equal(drawing.tokenStatus.source, 'environment');
      assert.equal(drawing.tokenStatus.maskedValue, '••••4321');

      const webSearch = initial.body.instances.find((i: any) => i.instanceId === 'web-search');
      assert.equal(webSearch.enabled, false);
      assert.equal(webSearch.rawTokenEnv, null);
      assert.equal(webSearch.tokenEnv, 'DEEPSEEK_API_KEY');
      assert.equal(webSearch.tokenStatus.set, true);
      assert.equal(webSearch.tokenStatus.source, 'environment');
      assert.equal(webSearch.tokenStatus.maskedValue, '••••8765');

      // 2. Create voice_main without top-level tokenEnv and verify rawTokenEnv vs tokenEnv
      const created = await call('/api/apps/instances', {
        method: 'POST',
        body: { instanceId: 'voice_main', app: 'voice-tts', enabled: true, hash: initial.body.configHash },
      });
      assert.equal(created.status, 200);

      const afterCreate = await call('/api/apps');
      const voice = afterCreate.body.instances.find((i: any) => i.instanceId === 'voice_main');
      assert.equal(voice.tokenEnv, 'VOICE_TTS_API_KEY');
      assert.equal(voice.rawTokenEnv, null);

      // 3. Render AppsPage + InstanceEditorModal in Preact+linkedom, edit settings.apiKeyEnv -> CUSTOM_TTS_KEY, save,
      //    and verify top-level tokenEnv stays unset (never silently shadowing settings.apiKeyEnv!)
      const { parseHTML } = await import('linkedom');
      const { render } = await import('preact');
      const prevGlobals = {
        window: (globalThis as any).window,
        document: (globalThis as any).document,
        location: (globalThis as any).location,
        fetch: globalThis.fetch,
        addEventListener: (globalThis as any).addEventListener,
        removeEventListener: (globalThis as any).removeEventListener,
        history: (globalThis as any).history,
      };
      const baseFetch = globalThis.fetch;
      const { window, document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
      (globalThis as any).window = window;
      (globalThis as any).document = document;
      (globalThis as any).location = { hash: '#/apps', reload() {} };
      (globalThis as any).history = { replaceState() {} };
      (globalThis as any).addEventListener = () => {};
      (globalThis as any).removeEventListener = () => {};
      globalThis.fetch = ((input: any, init?: any) => {
        const url = typeof input === 'string' && input.startsWith('/') ? `http://127.0.0.1:${port}${input}` : input;
        return baseFetch(url, {
          ...init,
          headers: { Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) },
        });
      }) as typeof fetch;

      const waitUntil = async (predicate: () => boolean, label: string, timeoutMs = 3000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (predicate()) return;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        assert.ok(predicate(), `Timed out waiting for: ${label}`);
      };

      try {
        const lib = await import('../src/webui/public/lib.js' as any);
        const { AppsPage } = await import('../src/webui/public/pages/apps.js' as any);
        lib.setLang('en');
        const mountRoot = document.getElementById('root')!;
        const root = document.body;
        render(lib.html`<${AppsPage} />`, mountRoot);
        await waitUntil(() => root.innerHTML.includes('voice_main'), 'voice_main card rendered');

        const voiceCard = [...root.querySelectorAll('.app-card')].find((el: any) => el.textContent.includes('voice_main')) as any;
        assert.ok(voiceCard);
        const editBtn = [...voiceCard.querySelectorAll('button')].find((b: any) => b.textContent.includes('Configure')) as any;
        assert.ok(editBtn);
        editBtn.click();
        await waitUntil(() => Boolean(root.querySelector('#edit-token-env')), 'InstanceEditorModal opened');

        const topTokenInput = root.querySelector('#edit-token-env') as any;
        assert.equal(topTokenInput.value, '', 'top-level tokenEnv input must start empty when rawTokenEnv is null');
        assert.equal(topTokenInput.getAttribute('placeholder'), 'VOICE_TTS_API_KEY');

        const apiKeyEnvInput = root.querySelector('#edit-voice_main-apiKeyEnv') as any;
        assert.ok(apiKeyEnvInput, 'schema credential field apiKeyEnv rendered');
        apiKeyEnvInput.value = 'CUSTOM_TTS_KEY';
        apiKeyEnvInput.dispatchEvent(new window.Event('input', { bubbles: true }));
        await waitUntil(() => root.innerHTML.includes('CUSTOM_TTS_KEY') || Boolean(root.querySelector('#edit-voice_main-apiKeyEnv')?.closest('.field')?.querySelector('button[title="Reset to default"]')), 'apiKeyEnv input state committed');

        const saveBtn = [...root.querySelectorAll('.modal-foot button')].find((b: any) => b.textContent.includes('Save settings')) as any;
        assert.ok(saveBtn);
        saveBtn.click();
        await waitUntil(() => !root.querySelector('.modal'), 'InstanceEditorModal saved and closed');

        const savedRaw = JSON.parse(readFileSync(configPath, 'utf8'));
        assert.equal(savedRaw.apps.voice_main.tokenEnv, undefined, 'top-level tokenEnv must remain unset so it never shadows settings.apiKeyEnv');
        assert.equal(savedRaw.apps.voice_main.settings.apiKeyEnv, 'CUSTOM_TTS_KEY');

        const afterSave = await call('/api/apps');
        const updatedVoice = afterSave.body.instances.find((i: any) => i.instanceId === 'voice_main');
        assert.equal(updatedVoice.rawTokenEnv, null);
        assert.equal(updatedVoice.tokenEnv, 'CUSTOM_TTS_KEY');
      } finally {
        try { render(null, document.getElementById('root')!); } catch { /* ignore */ }
        (globalThis as any).window = prevGlobals.window;
        (globalThis as any).document = prevGlobals.document;
        (globalThis as any).location = prevGlobals.location;
        globalThis.fetch = prevGlobals.fetch;
        (globalThis as any).addEventListener = prevGlobals.addEventListener;
        (globalThis as any).removeEventListener = prevGlobals.removeEventListener;
        (globalThis as any).history = prevGlobals.history;
      }
    }, base => {
      const next = structuredClone(base);
      // Omit explicit tokenEnv on disabled drawing & web-search to exercise SINGLETON_FALLBACK_TOKENS
      delete next.apps.drawing.tokenEnv;
      next.apps.drawing.enabled = false;
      delete next.apps['web-search'].tokenEnv;
      next.apps['web-search'].enabled = false;
      return next;
    });
  } finally {
    if (prevModelKey === undefined) delete process.env.MODEL_API_KEY;
    else process.env.MODEL_API_KEY = prevModelKey;
    if (prevDeepseekKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevDeepseekKey;
  }
});

test('POST/PUT /api/apps/instances blocks enabling essential chat platforms with missing or malformed credentials while allowing drafts', () => withAppsPage(async ({ call, dir }) => {
  installExternalPackage(dir, 'qq-bot', true);
  installExternalPackage(dir, 'local-chat', true);
  let configHash = (await call('/api/apps')).body.configHash;

  // 1. Creating enabled Telegram without TELEGRAM_BOT_TOKEN -> 400 bilingual actionable error
  const tgMissing = await call('/api/apps/instances', {
    method: 'POST',
    body: { instanceId: 'tg_alt', app: 'telegram', enabled: true, accountId: '987654321', hash: configHash },
  });
  assert.equal(tgMissing.status, 400);
  assert.match(tgMissing.body.error, /TELEGRAM_BOT_TOKEN/);
  assert.match(tgMissing.body.error, /enabled: false/);
  assert.match(tgMissing.body.error, /草稿/);

  // 2. Creating disabled Telegram draft succeeds
  const tgDraft = await call('/api/apps/instances', {
    method: 'POST',
    body: { instanceId: 'tg_alt', app: 'telegram', enabled: false, accountId: '987654321', hash: configHash },
  });
  assert.equal(tgDraft.status, 200);
  configHash = tgDraft.body.hash;

  // 3. Setting malformed TELEGRAM_BOT_TOKEN (missing id:token colon format) still blocks enabling with 400
  let rev = (await call('/api/secrets')).body.revision;
  assert.equal((await call('/api/secrets', {
    method: 'PUT',
    body: { name: 'TELEGRAM_BOT_TOKEN', value: 'not-an-id-token', revision: rev },
  })).status, 200);
  const tgBadFormat = await call('/api/apps/instances/tg_alt', {
    method: 'PUT',
    body: { enabled: true, hash: configHash },
  });
  assert.equal(tgBadFormat.status, 400);
  assert.match(tgBadFormat.body.error, /id:token/);

  // 4. Setting valid id:token unlocks enabling Telegram
  rev = (await call('/api/secrets')).body.revision;
  assert.equal((await call('/api/secrets', {
    method: 'PUT',
    body: { name: 'TELEGRAM_BOT_TOKEN', value: '123456789:AAH_valid_bot_token_001', revision: rev },
  })).status, 200);
  const tgEnabled = await call('/api/apps/instances/tg_alt', {
    method: 'PUT',
    body: { enabled: true, hash: configHash },
  });
  assert.equal(tgEnabled.status, 200);
  configHash = tgEnabled.body.hash;

  // 5. QQ Bot requires QQ_BOT_SECRET when enabled, allows draft when disabled
  const qqMissing = await call('/api/apps/instances', {
    method: 'POST',
    body: { instanceId: 'qqbot_main', app: 'qq-bot', enabled: true, accountId: '102030405', hash: configHash },
  });
  assert.equal(qqMissing.status, 400);
  assert.match(qqMissing.body.error, /QQ_BOT_SECRET/);

  const qqDraft = await call('/api/apps/instances', {
    method: 'POST',
    body: { instanceId: 'qqbot_main', app: 'qq-bot', enabled: false, accountId: '102030405', hash: configHash },
  });
  assert.equal(qqDraft.status, 200);
  configHash = qqDraft.body.hash;

  // 6. Local Chat (`tokenOptional: true`) can be created enabled without any credential
  const localCreated = await call('/api/apps/instances', {
    method: 'POST',
    body: { instanceId: 'local_main', app: 'local-chat', enabled: true, accountId: 'main', hash: configHash },
  });
  assert.equal(localCreated.status, 200);
}));

test('App packages API reports bundled updates, upgrades from bundled-apps, and refuses uninstalling packages with active/referenced instances', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-webui-pkg-ops-'));
  const bundledDir = join(dir, 'bundled-apps');
  const writeBundledPkg = (id: string, version: string, multiInstance = true) => {
    const pkgDir = join(bundledDir, id);
    mkdirSync(pkgDir, { recursive: true });
    // A Local Chat without a composer comes from 0.4.0 and no longer loads, so its stand-in keeps the real manifest.
    const manifest = id === 'local-chat'
      ? { ...JSON.parse(readFileSync(new URL('../packages/local-chat/app.json', import.meta.url), 'utf8')), version, catalogFile: undefined }
      : { id, apiVersion: 3, name: `Pkg ${id}`, version, category: 'utility', traits: { multiInstance, reload: 'hot', essential: false } };
    writeFileSync(join(pkgDir, 'app.json'), JSON.stringify(manifest, null, 2));
    writeFileSync(join(pkgDir, 'index.mjs'), `export default { version: ${JSON.stringify(version)}, setup() {} };\n`);
  };
  writeBundledPkg('demo-tool', '1.0.0');
  writeBundledPkg('side-tool', '1.0.0');

  const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, base.personaFile), 'Qiuyue.\n');
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify(base, null, 2) + '\n');
  writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ version: 1, credentials: { MODEL_API_KEY: 'sk-test' }, changes: [] }));

  const app = new WebUi(configPath, token, WebUi.paths(configPath), { bundledAppsDir: bundledDir });
  const server = await app.listen('127.0.0.1', 0);
  const port = (server.address() as AddressInfo).port;
  const call: CallFn = async (path, init = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: init.method ?? 'GET',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.method && init.method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
      body: init.body === undefined ? (init.method && init.method !== 'GET' ? '{}' : undefined) : JSON.stringify(init.body),
    });
    const text = await response.text();
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* ignore */ }
    return { status: response.status, body };
  };

  try {
    // 1. Install demo-tool v1.0.0 from bundled-apps
    const inst = await call('/api/apps/packages/install', { method: 'POST', body: { source: 'demo-tool' } });
    assert.equal(inst.status, 200);
    assert.equal(inst.body.installed.manifest.version, '1.0.0');

    let pkgs = await call('/api/apps/packages');
    assert.equal(pkgs.status, 200);
    let demoPkg = pkgs.body.installed.find((p: any) => p.id === 'demo-tool');
    assert.equal(demoPkg.bundledVersion, '1.0.0');
    assert.equal(demoPkg.updateAvailable, false);

    // 2. Ship bundled v1.2.0 -> both /api/apps/packages and /api/apps report updateAvailable: true
    writeBundledPkg('demo-tool', '1.2.0');
    pkgs = await call('/api/apps/packages');
    demoPkg = pkgs.body.installed.find((p: any) => p.id === 'demo-tool');
    assert.equal(demoPkg.bundledVersion, '1.2.0');
    assert.equal(demoPkg.updateAvailable, true);

    const appsBefore = await call('/api/apps');
    const demoTpl = appsBefore.body.templates.find((tpl: any) => tpl.id === 'demo-tool');
    assert.equal(demoTpl.bundledVersion, '1.2.0');
    assert.equal(demoTpl.updateAvailable, true);

    // 3. Auth/validation checks on upgrade & delete
    assert.equal((await call('/api/apps/packages/upgrade', { method: 'POST', body: {}, headers: { Authorization: '' } })).status, 401);
    assert.equal((await call('/api/apps/packages/upgrade', { method: 'POST', body: { target: 'workspace' } })).status, 400);
    assert.equal((await call('/api/apps/packages/upgrade', { method: 'POST', body: { target: '../bad' } })).status, 400);
    assert.equal((await call('/api/apps/packages/workspace', { method: 'DELETE', body: {} })).status, 400);

    // The WebUI confirms specific version transitions, never CLI-style blanket reinstalls.
    const route = '/api/apps/packages/upgrade';
    const demo = { id: 'demo-tool', currentVersion: '1.0.0', bundledVersion: '1.2.0' };
    const upgrade = (targets: unknown[]) => call(route, { method: 'POST', body: { confirm: true, targets } });
    const localDir = join(dir, 'local-source');
    mkdirSync(localDir);
    writeFileSync(join(localDir, 'index.mjs'), 'export default {};');
    writeFileSync(join(localDir, 'app.json'), JSON.stringify({ id: 'alternate', apiVersion: 3, version: '1.0.0' }));
    const install = async (source: string) => assert.equal((await call('/api/apps/packages/install', { method: 'POST', body: { source } })).status, 200);
    await install(localDir);
    writeFileSync(join(localDir, 'index.mjs'), 'export default { changed: true };');
    writeBundledPkg('alternate', '1.2.0');
    writeBundledPkg('newer', '2.0.0');
    await install('newer');
    writeBundledPkg('newer', '1.0.0');
    await install('side-tool');
    const lockPath = join(dir, 'apps', '.qiuyue-apps.lock.json');
    const before = readFileSync(lockPath, 'utf8');
    for (const body of [{}, { target: 'all' }, { targets: [demo] }, { confirm: true, targets: [] }, { confirm: true, targets: ['all'] }]) {
      assert.equal((await call(route, { method: 'POST', body })).status, 400, JSON.stringify(body));
    }
    const offered = (await call('/api/apps/packages')).body.installed.filter((pkg: any) => pkg.updateAvailable);
    assert.deepEqual(offered.map((pkg: any) => pkg.id), ['demo-tool']);
    assert.equal((await call('/api/apps')).body.templates.find((tpl: any) => tpl.id === 'alternate').updateAvailable, false);
    for (const stale of [
      { ...demo, id: 'alternate' }, { ...demo, id: 'side-tool', bundledVersion: '1.0.0' },
      { id: 'newer', currentVersion: '2.0.0', bundledVersion: '1.0.0' },
    ]) assert.equal((await upgrade([demo, stale])).status, 409);
    writeBundledPkg('demo-tool', '1.3.0');
    assert.equal((await upgrade([demo])).status, 409);
    writeBundledPkg('demo-tool', '1.2.0');
    assert.equal((await upgrade([{ ...demo, currentVersion: '0.9.0' }])).status, 409);
    assert.equal(readFileSync(lockPath, 'utf8'), before);
    const upgraded = await upgrade([demo]);
    assert.equal((await upgrade([demo])).status, 409);
    const after = JSON.parse(readFileSync(lockPath, 'utf8'));
    for (const id of ['alternate', 'newer', 'side-tool']) assert.deepEqual(after.apps[id], JSON.parse(before).apps[id]);
    assert.equal(readFileSync(join(dir, 'apps/alternate/index.mjs'), 'utf8'), 'export default {};');
    assert.equal(upgraded.status, 200);
    assert.equal(upgraded.body.failed.length, 0);
    assert.equal(upgraded.body.upgraded.length, 1);
    assert.equal(upgraded.body.upgraded[0].manifest.version, '1.2.0');

    pkgs = await call('/api/apps/packages');
    demoPkg = pkgs.body.installed.find((p: any) => p.id === 'demo-tool');
    assert.equal(demoPkg.manifest.version, '1.2.0');
    assert.equal(demoPkg.bundledVersion, '1.2.0');
    assert.equal(demoPkg.updateAvailable, false);

    // Upgrade legacy installations from this release's real self-contained bundles.
    const { packageApp } = await import('../packages/build.mjs');
    const changed = ['discord', 'telegram', 'qq-bot', 'local-chat', 'voice-tts', 'music', 'bilibili', 'xiaohongshu', 'mcp-bridge', 'youtube', 'rss'];
    for (const id of changed) {
      writeBundledPkg(id, '1.0.0');
      await install(id);
      await packageApp(id, join(bundledDir, id));
    }
    const ready = (await call('/api/apps/packages')).body.installed.filter((pkg: any) => pkg.updateAvailable);
    assert.deepEqual(ready.map((pkg: any) => pkg.id).sort(), changed.slice().sort());
    const migrated = await upgrade(ready.map((pkg: any) => ({
      id: pkg.id, currentVersion: pkg.manifest.version, bundledVersion: pkg.bundledVersion,
    })));
    assert.equal(migrated.status, 200);
    assert.deepEqual(migrated.body.failed, []);
    const expectedVersions: Record<string, string> = Object.fromEntries(changed.map(id => [
      id, JSON.parse(readFileSync(new URL(`../packages/${id}/app.json`, import.meta.url), 'utf8')).version,
    ]));
    for (const id of changed) {
      const dest = join(dir, 'apps', id);
      assert.equal(JSON.parse(readFileSync(join(dest, 'app.json'), 'utf8')).version, expectedVersions[id]);
      assert.deepEqual(readFileSync(join(dest, 'index.mjs')), readFileSync(join(bundledDir, id, 'index.mjs')));
    }

    // Selectively upgrade older packages while leaving one current package installed.
    const updatedFrom101 = Object.entries(expectedVersions)
      .filter(([id, version]) => id !== 'rss' && version !== '1.0.1')
      .map(([id]) => id)
      .sort();
    for (const id of updatedFrom101) {
      writeBundledPkg(id, '1.0.1');
      await install(id);
      await packageApp(id, join(bundledDir, id));
    }
    const additions = (await call('/api/apps/packages')).body.installed.filter((pkg: any) => pkg.updateAvailable);
    assert.deepEqual(additions.map((pkg: any) => pkg.id).sort(), updatedFrom101);
    const selected = additions.map((pkg: any) => ({ id: pkg.id, currentVersion: '1.0.1', bundledVersion: expectedVersions[pkg.id] }));
    const updateOne = await upgrade([selected[0]]);
    assert.equal(updateOne.status, 200);
    assert.equal(updateOne.body.upgraded.length, 1);
    const updateRest = await upgrade(selected.slice(1));
    assert.equal(updateRest.status, 200);
    assert.equal(updateRest.body.upgraded.length, selected.length - 1);
    const finished = (await call('/api/apps/packages')).body.installed;
    assert.deepEqual(finished.filter((pkg: any) => pkg.updateAvailable), []);
    assert.equal(finished.find((pkg: any) => pkg.id === 'rss').manifest.version, expectedVersions.rss);

    // 5. Create an enabled instance referencing demo-tool -> DELETE /api/apps/packages/demo-tool MUST refuse with 409 (even with force: true)
    let configHash = (await call('/api/apps')).body.configHash;
    const createdInst = await call('/api/apps/instances', {
      method: 'POST',
      body: { instanceId: 'demo_one', app: 'demo-tool', enabled: true, hash: configHash },
    });
    assert.equal(createdInst.status, 200);
    configHash = createdInst.body.hash;

    const delEnabled = await call('/api/apps/packages/demo-tool', { method: 'DELETE', body: {} });
    assert.equal(delEnabled.status, 409);
    assert.match(delEnabled.body.error, /demo_one/);

    const delEnabledForce = await call('/api/apps/packages/demo-tool', { method: 'DELETE', body: { force: true } });
    assert.equal(delEnabledForce.status, 409);

    // 6. Disable instance (still referenced in config.json) -> DELETE without force refused (409)
    const disabledInst = await call('/api/apps/instances/demo_one', {
      method: 'PUT',
      body: { enabled: false, hash: configHash },
    });
    assert.equal(disabledInst.status, 200);
    configHash = disabledInst.body.hash;

    const delDisabled = await call('/api/apps/packages/demo-tool', { method: 'DELETE', body: {} });
    assert.equal(delDisabled.status, 409);

    // 7. Remove instance entry -> DELETE /api/apps/packages/demo-tool succeeds (200), preserving data/apps/
    mkdirSync(join(dir, 'data/apps/demo_one'), { recursive: true });
    writeFileSync(join(dir, 'data/apps/demo_one/keep.txt'), 'preserve me\n');
    const delInst = await call('/api/apps/instances/demo_one', { method: 'DELETE', body: { hash: configHash } });
    assert.equal(delInst.status, 200);

    const delPkg = await call('/api/apps/packages/demo-tool', { method: 'DELETE', body: {} });
    assert.equal(delPkg.status, 200);
    assert.equal(delPkg.body.removed.id, 'demo-tool');
    assert.equal(delPkg.body.removed.removedLockEntry, true);
    assert.equal(readFileSync(join(dir, 'data/apps/demo_one/keep.txt'), 'utf8'), 'preserve me\n');

    // Removing again returns 404
    const delAgain = await call('/api/apps/packages/demo-tool', { method: 'DELETE', body: {} });
    assert.equal(delAgain.status, 404);
  } finally {
    app.close();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function waitUntil(predicate: () => boolean, label: string, root?: Element, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(predicate(), `Timed out waiting for: ${label}${root ? `\nDOM: ${root.innerHTML.slice(0, 800)}` : ''}`);
}

test('apps.js pure helpers validate safeAudioUrl, accountIdGuidance, object auto-IDs, required creds, and external-service hints', t => {
  mountView(t);
  // 1. safeAudioUrl allows strict same-origin view media routes only
  assert.equal(
    safeAudioUrl('/api/apps/sound_main/view/clips/media/clip%3A123'),
    '/api/apps/sound_main/view/clips/media/clip%3A123',
  );
  assert.equal(
    appViewAudioUrl('sound_main', { id: 'clips', mediaCommand: 'read_media' }, { mediaId: 'clip:123' }),
    '/api/apps/sound_main/view/clips/media/clip%3A123',
  );
  assert.equal(appViewAudioUrl('sound_main', { id: 'clips', mediaCommand: 'read_media' }, { mediaId: '../secret' }), '');
  assert.equal(appViewAudioUrl('sound_main', { id: 'clips', mediaCommand: 'read_media' }, { mediaId: 'a/b' }), '');
  assert.equal(appViewAudioUrl('sound_main', { id: 'clips' }, { mediaId: 'clip:123' }), '', 'without mediaCommand, mediaId must not invent a URL');
  assert.equal(appViewAudioUrl('sound_main', { id: 'clips', mediaCommand: 'read_media' }, { url: '/api/apps/sound_main/view/clips/media/clip' }), '', 'an item URL is never played');
  for (const bad of [
    'https://audio.example.com/preview.m4a',
    '/api/apps/../secrets',
    '/api/apps/voice_main/view/clips/media/..%2fsecrets',
    '/api/apps/voice_main/view/clips/media/%2e%2e/secrets',
    '/api/apps/voice_main/other/clip',
    '/api/apps/voice_main/view/clips/media/clip?foo=bar',
    '/api/apps/voice_main/view/clips/media/clip#hash',
    '//evil.example/a.mp3',
    'javascript:alert(1)',
    'data:audio/mp3;base64,AAA',
    'file:///etc/passwd',
    'https://user:pass@example.com/a.mp3',
  ]) {
    assert.equal(safeAudioUrl(bad), '', `must reject unsafe audio URL: ${bad}`);
  }
  assert.equal(safeExternalUrl('/api/apps/voice_main/view/library/media/voice%3A12345678-1234-1234-1234-123456789abc'), '');

  // 2. accountIdGuidance returns human-readable examples & guidance without raw regex patterns
  for (const lang of ['en', 'zh'] as const) {
    setLang(lang);
    for (const [platform, pattern] of [
      ['discord', '^[1-9][0-9]{16,20}$'],
      ['telegram', '^[1-9][0-9]{0,19}$'],
      ['qqbot', '^[0-9]{5,20}$'],
      ['local', '^[a-zA-Z0-9_-]{1,32}$'],
    ] as const) {
      const guide = accountIdGuidance({ platform, accountIdPattern: pattern, required: true });
      assert.ok(guide.placeholder && !guide.placeholder.includes('^') && !guide.placeholder.includes('['), `${lang}/${platform} placeholder must be human-readable`);
      assert.ok(guide.help && !guide.help.includes(pattern), `${lang}/${platform} help must not dump raw regex`);
      assert.ok(guide.invalidError && !guide.invalidError.includes(pattern), `${lang}/${platform} error must not dump raw regex`);
    }
  }
  setLang('en');

  // 3. generateShortObjectId generates compliant short IDs from title or URL and deduplicates
  const rssIdProp = { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,48}$' };
  assert.equal(generateShortObjectId({ title: 'Hacker News', url: 'https://hnrss.org/frontpage' }, [], rssIdProp), 'hacker_news');
  assert.equal(generateShortObjectId({ title: 'Hacker News', url: 'https://hnrss.org/frontpage' }, ['hacker_news'], rssIdProp), 'hacker_news_2');
  assert.equal(generateShortObjectId({ title: '科技博客', url: 'https://example.org/tech/rss.xml' }, [], rssIdProp), 'example_org_tech');
  assert.equal(generateShortObjectId({ url: 'https://www.example.com/feed.xml' }, [], rssIdProp), 'example_com');
  assert.match(generateShortObjectId({ title: '纯中文无链接' }, [], rssIdProp), /^[a-zA-Z0-9_-]{1,48}$/);

  // 4. externalServiceHint & requiresCredentialToEnable
  const management = (id: string) => JSON.parse(readFileSync(new URL(`../packages/${id}/app.json`, import.meta.url), 'utf8')).management;
  assert.ok(externalServiceHint('social', management('xiaohongshu')));
  assert.ok(externalServiceHint('bridge', management('mcp-bridge')));
  assert.ok(externalServiceHint('bridge'));
  assert.equal(externalServiceHint('social', management('rss')), '');
  assert.equal(externalServiceHint('workspace'), '');

  assert.equal(requiresCredentialToEnable({
    traits: { essential: true, account: { platform: 'qqbot', required: true, defaultTokenEnv: 'QQ_BOT_SECRET' } },
    effectiveEssential: true,
    effectiveTokenEnv: 'QQ_BOT_SECRET',
  }), true);
  assert.equal(requiresCredentialToEnable({
    traits: { essential: false, account: { platform: 'local', required: true, tokenOptional: true } },
    effectiveEssential: false,
    effectiveTokenEnv: '',
  }), false);
});

test('inline secret entry, human-readable guidance, and missing-secret crash guard work end-to-end in AddInstanceModal and InstanceEditorModal', t => withAppsPage(async ({ call, dir, port, configPath }) => {
  installExternalPackage(dir, 'qq-bot', true);
  installExternalPackage(dir, 'bilibili', true);

  const { mount, root, window } = mountView(t);
  const request = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) => url.startsWith('/')
    ? request(`http://127.0.0.1:${port}${url}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...init?.headers } })
    : request(url, init));
  setLang('en');

  const inputValue = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    await act(async () => {
      el.value = value;
      el.dispatchEvent(new window.Event('input', { bubbles: true }));
      await setImmediate();
    });
  };
  const clickButton = async (predicate: (btn: HTMLButtonElement) => boolean, scope: ParentNode = root) => {
    const btn = [...scope.querySelectorAll<HTMLButtonElement>('button')].find(predicate);
    assert.ok(btn, 'expected matching button');
    await act(async () => {
      btn.click();
      await setImmediate();
    });
    return btn;
  };

  render(html`<div><${AppsPage} /><${Toasts} /></div>`, mount);
  await waitUntil(() => Boolean(root.textContent?.includes('qq_main')), 'qq_main rendered', root);

  // 1. Open "+ Add instance" and select QQ Bot
  await clickButton(b => Boolean(b.textContent?.includes('Add instance')), root.querySelector('.page-head')!);
  await waitUntil(() => Boolean(root.querySelector('#add-instance-id')), '#add-instance-id rendered', root);
  await clickButton(b => Boolean(b.classList.contains('app-picker-tile') && b.textContent?.includes('qq-bot')));

  // Account ID uses human-readable example placeholder (never raw regex)
  const addAccountInput = root.querySelector<HTMLInputElement>('#add-account-id')!;
  assert.ok(addAccountInput);
  assert.equal(addAccountInput.getAttribute('placeholder'), 'e.g. 102030405');
  assert.doesNotMatch(root.querySelector('.modal')!.textContent!, /\^\[0-9\]\{5,20\}\$/);

  // Missing QQ_BOT_SECRET shows crash-prevention guard banner and blocks creating enabled instance
  assert.ok(root.querySelector('.app-cred-guard'), 'missing required credential guard must appear');
  const createBtn = [...root.querySelectorAll<HTMLButtonElement>('.modal-foot button')].find(b => b.textContent?.includes('Create instance'))!;
  assert.equal(createBtn.disabled, true, 'must block creating enabled essential chat app without secret');

  // Switch to disabled draft -> submit succeeds and toast MUST NOT urge restarting the daemon
  await clickButton(b => Boolean(b.textContent?.includes('Switch to disabled draft')), root.querySelector('.app-cred-guard')!);
  const draftBtn = [...root.querySelectorAll<HTMLButtonElement>('.modal-foot button')].find(b => b.textContent?.includes('Save as draft'))!;
  assert.equal(draftBtn.disabled, false);
  await act(async () => { draftBtn.click(); await setImmediate(); });
  await waitUntil(() => !root.querySelector('.modal'), 'AddInstanceModal closed after draft save', root);

  const toastText = root.querySelector('.toasts')?.textContent ?? '';
  assert.match(toastText, /disabled draft/i);
  assert.doesNotMatch(toastText, /Restart the daemon/i, 'saving a disabled draft must never urge restarting');

  const afterDraft = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(afterDraft.apps.qqbot_main.enabled, false);

  // 2. Open Configure (InstanceEditorModal) on qqbot_main, enable it, fill QQ_BOT_SECRET inline, never echo plaintext
  await waitUntil(() => Boolean(root.textContent?.includes('qqbot_main')), 'qqbot_main card rendered', root);
  const qqCard = [...root.querySelectorAll('.app-card')].find(el => el.textContent?.includes('qqbot_main'))!;
  await clickButton(b => Boolean(b.textContent?.includes('Configure')), qqCard);
  await waitUntil(() => Boolean(root.querySelector('#edit-enabled')), 'InstanceEditorModal opened', root);

  // Toggle enabled -> guard appears and blocks save until secret is entered
  await act(async () => {
    const toggle = root.querySelector<HTMLInputElement>('#edit-enabled')!;
    toggle.checked = true;
    toggle.dispatchEvent(new window.Event('change', { bubbles: true }));
    await setImmediate();
  });
  assert.ok(root.querySelector('.app-cred-guard'));
  const editSaveBtn = () => [...root.querySelectorAll<HTMLButtonElement>('.modal-foot button')].find(b => b.textContent?.includes('Save settings'))!;
  assert.equal(editSaveBtn().disabled, true);

  // Open inline secret editor via guard button and save QQ_BOT_SECRET
  await clickButton(b => Boolean(b.textContent?.includes('Enter QQ_BOT_SECRET')), root.querySelector('.app-cred-guard')!);
  const secretInput = root.querySelector<HTMLInputElement>('.inline-secret-input')!;
  assert.ok(secretInput);
  assert.equal(secretInput.getAttribute('type'), 'password');
  const rawSecret = 'qq-secret-value-never-echo-9988';
  await inputValue(secretInput, rawSecret);
  await clickButton(b => b.textContent?.trim() === 'Save secret', root.querySelector('.inline-secret-box')!);
  await waitUntil(() => !root.querySelector('.inline-secret-box'), 'inline secret box closed', root);

  // Plaintext secret MUST NOT appear anywhere in DOM; status badge refreshes to Set + masked preview
  assert.ok(!root.innerHTML.includes(rawSecret), 'saved plaintext secret must never be echoed in DOM');
  assert.match(root.querySelector('[data-secret-env="QQ_BOT_SECRET"]')!.textContent!, /Set/);
  assert.match(root.querySelector('[data-secret-env="QQ_BOT_SECRET"]')!.textContent!, /9988/);
  assert.equal(root.querySelector('.app-cred-guard'), null, 'guard must clear once required secret is set');

  // Enter valid AppID and save enabled instance cleanly
  await inputValue(root.querySelector<HTMLInputElement>('#edit-account')!, '102030405');
  assert.equal(editSaveBtn().disabled, false);
  await act(async () => { editSaveBtn().click(); await setImmediate(); });
  await waitUntil(() => !root.querySelector('.modal'), 'InstanceEditorModal closed after save', root);

  const savedCfg = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(savedCfg.apps.qqbot_main.enabled, true);
  assert.equal(savedCfg.apps.qqbot_main.accountId, '102030405');

  // 3. Verify extra schema credential: true field (e.g. bilibili cookieEnv) also supports inline save
  const hash = (await call('/api/apps')).body.configHash;
  assert.equal((await call('/api/apps/instances', {
    method: 'POST',
    body: { instanceId: 'bili_inline', app: 'bilibili', enabled: true, settings: { cookieEnv: 'EXTRA_APP_SECRET' }, hash },
  })).status, 200);
  render(null, mount);
  render(html`<div><${AppsPage} /><${Toasts} /></div>`, mount);
  await waitUntil(() => Boolean(root.textContent?.includes('bili_inline')), 'bili_inline card rendered', root);
  const biliCard = [...root.querySelectorAll('.app-card')].find(el => el.textContent?.includes('bili_inline'))!;
  await clickButton(b => Boolean(b.textContent?.includes('Configure')), biliCard);
  await waitUntil(() => Boolean(root.querySelector('[data-secret-env="EXTRA_APP_SECRET"]')), 'EXTRA_APP_SECRET control rendered', root);
  const extraWrap = root.querySelector('[data-secret-env="EXTRA_APP_SECRET"]')!;
  await clickButton(b => Boolean(b.textContent?.includes('Enter secret')), extraWrap);
  const extraInput = extraWrap.querySelector<HTMLInputElement>('.inline-secret-input')!;
  const extraRaw = 'extra-schema-secret-5566';
  await inputValue(extraInput, extraRaw);
  await clickButton(b => b.textContent?.trim() === 'Save secret', extraWrap);
  await waitUntil(() => /Set/.test(root.querySelector('[data-secret-env="EXTRA_APP_SECRET"]')?.textContent ?? ''), 'EXTRA_APP_SECRET marked Set', root);
  assert.ok(!root.innerHTML.includes(extraRaw), 'extra schema secret must never echo plaintext');
  render(null, mount);
}));

test('A third-party text detail view clicks files to read Markdown with nextOffset pagination, external link interception, and offline hint', async t => {
  const { mount, root, window } = mountView(t);
  setLang('en');
  const invoked: Array<{ cmd: string; args: unknown }> = [];
  (window as any).__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args: unknown) => {
      invoked.push({ cmd, args });
      return null;
    },
  };

  const readUrls: string[] = [];
  let offlineMode = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.startsWith('/api/apps/manuals/view/files?')) {
      return Response.json({
        data: {
          items: [
            { id: 'notes/plan.md', title: 'Study Plan', subtitle: 'notes/plan.md', meta: '120 B · .md', updatedAt: 1700000000000 },
            { id: 'notes/raw.txt', title: 'notes/raw.txt', subtitle: 'notes/raw.txt', meta: '32 B · .txt', updatedAt: 1700000000000 },
          ],
          total: 2,
          totalBytes: 152,
        },
      });
    }
    if (url.startsWith('/api/apps/manuals/read?')) {
      readUrls.push(url);
      if (offlineMode) {
        return new Response(JSON.stringify({ error: 'The daemon is offline.' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const parsed = new URL(url, 'http://localhost');
      assert.equal(parsed.searchParams.get('view'), 'files');
      const offset = Number(parsed.searchParams.get('offset') ?? '0');
      if (offset === 0) {
        return Response.json({
          instanceId: 'manuals',
          appId: 'manuals',
          data: {
            id: 'notes/plan.md',
            path: 'notes/plan.md',
            title: 'Study Plan',
            content: '# Study Plan\n\nCheck [docs](https://example.org/docs) and <script>alert(1)</script>.\n\nPart 1.',
            totalChars: 92,
            offset: 0,
            truncated: true,
            nextOffset: 76,
            bytes: 120,
            updatedAt: 1700000000000,
          },
        });
      }
      return Response.json({
        instanceId: 'manuals',
        appId: 'manuals',
        data: {
          id: 'notes/plan.md',
          path: 'notes/plan.md',
          title: 'Study Plan',
          content: '\n\n## Part 2\n\nDone!',
          totalChars: 92,
          offset: 76,
          truncated: false,
          nextOffset: null,
          bytes: 120,
          updatedAt: 1700000000000,
        },
      });
    }
    return Response.json({});
  });

  const instance = {
    instanceId: 'manuals',
    appId: 'manuals',
    name: 'Example notes',
    category: 'utility',
    views: [{ id: 'files', title: 'Documents', layout: 'list', manageCommand: 'view', detail: { kind: 'text', manageCommand: 'read' } }],
  };
  await act(async () => {
    render(html`<${AppViewModal} instance=${instance} overview=${{ daemon: { running: true } }} />`, mount);
    await setImmediate();
  });
  await t.waitFor(() => assert.ok(root.textContent?.includes('Study Plan')));

  // Click file to open TextDetailModal (mounted in document.body Portal)
  const fileBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Study Plan'))!;
  await act(() => { fileBtn.click(); });
  await act(async () => { await import('../src/webui/public/pages/apps/text-detail.js'); await setImmediate(); });
  await act(() => setImmediate());
  await t.waitFor(() => assert.ok(root.querySelector('.app-text-reader-modal h1')));

  const readerModal = root.querySelector('.app-text-reader-modal')!;
  assert.equal(readerModal.querySelector('h1')?.textContent, 'Study Plan');
  assert.ok(readerModal.textContent?.includes('notes/plan.md'));
  assert.ok(readerModal.textContent?.includes('120 B'));
  assert.equal(readerModal.querySelector('script'), null, 'raw HTML in manuals markdown must remain inert');

  // External link inside rendered Markdown routes through Tauri openExternalUrl IPC
  const mdLink = readerModal.querySelector<HTMLAnchorElement>('.app-text-reader-body a[href="https://example.org/docs"]')!;
  assert.ok(mdLink);
  await act(async () => { mdLink.click(); await setImmediate(); });
  assert.deepEqual(invoked, [{ cmd: 'open_external_url', args: { url: 'https://example.org/docs' } }]);

  // Click "Load more" -> fetches offset=76 and appends Part 2
  const moreBtn = [...readerModal.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Load more')!;
  assert.ok(moreBtn);
  await act(async () => { moreBtn.click(); await setImmediate(); });
  await waitUntil(() => readerModal.querySelector('.app-text-reader-body h2')?.textContent === 'Part 2', 'Part 2 appended in manuals reader', readerModal);
  assert.ok(readUrls.some(u => u.includes('path=notes%2Fplan.md') && !u.includes('offset=')));
  assert.ok(readUrls.some(u => u.includes('path=notes%2Fplan.md') && u.includes('offset=76')));
  assert.equal(readUrls.filter(u => u.includes('offset=76')).length, 1, 'Load more must not fire duplicate requests');

  // Close reader, simulate offline 503 on second file -> clear offline hint shown
  const closeReader = readerModal.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
  await act(async () => { closeReader.click(); await setImmediate(); });
  await t.waitFor(() => assert.equal(root.querySelector('.app-text-reader-modal'), null));

  offlineMode = true;
  const rawBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('notes/raw.txt'))!;
  await act(async () => { rawBtn.click(); await setImmediate(); });
  await t.waitFor(() => assert.match(root.querySelector('.app-text-reader-modal')?.textContent ?? '', /daemon is offline/i));
});

test('generic audio AppView renders <audio> from declarative mediaCommand + mediaId without app-specific routing and drops unsafe mediaIds', async t => {
  const { mount, root } = mountView(t);
  setLang('en');
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    data: {
      items: [
        { id: 'c1', title: 'Generic clip', subtitle: 'ogg', mediaId: 'clip:alpha-1' },
        { id: 'c2', title: 'Traversal mediaId', mediaId: '../secrets' },
        { id: 'c3', title: 'Slash mediaId', mediaId: 'sub/clip' },
        { id: 'c4', title: 'Unavailable clip' },
      ],
      total: 4,
    },
  }));

  const instance = {
    instanceId: 'radio_main',
    appId: 'custom-radio',
    name: 'Custom Radio',
    category: 'creative',
    views: [{ id: 'clips', title: 'Clips', layout: 'audio', manageCommand: 'view', mediaCommand: 'read_media' }],
  };
  await act(async () => {
    render(html`<${AppViewModal} instance=${instance} />`, mount);
    await setImmediate();
  });
  await t.waitFor(() => assert.ok(root.textContent?.includes('Generic clip')));

  const players = [...root.querySelectorAll<HTMLAudioElement>('audio.app-view-audio-player')];
  assert.equal(players.length, 1, 'only validated mediaId should render <audio>');
  assert.equal(players[0]!.getAttribute('src'), '/api/apps/radio_main/view/clips/media/clip%3Aalpha-1');
});

test('AppsPage renders official package update banner, upgrades packages, and handles uninstall confirmation & 409 conflicts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-webui-pkg-ui-'));
  const bundledDir = join(dir, 'bundled-apps');
  const writeBundledPkg = (id: string, version: string) => {
    const pkgDir = join(bundledDir, id);
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'app.json'), JSON.stringify({
      id,
      apiVersion: 3,
      name: `Official ${id}`,
      version,
      category: 'utility',
      traits: { multiInstance: true, reload: 'hot', essential: false },
    }, null, 2));
    writeFileSync(join(pkgDir, 'index.mjs'), `export default { version: ${JSON.stringify(version)}, setup() {} };\n`);
  };
  writeBundledPkg('demo-tool', '1.0.0');

  const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, base.personaFile), 'Qiuyue.\n');
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify(base, null, 2) + '\n');
  writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ version: 1, credentials: { MODEL_API_KEY: 'sk-test' }, changes: [] }));

  const app = new WebUi(configPath, token, WebUi.paths(configPath), { bundledAppsDir: bundledDir });
  const server = await app.listen('127.0.0.1', 0);
  const port = (server.address() as AddressInfo).port;
  const baseFetch = globalThis.fetch;
  const call: CallFn = async (path, init = {}) => {
    const response = await baseFetch(`http://127.0.0.1:${port}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.method && init.method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body === undefined ? (init.method && init.method !== 'GET' ? '{}' : undefined) : JSON.stringify(init.body),
    });
    return { status: response.status, body: await response.json() };
  };

  try {
    // Install demo-tool v1.0.0 and then bump bundled version to 1.2.0
    assert.equal((await call('/api/apps/packages/install', { method: 'POST', body: { source: 'demo-tool' } })).status, 200);
    writeBundledPkg('demo-tool', '1.2.0');

    // A local edit after listing must block stale confirmation, but must not prevent
    // updating other verified apps on the next read.
    writeBundledPkg('edited', '1.0.0');
    assert.equal((await call('/api/apps/packages/install', { method: 'POST', body: { source: 'edited' } })).status, 200);
    writeBundledPkg('edited', '1.2.0');
    const prior = (await call('/api/apps/packages')).body.installed;
    const targets = prior.filter((pkg: any) => pkg.updateAvailable).map((pkg: any) => ({
      id: pkg.id, currentVersion: pkg.manifest.version, bundledVersion: pkg.bundledVersion,
    }));
    assert.deepEqual(targets.map((item: any) => item.id).sort(), ['demo-tool', 'edited']);
    const path = join(dir, 'apps/edited/index.mjs');
    const modified = readFileSync(path, 'utf8') + '\n// kept local edit';
    writeFileSync(path, modified);
    const post = (items: any[]) => call('/api/apps/packages/upgrade', { method: 'POST', body: { confirm: true, targets: items } });
    assert.equal((await post(targets)).status, 409);
    assert.equal((await post(targets.filter((item: any) => item.id === 'edited'))).status, 409);
    const listed = (await call('/api/apps/packages')).body.installed;
    const templates = (await call('/api/apps')).body.templates;
    for (const items of [listed, templates]) {
      assert.deepEqual(items.filter((item: any) => item.updateAvailable).map((item: any) => item.id), ['demo-tool']);
      assert.equal(items.find((item: any) => item.id === 'edited').integrityOk, false);
    }

    // Create an enabled instance referencing demo-tool (so uninstall initially hits 409)
    const hash = (await call('/api/apps')).body.configHash;
    assert.equal((await call('/api/apps/instances', {
      method: 'POST',
      body: { instanceId: 'demo_one', app: 'demo-tool', enabled: true, hash },
    })).status, 200);

    const { mount, root } = mountView(t);
    setLang('en');
    t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) => url.startsWith('/')
      ? baseFetch(`http://127.0.0.1:${port}${url}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...init?.headers } })
      : baseFetch(url, init));

    render(html`<div><${AppsPage} /><${Toasts} /></div>`, mount);
    await waitUntil(() => Boolean(root.querySelector('.app-pkg-update-banner')), 'update banner rendered', root);

    // 1. Update banner shows version jump & "Update official apps" button
    const banner = root.querySelector('.app-pkg-update-banner')!;
    assert.match(banner.textContent!, /1\.0\.0 → 1\.2\.0/);
    assert.match(banner.textContent!, /Update official apps/);
    assert.doesNotMatch(banner.textContent!, /edited/);
    assert.match(root.querySelector('.app-pkg-integrity')!.textContent!, /edited/);

    // Switch to the marketplace -> verify per-package Upgrade & Uninstall buttons
    const catalogTab = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.includes('App marketplace'))!;
    await act(async () => { catalogTab.click(); await setImmediate(); });
    await waitUntil(() => Boolean(root.querySelector('.apps-template-grid')), 'catalog grid rendered', root);

    const demoCard = [...root.querySelectorAll('.app-template-card')].find(el => el.textContent?.includes('demo-tool'))!;
    assert.ok(demoCard);
    assert.match(demoCard.textContent!, /1\.0\.0 → 1\.2\.0/);
    assert.ok([...demoCard.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Upgrade'));
    assert.ok([...demoCard.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Uninstall'));

    // On a filled button the card's accent would hide the plus against its background.
    const add = [...demoCard.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Add instance');
    const plus = add?.querySelector('.ui-icon');
    assert.ok(plus);
    const css = readFileSync(new URL('../src/webui/public/pages/apps.css', import.meta.url), 'utf8');
    const { document } = parseHTML(`<style>${css}</style>`);
    const accentSelectors = Array.from(document.querySelector('style')!.sheet!.cssRules)
      .filter((rule): rule is CSSStyleRule => 'selectorText' in rule)
      .filter(rule => rule.style.color === 'var(--accent)')
      .map(rule => rule.selectorText).join(', ');
    assert.ok(demoCard.querySelector('.ui-icon')!.matches(accentSelectors), 'category icon keeps the accent');
    assert.ok(!plus.matches(accentSelectors), 'Add instance icon inherits the button text color');

    const editedCard = [...root.querySelectorAll('.app-template-card')].find(el => el.textContent?.includes('edited'))!;
    assert.ok(editedCard);
    assert.ok(![...editedCard.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Upgrade'));

    // Built-in system apps (e.g. workspace) must NEVER render Uninstall
    const wsCard = [...root.querySelectorAll('.app-template-card')].find(el => el.textContent?.includes('workspace'))!;
    assert.ok(wsCard);
    assert.ok(![...wsCard.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Uninstall'));

    // 2. Click "Update official apps" -> upgrades demo-tool to 1.2.0 and banner disappears
    const upgradeAllBtn = banner.querySelector<HTMLButtonElement>('button')!;
    await act(async () => { upgradeAllBtn.click(); await setImmediate(); });
    await waitUntil(() => Boolean(root.querySelector('.confirm-choice')), 'confirm official updates', root);
    assert.match(root.querySelector('.confirm-choice')!.textContent!, /demo-tool.*1\.0\.0.*1\.2\.0/);
    await act(async () => { root.querySelector<HTMLButtonElement>('.confirm-choice .modal-foot .ghost')!.click(); await setImmediate(); });
    assert.ok(root.querySelector('.app-pkg-update-banner'));
    await act(async () => { upgradeAllBtn.click(); await setImmediate(); });
    await waitUntil(() => Boolean(root.querySelector('.confirm-choice')), 'confirm official updates again', root);
    await act(async () => { root.querySelector<HTMLButtonElement>('.confirm-choice .modal-foot .primary')!.click(); await setImmediate(); });
    await waitUntil(() => !root.querySelector('.app-pkg-update-banner'), 'update banner cleared after upgrade', root);
    const afterUpgradeCard = [...root.querySelectorAll('.app-template-card')].find(el => el.textContent?.includes('demo-tool'))!;
    assert.match(afterUpgradeCard.textContent!, /v1\.2\.0/);
    assert.equal(readFileSync(path, 'utf8'), modified);
    const installedAfter = (await call('/api/apps/packages')).body.installed;
    assert.deepEqual(installedAfter.find((item: any) => item.id === 'edited').lock, prior.find((item: any) => item.id === 'edited').lock);
    assert.match(root.querySelector('.app-pkg-integrity')!.textContent!, /edited/);

    // 3. Click "Uninstall" while demo_one exists -> confirm modal -> 409 error explains removing instances & keeping data/apps/
    const uninstallBtn = [...afterUpgradeCard.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Uninstall')!;
    await act(async () => { uninstallBtn.click(); await setImmediate(); });
    await waitUntil(() => Boolean(root.querySelector('.confirm-choice')), 'uninstall confirm modal opened', root);
    const confirmBtn = [...root.querySelectorAll<HTMLButtonElement>('.confirm-choice button')].find(b => b.textContent?.includes('Uninstall package'))!;
    await act(async () => { confirmBtn.click(); await setImmediate(); });
    const expectedAppsDataDir = join(dir, 'data', 'apps');
    await waitUntil(() => {
      const alertText = root.querySelector('.note.error[role="alert"]')?.textContent ?? '';
      return /disable and delete its instance/i.test(alertText)
        && alertText.includes(expectedAppsDataDir)
        && /data[\\/]apps/i.test(alertText);
    }, '409 uninstall conflict alert shown', root);

    // 4. Delete demo_one via API, then uninstall demo-tool -> succeeds cleanly
    const latestHash = (await call('/api/apps')).body.configHash;
    assert.equal((await call('/api/apps/instances/demo_one', { method: 'DELETE', body: { hash: latestHash } })).status, 200);
    const uninstallBtn2 = [...root.querySelectorAll('.app-template-card')]
      .find(el => el.textContent?.includes('demo-tool'))!
      .querySelectorAll<HTMLButtonElement>('button');
    await act(async () => {
      [...uninstallBtn2].find(b => b.textContent?.trim() === 'Uninstall')!.click();
      await setImmediate();
    });
    await waitUntil(() => Boolean(root.querySelector('.confirm-choice')), 'second uninstall confirm modal opened', root);
    await act(async () => {
      [...root.querySelectorAll<HTMLButtonElement>('.confirm-choice button')].find(b => b.textContent?.includes('Uninstall package'))!.click();
      await setImmediate();
    });
    await waitUntil(() => {
      const card = [...root.querySelectorAll('.app-template-card')].find(el => el.textContent?.includes('demo-tool'));
      return !card || Boolean(card.textContent?.includes('Install'));
    }, 'demo-tool uninstalled from templates', root);
    render(null, mount);
  } finally {
    app.close();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('official packages this release can no longer load are still offered and updated from the page', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-webui-unloadable-'));
  const appsDir = join(dir, 'apps');
  const bundledDir = join(dir, 'bundled-apps');
  const { packageApp } = await import('../packages/build.mjs');
  // The current bundles, with manifests as 0.4.0 installed them and matching lock entries.
  const old: Record<string, (manifest: any) => void> = {
    bilibili: manifest => { manifest.traits.credential.precedence = 'settings-over-default-token'; },
    'local-chat': manifest => { delete manifest.contributes; },
    rss: manifest => { manifest.traits.reload = 'never'; },
  };
  const apps: Record<string, any> = {};
  for (const [id, age] of Object.entries(old)) {
    await packageApp(id, join(bundledDir, id));
    await packageApp(id, join(appsDir, id));
    const path = join(appsDir, id, 'app.json');
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    manifest.version = '0.9.0';
    age(manifest);
    writeFileSync(path, JSON.stringify(manifest));
    apps[id] = {
      id, name: manifest.name, version: manifest.version, source: { kind: 'builtin-package', ref: id },
      installedAt: new Date().toISOString(), integrity: computeAppIntegrity(join(appsDir, id)),
    };
  }
  writeAppsLockfile(appsDir, { version: 1, apps });
  // Locally edited files are left alone, loadable or not.
  writeFileSync(join(appsDir, 'rss', 'index.mjs'), '// kept local edit\n', { flag: 'a' });

  const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  base.apps.local_main = { app: 'local-chat', accountId: 'desk' };
  writeFileSync(join(dir, base.personaFile), 'Qiuyue.\n');
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify(base));
  const app = new WebUi(configPath, token, WebUi.paths(configPath), { bundledAppsDir: bundledDir });
  const server = await app.listen('127.0.0.1', 0);
  t.after(() => {
    app.close();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const baseFetch = globalThis.fetch;
  const call = async (path: string, body?: unknown) => {
    const response = await baseFetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Authorization: `Bearer ${token}`, ...body !== undefined && { 'Content-Type': 'application/json' } },
    });
    return { status: response.status, body: await response.json() as any };
  };

  const before = (await call('/api/apps')).body;
  assert.match(before.error, /failed discovery/);
  const offered = (await call('/api/apps/packages')).body.installed.filter((pkg: any) => pkg.updateAvailable);
  assert.deepEqual(offered.map((pkg: any) => [pkg.id, pkg.currentVersion]), [['bilibili', '0.9.0'], ['local-chat', '0.9.0']]);
  assert.deepEqual(before.diagnostics.filter((item: any) => item.updateAvailable).map((item: any) => item.id), ['bilibili', 'local-chat']);
  const edited = { id: 'rss', currentVersion: '0.9.0', bundledVersion: offered[0].bundledVersion };
  assert.equal((await call('/api/apps/packages/upgrade', { confirm: true, targets: [edited] })).status, 409);

  const { mount, root } = mountView(t);
  setLang('en');
  t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) => url.startsWith('/')
    ? baseFetch(origin + url, { ...init, headers: { Authorization: `Bearer ${token}`, ...init?.headers } })
    : baseFetch(url, init));
  render(html`<div><${AppsPage} /><${Toasts} /></div>`, mount);
  await waitUntil(() => Boolean(root.querySelector('.app-pkg-update-banner')), 'update banner rendered', root);
  const banner = root.querySelector('.app-pkg-update-banner')!;
  assert.match(banner.textContent!, /Bilibili[^,]*\(0\.9\.0 → /);
  assert.match(banner.textContent!, /Local Chat \(0\.9\.0 → /);
  await act(async () => { banner.querySelector<HTMLButtonElement>('button')!.click(); await setImmediate(); });
  await waitUntil(() => Boolean(root.querySelector('.confirm-choice')), 'confirm official updates', root);
  await act(async () => { root.querySelector<HTMLButtonElement>('.confirm-choice .modal-foot .primary')!.click(); await setImmediate(); });
  await waitUntil(() => !root.querySelector('.app-pkg-update-banner'), 'update banner cleared after upgrade', root);
  const after = (await call('/api/apps')).body;
  assert.equal(after.error, null);
  assert.deepEqual(after.diagnostics.map((item: any) => item.id), ['rss']);
  render(null, mount);
});

test('SchemaFields renders visual object-array row editor for RSS/YouTube with auto-ID & JSON fallback, plus External service badges', t => withAppsPage(async ({ dir, port, configPath }) => {
  installExternalPackage(dir, 'rss', true);
  installExternalPackage(dir, 'youtube', true);
  installExternalPackage(dir, 'xiaohongshu', true);
  installExternalPackage(dir, 'mcp-bridge', true);

  const { mount, root, window } = mountView(t);
  setLang('en');
  const request = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) => url.startsWith('/')
    ? request(`http://127.0.0.1:${port}${url}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...init?.headers } })
    : request(url, init));

  const inputValue = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    await act(async () => {
      el.value = value;
      el.dispatchEvent(new window.Event('input', { bubbles: true }));
      await setImmediate();
    });
  };

  render(html`<${AppsPage} />`, mount);
  await waitUntil(() => Boolean(root.textContent?.includes('qq_main')), 'qq_main rendered', root);

  // Open "+ Add instance" wizard
  const addBtn = [...root.querySelectorAll<HTMLButtonElement>('.page-head button')].find(b => b.textContent?.includes('Add instance'))!;
  await act(async () => { addBtn.click(); await setImmediate(); });
  await waitUntil(() => Boolean(root.querySelector('.app-picker-grid')), 'app-picker-grid rendered', root);

  // Verify External service badges on xiaohongshu and mcp-bridge tiles
  const xhsTile = [...root.querySelectorAll<HTMLButtonElement>('.app-picker-tile')].find(el => el.textContent?.includes('xiaohongshu'))!;
  const mcpTile = [...root.querySelectorAll<HTMLButtonElement>('.app-picker-tile')].find(el => el.textContent?.includes('mcp-bridge'))!;
  assert.match(xhsTile.textContent!, /External service/);
  assert.match(mcpTile.textContent!, /External service/);

  // Pick YouTube -> visual channels editor renders without faking UC channel IDs
  const ytTile = [...root.querySelectorAll<HTMLButtonElement>('.app-picker-tile')].find(el => el.textContent?.includes('youtube'))!;
  await act(async () => { ytTile.click(); await setImmediate(); });
  const ytEditor = root.querySelector('.schema-array-editor[data-array-field="channels"]')!;
  assert.ok(ytEditor, 'YouTube channels must render visual object-array editor');
  await act(async () => {
    [...ytEditor.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Add item'))!.click();
    await setImmediate();
  });
  const ytTitleInput = ytEditor.querySelector<HTMLInputElement>('#add-youtube-channels-0-title')!;
  await inputValue(ytTitleInput, 'Demo Channel');
  assert.equal(ytEditor.querySelector<HTMLInputElement>('#add-youtube-channels-0-id')!.value, '', 'YouTube UC channel ID must not auto-generate fake IDs');

  const toggleJson = ytEditor.querySelector<HTMLButtonElement>('.schema-array-head button')!;
  await act(async () => { toggleJson.click(); await setImmediate(); });
  const channels = ytEditor.querySelector('textarea')!;
  await inputValue(channels, '[1]');
  assert.equal(root.querySelector<HTMLButtonElement>('.modal-foot .primary')!.disabled, true);
  await act(async () => { toggleJson.click(); await setImmediate(); });
  assert.equal(ytEditor.querySelector('textarea')!.value, '[1]', 'invalid draft survives attempts to switch to visual mode');
  await inputValue(channels, '[]');
  assert.equal(root.querySelector<HTMLButtonElement>('.modal-foot .primary')!.disabled, false);

  // Pick RSS -> visual feeds editor with add/edit/remove rows, auto-ID, and Advanced JSON toggle
  const rssTile = [...root.querySelectorAll<HTMLButtonElement>('.app-picker-tile')].find(el => el.textContent?.includes('rss'))!;
  await act(async () => { rssTile.click(); await setImmediate(); });
  const rssEditor = root.querySelector('.schema-array-editor[data-array-field="feeds"]')!;
  assert.ok(rssEditor, 'RSS feeds must render visual object-array editor');

  // Add row #1 and fill Title + URL without touching ID -> auto-generates compliant short ID
  await act(async () => {
    [...rssEditor.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Add item'))!.click();
    await setImmediate();
  });
  await inputValue(rssEditor.querySelector<HTMLInputElement>('#add-rss-feeds-0-title')!, 'Hacker News');
  await inputValue(rssEditor.querySelector<HTMLInputElement>('#add-rss-feeds-0-url')!, 'https://hnrss.org/frontpage');
  assert.equal(rssEditor.querySelector<HTMLInputElement>('#add-rss-feeds-0-id')!.value, 'hacker_news');

  // Add row #2 with CJK title + URL -> falls back to URL slug, then remove row #2
  await act(async () => {
    [...rssEditor.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Add item'))!.click();
    await setImmediate();
  });
  await inputValue(rssEditor.querySelector<HTMLInputElement>('#add-rss-feeds-1-title')!, '科技新闻');
  await inputValue(rssEditor.querySelector<HTMLInputElement>('#add-rss-feeds-1-url')!, 'https://example.org/tech/rss.xml');
  assert.equal(rssEditor.querySelector<HTMLInputElement>('#add-rss-feeds-1-id')!.value, 'example_org_tech');

  await act(async () => {
    rssEditor.querySelector<HTMLButtonElement>('button[aria-label="Remove item #2"]')!.click();
    await setImmediate();
  });
  assert.equal(rssEditor.querySelectorAll('.schema-array-row').length, 1);

  // Switch to Advanced JSON and verify serialized array, then switch back to Visual editor
  await act(async () => {
    [...rssEditor.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Advanced JSON'))!.click();
    await setImmediate();
  });
  const jsonArea = rssEditor.querySelector<HTMLTextAreaElement>('textarea')!;
  assert.ok(jsonArea);
  const parsedFeeds = JSON.parse(jsonArea.value);
  const create = () => root.querySelector<HTMLButtonElement>('.modal-foot .primary')!;
  const originalConfig = readFileSync(configPath, 'utf8');
  for (const invalid of ['[{', '', '[1]', '{}', '[null]']) {
    await inputValue(jsonArea, invalid);
    await act(async () => { jsonArea.dispatchEvent(new window.Event('blur')); await setImmediate(); });
    assert.equal(create().disabled, true, 'invalid object arrays cannot be submitted');
    assert.equal(jsonArea.value, invalid);
    assert.equal(jsonArea.getAttribute('aria-invalid'), 'true');
    assert.equal(readFileSync(configPath, 'utf8'), originalConfig);
  }
  await inputValue(jsonArea, JSON.stringify(parsedFeeds));
  assert.equal(create().disabled, false);
  assert.deepEqual(parsedFeeds, [{ title: 'Hacker News', url: 'https://hnrss.org/frontpage', id: 'hacker_news' }]);

  await act(async () => {
    [...rssEditor.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Visual editor'))!.click();
    await setImmediate();
  });
  assert.equal(rssEditor.querySelectorAll('.schema-array-row').length, 1);

  // Submit RSS instance -> verify strict backend config save succeeds with generated ID
  const createBtn = [...root.querySelectorAll<HTMLButtonElement>('.modal-foot button')].find(b => b.textContent?.includes('Create instance'))!;
  await act(async () => { createBtn.click(); await setImmediate(); });
  await waitUntil(() => !root.querySelector('.modal'), 'RSS AddInstanceModal closed', root);

  const savedCfg = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.deepEqual(savedCfg.apps.rss_main.settings.feeds, [
    { title: 'Hacker News', url: 'https://hnrss.org/frontpage', id: 'hacker_news' },
  ]);
  const card = [...root.querySelectorAll('.app-card')].find(el => el.textContent?.includes('rss_main'))!;
  await act(async () => { card.querySelector<HTMLButtonElement>('.app-card-foot button')!.click(); await setImmediate(); });
  const editor = root.querySelector('[data-array-field="feeds"]')!;
  await act(async () => { editor.querySelector<HTMLButtonElement>('.schema-array-head button')!.click(); await setImmediate(); });
  const draft = editor.querySelector('textarea')!;
  const before = readFileSync(configPath, 'utf8');
  for (const invalid of ['[{', '', '[{']) {
    await inputValue(draft, invalid);
    assert.equal(create().disabled, true);
    await act(async () => { create().click(); await setImmediate(); });
    assert.equal(readFileSync(configPath, 'utf8'), before);
    assert.equal(draft.value, invalid);
  }
  await inputValue(draft, '[]');
  assert.equal(create().disabled, false);
  await act(async () => { create().click(); await setImmediate(); });
  await waitUntil(() => !root.querySelector('.modal'), 'explicit empty RSS list persisted', root);
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).apps.rss_main.settings.feeds, []);
  render(null, mount);
}));

test('AppView external links route through openExternalUrl() with zero raw target=_blank anchors', async t => {
  const { mount, root, window } = mountView(t);
  setLang('en');
  const invoked: Array<{ cmd: string; args: unknown }> = [];
  (window as any).__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args: unknown) => {
      invoked.push({ cmd, args });
      return null;
    },
  };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('/view/cards')) {
      return Response.json({
        data: { items: [{ id: '1', title: 'Bilibili Video', url: 'https://www.bilibili.com/video/BV1xx' }], total: 1 },
      });
    }
    return Response.json({
      data: { items: [{ id: '2', title: 'RSS Entry', url: 'https://example.org/post/2' }], total: 1 },
    });
  });

  const instance = {
    instanceId: 'bili_main',
    appId: 'bilibili',
    name: 'Bilibili',
    category: 'social',
    views: [
      { id: 'cards', title: 'Cards', layout: 'cards' },
      { id: 'list', title: 'List', layout: 'list' },
    ],
  };

  await act(async () => {
    render(html`<${AppViewModal} instance=${instance} />`, mount);
    await setImmediate();
  });
  await t.waitFor(() => assert.ok(root.textContent?.includes('Bilibili Video')));
  assert.equal(root.querySelector('a[target="_blank"]'), null, 'cards layout must never render raw target=_blank anchors');

  const openCardBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Open ↗'))!;
  await act(async () => { openCardBtn.click(); await setImmediate(); });

  // Switch to list layout and verify Open ↗ also uses openExternalUrl
  const listTab = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.trim() === 'List')!;
  await act(async () => { listTab.click(); await setImmediate(); });
  await t.waitFor(() => assert.ok(root.textContent?.includes('RSS Entry')));
  assert.equal(root.querySelector('a[target="_blank"]'), null, 'list layout must never render raw target=_blank anchors');

  const openListBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Open ↗'))!;
  await act(async () => { openListBtn.click(); await setImmediate(); });

  assert.deepEqual(invoked, [
    { cmd: 'open_external_url', args: { url: 'https://www.bilibili.com/video/BV1xx' } },
    { cmd: 'open_external_url', args: { url: 'https://example.org/post/2' } },
  ]);
});

test('Thought X-Ray shows friendly embedding hint with #/models/embedding link when embedding is disabled, and GET /api/overview exposes config.embedding.enabled', t => withAppsPage(async ({ call }) => {
  // 1. Live GET /api/overview exposes config.embedding.enabled (false by default in config.example.json)
  const overviewRes = await call('/api/overview');
  assert.equal(overviewRes.status, 200);
  assert.equal(overviewRes.body.config.embedding.enabled, false);

  // 2. Render ThoughtXray inside Local Chat AppView with empty spontaneous recall
  const { mount, root } = mountView(t);
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.startsWith('/api/context/')) return Response.json({ available: false });
    return Response.json({ data: { items: [], rooms: ['main'], roomDetails: [] } });
  });
  const instance = {
    instanceId: 'local_main',
    appId: 'local-chat',
    accountId: 'desk',
    name: 'Local Chat',
    views: [{ id: 'messages', title: 'Local Chat', layout: 'list' }],
    composer: { binding: 'desk-binding', platform: 'local', view: 'messages', groups: true, imageUploads: true, xray: true,
      defaultRoom: 'main', defaultSenderId: 'owner', defaultSenderName: '' },
  };
  const traceItems = [
    { type: 'system', title: 'thought_xray', text: JSON.stringify({ stage: 'prepared', runId: 'r1', recalled: [] }) },
    { type: 'system', title: 'thought_xray', text: JSON.stringify({ stage: 'settled', runId: 'r1', outcome: 'acted', requestCount: 1, durationMs: 42, actionKinds: [], memoriesWritten: [] }) },
  ];

  // English + embedding disabled
  setLang('en');
  await act(async () => {
    render(html`<${AppViewModal} instance=${instance} live=${{ connected: true, items: traceItems }} overview=${{ daemon: { running: true }, config: { embedding: { enabled: false } } }} />`, mount);
    await setImmediate();
  });
  await t.waitFor(() => assert.ok(root.querySelector('.local-chat-xray-toggle')));
  await act(async () => {
    root.querySelector<HTMLButtonElement>('.local-chat-xray-toggle')!.click();
    await setImmediate();
  });
  const recallEn = root.querySelector('.thought-xray-recall')!;
  assert.match(recallEn.textContent!, /Semantic search is disabled/i);
  assert.equal(recallEn.querySelector('a')?.getAttribute('href'), '#/models/embedding');

  // Chinese + embedding disabled
  setLang('zh');
  await act(async () => {
    render(html`<${AppViewModal} instance=${instance} live=${{ connected: true, items: traceItems }} overview=${{ daemon: { running: true }, config: { embedding: { enabled: false } } }} />`, mount);
    await setImmediate();
  });
  const recallZh = root.querySelector('.thought-xray-recall')!;
  assert.match(recallZh.textContent!, /未启用向量检索，启用后可在此查看每轮自动唤醒的记忆/);
  assert.match(recallZh.querySelector('a')?.textContent ?? '', /前往配置/);
  assert.equal(recallZh.querySelector('a')?.getAttribute('href'), '#/models/embedding');

  // Embedding enabled -> falls back to normal "No recall shown" without disabled-embedding hint
  setLang('en');
  await act(async () => {
    render(html`<${AppViewModal} instance=${instance} live=${{ connected: true, items: traceItems }} overview=${{ daemon: { running: true }, config: { embedding: { enabled: true } } }} />`, mount);
    await setImmediate();
  });
  const recallEnabled = root.querySelector('.thought-xray-recall')!;
  assert.match(recallEnabled.textContent!, /No recall shown/);
  assert.equal(recallEnabled.querySelector('a[href="#/models/embedding"]'), null);
}));


test('web-search inline key follows the unsaved provider, respects overrides and protects a shared model credential', t => withAppsPage(async ({ port, dir, configPath }) => {
  const { mount, root, window } = mountView(t);
  const request = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) =>
    request(`http://127.0.0.1:${port}${url}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...init?.headers } }));
  const file = join(dir, 'credentials.json');
  const original = JSON.parse(readFileSync(file, 'utf8'));
  original.credentials.DEEPSEEK_API_KEY = 'synthetic-shared-model';
  writeFileSync(file, JSON.stringify(original));
  const click = async (selector: string) => {
    const button = root.querySelector<HTMLButtonElement>(selector);
    assert.ok(button, selector);
    await act(async () => { button.click(); await setImmediate(); });
  };
  const enter = async (selector: string, value: string) => {
    const el = root.querySelector<HTMLInputElement>(selector)!;
    assert.ok(el, selector);
    await act(async () => {
      if (el.tagName === 'SELECT') el.querySelector<HTMLOptionElement>(`option[value="${value}"]`)!.selected = true;
      else el.value = value;
      el.dispatchEvent(new window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
      await setImmediate();
    });
  };
  setLang('en');
  render(html`<${AppsPage} />`, mount);
  await waitUntil(() => Boolean(root.querySelector('[id="apps-secret-names"] option[value="DEEPSEEK_API_KEY"]')), 'shared model key listed');
  const card = [...root.querySelectorAll('.app-card')].find(el => el.textContent?.includes('web-search'))!;
  await act(async () => { card.querySelector<HTMLButtonElement>('.app-card-foot button')!.click(); await setImmediate(); });
  await t.waitFor(() => assert.ok(root.querySelector('#edit-enabled')));
  const env = () => root.querySelector('[data-secret-env]')?.getAttribute('data-secret-env');
  assert.equal(env(), 'DEEPSEEK_API_KEY');
  await click('.inline-secret-trigger');
  await enter('.inline-secret-input', 'discard-me');
  await enter('#edit-web-search-provider', 'brave');
  assert.equal(env(), 'BRAVE_API_KEY');
  assert.equal(root.querySelector<HTMLInputElement>('.inline-secret-input')?.value ?? '', '');
  await enter('#edit-web-search-searchKeyEnv', 'MY_SEARCH_KEY');
  assert.equal(env(), 'MY_SEARCH_KEY');
  await enter('#edit-token-env', 'DEEPSEEK_API_KEY');
  assert.equal(env(), 'DEEPSEEK_API_KEY');
  await click('.inline-secret-trigger');
  assert.match(root.querySelector('.inline-secret-box')!.textContent!, /model/);
  await enter('.inline-secret-input', 'do-not-save');
  await click('.inline-secret-box .primary');
  await waitUntil(() => Boolean(root.querySelector('.confirm-choice')), 'shared overwrite confirmation');
  await click('.confirm-choice .modal-foot .ghost');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), original);
  await enter('#edit-token-env', '');
  await enter('#edit-web-search-searchKeyEnv', '');
  assert.equal(env(), 'BRAVE_API_KEY');
  await click('.inline-secret-trigger');
  await enter('.inline-secret-input', 'synthetic-brave');
  await click('.inline-secret-box .primary');
  await waitUntil(() => !root.querySelector('.inline-secret-input'), 'key persisted');
  await click('.modal-foot .primary');
  await waitUntil(() => !root.querySelector('.modal'), 'settings persisted');
  const cfg = loadConfig(configPath);
  assert.equal(cfg.apps['web-search']!.settings.provider, 'brave');
  assert.equal(cfg.apps['web-search']!.tokenEnv, undefined);
  const credentials = new Credentials({ file }, {});
  assert.equal(credentials.get(cfg.model.apiKeyEnv), 'synthetic-shared-model');
  assert.equal(credentials.get('BRAVE_API_KEY'), 'synthetic-brave');
  assert.deepEqual(appCredentials(cfg, credentials.get).warnings.filter(item => item.includes('BRAVE_API_KEY')), []);
  const updated = [...root.querySelectorAll('.app-card')].find(el => el.textContent?.includes('web-search'))!;
  await act(async () => { updated.querySelector<HTMLButtonElement>('.app-card-foot button')!.click(); await setImmediate(); });
  await enter('#edit-web-search-searchKeyEnv', 'SECONDARY_KEY');
  await enter('#edit-token-env', 'EXPLICIT_KEY');
  await click('.inline-secret-trigger');
  await enter('.inline-secret-input', 'discard-me');
  await enter('#edit-web-search-provider', 'tavily');
  assert.equal(env(), 'EXPLICIT_KEY');
  assert.equal(root.querySelector<HTMLInputElement>('.inline-secret-input')?.value ?? '', '');
  await click('.inline-secret-trigger');
  await enter('.inline-secret-input', 'synthetic-explicit');
  await click('.inline-secret-box .primary');
  await waitUntil(() => !root.querySelector('.inline-secret-input'), 'explicit key saved');
  await click('.modal-foot .primary');
  await waitUntil(() => !root.querySelector('.modal'), 'explicit settings persisted');
  const explicit = loadConfig(configPath);
  assert.equal(explicit.apps['web-search']!.tokenEnv, 'EXPLICIT_KEY');
  const after = new Credentials({ file }, {});
  assert.equal(after.get('EXPLICIT_KEY'), 'synthetic-explicit');
  assert.equal(after.get('SECONDARY_KEY'), undefined);
  assert.equal(after.get('BRAVE_API_KEY'), 'synthetic-brave');
  assert.equal(after.get(cfg.model.apiKeyEnv), 'synthetic-shared-model');
  assert.deepEqual(appCredentials(explicit, after.get).warnings.filter(item => /TAVILY_API_KEY|EXPLICIT_KEY/.test(item)), []);
}, base => {
  base.model.apiKeyEnv = 'DEEPSEEK_API_KEY';
  base.apps['web-search'] = { enabled: true, settings: { provider: 'deepseek' } };
  return base;
}));

test('optional authentication stays optional when SearXNG or YouTube is essential', () => withAppsPage(async ({ dir, call }) => {
  installExternalPackage(dir, 'youtube');
  const hash = async () => (await call('/api/apps')).body.configHash;
  assert.equal((await call('/api/apps/instances/web-search', { method: 'PUT', body: {
    enabled: true, essential: true, settings: { provider: 'searxng' }, hash: await hash(),
  } })).status, 200);
  assert.equal((await call('/api/apps/instances', { method: 'POST', body: {
    instanceId: 'video', app: 'youtube', enabled: true, essential: true, hash: await hash(),
  } })).status, 200);
  assert.equal(requiresCredentialToEnable({ traits: {}, effectiveEssential: true, effectiveTokenEnv: 'YOUTUBE_API_KEY' }), false);
}));


test('optional social credentials allow essential instances', () => withAppsPage(async ({ call, dir }) => {
  for (const id of ['bilibili', 'xiaohongshu']) {
    installExternalPackage(dir, id);
    const data = (await call('/api/apps')).body;
    assert.equal(data.templates.find((item: any) => item.id === id).tokenPolicy, 'optional');
    const instanceId = id + '_free';
    const body = { instanceId, app: id, enabled: true, essential: true, settings: {}, hash: data.configHash };
    assert.equal((await call('/api/apps/instances', { method: 'POST', body })).status, 200);
    assert.equal((await call('/api/apps/instances/' + instanceId, {
      method: 'PUT', body: { enabled: true, essential: true, hash: (await call('/api/apps')).body.configHash },
    })).status, 200);
  }
}));


test('a drawing draft uses exactly one current key and never writes the cleared shared override', t => withAppsPage(async ({ dir, port, configPath, call }) => {
  const { mount, root, window } = mountView(t);
  const file = join(dir, 'credentials.json');
  const original = JSON.parse(readFileSync(file, 'utf8'));
  const request = globalThis.fetch;
  const writes: string[] = [];
  t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) => {
    if (url.startsWith(`http://127.0.0.1:${port}/`)) return request(url, init);
    if (url === '/api/secrets' && init?.method === 'PUT') writes.push(JSON.parse(String(init.body)).name);
    return request(`http://127.0.0.1:${port}${url}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...init?.headers } });
  });
  const click = async (selector: string) => act(async () => {
    root.querySelector<HTMLButtonElement>(selector)!.click();
    await setImmediate();
  });
  const enter = async (selector: string, value: string) => act(async () => {
    const input = root.querySelector<HTMLInputElement>(selector)!;
    input.value = value;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await setImmediate();
  });
  const target = (name: string) => {
    assert.deepEqual([...root.querySelectorAll('[data-secret-env]')].map(node => node.getAttribute('data-secret-env')), [name]);
    assert.equal(root.querySelector<HTMLInputElement>('.inline-secret-input')?.value ?? '', '');
  };
  setLang('en');
  render(html`<${AppsPage} />`, mount);
  await waitUntil(() => !!root.querySelector('#apps-secret-names option[value="MODEL_API_KEY"]') && !!root.querySelector('.app-card'), 'draft ready');
  const card = [...root.querySelectorAll('.app-card')].find(el => el.textContent?.includes('drawing'))!;
  await act(async () => { card.querySelector<HTMLButtonElement>('.app-card-foot button')!.click(); await setImmediate(); });
  await t.waitFor(() => assert.ok(root.querySelector('#edit-enabled')));
  target('MODEL_API_KEY');
  await click('.inline-secret-trigger');
  await enter('.inline-secret-input', 'discard-before-switch');
  await enter('#edit-token-env', '');
  target('NEW_DRAW');
  assert.equal(root.querySelector('#edit-token-env')!.getAttribute('placeholder'), 'NEW_DRAW');
  await click('.inline-secret-trigger');
  await enter('.inline-secret-input', 'discard-before-default');
  await enter('#edit-drawing-apiKeyEnv', '');
  target('MODEL_API_KEY');
  await click('.inline-secret-trigger');
  await enter('.inline-secret-input', 'do-not-overwrite');
  await click('.inline-secret-box .primary');
  await waitUntil(() => !!root.querySelector('.confirm-choice'), 'model sharing confirmation');
  await click('.confirm-choice .modal-foot .ghost');
  await enter('#edit-drawing-apiKeyEnv', 'NEW_DRAW');
  target('NEW_DRAW');
  await click('.inline-secret-trigger');
  await enter('.inline-secret-input', 'synthetic-new-drawing-value');
  await click('.inline-secret-box .primary');
  await waitUntil(() => !root.querySelector('.inline-secret-input'), 'inline key written');
  await click('.modal-foot .primary');
  await waitUntil(() => !root.querySelector('.modal'), 'drawing draft saved');
  assert.deepEqual(writes, ['NEW_DRAW']);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).credentials, { ...original.credentials, NEW_DRAW: 'synthetic-new-drawing-value' });
  const cfg = loadConfig(configPath);
  assert.equal(cfg.apps.drawing!.tokenEnv, undefined);
  assert.equal(cfg.apps.drawing!.settings.apiKeyEnv, 'NEW_DRAW');
  const app = (await call('/api/apps')).body.instances.find((x: any) => x.instanceId === 'drawing');
  assert.equal(app.tokenEnv, 'NEW_DRAW');
  assert.equal(app.tokenStatus.set, true);
}, base => {
  base.apps.drawing = { enabled: false, tokenEnv: 'MODEL_API_KEY', settings: { apiKeyEnv: 'NEW_DRAW' } };
  return base;
}));

test('instance status follows configured credential fields', () => withAppsPage(async ({ dir, call, configPath }) => {
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  for (const [id, field, override, expected] of [
    ['bilibili', 'cookieEnv', '', 'SETTING'], ['xiaohongshu', 'tokenEnv', 'ALT', 'ALT'],
    ['music', 'apiKeyEnv', 'ALT', 'ALT'], ['voice-tts', 'apiKeyEnv', '', 'SETTING'],
    ['mcp-bridge', 'apiKeyEnv', 'ALT', 'SETTING'], ['youtube', 'apiKeyEnv', 'ALT', 'ALT'],
  ] as const) {
    installExternalPackage(dir, id);
    raw.apps[id.replaceAll('-', '_') + '_test'] = { app: id, enabled: false, ...(override ? { tokenEnv: override } : {}), settings: { [field]: 'SETTING' } };
    writeFileSync(configPath, JSON.stringify(raw));
    const data = (await call('/api/apps')).body;
    assert.equal(data.instances.find((x: any) => x.appId === id).tokenEnv, expected, id);
  }
}));

test('SchemaFields Reset to default synchronously clears invalid JSON drafts and errors across ObjectArrayField, plain/nested JSON, Permissions roundtrip, and 409 guard without clearing sibling drafts', t => withAppsPage(async ({ dir, port, configPath }) => {
  installExternalPackage(dir, 'rss', true);
  // Install a synthetic app with plain + nested generic JSON fields to verify sibling draft isolation.
  const probeDir = join(dir, 'apps', 'schema-probe');
  mkdirSync(probeDir, { recursive: true });
  writeFileSync(join(probeDir, 'app.json'), JSON.stringify({
    id: 'schema-probe',
    apiVersion: 3,
    version: '1.0.0',
    name: 'Schema Probe',
    category: 'utility',
    traits: { multiInstance: true, reload: 'hot', essential: false },
    defaults: {
      extra: { mode: 'safe' },
      nested: { alpha: { a: 1 }, beta: { b: 2 } },
    },
    configSchema: {
      type: 'object',
      properties: {
        extra: { type: 'object', title: 'Extra JSON' },
        nested: {
          type: 'object',
          title: 'Nested Group',
          properties: {
            alpha: { type: 'object', title: 'Nested Alpha' },
            beta: { type: 'object', title: 'Nested Beta' },
          },
        },
      },
    },
  }, null, 2));
  writeFileSync(join(probeDir, 'index.mjs'), 'throw new Error("ADR-0020 violation");\n');

  const rawCfg = JSON.parse(readFileSync(configPath, 'utf8'));
  rawCfg.apps.rss_main = {
    app: 'rss',
    enabled: false,
    settings: {
      timeoutMs: 25000,
      feeds: [{ id: 'hn', title: 'Hacker News', url: 'https://hnrss.org/frontpage' }],
    },
  };
  rawCfg.apps.probe_main = {
    app: 'schema-probe',
    enabled: false,
    settings: {
      extra: { mode: 'custom' },
      nested: { alpha: { a: 10 } },
    },
  };
  writeFileSync(configPath, JSON.stringify(rawCfg, null, 2));

  const { mount, root, window } = mountView(t);
  const request = globalThis.fetch;
  let putRequests = 0;
  t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) => {
    if (url.startsWith(`http://127.0.0.1:${port}/`)) return request(url, init);
    if (url.startsWith('/api/apps/instances/') && init?.method === 'PUT') putRequests++;
    return request(`http://127.0.0.1:${port}${url}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...init?.headers } });
  });

  const enterText = async (selector: string, value: string) => {
    const el = root.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
    assert.ok(el, `missing input ${selector}`);
    await act(async () => {
      el.value = value;
      el.dispatchEvent(new window.Event('input', { bubbles: true }));
      await setImmediate();
    });
  };
  const clickBtn = async (button: HTMLButtonElement | null | undefined, label: string) => {
    assert.ok(button, `missing button: ${label}`);
    await act(async () => {
      button.click();
      await setImmediate();
    });
  };

  setLang('en');
  render(html`<${AppsPage} />`, mount);
  await waitUntil(() => [...root.querySelectorAll('.app-card')].some(c => c.textContent?.includes('rss_main')), 'rss_main card loaded');

  // --- Part 1: RSS ObjectArrayField invalid JSON -> Permissions roundtrip -> Reset -> Visual editor -> 409 guard -> Save & reload ---
  const openCard = async (instanceId: string) => {
    const card = [...root.querySelectorAll('.app-card')].find(c => c.textContent?.includes(instanceId))!;
    assert.ok(card, `card ${instanceId}`);
    await clickBtn(card.querySelector<HTMLButtonElement>('.app-card-foot button'), `Configure ${instanceId}`);
    await waitUntil(() => Boolean(root.querySelector('.modal #edit-enabled')), `modal for ${instanceId}`);
  };

  await openCard('rss_main');
  await enterText('#edit-rss_main-timeoutMs', '30000');

  const feedsField = () => root.querySelector<HTMLElement>('[data-array-field="feeds"]')!.closest('.field')!;
  const saveButton = () => root.querySelector<HTMLButtonElement>('.modal-foot button.primary')!;

  await clickBtn([...feedsField().querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Advanced JSON')), 'Advanced JSON');
  await enterText('#edit-rss_main-feeds', '[{"');
  assert.equal(root.querySelector('#edit-rss_main-feeds')?.getAttribute('aria-invalid'), 'true');
  assert.equal(saveButton().disabled, true, 'invalid JSON must block Save');

  // Cannot switch back to Visual editor while invalid, and cannot submit
  await clickBtn([...feedsField().querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Visual editor')), 'blocked Visual editor');
  assert.ok(root.querySelector('#edit-rss_main-feeds'), 'must stay in JSON mode while invalid');
  await clickBtn(saveButton(), 'disabled Save');
  assert.equal(putRequests, 0, 'invalid JSON must not submit');

  // Open PermissionsModal, save permissions, return to editor: invalid draft & sibling timeoutMs must survive
  const permBtn = [...root.querySelectorAll<HTMLButtonElement>('.modal-foot button')].find(b => b.textContent?.includes('Tool permissions'));
  await clickBtn(permBtn, 'Tool permissions');
  await waitUntil(() => root.querySelectorAll('.modal').length === 2, 'PermissionsModal opened');
  const permModal = root.querySelectorAll('.modal')[1]!;
  await waitUntil(() => Boolean(permModal.querySelector('tbody input[type="checkbox"]')), 'catalog loaded in PermissionsModal');
  await clickBtn(permModal.querySelector<HTMLButtonElement>('.modal-foot button.primary'), 'Save permissions');
  await waitUntil(() => root.querySelectorAll('.modal').length === 1, 'PermissionsModal closed');
  assert.equal(root.querySelector<HTMLTextAreaElement>('#edit-rss_main-feeds')?.value, '[{"', 'invalid draft kept across Permissions roundtrip');
  assert.equal(root.querySelector<HTMLInputElement>('#edit-rss_main-timeoutMs')?.value, '30000', 'sibling field kept across Permissions roundtrip');
  assert.equal(saveButton().disabled, true, 'Save remains blocked before Reset');

  // Click Reset to default (↺) on feeds: synchronously clears invalid draft + error, keeps timeoutMs=30000
  const feedsResetBtn = feedsField().querySelector<HTMLButtonElement>('button[title="Reset to default"]');
  await clickBtn(feedsResetBtn, 'Reset feeds to default');
  assert.equal(root.querySelector<HTMLTextAreaElement>('#edit-rss_main-feeds')?.value, '[]', 'Reset synchronously restores default JSON');
  assert.equal(root.querySelector('#edit-rss_main-feeds')?.getAttribute('aria-invalid'), 'false', 'Reset synchronously clears aria-invalid');
  assert.equal(saveButton().disabled, false, 'Reset synchronously unlocks Save');
  assert.equal(root.querySelector<HTMLInputElement>('#edit-rss_main-timeoutMs')?.value, '30000', 'Reset must not clear sibling field draft');

  // Switch back to Visual editor succeeds immediately and shows default empty list
  await clickBtn([...feedsField().querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Visual editor')), 'Visual editor after Reset');
  assert.equal(root.querySelector('#edit-rss_main-feeds'), null, 'switched back to Visual editor');
  assert.match(feedsField().textContent ?? '', /No items yet/);

  // External config change before Save must still trigger 409 conflict protection
  const externalEdit = JSON.parse(readFileSync(configPath, 'utf8'));
  externalEdit.identity = { name: 'ExternalConcurrentChange' };
  writeFileSync(configPath, JSON.stringify(externalEdit, null, 2));
  await clickBtn(saveButton(), 'Save with stale hash');
  await waitUntil(() => Boolean(root.querySelector('.modal .note.error')), '409 conflict surfaced');
  assert.ok(root.querySelector('.modal'), '409 keeps modal open without losing draft');
  assert.equal(loadConfig(configPath).apps.rss_main!.settings.timeoutMs, 25000, '409 must not overwrite external config');

  // Close (confirm discard) and reopen on fresh hash, reset feeds, save & reload
  const closeBtn = [...root.querySelectorAll<HTMLButtonElement>('.modal-foot button')].find(b => b.textContent?.trim() === 'Cancel');
  await clickBtn(closeBtn, 'Cancel after 409');
  await waitUntil(() => Boolean(root.querySelector('.confirm-choice')), 'unsaved discard confirm');
  await clickBtn(root.querySelector<HTMLButtonElement>('.confirm-choice .modal-foot .primary, .confirm-choice .modal-foot .danger'), 'Confirm discard');
  await waitUntil(() => !root.querySelector('.modal'), 'editor closed');

  // Reload page state (remount AppsPage), reopen rss_main, enter invalid JSON, reset, save & verify persistence
  await act(async () => { render(null, mount); await setImmediate(); });
  await act(async () => { render(html`<${AppsPage} />`, mount); await setImmediate(); });
  await waitUntil(() => [...root.querySelectorAll('.app-card')].some(c => c.textContent?.includes('rss_main')), 'refreshed');
  await openCard('rss_main');
  await clickBtn([...feedsField().querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Advanced JSON')), 'Advanced JSON 2');
  await enterText('#edit-rss_main-feeds', '[{"bad');
  assert.equal(saveButton().disabled, true);
  await clickBtn(feedsField().querySelector<HTMLButtonElement>('button[title="Reset to default"]'), 'Reset feeds 2');
  assert.equal(saveButton().disabled, false);
  await clickBtn(saveButton(), 'Save reset rss_main');
  await waitUntil(() => !root.querySelector('.modal'), 'rss_main saved');
  const savedRaw = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(savedRaw.apps.rss_main.settings.feeds, undefined, 'reset feeds omitted from raw settings');
  assert.deepEqual(loadConfig(configPath).apps.rss_main!.settings.feeds, [], 'reloaded feeds resolves to default []');

  // --- Part 2: Plain + nested generic JSON fields (including initially-unset nested.beta) preserve sibling drafts ---
  await openCard('probe_main');
  await enterText('#edit-probe_main-extra', '{bad-extra');
  await enterText('#edit-probe_main-nested-alpha', '{bad-alpha');
  await enterText('#edit-probe_main-nested-beta', '{bad-beta');
  assert.equal(root.querySelector('#edit-probe_main-extra')?.getAttribute('aria-invalid'), 'true');
  assert.equal(root.querySelector('#edit-probe_main-nested-alpha')?.getAttribute('aria-invalid'), 'true');
  assert.equal(root.querySelector('#edit-probe_main-nested-beta')?.getAttribute('aria-invalid'), 'true');
  assert.equal(saveButton().disabled, true);

  // Reset ONLY nested.alpha -> nested.beta (initially unset!) and extra stay invalid & untouched
  const fieldFor = (id: string) => root.querySelector<HTMLElement>(`#${id}`)!.closest('.field')!;
  await clickBtn(fieldFor('edit-probe_main-nested-alpha').querySelector<HTMLButtonElement>('button[title="Reset to default"]'), 'Reset nested.alpha');
  assert.equal(root.querySelector('#edit-probe_main-nested-alpha')?.getAttribute('aria-invalid'), 'false');
  assert.equal(JSON.parse(root.querySelector<HTMLTextAreaElement>('#edit-probe_main-nested-alpha')!.value).a, 1);
  assert.equal(root.querySelector<HTMLTextAreaElement>('#edit-probe_main-nested-beta')?.value, '{bad-beta', 'sibling nested.beta draft preserved');
  assert.equal(root.querySelector('#edit-probe_main-nested-beta')?.getAttribute('aria-invalid'), 'true');
  assert.equal(root.querySelector<HTMLTextAreaElement>('#edit-probe_main-extra')?.value, '{bad-extra', 'parent-level extra draft preserved');
  assert.equal(saveButton().disabled, true, 'Save stays disabled while other fields are invalid');

  // Reset initially-unset nested.beta and top-level extra -> Save unlocks!
  const betaReset = fieldFor('edit-probe_main-nested-beta').querySelector<HTMLButtonElement>('button[title="Reset to default"]');
  assert.ok(betaReset, 'Reset button must appear on unset field with invalid JSON draft');
  await clickBtn(betaReset, 'Reset nested.beta');
  assert.equal(root.querySelector('#edit-probe_main-nested-beta')?.getAttribute('aria-invalid'), 'false');
  assert.equal(JSON.parse(root.querySelector<HTMLTextAreaElement>('#edit-probe_main-nested-beta')!.value).b, 2);
  assert.equal(saveButton().disabled, true, 'still blocked by top-level extra');

  await clickBtn(fieldFor('edit-probe_main-extra').querySelector<HTMLButtonElement>('button[title="Reset to default"]'), 'Reset extra');
  assert.equal(root.querySelector('#edit-probe_main-extra')?.getAttribute('aria-invalid'), 'false');
  assert.equal(JSON.parse(root.querySelector<HTMLTextAreaElement>('#edit-probe_main-extra')!.value).mode, 'safe');
  assert.equal(saveButton().disabled, false, 'Save unlocks once every invalid field is reset');
}));

test('formal traits.credential declarations validate strictly and unify backend/frontend credential target and policy without app-ID hardcoding', t => withAppsPage(async ({ dir, port, call }) => {
  // 1. Manifest validation enforces traits.credential schema & aliasField link
  assert.throws(() => validateAppManifest({
    id: 'bad-cred',
    apiVersion: 3,
    traits: { credential: { unknownKey: true } as any },
  }), /unknown field/);
  assert.throws(() => validateAppManifest({
    id: 'bad-cred',
    apiVersion: 3,
    traits: { credential: { aliasField: 'plainField' } },
    configSchema: { type: 'object', properties: { plainField: { type: 'string' } } },
  }), /credential: true/);
  assert.throws(() => validateAppManifest({
    id: 'bad-cred',
    apiVersion: 3,
    traits: { credential: { providerDefaultEnvs: { alpha: 'ALPHA_KEY' } } },
  }), /requires traits\.credential\.providerField/);
  assert.throws(() => validateAppManifest({
    id: 'bad-cred',
    apiVersion: 3,
    traits: { credential: { defaultEnv: 'bad key!' } },
  }), /environment variable name syntax/);

  // 2. Third-party app declaring traits.credential works end-to-end without any app-ID special cases
  const customDir = join(dir, 'apps', 'custom-cloud');
  mkdirSync(customDir, { recursive: true });
  const customManifest = validateAppManifest({
    id: 'custom-cloud',
    apiVersion: 3,
    version: '1.0.0',
    name: 'Custom Cloud',
    category: 'utility',
    traits: {
      multiInstance: true,
      reload: 'hot',
      essential: false,
      credential: {
        aliasField: 'cloudKeyEnv',
        providerField: 'backend',
        providerDefaultEnvs: { alpha: 'ALPHA_CLOUD_KEY', beta: 'BETA_CLOUD_KEY' },
        precedence: 'settings-first',
        policy: 'essential',
      },
    },
    defaults: { backend: 'alpha' },
    configSchema: {
      type: 'object',
      properties: {
        backend: { type: 'string', enum: ['alpha', 'beta'], title: 'Backend' },
        cloudKeyEnv: { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_]*$', credential: true, title: 'Cloud Key Env' },
      },
    },
  });
  writeFileSync(join(customDir, 'app.json'), JSON.stringify(customManifest, null, 2));
  writeFileSync(join(customDir, 'index.mjs'), 'throw new Error("ADR-0020 violation");\n');

  // Shared pure strategy matches whitespace trimming, precedence, and policy
  assert.equal(appCredentialPolicy(customManifest), 'essential');
  assert.equal(credentialTarget('custom-cloud', customManifest, '  TOP_KEY  ', { backend: 'alpha', cloudKeyEnv: '  SET_KEY  ' }).effective, 'SET_KEY');
  assert.equal(credentialTarget('custom-cloud', customManifest, '  TOP_KEY  ', { backend: 'alpha', cloudKeyEnv: '   ' }).effective, 'TOP_KEY');
  assert.equal(credentialTarget('custom-cloud', customManifest, '   ', { backend: 'beta', cloudKeyEnv: '' }).effective, 'BETA_CLOUD_KEY');

  // Backend enforces formal policy: essential:true without ALPHA_CLOUD_KEY is blocked (400); essential:false succeeds (200)
  const listRes = await call('/api/apps');
  const tpl = listRes.body.templates.find((item: any) => item.id === 'custom-cloud');
  assert.equal(tpl.tokenPolicy, 'essential');
  assert.deepEqual(tpl.providerTokenEnvs, { alpha: 'ALPHA_CLOUD_KEY', beta: 'BETA_CLOUD_KEY' });

  const blocked = await call('/api/apps/instances', {
    method: 'POST',
    body: { instanceId: 'cloud_main', app: 'custom-cloud', enabled: true, essential: true, settings: { backend: 'alpha' }, hash: listRes.body.configHash },
  });
  assert.equal(blocked.status, 400);
  assert.match(blocked.body.error, /ALPHA_CLOUD_KEY/);

  const created = await call('/api/apps/instances', {
    method: 'POST',
    body: { instanceId: 'cloud_main', app: 'custom-cloud', enabled: true, essential: false, tokenEnv: 'TOP_KEY', settings: { backend: 'alpha', cloudKeyEnv: 'SET_KEY' }, hash: listRes.body.configHash },
  });
  assert.equal(created.status, 200);
  const after = (await call('/api/apps')).body.instances.find((item: any) => item.instanceId === 'cloud_main');
  assert.equal(after.tokenEnv, 'SET_KEY', 'settings-first precedence must resolve SET_KEY on backend');

  // Frontend InstanceEditorModal renders single credential editor targeting SET_KEY and writes ONLY to SET_KEY (never TOP_KEY)
  const { mount, root, window } = mountView(t);
  const request = globalThis.fetch;
  const writtenSecrets: string[] = [];
  t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) => {
    if (url.startsWith(`http://127.0.0.1:${port}/`)) return request(url, init);
    if (url === '/api/secrets' && init?.method === 'PUT') writtenSecrets.push(JSON.parse(String(init.body)).name);
    return request(`http://127.0.0.1:${port}${url}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...init?.headers } });
  });
  setLang('en');
  render(html`<${AppsPage} />`, mount);
  await waitUntil(() => [...root.querySelectorAll('.app-card')].some(c => c.textContent?.includes('cloud_main')), 'cloud_main loaded');
  const card = [...root.querySelectorAll('.app-card')].find(c => c.textContent?.includes('cloud_main'))!;
  await act(async () => { card.querySelector<HTMLButtonElement>('.app-card-foot button')!.click(); await setImmediate(); });

  await t.waitFor(() => assert.ok(root.querySelector('#edit-enabled')));
  assert.deepEqual([...root.querySelectorAll('[data-secret-env]')].map(n => n.getAttribute('data-secret-env')), ['SET_KEY']);
  await act(async () => { root.querySelector<HTMLButtonElement>('.inline-secret-trigger')!.click(); await setImmediate(); });
  await act(async () => {
    const input = root.querySelector<HTMLInputElement>('.inline-secret-input')!;
    input.value = 'synthetic-cloud-secret';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await setImmediate();
  });
  await act(async () => { root.querySelector<HTMLButtonElement>('.inline-secret-box .primary')!.click(); await setImmediate(); });
  await waitUntil(() => !root.querySelector('.inline-secret-input'), 'SET_KEY saved');
  assert.deepEqual(writtenSecrets, ['SET_KEY']);

  // Clearing cloudKeyEnv switches target to TOP_KEY; clearing tokenEnv switches to provider default (BETA_CLOUD_KEY after switching backend)
  await act(async () => {
    const el = root.querySelector<HTMLInputElement>('#edit-cloud_main-cloudKeyEnv')!;
    el.value = '   ';
    el.dispatchEvent(new window.Event('input', { bubbles: true }));
    await setImmediate();
  });
  assert.deepEqual([...root.querySelectorAll('[data-secret-env]')].map(n => n.getAttribute('data-secret-env')), ['TOP_KEY']);
  await act(async () => {
    const el = root.querySelector<HTMLInputElement>('#edit-token-env')!;
    el.value = '   ';
    el.dispatchEvent(new window.Event('input', { bubbles: true }));
    await setImmediate();
  });
  await act(async () => {
    const sel = root.querySelector<HTMLSelectElement>('#edit-cloud_main-backend')!;
    sel.querySelector<HTMLOptionElement>('option[value="beta"]')!.selected = true;
    sel.dispatchEvent(new window.Event('change', { bubbles: true }));
    await setImmediate();
  });
  assert.deepEqual([...root.querySelectorAll('[data-secret-env]')].map(n => n.getAttribute('data-secret-env')), ['BETA_CLOUD_KEY']);

  // 3. A saved alias applies until an instance token name overrides it.
  const bili = JSON.parse(readFileSync(new URL('../packages/bilibili/app.json', import.meta.url), 'utf8'));
  assert.equal(appCredentialPolicy(bili), 'optional');
  assert.equal(credentialTarget('bilibili', bili, undefined, { cookieEnv: 'CUSTOM_COOKIE' }).effective, 'CUSTOM_COOKIE');
  assert.equal(credentialTarget('bilibili', bili, 'EXPLICIT_BILI', { cookieEnv: 'CUSTOM_COOKIE' }).effective, 'EXPLICIT_BILI');
  assert.equal(credentialTarget('bilibili', bili, '   ', { cookieEnv: '' }).effective, 'BILIBILI_COOKIE');
}));
