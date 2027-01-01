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
import { inflateSync } from 'node:zlib';
import { initializeInstallation } from '../../src/init.js';
import type { ModelConfig } from '../../src/model-config.js';
import { RED_PNG_BASE64 } from '../../src/probe.js';
import { loadStarterPersonas } from '../../src/starter-personas.js';
import { catalogVisionProviders, pickDefaultVisionModel, PREFERRED_DEFAULT_MODELS, VISION_PROBE_PNG_BASE64 } from '../../src/webui/providers.js';
import { WebUi } from '../../src/webui/server.js';
import { OnboardingWizard } from '../../src/webui/public/onboarding-wizard.js';
import { openStarterChat, shouldOpenSetup } from '../../src/webui/public/setup-flow.js';
import { BOOTSTRAP_BUILTIN_PROVIDERS } from '../../src/webui/public/setup-models.js';
import { setLang } from '../../src/webui/public/lib.js';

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

let mainBooted = false;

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
    const visible = [...root.querySelectorAll('button')].filter(btn => !btn.closest('[hidden]'));
    const button = visible.find(btn => btn.textContent?.trim() === label) ?? visible.find(btn => btn.textContent?.includes(label));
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
    } else if (!mainBooted) {
      mainBooted = true;
      await import('../../src/webui/public/main.js');
      await until(() => !!root.querySelector('#wizard-name'));
    } else {
      const overview = await (await request(base + '/api/overview', {
        headers: { Authorization: 'Bearer wizard-test' },
      })).json();
      render(h(OnboardingWizard, {
        overview,
        refresh: flow.refresh ?? (async () => (await request(base + '/api/overview', {
          headers: { Authorization: 'Bearer wizard-test' },
        })).json()),
        onComplete: flow.onComplete ?? (() => {}),
        onSkip() {},
      }), root);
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
    assert.deepEqual([...root.querySelectorAll('.model-choices button')].map(el => el.textContent!.trim()),
      ['DeepSeek 登录', 'ChatGPT 登录', 'GitHub Copilot 登录', 'Grok 登录', 'Kimi Code 登录', '自定义接口']);
    const routes = root.querySelector('#wizard-routes')!;
    assert.ok(routes.hasAttribute('hidden'));
    await click('自定义接口');
    assert.ok(!routes.hasAttribute('hidden'));
    assert.deepEqual([...routes.querySelectorAll('.endpoint-choices button')].map(el => el.textContent!.trim()),
      ['其他在线服务', '本地模型', '自定义接口']);
    assert.ok(root.querySelector('#wizard-base-url'));
    await click('本地模型');
    assert.equal(root.querySelector('#wizard-api-key'), null);
    await click('其他在线服务');
    // Chinese locale puts standard domestic open platforms first and labels plan-only endpoints honestly.
    const zhTiles = [...root.querySelectorAll('.preset-grid strong')].map(el => el.textContent);
    assert.deepEqual(zhTiles.slice(0, 5), ['DeepSeek', 'Kimi', '阿里云百炼', '智谱开放平台', '硅基流动']);
    assert.ok(!zhTiles.includes('智谱 Z.AI'));
    assert.ok(!zhTiles.includes('通义千问'));
    const moreTexts = [...root.querySelectorAll('#wizard-more-provider option')].map(opt => opt.textContent ?? '');
    assert.ok(moreTexts.some(text => text.includes('智谱 Coding 套餐')));
    assert.ok(moreTexts.some(text => text.includes('通义 Token Plan（团队）')));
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
    const { hash: configHash } = await (await forward('/api/config', { method: 'GET' })).json();
    const { revision: secretRevision } = await (await forward('/api/secrets', { method: 'GET' })).json();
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
      await click('Online services');
      await click(label);
      await fill('#wizard-api-key', 'unsaved-cloud-key');
      await click('Local models');
      assert.equal(key(), null);
      assert.ok(!root.querySelector<HTMLInputElement>('.local-servers input')!.checked);
      assert.equal(root.querySelector<HTMLInputElement>('#wizard-provider-name')!.value, ollama.provider);
      assert.equal(root.querySelector<HTMLInputElement>('#wizard-base-url')!.value, ollama.baseUrl);
      assert.equal(root.querySelector<HTMLInputElement>('#wizard-model-id')!.value, '');
      await click('Online services');
      await click(label);
      assert.equal(key().value, '');
      assert.ok(root.textContent!.includes(model.apiKeyEnv));
      assert.doesNotMatch(root.textContent!, /OLLAMA_API_KEY/);
      assert.equal(root.querySelector('#wizard-base-url'), null);
      await fill('#wizard-api-key', 'fresh-cloud-key');
      await click('Test connection');
      assert.deepEqual(lastTest, { model, requireVision: true, apiKey: 'fresh-cloud-key', configHash, secretRevision });
    }
    await click('Local models');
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
    await click('Local models');
    await fill('#wizard-model-id', 'text-only');
    await click('Test connection');
    await until(() => !!root.querySelector('.error'));
    assert.doesNotMatch(root.querySelector('.error')!.textContent!, /images unsupported/i);
    const details = root.querySelector<HTMLDetailsElement>('.error details')!;
    details.open = true;
    details.dispatchEvent(new window.Event('toggle'));
    await until(() => /images unsupported/i.test(details.textContent!));
    await click('Save & continue');
    assert.match(root.textContent!, /last connection\/vision test failed/);
    assert.ok(!calls.some(c => c.startsWith('POST /api/onboarding/model')));
    await fill('#wizard-model-id', ollama.id);
    await click('Save & continue');
    assert.match(root.textContent!, /Test connection.*before saving/);
    assert.ok(!calls.some(c => c.startsWith('POST /api/onboarding/model')));
    await click('Test connection');
    await until(() => root.textContent!.includes('Image accepted'));
    assert.match(root.textContent!, /Tool calling unconfirmed/);
    assert.equal(probes.length, 2);
    for (const probe of probes) {
      assert.equal(probe.headers.get('authorization'), null);
      assert.equal(probe.headers.get('x-project'), null);
      const payload = await probe.json();
      const image = payload.messages.at(-1).content.find((part: { type: string }) => part.type === 'image_url');
      assert.match(image.image_url.url, /^data:image\/png;base64,iVBOR/);
    }
    await click('Save & continue');
    await until(() => root.textContent!.includes('Vision verified'));
    assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).model, { ...ollama, apiKeyEnv: 'QIUYUE_LOCAL_NO_AUTH' });
    await click('Back');
    assert.equal(root.querySelector('#wizard-api-key'), null);
    await click('Test connection');
    await until(() => probes.length === 3 && root.textContent!.includes('Image accepted'));
    assert.equal(probes[2]!.headers.get('authorization'), null);
  }));

test('only the saved Ollama provider on the local Ollama port selects the Ollama preset', async () => {
  for (const baseUrl of [ollama.baseUrl, 'http://localhost:11434/v1/']) {
    await withWizard({ ...ollama, baseUrl, id: 'gemma3:12b' }, async ({ root }) => {
      assert.equal(root.querySelector('.endpoint-choices [aria-pressed=true]')?.textContent?.trim(), 'Local models');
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
      assert.equal(root.querySelector('.endpoint-choices [aria-pressed=true]')?.textContent?.trim(), 'Custom');
    });
  }
});

test('DeepSeek quick setup uses the current catalog and a matching environment key without forwarding it', () =>
  withWizard(true, async ({ root, click, calls }) => {
    const forward = globalThis.fetch;
    const sent: any[] = [];
    globalThis.fetch = async (url, init) => {
      if (url === '/api/setup/local-probes') return Response.json({ probes: [], env: { DEEPSEEK_API_KEY: true } });
      if (url === '/api/test/model' || url === '/api/onboarding/model') {
        const body = JSON.parse(String(init?.body));
        sent.push(body);
        return url.endsWith('test/model') ? Response.json({ ok: true, vision: 'accepted', toolCalling: 'verified', latencyMs: 57 })
          : Response.json({ config: { hash: 'saved', raw: { model: body.model } }, secrets: { revision: 's' } });
      }
      return forward(url, init);
    };
    await click('Custom endpoint');
    await click('Local models');
    await click('Sign in with DeepSeek');
    await click('Use DeepSeek API key');
    await until(() => !!root.querySelector('#wizard-model-id option[value="deepseek-flash"]')
      && root.textContent!.includes('Using environment key'));
    assert.ok(calls.includes('GET /api/catalog?provider=deepseek 200'));
    assert.match(root.querySelector('#wizard-model-id')!.textContent!, /DeepSeek V4.1 Flash/);
    assert.equal(root.querySelector('#wizard-api-key'), null);
    await click('Test connection');
    assert.match(root.textContent!, /57 ms.*Image accepted.*Tool calling verified/);
    await click('Save & continue');
    assert.equal(sent.length, 2);
    for (const request of sent) {
      assert.deepEqual(request.model, { provider: 'deepseek', id: 'deepseek-flash', apiKeyEnv: 'DEEPSEEK_API_KEY' });
      assert.ok(request.useEnvironment && request.secretRevision && (request.configHash || request.hash));
      assert.ok(!('apiKey' in request));
    }
  }));

test('automatic local lists omit keys, normalize the address and ignore a previous server response', () =>
  withWizard(true, async ({ root, click }) => {
    const forward = globalThis.fetch;
    const sent: any[] = [];
    let finish!: (result: Response) => void;
    const delayed = new Promise<Response>(resolve => { finish = resolve; });
    globalThis.fetch = async (url, init) => {
      if (url === '/api/providers/models') {
        const request = JSON.parse(String(init?.body));
        sent.push(request);
        if (sent.length === 1) return delayed;
        return Response.json({ models: ['new-model'], baseUrl: request.provider.baseUrl });
      }
      return forward(url, init);
    };
    await click('Use OpenAI API key');
    await fill('#wizard-api-key', 'cloud-draft');
    await click('Local models');
    await click('vLLM');
    await fill('#wizard-base-url', 'http://127.0.0.1:8000/');
    await until(() => sent.length === 1);
    await fill('#wizard-base-url', 'http://127.0.0.1:9000/prefix/v1/models');
    await until(() => !!root.querySelector('option[value="new-model"]'));
    finish(Response.json({ models: ['late-model'] }));
    await delay(20);
    assert.equal(root.querySelector('option[value="late-model"]'), null);
    assert.deepEqual(sent.map(body => body.provider.baseUrl), ['http://127.0.0.1:8000/v1', 'http://127.0.0.1:9000/prefix/v1']);
    assert.ok(sent.every(body => !('apiKey' in body) && body.provider.apiKeyEnv === 'QIUYUE_LOCAL_NO_AUTH'));
    assert.doesNotMatch(JSON.stringify(sent), /cloud-draft/);
  }));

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
      await click('Use OpenAI API key');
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

test('wizard loads dynamic pi-ai vision providers, supports extra catalog providers, custom quick-fill, and /models fetch with credential isolation', async () => {
  await withWizard(true, async ({ root, click }) => {
    await click('Custom endpoint');
    await click('Online services');
    await until(() => !!root.querySelector('#wizard-more-provider'));
    // English locale puts international providers first in the featured preset grid.
    const enTiles = [...root.querySelectorAll('.preset-grid strong')].map(el => el.textContent);
    assert.equal(enTiles[0], 'OpenAI');
    assert.ok(enTiles.includes('Anthropic Claude'));
    assert.ok(enTiles.includes('Google Gemini'));

    await click('OpenAI');
    await fill('#wizard-api-key', 'openai-secret');

    // Selecting an extra built-in provider from the catalog clears the previous key and binds its own env var.
    const more = root.querySelector<HTMLSelectElement>('#wizard-more-provider')!;
    const optionValues = [...more.querySelectorAll('option')].map(opt => opt.value);
    assert.ok(optionValues.includes('deepseek'), 'the API key route is available independently of sign-in');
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
test('wizard language changes refresh endpoint labels without rebuilding a manual provider draft', () =>
  withWizard(true, async ({ root, click }) => {
    const hint = () => root.querySelector('#wizard-endpoint-hint')!.textContent!;
    await click('上一步');
    await click('English');
    await click('简体中文');
    await click('下一步');
    await until(() => !!root.querySelector('.model-choices'));
    await click('改用 DeepSeek API Key');
    await until(() => !!root.querySelector('#wizard-endpoint-hint'));
    assert.match(hint(), /请求地址/);
    await click('硅基流动');
    const fields = { '#wizard-base-url': 'https://proxy.example.org/v1', '#wizard-provider-name': 'customproxy',
      '#wizard-model-id': 'manual-vision', '#wizard-api-key': 'temporary-input' };
    for (const [key, value] of Object.entries(fields)) await fill(key, value);
    for (const [back, language, next, expected] of [['上一步', 'English', 'Continue', 'Request host'], ['Back', '简体中文', '下一步', '请求域名']] as const) {
      await click(back);
      await click(language);
      await click(next);
      await until(() => !!root.querySelector('#wizard-base-url'));
      assert.ok(hint().includes(expected));
      assert.ok(hint().includes('proxy.example.org'));
      assert.equal(root.querySelector('.preset-tile.is-selected strong')?.textContent, language === 'English' ? 'SiliconFlow' : '硅基流动');
      for (const [key, value] of Object.entries(fields)) assert.equal(root.querySelector<HTMLInputElement>(key)!.value, value);
    }
  }, { lang: 'zh' }));

test('an unused starter model does not override the language preset when setup resumes', async () => {
  await withWizard(true, async ({ root, click }) => {
    assert.equal(root.querySelector('.model-choices [aria-pressed=true]')?.textContent?.trim(), 'DeepSeek 登录');
    await click('改用 DeepSeek API Key');
    assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'DEEPSEEK_API_KEY');
    assert.equal(root.querySelector('#wizard-endpoint-hint code')?.textContent, 'https://api.deepseek.com');
  }, { lang: 'zh' });
  await withWizard(true, async ({ root }) => {
    assert.equal(root.querySelector('.preset-tile.is-selected strong')?.textContent, 'OpenAI');
    assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'MODEL_API_KEY');
  }, { lang: 'zh', starterKey: true });
  await withWizard(true, async ({ root, click }) => {
    assert.equal(root.querySelector('.model-choices [aria-pressed=true]')?.textContent?.trim(), 'Sign in with ChatGPT');
    await click('Use OpenAI API key');
    assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'OPENAI_API_KEY');
    assert.equal(root.querySelector('#wizard-endpoint-hint code')?.textContent, 'https://api.openai.com/v1');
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
    assert.ok(root.querySelector('.meeting[data-step="2"]'), 'must resume model setup');
    await click('Custom endpoint');
    await fill('#wizard-base-url', 'http://127.0.0.1:4000/v1');
    await fill('#wizard-model-id', 'example-vision');
    await fill('#wizard-api-key', 'unsaved-dummy');
    await click('Custom');
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-model-id')!.value, 'example-vision');
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-api-key')!.value, 'unsaved-dummy');
    await click('Online services');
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
    await click('Use OpenAI API key');
    await fill('#wizard-api-key', 'dummy-input');
    await click('Save & continue');
    await until(() => !!root.querySelector('.wizard-summary'));
    await click('Wake up & start chatting');
    await until(() => starts === 1);
    await delay(100);
    assert.equal(completions, 0);
    assert.equal(reads, 0);
    assert.equal(root.querySelector('.error'), null, 'a daemon that is still booting is not a failure');
    ready = true;
    await until(() => !!root.querySelector('.error'));
    assert.equal(reads, 1);
    assert.equal(completions, 0);
    await click('Retry');
    await until(() => completions === 1);
    assert.equal(reads, 2);
    assert.equal(starts, 1, 'reconcile the daemon before retrying');
  }, { refresh: live, onComplete: () => { completions++; } });
});
test('startup stops waiting when the service fails or the time limit passes', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ revision: 'rev' }));
  let reads = 0;
  const current = {
    daemon: { running: false, changed: [] }, config: { hash: 'shown' }, status: null,
    service: { ActiveState: 'failed', lastError: 'Daemon exited with code 1.' },
    onboarding: { configValid: true, personaExists: true, modelReady: true, hasEnabledLocalChat: true },
  };
  const options = {
    expectedHash: 'shown', secretRevision: 'rev', progress() {}, async onInstalled() {},
    refresh: async () => { reads++; return current; },
  };
  await assert.rejects(openStarterChat(options), /Daemon exited with code 1/);
  assert.equal(reads, 2, 'a failed service is not polled');
  current.service = { ActiveState: 'active', lastError: '' };
  await assert.rejects(openStarterChat({ ...options, readyTimeout: 0 }), /not ready/);
});

test('setup wizard opens for incomplete desktop and standalone/Docker profiles while respecting direct links and ready profiles', () => {
  const desktopProfile = { desktop: { desktop: true }, onboarding: { configExists: true, configValid: true, personaExists: true, modelReady: false } };
  assert.equal(shouldOpenSetup(desktopProfile, ''), true);
  assert.equal(shouldOpenSetup(desktopProfile, '#/config/raw'), false);
  assert.equal(shouldOpenSetup({ ...desktopProfile, onboarding: { configExists: true, configValid: false } }, ''), false);
  assert.equal(shouldOpenSetup({ ...desktopProfile, onboarding: { ...desktopProfile.onboarding, modelReady: true } }, ''), false);

  // Docker / standalone WebUI should also enter the 3-step wizard when uninitialized or before the model is ready.
  const standaloneIncomplete = { desktop: { desktop: false }, onboarding: { configExists: true, configValid: true, personaExists: true, modelReady: false } };
  assert.equal(shouldOpenSetup(standaloneIncomplete, ''), true);
  assert.equal(shouldOpenSetup({ desktop: { desktop: false }, onboarding: { configExists: false } }, ''), true);
  assert.equal(shouldOpenSetup({ onboarding: { configExists: false } }, ''), true);
  assert.equal(shouldOpenSetup(standaloneIncomplete, '#/overview'), false);
  assert.equal(shouldOpenSetup({ desktop: { desktop: false }, onboarding: { configExists: true, configValid: true, personaExists: true, modelReady: true } }, ''), false);
  assert.equal(shouldOpenSetup({ onboarding: { ready: true } }, ''), false);
});

test('the last step links to optional recall settings without enabling embeddings or blocking startup', async () => {
  for (const lang of ['en', 'zh'] as const) {
    const zh = lang === 'zh';
    await withWizard({
      provider: 'local-model', api: 'openai-responses', baseUrl: 'http://127.0.0.1:5701/v1', id: 'vision',
      input: ['text', 'image'], apiKeyEnv: 'LOCAL_EXAMPLE_KEY',
    }, async ({ root, click, configPath, calls }) => {
      const selector = 'a[href="#/models/embedding"]';
      assert.equal(root.querySelector(selector), null);
      await fill('#wizard-api-key', 'example-key');
      await click(zh ? '保存并继续' : 'Save & continue');
      await until(() => !!root.querySelector('.wizard-summary'));
      const link = root.querySelector<HTMLAnchorElement>(selector);
      assert.ok(link);
      assert.equal(link.textContent, zh ? '模型与凭据 → 向量检索' : 'Models & credentials → Embeddings');
      assert.match(link.closest('p')!.textContent!, zh ? /联想回忆默认关闭.*向量模型/ : /Recall by association is off.*embedding model/);
      assert.ok(root.querySelector('.wizard-foot button.primary:not([disabled])'));
      const writes = () => calls.filter(call => !call.startsWith('GET '));
      const saved = writes();
      link.click();
      await delay(0);
      assert.equal(location.hash, '#/models/embedding');
      assert.equal(sessionStorage.getItem('qiuyue_wizard_step'), null);
      assert.deepEqual(writes(), saved);
      assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).embedding?.enabled, false);
    }, { lang });
  }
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
    assert.equal(
      bootstrap.apiKeyEnv,
      resolved.apiKeyEnv,
      `bootstrap apiKeyEnv for ${bootstrap.id} must match catalogVisionProviders()`,
    );
    assert.equal(
      bootstrap.baseUrl,
      resolved.baseUrl,
      `bootstrap baseUrl for ${bootstrap.id} must match catalogVisionProviders()`,
    );
  }
});

test('DeepSeek direct selects v4.1-flash when available in catalog, falls back to real deepseek-flash without fabricating IDs, and keeps Google/aggregator defaults', async () => {
  // Prefer v4.1-flash automatically once a catalog exposes it with vision support.
  assert.equal(
    pickDefaultVisionModel('deepseek', [{ id: 'deepseek-flash' }, { id: 'deepseek-v4.1-flash' }]),
    'deepseek-v4.1-flash',
  );
  // Fall back strictly to available catalog entries when v4.1-flash is absent.
  assert.equal(
    pickDefaultVisionModel('deepseek', [{ id: 'deepseek-flash' }]),
    'deepseek-flash',
  );

  const registry = builtinModels();
  const providers = await catalogVisionProviders();
  const byId = new Map(providers.map(provider => [provider.id, provider]));

  const deepseekVisionIds = registry.getModels('deepseek')
    .filter(model => Array.isArray(model.input) && model.input.includes('image'))
    .map(model => model.id);
  const expectedDirectDeepseek = deepseekVisionIds.includes('deepseek-v4.1-flash')
    ? 'deepseek-v4.1-flash'
    : 'deepseek-flash';
  assert.ok(deepseekVisionIds.includes(expectedDirectDeepseek), 'direct deepseek default must exist in catalog');
  assert.equal(byId.get('deepseek')?.defaultModel, expectedDirectDeepseek);

  // Google and aggregator channels keep their configured preferred models.
  assert.equal(byId.get('google')?.defaultModel, 'gemini-helium');
  assert.equal(byId.get('openrouter')?.defaultModel, 'deepseek/deepseek-v4.1-flash');
  assert.equal(byId.get('vercel-ai-gateway')?.defaultModel, 'deepseek/deepseek-v4.1-flash');
  assert.equal(byId.get('opencode')?.defaultModel, 'deepseek-v4.1-flash');
});

test('vision probe PNGs in providers.ts and probe.ts are valid >=32x32 PNG files', () => {
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const byte of buf) {
      c ^= byte;
      for (let bit = 0; bit < 8; bit++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  for (const [label, b64] of [
    ['VISION_PROBE_PNG_BASE64', VISION_PROBE_PNG_BASE64],
    ['RED_PNG_BASE64', RED_PNG_BASE64],
  ] as const) {
    const buf = Buffer.from(b64, 'base64');
    assert.ok(buf.length <= 256, `${label} should stay compact (${buf.length} bytes)`);
    assert.ok(buf.subarray(0, 8).equals(pngSig), `${label} must start with valid PNG signature`);
    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = -1;
    let sawIend = false;
    const idatChunks: Buffer[] = [];
    while (offset < buf.length) {
      const length = buf.readUInt32BE(offset);
      const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
      const data = buf.subarray(offset + 8, offset + 8 + length);
      const storedCrc = buf.readUInt32BE(offset + 8 + length);
      assert.equal(storedCrc, crc32(buf.subarray(offset + 4, offset + 8 + length)), `${label} chunk ${type} CRC must be valid`);
      if (type === 'IHDR') {
        assert.equal(length, 13, `${label} IHDR must be 13 bytes`);
        width = data.readUInt32BE(0);
        height = data.readUInt32BE(4);
        bitDepth = data[8]!;
        colorType = data[9]!;
      } else if (type === 'IDAT') {
        idatChunks.push(data);
      } else if (type === 'IEND') {
        sawIend = true;
      }
      offset += 12 + length;
    }
    assert.equal(offset, buf.length, `${label} must have no trailing garbage`);
    assert.ok(width >= 32 && height >= 32, `${label} must be >= 32x32, got ${width}x${height}`);
    assert.equal(bitDepth, 8, `${label} should use 8-bit depth`);
    assert.equal(colorType, 2, `${label} should use truecolor RGB`);
    assert.ok(sawIend, `${label} must terminate with IEND`);
    const raw = inflateSync(Buffer.concat(idatChunks));
    assert.equal(raw.length, height * (1 + width * 3), `${label} IDAT must inflate to exact RGB scanlines`);
  }
});

test('Chinese open-platform tiles expose editable Base URL, display active endpoints, and preserve key isolation', async () => {
  await withWizard(true, async ({ root, click, configPath }) => {
    await click('自定义接口');
    await click('其他在线服务');
    await until(() => !!root.querySelector('#wizard-more-provider'));
    // Selecting standard Chinese open-platform first-class tiles populates Base URL, provider, key env, and host hint.
    for (const [label, expectedUrl, expectedHost, expectedProvider, expectedEnv] of [
      ['阿里云百炼', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'dashscope.aliyuncs.com', 'dashscope', 'DASHSCOPE_API_KEY'],
      ['智谱开放平台', 'https://open.bigmodel.cn/api/paas/v4', 'open.bigmodel.cn', 'zhipu', 'ZHIPU_API_KEY'],
      ['硅基流动', 'https://api.siliconflow.cn/v1', 'api.siliconflow.cn', 'siliconflow', 'SILICONFLOW_API_KEY'],
    ] as const) {
      await click(label);
      assert.equal(root.querySelector<HTMLInputElement>('#wizard-base-url')!.value, expectedUrl);
      assert.equal(root.querySelector<HTMLInputElement>('#wizard-provider-name')!.value, expectedProvider);
      assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, expectedEnv);
      assert.equal(root.querySelector('#wizard-endpoint-hint code')?.textContent, expectedHost);
      await fill('#wizard-api-key', 'ephemeral-open-key');
    }

    // Editing Base URL on an open-platform tile clears unsaved key and updates host hint.
    await fill('#wizard-base-url', 'https://proxy.example.org/v1');
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-api-key')!.value, '');
    assert.equal(root.querySelector('#wizard-endpoint-hint code')?.textContent, 'proxy.example.org');

    // Selecting plan-specific providers from "More providers" displays their exact plan endpoint URL.
    const more = root.querySelector<HTMLSelectElement>('#wizard-more-provider')!;
    const zaiOpt = [...more.querySelectorAll('option')].find(opt => opt.value === 'zai-coding-cn')!;
    assert.match(zaiOpt.textContent ?? '', /智谱 Coding 套餐/);
    zaiOpt.selected = true;
    more.dispatchEvent(new window.Event('change'));
    await until(() => root.querySelector('#wizard-endpoint-hint code')?.textContent === 'https://open.bigmodel.cn/api/coding/paas/v4');
    assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'ZAI_CODING_CN_API_KEY');

    const qwenOpt = [...more.querySelectorAll('option')].find(opt => opt.value === 'qwen-token-plan-cn')!;
    assert.match(qwenOpt.textContent ?? '', /通义 Token Plan（团队）/);
    qwenOpt.selected = true;
    more.dispatchEvent(new window.Event('change'));
    await until(() => root.querySelector('#wizard-endpoint-hint code')?.textContent === 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1');
    assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'QWEN_TOKEN_PLAN_TEAM_CN_API_KEY');

    // Saving an Alibaba DashScope model persists clean provider/baseUrl/apiKeyEnv.
    await click('阿里云百炼');
    await fill('#wizard-model-id', 'qwen-vl-max');
    await fill('#wizard-api-key', 'sk-dashscope-test');
    await click('保存并继续');
    await until(() => !!root.querySelector('.wizard-summary'));
    const saved = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(saved.model.provider, 'dashscope');
    assert.equal(saved.model.baseUrl, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
    assert.equal(saved.model.apiKeyEnv, 'DASHSCOPE_API_KEY');
    assert.equal(saved.model.id, 'qwen-vl-max');
  }, { lang: 'zh' });

  // Reopening setup in zh hydrates a saved Alibaba DashScope model back onto the top-level 阿里云百炼 tile.
  await withWizard({
    provider: 'dashscope',
    api: 'openai-completions',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    id: 'qwen-vl-max',
    input: ['text', 'image'],
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    contextWindow: 128000,
    maxTokens: 8192,
  }, async ({ root }) => {
    assert.equal(root.querySelector('.preset-tile.is-selected strong')?.textContent, '阿里云百炼');
    assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'DASHSCOPE_API_KEY');
    assert.equal(root.querySelector('#wizard-endpoint-hint code')?.textContent, 'dashscope.aliyuncs.com');
  }, { lang: 'zh' });
});

test('step 1 embeds all 5 starter personas, links name and persona on selection, and stays editable', () =>
  withWizard(false, async ({ root, click, configPath, personaPath }) => {
    const { starters } = loadStarterPersonas();
    const zhStarters = starters.filter(item => item.language === 'zh');
    const enStarters = starters.filter(item => item.language === 'en');
    assert.equal(zhStarters.length, 5);
    assert.equal(enStarters.length, 5);

    await until(() => root.querySelectorAll('.wizard-starter-tile').length === 5);
    await click('简体中文');
    await until(() => root.querySelectorAll('.wizard-starter-tile').length === 5 && root.textContent!.includes('林澄'));

    // Selecting a starter fills its recommended name and persona; switching language translates untouched starter draft.
    await click('林澄');
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-name')!.value, '林澄');
    await click('English');
    await until(() => root.querySelector<HTMLInputElement>('#wizard-name')!.value === 'Lin Cheng');
    await click('简体中文');
    await until(() => root.querySelector<HTMLInputElement>('#wizard-name')!.value === '林澄');

    // User can still rename freely without losing the chosen starter persona.
    await fill('#wizard-name', '阿澄');
    await click('下一步');
    await until(() => !!root.querySelector('.preset-tile'));

    const savedConfig = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(savedConfig.identity.name, '阿澄');
    const expectedLinCheng = zhStarters.find(item => item.id === 'lin-cheng')!;
    assert.equal(readFileSync(personaPath, 'utf8').trim(), expectedLinCheng.persona.trim());
  }));

test('standalone/Docker wizard hides desktop proxy controls and handles external service step 3 cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wizard-standalone-'));
  const config = join(dir, 'config.json');
  await initializeInstallation({ configPath: config, lang: 'en', installLocalChat: false });
  const app = new WebUi(config, 'wizard-standalone', WebUi.paths(config), { desktop: false });
  const server = await app.listen('127.0.0.1', 0);
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const { document, window } = parseHTML('<html><body><div id="app"></div></body></html>');
  const root = document.getElementById('app')!;
  const request = globalThis.fetch;
  const session = new Map<string, string>();
  const globals = {
    sessionStorage: {
      getItem(key: string) { return session.get(key) ?? null; },
      setItem(key: string, value: string) { session.set(key, value); },
      removeItem(key: string) { session.delete(key); },
    },
    window, document, location: { hash: '' }, matchMedia: () => ({ matches: false }),
    addEventListener() {}, removeEventListener() {}, EventSource: class { close() {} },
    fetch: async (path: string, options: RequestInit) => {
      assert.ok(path.startsWith('/api/'));
      return request(base + path, {
        ...options, headers: { ...options.headers, Authorization: 'Bearer wizard-standalone' },
      });
    },
  };
  const original = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  let completed: unknown = null;
  try {
    setLang('en');
    const overview = await (await request(base + '/api/overview', { headers: { Authorization: 'Bearer wizard-standalone' } })).json();
    assert.equal(overview.desktop.desktop, false);
    assert.equal(overview.service, null);
    assert.equal(shouldOpenSetup(overview, ''), true);
    render(h(OnboardingWizard, {
      overview,
      refresh: async () => (await request(base + '/api/overview', { headers: { Authorization: 'Bearer wizard-standalone' } })).json(),
      onComplete: (opts: unknown) => { completed = opts; },
      onSkip() {},
    }), root);
    await until(() => !!root.querySelector('.chatgpt-panel'));
    [...root.querySelectorAll('button')].find(btn => btn.textContent?.trim() === 'Use OpenAI API key')!.click();
    await until(() => !!root.querySelector('#wizard-api-key') && !root.querySelector('button.preset-tile:disabled'));
    // Desktop-only proxy section is not shown in standalone/Docker mode.
    assert.equal(root.querySelector('#wizard-proxy'), null);

    await fill('#wizard-api-key', 'sk-standalone-test');
    const saveBtn = [...root.querySelectorAll('button')].find(btn => btn.textContent?.includes('Save & continue'))!;
    saveBtn.click();
    await until(() => !!root.querySelector('.wizard-summary'));
    assert.match(root.textContent!, /Managed externally/);
    assert.match(root.textContent!, /docker compose up -d/);
    const finishBtn = [...root.querySelectorAll('button')].find(btn => btn.textContent?.includes('open panel'))!;
    finishBtn.click();
    await until(() => completed !== null);
    assert.deepEqual(completed, { openLocalChat: false });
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
});

test('custom endpoint wizard derives credential names from provider label, hostname, quick-fill templates, or manual override with key clearing', () =>
  withWizard(true, async ({ root, click, configPath }) => {
    await click('Custom endpoint');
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
      assert.equal(root.querySelector<HTMLInputElement>('#wizard-api-key')!.value, '', 'quick-fill must clear unsaved key');
      assert.equal(root.querySelector<HTMLInputElement>('#wizard-provider-name')!.value, expectedProvider);
      assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, expectedEnv);
    }

    // Entering a custom provider label ("computrix") derives COMPUTRIX_API_KEY.
    await fill('#wizard-base-url', 'https://api.computrix.ai/v1');
    await fill('#wizard-provider-name', 'computrix');
    assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'COMPUTRIX_API_KEY');

    // Manual credential name override takes precedence, clears unsaved key, validates syntax, and reverts when cleared.
    await fill('#wizard-api-key', 'key-before-override');
    await fill('#wizard-api-key-env', '123-BAD');
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-api-key')!.value, '');
    await fill('#wizard-model-id', 'computrix-vision-1');
    await fill('#wizard-api-key', 'sk-computrix-secret');
    await click('Save & continue');
    assert.match(root.textContent!, /environment variable syntax/i);

    await fill('#wizard-api-key-env', 'MY_CUSTOM_GATEWAY_KEY');
    assert.equal(root.querySelector<HTMLInputElement>('#wizard-api-key')!.value, '', 'changing credential name must clear unsaved key');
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


test('resumed setup lets the operator go back and undo only automatic starter name changes', async () => {
  await withWizard(true, async ({ root, click, configPath, personaPath }) => {
    const original = readFileSync(personaPath, 'utf8');
    assert.ok(root.querySelector('.chatgpt-panel'));
    await click('Back');
    await until(() => root.querySelectorAll('.wizard-starter-tile').length === 5);
    const current = () => root.querySelector<HTMLInputElement>('#wizard-name')!.value;
    const originalName = current();
    await click('Lin Cheng');
    await until(() => current() === 'Lin Cheng');
    await click('Keep existing persona');
    assert.equal(current(), originalName);
    await fill('#wizard-name', 'Edited before selection');
    await click('Lin Cheng');
    await click('Keep existing persona');
    assert.equal(current(), 'Edited before selection');
    await click('Lin Cheng');
    await fill('#wizard-name', 'Handwritten');
    await click('Keep existing persona');
    assert.equal(current(), 'Handwritten');
    await click('Continue');
    await until(() => !!root.querySelector('.chatgpt-panel'));
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).identity.name, 'Handwritten');
    assert.equal(readFileSync(personaPath, 'utf8'), original);
  });
});
