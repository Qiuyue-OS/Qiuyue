import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { h, render } from 'preact';
import { initializeInstallation } from '../src/init.js';
import { WebUi } from '../src/webui/server.js';
import { OnboardingWizard } from '../src/webui/public/onboarding-wizard.js';
import { setLang } from '../src/webui/public/lib.js';

async function until(done: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (done()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for wizard state');
}

async function withWizard(existing: boolean, run: (ui: {
  root: HTMLElement;
  click: (label: string) => Promise<void>;
  personaPath: string;
  calls: string[];
}) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'wizard-'));
  const config = join(dir, 'config.json');
  if (existing) await initializeInstallation({ configPath: config, installLocalChat: false });
  const app = new WebUi(config, 'wizard-test', WebUi.paths(config), { desktop: true });
  const server = await app.listen('127.0.0.1', 0);
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const { document, window } = parseHTML('<html><body><div id="app"></div></body></html>');
  const root = document.getElementById('app')!;
  const calls: string[] = [];
  const request = globalThis.fetch;
  const globals = {
    window, document, location: { hash: '' }, matchMedia: () => ({ matches: false }),
    addEventListener() {}, removeEventListener() {}, EventSource: class { close() {} },
    fetch: async (path: string, options: RequestInit) => {
      if (path === '/api/desktop/updates') return Response.json({});
      assert.ok(path.startsWith('/api/'));
      const res = await request(base + path, {
        ...options, headers: { ...options.headers, Authorization: 'Bearer wizard-test' },
      });
      calls.push([options.method, path, res.status].join(' '));
      return res;
    },
  };
  const original = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const click = async (label: string) => {
    const button = [...root.querySelectorAll('button')].find(btn => btn.textContent?.includes(label));
    assert.ok(button && !button.disabled, 'Expected active button ' + label);
    button.click();
    await delay(0);
  };
  try {
    setLang('en');
    if (existing) {
      render(h(OnboardingWizard, {
        overview: { lang: 'en', onboarding: { configExists: true } },
        refresh: async () => {}, onComplete() {}, onSkip() {},
      }), root);
      await until(() => calls.includes('GET /api/secrets 200') && !root.querySelector('button.preset-tile:disabled'));
      await click('Back');
    } else {
      await import('../src/webui/public/main.js');
      await until(() => !!root.querySelector('#wizard-name'));
    }
    await run({ root, click, calls, personaPath: join(dir, 'persona.md') });
  } finally {
    render(null, root);
    await app.closeAsync();
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    for (const key of Object.keys(globals)) {
      if (original[key]) Object.defineProperty(globalThis, key, original[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test('overview refresh keeps the selected wizard language through first initialization', () =>
  withWizard(false, async ({ root, click, calls, personaPath }) => {
    await click('简体中文');
    await until(() => root.textContent!.includes('欢迎来到秋月 OS'));
    // Visibility changes and the five-second timer share the same refresh path.
    await delay(150);
    document.dispatchEvent(new window.Event('visibilitychange'));
    await until(() => calls.filter(c => c === 'GET /api/overview 200').length >= 2);
    await delay(20);
    assert.match(root.textContent!, /欢迎来到秋月 OS/);
    await click('自定义人设');
    const input = root.querySelector('textarea')!;
    input.value = '我的人设';
    input.dispatchEvent(new window.Event('input'));
    await delay(0);
    await click('下一步');
    await until(() => !!root.querySelector('.preset-tile'));
    assert.equal(readFileSync(personaPath, 'utf8'), '我的人设\n');
  }));

test('a persona conflict stays a conflict on retry until the operator explicitly reloads', () =>
  withWizard(true, async ({ root, click, calls, personaPath }) => {
    await click('custom persona');
    await until(() => !!root.querySelector('textarea'));
    const input = root.querySelector('textarea')!;
    input.value = 'Local draft';
    input.dispatchEvent(new window.Event('input'));
    await delay(0);
    writeFileSync(personaPath, 'External edit\n');
    for (let attempt = 1; attempt <= 2; attempt++) {
      await click('Continue');
      await until(() => calls.filter(c => c.startsWith('PUT /api/persona ')).length === attempt);
      await until(() => !!root.querySelector('.error') || !!root.querySelector('.preset-tile'));
      assert.equal(readFileSync(personaPath, 'utf8'), 'External edit\n');
      assert.equal(root.querySelector('textarea')?.value, 'Local draft');
    }
    await click('Reload persona');
    await until(() => root.querySelector('textarea')?.value === 'External edit\n');
    input.value = 'Reviewed edit';
    input.dispatchEvent(new window.Event('input'));
    await delay(0);
    await click('Continue');
    await until(() => !!root.querySelector('.preset-tile'));
    assert.equal(readFileSync(personaPath, 'utf8'), 'Reviewed edit\n');
  }));
