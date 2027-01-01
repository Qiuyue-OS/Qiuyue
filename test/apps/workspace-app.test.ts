import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../../src/app-host.js';
import { AppManager, type AppsRuntimeConfig } from '../../src/app-manager.js';
import { resolveAppTraits, validateAppManifest, validateSettings } from '../../src/app-manifest.js';
import { AppRegistry } from '../../src/app-registry.js';
import { Store } from '../../src/store.js';
import { ToolRuntime, type ThoughtContext } from '../../src/tool-runtime.js';
import { createTools, forReview } from '../../src/tools.js';
import {
  DEFAULT_WORKSPACE_MAX_FILES,
  DEFAULT_WORKSPACE_MAX_FILE_BYTES,
  DEFAULT_WORKSPACE_MAX_TOTAL_BYTES,
  DEFAULT_WORKSPACE_READ_LIMIT,
  WORKSPACE_MANIFEST,
  WorkspaceStore,
  createWorkspaceRegistration,
  extractWorkspaceHeading,
  validateWorkspacePath,
} from '../../src/apps/workspace/index.js';
import { config as makeBaseConfig } from '../helpers/runtime.js';

function makeTempDir(prefix = 'qiuyue-workspace-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeThought(store: Store, reviewing = false): ThoughtContext {
  return {
    generation: store.settings().generation,
    sources: new Set(),
    triggers: new Set(),
    lifeOnly: false,
    reviewing,
  };
}

function parseJsonResult(result: { content: { type: string; text?: string }[] }): any {
  const first = result.content[0];
  assert.ok(first && first.type === 'text' && typeof first.text === 'string');
  return JSON.parse(first.text);
}

async function setupWorkspaceHarness(options: {
  dir: string;
  settings?: Record<string, unknown>;
  apps?: AppsRuntimeConfig['apps'];
}) {
  const store = new Store(join(options.dir, 'life.sqlite'));
  const registry = new AppRegistry({
    builtins: [createWorkspaceRegistration()],
  });
  const host = new AppHost();
  const appsConfig: AppsRuntimeConfig = {
    appsDirectory: join(options.dir, 'apps'),
    appsDataDirectory: join(options.dir, 'data/apps'),
    appReloadTimeoutMs: 5_000,
    apps: options.apps ?? {
      workspace: options.settings ? { app: 'workspace', enabled: true, settings: options.settings } : true,
    },
  };
  const manager = new AppManager({ config: appsConfig, registry, host, store });
  await manager.start();
  const dataDirectory = join(options.dir, 'data/apps/workspace');

  return {
    store,
    registry,
    host,
    manager,
    dataDirectory,
    bindTools(thought: ThoughtContext) {
      const runtime = new ToolRuntime(makeBaseConfig(), store, () => thought, host);
      const tools = host.bind(runtime)([]);
      const run = async (name: string, args: Record<string, unknown>) => {
        const tool = tools.find(item => item.name === name);
        assert.ok(tool, `Expected tool ${name} to be bound`);
        return parseJsonResult(await tool.execute('call', args));
      };
      return { tools, run };
    },
    async close() {
      await manager.stop();
      store.close();
    },
  };
}

// ============================================================================
// 1. Manifest, AppRegistry, configSchema, defaultEnabled & Hot Reload
// ============================================================================

test('WORKSPACE_MANIFEST validates via AppRegistry, configSchema, defaultEnabled, and hot reload', async () => {
  const dir = makeTempDir();
  try {
    const registry = new AppRegistry({
      builtins: [createWorkspaceRegistration()],
    });
    assert.deepEqual(registry.diagnostics(), []);

    const entry = registry.get('workspace');
    assert.ok(entry);
    assert.equal(entry.origin, 'builtin');
    assert.equal(entry.manifest.id, 'workspace');
    assert.equal(entry.manifest.apiVersion, 3);
    assert.equal(entry.manifest.name, 'Personal Workspace');
    assert.equal(entry.manifest.version, '1.0.0');
    assert.equal(entry.manifest.category, 'workspace');
    assert.equal(entry.manifest.defaultEnabled, true);
    assert.deepEqual(entry.traits, { multiInstance: false, reload: 'hot', essential: false });
    assert.deepEqual(entry.manifest.views, [
      {
        id: 'files',
        title: 'Workspace Files',
        titleZh: '工作区文件',
        description: 'Browse personal notes and files written by the digital life.',
        descriptionZh: '浏览数字生命保存的个人笔记与文件。',
        layout: 'list',
        manageCommand: 'view',
        detail: { kind: 'text', manageCommand: 'read' },
      },
    ]);
    assert.deepEqual(entry.manifest.defaults, {
      maxFileBytes: DEFAULT_WORKSPACE_MAX_FILE_BYTES,
      maxFiles: DEFAULT_WORKSPACE_MAX_FILES,
      maxTotalBytes: DEFAULT_WORKSPACE_MAX_TOTAL_BYTES,
    });

    const checked = validateAppManifest(WORKSPACE_MANIFEST, 'workspace');
    assert.deepEqual(resolveAppTraits(checked), { multiInstance: false, reload: 'hot', essential: false });
    assert.ok(checked.configSchema);
    assert.equal(validateSettings(checked.configSchema!, checked.defaults ?? {}).valid, true);

    // Strict configSchema validation (additionalProperties: false and positive integers).
    assert.equal(validateSettings(checked.configSchema!, { extra: 1 }).valid, false);
    assert.equal(validateSettings(checked.configSchema!, { maxFileBytes: 0 }).valid, false);
    assert.equal(validateSettings(checked.configSchema!, { maxFiles: -5 }).valid, false);
    assert.equal(validateSettings(checked.configSchema!, { maxTotalBytes: 1.5 }).valid, false);
    assert.equal(validateSettings(checked.configSchema!, { maxFileBytes: '1024' }).valid, false);
    assert.equal(
      validateSettings(checked.configSchema!, { maxFileBytes: 4096, maxFiles: 20, maxTotalBytes: 65536 }).valid,
      true,
    );

    // Unconfigured singletons auto-enable because defaultEnabled is true.
    const harness = await setupWorkspaceHarness({ dir, apps: {} });
    try {
      const thought = makeThought(harness.store);
      const { tools, run } = harness.bindTools(thought);
      const names = tools.map(tool => tool.name);
      assert.deepEqual(names, ['workspace_list', 'workspace_read', 'workspace_write', 'workspace_delete']);
      assert.ok(names.every(name => !name.includes('__')));

      // Activity suggestion includes workspace tools.
      const activities = harness.host.activities();
      assert.equal(activities.length, 1);
      assert.deepEqual(activities[0]!.tools, ['workspace_list', 'workspace_read', 'workspace_write', 'workspace_delete']);
      assert.ok(activities[0]!.instructions && activities[0]!.instructions.length > 0);

      // Persist a file and hot-reload the workspace app cleanly.
      await run('workspace_write', { path: 'notes/hello.md', content: '# Hello\nSurvives reload.' });
      const reload = await harness.manager.reload('workspace');
      assert.equal(reload.status, 'done');
      assert.deepEqual(reload.changed, ['workspace']);

      const readAfterReload = await harness.bindTools(makeThought(harness.store)).run('workspace_read', {
        path: 'notes/hello.md',
      });
      assert.equal(readAfterReload.result.content, '# Hello\nSurvives reload.');
    } finally {
      await harness.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. Write / Read / Overwrite / Append / Pagination / List / Delete Lifecycle
// ============================================================================

test('full lifecycle: write, overwrite, append, pagination, list filtering, delete + dir pruning, and permissions', async () => {
  const dir = makeTempDir();
  const harness = await setupWorkspaceHarness({ dir });
  try {
    const thought = makeThought(harness.store);
    const { run } = harness.bindTools(thought);

    // Initially empty workspace.
    const empty = await run('workspace_list', {});
    assert.deepEqual(empty, { files: [], total: 0, totalBytes: 0 });

    // Create files across nested paths, extensions, and CJK characters.
    const w1 = await run('workspace_write', {
      path: 'pursuits/music/2026/guitar.md',
      content: '```md\n# Ignored Fence Heading\n```\n# Guitar Practice Log\nDay 1: barre chords.',
    });
    assert.equal(w1.path, 'pursuits/music/2026/guitar.md');
    assert.equal(w1.created, true);
    assert.equal(w1.bytes, Buffer.byteLength('```md\n# Ignored Fence Heading\n```\n# Guitar Practice Log\nDay 1: barre chords.', 'utf8'));
    assert.equal(typeof w1.updatedAt, 'number');
    assert.equal(typeof w1.sourceId, 'string');

    // Verify atomic mode 0600 on files and mode 0700 on created directories, with no leftover temp files.
    const nestedFile = join(harness.dataDirectory, 'pursuits', 'music', '2026', 'guitar.md');
    const nestedDir = join(harness.dataDirectory, 'pursuits', 'music', '2026');
    if (process.platform !== 'win32') {
      assert.equal(lstatSync(nestedFile).mode & 0o777, 0o600);
      assert.equal(lstatSync(nestedDir).mode & 0o777, 0o700);
    }
    assert.deepEqual(readdirSync(nestedDir), ['guitar.md']);

    // Overwrite existing file -> created: false.
    const w1Overwrite = await run('workspace_write', {
      path: 'pursuits/music/2026/guitar.md',
      content: '# Guitar Practice Log\nDay 1: C major.',
      mode: 'overwrite',
    });
    assert.equal(w1Overwrite.created, false);

    // Append to existing file -> created: false.
    const w1Append = await run('workspace_write', {
      path: 'pursuits/music/2026/guitar.md',
      content: '\nDay 2: F major.',
      mode: 'append',
    });
    assert.equal(w1Append.created, false);

    // Append to a brand-new file -> created: true.
    const w2 = await run('workspace_write', {
      path: '笔记/阅读清单.txt',
      content: '## 书单\n第一本：海底两万里',
      mode: 'append',
    });
    assert.equal(w2.created, true);

    const w3 = await run('workspace_write', {
      path: 'data/metrics.json',
      content: JSON.stringify({ streak: 7 }),
    });
    assert.equal(w3.created, true);

    const w4 = await run('workspace_write', {
      path: 'data/tracker.csv',
      content: 'day,minutes\n1,30\n2,45\n',
    });
    assert.equal(w4.created, true);

    // List all files and verify headings, total, and totalBytes.
    const all = await run('workspace_list', {});
    assert.equal(all.total, 4);
    assert.equal(all.files.length, 4);
    assert.equal(all.totalBytes, w1Append.bytes + w2.bytes + w3.bytes + w4.bytes);

    const guitarEntry = all.files.find((f: any) => f.path === 'pursuits/music/2026/guitar.md');
    assert.equal(guitarEntry.title, 'Guitar Practice Log');
    const cjkEntry = all.files.find((f: any) => f.path === '笔记/阅读清单.txt');
    assert.equal(cjkEntry.title, '书单');
    const jsonEntry = all.files.find((f: any) => f.path === 'data/metrics.json');
    assert.equal(jsonEntry.title, undefined);

    // Filter by prefix.
    const dataOnly = await run('workspace_list', { prefix: 'data/' });
    assert.equal(dataOnly.total, 2);
    assert.deepEqual(dataOnly.files.map((f: any) => f.path).sort(), ['data/metrics.json', 'data/tracker.csv']);

    // Filter by query matching heading (case-insensitive) and path.
    const byHeading = await run('workspace_list', { query: 'practice log' });
    assert.equal(byHeading.total, 1);
    assert.equal(byHeading.files[0].path, 'pursuits/music/2026/guitar.md');

    const byPathQuery = await run('workspace_list', { query: 'METRICS' });
    assert.equal(byPathQuery.total, 1);
    assert.equal(byPathQuery.files[0].path, 'data/metrics.json');

    const combinedFilter = await run('workspace_list', { prefix: 'data/', query: 'tracker' });
    assert.equal(combinedFilter.total, 1);
    assert.equal(combinedFilter.files[0].path, 'data/tracker.csv');

    // Read full file and verify appended content + sourceId provenance shape.
    const r1 = await run('workspace_read', { path: 'pursuits/music/2026/guitar.md' });
    assert.equal(typeof r1.sourceId, 'string');
    assert.equal(r1.result.path, 'pursuits/music/2026/guitar.md');
    assert.equal(r1.result.content, '# Guitar Practice Log\nDay 1: C major.\nDay 2: F major.');
    assert.equal(r1.result.totalChars, '# Guitar Practice Log\nDay 1: C major.\nDay 2: F major.'.length);
    assert.equal(r1.result.offset, 0);
    assert.equal(r1.result.truncated, false);
    assert.equal(r1.result.nextOffset, null);
    assert.equal(r1.result.bytes, w1Append.bytes);
    assert.equal(typeof r1.result.updatedAt, 'number');

    // Pagination: default 8000-char chunking + custom offset/limit.
    const longBody = 'A'.repeat(DEFAULT_WORKSPACE_READ_LIMIT) + 'B'.repeat(500);
    await run('workspace_write', { path: 'drafts/long.md', content: longBody });

    const page1 = await run('workspace_read', { path: 'drafts/long.md' });
    assert.equal(page1.result.content.length, DEFAULT_WORKSPACE_READ_LIMIT);
    assert.equal(page1.result.content, 'A'.repeat(DEFAULT_WORKSPACE_READ_LIMIT));
    assert.equal(page1.result.totalChars, longBody.length);
    assert.equal(page1.result.offset, 0);
    assert.equal(page1.result.truncated, true);
    assert.equal(page1.result.nextOffset, DEFAULT_WORKSPACE_READ_LIMIT);

    const page2 = await run('workspace_read', { path: 'drafts/long.md', offset: page1.result.nextOffset, limit: 300 });
    assert.equal(page2.result.content, 'B'.repeat(300));
    assert.equal(page2.result.offset, DEFAULT_WORKSPACE_READ_LIMIT);
    assert.equal(page2.result.truncated, true);
    assert.equal(page2.result.nextOffset, DEFAULT_WORKSPACE_READ_LIMIT + 300);

    const page3 = await run('workspace_read', { path: 'drafts/long.md', offset: page2.result.nextOffset, limit: 300 });
    assert.equal(page3.result.content, 'B'.repeat(200));
    assert.equal(page3.result.truncated, false);
    assert.equal(page3.result.nextOffset, null);

    const pastEnd = await run('workspace_read', { path: 'drafts/long.md', offset: longBody.length + 10 });
    assert.equal(pastEnd.result.content, '');
    assert.equal(pastEnd.result.truncated, false);
    assert.equal(pastEnd.result.nextOffset, null);

    // Delete deeply nested file and verify empty parent subdirs are pruned while workspace root remains.
    const delNested = await run('workspace_delete', { path: 'pursuits/music/2026/guitar.md' });
    assert.equal(delNested.path, 'pursuits/music/2026/guitar.md');
    assert.equal(delNested.deleted, true);
    assert.deepEqual(delNested.prunedDirs, ['pursuits/music/2026', 'pursuits/music', 'pursuits']);
    assert.equal(typeof delNested.sourceId, 'string');
    assert.equal(existsSync(join(harness.dataDirectory, 'pursuits')), false);
    assert.equal(existsSync(harness.dataDirectory), true);

    // Delete one file from a directory with a sibling -> sibling dir is NOT pruned.
    const delSibling = await run('workspace_delete', { path: 'data/metrics.json' });
    assert.deepEqual(delSibling.prunedDirs, []);
    assert.equal(existsSync(join(harness.dataDirectory, 'data', 'tracker.csv')), true);

    // Reading or deleting a missing file throws clearly.
    await assert.rejects(run('workspace_read', { path: 'missing.md' }), /does not exist/);
    await assert.rejects(run('workspace_delete', { path: 'missing.md' }), /does not exist/);
  } finally {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Provenance (`call.record`) & `remember` Citation + ADR-0012 Self-Origin
// ============================================================================

test('call.record provenance integrates with remember and marks self-origin properly', async () => {
  const dir = makeTempDir();
  const harness = await setupWorkspaceHarness({ dir });
  try {
    const thought = makeThought(harness.store);
    const toolSet = createTools(makeBaseConfig(), harness.store, () => thought, undefined, harness.host);
    const exec = async (name: string, args: Record<string, unknown>) => {
      const tool = toolSet.current().find(item => item.name === name);
      assert.ok(tool, `Expected tool ${name}`);
      return parseJsonResult(await tool.execute('call', args));
    };

    const written = await exec('workspace_write', {
      path: 'notes/idea.md',
      content: '# Sketchbook Idea\nTry watercolor nocturnes this week.',
    });
    const writeEvent = harness.store.event(written.sourceId);
    assert.ok(writeEvent);
    assert.equal(writeEvent.kind, 'app:workspace:write');
    assert.equal(writeEvent.payload.origin, 'self');
    assert.ok(thought.sources.has(written.sourceId));

    const read = await exec('workspace_read', { path: 'notes/idea.md' });
    const readEvent = harness.store.event(read.sourceId);
    assert.ok(readEvent);
    assert.equal(readEvent.kind, 'app:workspace:read');
    assert.equal(readEvent.payload.origin, 'self');
    assert.ok(thought.sources.has(read.sourceId));

    // Citing workspace_read sourceId in remember(kind: 'note') succeeds cleanly.
    const savedNote = await exec('remember', {
      kind: 'note',
      title: 'Watercolor nocturne plan',
      content: 'Planning to practice watercolor nocturnes this week.',
      sources: [read.sourceId],
    });
    assert.equal(savedNote.kind, 'note');
    assert.ok(harness.store.memory(savedNote.id));

    // ADR-0012: a personal habit cannot rest solely on the Agent's own self-origin workspace file.
    await assert.rejects(
      exec('remember', {
        kind: 'habit',
        title: 'Self-only habit',
        content: 'I always paint at midnight.',
        sources: [read.sourceId],
      }),
      /cannot rest only on your own/,
    );

    // Pairing with an external event allows forming a habit with both sources.
    const externalEvent = harness.store.receive({
      key: 'ext:msg:1',
      kind: 'message',
      at: Date.now(),
      text: 'Your nocturne sketch looked great!',
      payload: { text: 'Your nocturne sketch looked great!' },
      source: {
        instance: 'test_main',
        platform: 'test',
        accountId: '1',
        actor: 'test:user:42',
        conversation: 'test:1:group:9',
        conversationType: 'group',
        own: false,
        addressed: true,
        attention: 'normal',
      },
    })!;
    const savedHabit = await exec('remember', {
      kind: 'habit',
      title: 'Share nocturne sketches',
      content: 'Share nocturne sketches when friends ask about evening drawings.',
      sources: [read.sourceId, externalEvent.id],
    });
    assert.equal(savedHabit.kind, 'habit');

    // Deletion also records provenance.
    const deleted = await exec('workspace_delete', { path: 'notes/idea.md' });
    const deleteEvent = harness.store.event(deleted.sourceId);
    assert.ok(deleteEvent);
    assert.equal(deleteEvent.kind, 'app:workspace:delete');
    assert.equal(deleteEvent.payload.origin, 'self');
    assert.ok(thought.sources.has(deleted.sourceId));
  } finally {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Memory Review Tool Gating (read-only allowed, write/delete blocked)
// ============================================================================

test('review mode exposes workspace_list and workspace_read while blocking workspace_write and workspace_delete', async () => {
  const dir = makeTempDir();
  const harness = await setupWorkspaceHarness({ dir });
  try {
    // Seed a file during a normal conversation thought.
    const normalThought = makeThought(harness.store, false);
    await harness.bindTools(normalThought).run('workspace_write', {
      path: 'notes/review-target.md',
      content: '# Reviewable Note\nImportant context.',
    });

    // Check host reviewAllowlist and forReview() tool filtering.
    assert.equal(harness.host.reviewAllowed('workspace_list'), true);
    assert.equal(harness.host.reviewAllowed('workspace_read'), true);
    assert.equal(harness.host.reviewAllowed('workspace_write'), false);
    assert.equal(harness.host.reviewAllowed('workspace_delete'), false);

    const reviewThought = makeThought(harness.store, true);
    const fullTools = createTools(makeBaseConfig(), harness.store, () => reviewThought, undefined, harness.host);
    const reviewTools = forReview(fullTools).current();
    const reviewToolNames = reviewTools.map(tool => tool.name);

    assert.equal(reviewToolNames.includes('workspace_list'), true);
    assert.equal(reviewToolNames.includes('workspace_read'), true);
    assert.equal(reviewToolNames.includes('workspace_write'), false);
    assert.equal(reviewToolNames.includes('workspace_delete'), false);

    // Running workspace_list and workspace_read during review succeeds.
    const reviewList = parseJsonResult(
      await reviewTools.find(t => t.name === 'workspace_list')!.execute('c1', {}),
    );
    assert.equal(reviewList.total, 1);

    const reviewRead = parseJsonResult(
      await reviewTools.find(t => t.name === 'workspace_read')!.execute('c2', { path: 'notes/review-target.md' }),
    );
    assert.equal(reviewRead.result.content, '# Reviewable Note\nImportant context.');
    assert.equal(typeof reviewRead.sourceId, 'string');

    // Defense-in-depth: directly calling write or delete while reviewing === true fails and leaves files untouched.
    const { run: runDirectInReview } = harness.bindTools(reviewThought);
    await assert.rejects(
      runDirectInReview('workspace_write', { path: 'notes/review-target.md', content: 'mutated' }),
      /not permitted during memory review/,
    );
    await assert.rejects(
      runDirectInReview('workspace_delete', { path: 'notes/review-target.md' }),
      /not permitted during memory review/,
    );
    assert.equal(
      readFileSync(join(harness.dataDirectory, 'notes/review-target.md'), 'utf8'),
      '# Reviewable Note\nImportant context.',
    );
  } finally {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. Strict Path Traversal, Extension, Dotfile, Symlink Escape & ADR-0003 Safety
// ============================================================================

test('path validator strictly rejects traversal, absolute paths, backslashes, dotfiles, bad extensions, depth, and length', () => {
  // Valid paths.
  assert.equal(validateWorkspacePath('notes.md'), 'notes.md');
  assert.equal(validateWorkspacePath('a/b/c/d.txt'), 'a/b/c/d.txt');
  assert.equal(validateWorkspacePath('笔记/日记_2026-12-15.md'), '笔记/日记_2026-12-15.md');
  assert.equal(validateWorkspacePath('data/v1.2_records.json'), 'data/v1.2_records.json');
  assert.equal(validateWorkspacePath('tables/log.csv'), 'tables/log.csv');
  assert.equal(validateWorkspacePath('README.MD'), 'README.MD');
  assert.equal(validateWorkspacePath(`${'a'.repeat(157)}.md`), `${'a'.repeat(157)}.md`);

  const invalidPaths: unknown[] = [
    '',
    '   ',
    123,
    null,
    '/etc/passwd',
    '/notes.md',
    '../persona.md',
    '../../config.json',
    'notes/../secret.md',
    './notes.md',
    'notes/./a.md',
    '.',
    '..',
    '.env',
    '.hidden.md',
    'notes/.secret.md',
    '.git/notes.md',
    'notes\\file.md',
    '..\\config.json',
    'C:\\notes.md',
    'C:notes.md',
    'notes.md\0.txt',
    'notes\0.md',
    'notes//file.md',
    'notes/',
    'notes/with spaces.md',
    'a/b/c/d/e.md', // depth 5 > 4
    `${'a'.repeat(158)}.md`, // length 161 > 160
    'no-extension',
    '.md',
    'notes/run.sh',
    'notes/index.js',
    'notes/plugin.mjs',
    'notes/life.sqlite',
    'notes/image.png',
    'notes/page.html',
    'notes/a..b.md',
    'notes/dir./a.md',
  ];

  for (const candidate of invalidPaths) {
    assert.throws(() => validateWorkspacePath(candidate), `Expected path ${JSON.stringify(candidate)} to be rejected`);
  }
});

test('filesystem safety blocks symlink files, dangling symlinks, symlinked directories, symlinked root, and preserves ADR-0003 files', async () => {
  const dir = makeTempDir();
  const outsideDir = join(dir, 'outside');
  mkdirSync(outsideDir, { recursive: true });
  const personaFile = join(dir, 'persona.md');
  const configFile = join(dir, 'config.json');
  const credentialsFile = join(dir, 'credentials.json');
  const outsideSecret = join(outsideDir, 'secret.md');
  writeFileSync(personaFile, '# Core Persona\nOperator controlled.', 'utf8');
  writeFileSync(configFile, '{"secret":false}', 'utf8');
  writeFileSync(credentialsFile, '{"API_KEY":"top-secret"}', 'utf8');
  writeFileSync(outsideSecret, '# Outside Secret\nMust stay unreachable.', 'utf8');

  const harness = await setupWorkspaceHarness({ dir });
  try {
    const thought = makeThought(harness.store);
    const { run } = harness.bindTools(thought);

    // Plant legitimate file + adversarial symlinks + hidden dotfile inside dataDirectory.
    await run('workspace_write', { path: 'safe.md', content: '# Safe Note\nInside workspace.' });
    symlinkSync(personaFile, join(harness.dataDirectory, 'escape.md'));
    symlinkSync(join(outsideDir, 'dangling-new.md'), join(harness.dataDirectory, 'dangling.md'));
    symlinkSync(outsideDir, join(harness.dataDirectory, 'linked'));
    writeFileSync(join(harness.dataDirectory, '.hidden.md'), '# Hidden\nShould never list.', 'utf8');

    // Traversal attempts fail across all tools.
    await assert.rejects(run('workspace_read', { path: '../../../persona.md' }), /traversal|must not contain/);
    await assert.rejects(run('workspace_write', { path: '../../../config.json', content: '{}' }), /traversal|must not contain/);
    await assert.rejects(run('workspace_delete', { path: '../../../credentials.json' }), /traversal|must not contain/);

    // Direct symlink file rejected on read, write, delete, and manage('read').
    await assert.rejects(run('workspace_read', { path: 'escape.md' }), /symbolic link/i);
    await assert.rejects(run('workspace_write', { path: 'escape.md', content: 'overwritten' }), /symbolic link/i);
    await assert.rejects(run('workspace_delete', { path: 'escape.md' }), /symbolic link/i);
    assert.throws(() => harness.host.manage('workspace', 'read', { path: 'escape.md' }), /symbolic link/i);

    // Dangling symlink rejected on write (and never creates the outside target!).
    await assert.rejects(run('workspace_write', { path: 'dangling.md', content: 'pwned' }), /symbolic link/i);
    assert.equal(existsSync(join(outsideDir, 'dangling-new.md')), false);

    // Intermediate symlink directory rejected on read, write, delete, and manage('read').
    await assert.rejects(run('workspace_read', { path: 'linked/secret.md' }), /symbolic link/i);
    await assert.rejects(run('workspace_write', { path: 'linked/new.md', content: 'pwned' }), /symbolic link/i);
    await assert.rejects(run('workspace_delete', { path: 'linked/secret.md' }), /symbolic link/i);
    assert.throws(() => harness.host.manage('workspace', 'read', { path: 'linked/secret.md' }), /symbolic link/i);

    // Listings and operator view skip symlinks and hidden files completely.
    const listed = await run('workspace_list', {});
    assert.deepEqual(listed.files.map((f: any) => f.path), ['safe.md']);
    const viewed = harness.host.manage('workspace', 'view', {}) as { items: { id: string }[]; total: number };
    assert.equal(viewed.total, 1);
    assert.deepEqual(viewed.items.map(i => i.id), ['safe.md']);

    // Symlinked workspace root itself is rejected.
    const symlinkRoot = join(dir, 'workspace-symlink-root');
    symlinkSync(outsideDir, symlinkRoot);
    const badStore = new WorkspaceStore(symlinkRoot);
    assert.throws(() => badStore.list(), /symbolic link/i);
    assert.throws(() => badStore.read('secret.md'), /symbolic link/i);
    assert.throws(() => badStore.write('new.md', 'hello'), /symbolic link/i);
    assert.throws(() => badStore.delete('secret.md'), /symbolic link/i);

    // Confirm ADR-0003 files outside ctx.dataDirectory were never modified.
    assert.equal(readFileSync(personaFile, 'utf8'), '# Core Persona\nOperator controlled.');
    assert.equal(readFileSync(configFile, 'utf8'), '{"secret":false}');
    assert.equal(readFileSync(credentialsFile, 'utf8'), '{"API_KEY":"top-secret"}');
    assert.equal(readFileSync(outsideSecret, 'utf8'), '# Outside Secret\nMust stay unreachable.');
  } finally {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. Quota Enforcement (`maxFileBytes`, `maxFiles`, `maxTotalBytes`)
// ============================================================================

test('enforces maxFileBytes (UTF-8), maxFiles, and maxTotalBytes quotas strictly', async () => {
  const dir = makeTempDir();
  const harness = await setupWorkspaceHarness({
    dir,
    settings: {
      maxFileBytes: 15,
      maxFiles: 2,
      maxTotalBytes: 24,
    },
  });
  try {
    const thought = makeThought(harness.store);
    const { run } = harness.bindTools(thought);

    // UTF-8 byte accounting: 5 CJK characters = 15 bytes (exact maxFileBytes passes).
    const exactCjk = await run('workspace_write', { path: 'a.md', content: '一二三四五' });
    assert.equal(exactCjk.bytes, 15);

    // 16 UTF-8 bytes exceeds maxFileBytes (15) -> rejected and does not create orphan directory.
    await assert.rejects(
      run('workspace_write', { path: 'orphan/too-big.md', content: '一二三四五!' }),
      /exceeds maxFileBytes/,
    );
    assert.equal(existsSync(join(harness.dataDirectory, 'orphan')), false);

    // Appending past maxFileBytes fails and leaves existing file intact.
    await assert.rejects(
      run('workspace_write', { path: 'a.md', content: '!', mode: 'append' }),
      /exceeds maxFileBytes/,
    );
    assert.equal((await run('workspace_read', { path: 'a.md' })).result.content, '一二三四五');

    // Second file bringing total to 15 + 9 = 24 bytes (exact maxTotalBytes passes).
    const second = await run('workspace_write', { path: 'b.txt', content: '123456789' });
    assert.equal(second.bytes, 9);

    // Third file exceeds maxFiles (2) -> rejected.
    await assert.rejects(
      run('workspace_write', { path: 'c.txt', content: '' }),
      /file count limit reached/,
    );

    // Overwriting an existing file when already at maxFiles & maxTotalBytes succeeds if new size fits.
    const shrunk = await run('workspace_write', { path: 'b.txt', content: '1234', mode: 'overwrite' });
    assert.equal(shrunk.created, false);
    assert.equal(shrunk.bytes, 4);

    // Appending within remaining total bytes (15 + 4 + 5 = 24) succeeds; 1 more byte fails maxTotalBytes.
    await run('workspace_write', { path: 'b.txt', content: '56789', mode: 'append' });
    await assert.rejects(
      run('workspace_write', { path: 'b.txt', content: '0', mode: 'append' }),
      /exceed maxTotalBytes/,
    );

    // Deleting a file frees a file-count slot and byte budget.
    await run('workspace_delete', { path: 'a.md' });
    const third = await run('workspace_write', { path: 'c.txt', content: 'hello' });
    assert.equal(third.created, true);
    assert.equal(third.bytes, 5);
  } finally {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 7. Operator Read-Only `manage('view' | 'read')` Inspection
// ============================================================================

test('operator manage("view") and manage("read") expose safe read-only browsing via AppHost and AppManager', async () => {
  const dir = makeTempDir();
  const harness = await setupWorkspaceHarness({ dir });
  try {
    const thought = makeThought(harness.store);
    const { run } = harness.bindTools(thought);

    await run('workspace_write', {
      path: 'notes/journal.md',
      content: '# Evening Reflections\nWatched the rain from the balcony and planned tomorrow.',
    });
    await run('workspace_write', {
      path: 'data/plan.json',
      content: '{"topic":"astronomy"}',
    });

    // manage('view') via AppManager control dispatcher and AppHost.
    const viewAll = harness.manager.request(['manage', 'workspace', 'view']) as {
      items: { id: string; title: string; subtitle: string; meta: string; updatedAt: number }[];
      total: number;
      totalBytes: number;
    };
    assert.equal(viewAll.total, 2);
    assert.equal(viewAll.items.length, 2);
    assert.ok(viewAll.totalBytes > 0);

    const journalItem = viewAll.items.find(item => item.id === 'notes/journal.md');
    assert.ok(journalItem);
    assert.equal(journalItem.title, 'Evening Reflections');
    assert.equal(journalItem.subtitle, 'notes/journal.md');
    assert.match(journalItem.meta, /B · \.md$/);
    assert.equal(typeof journalItem.updatedAt, 'number');

    const jsonItem = viewAll.items.find(item => item.id === 'data/plan.json');
    assert.ok(jsonItem);
    assert.equal(jsonItem.title, 'data/plan.json');
    assert.equal(jsonItem.subtitle, 'data/plan.json');
    assert.match(jsonItem.meta, /B · \.json$/);

    // Filtered + paginated view.
    const filteredView = harness.host.manage('workspace', 'view', {
      prefix: 'notes/',
      query: 'reflections',
      offset: 0,
      limit: 1,
    }) as { items: { id: string }[]; total: number };
    assert.equal(filteredView.total, 1);
    assert.deepEqual(filteredView.items.map(i => i.id), ['notes/journal.md']);

    // manage('read') works with either `id` or `path` and supports pagination while preserving heading title.
    const previewById = harness.manager.request([
      'manage',
      'workspace',
      'read',
      JSON.stringify({ id: 'notes/journal.md', offset: 22, limit: 20 }),
    ]) as {
      id: string;
      path: string;
      title?: string;
      content: string;
      offset: number;
      truncated: boolean;
      nextOffset: number | null;
      bytes: number;
      updatedAt: number;
    };
    assert.equal(previewById.id, 'notes/journal.md');
    assert.equal(previewById.path, 'notes/journal.md');
    assert.equal(previewById.title, 'Evening Reflections');
    assert.equal(previewById.offset, 22);
    assert.equal(previewById.content, 'Watched the rain fro');
    assert.equal(previewById.truncated, true);
    assert.equal(previewById.nextOffset, 42);

    const previewByPath = harness.host.manage('workspace', 'read', { path: 'data/plan.json' }) as {
      id: string;
      content: string;
      truncated: boolean;
    };
    assert.equal(previewByPath.id, 'data/plan.json');
    assert.equal(previewByPath.content, '{"topic":"astronomy"}');
    assert.equal(previewByPath.truncated, false);

    // Named view/read handlers succeed under read-only enforcement.
    assert.ok(harness.host.manage('workspace', 'view', {}, true));
    assert.equal((harness.host.manage('workspace', 'read', { path: 'data/plan.json' }, true) as { id: string }).id, 'data/plan.json');

    // Mutating or unknown manage commands are strictly rejected.
    assert.throws(() => harness.host.manage('workspace', 'write', { path: 'x.md', content: 'no' }), /Unknown management command "write"/);
    assert.throws(() => harness.host.manage('workspace', 'delete', { path: 'notes/journal.md' }), /Unknown management command "delete"/);
    assert.throws(() => harness.host.manage('workspace', 'read', {}), /path or id is required/);
    assert.throws(() => harness.host.manage('workspace', 'read', { path: '../config.json' }), /traversal|must not contain/);
  } finally {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extractWorkspaceHeading handles BOM, heading levels, trailing hashes, and code fences', () => {
  assert.equal(extractWorkspaceHeading('\uFEFF# Hello World ###\nBody'), 'Hello World');
  assert.equal(extractWorkspaceHeading('```\n# Not a Heading\n```\n## Real Heading'), 'Real Heading');
  assert.equal(extractWorkspaceHeading('Plain text without heading'), undefined);
});
