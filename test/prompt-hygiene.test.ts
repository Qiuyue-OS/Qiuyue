import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AppHost, createAppInstanceSync } from '../src/app-host.js';
import { createBuiltinAppRegistrations } from '../src/apps/index.js';
import { formatChatRecordLegend, validateAppCatalog, type AppDefinition, type AppManifest } from '../src/app-sdk.js';
import { calendarCues } from '../src/brain-observation.js';
import { builtinSystemPrompt, systemPromptParts } from '../src/prompts.js';
import { PROMPT_TEMPLATE_SPECS, validatePromptRegistry } from '../src/prompts/registry.js';
import { Store } from '../src/store.js';
import { createTools } from '../src/tools.js';
import { config } from './helpers.js';
import { PACKAGED_APP_IDS } from './packaged-apps.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CJK_RE = /[\u4e00-\u9fff]/;

const FORBIDDEN_LEGACY_TERMS: readonly { label: string; pattern: RegExp }[] = [
  { label: 'Qzone', pattern: /\bQzone\b/i },
  { label: 'add_custom_face', pattern: /\badd_custom_face\b/i },
  { label: 'get_mini_app_ark', pattern: /\bget_mini_app_ark\b/i },
  { label: 'SnowLuma', pattern: /\bSnowLuma\b/i },
  { label: 'OneBot', pattern: /\bOneBot\b/i },
  { label: 'hardcoded +08:00 legend', pattern: /Times are \+08:00/ },
  { label: 'send_group_msg', pattern: /\bsend_group_msg\b/ },
  { label: 'send_private_msg', pattern: /\bsend_private_msg\b/ },
  { label: 'set_group_reaction', pattern: /\bset_group_reaction\b/ },
  { label: 'friend_poke', pattern: /\bfriend_poke\b/ },
  { label: 'group_poke', pattern: /\bgroup_poke\b/ },
  { label: 'send_custom_face', pattern: /\bsend_custom_face\b/ },
  { label: 'send_group_ai_record', pattern: /\bsend_group_ai_record\b/ },
];

const FORBIDDEN_CHARACTER_NAMES: readonly { label: string; pattern: RegExp }[] = [
  { label: '秋月', pattern: /秋月/ },
  { label: 'Qiuyue', pattern: /\bQiuyue\b/i },
  { label: 'Luna', pattern: /\bLuna\b/i },
];

function walkFiles(dir: string, filter: (rel: string) => boolean, rootDir = dir): string[] {
  const results: string[] = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, filter, rootDir));
    } else if (entry.isFile()) {
      const rel = relative(rootDir, full).replace(/\\/g, '/');
      if (filter(rel)) results.push(rel);
    }
  }
  return results.sort();
}

function defaultSettingsFromManifest(manifest: AppManifest): Record<string, unknown> {
  const settings: Record<string, unknown> = structuredClone((manifest.defaults ?? {}) as Record<string, unknown>);
  const properties = manifest.configSchema?.properties as Record<string, { default?: unknown; type?: string }> | undefined;
  if (!properties) return settings;
  for (const [key, schema] of Object.entries(properties)) {
    if (settings[key] === undefined && schema.default !== undefined) {
      settings[key] = structuredClone(schema.default);
    }
  }
  return settings;
}

function assertNoForbiddenTerms(label: string, text: string) {
  for (const { label: term, pattern } of FORBIDDEN_LEGACY_TERMS) {
    assert.equal(pattern.test(text), false, `${label} contains forbidden stale term "${term}".`);
  }
}

function assertNoCjk(label: string, text: string) {
  if (!CJK_RE.test(text)) return;
  const match = text.match(/[^\n]{0,60}[\u4e00-\u9fff][^\n]{0,60}/);
  assert.fail(`${label} leaked CJK text into an English LLM prompt: ${match?.[0] ?? ''}`);
}

async function createAllRuntimeInstances(rootDir: string, store: Store) {
  const cfg = config();
  cfg.appsDirectory = join(rootDir, 'apps');
  cfg.appsDataDirectory = join(rootDir, 'app-data');
  cfg.apps['web-search'] = { app: 'web-search', enabled: true, tools: { allow: '*', deny: [] }, settings: {} };
  cfg.apps.drawing = {
    app: 'drawing',
    enabled: true,
    tools: { allow: '*', deny: [] },
    settings: { dir: join(rootDir, 'drawings') },
  };
  const builtinRegs = createBuiltinAppRegistrations({
    store,
    baseDir: rootDir,
    defaultGalleryDir: join(rootDir, 'drawings'),
  });
  const instances = await Promise.all(builtinRegs.map(async reg => {
    const instanceId = reg.manifest.id;
    const definition = typeof reg.definition === 'function' ? await reg.definition() : reg.definition;
    return createAppInstanceSync({
      definition,
      instanceId,
      settings: {
        ...defaultSettingsFromManifest(reg.manifest),
        ...(cfg.apps[instanceId]?.settings ?? {}),
      },
      permissions: { allow: '*', deny: [] },
      directory: reg.directory ?? cfg.appsDirectory,
      dataDirectory: join(cfg.appsDataDirectory, instanceId),
      store,
      credential: () => 'hygiene-test-credential',
      activate: true,
      skipStartHooks: true,
    });
  }));

  const packageInstances: {
    id: string;
    instanceId: string;
    catalogPath: string;
    instance: ReturnType<typeof createAppInstanceSync>;
  }[] = [];

  for (const pkgId of PACKAGED_APP_IDS) {
    const pkgDir = join(REPO_ROOT, 'packages', pkgId);
    const manifest = JSON.parse(readFileSync(join(pkgDir, 'app.json'), 'utf8')) as AppManifest;
    const mod = await import(pathToFileURL(join(pkgDir, 'index.ts')).href) as { default: AppDefinition };
    const instanceId = `${pkgId.replace(/[^a-z0-9]/gi, '_')}_hygiene`;
    const account = manifest.traits?.account
      ? { platform: manifest.traits.account.platform, accountId: 'hygiene-account' }
      : undefined;
    const settings = defaultSettingsFromManifest(manifest);
    if (pkgId === 'mcp-bridge') {
      settings.transport = 'http';
      settings.endpoint = 'https://mcp.example.com/rpc';
    }
    if (pkgId === 'xiaohongshu' && !settings.baseUrl) {
      settings.baseUrl = 'http://127.0.0.1:18060';
    }
    if (pkgId === 'voice-tts' && !settings.baseUrl) {
      settings.baseUrl = 'https://tts.example.com/v1';
    }
    const instance = createAppInstanceSync({
      definition: mod.default,
      instanceId,
      ...(account ? { account } : {}),
      tokenEnv: manifest.traits?.account?.defaultTokenEnv,
      settings,
      permissions: { allow: '*', deny: [] },
      directory: cfg.appsDirectory,
      dataDirectory: join(cfg.appsDataDirectory, instanceId),
      store,
      credential: () => 'hygiene-test-credential',
      activate: true,
      skipStartHooks: true,
    });
    instances.push(instance);
    packageInstances.push({
      id: pkgId,
      instanceId,
      catalogPath: join(pkgDir, 'catalog.json'),
      instance,
    });
  }

  const host = new AppHost(instances);
  return { cfg, host, instances, packageInstances };
}

test('prompt template registry is complete, stays pure English without legacy/persona leaks, and matches copy-assets/dist', async () => {
  const templates = validatePromptRegistry();
  const diskTemplates = walkFiles(join(REPO_ROOT, 'src', 'prompts'), rel => rel.endsWith('.md'));
  const registeredTemplates = PROMPT_TEMPLATE_SPECS.map(spec => spec.id).sort();
  assert.deepEqual(diskTemplates, registeredTemplates, 'Every Markdown file under src/prompts/ must be registered in PROMPT_TEMPLATE_SPECS.');
  assert.equal(existsSync(join(REPO_ROOT, 'src', 'prompts', 'system.md')), false, 'Legacy monolithic src/prompts/system.md must remain deleted.');

  for (const [id, text] of Object.entries(templates)) {
    assertNoCjk(`src/prompts/${id}`, text);
    assertNoForbiddenTerms(`src/prompts/${id}`, text);
    for (const { label, pattern } of FORBIDDEN_CHARACTER_NAMES) {
      assert.equal(pattern.test(text), false, `src/prompts/${id} must not hardcode character name "${label}".`);
    }
  }

  const runtimeFrames = readFileSync(join(REPO_ROOT, 'src', 'prompts', 'runtime-frames.ts'), 'utf8');
  assertNoCjk('src/prompts/runtime-frames.ts', runtimeFrames);
  assertNoForbiddenTerms('src/prompts/runtime-frames.ts', runtimeFrames);

  const copyAssets = readFileSync(join(REPO_ROOT, 'scripts', 'copy-assets.mjs'), 'utf8');
  assert.match(copyAssets, /'prompts'/);
  assert.match(copyAssets, /recursive:\s*true/);
  assert.match(copyAssets, /\.endsWith\(['"]\.ts['"]\)/);

  const distPromptsDir = join(REPO_ROOT, 'dist', 'prompts');
  if (existsSync(distPromptsDir)) {
    const distMarkdown = walkFiles(distPromptsDir, rel => rel.endsWith('.md'));
    const distTs = walkFiles(distPromptsDir, rel => rel.endsWith('.ts') && !rel.endsWith('.d.ts'));
    assert.deepEqual(distMarkdown, registeredTemplates, 'dist/prompts/ must mirror every registered Markdown template.');
    assert.deepEqual(distTs, [], 'scripts/copy-assets.mjs must not copy raw .ts sources into dist/prompts/.');
    for (const id of registeredTemplates) {
      assert.equal(
        readFileSync(join(distPromptsDir, id), 'utf8'),
        readFileSync(join(REPO_ROOT, 'src', 'prompts', id), 'utf8'),
        `dist/prompts/${id} diverged from src/prompts/${id}. Run npm run build.`,
      );
    }
    const distRegistry = await import(pathToFileURL(join(distPromptsDir, 'registry.js')).href) as {
      validatePromptRegistry: () => Record<string, string>;
    };
    assert.deepEqual(Object.keys(distRegistry.validatePromptRegistry()).sort(), registeredTemplates);
  }
});

test('LLM-facing core prompt modules, recall pipeline, and static package catalogs stay pure English and free of stale terms', () => {
  const englishOnlyFiles = [
    'src/prompts.ts',
    'src/recall.ts',
    'src/recall-rerank.ts',
    'src/search-rerank.ts',
    'src/brain-observation.ts',
    'src/brain-compaction.ts',
    'src/record.ts',
    'packages/youtube/index.ts',
    'packages/rss/index.ts',
    'packages/local-chat/index.ts',
    ...PACKAGED_APP_IDS.map(id => `packages/${id}/catalog.json`),
    ...['discord', 'telegram', 'qq-bot'].map(id => `packages/${id}/record.ts`),
  ];

  for (const rel of englishOnlyFiles) {
    const content = readFileSync(join(REPO_ROOT, rel), 'utf8');
    assertNoCjk(rel, content);
    assertNoForbiddenTerms(rel, content);
  }

  assertNoCjk('packages/online-reading/index.ts', readFileSync(join(REPO_ROOT, 'packages/online-reading/index.ts'), 'utf8'));

  for (const rel of ['src/tools.ts', 'src/brain.ts', 'src/health.ts', 'src/eval.ts', ...walkFiles(join(REPO_ROOT, 'src', 'apps'), r => r.endsWith('/index.ts')).map(r => `src/apps/${r}`)]) {
    const content = readFileSync(join(REPO_ROOT, rel), 'utf8');
    assertNoForbiddenTerms(rel, content);
  }

  const evalSource = readFileSync(join(REPO_ROOT, 'src', 'eval.ts'), 'utf8');
  for (const { label, pattern } of FORBIDDEN_CHARACTER_NAMES) {
    assert.equal(pattern.test(evalSource), false, `src/eval.ts must not hardcode character name "${label}".`);
  }

  for (const mode of ['default', 'cn', 'international', 'none'] as const) {
    for (let month = 1; month <= 12; month++) {
      for (const day of [1, 5, 14, 15, 25, 28]) {
        const probe = Date.UTC(2026, month - 1, day, 4, 0, 0);
        const cues = calendarCues(probe, 'Asia/Shanghai', mode);
        assertNoCjk(`calendarCues(${mode})`, [cues.date, cues.weekday, cues.season, ...cues.markers].join(' '));
      }
    }
  }

  const legend = formatChatRecordLegend({ conversation: 'chat:self:group:general', people: ['Alex'], timeZone: 'UTC' });
  assertNoCjk('formatChatRecordLegend', legend);
  assertNoForbiddenTerms('formatChatRecordLegend', legend);
});

test('LLM core, recall, and rerank modules never branch on uiLanguage', () => {
  const isolatedFiles = [
    'src/recall.ts',
    'src/recall-rerank.ts',
    'src/search-rerank.ts',
    'src/brain.ts',
    'src/brain-observation.ts',
    'src/brain-compaction.ts',
    'src/prompts.ts',
    'src/runtime.ts',
  ];

  for (const rel of isolatedFiles) {
    const content = readFileSync(join(REPO_ROOT, rel), 'utf8');
    assert.equal(/\buiLanguage\b/.test(content), false, `${rel} must not branch LLM prompts or recall behavior on uiLanguage.`);
  }

  const enCfg = config();
  enCfg.uiLanguage = 'en';
  enCfg.persona = 'You are a neutral test resident.';
  const zhCfg = config();
  zhCfg.uiLanguage = 'zh';
  zhCfg.persona = 'You are a neutral test resident.';
  assert.equal(systemPromptParts(enCfg).text, systemPromptParts(zhCfg).text, 'System prompt must be invariant to uiLanguage.');
  assertNoCjk('builtinSystemPrompt', builtinSystemPrompt);
  assertNoForbiddenTerms('builtinSystemPrompt', builtinSystemPrompt);
});

test('all built-in apps and all 11 official packages expose pure English, legacy-free runtime tools/activities matching catalog.json', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'prompt-hygiene-'));
  const store = new Store(':memory:', true, 'UTC');
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const { cfg, host, instances, packageInstances } = await createAllRuntimeInstances(dir, store);
  t.after(async () => {
    await host.stop().catch(() => {});
  });

  // 1. Single-source-of-truth parity between each package's static catalog.json and live runtime declarations.
  for (const pkg of packageInstances) {
    const rawCatalog = JSON.parse(readFileSync(pkg.catalogPath, 'utf8'));
    const validated = validateAppCatalog(rawCatalog, `packages/${pkg.id}/catalog.json`);
    const declarations = pkg.instance.toolDeclarations();
    const expectedNames = validated.actions.map(action => action.name).sort();
    const actualNames = declarations
      .map(decl => decl.name.startsWith(`${pkg.instanceId}__`) ? decl.name.slice(pkg.instanceId.length + 2) : decl.name)
      .sort();

    assert.deepEqual(
      actualNames,
      expectedNames,
      `packages/${pkg.id}: runtime tool names diverged from catalog.json actions.`,
    );

    const declByBare = new Map(
      declarations.map(decl => [
        decl.name.startsWith(`${pkg.instanceId}__`) ? decl.name.slice(pkg.instanceId.length + 2) : decl.name,
        decl,
      ]),
    );

    for (const action of validated.actions) {
      const runtimeDecl = declByBare.get(action.name);
      assert.ok(runtimeDecl, `packages/${pkg.id}: missing runtime declaration for "${action.name}".`);
      assert.equal(
        runtimeDecl.description,
        action.summary,
        `packages/${pkg.id}::${action.name}: runtime tool description diverged from catalog.json summary.`,
      );
      const catalogProps = Object.keys((action.inputSchema.properties ?? {}) as Record<string, unknown>).sort();
      const runtimeProps = Object.keys(((runtimeDecl.parameters as { properties?: Record<string, unknown> }).properties ?? {})).sort();
      assert.deepEqual(
        runtimeProps,
        catalogProps,
        `packages/${pkg.id}::${action.name}: runtime parameter keys diverged from catalog.json inputSchema.`,
      );
    }
  }

  // 2. Every runtime tool (built-in + 5 built-in apps + 11 packages), documentation, activity, and prompt note stays pure English and legacy-free.
  const allTools = createTools(
    cfg,
    store,
    () => ({ generation: 0, sources: new Set<string>(), triggers: new Set<string>(), lifeOnly: false }),
    undefined,
    host,
  );
  const currentTools = allTools.current();
  assert.ok(currentTools.length > 30, `Expected full built-in + app toolset (>30 tools), got ${currentTools.length}.`);

  for (const tool of currentTools) {
    assertNoCjk(`tool:${tool.name}.description`, tool.description);
    assertNoForbiddenTerms(`tool:${tool.name}.description`, tool.description);
    const schemaJson = JSON.stringify(tool.parameters);
    assertNoCjk(`tool:${tool.name}.parameters`, schemaJson);
    assertNoForbiddenTerms(`tool:${tool.name}.parameters`, schemaJson);
    const docFn = (tool as { documentation?: () => unknown }).documentation;
    if (typeof docFn === 'function') {
      const docText = JSON.stringify(docFn());
      assertNoCjk(`tool:${tool.name}.documentation`, docText);
      assertNoForbiddenTerms(`tool:${tool.name}.documentation`, docText);
    }
  }

  for (const instance of instances) {
    for (const act of instance.activities()) {
      assertNoCjk(`activity:${instance.instanceId}:${act.activity}`, `${act.activity}\n${act.instructions}`);
      assertNoForbiddenTerms(`activity:${instance.instanceId}:${act.activity}`, `${act.activity}\n${act.instructions}`);
    }
    for (const note of instance.promptNotes()) {
      assertNoCjk(`promptNote:${instance.instanceId}`, note);
      assertNoForbiddenTerms(`promptNote:${instance.instanceId}`, note);
    }
  }
});
