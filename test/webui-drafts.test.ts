import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { html, setLang } from '../src/webui/public/lib.js';
import { defaultFading } from '../src/memory-strength.js';
import { appContributions, type AppModelEntry } from '../src/webui/app-contributions.js';
import { installStaticPackageApp } from './packaged-apps.js';
import { canLeavePage } from '../src/webui/public/navigation.js';
import { AnalyticsPage } from '../src/webui/public/pages/analytics.js';
import { GalleryPage } from '../src/webui/public/pages/gallery.js';
import { AppsPage } from '../src/webui/public/pages/apps.js';
import { ConfigPage } from '../src/webui/public/pages/config.js';
import { ModelsPage } from '../src/webui/public/pages/models.js';
import { PromptWorkspace } from '../src/webui/public/pages/prompt.js';

const raw = {
  identity: { name: 'Before' },
  model: { provider: 'example', api: 'openai-completions', id: 'old-model', apiKeyEnv: 'MODEL_API_KEY' },
  policies: { conversations: {} },
  embedding: { enabled: false },
};

async function editor(t: TestContext, page: typeof ConfigPage | typeof ModelsPage | typeof GalleryPage | typeof AppsPage | typeof PromptWorkspace,
  request: (url: string, init: RequestInit) => Promise<Response>, overview = {}, initial = raw,
  providers: Array<{ id: string; name: string; api: string; baseUrl: string; apiKeyEnv: string }> = [],
  appModels: AppModelEntry[] = []) {
  const { document, window } = parseHTML('<html><body><main></main></body></html>');
  const mount = document.querySelector('main')!;
  const root = document.body;
  const globals = { document, window, addEventListener() {}, removeEventListener() {} };
  const original = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  t.after(() => {
    render(null, mount);
    for (const key of Object.keys(globals)) {
      if (original[key]) Object.defineProperty(globalThis, key, original[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/config' && init.method === 'GET' && !reads++) return Response.json({ raw: initial, appModels, systemTimeZone: 'Pacific/Auckland',
      effective: { timeZone: 'Pacific/Auckland', ...initial, embedding: { ...initial.embedding, apiKeyEnv: '' } }, hash: 'before' });
    if (url === '/api/secrets') return Response.json({ entries: providers.map(p => ({ name: p.apiKeyEnv, set: true, usedBy: [] })), revision: 'rev' });
    if (url === '/api/providers') return Response.json({ providers });
    if (url === '/api/catalog') return Response.json({ providers: [], models: [] });
    return request(url, init);
  });
  const update = async (run: () => void) => {
    await act(async () => { run(); await setImmediate(); });
    await act(() => setImmediate());
  };
  const field = (selector: string) => root.querySelector<HTMLInputElement>(selector)!;
  const enter = async (selector: string, value: string) => update(() => {
    const el = field(selector);
    el.value = value;
    el.dispatchEvent(new window.Event('input'));
  });
  const click = async (selector: string) => update(() => field(selector).click());
  await update(() => render(html`<${page} overview=${overview} />`, mount));
  return { root, update, enter, field, click };
}
const name = '[id="field-identity.name"]';
const policies = '[id="field-policies.conversations"]';

test('raw JSON diagnostics follow the UI language, retain the parser location and clear on correction', async t => {
  const Repair = () => html`<${ConfigPage} repairOnly />`;
  const { root, enter, update } = await editor(t, Repair, async () => assert.fail('Unexpected write'));
  const apply = () => update(() => root.querySelector('textarea.editor')!.closest('.card')!.querySelector<HTMLButtonElement>('button.primary')!.click());
  for (const lang of ['zh', 'en']) {
    setLang(lang);
    try {
      await enter('textarea.editor', '{\n "name": 1,\n}');
      await apply();
      const alert = root.querySelector('[role="alert"]')!.textContent!;
      if (lang === 'zh') {
        assert.match(alert, /第 3 行.*第 1 列/);
        assert.match(alert, /双引号|逗号/);
        assert.doesNotMatch(alert, /Expected/);
      } else assert.match(alert, /line 3 column 1/);
      await enter('textarea.editor', '{"name": 1}');
      await apply();
      assert.ok(!root.querySelector('[role="alert"]'));
    } finally { setLang('en'); }
  }
});

test('the recovery editor opens raw JSON and can switch to fields without a mounted router', async t => {
  const Repair = () => html`<${ConfigPage} repairOnly />`;
  const { root, click, field } = await editor(t, Repair, async () => assert.fail('Unexpected request'));
  assert.match(field('[role="tab"][aria-selected="true"]').textContent!, /Raw JSON/);
  await click('[role="tab"]:first-child');
  assert.match(field('[role="tab"][aria-selected="true"]').textContent!, /Settings/);
  assert.ok(root.querySelector('.config-search input'));
  assert.ok(!root.querySelector('.toc-links'), 'other panel pages cannot open during recovery');
});

test('configuration search includes desktop controls and clears unrelated selection until dismissed', async t => {
  const { root, enter, field } = await editor(t, ConfigPage, async () => assert.fail('Unexpected request'),
    { desktop: { desktop: true, version: '0.1.2' } });
  await enter('.config-search input', 'proxy');
  assert.ok(!root.querySelector('.toc .active'));
  assert.ok(field('#desktop-proxy-mode').closest('section:not([hidden])'));
  await enter('.config-search input', 'limits.tickMs');
  assert.ok(field('#desktop-proxy-mode').closest('section[hidden]'));
  assert.ok(field('[id="field-limits.tickMs"]').closest('section:not([hidden])'));
  await enter('.config-search input', '');
  assert.match(field('.toc .active').textContent!, /Identity/);
});

test('time zone picker saves a fixed zone and removes the override to follow the host again', async t => {
  const saved: unknown[] = [];
  const { root, update, click } = await editor(t, ConfigPage, async (url, init) => {
    if (url === '/api/config/check') return Response.json({ valid: true });
    assert.equal(url, '/api/config');
    assert.equal(init.method, 'PUT');
    saved.push(JSON.parse(String(init.body)).raw);
    return Response.json({ hash: 'saved' });
  });
  const picker = root.querySelector<HTMLSelectElement>('.choice select#field-timeZone')!;
  assert.match(picker.options[0]!.textContent!, /System \(Pacific\/Auckland\)/);
  assert.ok(picker.querySelector('option[value="UTC"]'));
  assert.equal(picker.querySelectorAll('option[value="Pacific/Auckland"]').length, 1);
  assert.ok(!root.querySelector('.savebar'));
  const choose = (zone: string) => update(() => {
    picker.querySelector<HTMLOptionElement>(`option[value="${zone}"]`)!.selected = true;
    picker.dispatchEvent(new window.Event('change'));
  });
  const save = async () => {
    await click('.savebar button.primary');
    await click('.modal-foot button.primary');
  };
  await choose('America/New_York');
  await save();
  await choose('');
  await save();
  assert.deepEqual(saved, [{ ...raw, timeZone: 'America/New_York' }, raw]);
});

test('the time zone picker retains a saved alias outside the standard list until reset', async t => {
  const initial = { ...raw, timeZone: 'US/Eastern' };
  const { root, click } = await editor(t, ConfigPage, async () => assert.fail('Unexpected request'), {}, initial);
  assert.ok(root.querySelector('#field-timeZone option[value="US/Eastern"]'));
  assert.ok(!root.querySelector('.savebar'));
  await click('[aria-label="Reset Time zone (IANA)"]');
  assert.deepEqual(JSON.parse(root.querySelector<HTMLTextAreaElement>('textarea.editor')!.value), raw);
});

test('memory fading has a bilingual settings group and saves only edited overrides', async t => {
  const initial = { ...raw, memory: { retentionDays: 45, fading: { highHalfLifeDays: 125 } } };
  const saved: unknown[] = [];
  const { root, enter, field, click, update } = await editor(t, ConfigPage, async (url, init) => {
    const draft = JSON.parse(String(init.body)).raw;
    if (url === '/api/config/check') return Response.json({ valid: true });
    assert.equal(url, '/api/config');
    assert.equal(init.method, 'PUT');
    saved.push(draft);
    return Response.json({ hash: 'saved' });
  }, {}, initial);
  const tab = Array.from(root.querySelectorAll<HTMLButtonElement>('.toc-advanced button')).find(button => button.textContent === 'Memory fading');
  assert.ok(tab);
  await update(() => tab.click());
  const selector = (name: string) => `[id="field-memory.fading.${name}"]`;
  const section = field(selector('normalHalfLifeDays')).closest('section:not([hidden])')!;
  assert.equal(section.querySelectorAll('input').length, Object.keys(defaultFading).length);
  for (const key of Object.keys(defaultFading)) assert.equal(field(selector(key)).type, 'number');
  assert.ok(field('[id="field-memory.retentionDays"]').closest('section[hidden]'));
  assert.match(section.textContent!, /cue to summary to full entry/);
  try {
    setLang('zh');
    await enter('.config-search input', '记忆曲线');
    assert.match(section.textContent!, /线索、大意、全文/);
    await enter('.config-search input', 'memory.fading.summaryThreshold');
    assert.equal(section.querySelectorAll('input').length, 1);
    assert.match(section.textContent!, /回忆清晰度/);
    await enter(selector('summaryThreshold'), '0.325');
    await enter('.config-search input', '');
    await enter(selector('lowHalfLifeDays'), '1.5');
    await enter(selector('useWeight'), '0');
    await click('.savebar button.primary');
    await click('.modal-foot button.primary');
  } finally { setLang('en'); }
  assert.deepEqual(saved, [{ ...initial, memory: { retentionDays: 45, fading: {
    highHalfLifeDays: 125, summaryThreshold: 0.325, lowHalfLifeDays: 1.5, useWeight: 0,
  } } }]);
});

test('a conflict cannot discard back to a stale configuration or authorize a second write', async t => {
  let writes = 0;
  const { root, enter, field, click } = await editor(t, ConfigPage, async (url, init) => {
    if (url === '/api/config/check') return Response.json({ valid: true });
    if (url === '/api/config' && init.method === 'GET') return Response.json({ hash: 'new', raw });
    if (url === '/api/oauth/deepseek/status') return Response.json({ status: 'signed_out' });
    writes++;
    return Response.json({ error: 'conflict' }, { status: 409 });
  });
  await enter(name, 'Keep this draft');
  await click('.savebar button.primary');
  await click('.modal-foot button.primary');
  assert.equal(field(name).value, 'Keep this draft');
  assert.equal(root.querySelectorAll('.savebar button').length, 1);
  assert.match(field('.savebar button').textContent!, /Load latest/);
  await enter(name, 'Before');
  assert.match(field('.savebar button').textContent!, /Load latest/);
  assert.equal(writes, 1);
});

test('prompt review keeps the draft on conflict, shows the updated diff and uses the save receipt', async t => {
  const builtin = 'Wait for a reply.';
  const saved = 'Edited\n' + builtin;
  const hashes: string[] = [];
  let reads = 0;
  const { root, enter, field, click } = await editor(t, PromptWorkspace, async (url, init) => {
    if (url.startsWith('/api/history')) return Response.json([]);
    assert.equal(url, '/api/prompt');
    if (init.method === 'GET') {
      if (++reads === 1) return Response.json({ text: builtin, hash: 'a' });
      if (reads === 2) return Response.json({ text: 'Other\n' + builtin, hash: 'b' });
      return Response.json({ error: 'Failed read after save' }, { status: 503 });
    }
    assert.equal(JSON.parse(String(init.body)).policy, saved);
    hashes.push(JSON.parse(String(init.body)).hash);
    if (hashes.length === 1) return Response.json({ error: 'version conflict' }, { status: 409 });
    return Response.json({ context: null, prompt: { text: saved, hasPolicy: true, hash: 'c' } });
  });
  await enter('textarea.editor', saved);
  await click('.editor-actions .primary');
  await click('.modal-foot .primary');
  assert.equal(field('.modal-foot .primary').disabled, true);
  await click('.modal-body [role="alert"] button');
  assert.equal(root.querySelector('.modal'), null);
  assert.equal(field('textarea.editor').value, saved);
  await click('.editor-actions .primary');
  assert.match(field('.modal').textContent!, /Other/);
  await click('.modal-foot .primary');
  assert.equal(reads, 2);
  assert.deepEqual(hashes, ['a', 'b']);
  assert.equal(field('textarea.editor').value, saved);
  assert.equal(field('.editor-actions .primary').disabled, true);
});

test('a legacy full template stays read-only until the operator confirms its removal', async t => {
  const template = 'Old instructions {{persona}}\n<!-- current-context -->';
  const { root, field, click } = await editor(t, PromptWorkspace, async (url, init) => {
    assert.equal(url, '/api/prompt');
    if (init.method === 'GET') return Response.json({ text: template, legacy: true, hasPolicy: true, hash: 'old' });
    assert.equal(init.method, 'DELETE');
    assert.deepEqual(JSON.parse(String(init.body)), { hash: 'old' });
    return Response.json({ prompt: { text: 'Original preferences', hasPolicy: true, hash: 'new' } });
  });
  assert.equal(root.querySelector('textarea'), null);
  assert.equal(field('.preview').textContent, template);
  await click('.row .ghost');
  assert.match(field('.modal').textContent!, /saved behavior preferences/);
  await click('.modal-foot .primary');
  assert.equal(field('textarea.editor').value, 'Original preferences');
  assert.equal(root.querySelector('.preview'), null);
});

test('an external policy switch preserves the draft without allowing it to replace a full template', async t => {
  let conflict = false;
  const { field, enter, click, root } = await editor(t, PromptWorkspace, async (url, init) => {
    assert.equal(url, '/api/prompt');
    if (init.method === 'GET') return Response.json(conflict
      ? { text: 'External template', hash: 'b', legacy: true } : { text: 'Default', hash: 'a' });
    conflict = true;
    return Response.json({ error: 'version conflict' }, { status: 409 });
  });
  await enter('textarea.editor', 'My own draft');
  await click('.editor-actions .primary');
  await click('.modal-foot .primary');
  await click('.modal-body [role="alert"] button');
  assert.equal(root.querySelector('textarea'), null);
  assert.match(root.textContent!, /External template/);
  assert.match(root.textContent!, /My own draft/);
  assert.ok(field('.row .ghost').disabled);
  await click('.note button.ghost');
  assert.doesNotMatch(root.textContent!, /My own draft/);
  assert.ok(!field('.row .ghost').disabled);
});

test('invalid JSON in an advanced field blocks saving the previous value and is reset by discard', async t => {
  const { enter, field, click, update } = await editor(t, ConfigPage, async () => assert.fail('Unexpected request'));
  await enter(name, 'Edited');
  await enter(policies, '{unfinished');
  await update(() => field(policies).dispatchEvent(new window.Event('blur')));
  assert.equal(field('.savebar button.primary').disabled, true);
  assert.equal(field(policies).getAttribute('aria-invalid'), 'true');
  await click('.savebar .ghost');
  assert.equal(field(policies).value, '{}');
  assert.equal(field(name).value, 'Before');
});

test('reviewing old config cannot authorize newer edits or erase edits made after a save', async t => {
  let finish!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { finish = resolve; });
  let checks = 0;
  const writes: unknown[] = [];
  const { root, enter, field, click, update } = await editor(t, ConfigPage, async (url, init) => {
    if (url === '/api/config/check') return ++checks === 1 ? delayed : Response.json({ valid: true });
    if (url === '/api/config' && init.method === 'PUT') {
      writes.push(JSON.parse(String(init.body)));
      return Response.json({ hash: 'saved' });
    }
    return Response.json({ error: 'An unnecessary reload failed' }, { status: 500 });
  });
  await enter(name, 'Checked');
  await click('.savebar button.primary');
  await enter(name, 'Changed during check');
  await update(() => finish(Response.json({ valid: true })));
  assert.ok(!root.querySelector('.modal-foot button.primary'));
  await click('.savebar button.primary');
  await click('.modal-foot button.primary');
  assert.equal(field(name).value, 'Changed during check');
  assert.ok(!root.querySelector('.savebar'));
  await enter(name, 'After');
  await click('.savebar button.primary');
  await click('.modal-foot button.primary');
  assert.deepEqual(writes, [
    { hash: 'before', secretRevision: 'rev', raw: { ...raw, identity: { name: 'Changed during check' } } },
    { hash: 'saved', secretRevision: 'rev', raw: { ...raw, identity: { name: 'After' } } },
  ]);
});

test('browsing model sources leaves the draft and its credential bindings alone', async t => {
  const model = { ...raw.model, baseUrl: 'https://gateway.example/v1', contextWindow: 65536 };
  const initial = { ...raw, model, review: { model: { ...model, baseUrl: 'https://other.example/v1' } } };
  const profile = { ...model, id: 'saved', name: model.provider };
  const { root, field, click, enter } = await editor(t, ModelsPage, async () => Response.json({}), {}, initial, [profile]);
  const browse = (source: string) => click(`.model-choice button[value="${source}"]`);
  for (const source of ['catalog', 'local', 'plan', 'endpoints']) {
    await browse(source);
    assert.equal(root.querySelector('.savebar')?.textContent, undefined, source);
    assert.ok(await canLeavePage());
  }
  assert.equal(field('[id="field-model.baseUrl"]').value, model.baseUrl);
  assert.equal(field('#model-models-key').value, model.apiKeyEnv);
  await enter('#model-models-id', 'edited');
  assert.match(field('.savebar').textContent!, /conflicting endpoints/);
  await browse('local');
  await browse('custom');
  assert.equal(field('#model-models-id').value, 'edited');
  assert.equal(field('[id="field-model.contextWindow"]').value, '65536');
  await browse('plan');
  await click('.savebar .ghost');
  assert.equal(field('#model-models-id').value, model.id);
  assert.ok(!root.querySelector('.savebar'));
});

test('sampling edits stay with their role, preserve gateway options and reset to model defaults', async t => {
  const model = { ...raw.model, baseUrl: 'https://gateway.example/v1' };
  const initial = { ...raw, model: { ...model, samplingParams: { temperature: 0.7, top_k: 30 } }, review: { model } };
  const checked: unknown[] = [];
  const { root, field, click, enter } = await editor(t, ModelsPage, async (url, init) => {
    if (url === '/api/config/check') checked.push(JSON.parse(String(init.body)).raw);
    return Response.json({});
  }, {}, initial);
  const main = '[id="field-model.samplingParams.temperature"]';
  const review = '[id="field-review.model.samplingParams.temperature"]';
  const topP = '[id="field-model.samplingParams.top_p"]';
  assert.equal(field(main).value, '0.7');
  assert.equal(field(review).value, '');
  await enter(review, '0');
  assert.equal(field(main).value, '0.7');
  await enter(review, '');
  assert.ok(!root.querySelector('.savebar'), 'clearing the last override removes the sampling object');
  await enter(topP, '1.1');
  assert.ok(field('.savebar .primary').disabled);
  assert.match(field('.savebar').textContent!, /Top P/);
  await enter(topP, '0.9');
  await enter('[id="field-model.samplingParams.presence_penalty"]', '-0.25');
  await click('[aria-label="Reset Temperature"]');
  await enter(review, '0');
  await click('.savebar .primary');
  assert.deepEqual(checked, [{ ...initial, model: { ...model, samplingParams: { top_k: 30, top_p: 0.9, presence_penalty: -0.25 } },
    review: { model: { ...model, samplingParams: { temperature: 0 } } } }]);
});

test('changing protocols clears incompatible sampling settings while browsing leaves the draft intact', async t => {
  const model = { ...raw.model, baseUrl: 'https://gateway.example/v1', samplingParams: { temperature: 0.4, frequency_penalty: 1 } };
  const { root, field, click, update } = await editor(t, ModelsPage, async () => Response.json({}), {}, { ...raw, model });
  const input = (key: string) => field(`[id="field-model.samplingParams.${key}"]`);
  const select = (api: string) => update(() => {
    const el = field('#model-models-api');
    Object.defineProperty(el, 'value', { configurable: true, value: api });
    el.dispatchEvent(new window.Event('change'));
  });
  await click('.model-choice button[value="plan"]');
  assert.ok(!input('temperature'));
  await click('.model-choice button[value="endpoints"]');
  assert.equal(input('temperature').value, '0.4');
  assert.ok(!root.querySelector('.savebar'));
  await select('openai-responses');
  assert.equal(input('temperature').value, '');
  assert.ok(input('top_p') && !input('frequency_penalty'));
  await select('google-generative-ai');
  assert.ok(input('temperature') && !input('top_p'));
  await select('openai-completions');
  assert.equal(input('frequency_penalty').value, '');
});

test('the first advanced field edit adopts the previewed model for review', async t => {
  const checked: unknown[] = [];
  const { root, click, field, enter, update } = await editor(t, ModelsPage, async (url, init) => {
    if (url === '/api/config/check') checked.push(JSON.parse(String(init.body)).raw.model);
    return Response.json({});
  });
  await click('.endpoint-choices button[value="local"]');
  const address = field('#model-models-base');
  await update(() => address.dispatchEvent(new window.Event('blur')));
  assert.ok(!root.querySelector('.savebar'));
  await enter('[id="field-model.contextWindow"]', '64000');
  assert.ok(root.querySelector('.savebar'));
  await enter('#model-models-id', 'local-vision');
  await click('.savebar .primary');
  assert.deepEqual(checked, [{
    provider: 'ollama-local', api: 'openai-completions', baseUrl: 'http://127.0.0.1:11434/v1',
    id: 'local-vision', apiKeyEnv: 'QIUYUE_LOCAL_NO_AUTH', input: ['text', 'image'], contextWindow: 64000, maxTokens: 8192,
  }]);
});

test('leaving an untouched local address does not rewrite it when switching sources', async t => {
  const model = { ...raw.model, provider: 'ollama-local', baseUrl: 'http://127.0.0.1:11434/', apiKeyEnv: 'QIUYUE_LOCAL_NO_AUTH' };
  const { root, field, click, update } = await editor(t, ModelsPage, async () => Response.json({}), {}, { ...raw, model });
  await update(() => field('#model-models-base').dispatchEvent(new window.Event('blur')));
  await click('.endpoint-choices button[value="custom"]');
  await click('.endpoint-choices button[value="local"]');
  assert.equal(field('#model-models-base').value, model.baseUrl);
  assert.ok(!root.querySelector('.savebar'));
});

test('leaving keyless local mode cannot pair the old URL or a new draft with a different saved credential', async t => {
  const api = 'openai-completions';
  const a = 'http://127.0.0.1:11434/v1', b = 'http://127.0.0.1:9050/v1';
  const profile = { id: 'saved-b', name: 'custom', baseUrl: b, api, apiKeyEnv: 'CUSTOM_API_KEY' };
  const initial = { ...raw, model: { provider: 'ollama-local', api, id: 'vision', baseUrl: a, apiKeyEnv: 'QIUYUE_LOCAL_NO_AUTH' } };
  const requests: string[] = [];
  const { root, enter, field, update } = await editor(t, ModelsPage, async (url, init) => {
    if (url === '/api/setup/local-probes') return Response.json({ probes: [{ id: 'ollama', baseUrl: a, models: ['vision'] }] });
    if (url === '/api/models/resolve') return Response.json({ readiness: { problems: [] }, main: {}, review: {} });
    requests.push(url);
    const body = JSON.parse(String(init.body));
    assert.equal(body.configHash, 'before');
    assert.equal(body.secretRevision, 'rev');
    if (body.provider) assert.equal(body.providerId, 'custom');
    const target = body.provider ?? body.model;
    assert.equal(target.baseUrl, b);
    assert.equal(target.apiKeyEnv, profile.apiKeyEnv);
    return Response.json({ ok: true, models: ['vision'], checks: {} });
  }, {}, initial, [profile]);
  const select = (selector: string, value: string) => update(() => {
    const el = field(selector);
    Object.defineProperty(el, 'value', { configurable: true, value });
    el.dispatchEvent(new window.Event('change'));
  });
  const buttons = () => [...root.querySelectorAll<HTMLButtonElement>('.model-editor button, .savebar button.primary')]
    .filter(b => ['List', 'Send a test request', 'Probe capabilities', 'Review and save…'].includes(b.textContent!.trim()));
  const blocked = () => {
    assert.equal(buttons().length, 4);
    assert.ok(buttons().every(button => button.disabled));
  };
  const base = '[id="field-model.baseUrl"]', key = '[id="field-model.apiKeyEnv"]';
  await update(() => field('.endpoint-choices button[value="custom"]').click());
  assert.equal(field(base).value, '');
  assert.equal(field(key).value, '');
  await enter('#model-models-id', 'vision');
  await enter(base, a);
  blocked();
  await enter(key, profile.apiKeyEnv);
  blocked();
  await enter(base, b);
  assert.equal(field(key).value, '');
  blocked();
  assert.deepEqual(requests, []);
  await select('.model-choice select', profile.id);
  for (const label of ['List', 'Send a test request', 'Probe capabilities']) {
    const action = buttons().find(button => button.textContent!.trim() === label)!;
    assert.ok(!action.disabled);
    await update(() => action.click());
  }
  assert.deepEqual(requests, ['/api/providers/models', '/api/test/model', '/api/probe/model']);
  await enter(base, a);
  assert.equal(field(key).value, '');
  blocked();
});

test('late model tests do not label another endpoint as verified', async t => {
  let finish!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { finish = resolve; });
  const { root, enter, update } = await editor(t, ModelsPage, async url => {
    if (url === '/api/test/model') return delayed;
    return Response.json({ error: 'No assignments' }, { status: 400 });
  });
  const test = [...root.querySelectorAll('button')].find(b => b.textContent?.includes('Send a test request'));
  assert.ok(test);
  await update(() => test.click());
  await enter('[list="model-models"]', 'changed-model');
  await update(() => finish(Response.json({ text: 'old-test-response', ms: 20 })));
  assert.doesNotMatch(root.textContent!, /old-test-response/);
  assert.equal(test.disabled, false);
});

test('pricing previews default unquoted cache rates to zero for existing and new models', async t => {
  const Pricing = () => html`<${AnalyticsPage} subtab="pricing" />`;
  const previous = { input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5 };
  const quotes = [
    { key: 'gateway/one', source: 'openrouter', modelId: 'vendor/one', rate: { input: 1.5, cacheRead: 0.075, output: 7.5 } },
    { key: 'gateway/two', source: 'provider', modelId: 'two', rate: { input: 2, cacheWrite: 0, output: 8 } },
  ];
  const saved: unknown[] = [];
  const { root, field, click } = await editor(t, Pricing, async (url, init) => {
    if (url.startsWith('/api/model-usage')) return Response.json({ modelGroups: [{ provider: 'gateway', model: 'two' }] });
    if (url === '/api/pricing/lookup') {
      const { models } = JSON.parse(String(init.body));
      return Response.json({ results: quotes.filter(item => models.includes(item.key)) });
    }
    assert.equal(url, '/api/pricing');
    if (init.method === 'GET') return Response.json({ currency: 'USD', models: { 'gateway/one': previous } });
    saved.push(JSON.parse(String(init.body)));
    return Response.json(saved[0]);
  });
  const fetchRate = '.pricing-rates button.ghost';
  const write = '[aria-label="gateway/one · Cache write / 1M"]';
  await click(fetchRate);
  assert.match(root.querySelector('.modal-body')?.textContent ?? '', /Cache write 0 \(unlisted\)/, 'resetting the old cache rate requires confirmation');
  await click('.modal-foot button.ghost');
  assert.equal(field(write).value, '1.5');
  await click(fetchRate);
  await click('.modal-foot button.primary');
  assert.equal(field(write).value, '0');
  await click('.pricing-note button:not(.ghost)');
  assert.equal(field('[aria-label="gateway/two · Cache read / 1M"]').value, '0');
  const defaults = [...root.querySelectorAll('.pricing-rates td[data-label] .muted')];
  assert.deepEqual(defaults.map(note => note.parentElement!.dataset.label), ['Cache write / 1M', 'Cache read / 1M']);
  assert.equal(saved.length, 0);
  await click('.card button.primary');
  assert.deepEqual(saved, [{ currency: 'USD', models: {
    'gateway/one': { ...previous, cacheWrite: 0 },
    'gateway/two': { input: 2, cacheRead: 0, cacheWrite: 0, output: 8 },
  } }]);
});

test('a failed gallery request has a functional retry and the empty gallery has no dead pager', async t => {
  let reads = 0;
  const { click, root } = await editor(t, GalleryPage, async () => ++reads === 1
    ? Response.json({ error: 'Disconnected' }, { status: 503 })
    : Response.json({ items: [], total: 0, stats: { total: 0, bytes: 0 } }));
  await click('.error-card button');
  assert.equal(reads, 2);
  assert.ok(root.querySelector('.empty-box'));
  assert.ok(!root.querySelector('.gallery-pagination'));
});

const drawing = { id: 'rain', title: 'Rain', description: 'Street', tags: ['sky'], note: '', sources: [], uses: [], revision: 3,
  favorite: false, archived: false, references: [{ drawingId: 'cloud' }] };
const gallery = { items: [drawing], total: 1, stats: { total: 1 } };

test('gallery keeps undescribed works filterable and warns only about missing originals', async t => {
  let missing = 0;
  let query = new URLSearchParams();
  const { root, field, update, click } = await editor(t, GalleryPage, async url => {
    query = new URL(url, 'http://localhost').searchParams;
    return Response.json({
      items: [{ ...drawing, description: '', prompt: 'Rainy street', needsDescription: true, available: !missing }],
      total: 1, stats: { total: 1, bytes: 1024, needsDescription: 1, missing },
    });
  });
  assert.ok(!root.querySelector('.note.warn'));
  assert.equal(field('.gallery-card-copy p').textContent, 'Rainy street');
  assert.doesNotMatch(field('.gallery-card').textContent!, /No description yet/);
  setLang('zh');
  try {
    await update(() => {
      const option = root.querySelector<HTMLOptionElement>('option[value="undescribed"]')!;
      option.selected = true;
      option.closest('select')!.dispatchEvent(new window.Event('change'));
    });
    assert.equal(query.get('needsDescription'), 'true');
    assert.equal(field('.gallery-filters .selected').textContent, '无描述');
    assert.doesNotMatch(root.textContent!, /待补描述|待描述/);
    missing = 1;
    await click('.page-head-actions button');
    assert.equal(field('.note.warn').textContent!.trim(), '1 件作品缺失原图');
  } finally { setLang('en'); }
});

test('gallery deletion uses a separate confirmation, cancels safely and submits the displayed revision once', async t => {
  const deletes: unknown[] = [];
  const { click, root, update, field } = await editor(t, GalleryPage, async (url, init) => {
    if (init.method === 'DELETE') { deletes.push(JSON.parse(String(init.body))); return Response.json({}); }
    return Response.json(url === '/api/gallery/rain' ? drawing : gallery);
  }, { daemon: { running: true } });
  await click('.gallery-card');
  await click('.gallery-modal .modal-foot .danger');
  assert.match(field('.confirm-choice').textContent!, /Permanently/);
  await click('.confirm-choice .modal-foot .ghost');
  assert.equal(deletes.length, 0);
  await click('.gallery-modal .modal-foot .danger');
  const confirm = field('.confirm-choice .danger');
  await update(() => { confirm.click(); confirm.click(); });
  assert.deepEqual(deletes, [{ revision: 3 }]);
  assert.ok(!root.querySelector('.modal'));
});

test('gallery changes survive cancelled dismissal, navigation, failed save and reload until explicitly discarded', async t => {
  const { click, root, update, field, enter } = await editor(t, GalleryPage, async (url, init) => {
    if (init.method === 'PUT') return Response.json({ error: 'Revision conflict' }, { status: 409 });
    if (url === '/api/gallery/cloud') return Response.json({ ...drawing, title: 'Cloud' });
    return Response.json(url === '/api/gallery/rain' ? drawing : gallery);
  }, { daemon: { running: true } });
  const desc = '#gallery-edit textarea';
  await click('.gallery-card');
  await enter(desc, 'New');
  await click('.gallery-modal .card-head button');
  assert.ok(root.querySelector('.confirm-choice'));
  await click('.confirm-choice .modal-foot .ghost');
  assert.equal(field(desc).value, 'New');
  const leave = canLeavePage();
  await click('.confirm-choice .modal-foot .ghost');
  assert.equal(await leave, false);
  await update(() => field('#gallery-edit').dispatchEvent(new window.Event('submit')));
  assert.match(field('[role=alert]').textContent!, /Revision conflict/);
  await click('[role=alert] button');
  await click('.confirm-choice .modal-foot .ghost');
  assert.equal(field(desc).value, 'New');
  await enter(desc, drawing.description);
  assert.equal(await canLeavePage(), true);
  await enter('#gallery-edit input', 'Changed');
  await click('.gallery-refs button');
  await click('.confirm-choice .modal-foot .ghost');
  assert.equal(field('#gallery-edit input').value, 'Changed');
  await click('.gallery-refs button');
  await click('.confirm-choice .danger');
  assert.equal(field('#gallery-edit input').value, 'Cloud');
  assert.equal(await canLeavePage(), true);
});

test('editing permissions keeps app drafts mounted, writes only tools and advances only to the acknowledged hash', async t => {
  const writes: { hash: string; tools?: unknown; settings?: { nested: { label: string } } }[] = [];
  const account = { platform: 'local' };
  const instance = { instanceId: 'room', appId: 'local-chat', name: 'Chat', enabled: true, accountId: 'local', hasCatalog: true,
    configured: true, traits: { account }, rawSettings: { nested: { label: 'Morning' } } };
  const properties = { nested: { type: 'object', properties: { label: { type: 'string' } } }, options: { type: 'object' } };
  const template = { id: 'local-chat', traits: { account }, manifest: { id: 'local-chat', name: 'Chat', configSchema: { properties } } };
  const { enter, field, click, update, root } = await editor(t, AppsPage, async (url, init) => {
    if (url === '/api/apps') return Response.json({ configHash: writes.length ? 'concurrent' : 'base', instances: [instance], templates: [template] });
    if (url.endsWith('/catalog')) return Response.json({ actions: [{ name: 'post' }] });
    if (init.method === 'PUT') {
      writes.push(JSON.parse(String(init.body)));
      return writes.length === 1 ? Response.json({ hash: 'permission' }) : Response.json({ error: 'Conflict' }, { status: 409 });
    }
    return Response.json({});
  });
  const button = (label: string) => update(() => [...[...root.querySelectorAll('.modal')].at(-1)!.querySelectorAll('button')]
    .find(b => b.textContent?.trim() === label)!.click());
  await click('.app-card-foot button');
  await t.waitFor(() => assert.ok(field('#edit-account')));
  await enter('#edit-account', 'evening');
  await enter('#edit-room-nested-label', 'Sunset');
  await enter('#edit-room-options', '{');
  await button('Tool permissions…');
  await t.waitFor(() => assert.ok(field('.perm-bulk-bar')));
  await button('Deny all');
  await button('Cancel');
  assert.equal(field('#edit-account').value, 'evening');
  assert.equal(field('#edit-room-options').value, '{');
  assert.equal(field('.modal-foot .primary').disabled, true);
  assert.equal(writes.length, 0);
  await enter('#edit-room-options', '{}');
  await button('Tool permissions…');
  await button('Deny all');
  await button('Save permissions');
  assert.deepEqual([...writes], [{ hash: 'base', tools: { allow: [], deny: [] } }]);
  assert.equal(field('#edit-room-nested-label').value, 'Sunset');
  await button('Tool permissions…');
  assert.match([...root.querySelectorAll('.modal')].at(-1)!.textContent!, /0 of 1 allowed/);
  await button('Cancel');
  await button('Save settings');
  assert.equal(writes.length, 2);
  const settings = writes.at(-1)!;
  assert.equal(settings.hash, 'permission');
  assert.ok(!('tools' in settings));
  assert.equal(settings.settings?.nested.label, 'Sunset');
  assert.equal(field('#edit-account').value, 'evening');
  assert.match(root.textContent!, /Conflict/);
});

test('Chinese app editors preserve third-party metadata even for familiar field names', async t => {
  const properties = { timeoutMs: { title: 'Custom deadline', type: 'integer', description: 'Vendor-specific instructions' } };
  const template = { id: 'vendor', manifest: { id: 'vendor', name: 'Vendor', configSchema: { properties } } };
  const instance = { instanceId: 'vendor', appId: 'vendor', name: 'Vendor', configured: true, enabled: false };
  const { click, root } = await editor(t, AppsPage, async url => Response.json(url === '/api/apps'
    ? { instances: [instance], templates: [template] } : {}));
  setLang('zh');
  try {
    await click('.app-card-foot button');
    await t.waitFor(() => assert.ok(root.querySelector('#edit-vendor-timeoutMs')));
    const field = root.querySelector('#edit-vendor-timeoutMs')!.closest('.field')!;
    assert.match(field.textContent!, /Custom deadline/);
    assert.match(field.textContent!, /Vendor-specific instructions/);
  } finally { setLang('en'); }
});

test('application polling does not cancel a slow initial load or flag a disabled app as missing a key', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let reads = 0, finish!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { finish = resolve; });
  const { root, update } = await editor(t, AppsPage, async url => {
    if (url === '/api/apps') { reads++; return delayed; }
    return Response.json({});
  });
  await update(() => t.mock.timers.tick(4500));
  assert.equal(reads, 1);
  await update(() => finish(Response.json({
    templates: [], instances: [{ appId: 'example', name: 'Example', instanceId: 'sample', enabled: false,
      state: 'disabled', tokenEnv: 'EXAMPLE_API_KEY', tokenStatus: { set: false } }],
  })));
  assert.ok(root.querySelector('.app-card'));
  assert.doesNotMatch(root.querySelector('.app-card')!.textContent!, /Credential missing/);
});


test('new embedding drafts list and test with the default key or the current explicit key after reset', async t => {
  const sent: string[] = [];
  const { root, enter, update, field } = await editor(t, ModelsPage, async (url, init) => {
    if (url === '/api/models/resolve') return Response.json({ error: 'No assignment' }, { status: 400 });
    const body = JSON.parse(String(init.body));
    sent.push((body.provider ?? body.embedding).apiKeyEnv);
    return Response.json({ models: [], dimensions: 2, ms: 0 });
  });
  await enter('[id="field-embedding.baseUrl"]', 'https://test.invalid/v1');
  const card = field('[id="field-embedding.baseUrl"]').closest('.card')!;
  const trigger = (name: string) => update(() => [...card.querySelectorAll('button')].find(b => b.textContent?.trim() === name)!.click());
  const key = '[id="field-embedding.apiKeyEnv"]';
  await trigger('List models');
  await trigger('Test');
  assert.deepEqual(sent, ['MODEL_API_KEY', 'MODEL_API_KEY']);
  assert.match(root.textContent!, /MODEL_API_KEY/);
  await enter(key, 'OTHER_KEY');
  await trigger('List models');
  await enter(key, '');
  await trigger('List models');
  assert.deepEqual(sent.slice(-2), ['OTHER_KEY', 'MODEL_API_KEY']);
});


function modelFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'app-model-ui-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('turning off drawing can be saved without reauthorizing a conflicting review key', async t => {
  const review = { ...raw.model, api: 'anthropic-messages', baseUrl: 'https://gateway.example', apiKeyEnv: 'REVIEW_KEY' };
  const profile = { id: 'chat', name: review.provider, api: 'openai-completions', baseUrl: review.baseUrl + '/v1', apiKeyEnv: review.apiKeyEnv };
  const drawing = { app: 'drawing', enabled: true, tokenEnv: 'DRAW_KEY', settings: { baseUrl: 'https://drawing.example/v1', model: 'image' } };
  const initial = { ...raw, review: { model: review }, apps: { drawing } };
  const submissions: unknown[] = [];
  const { root, field, update, click, enter } = await editor(t, ModelsPage, async (url, init) => {
    if (url === '/api/config/check' || url === '/api/config') {
      submissions.push(JSON.parse(String(init.body)).raw);
      return Response.json(url === '/api/config/check' ? { valid: true } : { hash: 'saved' });
    }
    return Response.json({});
  }, {}, initial, [profile], appContributions(initial, modelFixture(t)).appModels);
  await update(() => {
    const toggle = field('#drawing-app-enabled');
    toggle.checked = false;
    toggle.dispatchEvent(new window.Event('change'));
  });
  assert.ok(!field('.savebar .primary').disabled, field('.savebar').textContent!);
  await click('.savebar .primary');
  await click('.modal-foot .primary');
  const expected = { ...initial, apps: { drawing: { ...drawing, enabled: false } } };
  assert.deepEqual(submissions, [expected, expected]);
  assert.ok(!root.querySelector('.savebar'));
  const reviewCard = field('#review-model-models-id').closest('.model-editor')!;
  assert.ok(reviewCard.querySelector<HTMLButtonElement>('button.primary')!.disabled);
  await enter('#review-model-models-id', 'another-model');
  assert.ok(field('.savebar .primary').disabled);
  assert.match(field('.savebar').textContent!, /Review.*REVIEW_KEY.*conflicting endpoints/i);
});

test('search reranking shows generic formats without rewriting an old setting until it is changed', async t => {
  for (const [legacy, format, other] of [['standard', 'flat', 'nested'], ['dashscope', 'nested', 'flat']] as const) {
    await t.test(legacy, async st => {
      const searchRerank = { enabled: true, api: legacy, model: 'search', url: 'https://search.example/rerank', apiKeyEnv: 'SEARCH_KEY' };
      const initial = { ...raw, embedding: { enabled: true, searchRerank } };
      const checked: string[] = [];
      const { root, field, click, enter, update } = await editor(st, ModelsPage, async (url, init) => {
        if (url === '/api/config/check') checked.push(JSON.parse(String(init.body)).raw.embedding.searchRerank.api);
        return Response.json({});
      }, {}, initial);
      const select = field('[id="field-embedding.searchRerank.api"]');
      const labels = select.closest('.choice-segments')!;
      assert.deepEqual([...select.querySelectorAll('option')].map(option => option.value), ['flat', 'nested']);
      assert.equal(labels.querySelector('.selected')?.textContent, format === 'flat' ? 'Flat' : 'Nested');
      assert.ok(!root.querySelector('.savebar'));
      await enter('[id="field-embedding.searchRerank.model"]', 'updated');
      await click('.savebar .primary');
      await update(() => {
        Object.defineProperty(select, 'value', { configurable: true, value: other });
        select.dispatchEvent(new window.Event('change'));
      });
      await click('.savebar .primary');
      assert.deepEqual(checked, [legacy, other]);
    });
  }
});

test('retrieval settings use draft inheritance, independent search credentials and fresh embedding test options', async t => {
  const embedding = { enabled: true, baseUrl: 'https://embed.example/v1', model: 'vector', dimensions: 512, apiKeyEnv: 'EMB_KEY',
    rerank: { enabled: true, model: 'chat', baseUrl: 'https://chat.example/v1', apiKeyEnv: 'CHAT_KEY' },
    searchRerank: { enabled: true, model: 'search', url: 'https://search.example/rerank', apiKeyEnv: 'SEARCH_KEY' } };
  const sent: any[] = [];
  const { root, enter, click, field, update } = await editor(t, ModelsPage, async (url, init) => {
    if (url === '/api/models/resolve') return Response.json({}, { status: 400 });
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ dimensions: 3, ms: 4 });
  }, {}, { ...raw, embedding });
  const key = (name: string) => `[id="field-embedding.${name}"]`;
  const test = (name: string) => update(() => field(key(name)).closest('.card')!.querySelector<HTMLButtonElement>('.card-head button:last-child')!.click());
  await test('searchRerank.enabled');
  assert.deepEqual(sent.shift(), { role: 'searchRerank', configHash: 'before', secretRevision: 'rev' });
  for (const name of ['rerank.baseUrl', 'rerank.apiKeyEnv', 'dimensions']) await enter(key(name), '');
  await enter(key('apiKeyEnv'), 'OTHER_KEY');
  await enter(key('baseUrl'), 'https://new.example/v1');
  assert.equal(field(key('rerank.baseUrl')).placeholder, 'https://new.example/v1');
  assert.equal(field(key('rerank.apiKeyEnv')).placeholder, 'OTHER_KEY');
  assert.equal(field(key('searchRerank.apiKeyEnv')).value, 'SEARCH_KEY');
  assert.ok(!root.querySelector(key('searchRerank.temperature')));
  assert.doesNotMatch(root.textContent!, /Test passed/);
  await test('dimensions');
  assert.deepEqual(sent.shift(), { embedding: { model: 'vector', baseUrl: 'https://new.example/v1', apiKeyEnv: 'OTHER_KEY' } });
  await enter(key('rerank.temperature'), '0');
  await enter(key('rerank.allowed_openai_params'), 'thinking\ntemperature');
  await click('.savebar .primary');
  assert.deepEqual(sent.shift().raw.embedding.rerank, { enabled: true, model: 'chat', temperature: 0, allowed_openai_params: ['thinking', 'temperature'] });
});

test('the drawing model picker lists using a cleared override’s fallback only after saving', async t => {
  for (const apiKeyEnv of ['NEW_DRAW', undefined]) await t.test(apiKeyEnv ?? 'default', async st => {
    const sent: string[] = [];
    const initial = { ...raw, model: { ...raw.model, apiKeyEnv: 'PRIMARY_KEY' },
      apps: { drawing: { tokenEnv: 'OLD_DRAW', settings: { baseUrl: 'https://fixture.invalid', apiKeyEnv } } } };
    const { root, update, enter, field, click } = await editor(st, ModelsPage, async (url, init) => {
      if (url === '/api/config/check') return Response.json({ valid: true });
      if (url === '/api/config') {
        assert.ok(!Object.hasOwn(JSON.parse(String(init.body)).raw.apps.drawing, 'tokenEnv'));
        return Response.json({ hash: 'saved' });
      }
      if (url === '/api/providers/models') {
        sent.push(JSON.parse(String(init.body)).provider.apiKeyEnv);
        return Response.json({ models: [] });
      }
      return Response.json({ error: 'No assignment' }, { status: 400 });
    }, {}, initial, [], appContributions(initial, modelFixture(st)).appModels);
    const key = '#drawing-app-token';
    const button = [...field(key).closest('.card')!.querySelectorAll('button')].find(b => b.textContent?.trim() === 'List models')!;
    await update(() => button.click());
    await enter(key, '');
    assert.equal(field(key).getAttribute('placeholder'), apiKeyEnv ?? 'MODEL_API_KEY');
    assert.ok(button.disabled);
    await update(() => button.click());
    assert.deepEqual(sent, ['OLD_DRAW']);
    await click('.savebar button.primary');
    await click('.modal-foot button.primary');
    assert.ok(!button.disabled);
    await update(() => button.click());
    assert.deepEqual(sent, ['OLD_DRAW', apiKeyEnv ?? 'MODEL_API_KEY']);
    assert.ok(root.querySelector(key));
  });
});

test('speech model deep links, provider discovery, schema controls and saves stay scoped to the selected instance', async t => {
  const dir = modelFixture(t);
  installStaticPackageApp(join(dir, 'apps'), 'voice-tts');
  const voice = { app: 'voice-tts', enabled: true, tools: { deny: ['send'] },
    settings: { voice: 'original', requestsPerDay: 12, model: 'v1', apiKeyEnv: 'VENDOR_KEY' } };
  const initial = { ...raw, apps: { voice_a: voice, voice_b: { ...voice, settings: { ...voice.settings, voice: 'other' } } } };
  const profile = { id: 'speech', name: 'Speech service', baseUrl: 'https://voice.example/v1', api: 'openai-completions', apiKeyEnv: 'SPEECH_KEY' };
  const providers = [profile, { ...profile, id: 'other', api: 'anthropic-messages', apiKeyEnv: 'OTHER_KEY' },
    { ...profile, id: 'plan', apiKeyEnv: 'OPENAI_CHATGPT_OAUTH' }, { ...profile, id: 'oauth', apiKeyEnv: 'DEEPSEEK_PLATFORM_OAUTH' }];
  const saved: unknown[] = [], listings: unknown[] = [];
  const role = 'app:voice_a:speech';
  const Speech = () => html`<${ModelsPage} subtab=${role} />`;
  const { root, update, field, enter, click } = await editor(t, Speech, async (url, init) => {
    if (url === '/api/config/check') return Response.json({ valid: true });
    if (url === '/api/config') {
      saved.push(JSON.parse(String(init.body)).raw);
      return Response.json({ hash: 'after' });
    }
    if (url === '/api/providers/models') {
      listings.push(JSON.parse(String(init.body)));
      return Response.json({ models: ['v2', 'v3'] });
    }
    return Response.json({});
  }, {}, initial, providers, appContributions(initial, dir).appModels);
  assert.equal(field('.model-tabs [aria-selected="true"]').textContent, 'Speech synthesis · voice_a');
  assert.match(field('.model-tabs').textContent!, /Speech synthesis · voice_b/);
  const input = (key: string) => `[id="${role}-app-${key}"]`;
  const card = field(input('model')).closest('.card')!;
  const list = [...card.querySelectorAll('button')].find(b => b.textContent?.trim() === 'List models')!;
  assert.ok(list.disabled);
  const select = card.querySelector<HTMLSelectElement>('.card-head select')!;
  assert.deepEqual([...select.options].map(option => option.value), ['', profile.id]);
  await update(() => {
    select.querySelector<HTMLOptionElement>('[value="speech"]')!.selected = true;
    select.dispatchEvent(new window.Event('change'));
  });
  assert.equal(field(input('url')).value, profile.baseUrl);
  assert.equal(field(input('token')).value, profile.apiKeyEnv);
  await enter(input('model'), 'v2');
  const extra = '[id="app-model:voice_a:speech-voice"]';
  await t.waitFor(() => assert.ok(field(extra)));
  await enter(extra, 'alto');
  assert.ok(list.disabled, 'an unsaved URL and credential may not list models');
  await click('.savebar button.primary');
  await click('.modal-foot button.primary');
  assert.deepEqual(saved, [{ ...initial, apps: { ...initial.apps, voice_a: { ...voice, tokenEnv: profile.apiKeyEnv,
    settings: { ...voice.settings, baseUrl: profile.baseUrl, model: 'v2', voice: 'alto' } } } }]);
  assert.ok(!list.disabled);
  await update(() => list.click());
  assert.deepEqual(listings, [{ provider: { ...profile, id: role, name: role }, providerId: role, configHash: 'after', secretRevision: 'rev' }]);
  assert.ok(card.querySelector('datalist option[value="v2"]'));
  assert.equal(root.querySelectorAll('datalist option[value="v2"]').length, 1);
  assert.match(field('.table-wrap').textContent!, /Speech synthesis · voice_a/);
  await enter(input('url'), 'https://changed.example');
  assert.ok(list.disabled);
  assert.equal(card.querySelector('datalist option'), null);
});

test('a manual app role edits its own nonstandard fields and cannot list models', async t => {
  const dir = modelFixture(t);
  const pkg = join(dir, 'apps', 'custom');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'app.json'), JSON.stringify({
    id: 'custom', apiVersion: 3, traits: { credential: { precedence: 'token-first' } },
    configSchema: { type: 'object', properties: { engine: { type: 'string' }, service: { type: 'string' } } },
    contributes: { models: [{ id: 'main', title: { en: 'Voice', zh: '声音' }, capability: 'voice', protocol: 'manual',
      bindings: { model: 'settings.engine', baseUrl: 'settings.service', credential: 'tokenEnv' } }] },
  }));
  writeFileSync(join(pkg, 'index.mjs'), 'throw new Error("Offline discovery must not load this")');
  const initial = { ...raw, apps: { custom: false } };
  const checked: unknown[] = [];
  const { field, enter, click } = await editor(t, ModelsPage, async (url, init) => {
    if (url === '/api/config/check') checked.push(JSON.parse(String(init.body)).raw);
    return Response.json({});
  }, {}, initial, [], appContributions(initial, dir).appModels);
  const id = (key: string) => `[id="app:custom:main-app-${key}"]`;
  assert.equal(field('.model-tabs [aria-selected="true"]').textContent, 'Primary');
  const card = field(id('url')).closest('.card')!;
  assert.equal(card.querySelector('.card-head select, datalist'), null);
  assert.doesNotMatch(card.textContent!, /List models/);
  await enter(id('url'), 'https://manual.example');
  await enter(id('model'), 'manual-engine');
  await click('.savebar button.primary');
  assert.deepEqual(checked, [{ ...initial, apps: { custom: { app: 'custom', enabled: false,
    settings: { engine: 'manual-engine', service: 'https://manual.example' } } } }]);
});

test('the Gallery opens an offline instance collection with verified previews, usage outcomes and filtered search', async t => {
  const title = { zh: '乐曲', en: 'Tracks' };
  const collection = { instanceId: 'home', appId: 'studio', id: 'tracks', kind: 'audio', title };
  const overview = { appCollections: [collection], daemon: { running: false } };
  const Page = () => html`<${GalleryPage} overview=${overview} subtab="collection" detail="home:tracks" />`;
  const id = 'resource:' + crypto.randomUUID();
  const requests: string[] = [];
  const { root, click, enter, update } = await editor(t, Page, async url => {
    requests.push(url);
    return Response.json({ items: [{ title: 'Rain', preview: 'audio', id, origins: ['original'], createdAt: 55,
      uses: [{ at: 56, actionId: 'outgoing', status: 'unknown' }] }], total: 1, nextOffset: null });
  });
  assert.match(requests[0]!, /^\/api\/collections\/home\/tracks\?/);
  assert.ok(root.querySelector('a[href="#/gallery"]'));
  assert.equal(root.querySelector('a[aria-current="page"]')?.getAttribute('href'), '#/gallery/collection/home:tracks');
  await enter('.gallery-search', 'rain');
  await update(() => root.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
  assert.match(requests.at(-1)!, /query=rain/);
  await click('button.gallery-card');
  assert.equal(root.querySelector('audio')?.getAttribute('src'), '/api/collections/home/tracks/' + encodeURIComponent(id) + '/media');
  assert.match(root.querySelector('.gallery-history')!.textContent!, /Unconfirmed/);
});
