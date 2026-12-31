import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const publicDir = fileURLToPath(new URL('../src/webui/public/', import.meta.url));

function scripts(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? scripts(path) : entry.name.endsWith('.js') ? [path] : [];
  });
}

// Most page modules import preact through the browser's import map, so no test imports them;
// one syntax error in any of them leaves the whole management page blank.
test('every browser script of the management page parses', () => {
  const files = scripts(publicDir);
  assert.ok(files.length > 5);
  for (const file of files) {
    try { execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' }); }
    catch (error: any) { assert.fail(`${file}\n${error.stderr}`); }
  }
});

test('Apps page replaces legacy plugins.js and removes raw adapters editor from config.js', () => {
  assert.equal(existsSync(join(publicDir, 'pages/plugins.js')), false, 'legacy pages/plugins.js must be removed');
  assert.equal(existsSync(join(publicDir, 'pages/apps.js')), true, 'pages/apps.js must exist');

  const mainSrc = readFileSync(join(publicDir, 'main.js'), 'utf8');
  const routesSrc = readFileSync(join(publicDir, 'routes.js'), 'utf8');
  assert.match(mainSrc, /from '\.\/routes\.js'/);
  assert.match(routesSrc, /import\s+\{[^}]*\bAppsPage\b[^}]*\}\s+from\s+'\.\/pages\/apps\.js'/);
  assert.doesNotMatch(mainSrc + routesSrc, /pages\/plugins\.js/);
  assert.match(routesSrc, /alias: 'plugins'/, 'legacy #plugins bookmarks must redirect to #apps');

  const appsSrc = [join(publicDir, 'pages/apps.js'), ...scripts(join(publicDir, 'pages/apps'))]
    .map(file => readFileSync(file, 'utf8')).join('\n');
  assert.doesNotMatch(appsSrc, /driver\s*===\s*['"]snowluma['"]/, 'tool permissions must never hardcode driver === snowluma');
  assert.match(appsSrc, /\/api\/apps\/\$\{encodeURIComponent\(instance\.appId\)\}\/catalog/);
  assert.match(appsSrc, /\/api\/apps\/instances/);
  assert.match(appsSrc, /\/api\/apps\/reload/);

  const configSrc = readFileSync(join(publicDir, 'pages/config.js'), 'utf8');
  assert.doesNotMatch(configSrc, /path:\s*['"]adapters['"]/, 'legacy raw adapters JSON editor must be removed from config.js');
  assert.match(configSrc, /path:\s*['"]identity\.name['"]/);
  assert.match(configSrc, /appsDirectory/);
  assert.match(configSrc, /appsDataDirectory/);
  assert.match(configSrc, /appReloadTimeoutMs/);
  assert.doesNotMatch(configSrc, /toc-links/, 'ConfigPage secondary sidebar must not duplicate primary navigation links');
});

test('importing the Apps entry leaves dialog code out of the initial module graph', () => {
  const entry = new URL('../src/webui/public/pages/apps.js', import.meta.url);
  const loaded = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      console.log(url);
      return next(url, context);
    } });
    await import(${JSON.stringify(entry.href)});
  `], { encoding: 'utf8' });
  assert.match(loaded, /pages\/apps\.js/);
  assert.doesNotMatch(loaded, /pages\/apps\/(?:instance-form|schema|account-fields|delete|permissions|view|workspace-file)\.js/);
  assert.doesNotMatch(loaded, /\/(?:bot-checks|account-qr|uqr)\.js/);
});

test('WebUI chrome uses Qiuyue OS brand and decouples resident display name from hardcoded character copy', () => {
  const indexHtml = readFileSync(join(publicDir, 'index.html'), 'utf8');
  assert.match(indexHtml, /<title>Qiuyue OS/);

  const mainSrc = readFileSync(join(publicDir, 'main.js'), 'utf8');
  assert.match(mainSrc, /Qiuyue OS/);
  assert.match(mainSrc, /秋月 OS/);
  assert.match(mainSrc, /DIGITAL LIFE OS/);
  assert.match(mainSrc, /setIdentityName/);

  const feedSrc = readFileSync(join(publicDir, 'feed-model.js'), 'utf8');
  assert.doesNotMatch(feedSrc, /['"]Qiuyue['"]|['"]秋月['"]/);
  assert.match(feedSrc, /export function setIdentityName/);

  const memoriesSrc = readFileSync(join(publicDir, 'pages/memories.js'), 'utf8');
  assert.doesNotMatch(memoriesSrc, /Qiuyue|秋月/);
  assert.match(memoriesSrc, /identityName/);
});

test('Pricing rates input uses deepseek/deepseek-v4.1-flash as the model placeholder', () => {
  const analyticsSrc = readFileSync(join(publicDir, 'pages/analytics.js'), 'utf8');
  assert.match(analyticsSrc, /placeholder="deepseek\/deepseek-v4\.1-flash"/);
  assert.doesNotMatch(analyticsSrc, /anthropic\/claude-sonnet-4-5/);
});
