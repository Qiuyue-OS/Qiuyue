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
import type { ModelConfig } from '../src/model-config.js';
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
}) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'wizard-'));
  const config = join(dir, 'config.json');
  if (existing) await initializeInstallation({ configPath: config, installLocalChat: false });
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
        overview: { lang: 'en', onboarding: { configExists: true } },
        refresh: async () => {}, onComplete() {}, onSkip() {},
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
    await click('Ollama（本地免费视觉模型）');
    assert.match(root.textContent!, /占位符.*ollama/);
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
      ['OpenAI', { provider: 'openai', id: 'gpt-4.1-mini', apiKeyEnv: 'OPENAI_API_KEY' }],
      ['Google Gemini', { provider: 'google', id: 'gemini-2.5-flash', apiKeyEnv: 'GEMINI_API_KEY' }],
    ] as const) {
      await click(label);
      await fill('#wizard-api-key', 'unsaved-cloud-key');
      await click('Ollama (Local Vision)');
      assert.equal(key().value, '');
      assert.equal(key().placeholder, 'ollama');
      assert.match(root.textContent!, /OLLAMA_API_KEY/);
      assert.match(root.textContent!, /placeholder.*ollama/);
      assert.equal(root.querySelector<HTMLInputElement>('#wizard-provider-name')!.value, ollama.provider);
      assert.equal(root.querySelector<HTMLInputElement>('#wizard-base-url')!.value, ollama.baseUrl);
      assert.equal(root.querySelector<HTMLInputElement>('#wizard-model-id')!.value, ollama.id);
      await fill('#wizard-api-key', 'ollama');
      await click(label);
      assert.equal(key().value, '');
      assert.ok(root.textContent!.includes(model.apiKeyEnv));
      assert.doesNotMatch(root.textContent!, /OLLAMA_API_KEY|placeholder.*ollama/);
      assert.equal(root.querySelector('#wizard-base-url'), null);
      await fill('#wizard-api-key', 'fresh-cloud-key');
      await click('Test connection');
      assert.deepEqual(lastTest, { model, requireVision: true, apiKey: 'fresh-cloud-key' });
    }
    await click('Ollama (Local Vision)');
    await fill('#wizard-api-key', 'ollama');
    await click('Custom OpenAI-Compatible');
    assert.equal(key().value, '');
    assert.match(root.textContent!, /CUSTOM_VISION_API_KEY/);
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-provider-name')!.value, 'custom-vision');
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-base-url')!.value, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
    await fill('#wizard-api-key', 'custom-provider-key');
    await fill('#wizard-provider-name', 'other-provider');
    assert.equal(key().value, '');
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
    await click('Ollama (Local Vision)');
    await fill('#wizard-api-key', 'ollama');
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
      assert.equal(root.querySelector('.preset-tile.is-selected strong')?.textContent, 'Ollama (Local Vision)');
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
      assert.match(root.querySelector('.preset-tile.is-selected strong')!.textContent!, /Custom OpenAI-Compatible/);
    });
  }
});

test('wizard loads dynamic pi-ai vision providers, supports extra catalog providers, custom quick-fill, and /models fetch with R02 isolation', async () => {
  await withWizard(true, async ({ root, click }) => {
    await until(() => !!root.querySelector('#wizard-more-provider'));
    // Featured domestic built-in providers come dynamically from @earendil-works/pi-ai.
    await click('DeepSeek');
    await until(() => root.querySelector<HTMLSelectElement>('#wizard-model-id')?.value === 'deepseek-flash');
    assert.ok(root.textContent!.includes('DEEPSEEK_API_KEY'));
    await fill('#wizard-api-key', 'deepseek-secret');

    // Selecting an extra built-in provider from the Pi catalog clears the previous key and binds its own env var.
    const more = root.querySelector<HTMLSelectElement>('#wizard-more-provider')!;
    const optionValues = [...more.querySelectorAll('option')].map(opt => opt.value);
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
    await click('Custom OpenAI-Compatible');
    const sfQuickBtn = [...root.querySelectorAll('.wizard-quick-endpoints button')].find(btn => btn.textContent?.trim() === 'SiliconFlow') as HTMLButtonElement | undefined;
    assert.ok(sfQuickBtn, 'Expected SiliconFlow quick-fill button');
    sfQuickBtn.click();
    await delay(0);
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-base-url')!.value, 'https://api.siliconflow.cn/v1');
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-model-id')!.value, 'Qwen/Qwen2.5-VL-72B-Instruct');

    const forward = globalThis.fetch;
    let fetchedBody: any;
    globalThis.fetch = async (input, init) => {
      if (input === '/api/providers/models') {
        fetchedBody = JSON.parse(String(init?.body));
        return Response.json({ models: ['Qwen/Qwen2.5-VL-72B-Instruct', 'Qwen/Qwen2.5-VL-32B-Instruct'] });
      }
      if (input === '/api/test/model') {
        return Response.json({ error: 'Model does not support image_url inputs' }, { status: 400 });
      }
      return forward(input, init);
    };

    await fill('#wizard-api-key', 'sf-temp-key');
    await click('Fetch /models list');
    await until(() => root.querySelectorAll('#wizard-remote-models option').length === 2);
    assert.equal(fetchedBody.apiKey, 'sf-temp-key');
    assert.equal(fetchedBody.provider.baseUrl, 'https://api.siliconflow.cn/v1');
    assert.equal(fetchedBody.provider.apiKeyEnv, 'CUSTOM_VISION_API_KEY');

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
