import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const publicDir = fileURLToPath(new URL('../../src/webui/public/', import.meta.url));

function scripts(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? scripts(path) : entry.name.endsWith('.js') ? [path] : [];
  });
}

test('every browser script of the management page parses', () => {
  const files = scripts(publicDir);
  assert.ok(files.length > 5);
  for (const file of files) {
    try { execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' }); }
    catch (error: any) { assert.fail(`${file}\n${error.stderr}`); }
  }
});

test('importing the Apps entry leaves dialog code out of the initial module graph', () => {
  const entry = new URL('../../src/webui/public/pages/apps.js', import.meta.url);
  const loaded = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      console.log(url);
      return next(url, context);
    } });
    await import(${JSON.stringify(entry.href)});
  `], { encoding: 'utf8' });
  assert.match(loaded, /pages\/apps\.js/);
  assert.doesNotMatch(loaded, /pages\/apps\/(?:instance-form|schema|account-fields|delete|permissions|view|text-detail)\.js/);
  assert.doesNotMatch(loaded, /\/(?:bot-checks|account-qr|uqr)\.js/);
});
