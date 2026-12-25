import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { h, render } from 'preact';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { initializeInstallation } from '../src/init.js';
import type { ModelConfig } from '../src/model-config.js';
import { catalogVisionProviders, PREFERRED_DEFAULT_MODELS } from '../src/webui/providers.js';
import { WebUi } from '../src/webui/server.js';
import { OnboardingWizard } from '../src/webui/public/onboarding-wizard.js';
import { openStarterChat, shouldOpenSetup } from '../src/webui/public/setup-flow.js';
import { BOOTSTRAP_BUILTIN_PROVIDERS } from '../src/webui/public/setup-models.js';
import { setLang } from '../src/webui/public/lib.js';

async function until(done: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (done()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for wizard state');
}

async function fill(selector: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(selector)!;
  input.value = value;
  input.dispatchEvent(new window.Event('input'));
  await delay(0);
}

async function withWizard(existing: boolean | ModelConfig, run: (ui: {
  root: HTMLElement;
  click: (label: string) => Promise<void>;
  configPath: string;
  personaPath: string;
  calls: string[];
}) => Promise<void>, flow: {
  step?: number;
  lang?: 'zh' | 'en';
  starterKey?: boolean;
  refresh?: () => Promise<unknown>;
  onComplete?: () => void;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wizard-'));
  const config = join(dir, 'config.json');
  if (existing) await initializeInstallation({ configPath: config, lang: flow.lang ?? 'en', installLocalChat: false });
  if (flow.starterKey) writeFileSync(join(dir, 'credentials.json'), JSON.stringify({
    version: 1, credentials: { MODEL_API_KEY: 'already-configured' }, changes: [],
  }));
  if (typeof existing === 'object') {
    const raw = JSON.parse(readFileSync(config, 'utf8'));
    writeFileSync(config, JSON.stringify({ ...raw, model: existing }));
  }
  const app = new WebUi(config, 'wizard-test', WebUi.paths(config), { desktop: true });
  const server = await app.listen('127.0.0.1', 0);
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const { document, window } = parseHTML('<html><body><div id="app"></div></body></html>');
  const root = document.getElementById('app')!;
  const calls: string[] = [];
  const request = globalThis.fetch;
  const session = new Map<string, string>();
  if (flow.step) session.set('qiuyue_wizard_step', String(flow.step));
  const globals = {
    sessionStorage: {
      getItem(key: string) { return session.get(key) ?? null; },
      setItem(key: string, value: string) { session.set(key, value); },
      removeItem(key: string) { session.delete(key); },
    },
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
  const externalOllamaKey = process.env.OLLAMA_API_KEY;
  const click = async (label: string) => {
    const button = [...root.querySelectorAll('button')].find(btn => btn.textContent?.includes(label));
    assert.ok(button && !button.disabled, 'Expected active button ' + label);
    button.click();
    await delay(0);
  };
  try {
    delete process.env.OLLAMA_API_KEY;
    setLang('en');
    if (existing) {
      render(h(OnboardingWizard, {
        overview: { lang: flow.lang ?? 'en', onboarding: { configExists: true } },
        refresh: flow.refresh ?? (async () => {}), onComplete: flow.onComplete ?? (() => {}), onSkip() {},
      }), root);
      await until(() => calls.includes('GET /api/secrets 200') && !root.querySelector('button.preset-tile:disabled'));
    } else {
      await import('../src/webui/public/main.js');
      await until(() => !!root.querySelector('#wizard-name'));
    }
    await run({ root, click, calls, configPath: config, personaPath: join(dir, 'persona.md') });
  } finally {
    if (externalOllamaKey !== undefined) process.env.OLLAMA_API_KEY = externalOllamaKey;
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
    await click('Ollama');
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-api-key')!.value, 'ollama');
    // Chinese locale puts domestic vision providers first in the featured preset grid.
    const zhTiles = [...root.querySelectorAll('.preset-tile strong')].map(el => el.textContent);
    assert.equal(zhTiles[0], '智谱 Z.AI');
    assert.ok(zhTiles.slice(0, 5).includes('通义千问'));
    assert.ok(zhTiles.slice(0, 5).includes('DeepSeek'));
  }));

test('a persona conflict stays a conflict on retry until the operator explicitly reloads', () =>
  withWizard(true, async ({ root, click, calls, personaPath }) => {
    await click('Back');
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

const ollama: ModelConfig = {
  provider: 'ollama-local', api: 'openai-completions', baseUrl: 'http://127.0.0.1:11434/v1',
  id: 'qwen2.5vl:7b', apiKeyEnv: 'OLLAMA_API_KEY', input: ['text', 'image'],
  contextWindow: 128000, maxTokens: 8192,
};

test('switching between Ollama, catalog providers and custom endpoints clears keys and resets provider fields', () =>
  withWizard(ollama, async ({ root, click }) => {
    const forward = globalThis.fetch;
    let lastTest: unknown;
    globalThis.fetch = async (input, init) => {
      if (input !== '/api/test/model') return forward(input, init);
      lastTest = JSON.parse(String(init?.body));
      return Response.json({ text: 'OK' });
    };
    const key = () => root.querySelector<HTMLInputElement>('#wizard-api-key')!;
    for (const [label, model] of [
      ['OpenAI', { provider: 'openai', id: 'gpt-6.1-terra', apiKeyEnv: 'OPENAI_API_KEY' }],
      ['Google Gemini', { provider: 'google', id: 'gemini-helium', apiKeyEnv: 'GEMINI_API_KEY' }],
    ] as const) {
      await click(label);
      await fill('#wizard-api-key', 'unsaved-cloud-key');
      await click('Ollama');
      assert.equal(key().value, 'ollama');
      assert.match(root.textContent!, /OLLAMA_API_KEY/);
      assert.equal(root.querySelector<HTMLInputElement>('#wizard-provider-name')!.value, ollama.provider);
      assert.equal(root.querySelector<HTMLInputElement>('#wizard-base-url')!.value, ollama.baseUrl);
      assert.equal(root.querySelector<HTMLInputElement>('#wizard-model-id')!.value, '');
      await click(label);
      assert.equal(key().value, '');
      assert.ok(root.textContent!.includes(model.apiKeyEnv));
      assert.doesNotMatch(root.textContent!, /OLLAMA_API_KEY/);
      assert.equal(root.querySelector('#wizard-base-url'), null);
      await fill('#wizard-api-key', 'fresh-cloud-key');
      await click('Test connection');
      assert.deepEqual(lastTest, { model, requireVision: true, apiKey: 'fresh-cloud-key' });
    }
    await click('Ollama');
    await click('Custom');
    assert.equal(key().value, '');
    assert.match(root.textContent!, /CUSTOM_API_KEY/);
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-provider-name')!.value, 'custom');
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-base-url')!.value, '');
    await fill('#wizard-api-key', 'custom-provider-key');
    await fill('#wizard-provider-name', 'other-provider');
    assert.equal(key().value, '');
    assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'OTHER_PROVIDER_API_KEY');
  }));

test('the Ollama wizard sends a real image, rejects a text-only model and saves the verified vision model', () =>
  withWizard({
    provider: 'openai', id: 'o3', apiKeyEnv: 'OPENAI_API_KEY', thinkingLevel: 'high',
    baseUrl: 'https://gateway.example/v1', headers: { 'X-Project': 'cloud-only' },
  }, async ({ root, click, calls, configPath }) => {
    const forward = globalThis.fetch;
    const probes: Request[] = [];
    globalThis.fetch = async (input, init) => {
      if (String(input) !== ollama.baseUrl + '/chat/completions') return forward(input, init);
      const request = new Request(input, init);
      probes.push(request);
      const body = await request.clone().json();
      if (body.model === 'text-only') return Response.json({ error: { message: 'images unsupported' } }, { status: 400 });
      const chunk = { choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
    };
    await click('Ollama');
    await fill('#wizard-model-id', 'text-only');
    await click('Test connection');
    await until(() => !!root.querySelector('.error'));
    assert.match(root.querySelector('.error')!.textContent!, /vision.*images unsupported/i);
    await click('Save & continue');
    assert.match(root.textContent!, /last connection\/vision test failed/);
    assert.ok(!calls.some(c => c.startsWith('POST /api/onboarding/model')));
    await fill('#wizard-model-id', ollama.id);
    await click('Save & continue');
    assert.match(root.textContent!, /Test connection.*before saving/);
    assert.ok(!calls.some(c => c.startsWith('POST /api/onboarding/model')));
    await click('Test connection');
    await until(() => root.textContent!.includes('vision image probe verified'));
    assert.equal(probes.length, 2);
    for (const probe of probes) {
      assert.equal(probe.headers.get('authorization'), 'Bearer ollama');
      assert.equal(probe.headers.get('x-project'), null);
      const payload = await probe.json();
      const image = payload.messages.at(-1).content.find((part: { type: string }) => part.type === 'image_url');
      assert.match(image.image_url.url, /^data:image\/png;base64,iVBOR/);
    }
    await click('Save & continue');
    await until(() => root.textContent!.includes('Vision verified'));
    assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).model, ollama);
    await click('Back');
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-api-key')!.placeholder, 'Leave blank to keep existing key');
    await click('Test connection');
    await until(() => probes.length === 3 && root.textContent!.includes('vision image probe verified'));
    assert.equal(probes[2]!.headers.get('authorization'), 'Bearer ollama');
  }));

test('only the saved Ollama provider on the local Ollama port selects the Ollama preset', async () => {
  for (const baseUrl of [ollama.baseUrl, 'http://localhost:11434/v1/']) {
    await withWizard({ ...ollama, baseUrl, id: 'gemma3:12b' }, async ({ root }) => {
      assert.equal(root.querySelector('.preset-tile.is-selected strong')?.textContent, 'Ollama');
      assert.equal(root.querySelector<HTMLInputElement>('#wizard-base-url')!.value, baseUrl);
      assert.equal(root.querySelector<HTMLInputElement>('#wizard-model-id')!.value, 'gemma3:12b');
      assert.match(root.textContent!, /OLLAMA_API_KEY/);
    });
  }
  await withWizard({ ...ollama, apiKeyEnv: 'OPENAI_API_KEY' }, async ({ root, click, calls }) => {
    assert.match(root.textContent!, /OLLAMA_API_KEY/);
    assert.doesNotMatch(root.textContent!, /OPENAI_API_KEY/);
    await click('Test connection');
    assert.match(root.textContent!, /enter your API key first/);
    assert.ok(!calls.some(c => c.startsWith('POST /api/test/model')));
  });
  for (const model of [
    { ...ollama, provider: 'custom-vision' },
    { ...ollama, baseUrl: 'http://localhost.example:11434/v1' },
    { ...ollama, baseUrl: 'http://127.0.0.1:11435/v1' },
  ]) {
    await withWizard(model, async ({ root }) => {
      assert.equal(root.querySelector('.preset-tile.is-selected strong')?.textContent, 'Custom');
    });
  }
});

test('the wizard reveals inline key errors and connection results above the sticky actions', () =>
  withWizard(true, async ({ root, click }) => {
    const revealed: Element[] = [];
    // linkedom does not perform layout. Record which element the wizard asks to reveal.
    const prototype = window.HTMLElement.prototype;
    const scroll = Object.getOwnPropertyDescriptor(prototype, 'scrollIntoView');
    Object.defineProperty(prototype, 'scrollIntoView', {
      configurable: true, value(this: Element) { revealed.push(this); },
    });
    try {
      await click('OpenAI');
      await click('Test connection');
      const input = root.querySelector('#wizard-api-key')!;
      const note = root.querySelector('#wizard-api-key-error')!;
      assert.ok(note && input.getAttribute('aria-describedby')?.split(' ').includes(note.id));
      await until(() => revealed.some(el => el.contains(input) && el.contains(note)));
      const forward = globalThis.fetch;
      globalThis.fetch = async (path, init) => path === '/api/test/model'
        ? Response.json({ text: 'Connected', visionProbed: true }) : forward(path, init);
      await fill('#wizard-api-key', 'temporary');
      await click('Test connection');
      await until(() => revealed.some(el => el.matches('[role="status"]') && el.textContent?.includes('Connected')));
      assert.equal(root.querySelector('#wizard-api-key-error'), null);
      assert.equal(input.getAttribute('aria-describedby'), 'wizard-key-hint');
    } finally {
      if (scroll) Object.defineProperty(prototype, 'scrollIntoView', scroll);
      else Reflect.deleteProperty(prototype, 'scrollIntoView');
    }
  }));

test('wizard loads dynamic pi-ai vision providers, supports extra catalog providers, custom quick-fill, and /models fetch with R02 isolation', async () => {
  await withWizard(true, async ({ root, click }) => {
    await until(() => !!root.querySelector('#wizard-more-provider'));
    // English locale puts international providers first in the featured preset grid.
    const enTiles = [...root.querySelectorAll('.preset-tile strong')].map(el => el.textContent);
    assert.equal(enTiles[0], 'OpenAI');
    assert.ok(enTiles.includes('Anthropic Claude'));
    assert.ok(enTiles.includes('Google Gemini'));

    await click('OpenAI');
    await fill('#wizard-api-key', 'openai-secret');

    // Selecting an extra built-in provider from the catalog clears the previous key and binds its own env var.
    const more = root.querySelector<HTMLSelectElement>('#wizard-more-provider')!;
    const optionValues = [...more.querySelectorAll('option')].map(opt => opt.value);
    assert.ok(optionValues.includes('deepseek'));
    assert.ok(optionValues.includes('zai-coding-cn'));
    assert.ok(optionValues.includes('opencode'));
    assert.ok(optionValues.includes('minimax-cn'));
    assert.ok(!optionValues.includes('azure'));
    assert.ok(!optionValues.includes('google-vertex'));

    const opencodeOption = [...more.querySelectorAll('option')].find(opt => opt.value === 'opencode')!;
    opencodeOption.selected = true;
    more.dispatchEvent(new window.Event('change'));
    await until(() => root.textContent!.includes('OPENCODE_API_KEY'));
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-api-key')!.value, '');

    // Custom preset offers one-click endpoint quick-fill, remote /models fetch using ephemeral key, and text-only error guidance.
    await click('Custom');
    const sfQuickBtn = [...root.querySelectorAll('.wizard-quick-endpoints button')].find(btn => btn.textContent?.trim() === 'SiliconFlow') as HTMLButtonElement | undefined;
    assert.ok(sfQuickBtn, 'Expected SiliconFlow quick-fill button');
    sfQuickBtn.click();
    await delay(0);
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-base-url')!.value, 'https://api.siliconflow.cn/v1');

    const forward = globalThis.fetch;
    let fetchedBody: any;
    globalThis.fetch = async (input, init) => {
      if (input === '/api/providers/models') {
        fetchedBody = JSON.parse(String(init?.body));
        return Response.json({ models: ['vision-model-a', 'vision-model-b'] });
      }
      if (input === '/api/test/model') {
        return Response.json({ error: 'Model does not support image_url inputs' }, { status: 400 });
      }
      return forward(input, init);
    };

    await fill('#wizard-api-key', 'sf-temp-key');
    await fill('#wizard-model-id', 'vision-model-a');
    await click('Fetch models');
    await until(() => root.querySelectorAll('#wizard-remote-models option').length === 2);
    assert.equal(fetchedBody.apiKey, 'sf-temp-key');
    assert.equal(fetchedBody.provider.name, 'siliconflow');
    assert.equal(fetchedBody.provider.baseUrl, 'https://api.siliconflow.cn/v1');
    assert.equal(fetchedBody.provider.apiKeyEnv, 'SILICONFLOW_API_KEY');

    await click('Test connection');
    await until(() => !!root.querySelector('.error'));
    assert.match(root.querySelector('.error')!.textContent!, /text-only.*vision-capable/i);
  });

  // Saved built-in Pi providers outside the featured grid hydrate into the dynamic "More built-in Pi providers" selector.
  await withWizard({
    provider: 'zai-coding-cn',
    id: 'glm-5.4',
    apiKeyEnv: 'ZAI_CODING_CN_API_KEY',
  }, async ({ root }) => {
    await until(() => root.querySelector<HTMLSelectElement>('#wizard-more-provider')?.value === 'zai-coding-cn');
    await until(() => root.querySelector<HTMLSelectElement>('#wizard-model-id')?.value === 'glm-5.4');
    assert.ok(root.textContent!.includes('ZAI_CODING_CN_API_KEY'));
  });
});
test('an unused starter model does not override the language preset when setup resumes', async () => {
  await withWizard(true, async ({ root }) => {
    assert.equal(root.querySelector('.preset-tile.is-selected strong')?.textContent, '智谱 Z.AI');
    assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'ZAI_CODING_CN_API_KEY');
  }, { lang: 'zh' });
  await withWizard(true, async ({ root }) => {
    assert.equal(root.querySelector('.preset-tile.is-selected strong')?.textContent, 'OpenAI');
    assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'MODEL_API_KEY');
  }, { lang: 'zh', starterKey: true });
  await withWizard(true, async ({ root }) => {
    assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'OPENAI_API_KEY');
  });
  await withWizard({
    provider: 'openai', apiKeyEnv: 'MODEL_API_KEY', id: 'REPLACE_WITH_A_VISION_MODEL_FROM_MODELS_COMMAND',
    baseUrl: 'https://gateway.example/v1',
  }, async ({ root }) => {
    assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'MODEL_API_KEY');
    assert.ok(root.textContent?.includes('https://gateway.example/v1'));
  });
});

test('a stale final step never bypasses a missing model, and selecting the same preset preserves input', () =>
  withWizard(true, async ({ root, click }) => {
    assert.ok(root.querySelector('#wizard-api-key'), 'must resume model setup');
    await click('Custom');
    await fill('#wizard-base-url', 'http://127.0.0.1:4000/v1');
    await fill('#wizard-model-id', 'example-vision');
    await fill('#wizard-api-key', 'unsaved-dummy');
    await click('Custom');
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-model-id')!.value, 'example-vision');
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-api-key')!.value, 'unsaved-dummy');
    await click('OpenAI');
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-api-key')!.value, '');
  }, { step: 3 }));

test('an acknowledged start needs a fresh ready status and the configured local chat view before completion', async () => {
  let ready = false, starts = 0, reads = 0, completions = 0;
  let hash = '';
  const live = () => Promise.resolve({
    config: { valid: true, hash },
    daemon: { running: ready, changed: [] },
    status: ready ? { ready: true } : null,
    onboarding: {
      configExists: true, configValid: true, personaExists: true, modelReady: true,
      localChatInstalled: true, hasEnabledLocalChat: true, localChatInstances: [{ instanceId: 'local_main', enabled: true }],
      localChatViews: [{ id: 'messages' }],
    },
  });
  await withWizard(true, async ({ root, click }) => {
    const forward = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (input === '/api/service') {
        starts++;
        await delay(15);
        return Response.json({ started: true });
      }
      if (String(input).startsWith('/api/apps/local_main/view/messages')) {
        reads++;
        if (reads === 1) return Response.json({ error: 'Instance not ready' }, { status: 409 });
        return Response.json({ instanceId: 'local_main', appId: 'local-chat', data: { items: [] } });
      }
      if (input === '/api/onboarding/model') {
        const result = await forward(input, init);
        hash = (await result.clone().json()).config.hash;
        return result;
      }
      if (input === '/api/onboarding/local-chat') return Response.json({ daemonRunning: false });
      return forward(input, init);
    };
    await click('OpenAI');
    await fill('#wizard-api-key', 'dummy-input');
    await click('Save & continue');
    await until(() => !!root.querySelector('.wizard-summary'));
    await click('Wake up & start chatting');
    await until(() => completions > 0 || !!root.querySelector('.error'));
    assert.equal(completions, 0);
    assert.equal(starts, 1);
    ready = true;
    await click('Retry');
    await until(() => reads === 1);
    assert.equal(completions, 0);
    await click('Retry');
    await until(() => completions === 1);
    assert.equal(reads, 2);
    assert.equal(starts, 1, 'reconcile the daemon before retrying');
  }, { refresh: live, onComplete: () => { completions++; } });
});
test('desktop resumes incomplete setup but allows direct repair links and existing ready profiles', () => {
  const profile = { desktop: { desktop: true }, onboarding: { configExists: true, configValid: true, personaExists: true } };
  assert.equal(shouldOpenSetup(profile, ''), true);
  assert.equal(shouldOpenSetup(profile, '#/config/raw'), false);
  assert.equal(shouldOpenSetup({ ...profile, onboarding: { configExists: true, configValid: false } }, ''), false);
  assert.equal(shouldOpenSetup({ ...profile, onboarding: { ...profile.onboarding, modelReady: true } }, ''), false);
  assert.equal(shouldOpenSetup({ ...profile, desktop: { desktop: false } }, ''), false);
});

test('the existing custom API, header and model limits survive a key-only wizard change', () => {
  const model: ModelConfig = {
    provider: 'local-model', api: 'openai-responses', baseUrl: 'http://127.0.0.1:5701/v1', id: 'vision',
    input: ['text', 'image'], apiKeyEnv: 'LOCAL_EXAMPLE_KEY', contextWindow: 95000, maxTokens: 7600,
    headers: { 'X-Example': 'preserved' },
  };
  return withWizard(model, async ({ click, configPath, root }) => {
    await fill('#wizard-api-key', 'only-for-the-test');
    await click('Save & continue');
    await until(() => !!root.querySelector('.wizard-summary'));
    assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).model, model);
  });
});

test('an HTTP 200 failed local-chat reload stops setup before starting or opening another service', async t => {
  const paths: string[] = [];
  const current = {
    daemon: { running: true, changed: [] }, config: { hash: 'shown' }, status: { ready: true },
    onboarding: { configValid: true, personaExists: true, modelReady: true, hasEnabledLocalChat: false },
  };
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    paths.push(path);
    if (path === '/api/secrets') return Response.json({ revision: 'rev' });
    current.onboarding.hasEnabledLocalChat = true;
    return Response.json({ instanceId: 'local_main', reload: { status: 'failed', error: 'Cannot load instance' } });
  });
  const options = {
    expectedHash: 'shown', secretRevision: 'rev', refresh: async () => current, progress() {}, async onInstalled() {},
  };
  await assert.rejects(openStarterChat(options), /Cannot load instance/);
  assert.deepEqual(paths, ['/api/secrets', '/api/onboarding/local-chat']);
  await assert.rejects(openStarterChat({ ...options, secretRevision: 'old' }), /settings or keys changed/);
  assert.deepEqual(paths, ['/api/secrets', '/api/onboarding/local-chat', '/api/secrets']);
});

test('all preferred and bootstrap onboarding default models exist as vision models in pi-ai and stay in sync', async () => {
  const registry = builtinModels();
  const providers = await catalogVisionProviders();
  const byId = new Map(providers.map(provider => [provider.id, provider]));

  for (const [providerId, preferred] of Object.entries(PREFERRED_DEFAULT_MODELS)) {
    const visionIds = new Set(
      registry.getModels(providerId)
        .filter(model => Array.isArray(model.input) && model.input.includes('image'))
        .map(model => model.id),
    );
    assert.ok(preferred.length > 0, `${providerId} must list at least one preferred vision model`);
    for (const modelId of preferred) {
      assert.ok(visionIds.has(modelId), `${providerId}/${modelId} must exist as a vision model in pi-ai`);
    }
    const resolved = byId.get(providerId);
    assert.ok(resolved, `${providerId} must be exposed by catalogVisionProviders()`);
    assert.equal(resolved.defaultModel, preferred[0], `${providerId} should resolve its primary preferred model`);
  }

  for (const bootstrap of BOOTSTRAP_BUILTIN_PROVIDERS) {
    const resolved = byId.get(bootstrap.id);
    assert.ok(resolved, `bootstrap provider ${bootstrap.id} must exist in catalogVisionProviders()`);
    assert.equal(
      bootstrap.defaultModel,
      resolved.defaultModel,
      `bootstrap defaultModel for ${bootstrap.id} must match catalogVisionProviders()`,
    );
  }
});

test('custom endpoint wizard derives credential names from provider label, hostname, quick-fill templates, or manual override with R02 key clearing', () =>
  withWizard(true, async ({ root, click, configPath }) => {
    await click('Custom');
    assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'CUSTOM_API_KEY');

    // Deriving from Base URL hostname when provider label stays generic "custom".
    await fill('#wizard-base-url', 'https://api.computrix.ai/v1');
    assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'COMPUTRIX_API_KEY');
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-api-key-env')!.placeholder, 'COMPUTRIX_API_KEY');

    // Loopback IP falls back cleanly to CUSTOM_API_KEY.
    await fill('#wizard-base-url', 'http://127.0.0.1:4000/v1');
    assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'CUSTOM_API_KEY');

    // Quick-fill templates populate provider + matching credential name and clear unsaved key.
    for (const [label, expectedProvider, expectedEnv] of [
      ['Alibaba DashScope', 'dashscope', 'DASHSCOPE_API_KEY'],
      ['Zhipu BigModel', 'zhipu', 'ZHIPU_API_KEY'],
      ['SiliconFlow', 'siliconflow', 'SILICONFLOW_API_KEY'],
    ] as const) {
      await fill('#wizard-api-key', 'ephemeral-secret');
      const btn = [...root.querySelectorAll('.wizard-quick-endpoints button')].find(el => el.textContent?.trim() === label) as HTMLButtonElement | undefined;
      assert.ok(btn, `Expected quick-fill button ${label}`);
      btn.click();
      await delay(0);
      assert.equal(root.querySelector<HTMLInputElement>('#wizard-api-key')!.value, '', 'quick-fill must clear unsaved key (R02)');
      assert.equal(root.querySelector<HTMLInputElement>('#wizard-provider-name')!.value, expectedProvider);
      assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, expectedEnv);
    }

    // Entering a custom provider label ("computrix") derives COMPUTRIX_API_KEY.
    await fill('#wizard-base-url', 'https://api.computrix.ai/v1');
    await fill('#wizard-provider-name', 'computrix');
    assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'COMPUTRIX_API_KEY');

    // Manual credential name override takes precedence, clears unsaved key (R02), validates syntax, and reverts when cleared.
    await fill('#wizard-api-key', 'key-before-override');
    await fill('#wizard-api-key-env', '123-BAD');
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-api-key')!.value, '');
    await fill('#wizard-model-id', 'computrix-vision-1');
    await fill('#wizard-api-key', 'sk-computrix-secret');
    await click('Save & continue');
    assert.match(root.textContent!, /environment variable syntax/i);

    await fill('#wizard-api-key-env', 'MY_CUSTOM_GATEWAY_KEY');
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-api-key')!.value, '', 'changing credential name must clear unsaved key (R02)');
    assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'MY_CUSTOM_GATEWAY_KEY');

    // Clearing the override resumes automatic derivation from provider label ("computrix" -> COMPUTRIX_API_KEY).
    await fill('#wizard-api-key-env', '');
    assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'COMPUTRIX_API_KEY');

    await fill('#wizard-api-key', 'sk-computrix-secret');
    await click('Save & continue');
    await until(() => !!root.querySelector('.wizard-summary'));
    const saved = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(saved.model.provider, 'computrix');
    assert.equal(saved.model.apiKeyEnv, 'COMPUTRIX_API_KEY');
  }));
