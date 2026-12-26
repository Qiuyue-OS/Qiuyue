import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createBackup,
  inspectBackup,
  normalizePortableSnapshotPath,
  restoreBackup,
} from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { replaceFileAtomic } from '../src/platform-io.js';
import { Store } from '../src/store.js';

function setManifestPlatform(backupDir: string, platform: string | undefined): void {
  const manifestPath = join(backupDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (platform === undefined) delete manifest.platform;
  else manifest.platform = platform;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
}

function createBaseSnapshot(t: test.TestContext, options: { withTemplate?: boolean; policyRel?: string } = {}) {
  const srcDir = mkdtempSync(join(tmpdir(), 'qiuyue-portable-src-'));
  t.after(() => rmSync(srcDir, { recursive: true, force: true }));

  const example = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  const policyRel = options.policyRel ?? 'prompts/system-policy.md';
  mkdirSync(join(srcDir, 'personas'), { recursive: true });
  mkdirSync(join(srcDir, 'prompts'), { recursive: true });
  mkdirSync(join(srcDir, 'data', 'drawings'), { recursive: true });
  mkdirSync(join(srcDir, 'data', 'apps', 'demo'), { recursive: true });

  writeFileSync(join(srcDir, 'personas', 'resident.md'), '# Resident\nPortable persona.\n');
  writeFileSync(join(srcDir, policyRel), 'Independent policy: stay concise and grounded.\n');
  writeFileSync(join(srcDir, 'data', 'drawings', 'star.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]));
  writeFileSync(join(srcDir, 'data', 'apps', 'demo', 'state.json'), '{"ok":true}\n');
  writeFileSync(
    join(srcDir, 'credentials.json'),
    JSON.stringify({ version: 1, credentials: { MODEL_API_KEY: 'synthetic-key' }, changes: [] }),
    { mode: 0o600 },
  );

  const raw: Record<string, unknown> = {
    ...example,
    personaFile: 'personas/resident.md',
    systemPolicyFile: policyRel,
    credentialsFile: 'credentials.json',
    database: 'data/life.sqlite',
    socket: 'data/control.sock',
    appsDirectory: 'apps',
    appsDataDirectory: 'data/apps',
    apps: {
      ...example.apps,
      drawing: {
        ...example.apps.drawing,
        settings: { ...example.apps.drawing.settings, dir: 'data/drawings' },
      },
    },
  };
  if (options.withTemplate !== false) {
    writeFileSync(join(srcDir, 'prompts', 'system-prompt.md'), 'Custom template\n{{persona}}\n\n<!-- current-context -->\n');
    raw.systemPromptFile = 'prompts/system-prompt.md';
  } else {
    delete raw.systemPromptFile;
  }

  const configPath = join(srcDir, 'config.json');
  // Deliberately non-2-space formatting to verify unmodified POSIX snapshots preserve config bytes verbatim.
  writeFileSync(configPath, JSON.stringify(raw, null, 4) + '\n');
  const cfg = loadConfig(configPath);
  const store = new Store(cfg.database);
  store.setActivity('portable-check', []);
  const { backupDir } = createBackup(configPath, cfg, join(srcDir, 'snapshots'), undefined, store);
  store.close();
  return { srcDir, backupDir, raw };
}

test('cross-OS snapshot with unambiguous Windows backslash relative paths restores consistently across inspect, dryRun, execute, and loadConfig (both win32 manifest and legacy proven-slot manifest)', t => {
  for (const manifestMode of ['win32', undefined] as const) {
    const { backupDir, raw } = createBaseSnapshot(t, { withTemplate: true });
    setManifestPlatform(backupDir, manifestMode);
    const winConfig = structuredClone(raw) as Record<string, any>;
    winConfig.personaFile = '.\\personas\\resident.md';
    winConfig.systemPromptFile = 'prompts\\system-prompt.md';
    winConfig.systemPolicyFile = '.\\prompts\\system-policy.md';
    winConfig.database = 'data\\nested\\life.sqlite';
    winConfig.socket = 'data\\ipc\\control.sock';
    winConfig.credentialsFile = 'secrets\\keys.json';
    winConfig.appsDirectory = 'ext\\apps';
    winConfig.appsDataDirectory = 'data\\apps-state';
    winConfig.apps.drawing.settings.dir = 'data\\drawings-art';
    writeFileSync(join(backupDir, 'config.json'), JSON.stringify(winConfig, null, 2) + '\n');

    const inspected = inspectBackup(backupDir);
    assert.equal(inspected.integrityOk, true);
    assert.ok(inspected.files.includes('system-policy/system-policy.md'));
    assert.ok(inspected.files.includes('system-prompt/system-prompt.md'));
    assert.ok(inspected.files.includes('persona/resident.md'));

    const targetDir = mkdtempSync(join(tmpdir(), 'qiuyue-portable-dst-'));
    t.after(() => rmSync(targetDir, { recursive: true, force: true }));
    const destConfig = join(targetDir, 'config.json');

    const plan = restoreBackup(backupDir, destConfig, { dryRun: true });
    assert.equal(plan.dryRun, true);
    assert.equal(plan.targetDatabase, join(targetDir, 'data', 'nested', 'life.sqlite'));
    assert.equal(plan.targetSocket, join(targetDir, 'data', 'ipc', 'control.sock'));
    assert.equal(plan.targetAppsDirectory, join(targetDir, 'ext', 'apps'));
    assert.equal(plan.drawings.targetDir, join(targetDir, 'data', 'drawings-art'));
    assert.equal(plan.appsData.targetDir, join(targetDir, 'data', 'apps-state'));
    assert.ok(plan.files.some(f => f.source === 'system-policy/system-policy.md' && f.target === join(targetDir, 'prompts', 'system-policy.md')));
    assert.ok(plan.files.some(f => f.source === 'system-prompt/system-prompt.md' && f.target === join(targetDir, 'prompts', 'system-prompt.md')));
    assert.ok(plan.files.some(f => f.source === 'persona/resident.md' && f.target === join(targetDir, 'personas', 'resident.md')));
    assert.deepEqual(readdirSync(targetDir), [], 'dryRun must not write anything to disk');

    const result = restoreBackup(backupDir, destConfig);
    assert.equal(result.restored, true);
    assert.equal(result.targetDatabase, plan.targetDatabase);
    assert.equal(result.targetSocket, plan.targetSocket);

    for (const name of readdirSync(targetDir)) {
      assert.ok(!name.includes('\\'), `unexpected literal backslash entry: ${name}`);
    }
    assert.equal(existsSync(join(targetDir, 'prompts', 'system-policy.md')), true);
    assert.equal(existsSync(join(targetDir, 'prompts', 'system-prompt.md')), true);
    assert.equal(existsSync(join(targetDir, 'personas', 'resident.md')), true);
    assert.equal(existsSync(join(targetDir, 'data', 'nested', 'life.sqlite')), true);
    assert.equal(existsSync(join(targetDir, 'data', 'drawings-art', 'star.png')), true);
    assert.equal(existsSync(join(targetDir, 'data', 'apps-state', 'demo', 'state.json')), true);

    const persisted = JSON.parse(readFileSync(destConfig, 'utf8'));
    if (process.platform === 'win32') {
      // Same-platform Windows restore preserves native Windows paths verbatim.
      assert.equal(persisted.personaFile, '.\\personas\\resident.md');
      assert.equal(persisted.systemPromptFile, 'prompts\\system-prompt.md');
      assert.equal(persisted.systemPolicyFile, '.\\prompts\\system-policy.md');
      assert.equal(persisted.database, 'data\\nested\\life.sqlite');
      assert.equal(persisted.socket, 'data\\ipc\\control.sock');
      assert.equal(persisted.credentialsFile, 'secrets\\keys.json');
      assert.equal(persisted.appsDirectory, 'ext\\apps');
      assert.equal(persisted.appsDataDirectory, 'data\\apps-state');
      assert.equal(persisted.apps.drawing.settings.dir, 'data\\drawings-art');
    } else {
      assert.equal(persisted.personaFile, 'personas/resident.md');
      assert.equal(persisted.systemPromptFile, 'prompts/system-prompt.md');
      assert.equal(persisted.systemPolicyFile, 'prompts/system-policy.md');
      assert.equal(persisted.database, 'data/nested/life.sqlite');
      assert.equal(persisted.socket, 'data/ipc/control.sock');
      assert.equal(persisted.credentialsFile, 'secrets/keys.json');
      assert.equal(persisted.appsDirectory, 'ext/apps');
      assert.equal(persisted.appsDataDirectory, 'data/apps-state');
      assert.equal(persisted.apps.drawing.settings.dir, 'data/drawings-art');
    }

    const loaded = loadConfig(destConfig);
    assert.equal(loaded.systemPolicy, 'Independent policy: stay concise and grounded.\n');
    assert.match(loaded.systemPrompt ?? '', /^Custom template/);
    assert.match(loaded.persona, /Portable persona/);
    assert.equal(loaded.database, join(targetDir, 'data', 'nested', 'life.sqlite'));
    assert.equal(loaded.socket, join(targetDir, 'data', 'ipc', 'control.sock'));

    const db = new Store(loaded.database);
    assert.equal(db.settings().activity, 'portable-check');
    db.close();

    // Subsequent restore over the restored target produces a valid safety backup and rolls back cleanly.
    writeFileSync(join(targetDir, 'prompts', 'system-policy.md'), 'Edited policy on Linux.\n');
    const second = restoreBackup(backupDir, destConfig);
    assert.ok(second.safetyBackupDir);
    assert.equal(loadConfig(destConfig).systemPolicy, 'Independent policy: stay concise and grounded.\n');
    restoreBackup(second.safetyBackupDir!, destConfig);
    assert.equal(loadConfig(destConfig).systemPolicy, 'Edited policy on Linux.\n');
  }
});

test('dot-backslash root relative systemPolicyFile (.\\system-policy.md) normalizes and preserves POSIX snapshot config bytes when no backslash exists', t => {
  const { backupDir, raw } = createBaseSnapshot(t, { withTemplate: false, policyRel: 'system-policy.md' });

  // 1. Original POSIX snapshot keeps exact config.json bytes (4-space indent preserved).
  const posixTarget = mkdtempSync(join(tmpdir(), 'qiuyue-posix-exact-'));
  t.after(() => rmSync(posixTarget, { recursive: true, force: true }));
  const origBytes = readFileSync(join(backupDir, 'config.json'));
  restoreBackup(backupDir, join(posixTarget, 'config.json'));
  assert.deepEqual(readFileSync(join(posixTarget, 'config.json')), origBytes);
  assert.equal(loadConfig(join(posixTarget, 'config.json')).systemPolicy, 'Independent policy: stay concise and grounded.\n');

  // 2. Windows `.\\system-policy.md` normalizes to `system-policy.md` (with legacy undefined platform too!).
  setManifestPlatform(backupDir, undefined);
  writeFileSync(join(backupDir, 'config.json'), JSON.stringify({ ...raw, systemPolicyFile: '.\\system-policy.md' }, null, 2) + '\n');
  const winTarget = mkdtempSync(join(tmpdir(), 'qiuyue-dot-backslash-'));
  t.after(() => rmSync(winTarget, { recursive: true, force: true }));
  const dest = join(winTarget, 'config.json');
  const plan = restoreBackup(backupDir, dest, { dryRun: true });
  assert.ok(plan.files.some(f => f.source === 'system-policy/system-policy.md' && f.target === join(winTarget, 'system-policy.md')));
  restoreBackup(backupDir, dest);
  assert.equal(
    JSON.parse(readFileSync(dest, 'utf8')).systemPolicyFile,
    process.platform === 'win32' ? '.\\system-policy.md' : 'system-policy.md',
  );
  assert.equal(loadConfig(dest).systemPolicy, 'Independent policy: stay concise and grounded.\n');
});

test('real POSIX host: legal POSIX literal-backslash filenames and directories survive createBackup, inspectBackup, dryRun, restore, and safety-backup rollback without silent redirection', t => {
  if (process.platform === 'win32') return;

  const srcDir = mkdtempSync(join(tmpdir(), 'qiuyue-posix-lit-src-'));
  const targetDir = mkdtempSync(join(tmpdir(), 'qiuyue-posix-lit-dst-'));
  t.after(() => {
    rmSync(srcDir, { recursive: true, force: true });
    rmSync(targetDir, { recursive: true, force: true });
  });

  const example = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  mkdirSync(join(srcDir, 'dir\\sub'), { recursive: true });
  writeFileSync(join(srcDir, 'dir\\sub', 'persona.md'), '# Literal Backslash Persona\n');
  writeFileSync(join(srcDir, 'dir\\sub', 'policy.md'), 'Original POSIX literal-backslash policy.\n');
  writeFileSync(
    join(srcDir, 'my\\creds.json'),
    JSON.stringify({ version: 1, credentials: { MODEL_API_KEY: 'posix-literal-secret' }, changes: [] }),
    { mode: 0o600 },
  );

  const raw = {
    ...example,
    personaFile: 'dir\\sub/persona.md',
    systemPolicyFile: 'dir\\sub/policy.md',
    credentialsFile: 'my\\creds.json',
    database: 'data\\life.sqlite',
    socket: 'data/control.sock',
    appsDirectory: 'apps',
    appsDataDirectory: 'data/apps',
  };
  delete raw.systemPromptFile;
  const srcConfigPath = join(srcDir, 'config.json');
  const origConfigText = JSON.stringify(raw, null, 4) + '\n';
  writeFileSync(srcConfigPath, origConfigText);

  const srcCfg = loadConfig(srcConfigPath);
  const srcStore = new Store(srcCfg.database);
  srcStore.setActivity('posix-literal-v1', []);
  const { backupDir, manifest } = createBackup(srcConfigPath, srcCfg, join(srcDir, 'snapshots'), undefined, srcStore);
  srcStore.close();

  assert.equal(manifest.platform, process.platform);
  assert.equal(existsSync(join(srcDir, 'data\\life.sqlite')), true);

  // Seed unrelated slash-separated files at target that MUST NEVER be touched or overwritten!
  mkdirSync(join(targetDir, 'data'), { recursive: true });
  mkdirSync(join(targetDir, 'dir', 'sub'), { recursive: true });
  const unrelatedDb = join(targetDir, 'data', 'life.sqlite');
  const unrelatedPolicy = join(targetDir, 'dir', 'sub', 'policy.md');
  writeFileSync(unrelatedDb, 'UNRELATED-SLASH-DB-DO-NOT-OVERWRITE');
  writeFileSync(unrelatedPolicy, 'UNRELATED-SLASH-POLICY-DO-NOT-OVERWRITE');

  const inspected = inspectBackup(backupDir);
  assert.equal(inspected.integrityOk, true);

  const destConfigPath = join(targetDir, 'config.json');
  const plan = restoreBackup(backupDir, destConfigPath, { dryRun: true });
  assert.equal(plan.targetDatabase, join(targetDir, 'data\\life.sqlite'));
  assert.ok(plan.files.some(f => f.source === 'system-policy/policy.md' && f.target === join(targetDir, 'dir\\sub', 'policy.md')));
  assert.ok(plan.files.some(f => f.source === 'persona/persona.md' && f.target === join(targetDir, 'dir\\sub', 'persona.md')));

  const restored = restoreBackup(backupDir, destConfigPath);
  assert.equal(restored.targetDatabase, plan.targetDatabase);
  assert.equal(readFileSync(destConfigPath, 'utf8'), origConfigText, 'POSIX config.json bytes preserved verbatim');
  assert.equal(readFileSync(unrelatedDb, 'utf8'), 'UNRELATED-SLASH-DB-DO-NOT-OVERWRITE');
  assert.equal(readFileSync(unrelatedPolicy, 'utf8'), 'UNRELATED-SLASH-POLICY-DO-NOT-OVERWRITE');

  const loaded = loadConfig(destConfigPath);
  assert.equal(loaded.systemPolicy, 'Original POSIX literal-backslash policy.\n');
  assert.equal(loaded.database, join(targetDir, 'data\\life.sqlite'));
  assert.equal(loaded.credentialsFile, join(targetDir, 'my\\creds.json'));

  // Mutate target state, restore again, and verify rollback from pre-restore safety backup preserves exact literal paths.
  writeFileSync(join(targetDir, 'dir\\sub', 'policy.md'), 'Updated POSIX literal-backslash policy.\n');
  const liveStore = new Store(loaded.database);
  liveStore.setActivity('posix-literal-v2', []);
  liveStore.close();

  const second = restoreBackup(backupDir, destConfigPath);
  assert.ok(second.safetyBackupDir);
  assert.equal(loadConfig(destConfigPath).systemPolicy, 'Original POSIX literal-backslash policy.\n');
  assert.equal(inspectBackup(second.safetyBackupDir!).manifest.platform, process.platform);

  restoreBackup(second.safetyBackupDir!, destConfigPath);
  assert.equal(loadConfig(destConfigPath).systemPolicy, 'Updated POSIX literal-backslash policy.\n');
  const rolledStore = new Store(join(targetDir, 'data\\life.sqlite'));
  assert.equal(rolledStore.settings().activity, 'posix-literal-v2');
  rolledStore.close();
  assert.equal(readFileSync(unrelatedDb, 'utf8'), 'UNRELATED-SLASH-DB-DO-NOT-OVERWRITE');
  assert.equal(readFileSync(unrelatedPolicy, 'utf8'), 'UNRELATED-SLASH-POLICY-DO-NOT-OVERWRITE');
});

test('target literal-backslash collision and unproven legacy backslash snapshots fail closed with zero overwrites on POSIX', t => {
  if (process.platform === 'win32') return;

  // 1. Legacy snapshot (no manifest.platform) with NO Windows-proven slot and backslash in database is ambiguous -> reject.
  const { backupDir: legacyAmbiguous, raw: rawA } = createBaseSnapshot(t, { withTemplate: false, policyRel: 'system-policy.md' });
  setManifestPlatform(legacyAmbiguous, undefined);
  writeFileSync(join(legacyAmbiguous, 'config.json'), JSON.stringify({ ...rawA, personaFile: 'persona.md', database: 'data\\life.sqlite' }, null, 2) + '\n');
  // Also make sure manifest persona slot matches persona.md (no backslash slot evidence).
  const mA = JSON.parse(readFileSync(join(legacyAmbiguous, 'manifest.json'), 'utf8'));
  mA.files = mA.files.map((f: string) => (f.startsWith('persona/') ? 'persona/persona.md' : f));
  writeFileSync(join(legacyAmbiguous, 'manifest.json'), JSON.stringify(mA, null, 2) + '\n');
  renameSync(join(legacyAmbiguous, 'persona', 'resident.md'), join(legacyAmbiguous, 'persona', 'persona.md'));

  const targetA = mkdtempSync(join(tmpdir(), 'qiuyue-ambig-legacy-'));
  t.after(() => rmSync(targetA, { recursive: true, force: true }));
  mkdirSync(join(targetA, 'data'), { recursive: true });
  writeFileSync(join(targetA, 'data', 'life.sqlite'), 'UNRELATED-DB-MUST-SURVIVE');

  assert.throws(() => inspectBackup(legacyAmbiguous), /without snapshot platform metadata/i);
  for (const dryRun of [true, false]) {
    assert.throws(() => restoreBackup(legacyAmbiguous, join(targetA, 'config.json'), { dryRun }), /without snapshot platform metadata/i);
  }
  assert.equal(readFileSync(join(targetA, 'data', 'life.sqlite'), 'utf8'), 'UNRELATED-DB-MUST-SURVIVE');
  assert.equal(existsSync(join(targetA, 'config.json')), false);

  // 2. Confirmed win32 snapshot targeting a POSIX directory that ALREADY has a literal-backslash file -> reject!
  const { backupDir: winSnap, raw: rawW } = createBaseSnapshot(t, { withTemplate: false, policyRel: 'prompts/system-policy.md' });
  setManifestPlatform(winSnap, 'win32');
  writeFileSync(
    join(winSnap, 'config.json'),
    JSON.stringify({ ...rawW, systemPolicyFile: 'prompts\\system-policy.md', database: 'data\\life.sqlite' }, null, 2) + '\n',
  );

  const conflictTarget = mkdtempSync(join(tmpdir(), 'qiuyue-lit-conflict-'));
  t.after(() => rmSync(conflictTarget, { recursive: true, force: true }));
  writeFileSync(join(conflictTarget, 'data\\life.sqlite'), 'EXISTING-LITERAL-BACKSLASH-DB');
  mkdirSync(join(conflictTarget, 'data'), { recursive: true });
  writeFileSync(join(conflictTarget, 'data', 'life.sqlite'), 'EXISTING-SLASH-DB');

  // inspectBackup passes on the snapshot itself (snapshot is valid), while restoreBackup refuses on the conflicting target!
  assert.equal(inspectBackup(winSnap).integrityOk, true);
  for (const dryRun of [true, false]) {
    assert.throws(
      () => restoreBackup(winSnap, join(conflictTarget, 'config.json'), { dryRun }),
      /Conflicting target path for database/i,
    );
  }
  assert.equal(readFileSync(join(conflictTarget, 'data\\life.sqlite'), 'utf8'), 'EXISTING-LITERAL-BACKSLASH-DB');
  assert.equal(readFileSync(join(conflictTarget, 'data', 'life.sqlite'), 'utf8'), 'EXISTING-SLASH-DB');
  assert.equal(existsSync(join(conflictTarget, 'config.json')), false);
  assert.equal(existsSync(join(conflictTarget, 'data', 'backups')), false);
});

test('alien Windows absolute/UNC/pipe, mixed-separator, ambiguous, mismatched, and colliding backslash paths fail closed with zero writes', t => {
  const { backupDir, raw } = createBaseSnapshot(t, { withTemplate: true });
  const emptyTarget = mkdtempSync(join(tmpdir(), 'qiuyue-reject-empty-'));
  const existingTarget = mkdtempSync(join(tmpdir(), 'qiuyue-reject-existing-'));
  t.after(() => {
    rmSync(emptyTarget, { recursive: true, force: true });
    rmSync(existingTarget, { recursive: true, force: true });
  });

  // Populate an existing target installation to prove zero overwrites and zero safety backups on rejection.
  restoreBackup(backupDir, join(existingTarget, 'config.json'));
  const existingConfigPath = join(existingTarget, 'config.json');
  const existingPolicyPath = join(existingTarget, 'prompts', 'system-policy.md');
  writeFileSync(existingPolicyPath, 'Live production policy.\n');
  const existingCredPath = join(existingTarget, 'credentials.json');
  writeFileSync(existingCredPath, JSON.stringify({ version: 1, credentials: { MODEL_API_KEY: 'keep-me' }, changes: [] }));
  const beforeConfig = readFileSync(existingConfigPath);
  const beforePolicy = readFileSync(existingPolicyPath);
  const beforeCred = readFileSync(existingCredPath);

  // Simulate a Windows-origin snapshot for rejection checks.
  setManifestPlatform(backupDir, 'win32');

  const isWin32 = process.platform === 'win32';
  const cases: Array<{ name: string; mutate: (cfg: Record<string, any>) => void; inspectMustReject: boolean; originPlatform?: 'win32' | 'linux' }> = [
    // Always fail closed on restore on BOTH POSIX and Windows (zero writes on empty and existing targets).
    { name: 'Windows drive backslash in systemPolicyFile', mutate: c => { c.systemPolicyFile = 'C:\\Users\\demo\\system-policy.md'; }, inspectMustReject: !isWin32 },
    { name: 'Windows drive forward slash in database', mutate: c => { c.database = 'c:/Users/demo/life.sqlite'; }, inspectMustReject: !isWin32 },
    { name: 'Windows drive-relative path in personaFile', mutate: c => { c.personaFile = 'C:resident.md'; }, inspectMustReject: true },
    { name: 'UNC backslash path in systemPolicyFile', mutate: c => { c.systemPolicyFile = '\\\\server\\share\\system-policy.md'; }, inspectMustReject: !isWin32 },
    { name: 'UNC forward-slash path in systemPromptFile', mutate: c => { c.systemPromptFile = '//server/share/system-prompt.md'; }, inspectMustReject: !isWin32 },
    { name: 'Root-relative backslash path in systemPolicyFile', mutate: c => { c.systemPolicyFile = '\\prompts\\system-policy.md'; }, inspectMustReject: !isWin32 },
    { name: 'Windows named pipe in non-socket systemPolicyFile', mutate: c => { c.systemPolicyFile = '\\\\.\\pipe\\qiuyue-not-policy'; }, inspectMustReject: true },
    { name: 'Leading parent traversal with backslashes', mutate: c => { c.personaFile = '..\\resident.md'; }, inspectMustReject: !isWin32 },
    { name: 'Dot-only backslash path', mutate: c => { c.personaFile = '.\\.'; }, inspectMustReject: !isWin32 },
    { name: 'Basename mismatch must not strip directory and force-restore', mutate: c => { c.systemPolicyFile = 'prompts\\other-policy.md'; }, inspectMustReject: true },
    { name: 'Post-normalization collision: systemPromptFile vs systemPolicyFile', mutate: c => { c.systemPromptFile = 'prompts/system-policy.md'; c.systemPolicyFile = 'prompts\\system-policy.md'; }, inspectMustReject: true },
    { name: 'Post-normalization collision: credentialsFile vs systemPolicyFile (with template)', mutate: c => { c.credentialsFile = 'prompts/system-policy.md'; c.systemPolicyFile = 'prompts\\system-policy.md'; }, inspectMustReject: true },
    { name: 'Post-normalization collision: credentialsFile vs systemPolicyFile (policy-only)', mutate: c => { delete c.systemPromptFile; c.credentialsFile = 'prompts/system-policy.md'; c.systemPolicyFile = 'prompts\\system-policy.md'; }, inspectMustReject: true },
    { name: 'Post-normalization collision: personaFile vs systemPolicyFile', mutate: c => { c.personaFile = 'prompts\\system-policy.md'; c.systemPolicyFile = 'prompts/system-policy.md'; }, inspectMustReject: false },
    // Cross-OS win32 -> POSIX rejections (valid native syntax on same-host Windows, rejected on POSIX).
    ...(!isWin32 ? [
      { name: 'Windows named pipe socket on non-Windows', mutate: (c: Record<string, any>) => { c.socket = '\\\\.\\pipe\\qiuyue-win-only'; }, inspectMustReject: true },
      { name: 'Mixed separators in systemPolicyFile', mutate: (c: Record<string, any>) => { c.systemPolicyFile = 'prompts/sub\\system-policy.md'; }, inspectMustReject: true },
      { name: 'Mixed separators in database', mutate: (c: Record<string, any>) => { c.database = 'data\\sub/life.sqlite'; }, inspectMustReject: true },
      { name: 'Trailing backslash in appsDataDirectory', mutate: (c: Record<string, any>) => { c.appsDataDirectory = 'data\\apps\\'; }, inspectMustReject: true },
      { name: 'Empty backslash segment in systemPolicyFile', mutate: (c: Record<string, any>) => { c.systemPolicyFile = 'prompts\\\\system-policy.md'; }, inspectMustReject: true },
      { name: 'Parent traversal with backslashes', mutate: (c: Record<string, any>) => { c.systemPolicyFile = 'prompts\\..\\system-policy.md'; }, inspectMustReject: true },
      { name: 'Interior dot segment with backslashes', mutate: (c: Record<string, any>) => { c.systemPolicyFile = 'prompts\\.\\system-policy.md'; }, inspectMustReject: true },
    ] : [
      // Cross-OS POSIX -> Windows rejections on native Windows host.
      { name: 'POSIX literal backslash in database on Windows', mutate: (c: Record<string, any>) => { c.database = 'data\\life.sqlite'; }, inspectMustReject: true, originPlatform: 'linux' as const },
      { name: 'POSIX absolute path in systemPolicyFile on Windows', mutate: (c: Record<string, any>) => { c.systemPolicyFile = '/etc/qiuyue/system-policy.md'; }, inspectMustReject: true, originPlatform: 'linux' as const },
      { name: 'POSIX colon-prefixed drive path in database on Windows', mutate: (c: Record<string, any>) => { c.database = 'c:/Users/demo/life.sqlite'; }, inspectMustReject: true, originPlatform: 'linux' as const },
    ]),
  ];

  for (const tc of cases) {
    setManifestPlatform(backupDir, tc.originPlatform ?? 'win32');
    const mutated = structuredClone(raw) as Record<string, any>;
    tc.mutate(mutated);
    writeFileSync(join(backupDir, 'config.json'), JSON.stringify(mutated, null, 2) + '\n');

    if (tc.inspectMustReject) {
      assert.throws(() => inspectBackup(backupDir), tc.name);
    }
    for (const dryRun of [true, false]) {
      assert.throws(() => restoreBackup(backupDir, join(emptyTarget, 'config.json'), { dryRun }), `${tc.name} (empty dryRun=${dryRun})`);
      assert.throws(() => restoreBackup(backupDir, existingConfigPath, { dryRun }), `${tc.name} (existing dryRun=${dryRun})`);
    }
    assert.deepEqual(readdirSync(emptyTarget), [], `${tc.name}: empty target must remain untouched`);
    assert.deepEqual(readFileSync(existingConfigPath), beforeConfig, `${tc.name}: existing config must remain untouched`);
    assert.deepEqual(readFileSync(existingPolicyPath), beforePolicy, `${tc.name}: existing policy must remain untouched`);
    assert.deepEqual(readFileSync(existingCredPath), beforeCred, `${tc.name}: existing credentials must remain untouched`);
    assert.equal(existsSync(join(existingTarget, 'data', 'backups')), false, `${tc.name}: must not create pre-restore backups`);
  }
});

test('portable platform simulation: same-host Windows normal paths/pipes/verbatim paths pass unchanged, while cross-OS POSIX and Windows paths normalize or fail closed symmetrically', () => {
  // Portable unit simulation of win32 host semantics (distinct from real native Windows filesystem tests).
  for (const originPlatform of ['win32', undefined] as const) {
    assert.deepEqual(
      normalizePortableSnapshotPath('data\\life.sqlite', 'database', { hostPlatform: 'win32', originPlatform }),
      { value: 'data\\life.sqlite', normalized: false },
    );
    assert.deepEqual(
      normalizePortableSnapshotPath('\\\\?\\C:\\Users\\Demo\\Qiuyue\\policy.md', 'systemPolicyFile', { hostPlatform: 'win32', originPlatform }),
      { value: '\\\\?\\C:\\Users\\Demo\\Qiuyue\\policy.md', normalized: false },
    );
    assert.deepEqual(
      normalizePortableSnapshotPath('\\\\fileserver\\share\\credentials.json', 'credentialsFile', { hostPlatform: 'win32', originPlatform }),
      { value: '\\\\fileserver\\share\\credentials.json', normalized: false },
    );
    assert.deepEqual(
      normalizePortableSnapshotPath('\\\\.\\pipe\\qiuyue-custom', 'socket', { hostPlatform: 'win32', originPlatform, allowNamedPipe: true }),
      { value: '\\\\.\\pipe\\qiuyue-custom', normalized: false },
    );
    assert.deepEqual(
      normalizePortableSnapshotPath('data\\apps\\', 'appsDataDirectory', { hostPlatform: 'win32', originPlatform }),
      { value: 'data\\apps\\', normalized: false },
    );
    assert.deepEqual(
      normalizePortableSnapshotPath('data/drawings\\art', 'apps.drawing.settings.dir', { hostPlatform: 'win32', originPlatform }),
      { value: 'data/drawings\\art', normalized: false },
    );
    assert.throws(
      () => normalizePortableSnapshotPath('C:policy.md', 'systemPolicyFile', { hostPlatform: 'win32', originPlatform }),
      /drive-relative/i,
    );
    assert.throws(
      () => normalizePortableSnapshotPath('\\\\.\\pipe\\not-a-policy', 'systemPolicyFile', { hostPlatform: 'win32', originPlatform }),
      /named pipe/i,
    );
  }

  // POSIX-origin snapshot restored onto simulated Windows host:
  assert.deepEqual(
    normalizePortableSnapshotPath('prompts/policy.md', 'systemPolicyFile', { hostPlatform: 'win32', originPlatform: 'linux' }),
    { value: 'prompts/policy.md', normalized: false },
  );
  assert.throws(
    () => normalizePortableSnapshotPath('data\\life.sqlite', 'database', { hostPlatform: 'win32', originPlatform: 'linux' }),
    /literal backslashes from a POSIX snapshot/i,
  );
  assert.throws(
    () => normalizePortableSnapshotPath('/etc/qiuyue/policy.md', 'systemPolicyFile', { hostPlatform: 'win32', originPlatform: 'linux' }),
    /absolute POSIX path/i,
  );
  assert.throws(
    () => normalizePortableSnapshotPath('c:/Users/demo/life.sqlite', 'database', { hostPlatform: 'win32', originPlatform: 'linux' }),
    /drive-prefixed path from a POSIX snapshot/i,
  );
  assert.throws(
    () => normalizePortableSnapshotPath('C:resident.md', 'personaFile', { hostPlatform: 'win32', originPlatform: 'linux' }),
    /drive-prefixed path from a POSIX snapshot/i,
  );

  // Windows-origin snapshot restored onto simulated Linux host (runs on both Linux and Windows CI):
  for (const ctx of [
    { hostPlatform: 'linux' as const, originPlatform: 'win32' as const },
    { hostPlatform: 'linux' as const, originPlatform: undefined, provenWindowsOrigin: true },
  ]) {
    assert.deepEqual(
      normalizePortableSnapshotPath('.\\personas\\resident.md', 'personaFile', ctx),
      { value: 'personas/resident.md', normalized: true },
    );
    assert.deepEqual(
      normalizePortableSnapshotPath('.\\system-policy.md', 'systemPolicyFile', ctx),
      { value: 'system-policy.md', normalized: true },
    );
    for (const bad of [
      ['C:\\Users\\demo\\system-policy.md', /Windows drive path/i],
      ['c:/Users/demo/life.sqlite', /Windows drive path/i],
      ['C:resident.md', /Windows drive path/i],
      ['\\\\server\\share\\system-policy.md', /UNC or network path/i],
      ['//server/share/system-prompt.md', /UNC or network path/i],
      ['\\prompts\\system-policy.md', /root-relative Windows path/i],
      ['\\\\.\\pipe\\qiuyue-win-only', /Windows named pipe/i],
      ['prompts/sub\\system-policy.md', /mixes/i],
      ['data\\apps\\', /invalid backslash/i],
      ['prompts\\\\system-policy.md', /invalid backslash/i],
      ['prompts\\..\\system-policy.md', /unsafe or ambiguous/i],
      ['prompts\\.\\system-policy.md', /unsafe or ambiguous/i],
    ] as const) {
      assert.throws(() => normalizePortableSnapshotPath(bad[0], 'systemPolicyFile', ctx), bad[1], bad[0]);
    }
  }
});

test('replaceFileAtomic retries transient Windows EPERM/EBUSY/EACCES locks and fails cleanly on exhausted or non-retryable errors', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-atomic-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dest = join(dir, 'target.txt');
  const staged = join(dir, 'staged.tmp');
  writeFileSync(dest, 'original-content');
  writeFileSync(staged, 'updated-content');

  // 1. Succeeds on attempt 3 after transient EPERM + EBUSY on win32.
  let attempts = 0;
  replaceFileAtomic(staged, dest, 'win32', (from, to) => {
    attempts++;
    if (attempts === 1) throw Object.assign(new Error('transient lock'), { code: 'EPERM' });
    if (attempts === 2) throw Object.assign(new Error('transient busy'), { code: 'EBUSY' });
    renameSync(from, to);
  });
  assert.equal(attempts, 3);
  assert.equal(readFileSync(dest, 'utf8'), 'updated-content');
  assert.equal(existsSync(staged), false);

  // 2. Exhausts all 6 attempts on persistent EACCES while leaving dest intact.
  const staged2 = join(dir, 'staged2.tmp');
  writeFileSync(staged2, 'never-partially-written');
  let exhaustedAttempts = 0;
  assert.throws(
    () => replaceFileAtomic(staged2, dest, 'win32', () => {
      exhaustedAttempts++;
      throw Object.assign(new Error('persistent lock'), { code: 'EACCES' });
    }),
    /persistent lock/,
  );
  assert.equal(exhaustedAttempts, 6);
  assert.equal(readFileSync(dest, 'utf8'), 'updated-content');
  assert.equal(existsSync(staged2), true);

  // 3. Non-retryable ENOENT fails immediately on attempt 1 without waiting.
  let nonRetryAttempts = 0;
  assert.throws(
    () => replaceFileAtomic(staged2, dest, 'win32', () => {
      nonRetryAttempts++;
      throw Object.assign(new Error('missing file'), { code: 'ENOENT' });
    }),
    /missing file/,
  );
  assert.equal(nonRetryAttempts, 1);

  // 4. POSIX never retries EPERM.
  let posixAttempts = 0;
  assert.throws(
    () => replaceFileAtomic(staged2, dest, 'linux', () => {
      posixAttempts++;
      throw Object.assign(new Error('posix eperm'), { code: 'EPERM' });
    }),
    /posix eperm/,
  );
  assert.equal(posixAttempts, 1);
});
