import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../../src/config.js';
import { runCli } from '../../src/cli.js';
import { ensureLocalChatSetup, initializeInstallation, summarizeLocalChatInstances, type LocalChatInstallFn } from '../../src/init.js';
import { WebUi } from '../../src/webui/server.js';
import { ConflictError } from '../../src/webui/files.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../');

function makeTempDir(prefix = 'qiuyue-init-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function installFakeLocalChat(appsDir: string): void {
  const dest = join(appsDir, 'local-chat');
  mkdirSync(dest, { recursive: true });
  copyFileSync(join(REPO_ROOT, 'packages/local-chat/app.json'), join(dest, 'app.json'));
  copyFileSync(join(REPO_ROOT, 'packages/local-chat/catalog.json'), join(dest, 'catalog.json'));
  // ADR-0020: neither init nor WebUI may ever execute external app code.
  writeFileSync(join(dest, 'index.mjs'), 'throw new Error("ADR-0020: local-chat code must not be executed during init");\n');
}

const fakeInstaller = (calls: string[]): LocalChatInstallFn => async (source, { appsDir }) => {
  calls.push(source);
  installFakeLocalChat(appsDir);
};

async function captureCli(argv: string[]): Promise<string> {
  const lines: string[] = [];
  await runCli(argv, { log: text => lines.push(text) });
  return lines.join('\n');
}

test('initializeInstallation creates starter files with 0600 credentials and enables local-chat by default', async () => {
  const dir = makeTempDir();
  const configPath = join(dir, 'config.json');
  const calls: string[] = [];
  try {
    const result = await initializeInstallation({
      configPath,
      installApp: fakeInstaller(calls),
    });
    assert.deepEqual(calls, ['local-chat']);
    assert.equal(result.lang, 'en');
    assert.equal(result.modelConfigured, false);
    assert.equal(result.credentialsPreserved, false);
    assert.deepEqual(result.localChat, {
      requested: true,
      installed: true,
      installedNow: true,
      configured: true,
      enabled: true,
      instanceId: 'local_main',
    });
    assert.equal(existsSync(result.configPath), true);
    assert.equal(existsSync(result.personaPath), true);
    assert.equal(existsSync(result.credentialsPath), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(result.credentialsPath).mode & 0o777, 0o600);
    }

    const raw = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(raw.uiLanguage, 'en');
    assert.ok(!Object.hasOwn(raw, 'timeZone'), 'a new installation follows the system time zone');
    assert.deepEqual(raw.life, { allowFiction: true, freeTime: { enabled: true, perDay: 8 } });
    assert.equal(raw.identity.name, 'Qiuyue');
    assert.deepEqual(raw.apps.local_main, {
      app: 'local-chat',
      enabled: true,
      accountId: 'default',
      tools: { allow: '*', deny: [] },
    });
    assert.equal(readFileSync(result.personaPath, 'utf8'), readFileSync(join(REPO_ROOT, 'persona.example.md'), 'utf8'));
    assert.ok(result.nextSteps.some(step => step.includes('MODEL_API_KEY')));

    // Fresh config passes schema/manifest loading without needing real API keys.
    const loaded = loadConfig(configPath);
    assert.equal(loaded.apps.local_main?.enabled, true);
    assert.equal(loaded.life.enabled, true);
    assert.equal(loaded.life.allowFiction, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('initializeInstallation supports zh defaults, custom flags, and --no-local-chat', async () => {
  const dirZh = makeTempDir();
  const dirCustom = makeTempDir();
  const calls: string[] = [];
  try {
    const zhRes = await initializeInstallation({
      configPath: join(dirZh, 'config.json'),
      lang: 'zh',
      installLocalChat: false,
      installApp: fakeInstaller(calls),
    });
    assert.deepEqual(calls, []);
    assert.equal(zhRes.localChat.requested, false);
    assert.equal(zhRes.localChat.configured, false);
    const zhRaw = JSON.parse(readFileSync(zhRes.configPath, 'utf8'));
    assert.equal(zhRaw.uiLanguage, 'zh');
    assert.equal(zhRaw.identity.name, '秋月');
    assert.equal(zhRaw.apps.local_main, undefined);
    assert.equal(readFileSync(zhRes.personaPath, 'utf8'), readFileSync(join(REPO_ROOT, 'persona.example.zh.md'), 'utf8'));
    assert.ok(zhRes.nextSteps.some(step => step.includes('模型与凭据')));

    const customRes = await initializeInstallation({
      configPath: join(dirCustom, 'config.json'),
      lang: 'zh',
      name: '小满',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      installLocalChat: false,
    });
    assert.equal(customRes.modelConfigured, true);
    const customRaw = JSON.parse(readFileSync(customRes.configPath, 'utf8'));
    assert.equal(customRaw.identity.name, '小满');
    assert.equal(customRaw.model.provider, 'anthropic');
    assert.equal(customRaw.model.id, 'claude-sonnet-4-5');
  } finally {
    rmSync(dirZh, { recursive: true, force: true });
    rmSync(dirCustom, { recursive: true, force: true });
  }
});

test('initializeInstallation is idempotent by default and always preserves existing credentials even with --force', async () => {
  const dir = makeTempDir();
  const configPath = join(dir, 'config.json');
  const calls: string[] = [];
  try {
    const first = await initializeInstallation({ configPath, installApp: fakeInstaller(calls) });
    assert.equal(calls.length, 1);

    const secretPayload = JSON.stringify({ version: 1, credentials: { MODEL_API_KEY: 'sk-keep-me' }, changes: [] }, null, 2) + '\n';
    writeFileSync(first.credentialsPath, secretPayload, { mode: 0o600 });
    writeFileSync(first.personaPath, '# Custom persona\nKeep this.\n');

    const raw = JSON.parse(readFileSync(configPath, 'utf8'));
    raw.identity.name = 'Custom Resident';
    writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n');

    // Second run skips everything and does not reinstall already-installed local-chat.
    const second = await initializeInstallation({ configPath, installApp: fakeInstaller(calls) });
    assert.equal(calls.length, 1);
    assert.deepEqual(second.created, []);
    assert.deepEqual(second.overwritten, []);
    assert.equal(second.credentialsPreserved, true);
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).identity.name, 'Custom Resident');
    assert.equal(readFileSync(first.personaPath, 'utf8'), '# Custom persona\nKeep this.\n');
    assert.equal(readFileSync(first.credentialsPath, 'utf8'), secretPayload);

    // Force overwrites config & persona, but NEVER overwrites credentials.json.
    const forced = await initializeInstallation({ configPath, lang: 'en', name: 'Reset', force: true, installApp: fakeInstaller(calls) });
    assert.equal(forced.credentialsPreserved, true);
    assert.ok(forced.overwritten.includes(configPath));
    assert.ok(forced.overwritten.includes(first.personaPath));
    assert.ok(forced.skipped.includes(first.credentialsPath));
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).identity.name, 'Reset');
    assert.equal(readFileSync(first.credentialsPath, 'utf8'), secretPayload);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('initializeInstallation leaves no partial config.json when local-chat installation fails', async () => {
  const dir = makeTempDir();
  const configPath = join(dir, 'config.json');
  try {
    await assert.rejects(
      () => initializeInstallation({
        configPath,
        installApp: async () => { throw new Error('disk full'); },
      }),
      /Failed to install local-chat.*--no-local-chat/,
    );
    assert.equal(existsSync(configPath), false);
    assert.equal(existsSync(join(dir, 'persona.md')), false);
    assert.equal(existsSync(join(dir, 'credentials.json')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const operation of ['init', 'enable', 'already enabled'] as const) {
  test(`${operation} preserves a configuration written while local-chat is being installed`, async t => {
    const dir = makeTempDir();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const configPath = join(dir, 'config.json');
    if (operation !== 'init') await initializeInstallation({ configPath, installLocalChat: false });
    if (operation === 'already enabled') {
      const raw = JSON.parse(readFileSync(configPath, 'utf8'));
      raw.apps.local_main = { app: 'local-chat', enabled: true, accountId: 'default' };
      writeFileSync(configPath, JSON.stringify(raw));
    }
    const edited = JSON.parse(readFileSync(join(REPO_ROOT, 'config.example.json'), 'utf8'));
    edited.identity.name = 'Concurrent edit';
    const text = JSON.stringify(edited);
    const installApp: LocalChatInstallFn = async (_, { appsDir }) => {
      installFakeLocalChat(appsDir);
      writeFileSync(configPath, text);
    };
    const setup = operation === 'init' ? initializeInstallation : ensureLocalChatSetup;
    await assert.rejects(setup({ configPath, installApp }), ConflictError);
    assert.equal(readFileSync(configPath, 'utf8'), text);
  });
}

test('ensureLocalChatSetup installs, adds, re-enables, and stays idempotent', async () => {
  const dir = makeTempDir();
  const configPath = join(dir, 'config.json');
  const calls: string[] = [];
  try {
    await initializeInstallation({ configPath, installLocalChat: false });

    const added = await ensureLocalChatSetup({ configPath, installApp: fakeInstaller(calls) });
    assert.deepEqual(calls, ['local-chat']);
    assert.equal(added.installed, true);
    assert.equal(added.installedNow, true);
    assert.equal(added.changed, true);
    assert.equal(added.instanceId, 'local_main');

    const noop = await ensureLocalChatSetup({ configPath, installApp: fakeInstaller(calls) });
    assert.equal(calls.length, 1);
    assert.equal(noop.changed, false);
    assert.equal(noop.instanceId, 'local_main');

    // Disable it, then re-enable via ensureLocalChatSetup.
    const raw = JSON.parse(readFileSync(configPath, 'utf8'));
    raw.apps.local_main.enabled = false;
    writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n');

    const reenabled = await ensureLocalChatSetup({ configPath, installApp: fakeInstaller(calls) });
    assert.equal(reenabled.changed, true);
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).apps.local_main.enabled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('summarizeLocalChatInstances enforces multi-instance ID rules and ensureLocalChatSetup replaces boolean shorthand cleanly', async () => {
  const summary = summarizeLocalChatInstances({
    'local-chat': true,
    'local-bad': { app: 'local-chat', enabled: true, accountId: 'a' },
    all: { app: 'local-chat', enabled: true, accountId: 'b' },
    local__dup: { app: 'local-chat', enabled: true, accountId: 'c' },
    a123456789012345678901234: { app: 'local-chat', enabled: true, accountId: 'd' },
    local_ok: { app: 'local-chat', enabled: true, accountId: 'e' },
  });
  assert.deepEqual(summary.map(item => item.instanceId), ['local_ok']);

  const dir = makeTempDir();
  const configPath = join(dir, 'config.json');
  const calls: string[] = [];
  try {
    await initializeInstallation({ configPath, installLocalChat: false });
    const raw = JSON.parse(readFileSync(configPath, 'utf8'));
    raw.apps['local-chat'] = false;
    writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n');

    const fixed = await ensureLocalChatSetup({ configPath, installApp: fakeInstaller(calls) });
    assert.equal(fixed.changed, true);
    assert.equal(fixed.instanceId, 'local_main');

    const saved = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(Object.hasOwn(saved.apps, 'local-chat'), false);
    assert.equal(saved.apps.local_main.app, 'local-chat');
    assert.equal(saved.apps.local_main.enabled, true);
    assert.equal(loadConfig(configPath).apps.local_main?.enabled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI init wires flags, installs real local-chat package, and validate warning includes local-chat', async () => {
  const dir = makeTempDir();
  const configPath = join(dir, 'config.json');
  const realDir = makeTempDir();
  const realConfigPath = join(realDir, 'config.json');
  const prevLog = console.log;
  const prevExitCode = process.exitCode;
  try {
    const help = await captureCli(['help']);
    assert.match(help, /\binit\b/);

    await assert.rejects(() => captureCli(['status', '--no-local-chat', '--config', configPath]), /only available for init/);
    await assert.rejects(() => captureCli(['status', '--lang', 'zh', '--config', configPath]), /only available for init/);
    await assert.rejects(() => captureCli(['init', '--lang', 'fr', '--config', configPath]), /Unsupported --lang/);

    const noChatOut = JSON.parse(await captureCli(['init', '--lang', 'en', '--no-local-chat', '--json', '--config', configPath]));
    assert.equal(noChatOut.localChat.enabled, false);

    // Check validate warning includes local-chat.
    const captured: string[] = [];
    console.log = (text?: unknown) => captured.push(String(text ?? ''));
    await runCli(['validate', '--config', configPath]);
    console.log = prevLog;
    process.exitCode = prevExitCode;
    const validated = JSON.parse(captured.join('\n'));
    assert.ok(validated.warnings.some((w: string) => w.includes('local-chat')));

    // Default init prints a scannable human summary; --json emits structured JSON.
    const humanSummary = await captureCli(['init', '--config', realConfigPath]);
    assert.match(humanSummary, /Qiuyue OS initialized/);
    assert.ok(humanSummary.includes(`vision model in ${realConfigPath} and the API key in ${join(realDir, 'credentials.json')}`));
    assert.match(humanSummary, /another terminal/);
    assert.equal(existsSync(join(realDir, 'apps/local-chat/index.mjs')), true);
    assert.equal(existsSync(join(realDir, 'apps/local-chat/app.json')), true);
    assert.equal(loadConfig(realConfigPath).apps.local_main?.enabled, true);

    const realOut = JSON.parse(await captureCli(['init', '--json', '--config', realConfigPath]));
    assert.equal(realOut.localChat.installed, true);
    assert.equal(realOut.localChat.enabled, true);
  } finally {
    console.log = prevLog;
    process.exitCode = prevExitCode;
    rmSync(dir, { recursive: true, force: true });
    rmSync(realDir, { recursive: true, force: true });
  }
});

test('WebUI onboarding overview and setup endpoints enforce auth/CSRF and avoid secret leaks', async () => {
  const dir = makeTempDir();
  const configPath = join(dir, 'config.json');
  const token = 'onboarding-test-token-123456';
  const app = new WebUi(configPath, token, WebUi.paths(configPath));
  const server = await app.listen('127.0.0.1', 0);
  const port = (server.address() as AddressInfo).port;
  const call = async (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.method && init.method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
      body: init.body === undefined ? (init.method && init.method !== 'GET' ? '{}' : undefined) : JSON.stringify(init.body),
    });
    const text = await res.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch { /* plain text */ }
    return { status: res.status, body, text };
  };
  try {
    // 1. Before init: overview still loads and reports onboarding incomplete.
    const before = await call('/api/overview');
    assert.equal(before.status, 200);
    assert.equal(before.body.onboarding.configExists, false);
    assert.equal(before.body.onboarding.ready, false);
    assert.equal(before.body.onboarding.hasEnabledLocalChat, false);

    // 2. Auth / Origin / Content-Type guards on POST /api/onboarding/init.
    assert.equal((await call('/api/onboarding/init', { method: 'POST', body: { lang: 'zh' }, headers: { Authorization: '' } })).status, 401);
    assert.equal((await call('/api/onboarding/init', { method: 'POST', body: { lang: 'zh' }, headers: { Origin: 'http://evil.example' } })).status, 403);
    assert.equal((await call('/api/onboarding/init', { method: 'POST', body: { lang: 'zh' }, headers: { 'Content-Type': 'text/plain' } })).status, 415);

    // 3. Local-chat setup before init returns 409.
    assert.equal((await call('/api/onboarding/local-chat', { method: 'POST' })).status, 409);

    // 4. Pre-place synthetic local-chat (with ADR-0020 throw trap) so init skips bundling and must not execute it.
    installFakeLocalChat(join(dir, 'apps'));
    const inited = await call('/api/onboarding/init', { method: 'POST', body: { lang: 'zh', installLocalChat: false } });
    assert.equal(inited.status, 200);
    assert.equal(inited.body.lang, 'zh');
    assert.equal(inited.body.localChat.configured, false);

    // 5. Re-calling /api/onboarding/init refuses with 409.
    assert.equal((await call('/api/onboarding/init', { method: 'POST', body: { lang: 'en' } })).status, 409);

    // 6. Write a real API key into credentials.json and verify overview never leaks it.
    writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ version: 1, credentials: { MODEL_API_KEY: 'sk-super-secret-xyz' }, changes: [] }), { mode: 0o600 });

    // 7. Enable local-chat via /api/onboarding/local-chat.
    const version = (await call('/api/overview')).body.config.hash;
    assert.equal(version, (await call('/api/config')).body.hash);
    writeFileSync(configPath, readFileSync(configPath, 'utf8') + '\n');
    const stale = await call('/api/onboarding/local-chat', { method: 'POST', body: { hash: version } });
    assert.equal(stale.status, 409);
    assert.equal(loadConfig(configPath).apps.local_main, undefined);
    const hash = (await call('/api/overview')).body.config.hash;
    const enabled = await call('/api/onboarding/local-chat', { method: 'POST', body: { hash } });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.body.changed, true);
    assert.equal(enabled.body.instanceId, 'local_main');

    const after = await call('/api/overview');
    assert.equal(after.status, 200);
    assert.equal(after.body.lang, 'zh');
    assert.equal(after.body.onboarding.configExists, true);
    assert.equal(after.body.onboarding.configValid, true);
    assert.equal(after.body.onboarding.modelKeySet, true);
    assert.equal(after.body.onboarding.modelConfigured, false);
    assert.equal(after.body.onboarding.hasEnabledLocalChat, true);
    assert.equal(after.body.onboarding.localChatInstances[0].instanceId, 'local_main');
    assert.ok(!after.text.includes('sk-super-secret-xyz'));
  } finally {
    app.close();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
