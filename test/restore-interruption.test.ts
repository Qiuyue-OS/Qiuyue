import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBackup, inspectBackup, restoreBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { serveControl } from '../src/control.js';
import { readPersonaCard } from '../src/persona-card-container.js';
import { DATABASE_LEASE_SUFFIX, Store } from '../src/store.js';
import { databaseGuard, lockDatabase, RESTORE_GUARD_SUFFIX, RESTORE_LOCK_SUFFIX, RestoreUnavailable } from '../src/store/database-lock.js';
import { LifeReader } from '../src/webui/reader.js';
import { WebUi } from '../src/webui/server.js';
import { deferred } from './helpers.js';

function fixture(t: TestContext, moved: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'restore-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source'), dest = join(root, 'destination');
  const example = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  const database = moved ? 'other/next.sqlite' : example.database;
  function profile(dir: string, db: string, name: string) {
    const file = join(dir, 'config.json');
    mkdirSync(join(dir, 'data/apps/demo'), { recursive: true });
    mkdirSync(join(dir, 'data/drawings'));
    writeFileSync(file, JSON.stringify({ ...example, database: db, identity: { name }, systemPolicyFile: 'policy.md' }));
    writeFileSync(join(dir, 'policy.md'), name + ' policy');
    writeFileSync(join(dir, 'persona.md'), name + ' persona');
    writeFileSync(join(dir, 'data/apps/demo/state.txt'), name + ' app');
    writeFileSync(join(dir, 'data/drawings/work.png'), name + ' drawing');
    const store = new Store(join(dir, db));
    store.setSetting('paused', name === 'Incoming');
    store.setSetting('generation', name);
    store.close();
    return file;
  }
  const sourceConfig = profile(source, database, 'Incoming');
  const snapshot = createBackup(sourceConfig, loadConfig(sourceConfig)).backupDir;
  const config = profile(dest, example.database, 'Previous');
  const current = join(dest, example.database), target = join(dest, database);
  if (moved) {
    const other = new Store(target);
    other.setSetting('generation', 'Other target');
    other.close();
  }
  const paths = moved ? [target, current] : [target];
  const files = {
    sidecar: target + '-wal', database: target, config, persona: join(dest, 'persona.md'),
    drawings: join(dest, 'data/drawings/work.png'), apps: join(dest, 'data/apps/demo/state.txt'),
  };
  return { root, dest, config, current, target, paths, snapshot, files, profile };
}

type Fixture = ReturnType<typeof fixture>;

async function webui(config: string) {
  const app = new WebUi(config, 'test', WebUi.paths(config), { managed: true, desktop: true });
  const server = await app.listen('127.0.0.1', 0);
  const port = (server.address() as AddressInfo).port;
  return {
    app,
    async request(path: string, body?: object) {
      const response = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
        headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(10000),
      });
      const result = response.headers.get('content-type') === 'image/png'
        ? readPersonaCard(Buffer.from(await response.arrayBuffer())).card
        : await response.json();
      return { status: response.status, body: result };
    },
    async [Symbol.asyncDispose]() {
      await app.closeAsync();
      server.closeAllConnections();
      server.close();
    },
  };
}

function interruptRestore({ snapshot, config, target }: Pick<Fixture, 'snapshot' | 'config' | 'target'>, file: string, fault: 'EIO' | 'SIGKILL') {
  const child = spawn(process.execPath, [
    '--import', import.meta.resolve('tsx'), fileURLToPath(new URL('./fixtures/restore-interruption.ts', import.meta.url)),
    JSON.stringify({ snapshot, config, target, file, fault }),
  ], { stdio: ['pipe', 'pipe', 'inherit'], timeout: 30000, killSignal: 'SIGKILL' });
  const exited = once(child, 'exit');
  return {
    child, exited,
    async ready() {
      const ready = await Promise.race([once(child.stdout, 'data'), exited]);
      assert.equal(String(ready[0]), fault === 'SIGKILL' ? 'publishing' : 'unwound');
    },
    async [Symbol.asyncDispose]() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    },
  };
}

function assertExclusiveAvailable(file: string, available: boolean) {
  const db = new DatabaseSync(file);
  try {
    if (available) db.exec('BEGIN EXCLUSIVE; ROLLBACK');
    else assert.throws(() => db.exec('BEGIN EXCLUSIVE'), /locked/);
  } finally { db.close(); }
}

async function assertMaintenance(ui: Awaited<ReturnType<typeof webui>>, data: Fixture, active: boolean) {
  for (const path of data.paths) {
    assert.throws(() => new Store(path), RestoreUnavailable);
    const reader = new LifeReader(path);
    assert.throws(() => reader.paused(), RestoreUnavailable);
    assert.throws(() => reader.lifeSnapshot(), RestoreUnavailable);
    assert.throws(() => reader.forgetRevision(), RestoreUnavailable);
    assertExclusiveAvailable(path + RESTORE_GUARD_SUFFIX, !active);
  }
  assertExclusiveAvailable(data.target + DATABASE_LEASE_SUFFIX, !active);
  assert.throws(() => restoreBackup(data.snapshot, data.config, { dryRun: true }), /already in progress/);
  assert.throws(() => restoreBackup(data.snapshot, data.config), /already in progress/);
  for (const route of ['overview', 'life', 'persona', 'config', 'tasks', 'apps/local/local-chat/media/example.png']) {
    const { status, body } = await ui.request(route);
    assert.equal(status, 503, route);
    assert.equal(body.maintenance, true);
    assert.match(body.error, /restore.*interrupted/i);
    assert.doesNotMatch(JSON.stringify(body), /Incoming|Previous|Other target/);
  }
  const bundle = await ui.request('diagnostics/bundle');
  assert.equal(bundle.status, 200);
  assert.equal(bundle.body.maintenance, true);
  assert.equal(bundle.body.daemon.running, null);
  assert.doesNotMatch(JSON.stringify(bundle.body), /Incoming|Previous|Other target|restore-guard-/);
  assert.equal((await ui.request('desktop/shutdown', {})).status, 200);
}

function verifySafety(data: Fixture) {
  const markers = data.paths.map(path => JSON.parse(readFileSync(path + RESTORE_LOCK_SUFFIX, 'utf8')));
  for (const marker of markers) {
    assert.deepEqual(marker, markers[0]);
    assert.equal(marker.operation, 'restore');
    assert.equal(marker.phase, 'publishing');
    assert.ok(marker.restoreId);
    assert.deepEqual(marker.databases, data.paths);
  }
  const safety = markers[0].safetyBackupDir;
  assert.ok(inspectBackup(safety).integrityOk);
  if (data.paths.length > 1) {
    const other = new DatabaseSync(join(safety, 'target-database/next.sqlite'), { readOnly: true });
    try { assert.equal(other.prepare("SELECT value FROM settings WHERE key='generation'").get()?.value, '"Other target"'); }
    finally { other.close(); }
  }
  const copy = join(data.root, 'recovery');
  const recovered = restoreBackup(safety, join(copy, 'config.json'));
  const store = new Store(recovered.targetDatabase);
  try { assert.equal(store.setting('generation'), 'Previous'); }
  finally { store.close(); }
  assert.equal(loadConfig(recovered.configPath).identity?.name, 'Previous');
  assert.equal(readFileSync(join(copy, 'policy.md'), 'utf8'), 'Previous policy');
  assert.equal(readFileSync(join(copy, 'persona.md'), 'utf8'), 'Previous persona');
  assert.equal(readFileSync(join(copy, 'data/apps/demo/state.txt'), 'utf8'), 'Previous app');
  assert.equal(readFileSync(join(copy, 'data/drawings/work.png'), 'utf8'), 'Previous drawing');
}

for (const moved of [false, true]) {
  const label = moved ? 'different paths' : 'same path';
  for (const phase of ['sidecar', 'database', 'config', 'persona', 'drawings', 'apps'] as const) {
    for (const fault of ['EIO', 'SIGKILL'] as const) {
      test(`${label}: ${fault} during ${phase} keeps both readers and writers out and preserves a usable backup`, async t => {
        const data = fixture(t, moved);
        await using ui = await webui(data.config);
        const { target } = data;
        await using faulted = interruptRestore(data, data.files[phase], fault);
        const { child, exited } = faulted;
        await faulted.ready();
        if (phase === 'database') {
          const db = new DatabaseSync(target, { readOnly: true });
          try { assert.equal(db.prepare("SELECT value FROM settings WHERE key='generation'").get()?.value, '"Incoming"'); }
          finally { db.close(); }
          assert.equal(readFileSync(data.files.persona, 'utf8'), 'Previous persona');
        }
        if (fault === 'SIGKILL') {
          await assertMaintenance(ui, data, true);
          assert.ok(child.kill('SIGKILL'));
          assert.equal((await exited)[1], 'SIGKILL');
        }
        await assertMaintenance(ui, data, false);
        verifySafety(data);
        if (fault === 'EIO') {
          child.stdin.end();
          assert.equal((await exited)[0], 0);
        }
      });
    }
  }

  test(`${label}: preview checks every lock and guard before either database, never writes the target`, t => {
    const { config, snapshot, paths, dest } = fixture(t, moved);
    const state = () => readdirSync(dest, { recursive: true }).map(name => {
      const file = join(dest, String(name)), stat = statSync(file, { bigint: true });
      return [name, stat.ino, stat.mtimeNs, stat.size];
    });
    const prepare = DatabaseSync.prototype.prepare;
    const reads: string[] = [];
    t.mock.method(DatabaseSync.prototype, 'prepare', function (this: DatabaseSync, sql: string) {
      reads.push(this.location()!);
      return prepare.call(this, sql);
    });
    const refuse = (reason = /already in progress/) => {
      const before = state();
      assert.throws(() => restoreBackup(snapshot, config, { dryRun: true }), reason);
      assert.deepEqual(reads, []);
      assert.deepEqual(state(), before);
    };
    for (const db of paths) {
      for (const operation of ['open', 'acquire lease', 'restore']) {
        const lock = db + RESTORE_LOCK_SUFFIX;
        writeFileSync(lock, JSON.stringify({ operation, phase: operation === 'restore' ? 'publishing' : undefined }));
        try { refuse(); } finally { rmSync(lock); }
      }
      const lease = new DatabaseSync(db + DATABASE_LEASE_SUFFIX);
      try {
        lease.exec('BEGIN EXCLUSIVE');
        refuse(/Stop the daemon/);
      } finally { lease.close(); }
      using guard = databaseGuard(db, 'restore');
      refuse();
      assert.throws(() => restoreBackup(snapshot, config), RestoreUnavailable);
      assert.throws(() => new LifeReader(db).counts(), RestoreUnavailable);
    }
    const before = state();
    assert.equal(restoreBackup(snapshot, config, { dryRun: true }).dryRun, true);
    for (const path of paths) assert.ok(reads.includes(path));
    assert.deepEqual(state(), before);
  });

  test(`${label}: preflight and verified document rollback release locks, success preserves guard inodes`, t => {
    const data = fixture(t, moved);
    const { snapshot, config, target, paths, dest } = data;
    const guardIds = () => paths.map(db => statSync(db + RESTORE_GUARD_SUFFIX, { bigint: true }).ino);
    const before = guardIds();
    const checkOpen = () => {
      assert.deepEqual(guardIds(), before);
      for (const db of paths) {
        assert.equal(existsSync(db + RESTORE_LOCK_SUFFIX), false);
        const store = new Store(db);
        try { store.acquireDaemon()(); } finally { store.close(); }
      }
    };
    const sync = fs.fsyncSync;
    t.mock.method(fs, 'fsyncSync', (fd: number) => {
      const id = fs.fstatSync(fd, { bigint: true }).ino;
      if (statSync(data.current + RESTORE_LOCK_SUFFIX, { bigint: true, throwIfNoEntry: false })?.ino === id) {
        throw new Error('marker not durable');
      }
      sync(fd);
    });
    syncBuiltinESMExports();
    try { assert.throws(() => restoreBackup(snapshot, config), /marker not durable/); }
    finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
    assert.equal(readFileSync(join(dest, 'policy.md'), 'utf8'), 'Previous policy');
    checkOpen();
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (to === target) {
        assert.equal(readFileSync(join(dest, 'policy.md'), 'utf8'), 'Incoming policy');
        throw new Error('before swap');
      }
      rename(from, to);
    });
    syncBuiltinESMExports();
    try { assert.throws(() => restoreBackup(snapshot, config), /before swap/); }
    finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
    assert.equal(readFileSync(join(dest, 'policy.md'), 'utf8'), 'Previous policy');
    checkOpen();
    const result = restoreBackup(snapshot, config);
    assert.equal(new LifeReader(target).paused(), true);
    assert.equal(readFileSync(data.files.persona, 'utf8'), 'Incoming persona');
    checkOpen();
    restoreBackup(result.safetyBackupDir!, config);
    assert.equal(new LifeReader(data.current).paused(), false);
    assert.equal(readFileSync(data.files.apps, 'utf8'), 'Previous app');
    checkOpen();
  });

  test(`${label}: open and lease records allow read-only requests, concurrent readers exclude restore across awaits`, async t => {
    const { config, current, snapshot } = fixture(t, moved);
    await using ui = await webui(config);
    for (const operation of ['open', 'acquire lease'] as const) {
      const release = lockDatabase(current, operation);
      try {
        assert.equal(new LifeReader(current).paused(), false);
        for (const route of ['overview', 'life', 'persona', 'tasks']) assert.equal((await ui.request(route)).status, 200);
        for (const route of personaReads) assert.equal((await ui.request(route, {})).status, 200, route);
      } finally { release(); }
    }
    const entered = deferred();
    const finish = deferred();
    t.mock.method(ui.app.managedDaemon!, 'waitForStartup', () => { entered.resolve(); return finish.promise; });
    const request = ui.request('overview');
    try {
      await entered.promise;
      assert.equal((await ui.request('tasks')).status, 200);
      assert.equal(new LifeReader(current).paused(), false);
      assert.equal(restoreBackup(snapshot, config, { dryRun: true }).dryRun, true);
      assert.throws(() => restoreBackup(snapshot, config), RestoreUnavailable);
    } finally { finish.resolve(); }
    assert.equal((await request).status, 200);
    const reader = new LifeReader(current, () => {
      assert.throws(() => restoreBackup(snapshot, config), RestoreUnavailable);
      return {};
    });
    reader.chronicleDays();
    assert.ok(restoreBackup(snapshot, config).restored);
    const result = await ui.request('overview');
    assert.equal(result.status, moved ? 409 : 200);
    if (moved) assert.match(result.body.error, /reopen WebUI/);
  });
}

const personaReads = ['persona/export-pack', 'persona/export-card-png', 'prompt/preview'];

for (const moveAgain of [false, true]) for (const fault of ['SIGKILL', 'EIO'] as const) {
  const path = moveAgain ? 'A -> B -> C' : 'A -> B -> B';
  const stage = fault === 'SIGKILL' ? 'during publication' : 'after EIO';
  test(`${path}: persona exports and prompt preview reject stale and restoring profiles ${stage}`, async t => {
    const data = fixture(t, true);
    const { config, root, dest } = data;
    await using old = await webui(config);
    restoreBackup(data.snapshot, config);
    await using bound = await webui(config);
    const { hash } = (await bound.request('persona')).body;
    assert.ok(hash);
    for (const route of personaReads) {
      const result = await bound.request(route, { hash });
      assert.equal(result.status, 200, route);
      if (route === 'prompt/preview') assert.match(result.body.text, /Incoming persona/);
      else {
        assert.equal(result.body.name, 'Incoming');
        assert.equal(result.body.persona, 'Incoming persona');
      }
    }

    const database = moveAgain ? 'third/C.sqlite' : 'other/next.sqlite';
    const source = data.profile(join(root, 'replacement'), database, 'Replacement');
    const snapshot = createBackup(source, loadConfig(source)).backupDir;
    const target = join(dest, database);
    await using restore = interruptRestore({ snapshot, config, target }, config, fault);
    await restore.ready();
    assert.equal(JSON.parse(readFileSync(config, 'utf8')).identity.name, 'Replacement');
    assert.equal(readFileSync(data.files.persona, 'utf8'), 'Incoming persona');
    await using reopened = await webui(config);
    assert.equal(reopened.app.paths.database, target);
    assertExclusiveAvailable(target + RESTORE_GUARD_SUFFIX, fault === 'EIO');
    for (const [ui, expected] of [[old, 409], [bound, 503], [reopened, 503]] as const) {
      for (const route of [...personaReads, 'config/check', 'pricing/lookup', 'memory/example/retire', 'backups/restore', 'service']) {
        const { status, body } = await ui.request(route, route === 'service' ? { action: 'start' } : { hash });
        assert.equal(status, expected, route);
        assert.equal(body.maintenance, true);
        assert.match(body.error, expected === 409 ? /reopen WebUI/i : /restore.*interrupted/i);
        assert.doesNotMatch(JSON.stringify(body), /Replacement|Incoming|Previous/);
      }
      const diagnostic = await ui.request('diagnostics/bundle');
      assert.equal(diagnostic.status, 200);
      assert.equal(diagnostic.body.maintenance, true);
      assert.equal((await ui.request('desktop/shutdown', {})).status, 200);
    }
  });
}

test('prompt preview holds the profile guard while awaiting daemon contributions', async t => {
  const { current, config, snapshot } = fixture(t, true);
  await using ui = await webui(config);
  const entered = deferred(), finish = deferred();
  const control = await serveControl(ui.app.paths.socket, async ({ args }) => {
    if (args.join(' ') === 'apps prompts') {
      entered.resolve();
      await finish.promise;
    }
    return [];
  }, undefined, { configPath: config, database: current });
  try {
    const preview = ui.request('prompt/preview', {});
    try {
      await Promise.race([entered.promise, preview.then(() => assert.fail('preview finished before the daemon replied'))]);
      assert.equal((await ui.request('persona/export-pack', {})).status, 200);
      assert.throws(() => restoreBackup(snapshot, config), RestoreUnavailable);
    } finally { finish.resolve(); }
    const result = await preview;
    assert.equal(result.status, 200);
    assert.match(result.body.text, /Previous persona/);
    assertExclusiveAvailable(current + RESTORE_GUARD_SUFFIX, true);
  } finally {
    control.closeClients();
    await new Promise<void>(resolve => control.close(() => resolve()));
  }
});

test('replacing either guard, its SQLite companions or the lock via a document or App directory is refused', t => {
  const { snapshot, config, paths, dest } = fixture(t, true);
  const file = join(snapshot, 'config.json');
  const original = JSON.parse(readFileSync(file, 'utf8'));
  for (const path of paths) {
    const relative = path.slice(dest.length + 1);
    for (const suffix of [RESTORE_GUARD_SUFFIX, RESTORE_GUARD_SUFFIX + '-journal', RESTORE_LOCK_SUFFIX, '-wal']) {
      for (const field of ['personaFile', 'appsDataDirectory']) {
        writeFileSync(file, JSON.stringify({ ...original, [field]: relative + suffix }));
        for (const dryRun of [true, false]) {
          assert.throws(() => restoreBackup(snapshot, config, { dryRun }), /conflict|overlap|directory|persona/i);
        }
      }
    }
  }
});

test('post-publication verification rejects silent damage even when the restored SQLite database is intact', t => {
  const data = fixture(t, true);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (to === data.files.apps) writeFileSync(to, 'incoming app'); // Same length as the expected file.
  });
  syncBuiltinESMExports();
  try { assert.throws(() => restoreBackup(data.snapshot, data.config), /failed verification/); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  for (const db of data.paths) assert.throws(() => new Store(db), RestoreUnavailable);
  verifySafety(data);
});

test('when the policy rollback itself fails, the durable records still block both paths', t => {
  const data = fixture(t, true);
  const rename = fs.renameSync;
  let rollback = false;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === data.target) { rollback = true; throw new Error('before swap'); }
    if (rollback && to === join(data.dest, 'policy.md')) throw new Error('rollback failed');
    rename(from, to);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => restoreBackup(data.snapshot, data.config), /rollback failed/); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  for (const db of data.paths) assert.throws(() => new Store(db), RestoreUnavailable);
  verifySafety(data);
});

test('pending drawing cleanup on either side of a move blocks hot, cold and safety snapshots', t => {
  const { paths, current, config, snapshot, dest } = fixture(t, true);
  const cfg = loadConfig(config);
  for (const db of paths) {
    const store = new Store(db);
    store.setSetting('drawingForgetCleanup', [{ id: 'pending' }]);
    const profile = { ...cfg, database: db };
    try { assert.throws(() => createBackup(config, profile, undefined, undefined, store), /drawing forget cleanup/); }
    finally { store.close(); }
    assert.throws(() => createBackup(config, profile), /drawing forget cleanup/);
    for (const dryRun of [true, false]) assert.throws(() => restoreBackup(snapshot, config, { dryRun }), /drawing forget cleanup/);
    assert.ok(!existsSync(join(dest, 'data/backups')));
    assert.equal(existsSync(current + RESTORE_LOCK_SUFFIX), false);
    const repair = new Store(db);
    try { repair.db.exec("DELETE FROM settings WHERE key='drawingForgetCleanup'"); }
    finally { repair.close(); }
  }
});
