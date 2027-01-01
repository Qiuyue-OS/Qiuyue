import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AppHost } from '../../src/app-host.js';
import { AppManager } from '../../src/app-manager.js';
import { AppRegistry } from '../../src/app-registry.js';
import { loadConfig } from '../../src/config.js';
import { handleControl, serveControl } from '../../src/control.js';
import { Store } from '../../src/store.js';
import { deferCleanup } from '../helpers/cleanup.js';
import { startTestWebUi } from '../helpers/webui-server.js';
import { validateAppManifest } from '../../src/app-sdk.js';
import { decodeConversationKey } from '../../src/webui/conversations-life.js';
import { primaryChat } from '../../src/webui/life/preview.js';

function createManifest() {
  return {
    apiVersion: 3, id: 'letters', version: '1.0.0', category: 'chat',
    traits: { multiInstance: true, account: { platform: 'letters', required: true, tokenOptional: true } },
    configSchema: { type: 'object', properties: {
      destination: { type: 'string' }, sender: { type: 'string' }, alias: { type: 'string' },
      keyName: { type: 'string', credential: true },
    } },
    defaults: { destination: 'home', sender: 'author', alias: 'Robin', keyName: 'TEST_KEY' },
    contributes: {
      views: [{ id: 'mail', title: 'Mail', layout: 'list', manageCommand: 'view' }],
      composer: { protocol: 'social-chat-v1', view: 'mail', groups: true, imageUploads: false, xray: false,
        bindings: { room: 'destination', senderId: 'sender', senderName: 'alias' } },
    },
  };
}

test('composer validates the chat account, fixed protocol, view and non-credential defaults', () => {
  const app = createManifest();
  assert.deepEqual(validateAppManifest(app).contributes?.composer, app.contributes.composer);
  const invalid = (patch: object) => assert.throws(() => validateAppManifest({ ...app, contributes: {
    ...app.contributes, composer: { ...app.contributes.composer, ...patch },
  } }), /composer/);
  invalid({ command: 'delete' });
  invalid({ protocol: 'unknown' });
  invalid({ view: 'missing' });
  invalid({ groups: 'false' });
  invalid({ imageUploads: true });
  for (const senderName of ['destination', 'keyName', 'missing', 'settings.alias']) {
    invalid({ bindings: { ...app.contributes.composer.bindings, senderName } });
  }
  assert.throws(() => validateAppManifest({ ...app, category: 'utility' }), /composer/);
});

test('a third-party social composer works offline and live without access to pairing or arbitrary commands', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'app-composer-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  raw.apps = {
    desk: { app: 'letters', accountId: 'home', settings: { destination: 'study' } },
    office: { app: 'letters', accountId: 'work' },
    off: { app: 'letters', accountId: 'off', enabled: false },
  };
  writeFileSync(path, JSON.stringify(raw));
  writeFileSync(join(dir, raw.personaFile), 'Test.');
  const pkg = join(dir, 'apps', 'letters');
  mkdirSync(pkg, { recursive: true });
  const manifest = createManifest();
  const writeManifest = () => writeFileSync(join(pkg, 'app.json'), JSON.stringify(manifest));
  writeManifest();
  const module = join(pkg, 'index.mjs');
  writeFileSync(module, 'throw new Error("The WebUI must never load this code.");');
  const token = 'app-composer-operator-test-0123456789';
  const { server } = await startTestWebUi(t, path, token);
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const get = async (path: string) => (await fetch(base + path, { headers })).json();
  const invoke = async (route: string, payload: unknown) => {
    const res = await fetch(base + '/api/apps/' + route, { method: 'POST', headers, body: JSON.stringify(payload) });
    return { status: res.status, data: await res.json() };
  };
  const config = loadConfig(path);
  assert.equal(primaryChat(config), undefined);
  const onboarding = (await get('/api/overview')).onboarding;
  assert.equal(onboarding.hasEnabledLocalChat, false);
  assert.equal(onboarding.composers.length, 2);
  const desk = onboarding.composers.find((c: any) => c.instanceId === 'desk');
  const { binding } = desk;
  assert.ok(binding);
  assert.equal(desk.defaultSenderName, 'Robin');
  assert.equal(desk.defaultRoom, 'study');
  assert.deepEqual((await get('/api/apps')).instances.find((i: any) => i.instanceId === 'desk').composer, desk);
  const room = (await get('/api/conversations')).items.find((room: any) => room.instanceId === 'desk');
  assert.equal(room.conversationRef, 'letters:home:private:study');
  assert.deepEqual(room.capabilities, { canSend: true, canUpload: false, canXray: false });
  const message = { binding, roomId: 'study', roomType: 'private', text: 'Good morning', command: 'delete' };
  assert.equal((await invoke('desk/composer', message)).status, 503);
  assert.equal((await invoke('desk/local-chat', message)).status, 404);
  assert.equal((await invoke('off/composer', message)).status, 409);
  assert.equal((await invoke('desk/composer/uploads', message)).status, 400);
  assert.equal((await invoke('office/composer', message)).status, 409);
  writeFileSync(module, `export default { apiVersion: 3, id: 'letters', setup(ctx) {
    ctx.manage('view', () => ({ items: [], total: 0 }));
    ctx.manage('send', args => {
      ctx.storage.set('received', args);
      return { ok: true, messageId: 'm1', internal: 'private', conversation: 'letters:home:private:study', roomId: args.roomId, roomType: args.roomType };
    });
    ctx.manage('create_group', ({ title }) => {
      ctx.storage.set('roomsMeta', { club: { title, createdAt: Date.now(), accountId: 'home', roomType: 'group', empty: true } });
      return { roomId: 'club' };
    });
  }};`);
  const store = new Store(config.database);
  deferCleanup(t, () => store.close());
  const manager = new AppManager({ config, registry: new AppRegistry({ appsDirectory: config.appsDirectory }), host: new AppHost(), store });
  deferCleanup(t, () => manager.stop());
  await manager.start();
  const control = await serveControl(config.socket, req => handleControl(store, req, undefined, manager, { configPath: path, config }));
  deferCleanup(t, () => control[Symbol.asyncDispose]());
  assert.equal((await invoke('desk/composer', { ...message, roomId: 'different' })).status, 502);
  const sent = await invoke('desk/composer', message);
  assert.equal(sent.data.internal, undefined);
  assert.equal(sent.status, 200, JSON.stringify(sent));
  assert.deepEqual(store.setting('app:desk:received'), { text: message.text, roomId: 'study', roomType: 'private' });
  const create = { binding, accountId: 'home', title: 'Club' };
  assert.equal((await invoke('desk/composer/groups', { ...create, accountId: 'work' })).status, 409);
  const group = await invoke('desk/composer/groups', create);
  assert.equal(group.status, 200);
  assert.deepEqual(decodeConversationKey(group.data.key), ['letters', 'desk', 'home', 'group', 'club']);
  assert.ok((await get('/api/conversations')).items.some((r: any) => r.key === group.data.key && r.displayName === 'Club'));
  manifest.contributes.composer.groups = false;
  writeManifest();
  assert.equal((await invoke('desk/composer', message)).status, 409);
  const current = (await get('/api/overview')).onboarding.composers.find((c: any) => c.instanceId === 'desk');
  assert.equal((await invoke('desk/composer/groups', { ...create, binding: current.binding })).status, 400);
  assert.equal((await invoke('desk/composer', { ...message, binding: current.binding })).status, 409);
});
