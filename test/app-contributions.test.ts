import assert from 'node:assert/strict';
import test from 'node:test';
import { validateAppManifest, type AppContributions, type AppModelContribution } from '@qiuyue-os/app-sdk';

const title = { en: 'Narration', zh: '旁白' };
const model: AppModelContribution = {
  id: 'narrator', title, capability: 'speech-synthesis', protocol: 'openai-compatible',
  bindings: { model: 'settings.engine', baseUrl: 'settings.endpoint', credential: 'tokenEnv' },
  fields: ['speed'],
};
const view = { id: 'clips', title: 'Clips', layout: 'audio', manageCommand: 'view', mediaCommand: 'read_media' } as const;
const link = { id: 'open', title, view: 'clips' };
const action = { id: 'sync', title, command: 'action_sync', confirm: { en: 'Sync clips?', zh: '同步音频？' } } as const;
const contributes: AppContributions = {
  models: [model], settings: [{ id: 'playback', title, fields: ['speed'] }],
  views: [view], navigation: [link], widgets: [link], actions: [action],
};
const base = {
  id: 'narrator', apiVersion: 3,
  traits: { multiInstance: true, credential: { aliasField: 'keyName', precedence: 'token-first' } },
  configSchema: {
    type: 'object',
    properties: {
      engine: { type: 'string' }, endpoint: { type: 'string' }, speed: { type: 'number' },
      keyName: { type: 'string', credential: true }, retired: { type: 'string', readOnly: true },
      constructor: { type: 'string' }, 'nested.name': { type: 'string' },
    },
  },
};

test('SDK v3 keeps contributions scoped to a manifest and projects views idempotently', () => {
  const manifest = validateAppManifest({ ...base, contributes });
  assert.deepEqual(manifest.contributes, contributes);
  assert.notEqual(manifest.contributes?.models?.[0], model);
  assert.deepEqual(manifest.views, [view]);
  assert.deepEqual(validateAppManifest(manifest), manifest);
  const legacy = { ...view, id: 'legacy' };
  const both = validateAppManifest({ ...base, views: [legacy], contributes });
  assert.deepEqual(both.views, [legacy, view]);
  assert.deepEqual(validateAppManifest(both), both);
  const old = validateAppManifest({ ...base, views: [view], contributes: { navigation: [link] } });
  assert.deepEqual(old.views, [view]);
  assert.deepEqual(old.contributes, { navigation: [link] });
  assert.equal(validateAppManifest(base).contributes, undefined);
  assert.throws(() => validateAppManifest({ ...base, views: [{ ...view, layout: 'list' }], contributes }), /conflicts/);
});

test('model contributions require explicit instance credentials and two writable string bindings', () => {
  const manual = { models: [{ ...model, protocol: 'manual' }] };
  const result = validateAppManifest({ ...base, traits: { credential: {} }, contributes: manual });
  assert.deepEqual(result.contributes, manual);
  for (const traits of [{}, { credential: { precedence: 'settings-first' } },
    { ...base.traits, account: { platform: 'demo' } }]) {
    assert.throws(() => validateAppManifest({ ...base, traits, contributes }), /token-first/);
  }
  const invalid = (overrides: object) => {
    assert.throws(() => validateAppManifest({ ...base, contributes: { models: [{ ...model, ...overrides }] } }), /contributes.models/);
  };
  for (const patch of [
    { model: 'model.id' }, { model: 'apps.other.settings.engine' }, { model: 'settings.nested.name' },
    { model: 'settings.constructor' }, { model: 'settings.toString' }, { model: 'settings.missing' },
    { model: 'settings.keyName' }, { model: 'settings.retired' }, { baseUrl: 'settings.speed' },
    { baseUrl: 'settings.engine' }, { credential: 'settings.keyName' }, { timeout: 'settings.speed' },
  ]) invalid({ bindings: { ...model.bindings, ...patch } });
  invalid({ protocol: 'https://example.invalid' });
  invalid({ capability: '' });
  invalid({ fields: ['engine'] });
  invalid({ fields: ['keyName'] });
});

test('contributions only accept declared controls, read-only view links and confirmed management actions', () => {
  const invalid = (input: unknown) => assert.throws(() => validateAppManifest({ ...base, contributes: input }), /contributes/);
  for (const [kind, items] of Object.entries(contributes)) {
    invalid({ ...contributes, [kind]: [items[0], items[0]] });
    invalid({ ...contributes, [kind]: [{ ...items[0], script: 'app.js' }] });
    invalid({ ...contributes, [kind]: Array.from({ length: 33 }, (_, i) => ({ ...items[0], id: 'a' + i })) });
  }
  invalid({ scripts: ['app.js'] });
  invalid({ models: {} });
  for (const fields of [[], ['speed', 'speed'], ['keyName'], ['retired'], ['unknown'], ['__proto__'], ['nested.name']]) {
    invalid({ settings: [{ id: 'playback', title, fields }] });
  }
  invalid({ views: [{ ...view, manageCommand: 'action_sync' }] });
  invalid({ views: [{ ...view, mediaCommand: 'write' }] });
  invalid({ widgets: [link] });
  invalid({ navigation: [{ ...link, view: 'https://example.invalid' }] });
  for (const patch of [{ command: 'send' }, { command: 'action_sync --other' }, { command: 'action_' },
    { confirm: undefined }, { confirm: { en: 'Proceed?' } }, { title: { ...title, url: '/' } }, { args: {} }]) {
    invalid({ actions: [{ ...action, ...patch }] });
  }
});
