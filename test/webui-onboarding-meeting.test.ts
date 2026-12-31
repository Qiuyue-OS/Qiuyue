import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { personaCardPng } from '../src/persona-card-png.js';
import { exportPersonaPack, importPersonaCard } from '../src/persona-card.js';
import { OnboardingWizard } from '../src/webui/public/onboarding-wizard.js';
import { isLocalEndpoint } from '../src/webui/public/setup-models.js';
import { setupLanguage, shouldOpenSetup } from '../src/webui/public/setup-flow.js';

async function mount(t: TestContext, existing = false, shellLanguage?: string) {
  const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>');
  const root = document.getElementById('root')!;
  const session = new Map<string, string>();
  const globals = {
    document, window, location: { hash: '' }, navigator: { language: shellLanguage ?? 'en' },
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    sessionStorage: {
      getItem: (key: string) => session.get(key) ?? null,
      setItem: (key: string, value: string) => session.set(key, value),
      removeItem: (key: string) => session.delete(key),
    },
    FileReader: class {
      result = '';
      onload = () => {};
      readAsDataURL(file: { contents: string | Buffer }) {
        this.result = 'data:application/json;base64,' + Buffer.from(file.contents).toString('base64');
        this.onload();
      }
    },
  };
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  t.after(() => {
    render(null, root);
    for (const [key, value] of previous) {
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  const model = {
    provider: 'ollama-local', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions', id: 'installed',
    input: ['text', 'image'], apiKeyEnv: 'OLLAMA_API_KEY',
  };
  const config = { raw: { identity: { name: existing ? 'River' : 'Qiuyue' }, model }, hash: 'cfg' };
  const secrets = { revision: 'keys', entries: existing ? [{ name: 'OLLAMA_API_KEY', set: true }, { name: 'CUSTOM_API_KEY', set: true }] : [] };
  const overview = {
    desktop: { desktop: true }, lang: 'en', config: { hash: config.hash, valid: existing },
    daemon: { running: existing, changed: [] }, status: { ready: existing }, service: {}, activity: {}, counts: {},
    onboarding: {
      configExists: existing, configValid: true, personaExists: true, modelReady: false,
      hasEnabledLocalChat: true, localChatInstances: [{ enabled: true, instanceId: 'local_main' }],
    },
  };
  const requests: { path: string; method: string; body: Record<string, unknown> }[] = [];
  const finished: unknown[] = [];
  const starters = [
    { id: 'default', language: 'en', name: 'Qiuyue', tagline: 'An indie singer', persona: 'Singer' },
    { id: 'other', language: 'en', name: 'Finch', tagline: 'An illustrator', persona: 'Illustrator' },
  ];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body ?? '{}'));
    requests.push({ path, method: init.method!, body });
    if (path === '/api/overview') return Response.json(overview);
    if (path === '/api/desktop/updates' || path === '/api/tasks') return Response.json({});
    if (path === '/api/health') return Response.json({
      status: 'ok', checkedAt: 1, db: {}, memorySummary: {}, pendingEvents: {}, unknownActions: { count: 0, items: [] },
      scopeUsage: { scopes: [] }, embeddingIndex: { rejectedMemories: [], unindexedSamples: [] }, agingExperiences: { samples: [] },
    });
    if (path === '/api/backups') return Response.json({ items: [] });
    if (path === '/api/persona/starters') return Response.json({ starters });
    if (path === '/api/setup/local-probes') return Response.json({ probes: [], env: {} });
    if (path.startsWith('/api/catalog')) return Response.json({});
    if (path === '/api/persona/import-card') {
      return Response.json(importPersonaCard(Buffer.from(body.dataBase64, 'base64'), { lang: body.lang }));
    }
    if (path === '/api/onboarding/init') {
      config.raw.identity.name = body.name;
      overview.onboarding.configExists = true;
      return Response.json({ createdPersonaHash: 'created' });
    }
    if (path === '/api/config') return Response.json(config);
    if (path === '/api/secrets') return Response.json(secrets);
    if (path === '/api/providers') return Response.json({ providers: [] });
    if (path === '/api/persona') return Response.json({ hash: 'original', text: 'Saved persona' });
    if (path === '/api/test/model') return Response.json({ visionProbed: true, text: 'OK' });
    if (path === '/api/onboarding/model') {
      overview.onboarding.modelReady = true;
      config.raw.model = body.model;
      return Response.json({ config, secrets });
    }
    if (path === '/api/service') {
      overview.daemon.running = true;
      overview.status.ready = true;
      return Response.json({ started: true });
    }
    if (path.startsWith('/api/apps/local_main/view/messages?')) {
      return Response.json({ instanceId: 'local_main', appId: 'local-chat', data: { items: [] } });
    }
    throw new Error('Unexpected request ' + path);
  });
  const click = async (label: string) => {
    const visible = [...document.querySelectorAll('button')].filter(item => !item.closest('[hidden]'));
    const button = visible.find(item => item.textContent?.trim() === label) ?? visible.find(item => item.textContent?.includes(label));
    assert.ok(button && !button.disabled, 'Expected active button ' + label);
    await act(async () => { button.click(); await setImmediate(); });
  };
  const input = async (id: string, value: string) => {
    const field = document.getElementById(id) as HTMLInputElement;
    field.value = value;
    await act(() => { field.dispatchEvent(new window.Event('input')); });
  };
  const upload = async (text: string | Buffer, size = text.length, name = 'resident.json') => {
    const file = document.querySelector('input[type=file]')!;
    Object.defineProperty(file, 'files', { configurable: true, value: [{ name, size, contents: text, text: async () => text }] });
    await act(async () => { file.dispatchEvent(new window.Event('change')); await setImmediate(); });
  };
  const shell = shellLanguage ? await import('../src/webui/public/main.js') : null;
  await act(() => {
    render(shell ? h(shell.App, { initial: overview }) : h(OnboardingWizard, {
      overview, refresh: async () => overview, onComplete: (options: unknown) => finished.push(options),
      onSkip: () => { finished.push('skip'); location.hash = '#/overview'; },
    }), root);
  });
  await act(() => setImmediate());
  return { root, click, input, upload, requests, finished, session, overview };
}

test('card import is reviewable and cancellable before any file write, even when the editor is folded', async t => {
  const { root, click, input, upload, requests, session } = await mount(t);
  const card = JSON.stringify({ name: 'Nova', description: 'Stargazer', system_prompt: 'Omit this' });
  await click('Import card or text');
  await upload(card, 10 * 1024 * 1024 + 1);
  assert.match(document.querySelector('[role=alert]')!.textContent!, /10 MiB/);
  assert.equal(requests.some(r => r.method === 'POST'), false);
  await upload(card);
  const text = document.querySelector<HTMLTextAreaElement>('[role=dialog] textarea')!.value;
  assert.match(text, /Stargazer/);
  assert.doesNotMatch(text, /Omit this/);
  assert.match(document.body.textContent!, /system_prompt/);
  await click('Cancel');
  assert.equal(root.querySelector<HTMLInputElement>('#wizard-name')!.value, 'Qiuyue');
  await click('Import card or text');
  await upload(card);
  await click('Use this draft');
  assert.equal(root.querySelector<HTMLInputElement>('#wizard-name')!.value, 'Nova');
  assert.equal(root.querySelector<HTMLTextAreaElement>('#wizard-persona')!.value, text);
  await input('wizard-persona', 'Updated stargazer');
  await click('Hide persona editor');
  assert.equal(requests.filter(r => r.method !== 'GET' && r.path !== '/api/persona/import-card').length, 0);
  await click('Continue');
  assert.deepEqual(requests.find(r => r.path === '/api/onboarding/init')?.body,
    { installLocalChat: true, lang: 'en', name: 'Nova' });
  assert.deepEqual(requests.find(r => r.method === 'PUT')?.body, { hash: 'created', text: 'Updated stargazer\n', avatarDataUrl: null });
  assert.deepEqual([...session.values()], ['2']);
});

test('the wizard previews and saves a PNG portrait even with unchanged persona text', async t => {
  const { root, click, upload, requests } = await mount(t, true);
  await click('Back');
  await click('Import card or text');
  const image = personaCardPng(exportPersonaPack({ name: 'River', persona: 'Saved persona' }));
  await upload(image, image.length, 'river.png');
  const src = document.querySelector('.meeting-import img')?.getAttribute('src');
  assert.match(src!, /^data:image\/png;base64,/);
  await click('Use this draft');
  assert.equal(root.querySelector('.persona-portrait img')?.getAttribute('src'), src);
  await click('Continue');
  assert.deepEqual(requests.find(r => r.method === 'PUT' && r.path === '/api/persona')?.body,
    { hash: 'original', text: 'Saved persona', avatarDataUrl: src });
});

test('an ordinary persona edit in setup retains the portrait by omitting the field', async t => {
  const { click, input, requests } = await mount(t, true);
  await click('Back');
  await click('Edit custom persona');
  await input('wizard-persona', 'A longer description');
  await click('Continue');
  assert.deepEqual(requests.find(r => r.method === 'PUT' && r.path === '/api/persona')?.body,
    { hash: 'original', text: 'A longer description\n' });
});

for (const locale of ['zh-CN', 'en-US']) {
  test('fresh setup keeps Chinese in backups until a valid profile loads (' + locale + ')', async t => {
    const { root, click, overview, requests, session } = await mount(t, false, locale);
    if (locale === 'en-US') await click('简体中文');
    await click('从备份恢复');
    assert.equal(location.hash, '#/workbench/health');
    await act(async () => { window.dispatchEvent(new window.Event('hashchange')); await setImmediate(); });
    const refresh = () => act(async () => { document.dispatchEvent(new window.Event('visibilitychange')); await setImmediate(); });
    await refresh();
    assert.equal(document.documentElement.lang, 'zh-CN');
    assert.equal(setupLanguage(overview), 'zh');
    assert.match(root.textContent!, /当前目录下暂无生命快照/);
    overview.onboarding.configExists = overview.config.valid = true;
    await refresh();
    assert.equal(document.documentElement.lang, 'en');
    assert.match(root.textContent!, /No Life Snapshots/);
    assert.equal(session.size, 0);
    assert.ok(requests.every(request => request.method === 'GET'));
  });
}

test('an imported Markdown draft keeps an existing name and does not upload text before saving', async t => {
  const { root, click, upload, requests } = await mount(t, true);
  await click('Back');
  await click('Import card or text');
  await upload('# A morning walk', 16, 'persona.md');
  await click('Use this draft');
  assert.equal(root.querySelector<HTMLInputElement>('#wizard-name')!.value, 'River');
  assert.equal(root.querySelector<HTMLTextAreaElement>('#wizard-persona')!.value, '# A morning walk');
  assert.ok(requests.every(r => r.method === 'GET'));
  await click('Keep existing persona');
  await click('Continue');
  assert.ok(requests.every(r => r.method === 'GET'));
});

test('a blank custom persona is recoverable and the edited text survives language changes', async t => {
  const { root, click, input, requests } = await mount(t);
  await click('My own');
  await input('wizard-name', 'Maple');
  await click('Continue');
  assert.ok(root.querySelector('#wizard-persona-error'));
  assert.ok(requests.every(r => r.method === 'GET'));
  await input('wizard-persona', 'Watches birds');
  await click('简体中文');
  assert.equal(root.querySelector<HTMLInputElement>('#wizard-name')!.value, 'Maple');
  assert.equal(root.querySelector<HTMLTextAreaElement>('#wizard-persona')!.value, 'Watches birds');
  await click('下一步');
  assert.deepEqual(requests.find(r => r.method === 'PUT')?.body, { hash: 'created', text: 'Watches birds\n', avatarDataUrl: null });
});

test('opening backups leaves setup, clears the resume hint and only navigates to snapshot management', async t => {
  const { click, finished, session, overview, requests } = await mount(t);
  session.set('qiuyue_wizard_step', '1');
  assert.equal(shouldOpenSetup(overview, '#/workbench/health'), false);
  await click('Open backups');
  assert.deepEqual(finished, ['skip']);
  assert.equal(location.hash, '#/workbench/health');
  assert.equal(session.size, 0);
  assert.equal(shouldOpenSetup(overview, location.hash), false);
  assert.ok(requests.every(r => r.method === 'GET'));
});

test('local guidance follows the actual destination and the desktop launch enters Life only after verifying chat', async t => {
  const { root, click, input, requests, finished, session } = await mount(t);
  await click('Continue');
  await click('Custom endpoint');
  await click('Online services');
  assert.match(root.textContent!, /provider can receive messages, memories and images/);
  await input('wizard-api-key', 'unsaved-remote-key');
  await click('Local models');
  assert.match(root.textContent!, /Requests go to this computer/);
  await input('wizard-base-url', 'https://localhost.example/v1');
  assert.match(root.textContent!, /ongoing use may cost money/);
  assert.equal(root.querySelector('#wizard-api-key'), null);
  await click('Online');
  await click('Local models');
  await input('wizard-model-id', 'installed');
  await click('Test connection');
  await click('Save & continue');
  assert.deepEqual([...session.values()], ['3']);
  assert.deepEqual(finished, []);
  await click('Start & open Now');
  for (const path of ['/api/test/model', '/api/onboarding/model']) {
    const body = requests.find(r => r.path === path)!.body;
    assert.ok(!('apiKey' in body));
    assert.deepEqual(body.model, { provider: 'ollama-local', id: 'installed', api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:11434/v1', apiKeyEnv: 'QIUYUE_LOCAL_NO_AUTH', input: ['text', 'image'],
      contextWindow: 128000, maxTokens: 8192 });
  }
  assert.deepEqual(finished, [{ openLife: true }]);
  assert.equal(session.size, 0);
  assert.deepEqual(requests.slice(-2).map(r => r.path), ['/api/service', '/api/apps/local_main/view/messages?roomId=main&limit=1']);
  assert.doesNotMatch(JSON.stringify(requests), /unsaved-remote-key/);
});

test('the wizard never borrows a saved custom key after switching from a keyless local server', async t => {
  const { root, click, input, requests } = await mount(t, true);
  await click('LM Studio');
  assert.equal(root.querySelector('#wizard-api-key'), null);
  await click('Custom');
  assert.equal(root.querySelector<HTMLInputElement>('#wizard-base-url')!.value, '');
  await input('wizard-base-url', 'http://127.0.0.1:1234/v1');
  await input('wizard-model-id', 'vision');
  assert.equal(root.querySelector('#wizard-key-hint code')?.textContent, 'CUSTOM_API_KEY');
  await click('Fetch models');
  await click('Test connection');
  await click('Save & continue');
  assert.ok(!requests.some(r => r.method === 'POST'));
  await input('wizard-api-key', 'entered-for-this-host');
  await input('wizard-base-url', 'http://127.0.0.1:8000/v1');
  assert.equal(root.querySelector<HTMLInputElement>('#wizard-api-key')!.value, '');
  await click('Test connection');
  assert.ok(!requests.some(r => r.method === 'POST'));
});

test('returning to a saved Ollama endpoint never replaces its credential with the local placeholder', async t => {
  const { root, click, input, requests } = await mount(t, true);
  await click('Online');
  await click('Local models');
  assert.equal(root.querySelector<HTMLInputElement>('#wizard-api-key')!.value, '');
  await input('wizard-model-id', 'installed');
  await click('Test connection');
  await click('Save & continue');
  for (const path of ['/api/test/model', '/api/onboarding/model']) {
    const body = requests.find(r => r.path === path)?.body;
    assert.ok(body && !('apiKey' in body));
    assert.equal(body.secretRevision, 'keys');
  }
  assert.equal(root.querySelector('.wizard-summary dd')?.textContent, 'River');
});

test('local endpoint descriptions are limited to loopback addresses without login details', () => {
  for (const url of ['http://localhost:11434/v1', 'http://127.0.0.1:8000', 'http://[::1]/']) assert.ok(isLocalEndpoint(url));
  for (const url of ['http://localhost.example', 'http://user@localhost', 'invalid', 'https://api.example']) assert.ok(!isLocalEndpoint(url));
});
