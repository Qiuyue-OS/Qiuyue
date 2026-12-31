import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { credentialNames } from '../src/credentials.js';
import {
  LEGACY_CONFIG_KEYS,
  appCredentials,
  conversationPolicyMode,
  isIgnoredActor,
  loadConfig,
  residentDisplayName,
  resolveDefaultGalleryDirectory,
  resolveDrawingsDirectory,
} from '../src/config.js';
import { AppHost } from '../src/app-host.js';
import { AppManager } from '../src/app-manager.js';
import { AppRegistry } from '../src/app-registry.js';
import { createBuiltinAppRegistrations } from '../src/apps/index.js';
import { DrawingLibrary } from '../src/apps/gallery/store.js';
import { Store } from '../src/store.js';
import { defaultFading } from '../src/memory-strength.js';
import { installStaticMockQqApp } from './mock-qq-app.js';
import { installStaticPackageApp } from './packaged-apps.js';

const cliUrl = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), cliUrl, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('memory.fading overlays profile-local numeric defaults and validates the resulting curve', t => {
  const example = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  assert.deepEqual(example.memory.fading, defaultFading);
  const dir = mkdtempSync(join(tmpdir(), 'fading-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, example.personaFile), 'Synthetic persona');
  const path = join(dir, 'config.json');
  const load = (fading?: unknown) => {
    writeFileSync(path, JSON.stringify({ ...example, memory: { retentionDays: 37, fading } }));
    return loadConfig(path).memory;
  };
  assert.deepEqual(load().fading, defaultFading);
  const custom = load({ normalHalfLifeDays: 4.5, reinforcementGapHours: 0, useWeight: 0, fullThreshold: 1 });
  assert.equal(custom.retentionDays, 37);
  assert.equal(custom.fading.normalHalfLifeDays, 4.5);
  assert.equal(custom.fading.confirmationWeight, 0.5);
  assert.equal(custom.fading.reinforcementGapHours, 0);
  custom.fading.cueThreshold = 0.01;
  assert.deepEqual(load({}).fading, defaultFading);
  for (const invalid of [null, [], 'slow', { typo: 1 }, { lowHalfLifeDays: 0 }, { normalHalfLifeDays: '7' },
    { highHalfLifeDays: 10 }, { understandingMultiplier: 0.5 }, { maxHalfLifeDays: 729 },
    { fullThreshold: 1.1 }, { summaryThreshold: 0.65 }, { cueThreshold: 0.31 }, { cueThreshold: 0 },
    { reinforcementGapHours: -1 }, { useWeight: 2 }, { confirmationWeight: -0.1 }, { weakenFactor: 0 },
    { weakenFactor: 1 }, { recallWeightFloor: -1 }, { deliberateWeight: 1.1 }]) {
    assert.throws(() => load(invalid), /memory\.fading/, JSON.stringify(invalid));
  }
});

test('loadConfig strictly rejects all 6 legacy top-level keys with apps migrate guidance', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-legacy-reject-'));
  try {
    const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, base.personaFile), 'Qiuyue');
    const path = join(dir, 'config.json');
    const legacyFixtures: Record<string, unknown> = {
      adapters: [],
      plugins: { gallery: true },
      extensions: { directory: 'plugins' },
      web: { enabled: true },
      drawing: { enabled: false },
      snowluma: { url: 'ws://127.0.0.1:3001', selfId: 123456789 },
    };
    assert.deepEqual([...LEGACY_CONFIG_KEYS].sort(), Object.keys(legacyFixtures).sort());
    for (const [key, value] of Object.entries(legacyFixtures)) {
      writeFileSync(path, JSON.stringify({ ...base, [key]: value }));
      assert.throws(
        () => loadConfig(path),
        error => error instanceof Error && error.message.includes(key) && error.message.includes('apps migrate --config'),
        `expected legacy key "${key}" to be rejected with apps migrate guidance`,
      );
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('config.example.json loads cleanly and validates unified apps, multi-instance IDs, accountIdPattern, uniqueness, configSchema, and static catalogs without running external code (ADR-0020)', () => {
  const examplePath = fileURLToPath(new URL('../config.example.json', import.meta.url));
  const example = loadConfig(examplePath);
  assert.equal(example.persona, readFileSync(new URL('../persona.example.md', import.meta.url), 'utf8'));
  assert.equal(example.identity?.name, 'Qiuyue');
  assert.equal(residentDisplayName(example), 'Qiuyue');
  assert.equal(example.life.enabled, true);
  assert.equal(example.life.allowFiction, true);
  assert.equal(example.limits.maxTurnsPerRun, 16);
  assert.equal(example.apps.discord_main, undefined);
  assert.equal(example.apps.telegram_main, undefined);
  assert.equal(example.apps.qq_main, undefined);
  assert.equal(example.apps.gallery?.enabled, true);
  assert.equal(example.apps['web-reader']?.enabled, true);
  assert.equal(example.apps['web-search']?.enabled, false);
  assert.equal(example.apps.drawing?.enabled, false);
  assert.equal(example.embedding.enabled, false);
  assert.equal(example.embedding.apiKeyEnv, '');
  assert.equal(example.embedding.rerank?.apiKeyEnv, '');
  assert.equal(example.embedding.searchRerank, undefined);

  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-apps-config-'));
  try {
    const base = JSON.parse(readFileSync(examplePath, 'utf8'));
    writeFileSync(join(dir, base.personaFile), 'Qiuyue');
    const appsDir = join(dir, 'apps');
    installStaticPackageApp(appsDir, 'discord');
    installStaticPackageApp(appsDir, 'telegram');
    installStaticMockQqApp(appsDir);
    const qqBase = {
      app: 'snowluma',
      enabled: false,
      accountId: '123456789',
      tokenEnv: 'SNOWLUMA_TOKEN',
      tools: { allow: '*', deny: [] },
      settings: { url: 'ws://127.0.0.1:3001', groups: [100], maxStreamBytes: 32_000_000, features: { stickers: true, faces: true, qzoneShare: true } },
    };
    const extDir = join(appsDir, 'demo-ext');
    mkdirSync(extDir, { recursive: true });
    // ADR-0020: loadConfig must NEVER execute external index.mjs!
    writeFileSync(join(extDir, 'index.mjs'), 'throw new Error("EXTERNAL_CODE_MUST_NOT_EXECUTE");\n');
    writeFileSync(join(extDir, 'app.json'), JSON.stringify({
      id: 'demo-ext',
      apiVersion: 3,
      name: 'Demo External',
      version: '1.0.0',
      catalogFile: 'catalog.json',
      traits: {
        multiInstance: true,
        account: { platform: 'qq', required: true, accountIdPattern: '^[1-9][0-9]{4,15}$', defaultTokenEnv: 'DEMO_EXT_TOKEN' },
      },
      defaults: { limit: 10 },
      configSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 50 },
          apiKeyEnv: { type: 'string', credential: true },
        },
        additionalProperties: false,
      },
    }));
    writeFileSync(join(extDir, 'catalog.json'), JSON.stringify({
      actions: [
        { name: 'ping', readOnly: true, inputSchema: { type: 'object', properties: {} } },
        { name: 'post', readOnly: false, inputSchema: { type: 'object', properties: { body: { type: 'string' } }, required: ['body'] } },
      ],
    }));

    const path = join(dir, 'config.json');
    const load = (override: Record<string, unknown>) => {
      writeFileSync(path, JSON.stringify({ ...base, ...override }));
      return loadConfig(path);
    };

    // Valid external multi-instance app + 64-bit Discord Snowflake (> Number.MAX_SAFE_INTEGER) + SnowLuma companion tools deny
    const ok = load({
      apps: {
        ...base.apps,
        qq_main: { ...qqBase, tools: { allow: '*', deny: ['delete_msg', 'share_qzone_post', 'view_face'] } },
        discord_main: {
          app: 'discord',
          enabled: true,
          accountId: '12345678901234567890',
          tokenEnv: 'DISCORD_BOT_TOKEN',
          tools: { allow: '*', deny: ['bulkDeleteMessages'] },
          settings: { intents: 65025, allowGuildIds: [] },
        },
        demo_1: {
          app: 'demo-ext',
          enabled: true,
          accountId: '987654321',
          tokenEnv: 'CUSTOM_DEMO_TOKEN',
          tools: { allow: ['ping', 'post'], deny: ['post'] },
          settings: { limit: 25, apiKeyEnv: 'DEMO_EXTRA_KEY' },
        },
      },
    });
    assert.equal(ok.apps.discord_main?.accountId, '12345678901234567890');
    assert.equal(ok.apps.demo_1?.settings.limit, 25);
    assert.equal(ok.appsDirectory, appsDir);
    assert.equal(ok.appsDataDirectory, join(dir, 'data/apps'));
    assert.equal(ok.appReloadTimeoutMs, 120000);

    // Invalid apps top-level shape / unknown app ID
    for (const apps of [null, [], 'gallery', false]) assert.throws(() => load({ apps }), /apps must be an object/);
    assert.throws(() => load({ apps: { ghost: { app: 'no-such-app' } } }), /Unknown app "no-such-app" referenced by apps\.ghost\. No app with this ID is built in or installed in /);
    // An App that ships under packages/ but is not installed says how to install it, into this configuration's apps directory.
    assert.throws(
      () => load({ apps: { music_main: { app: 'music', enabled: false } } }),
      error => error instanceof Error
        && error.message.includes('Unknown app "music" referenced by apps.music_main.')
        && error.message.includes(`npm run app:install -- music --dir ${appsDir}`)
        && error.message.includes('docs/apps.md'),
    );
    // A retired App names the built-in one that replaced it.
    assert.throws(() => load({ apps: { searxng_main: { app: 'searxng' } } }), /Unknown app "searxng" referenced by apps\.searxng_main\. .*merged into the built-in "web-search" app.*settings\.provider/);
    assert.throws(() => load({ apps: { gallery: 'yes' } }), /boolean.*object/);

    // Singleton vs multiInstance ID checks
    assert.throws(() => load({ apps: { my_gallery: { app: 'gallery', enabled: true } } }), /singleton.*gallery/i);
    assert.throws(() => load({ apps: { 'bad-id': { app: 'snowluma', accountId: '123456789' } } }), /Invalid/);

    // account.required and accountIdPattern (including bad Discord Snowflake & short QQ ID)
    assert.throws(() => load({ apps: { qq_main: { app: 'snowluma', enabled: true } } }), /requires accountId/i);
    assert.throws(() => load({ apps: { qq_main: { app: 'snowluma', enabled: true, accountId: '123' } } }), /accountId/);
    assert.throws(() => load({ apps: { discord_main: { app: 'discord', enabled: true, accountId: '12345' } } }), /accountId/);

    // Global ${platform}:${accountId} uniqueness across enabled instances (even across DIFFERENT apps sharing platform 'qq')
    assert.throws(() => load({
      apps: {
        qq_main: { app: 'snowluma', enabled: true, accountId: '123456789' },
        qq_dup: { app: 'snowluma', enabled: true, accountId: '123456789' },
      },
    }), /Duplicate platform account "qq:123456789"/);
    assert.throws(() => load({
      apps: {
        qq_main: { app: 'snowluma', enabled: true, accountId: '123456789' },
        demo_dup: { app: 'demo-ext', enabled: true, accountId: '123456789' },
      },
    }), /Duplicate platform account "qq:123456789"/);
    // Disabled duplicate is allowed
    assert.doesNotThrow(() => load({
      apps: {
        qq_main: { app: 'snowluma', enabled: true, accountId: '123456789' },
        qq_standby: { app: 'snowluma', enabled: false, accountId: '123456789' },
      },
    }));

    // Static catalog.json tools.allow / tools.deny validation (both built-in and external)
    assert.throws(() => load({ apps: { qq_main: { ...qqBase, tools: { allow: ['not_a_real_op'], deny: [] } } } }), /Unknown operation/);
    assert.throws(() => load({ apps: { demo_1: { app: 'demo-ext', accountId: '987654321', tools: { allow: '*', deny: ['unknown_ext_op'] } } } }), /Unknown operation/);

    // configSchema validation & credential env var pattern
    assert.throws(() => load({ apps: { demo_1: { app: 'demo-ext', accountId: '987654321', settings: { limit: 999 } } } }), /limit/);
    assert.throws(() => load({ apps: { demo_1: { app: 'demo-ext', accountId: '987654321', settings: { bogus: true } } } }), /bogus|unknown|additional/i);
    assert.throws(() => load({ apps: { demo_1: { app: 'demo-ext', accountId: '987654321', tokenEnv: 'bad-env-name' } } }), /environment variable/);
    assert.throws(() => load({ apps: { demo_1: { app: 'demo-ext', accountId: '987654321', settings: { apiKeyEnv: 'bad-key' } } } }), /environment variable/);
    assert.throws(() => load({ appReloadTimeoutMs: 50 }), /appReloadTimeoutMs/);
    assert.throws(() => load({ appReloadTimeoutMs: 999_999 }), /appReloadTimeoutMs/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI apps migrate --config converts legacy configs with loadConfig verification and CLI validate passes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-cli-migrate-'));
  try {
    const example = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    installStaticMockQqApp(join(dir, 'apps'));
    writeFileSync(join(dir, 'persona.md'), 'Qiuyue');
    const dbPath = join(dir, 'data', 'life.sqlite');
    mkdirSync(join(dir, 'data'), { recursive: true });
    const seedStore = new Store(dbPath);
    seedStore.close();

    const { apps: _a, appsDirectory: _ad, appsDataDirectory: _add, appReloadTimeoutMs: _ar, ...core } = example;
    const configPath = join(dir, 'config.json');
    const legacyRaw = {
      ...core,
      personaFile: 'persona.md',
      database: 'data/life.sqlite',
      socket: 'data/control.sock',
      model: {
        provider: 'test-gw',
        id: 'vision-1',
        api: 'openai-completions',
        apiKeyEnv: 'MODEL_API_KEY',
        baseUrl: 'https://api.example.com/v1',
        input: ['text', 'image'],
        contextWindow: 131072,
        maxTokens: 32768,
      },
      adapters: [
        { id: 'qq_main', driver: 'snowluma', accountId: '123456789', url: 'ws://127.0.0.1:3001', tokenEnv: 'SNOWLUMA_TOKEN', groups: [100] },
      ],
      plugins: { gallery: true, 'qq-main-qq-stickers': false },
      web: { enabled: true, searchUrl: 'https://api.deepseek.com/v1/tools/search', searchApiKeyEnv: 'DEEPSEEK_API_KEY' },
      drawing: { enabled: false, baseUrl: 'https://api.openai.com/v1', model: 'img-1', apiKeyEnv: 'MODEL_API_KEY', dir: 'data/drawings' },
    };
    writeFileSync(configPath, JSON.stringify(legacyRaw, null, 2));

    // Dry run reports plan without mutating legacy config.
    const dry = runCli(['apps', 'migrate', '--dry-run', '--config', configPath]);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /qq_main/);
    assert.ok('adapters' in JSON.parse(readFileSync(configPath, 'utf8')));

    // Real migration rewrites config, validates via loadConfig, and allows CLI validate to succeed.
    const mig = runCli(['apps', 'migrate', '--config', configPath]);
    assert.equal(mig.status, 0, mig.stderr);
    const migrated = loadConfig(configPath);
    assert.equal(migrated.apps.qq_main?.app, 'snowluma');
    assert.equal((migrated.apps.qq_main?.settings.features as Record<string, unknown>)?.stickers, false);

    const validated = runCli(['validate', '--config', configPath], {
      MODEL_API_KEY: 'test-model-key',
      SNOWLUMA_TOKEN: 'test-qq-token',
      DEEPSEEK_API_KEY: 'test-search-key',
    });
    assert.equal(validated.status, 0, `${validated.stdout}\n${validated.stderr}`);
    assert.match(validated.stdout, /qq_main/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('context budgets use tokens with validated reserves and bounded compaction settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-context-config-'));
  try {
    const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, base.personaFile), 'Qiuyue');
    const path = join(dir, 'config.json');
    const load = (raw: typeof base) => { writeFileSync(path, JSON.stringify(raw)); return loadConfig(path); };
    const defaults = load(base);
    assert.equal(defaults.limits.contextTokens, 262144);
    assert.equal(defaults.limits.outputReserveTokens, 32768);
    assert.equal(defaults.limits.maxTurnsPerRun, 16);
    delete base.limits.outputReserveTokens;
    delete base.limits.maxTurnsPerRun;
    assert.equal(load(base).limits.outputReserveTokens, 32768);
    assert.equal(load(base).limits.maxTurnsPerRun, 16);
    assert.equal(load({ ...base, limits: { ...base.limits, maxTurnsPerRun: null } }).limits.maxTurnsPerRun, null);
    assert.equal(load({ ...base, limits: { ...base.limits, maxTurnsPerRun: 24 } }).limits.maxTurnsPerRun, 24);
    assert.throws(() => load({ ...base, limits: { ...base.limits, maxTurnsPerRun: 0 } }), /maxTurnsPerRun/);
    assert.equal(defaults.compaction.keepRecentTokens, 12000);
    assert.equal(defaults.compaction.strategy, 'auto');
    assert.equal(load({ ...base, compaction: { strategy: 'summary' } }).compaction.strategy, 'summary');
    assert.throws(() => load({ ...base, compaction: { strategy: 'invalid' } }), /compaction.strategy/);
    assert.equal(defaults.compaction.summaryMaxTokens, 2048);
    assert.throws(() => load({ ...base, limits: { ...base.limits, contextTokens: 5000 } }), /output reserve and safety margin/);
    for (const value of [0, -1, 1.5]) {
      assert.throws(() => load({ ...base, compaction: { ...base.compaction, keepRecentTokens: value } }), /keepRecentTokens/);
    }
    assert.throws(() => load({ ...base, compaction: { ...base.compaction, summaryMaxTokens: 40000 } }), /summaryMaxTokens/);
    assert.throws(() => load({ ...base, compaction: { ...base.compaction, retries: 4 } }), /retries/);
    assert.equal(load({ ...base, compaction: { ...base.compaction, retries: 0 } }).compaction.retries, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('quick start uses the edited persona.md even while both starter templates exist', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-quick-start-'));
  try {
    const path = join(dir, 'config.json');
    writeFileSync(path, readFileSync(new URL('../config.example.json', import.meta.url)));
    writeFileSync(join(dir, 'persona.example.md'), 'English starter');
    writeFileSync(join(dir, 'persona.example.zh.md'), '中文示例');
    assert.throws(() => loadConfig(path), /persona\.md/);
    writeFileSync(join(dir, 'persona.md'), 'Custom resident');
    assert.equal(loadConfig(path).persona, 'Custom resident');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('persona files resolve relative to the configuration and preserve multiline UTF-8 content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-persona-'));
  try {
    const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    const path = join(dir, 'config.json');
    mkdirSync(join(dir, 'prompts'));
    const personaPath = join(dir, 'prompts', 'persona.md');
    const persona = '# Identity\n\n秋月\n\n## Style\nNatural and concise.\n';
    writeFileSync(personaPath, persona);
    for (const file of ['prompts/persona.md', personaPath]) {
      raw.personaFile = file;
      writeFileSync(path, JSON.stringify(raw));
      assert.equal(loadConfig(path).persona, persona);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('persona configuration rejects invalid paths and missing or blank content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-persona-invalid-'));
  try {
    const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    const path = join(dir, 'config.json');
    const load = () => { writeFileSync(path, JSON.stringify(raw)); return loadConfig(path); };
    for (const value of ['', '  ', null, false, 42]) {
      raw.personaFile = value;
      assert.throws(load, /personaFile.*non-empty file path/);
    }
    raw.personaFile = 'missing.md';
    assert.throws(load, /ENOENT/);
    raw.personaFile = 'persona.md';
    writeFileSync(join(dir, raw.personaFile), ' \n\t');
    assert.throws(load, /persona content.*must not be empty/);
    writeFileSync(join(dir, raw.personaFile), 'Qiuyue');
    delete raw.personaFile;
    assert.throws(load, /personaFile.*non-empty file path/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('custom model configuration requires explicit protocol, endpoint and capability metadata', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-model-config-'));
  try {
    const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, raw.personaFile), 'Qiuyue');
    const path = join(dir, 'config.json');
    const model = {
      provider: 'my-gateway', id: 'private-model', api: 'openai-completions', apiKeyEnv: 'MODEL_API_KEY',
      baseUrl: 'https://gateway.example/v1', input: ['text', 'image'], contextWindow: 131072, maxTokens: 32768,
    };
    const load = (override: Record<string, unknown>) => {
      writeFileSync(path, JSON.stringify({ ...raw, model: { ...model, ...override } }));
      return loadConfig(path);
    };
    assert.equal(load({}).model.provider, 'my-gateway');
    for (const baseUrl of [undefined, null, '', ['https://gateway.example'], 'ftp://gateway.example', 'https://user:secret@gateway.example', 'https://gateway.example?key=secret']) assert.throws(() => load({ baseUrl }), /baseUrl/);
    for (const api of ['unknown', 'toString', {}, null]) assert.throws(() => load({ api }), /model.api/);
    assert.throws(() => load({ api: undefined }), /model.api/);
    for (const input of [undefined, [], ['audio'], ['image'], 'text']) assert.throws(() => load({ input }), /model.input/);
    for (const field of ['contextWindow', 'maxTokens']) for (const value of [undefined, 0, -1, 1.5, '1000']) assert.throws(() => load({ [field]: value }), new RegExp(`model.${field}`));
    assert.throws(() => load({ maxTokens: 200000 }), /maxTokens.*contextWindow/);
    assert.throws(() => load({ reasoning: 'true' }), /reasoning/);
    for (const thinkingLevel of ['deep', 'none', true]) assert.throws(() => load({ thinkingLevel }), /model.thinkingLevel/);
    for (const compat of [null, [], { maxTokensField: 'tokens' }, { supportsStore: 'false' }, { typo: true }]) assert.throws(() => load({ compat }), /compat/);
    assert.deepEqual(load({ compat: { maxTokensField: 'max_tokens' } }).model.compat, { maxTokensField: 'max_tokens' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('embedding is off by default and, when on, needs an endpoint, a model, and a threshold for that model', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-embedding-config-'));
  try {
    const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, base.personaFile), 'Qiuyue');
    const path = join(dir, 'config.json');
    const load = (embedding: Record<string, unknown>) => { writeFileSync(path, JSON.stringify({ ...base, embedding })); return loadConfig(path); };
    const on = { enabled: true, baseUrl: 'https://llm.example/v1', model: 'embedder' };
    delete base.embedding;
    assert.deepEqual(load({}).embedding, {
      enabled: false, baseUrl: '', model: '', apiKeyEnv: '', threshold: 0.65, searchThreshold: 0.55, limit: 3, timeoutMs: 15_000, selfNames: [],
      rerank: { enabled: false, baseUrl: '', model: '', apiKeyEnv: '', timeoutMs: 2_000, candidates: 18, disableThinking: true, generateDescriptions: true },
    });
    assert.equal(load(on).embedding.apiKeyEnv, 'MODEL_API_KEY');
    assert.equal(load(on).embedding.rerank?.apiKeyEnv, 'MODEL_API_KEY');
    assert.equal(load({ ...on, dimensions: 768, indexBatchSize: 1 }).embedding.dimensions, 768);
    for (const dimensions of [0, -2, '768', 1.5, null]) assert.throws(() => load({ ...on, dimensions }), /embedding\.dimensions/);
    for (const indexBatchSize of [0, 65, 1.5]) assert.throws(() => load({ ...on, indexBatchSize }), /embedding\.indexBatchSize/);
    assert.throws(() => load({ ...on, apiKeyEnv: '' }), /environment variable/);
    assert.equal(load({ ...on, selfNames: ['秋月'] }).embedding.selfNames[0], '秋月');
    for (const baseUrl of ['', 'ftp://llm.example', 'https://user:pass@llm.example/v1', 'https://llm.example/v1?key=1']) assert.throws(() => load({ ...on, baseUrl }), /embedding.baseUrl/);
    assert.throws(() => load({ ...on, model: ' ' }), /embedding.model/);
    for (const threshold of [0, 1, '0.6']) assert.throws(() => load({ ...on, threshold }), /embedding.threshold/);
    for (const searchThreshold of [0, 1.2, null]) assert.throws(() => load({ ...on, searchThreshold }), /embedding.searchThreshold/);
    for (const limit of [0, 21, 1.5]) assert.throws(() => load({ ...on, limit }), /embedding.limit/);
    for (const stickerThreshold of [0, 1, '0.65']) assert.throws(() => load({ ...on, stickerThreshold }), /embedding.stickerThreshold/);
    for (const stickerLimit of [0, 21, 2.5]) assert.throws(() => load({ ...on, stickerLimit }), /embedding.stickerLimit/);
    assert.throws(() => load({ ...on, selfNames: [''] }), /selfNames/);
    assert.throws(() => load({ ...on, apiKeyEnv: 'not-a-name' }), /environment variable/);
    assert.throws(() => load({ ...on, enabled: 'yes' }), /boolean/);

    const searchDisabled = load({ ...on, apiKeyEnv: 'EMBED_KEY', searchRerank: { enabled: false } });
    assert.deepEqual(searchDisabled.embedding.searchRerank, {
      enabled: false, api: 'flat', url: '', model: '', apiKeyEnv: '', timeoutMs: 2000,
    });
    assert.equal(credentialNames(searchDisabled).includes(''), false);
    const searchOn = { enabled: true, url: 'https://rerank.example/v1/rerank', model: 'reranker-v1', apiKeyEnv: 'SEARCH_RERANK_KEY' };
    const search = load({ ...on, apiKeyEnv: 'EMBED_KEY', searchRerank: searchOn }).embedding;
    assert.deepEqual(search.searchRerank, { ...searchOn, api: 'flat', timeoutMs: 2000 });
    assert.equal(search.rerank?.enabled, false);
    for (const [api, expected] of [['flat', 'flat'], ['nested', 'nested'], ['standard', 'flat'], ['dashscope', 'nested']]) {
      const searchRerank = { ...searchOn, api, timeoutMs: 3500 };
      assert.deepEqual(load({ ...on, searchRerank }).embedding.searchRerank, { ...searchRerank, api: expected });
      assert.equal(JSON.parse(readFileSync(path, 'utf8')).embedding.searchRerank.api, api);
    }
    assert.throws(() => load({ ...on, searchRerank: true }), /embedding\.searchRerank must be an object/);
    assert.throws(() => load({ ...on, searchRerank: { ...searchOn, enabled: 'yes' } }), /searchRerank\.enabled/);
    for (const api of ['cohere', 'openai', '', null]) assert.throws(() => load({ ...on, searchRerank: { ...searchOn, api } }), /searchRerank\.api must be "flat" or "nested"/);
    for (const url of [undefined, '', ' ', 'ftp://rerank.example/rerank', 'https://user:pass@rerank.example/rerank', 'https://rerank.example/rerank?k=1', 'https://rerank.example/rerank#x', ' https://rerank.example/rerank', 42]) {
      assert.throws(() => load({ ...on, searchRerank: { ...searchOn, url } }), /searchRerank\.url/);
    }
    assert.throws(() => load({ ...on, searchRerank: { enabled: false, url: 'ftp://bad.example/rerank' } }), /searchRerank\.url/);
    for (const model of [undefined, '', ' ', 42]) assert.throws(() => load({ ...on, searchRerank: { ...searchOn, model } }), /searchRerank\.model/);
    // Never inherit embedding.apiKeyEnv when searchRerank is enabled.
    for (const apiKeyEnv of [undefined, '', 'not-a-name', 42]) assert.throws(() => load({ ...on, apiKeyEnv: 'EMBED_KEY', searchRerank: { ...searchOn, apiKeyEnv } }), /searchRerank\.apiKeyEnv/);
    assert.throws(() => load({ ...on, searchRerank: { enabled: false, apiKeyEnv: 'not-a-name' } }), /searchRerank\.apiKeyEnv/);
    for (const timeoutMs of [0, 1.5, '2000']) assert.throws(() => load({ ...on, searchRerank: { ...searchOn, timeoutMs } }), /searchRerank\.timeoutMs/);

    // embedding.rerank inherits baseUrl and apiKeyEnv from embedding and validates its own limits and credentials.
    const inherited = load({ ...on, apiKeyEnv: 'EMBED_KEY', rerank: { enabled: true, model: 'qwen3.6-flash' } });
    assert.deepEqual(inherited.embedding.rerank, {
      enabled: true, baseUrl: 'https://llm.example/v1', model: 'qwen3.6-flash', apiKeyEnv: 'EMBED_KEY', timeoutMs: 2_000, candidates: 18, disableThinking: true, generateDescriptions: true,
    });
    const rerankOn = { enabled: true, model: 'qwen3.6-flash' };
    for (const temperature of [-0.1, 2.1, '0', null]) assert.throws(() => load({ ...on, rerank: { ...rerankOn, temperature } }), /rerank\.temperature/);
    for (const key of ['maxTokens', 'descriptionMaxTokens', 'descriptionTimeoutMs']) {
      for (const bad of [0, -1, 1.5, '2']) assert.throws(() => load({ ...on, rerank: { ...rerankOn, [key]: bad } }), new RegExp('rerank\\.' + key));
    }
    assert.throws(() => load({ ...on, rerank: 'yes' }), /embedding.rerank must be an object/);
    for (const baseUrl of ['ftp://llm.example', 'https://user:pass@llm.example/v1', 'https://llm.example/v1?key=1']) assert.throws(() => load({ ...on, rerank: { ...rerankOn, baseUrl } }), /embedding.rerank.baseUrl/);
    assert.throws(() => load({ ...on, rerank: { ...rerankOn, model: ' ' } }), /embedding.rerank.model/);
    for (const timeoutMs of [0, -1, 1.5, '2000']) assert.throws(() => load({ ...on, rerank: { ...rerankOn, timeoutMs } }), /embedding.rerank.timeoutMs/);
    for (const candidates of [3, 41, 10.5, '18']) assert.throws(() => load({ ...on, rerank: { ...rerankOn, candidates } }), /embedding.rerank.candidates/);
    assert.throws(() => load({ ...on, rerank: { ...rerankOn, apiKeyEnv: 'bad-env' } }), /environment variable/);
    for (const flag of ['enabled', 'disableThinking', 'generateDescriptions']) assert.throws(() => load({ ...on, rerank: { ...rerankOn, [flag]: 'yes' } }), new RegExp(`embedding.rerank.${flag}`));
    assert.equal(load({ ...on, rerank: { ...rerankOn, thinkingFormat: 'thinking' } }).embedding.rerank?.thinkingFormat, 'thinking');
    assert.equal(load({ ...on, rerank: { ...rerankOn, thinkingFormat: 'enable_thinking' } }).embedding.rerank?.thinkingFormat, 'enable_thinking');
    for (const thinkingFormat of ['deepseek', 'auto', '', null, true]) assert.throws(() => load({ ...on, rerank: { ...rerankOn, thinkingFormat } }), /embedding\.rerank\.thinkingFormat/);
    const withParams = (allowed_openai_params: unknown) => load({ ...on, rerank: { ...rerankOn, allowed_openai_params } });
    assert.deepEqual(withParams(['thinking', 'temperature']).embedding.rerank?.allowed_openai_params, ['thinking', 'temperature']);
    assert.deepEqual(withParams([]).embedding.rerank?.allowed_openai_params, []);
    for (const invalid of ['thinking', null, {}, [true], ['thinking', ''], [' '], [' thinking']]) {
      assert.throws(() => withParams(invalid), /embedding\.rerank\.allowed_openai_params/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('free time defaults on within life, merges partial settings, and rejects a quiet range that runs backwards', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-free-time-config-'));
  try {
    const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, base.personaFile), 'Qiuyue');
    const path = join(dir, 'config.json');
    const load = (raw: typeof base) => { writeFileSync(path, JSON.stringify(raw)); return loadConfig(path); };
    const { freeTime: _example, ...life } = base.life;
    assert.deepEqual(load({ ...base, life }).life.freeTime, { enabled: true, quietMinMs: 600_000, quietMaxMs: 1_200_000, gapMs: 3_600_000, perDay: 8 });
    assert.equal(load({ ...base, life: { ...life, freeTime: { perDay: 3 } } }).life.freeTime.gapMs, 3_600_000);
    assert.throws(() => load({ ...base, life: { ...life, freeTime: { quietMinMs: 1_300_000 } } }), /quietMinMs cannot exceed quietMaxMs/);
    assert.throws(() => load({ ...base, life: { ...life, freeTime: { gapMs: 0 } } }), /gapMs must be a positive integer/);
    assert.throws(() => load({ ...base, life: { ...life, freeTime: { enabled: 'yes' } } }), /Switches must be boolean/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('timeZone defaults to the host and validates alongside group debounce, reflectionMaxHours, and conversation policies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-new-config-'));
  try {
    const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, base.personaFile), 'Qiuyue');
    const path = join(dir, 'config.json');
    const load = (override: Record<string, unknown>) => { writeFileSync(path, JSON.stringify({ ...base, ...override })); return loadConfig(path); };

    const defaults = load({});
    assert.equal(defaults.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
    assert.equal(defaults.limits.groupDebounceMs, undefined);
    assert.equal(defaults.limits.groupMaxDelayMs, undefined);
    assert.equal(defaults.memory.reflectionMaxHours, 24);
    assert.deepEqual(defaults.policies, { conversations: {}, ignoredActors: [] });

    // Valid overrides.
    const custom = load({
      timeZone: 'America/New_York',
      limits: { ...base.limits, groupDebounceMs: 8000, groupMaxDelayMs: 20000 },
      memory: { ...base.memory, reflectionMaxHours: 12 },
      policies: {
        conversations: {
          '*': 'normal',
          group: 'addressed-only',
          'qq:900:group:*': { mode: 'observe-only' },
          'qq:900:group:100': 'normal',
        },
        ignoredActors: ['qq:user:2854196310', 'qq:user:2854196310', 'telegram:user:77'],
      },
    });
    assert.equal(custom.timeZone, 'America/New_York');
    assert.equal(custom.limits.groupDebounceMs, 8000);
    assert.equal(custom.limits.groupMaxDelayMs, 20000);
    assert.equal(custom.memory.reflectionMaxHours, 12);
    assert.deepEqual(custom.policies.ignoredActors, ['qq:user:2854196310', 'telegram:user:77']);
    assert.equal(isIgnoredActor(custom.policies, 'qq:user:2854196310'), true);
    assert.equal(isIgnoredActor(custom.policies, 'qq:user:7'), false);
    // Specificity: exact ref > 4-part wildcard > type > *.
    assert.equal(conversationPolicyMode(custom.policies, 'qq:900:group:100'), 'normal');
    assert.equal(conversationPolicyMode(custom.policies, 'qq:900:group:200'), 'observe-only');
    assert.equal(conversationPolicyMode(custom.policies, 'telegram:1:group:-100'), 'addressed-only');
    assert.equal(conversationPolicyMode(custom.policies, 'qq:900:private:7'), 'normal');

    // Validation errors.
    for (const tz of ['', ' Mars/Olympus', 'Mars/Olympus', 123]) assert.throws(() => load({ timeZone: tz }), /Invalid timeZone/);
    assert.throws(() => load({ limits: { ...base.limits, groupDebounceMs: -1 } }), /groupDebounceMs/);
    assert.throws(() => load({ limits: { ...base.limits, groupMaxDelayMs: 0 } }), /groupMaxDelayMs/);
    assert.equal(load({ memory: { ...base.memory, reflectionMaxHours: 0 } }).memory.reflectionMaxHours, 0);
    assert.throws(() => load({ memory: { ...base.memory, reflectionMaxHours: -2 } }), /reflectionMaxHours/);
    assert.throws(() => load({ policies: [] }), /policies must be an object/);
    assert.throws(() => load({ policies: { extra: true } }), /Unknown policies\.extra/);
    assert.throws(() => load({ policies: { conversations: { 'bad:pattern': 'observe-only' } } }), /Invalid policies\.conversations key/);
    assert.throws(() => load({ policies: { conversations: { group: 'silent' } } }), /mode must be normal, addressed-only, or observe-only/);
    assert.throws(() => load({ policies: { conversations: { group: { mode: 'normal', extra: 1 } } } }), /Unknown field/);
    assert.throws(() => load({ policies: { ignoredActors: ['12345'] } }), /Invalid policies\.ignoredActors/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('resolveDrawingsDirectory and resolveDefaultGalleryDirectory avoid double data/ paths and keep gallery fallback decoupled from gallery.settings.dir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-gallery-dir-'));
  try {
    const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, base.personaFile), 'Qiuyue');
    const path = join(dir, 'config.json');
    const writeAndLoad = (apps: Record<string, unknown>) => {
      writeFileSync(path, JSON.stringify({ ...base, apps }));
      return loadConfig(path);
    };

    // 1. Omitted drawing + omitted gallery.settings.dir must resolve to <base>/data/drawings even when baseDir is omitted.
    const minimal = writeAndLoad({ gallery: true });
    assert.equal(resolveDrawingsDirectory(minimal), join(dir, 'data', 'drawings'));
    assert.equal(resolveDefaultGalleryDirectory(minimal), join(dir, 'data', 'drawings'));
    assert.equal(resolveDrawingsDirectory(minimal, dir), join(dir, 'data', 'drawings'));
    assert.equal(resolveDefaultGalleryDirectory(minimal, dir), join(dir, 'data', 'drawings'));

    // 2. resolveDefaultGalleryDirectory ignores apps.gallery.settings.dir and follows apps.drawing.settings.dir (or default).
    const withOverride = writeAndLoad({
      gallery: { enabled: true, settings: { dir: 'data/old-gallery' } },
      drawing: { enabled: false, settings: { dir: 'data/art-dir' } },
    });
    assert.equal(resolveDrawingsDirectory(withOverride), join(dir, 'data', 'old-gallery'));
    assert.equal(resolveDefaultGalleryDirectory(withOverride), join(dir, 'data', 'art-dir'));

    const galleryOnlyOverride = writeAndLoad({
      gallery: { enabled: true, settings: { dir: 'data/only-gallery' } },
    });
    assert.equal(resolveDrawingsDirectory(galleryOnlyOverride), join(dir, 'data', 'only-gallery'));
    assert.equal(resolveDefaultGalleryDirectory(galleryOnlyOverride), join(dir, 'data', 'drawings'));

    // 3. Hot-reloading gallery after removing gallery.settings.dir or changing drawing.settings.dir reads the fresh config.
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const idOld = `drawing:${crypto.randomUUID()}`;
    const idArt1 = `drawing:${crypto.randomUUID()}`;
    const idArt2 = `drawing:${crypto.randomUUID()}`;
    const store = new Store(':memory:');
    try {
      await new DrawingLibrary(store.db, join(dir, 'data', 'old-gallery')).save(idOld, png, 'png', { prompt: 'old', model: 'test', createdAt: 1, sources: [] });
      await new DrawingLibrary(store.db, join(dir, 'data', 'art-1')).save(idArt1, png, 'png', { prompt: 'art1', model: 'test', createdAt: 2, sources: [] });
      await new DrawingLibrary(store.db, join(dir, 'data', 'art-2')).save(idArt2, png, 'png', { prompt: 'art2', model: 'test', createdAt: 3, sources: [] });

      let activeConfig = writeAndLoad({
        gallery: { enabled: true, settings: { dir: 'data/old-gallery' } },
        drawing: { enabled: false, settings: { dir: 'data/art-1' } },
      });
      const host = new AppHost();
      const registry = new AppRegistry({
        builtins: createBuiltinAppRegistrations({
          store,
          host,
          baseDir: dir,
          defaultGalleryDir: () => resolveDefaultGalleryDirectory(activeConfig, dir),
        }),
        appsDirectory: activeConfig.appsDirectory,
      });
      const manager = new AppManager({
        config: activeConfig,
        registry,
        host,
        store,
        readConfig: () => (activeConfig = loadConfig(path)),
      });
      try {
        await manager.start();
        const eventFor = (id: string) => ({ id: `e:${id}`, key: `k:${id}`, kind: 'app:drawing:drawing', at: Date.now(), text: 'done', payload: { drawingId: id }, status: 'pending' as const });
        // Initially reads from gallery.settings.dir (data/old-gallery), not art-1.
        assert.ok(await host.images(eventFor(idOld))[0]!.load());
        assert.equal(await host.images(eventFor(idArt1))[0]!.load(), undefined);

        // Remove gallery.settings.dir override -> inherits drawing.settings.dir (data/art-1), NOT stale data/old-gallery!
        writeFileSync(path, JSON.stringify({
          ...base,
          apps: {
            gallery: true,
            drawing: { enabled: false, settings: { dir: 'data/art-1' } },
          },
        }));
        assert.equal((await manager.reload('gallery')).status, 'done');
        assert.ok(await host.images(eventFor(idArt1))[0]!.load());
        assert.equal(await host.images(eventFor(idOld))[0]!.load(), undefined);

        // Update drawing.settings.dir to data/art-2 and reload gallery -> switches to data/art-2!
        writeFileSync(path, JSON.stringify({
          ...base,
          apps: {
            gallery: true,
            drawing: { enabled: false, settings: { dir: 'data/art-2' } },
          },
        }));
        assert.equal((await manager.reload('gallery')).status, 'done');
        assert.ok(await host.images(eventFor(idArt2))[0]!.load());
        assert.equal(await host.images(eventFor(idArt1))[0]!.load(), undefined);
      } finally { await manager.stop(); }
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cli validate succeeds with a warning when no chat platform app is enabled, and declarative manifest URL formats reject unsafe chat URLs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-validate-neutral-'));
  try {
    const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    base.personaFile = 'persona.md';
    base.model = {
      provider: 'test-provider',
      id: 'test-vision-model',
      apiKeyEnv: 'MODEL_API_KEY',
      api: 'openai-completions',
      baseUrl: 'https://model.example/v1',
      input: ['text', 'image'],
      contextWindow: 131072,
      maxTokens: 4096,
    };
    writeFileSync(join(dir, 'persona.md'), 'Qiuyue');
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify(base, null, 2));
    const res = runCli(['validate', '--config', configPath], {
      MODEL_API_KEY: 'sk-test-key',
      DEEPSEEK_API_KEY: 'ds-test-key',
      QIUYUE_UI_LANGUAGE: 'en',
    });
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.valid, true);
    assert.deepEqual(parsed.problems, []);
    assert.ok(
      parsed.warnings.some((w: string) => w.includes('No chat platform app is enabled') && w.includes('npm run app:install')),
      `expected neutral no-chat warning, got: ${JSON.stringify(parsed.warnings)}`,
    );

    // Declarative http-url / ws-url-with-query manifest validation on external discord and telegram apps.
    const appsDir = join(dir, 'apps');
    installStaticPackageApp(appsDir, 'discord');
    installStaticPackageApp(appsDir, 'telegram');
    const writeAndLoad = (apps: Record<string, unknown>) => {
      writeFileSync(configPath, JSON.stringify({ ...base, apps }));
      return loadConfig(configPath);
    };
    assert.throws(
      () => writeAndLoad({ tg_main: { app: 'telegram', enabled: true, accountId: '900', settings: { url: 'https://api.telegram.org?x=1' } } }),
      /http-url|query|url/i,
    );
    assert.throws(
      () => writeAndLoad({ tg_main: { app: 'telegram', enabled: true, accountId: '900', settings: { url: 'https://user:pass@api.telegram.org' } } }),
      /http-url|credential|url/i,
    );
    assert.throws(
      () => writeAndLoad({ dc_main: { app: 'discord', enabled: true, accountId: '1234567890123456789', settings: { apiBaseUrl: 'https://discord.com/api/v10?foo=bar' } } }),
      /http-url|query|url/i,
    );
    assert.throws(
      () => writeAndLoad({ dc_main: { app: 'discord', enabled: true, accountId: '1234567890123456789', settings: { gatewayUrl: 'wss://gateway.discord.gg/?v=10#frag' } } }),
      /ws-url-with-query|fragment|url/i,
    );
    const ok = writeAndLoad({
      dc_main: { app: 'discord', enabled: true, accountId: '1234567890123456789', settings: { gatewayUrl: 'wss://gateway.discord.gg/?v=10&encoding=json' } },
    });
    assert.equal(ok.apps.dc_main?.settings.gatewayUrl, 'wss://gateway.discord.gg/?v=10&encoding=json');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('identity config validates optional resident display name without breaking legacy configs and residentDisplayName falls back by language', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-identity-config-'));
  try {
    const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, base.personaFile), 'Lin Cheng');
    const path = join(dir, 'config.json');
    const load = (raw: Record<string, unknown>) => {
      writeFileSync(path, JSON.stringify(raw));
      return loadConfig(path);
    };

    // Omitting identity keeps full backward compatibility and falls back by uiLanguage.
    const { identity: _omitted, ...withoutIdentity } = base;
    const enDefault = load({ ...withoutIdentity, uiLanguage: 'en' });
    assert.equal(enDefault.identity, undefined);
    assert.equal(residentDisplayName(enDefault), 'Digital Life');

    const zhDefault = load({ ...withoutIdentity, uiLanguage: 'zh' });
    assert.equal(zhDefault.identity, undefined);
    assert.equal(residentDisplayName(zhDefault), '数字生命');

    // Empty identity object is valid and uses fallback.
    const emptyObj = load({ ...withoutIdentity, identity: {}, uiLanguage: 'en' });
    assert.deepEqual(emptyObj.identity, {});
    assert.equal(residentDisplayName(emptyObj), 'Digital Life');

    // Valid name is trimmed and accepted up to 80 characters.
    const trimmed = load({ ...withoutIdentity, identity: { name: '  林澄  ' }, uiLanguage: 'en' });
    assert.deepEqual(trimmed.identity, { name: '林澄' });
    assert.equal(residentDisplayName(trimmed), '林澄');

    const maxLen = 'a'.repeat(80);
    assert.equal(load({ ...withoutIdentity, identity: { name: maxLen } }).identity?.name, maxLen);

    // Invalid shapes, empty/oversized names, and unknown keys are rejected.
    for (const bad of [null, [], 'Lin Cheng', 42, true]) {
      assert.throws(() => load({ ...withoutIdentity, identity: bad }), /identity must be an object/);
    }
    assert.throws(() => load({ ...withoutIdentity, identity: { name: 'Lin', extra: true } }), /Unknown identity\.extra/);
    for (const badName of ['', '   ', null, 123, false, [], 'a'.repeat(81), '中'.repeat(81)]) {
      assert.throws(() => load({ ...withoutIdentity, identity: { name: badName } }), /identity\.name must be a non-empty string/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('static credential checks follow the installed account trait and never load App code', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-credential-traits-'));
  try {
    const apps = join(dir, 'apps');
    const tg = installStaticPackageApp(apps, 'telegram');
    installStaticPackageApp(apps, 'discord');
    const file = join(dir, 'config.json');
    const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    raw.apps = {
      tg: { app: 'telegram', enabled: true, accountId: '900', tokenEnv: 'CUSTOM_TOKEN' },
      dc: { app: 'discord', enabled: true, accountId: '123456789012345678' },
    };
    writeFileSync(file, JSON.stringify(raw));
    writeFileSync(join(dir, raw.personaFile), 'Resident');
    const cfg = loadConfig(file);
    const check = (value: string) => appCredentials(cfg, name => name === 'CUSTOM_TOKEN' ? value : ' ').problems;
    assert.ok(check('invalid').some(p => p.includes('CUSTOM_TOKEN')));
    assert.ok(check('900:valid').some(p => p.includes('DISCORD_BOT_TOKEN')));
    assert.ok(!check('900:valid').some(p => p.includes('CUSTOM_TOKEN')));
    const manifestFile = join(tg, 'app.json');
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    manifest.traits.account.tokenFormat = 'non-empty';
    writeFileSync(manifestFile, JSON.stringify(manifest));
    assert.ok(!check('opaque').some(p => p.includes('CUSTOM_TOKEN')));
    manifest.traits.account.tokenFormat = 'invalid';
    writeFileSync(manifestFile, JSON.stringify(manifest));
    assert.ok(appCredentials(cfg).warnings.some(p => p.includes('tokenFormat')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('life.allowFiction defaults to true when omitted and preserves explicit false', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-life-fiction-default-'));
  try {
    const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, base.personaFile), 'Qiuyue');
    const file = join(dir, 'config.json');
    const load = (raw: Record<string, unknown>) => {
      writeFileSync(file, JSON.stringify(raw));
      return loadConfig(file);
    };

    const { life: _omittedLife, ...withoutLife } = base;
    assert.equal(load(withoutLife).life.allowFiction, true);
    assert.equal(load(withoutLife).life.enabled, true);

    const { allowFiction: _omittedAllowFiction, ...lifeWithoutAllowFiction } = base.life;
    assert.equal(load({ ...base, life: lifeWithoutAllowFiction }).life.allowFiction, true);

    assert.equal(load({ ...base, life: { ...base.life, allowFiction: false } }).life.allowFiction, false);
    assert.equal(load({ ...base, life: { ...base.life, allowFiction: true } }).life.allowFiction, true);

    for (const invalid of [null, 'false', 0]) {
      assert.throws(
        () => load({ ...base, life: { ...base.life, allowFiction: invalid } }),
        /Switches must be boolean values/,
      );
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
