import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validateInstalledAppManifest } from '../../src/app-manifest.js';
import { validateAppManifest } from '../../src/app-sdk.js';
import { loadConfig } from '../../src/config.js';
import { Store } from '../../src/store.js';
import { writeActionMessage } from '../../src/store/messages.js';
import { chatMediaBindings } from '../../src/webui/app-media.js';
import { encodeConversationKey } from '../../src/webui/conversations-life.js';
import { chatMediaReference } from '../../src/webui/public/media-reference.js';
import { composerManifest } from '../helpers/composer.js';
import { deferCleanup } from '../helpers/cleanup.js';
import { startTestWebUi } from '../helpers/webui-server.js';

const player = {
  id: 'synth', apiVersion: 3, traits: { multiInstance: true },
  contributes: {
    views: [{ id: 'clips', title: 'Clips', layout: 'audio', manageCommand: 'view', mediaCommand: 'read_clip' }],
    media: [{ kind: 'audio', prefix: 'narration', view: 'clips', offlineIndex: 'recordings' }],
  },
};

test('media declarations bind a local prefix to a read-only view and never accept storage paths', () => {
  assert.deepEqual(validateAppManifest(player).contributes?.media, player.contributes.media);
  const [audio] = player.contributes.media;
  for (const rule of [{ ...audio, prefix: 'drawing' }, { kind: 'artwork', prefix: 'mine' }]) {
    assert.throws(() => validateInstalledAppManifest({ ...player, contributes: { ...player.contributes, media: [rule] } }), /reserved/);
  }
  for (const media of [[audio, audio], [{ ...audio, prefix: 'resource' }], [{ ...audio, view: 'missing' }],
    [{ ...audio, prefix: '../images' }], [{ ...audio, offlineIndex: 'peer:library' }],
    [{ ...audio, url: 'https://invalid.test/' }], [{ kind: 'upload', prefix: 'image' }]]) {
    assert.throws(() => validateAppManifest({ ...player, contributes: { ...player.contributes, media } }), /contributes.media/);
  }
  assert.throws(() => validateAppManifest({ ...player, contributes: { ...player.contributes,
    views: [{ id: 'clips', title: 'Clips', layout: 'audio', manageCommand: 'view' }],
  } }), /read-only media command/);
});

test('offline composer media follows the retained send, owner and source App without loading any App code', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-media-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const inbox = composerManifest();
  inbox.traits.account.platform = 'desk';
  const chat = {
    ...inbox, id: 'inbox',
    permissions: { network: ['media.example.org'] },
    chatPresentation: { label: 'Desk', imageHosts: ['media.example.org'] },
    contributes: {
      ...inbox.contributes,
      composer: { ...inbox.contributes.composer, imageUploads: true },
      media: [{ kind: 'upload', prefix: 'photo' }],
    },
  };
  const chorus = { ...player, id: 'chorus', traits: {}, defaultEnabled: true, contributes: { ...player.contributes,
    media: [{ ...player.contributes.media[0], prefix: 'song' }] } };
  for (const manifest of [chat, player, chorus]) {
    const pkg = join(dir, 'apps', manifest.id);
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'app.json'), JSON.stringify(manifest));
    writeFileSync(join(pkg, 'index.mjs'), 'throw new Error("Unexpected App import");');
  }
  const raw = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  raw.apps = { home: { app: 'inbox', accountId: 'a' }, guest: { app: 'inbox', accountId: 'b' },
    first: { app: 'synth' }, second: { app: 'synth' } };
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify(raw));
  writeFileSync(join(dir, raw.personaFile), 'Test.');
  const config = loadConfig(path);
  const store = new Store(config.database);
  deferCleanup(t, () => store.close());
  const token = randomUUID();
  const { server } = await startTestWebUi(t, path, token);
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const request = (route: string) => fetch(base + route, { headers: { Authorization: 'Bearer ' + token } });
  const uuid = randomUUID();
  const ref = 'narration:' + uuid;
  const image = randomUUID() + '.png';
  const rules = chatMediaBindings(config, 'home').rules;
  assert.deepEqual(rules.audio, ['narration', 'song']);
  const song = 'song:' + randomUUID();
  const songUrl = chatMediaReference(song, 'home', rules)!.url;
  assert.ok(rules.artwork.includes('drawing'));
  assert.equal(chatMediaReference('photo:guest:' + image, 'home', rules), undefined);
  assert.equal(chatMediaReference('narration:../' + uuid, 'home', rules), undefined);
  const voiceUrl = chatMediaReference(ref, 'home', rules)!.url;
  assert.equal(voiceUrl, '/api/apps/home/composer/media/' + encodeURIComponent(ref));
  const upload = 'photo:home:' + image;
  const uploadUrl = chatMediaReference(upload, 'home', rules)!.url;
  const root = config.appsDataDirectory;
  mkdirSync(join(root, 'second'), { recursive: true });
  const audio = Buffer.from('RIFF1234WAVE');
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  writeFileSync(join(root, 'second', uuid + '.wav'), audio);
  mkdirSync(join(root, 'home', 'uploads'), { recursive: true });
  writeFileSync(join(root, 'home', 'uploads', image), png);
  mkdirSync(join(root, 'chorus'), { recursive: true });
  writeFileSync(join(root, 'chorus', song.slice('song:'.length) + '.wav'), audio);
  store.setSetting('app:chorus:recordings', [{ id: song, ext: 'wav' }]);
  const clips = [{ id: ref, ext: 'wav' }];
  store.setSetting('app:second:recordings', clips);
  const conversation = 'desk:a:private:main';
  const resource = 'resource:' + randomUUID();
  const media = [{ ref }, { ref: song }, { ref: resource }];
  store.setSetting('app:home:messages', [{ id: 'sent', senderId: 'a', conversation, direction: 'outgoing', media }]);
  store.setSetting('app:home:uploadOwners', { [image]: { messageId: 'photo1', conversation } });
  assert.equal((await request(voiceUrl)).status, 404);
  assert.equal((await request(uploadUrl)).status, 404);
  store.receive({ key: 'adapter:desk:a:msg:photo1', kind: 'message', at: 1, text: 'photo', payload: { images: [{ ref: upload }] },
    source: { platform: 'desk', accountId: 'a', conversation, conversationType: 'private', actor: 'desk:user:owner',
      instance: 'home', messageId: 'photo1', own: false, addressed: true, attention: 'normal' } }, false,
    { body: [], attachments: [{ kind: 'image', target: 'https://media.example.org/remote.png' }] });
  store.db.prepare(`INSERT INTO actions(id,action_key,fingerprint,kind,args,source_ids,status,result,created_at,conversation,chat_action)
    VALUES ('sent','sent','sent','home__send_message','{}','[]','success',?,2,?,1)`)
    .run(JSON.stringify({ message_id: 'sent', media, ok: true }), conversation);
  writeActionMessage(store.db, 'sent', { instance: 'home', effect: 'send', ids: ['sent'] });
  store.db.prepare(`INSERT INTO app_resources(id,app,instance,kind,started_at,origins,event_id,media,mime)
    VALUES (?,'chorus','chorus','image',1,'[]','completed',?,'image/png')`).run(resource, png);
  const resourceUrl = chatMediaReference(resource, 'home', rules)!.url;
  assert.equal((await request(resourceUrl)).status, 404, 'a guessed resource ID is not receipt provenance');
  store.db.prepare("UPDATE actions SET media_refs=? WHERE id='sent'").run(JSON.stringify([resource]));
  assert.deepEqual(Buffer.from(await (await request(resourceUrl)).arrayBuffer()), png);
  assert.deepEqual(Buffer.from(await (await request(voiceUrl)).arrayBuffer()), audio);
  assert.deepEqual(Buffer.from(await (await request(uploadUrl)).arrayBuffer()), png);
  assert.deepEqual(Buffer.from(await (await request(songUrl)).arrayBuffer()), audio);
  const key = encodeConversationKey(['desk', 'home', 'a', 'private', 'main']);
  const history = await (await request('/api/conversations/' + key + '/messages')).json();
  const urls: string[] = history.items.flatMap((item: any) => item.media.map((m: any) => m.url));
  const remote = urls.filter(url => url.startsWith('/api/conversations/'));
  assert.equal(remote.length, 1, 'chat presentation attachments coexist with composer uploads');
  assert.match(remote[0]!, /\/images\/event-/);
  assert.deepEqual(urls.sort(), [uploadUrl, voiceUrl, songUrl, resourceUrl, ...remote].sort());
  // An implicit singleton participates until explicitly disabled.
  writeFileSync(path, JSON.stringify({ ...raw, apps: { ...raw.apps, chorus: false } }));
  for (const url of [songUrl, resourceUrl]) assert.equal((await request(url)).status, 404);
  writeFileSync(path, JSON.stringify(raw));
  assert.equal((await request(voiceUrl.replace('/home/', '/guest/'))).status, 404);
  store.setSetting('app:first:recordings', clips);
  assert.equal((await request(voiceUrl)).status, 404, 'ambiguous ownership does not pick the first instance');
  store.setSetting('app:first:recordings', []);
  store.db.prepare("UPDATE actions SET status='unknown' WHERE id='sent'").run();
  store.setSetting('app:home:uploadOwners', {});
  for (const url of [voiceUrl, uploadUrl, resourceUrl]) assert.equal((await request(url)).status, 404);
});
