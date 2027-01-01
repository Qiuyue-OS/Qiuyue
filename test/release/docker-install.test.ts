import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const script = readFileSync(new URL('../../website/install.sh', import.meta.url), 'utf8');
const options = { skip: process.platform === 'win32' };

// Feed the published script through stdin, with Docker replaced by a local CLI fixture.
function install(scenario: string, lang?: string, port = '', action?: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'qiuyue-installer-'));
  try {
    writeFileSync(join(cwd, 'docker'), `#!/bin/sh
echo "$*" >> calls
case "$*" in
  "container inspect "*Labels*)
    case "$SCENARIO" in
      existing) echo 1 ;;
      collision) echo other ;;
      *) exit 1 ;;
    esac ;;
  "container inspect "*StartedAt*) echo current-start ;;
  "container inspect "*Status*) echo created ;;
  "volume inspect "*qiuyue-vault) if [ "$SCENARIO" = foreign-vault ]; then echo other; else echo 1; fi ;;
  "volume inspect "*) if [ "$SCENARIO" = foreign-volume ]; then echo other; else echo 1; fi ;;
  "run "*) if [ "$SCENARIO" = unready-vault ]; then exit 1; fi ;;
  "create "*) echo new-id ;;
  "start new-id") if [ "$SCENARIO" = busy ]; then exit 1; fi ;;
  "port "*) echo "127.0.0.1:\${QIUYUE_PORT:-8848}" ;;
  "logs --since current-start qiuyue")
    case "$SCENARIO" in
      existing) echo 'Sign in with the value of WEBUI_TOKEN.' ;;
      chinese) echo '本次启动的访问令牌：test-token' ;;
      *) echo 'access token: test-token' ;;
    esac ;;
esac
`, { mode: 0o700 });
    writeFileSync(join(cwd, 'calls'), '');
    const result = spawnSync('/bin/sh', lang ? ['-s', '--', lang, ...(action ? [action] : [])] : [], {
      cwd, input: script, encoding: 'utf8', timeout: 5000,
      env: { PATH: `${cwd}:/usr/bin:/bin`, SCENARIO: scenario, QIUYUE_PORT: port },
    });
    assert.ifError(result.error);
    return { ...result, calls: readFileSync(join(cwd, 'calls'), 'utf8') };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test('one command initializes the selected language and starts a loopback-only managed WebUI', options, () => {
  for (const lang of ['zh', 'en']) {
    const { status, stdout, stderr, calls } = lang === 'zh' ? install('chinese', 'zh', '18848') : install('english');
    const port = lang === 'zh' ? 18848 : 8848;
    assert.equal(status, 0, stderr);
    assert.ok(calls.includes('pull ghcr.io/qiuyue-os/qiuyue:latest'));
    assert.ok(calls.includes(`sh ${lang}\n`));
    assert.match(calls, /volume create --label io\.github\.qiuyue-os\.installer=1 qiuyue-vault/);
    assert.match(calls, /run --rm --network none -v qiuyue-data:\/data -v qiuyue-vault:\/run\/qiuyue-vault --entrypoint sh/);
    assert.match(calls, /dist\/docker-init\.js/);
    assert.ok(calls.includes('-v qiuyue-vault:/run/qiuyue-vault:ro -e CREDENTIALS_DIRECTORY=/run/qiuyue-vault'));
    assert.ok(calls.includes(`-p 127.0.0.1:${port}:8848 -v qiuyue-data:/data`));
    // The WebUI is told about the loopback-only publish; the offline vault helper is not.
    const told = calls.split('\n').filter(line => line.includes('QIUYUE_PUBLISHED_ON_LOOPBACK'));
    assert.equal(told.length, 1);
    assert.match(told[0]!, /^create .* -p 127\.0\.0\.1:\d+:8848 .* -e QIUYUE_PUBLISHED_ON_LOOPBACK=1 /);
    assert.match(calls, /webui --config \/data\/config.json --host 0\.0\.0\.0 --managed --auto-start/);
    assert.match(stdout, /test-token/);
    assert.ok(stdout.includes(`http://127.0.0.1:${port} `));
    assert.ok(stdout.includes(`ssh -N -L ${port}:127.0.0.1:${port} user@server`));
  }
});

test('reinstall reuses its own container and leaves unrelated containers and volumes untouched', options, () => {
  const existing = install('existing');
  assert.equal(existing.status, 0, existing.stderr);
  assert.match(existing.stdout, /Sign in with the value of WEBUI_TOKEN/);
  assert.doesNotMatch(existing.calls, /pull |volume |create |run |rm /);
  for (const scenario of ['collision', 'foreign-volume', 'foreign-vault']) {
    const result = install(scenario);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /already in use/);
    assert.doesNotMatch(result.calls, /^(start|run|create|rm|logs) /m);
  }
});

test('invalid port mappings are rejected and a bind conflict releases only the new container', options, () => {
  const invalid = install('english', 'en', '0.0.0.0:80');
  assert.equal(invalid.status, 1);
  assert.equal(invalid.calls, '');
  const busy = install('busy');
  assert.equal(busy.status, 1);
  assert.match(busy.stderr, /QIUYUE_PORT/);
  assert.match(busy.calls, /^rm new-id$/m);
  assert.doesNotMatch(busy.calls, /volume rm|logs /);
});

test('installer requires a stopped, removed container for explicit migration and blocks unready vaults', options, () => {
  const running = install('existing', 'en', '', 'migrate');
  assert.equal(running.status, 1);
  assert.match(running.stderr, /Stop and remove/);
  assert.doesNotMatch(running.calls, /^(start|run|create|rm|logs) /m);
  const offline = install('english', 'en', '', 'migrate');
  assert.equal(offline.status, 0);
  assert.match(offline.calls, /sh en migrate\n/);
  const failed = install('unready-vault');
  assert.equal(failed.status, 1);
  assert.doesNotMatch(failed.calls, /^(start|create|rm|logs) /m);
});

test('older images may reopen an existing legacy profile but cannot start a new or encrypted profile', options, t => {
  const cwd = mkdtempSync(join(tmpdir(), 'qiuyue-installer-legacy-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const init = script.match(/--entrypoint sh "\$image" -ec '([\s\S]+?)' sh "\$@"/)![1]!;
  const command = init.replaceAll('/data/', './data/').replaceAll('/run/qiuyue-vault/', './keys/');
  const attempt = (...args: string[]) => spawnSync('/bin/sh', ['-ec', command, 'sh', 'en', ...args], { cwd, encoding: 'utf8' });
  mkdirSync(join(cwd, 'data'));
  mkdirSync(join(cwd, 'keys'));
  assert.equal(attempt().status, 1);
  writeFileSync(join(cwd, 'data/config.json'), '{}');
  assert.equal(attempt().status, 0);
  assert.equal(attempt('migrate').status, 1);
  writeFileSync(join(cwd, 'data/credentials.vault.json'), '{}');
  assert.equal(attempt().status, 1);
});
