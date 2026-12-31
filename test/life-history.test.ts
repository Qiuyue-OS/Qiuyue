import { legacyV04 } from './legacy-v04/store.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { createLocalChatRegistration, type LocalChatManageSendResult } from '../packages/local-chat/index.js';
import { AppHost } from '../src/app-host.js';
import { AppManager } from '../src/app-manager.js';
import { AppRegistry } from '../src/app-registry.js';
import { createGalleryRegistration, DrawingLibrary, type DrawingReference } from '../src/apps/gallery/index.js';
import { Store } from '../src/store.js';
import { ToolRuntime } from '../src/tool-runtime.js';
import { readLifeHistory } from '../src/webui/life/history.js';
import { deferCleanup } from './cleanup.js';
import { config } from './helpers.js';
import { makeAppTestConfig } from './packaged-apps.js';

const target = { instanceId: 'local_main', accountId: 'desk', roomId: 'home', senderId: 'self' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');

async function fixture(t: TestContext, maxHistory = 20) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-life-history-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'life.sqlite');
  const store = new Store(path);
  deferCleanup(t, () => store.close());
  const gallery = new DrawingLibrary(store.db, join(dir, 'gallery'));
  const host = new AppHost();
  const registry = new AppRegistry({ builtins: [
    createLocalChatRegistration(), createGalleryRegistration({ store, defaultDir: gallery.dir }),
  ] });
  const cfg = makeAppTestConfig({
    appsDirectory: join(dir, 'apps'), appsDataDirectory: join(dir, 'data'),
    apps: {
      gallery: true,
      local_main: {
        app: 'local-chat', enabled: true, accountId: target.accountId,
        settings: { defaultRoom: target.roomId, defaultSenderId: target.senderId, maxHistory },
      },
    },
  });
  const manager = new AppManager({ store, host, registry, config: cfg });
  await manager.start();
  deferCleanup(t, () => manager.stop());
  const thought = { generation: store.settings().generation, sources: new Set<string>(), triggers: new Set<string>(), lifeOnly: false };
  const runtime = new ToolRuntime(config(), store, () => thought, host);
  const tool = host.bind(runtime)([]).find(item => item.name === 'local_main__send_message')!;
  const share = async (args: Record<string, unknown>) => {
    const res = await tool.execute('fixture', args);
    const { outcome } = JSON.parse((res.content[0] as { text: string }).text);
    assert.equal(outcome.status, 'success');
    return { actionId: outcome.id as string, id: outcome.result.message_id as string, at: outcome.result.at as number };
  };
  // Extend one actual Local Chat receipt with distinct IDs at the same
  // timestamp, exercising the rowid tie-break without 205 tool calls.
  const fillOutgoing = async () => {
    const sample = await share({ text: 'Line 0' });
    const copy = store.db.prepare(`INSERT INTO actions(id,action_key,fingerprint,kind,args,source_ids,status,result,created_at,conversation,chat_action)
      SELECT :action,:action,fingerprint,kind,json_set(args,'$.text',:text),source_ids,status,
        json_set(result,'$.id',:message,'$.message_id',:message),created_at,conversation,chat_action FROM actions WHERE id=:sample`);
    store.transaction(() => {
      for (let i = 1; i < 205; i++) copy.run({
        action: 'a:' + crypto.randomUUID(), message: 'lmsg_' + crypto.randomUUID(), sample: sample.actionId, text: 'Line ' + i,
      });
    });
  };
  const incoming = (args: Record<string, unknown>) => {
    const result = host.manage(target.instanceId, 'send', args) as LocalChatManageSendResult;
    return store.messageById(result.conversation, result.messageId)!;
  };
  const upload = () => {
    const token = crypto.randomUUID() + '.png';
    const staging = join(cfg.appsDataDirectory, target.instanceId, '.staging');
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(staging, token), png);
    return token;
  };
  const draw = async (references: DrawingReference[] = [], sourceIds: string[] = []) => {
    const id = 'drawing:' + crypto.randomUUID();
    await gallery.save(id, png, 'png', {
      prompt: 'private prompt', model: 'fixture', createdAt: Date.now(), references,
      sources: [{ id: 'private source', text: 'private source text' }, ...gallery.sources(sourceIds)],
    });
    gallery.update(id, { title: 'private title', note: 'private note', description: 'private description' });
    return id;
  };
  const read = (scope = target) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec('BEGIN');
      return readLifeHistory(db, scope);
    } finally { db.close(); }
  };
  return { store, gallery, thought, host, runtime, incoming, share, upload, draw, read, fillOutgoing };
}

test('Life uses only the selected private chat, sender and confirmed Local Chat receipts, even after cache eviction', async t => {
  const { incoming, share, read, store } = await fixture(t, 2);
  assert.deepEqual(read(), { messages: [], stories: [] });
  const mine = incoming({ text: 'Hello' });
  const reply = await share({ text: 'Welcome' });
  incoming({ text: 'Other person', senderId: 'guest' });
  incoming({ text: 'Elsewhere', roomId: 'study' });
  incoming({ text: 'Group', roomId: 'cafe', roomType: 'group' });
  await share({ text: 'Group reply', room_id: 'cafe' });
  await share({ text: 'Other reply', room_id: 'study' });
  for (const status of ['unknown', 'failed', 'pending'] as const) {
    const receipt = await share({ text: status });
    store.db.prepare('UPDATE actions SET status=? WHERE id=?').run(status, receipt.actionId);
  }
  assert.deepEqual(read(), {
    messages: [
      { id: mine.source!.messageId, at: mine.at, from: 'me', text: 'Hello', media: [] },
      { id: reply.id, at: reply.at, from: 'resident', text: 'Welcome', media: [] },
    ],
    stories: [],
  });
  for (const other of [{ roomId: 'cafe' }, { accountId: 'another' }, { instanceId: 'local_alt' }]) {
    assert.deepEqual(read({ ...target, ...other }), { messages: [], stories: [] });
  }
});

test('Life keeps replies and their follow-ups with the right sender when the private room is reused', async t => {
  const { incoming, share, draw, read, store } = await fixture(t, 1);
  const mine = incoming({ text: 'My message' });
  const guest = incoming({ text: 'Guest message', senderId: 'guest' });
  const other = incoming({ text: 'Other room', roomId: 'study' });
  const theirs = await share({ text: 'For guest', reply_to: guest.source!.messageId, media: [await draw()] });
  await share({ text: 'Guest follow-up', reply_to: theirs.id });
  const ours = await share({ text: 'For me', reply_to: ' ' + mine.source!.messageId + ' ', media: [await draw()] });
  await share({ text: 'My follow-up', reply_to: ours.id });
  await share({ text: 'Wrong room', reply_to: other.source!.messageId });
  await share({ text: 'Missing', reply_to: 'lmsg_' + crypto.randomUUID() });
  const mismatched = await share({ text: 'Contradiction', reply_to: guest.source!.messageId });
  store.db.prepare("UPDATE actions SET result=json_set(result,'$.reply_to',?) WHERE id=?")
    .run(mine.source!.messageId!, mismatched.actionId);

  const current = read();
  assert.deepEqual(current.messages.map(m => m.text), ['My message', 'For me', 'My follow-up']);
  assert.deepEqual(current.stories.map(s => s.id), [ours.id]);
  const switched = read({ ...target, senderId: 'guest' });
  assert.deepEqual(switched.messages.map(m => m.text), ['Guest message', 'For guest', 'Guest follow-up']);
  assert.deepEqual(switched.stories.map(s => s.id), [theirs.id]);
});

test('Life separates direct triggers in this room from unrelated context and independent shares', async t => {
  const { store, incoming, share, draw, thought, read } = await fixture(t);
  const mine = incoming({ text: 'Mine' });
  const elsewhere = incoming({ text: 'Elsewhere', roomId: 'study', senderId: 'guest' });
  const guest = incoming({ text: 'Guest', senderId: 'guest' });
  thought.sources.add(guest.id);
  const independent = await share({ text: 'Independent', media: [await draw()] });
  thought.triggers.add(elsewhere.id);
  await share({ text: 'Unrelated trigger' });
  thought.triggers.add(guest.id);
  await share({ text: 'For guest', media: [await draw()] });
  await share({ text: 'For guest about the drawing', reply_to: independent.id });
  thought.triggers.add(mine.id);
  await share({ text: 'Ambiguous' });
  await share({ text: 'Explicitly mine', reply_to: mine.source!.messageId });
  thought.triggers.delete(guest.id);
  await share({ text: 'My response' });

  const history = read();
  assert.deepEqual(history.messages.map(m => m.text), ['Mine', 'Independent', 'Unrelated trigger', 'Explicitly mine', 'My response']);
  assert.deepEqual(history.stories.map(s => s.id), [independent.id]);
  // Retention may remove a trigger without redacting the successful action.
  store.setAside([guest.id]);
  store.retain(1, Date.now() + 2 * 86_400_000);
  assert.equal(store.event(guest.id), undefined);
  assert.deepEqual(read(), history);
});

test('Life verifies long reply chains independently of the story length, including their original recipient', async t => {
  const { incoming, share, read, store } = await fixture(t, 1);
  const mine = incoming({ text: 'Mine' });
  const guest = incoming({ text: 'Guest', senderId: 'guest' });
  let ours = mine.source!.messageId!, theirs = guest.source!.messageId!;
  for (let i = 1; i <= 15; i++) {
    ours = (await share({ text: 'Mine ' + i, reply_to: ours })).id;
    theirs = (await share({ text: 'Guest ' + i, reply_to: theirs })).id;
  }
  assert.deepEqual(read().messages.map(m => m.text), ['Mine', ...Array.from({ length: 15 }, (_, i) => 'Mine ' + (i + 1))]);
  assert.equal(read({ ...target, senderId: 'guest' }).messages.at(-1)?.id, theirs);
  legacyV04(store).forget(mine.id);
  assert.deepEqual(read().messages, []);
});

test('Life scopes asynchronous drawings and their edits to the participant even after the original expires', async t => {
  const { incoming, share, read, upload, draw, thought, store, fillOutgoing } = await fixture(t, 1);
  const guest = incoming({ senderId: 'guest', text: 'Guest photo', uploadTokens: [upload()] });
  const portrait = await draw([{ eventId: guest.id, index: 0 }]);
  const completed = store.receive({
    kind: 'app:drawing:drawing', key: 'app:drawing:event:' + portrait, at: Date.now(), text: 'Finished',
    payload: { origin: 'self', app: 'drawing', instance: 'drawing', data: { drawingId: portrait, sources: [guest.id] } },
  })!;
  thought.triggers.add(completed.id);
  const first = await share({ text: 'Your portrait', media: [portrait] });
  thought.triggers.clear();
  await share({ text: 'Follow-up', reply_to: first.id });
  await share({ text: 'New version', media: [await draw([{ drawingId: portrait }])] });
  await share({ text: 'Pair', media: [await draw(), await draw([{ eventId: completed.id, index: 0 }])] });
  await share({ text: 'From a request', media: [await draw([], [guest.id])] });
  assert.deepEqual(read(), { messages: [], stories: [] });
  const other = read({ ...target, senderId: 'guest' });
  assert.equal(other.stories.length, 4);
  assert.deepEqual(other.stories.at(-1)?.entries.map(m => m.text), ['Guest photo', 'Your portrait']);
  store.setAside([guest.id]);
  store.retain(1, Date.now() + 2 * 86_400_000);
  assert.equal(store.event(guest.id), undefined);
  assert.deepEqual(read(), { messages: [], stories: [] });
  await fillOutgoing();
  assert.deepEqual(read().stories, []);
});

test('Life follows indexed uploads and previously shared drawings, excluding triggers, other rooms and private gallery metadata', async t => {
  const { incoming, share, read, upload, draw, thought } = await fixture(t, 2);
  const token = upload();
  const photo = incoming({ text: 'From today', uploadTokens: [upload(), token] });
  const other = incoming({ roomId: 'study', text: 'Other room', uploadTokens: [upload()] });
  const guest = incoming({ senderId: 'guest', text: 'Other sender', uploadTokens: [upload()] });
  const trigger = incoming({ text: 'Unrelated', uploadTokens: [upload()] });
  thought.triggers.add(trigger.id);
  const hidden = await draw();
  await share({ media: [hidden], room_id: 'study' });
  const first = await draw([{ eventId: photo.id, index: 1 }, { eventId: other.id, index: 0 }, { drawingId: hidden }]);
  const shared = await share({ text: 'First sketch', media: [first], reply_to: photo.source!.messageId });
  const second = await draw([{ drawingId: first }]);
  const revision = await share({ media: [second] });
  // Hiding just the guest's photo would still expose its derivative and caption.
  const separate = await draw([{ eventId: guest.id, index: 0 }, { eventId: trigger.id, index: 8 }]);
  await share({ text: 'Guest derivative', media: [separate] });
  const single = await share({ text: 'On its own', media: [await draw()] });

  const history = read();
  const photoId = photo.source!.messageId;
  assert.equal(history.messages[0]?.media.length, 2);
  assert.deepEqual(history.stories.map(s => [s.id, s.entries.map(e => e.id)]), [
    [single.id, [single.id]], [revision.id, [photoId, shared.id, revision.id]], [shared.id, [photoId, shared.id]],
  ]);
  assert.equal(history.stories[2]?.title, 'First sketch');
  assert.deepEqual(history.stories[2]?.entries[0]?.media, [
    { kind: 'image', url: '/api/apps/local_main/local-chat/media/' + token },
  ]);
  assert.deepEqual(history.stories[2]?.entries[1]?.media, [
    { kind: 'drawing', url: '/api/gallery/' + encodeURIComponent(first) + '/image' },
  ]);
  assert.doesNotMatch(JSON.stringify(history), /private|Other room|Other sender|Guest derivative/);
  assert.ok(!JSON.stringify(history).includes(encodeURIComponent(hidden)));
});

test('Life verifies replies and drops forgotten evidence and deleted drawings even with stale App storage', async t => {
  const { store, gallery, thought, incoming, share, upload, draw, read } = await fixture(t);
  const source = incoming({ text: 'Forget this', uploadTokens: [upload()] });
  const first = await draw();
  const independent = await share({ media: [first] });
  await share({ media: [first], reply_to: source.source!.messageId });
  const second = await draw([{ eventId: source.id, index: 0 }]);
  thought.sources.add(source.id);
  await share({ text: 'Forget the reply', media: [second] });
  assert.deepEqual(read().stories[1]?.entries.map(e => e.from), ['me', 'resident']);

  const cache = store.setting('app:local_main:messages');
  const owners = store.setting('app:local_main:uploadOwners');
  legacyV04(store).forget(source.id, { planVersion: legacyV04(store).forgetPreview(source.id).planVersion, deleteDrawings: true });
  assert.equal(gallery.get(second), undefined);
  store.setSetting('app:local_main:messages', cache);
  store.setSetting('app:local_main:uploadOwners', owners);
  const after = read();
  assert.deepEqual(after.messages.map(m => m.id), [independent.id]);
  assert.deepEqual(after.stories[0]?.entries, after.messages);
  gallery.delete(first, gallery.get(first)!.revision);
  assert.deepEqual(read(), { messages: [], stories: [] });
});

test('Life keeps the references of drawings shared together separate when following a generation event', async t => {
  const { store, incoming, upload, draw, share, read } = await fixture(t);
  const a = incoming({ text: 'First', uploadTokens: [upload()] });
  const b = incoming({ text: 'Second', uploadTokens: [upload()] });
  const first = await draw([{ eventId: a.id, index: 0 }]);
  const second = await draw([{ eventId: b.id, index: 0 }]);
  const generated = store.receive({
    kind: 'app:drawing:drawing', key: 'app:drawing:event:' + second, at: Date.now(), text: 'private event',
    payload: { origin: 'self', app: 'drawing', instance: 'drawing', data: { drawingId: second, prompt: 'private prompt' } },
  })!;
  const pair = await share({ media: [first, second] });
  const edit = await share({ media: [await draw([{ eventId: generated.id, index: 0 }])] });
  const { stories } = read();
  assert.doesNotMatch(JSON.stringify(stories), /private/);
  assert.deepEqual(stories.map(s => s.entries.map(e => e.id)), [
    [b.source!.messageId, pair.id, edit.id], [a.source!.messageId, b.source!.messageId, pair.id],
  ]);
  assert.deepEqual(stories[0]?.entries[1]?.media, [
    { kind: 'drawing', url: '/api/gallery/' + encodeURIComponent(second) + '/image' },
  ]);
});

test('Life emits only same-origin, authorized media and omits invalid or no longer previewable references', async t => {
  const { store, host, runtime, incoming, share, read, upload } = await fixture(t);
  const token = upload();
  incoming({ uploadTokens: [token] });
  const voice = 'voice:' + crypto.randomUUID();
  await share({ media: [voice, 'https://invalid.example/other.png', '../../private', 'drawing:../../private'] });
  await host.executeCapability(target.instanceId, 'messaging.sendText', { text: 'Via capability' }, runtime,
    new AbortController().signal, { callerInstanceId: 'fixture', callerAppId: 'fixture' });
  const history = read();
  assert.deepEqual(history.messages.flatMap(m => m.media), [
    { kind: 'image', url: '/api/apps/local_main/local-chat/media/' + token },
    { kind: 'voice', url: '/api/apps/local_main/local-chat/media/' + encodeURIComponent(voice) },
  ]);
  assert.equal(history.messages.at(-1)?.text, 'Via capability');
  assert.deepEqual(history.stories, []);
  store.setSetting('app:local_main:uploadOwners', {});
  store.setSetting('app:local_main:messages', []);
  assert.deepEqual(read().messages.map(m => m.text), ['Via capability']);
});

test('Life retains Local Chat link titles, trimmed URLs and explicit text after cache eviction', async t => {
  const { host, runtime, read } = await fixture(t, 1);
  for (const fields of [{ title: ' Title ' }, { title: 'Hidden', text: 'My caption' }, { text: ' ' }]) {
    await host.executeCapability(target.instanceId, 'messaging.sendLink', { url: ' https://example.invalid/ ', ...fields },
      runtime, new AbortController().signal, { callerInstanceId: 'fixture', callerAppId: 'fixture' });
  }
  assert.deepEqual(read().messages.map(m => m.text), ['Title\nhttps://example.invalid/', 'My caption', 'https://example.invalid/']);
});

test('Life accepts complete audited successes only, with normal recipient, reply and redaction checks', async t => {
  const { store, share, read, draw, incoming, thought, fillOutgoing } = await fixture(t, 1);
  const guest = incoming({ text: 'Guest', senderId: 'guest' });
  const mine = incoming({ text: 'Mine' });
  const art = await draw();
  const spoof = await share({ text: 'Imitation', media: [art] });
  store.finishAction(spoof.actionId, 'success', {
    originalResult: store.actionById(spoof.actionId)!.result, resolution: { id: 'fabricated', afterStatus: 'success' },
  });
  const other = await share({ text: 'Guest only', media: [art], reply_to: guest.source!.messageId });
  const partial = await share({ text: 'Incomplete', media: [art] });
  store.finishAction(partial.actionId, 'unknown', { message_id: partial.id, ok: true });
  thought.sources.add(mine.id);
  const sent = await share({ text: 'Verified', media: [art], reply_to: mine.source!.messageId });
  thought.sources.clear();
  for (const { actionId } of [sent, other]) store.finishAction(actionId, 'unknown', store.actionById(actionId)!.result);
  assert.deepEqual(read().messages.map(m => m.text), ['Mine']);
  const decision = { status: 'success', reasonCode: 'confirmed_remote_effect', evidence: 'Private audit notes', operator: 'cli' };
  for (const { actionId } of [sent, other, partial]) store.resolveUnknownAction({ ...decision, actionId });
  assert.deepEqual(read().messages.map(m => m.text), ['Mine', 'Verified']);
  await fillOutgoing();
  await share({ text: 'Follow-up', reply_to: sent.id });
  assert.equal(read().messages.at(-1)?.text, 'Follow-up');
  assert.deepEqual(read().stories.map(s => s.id), [sent.id]);
  assert.doesNotMatch(JSON.stringify(read()), /Private audit|Imitation|Guest/);
  legacyV04(store).forget(mine.id);
  assert.deepEqual(read().stories, []);
  assert.doesNotMatch(JSON.stringify(read()), /Follow-up|Verified/);
  store.db.exec('DROP TABLE action_resolutions');
  assert.equal(read().messages.length, 200);
});

test('Life bounds the timeline while verifying older reply targets outside the visible window', async t => {
  const { store, incoming, share, upload, draw, read } = await fixture(t, 1);
  const guest = incoming({ senderId: 'guest', text: 'Guest' });
  const token = upload();
  const photo = incoming({ text: 'Source', uploadTokens: [upload(), token] });
  const original = incoming({ text: '0' });
  for (let i = 1; i < 205; i++) {
    const messageId = 'lmsg_' + crypto.randomUUID();
    store.receive({
      kind: 'message', key: `adapter:local:desk:msg:${messageId}`, at: original.at, text: String(i),
      source: { ...original.source!, messageId }, payload: { ...original.payload, text: String(i), messageId },
    });
  }
  assert.deepEqual(read().messages.map(m => m.text), Array.from({ length: 200 }, (_, i) => String(i + 5)));
  const drawing = await draw([{ eventId: photo.id, index: 1 }]);
  const sent = await share({ text: 'Older message', reply_to: original.source!.messageId, media: [drawing] });
  await share({ text: 'Older guest', reply_to: guest.source!.messageId, media: [drawing] });
  const { messages, stories } = read();
  assert.deepEqual(messages.slice(-2).map(m => m.text), ['204', 'Older message']);
  assert.deepEqual(stories.map(s => s.id), [sent.id]);
  assert.deepEqual(stories[0]?.entries.map(m => m.text), ['Source', '0', 'Older message']);
  assert.deepEqual(stories[0]?.entries[0]?.media, [{ kind: 'image', url: '/api/apps/local_main/local-chat/media/' + token }]);
  legacyV04(store).forget(photo.id, { planVersion: legacyV04(store).forgetPreview(photo.id).planVersion, deleteDrawings: true });
  assert.deepEqual(read().stories, []);
  assert.ok(store.event(original.id));
  legacyV04(store).forget(original.id);
  assert.deepEqual(read().stories, []);
});

test('Life keeps old artwork and verified replies across busy chat windows without reviving redacted or guest sends', async t => {
  const { store, incoming, share, upload, draw, read, thought, fillOutgoing } = await fixture(t, 1);
  const photo = incoming({ text: 'Source', uploadTokens: [upload()] });
  const guest = incoming({ senderId: 'guest', text: 'Guest' });
  const base = await draw([{ eventId: photo.id, index: 0 }]);
  const first = await share({ text: 'First', media: [base] });
  const note = await share({ text: 'Which colors?' });
  const guestOnly = await draw();
  const hidden = await share({ text: 'Guest art', reply_to: guest.source!.messageId, media: [guestOnly] });
  thought.triggers.add(guest.id);
  await share({ text: 'Guest response', media: [guestOnly] });
  thought.triggers.clear();
  const unknown = await share({ text: 'Unconfirmed', media: [guestOnly] });
  store.db.prepare("UPDATE actions SET status='unknown' WHERE id=?").run(unknown.actionId);
  const forgotten = incoming({ text: 'Forget this' });
  thought.sources.add(forgotten.id);
  await share({ text: 'Redacted', media: [guestOnly] });
  thought.sources.clear();
  await fillOutgoing();
  const revision = await draw([{ drawingId: base }, { drawingId: guestOnly }]);
  await share({ text: 'Guest follow-up', reply_to: hidden.id, media: [revision] });
  const edit = await share({ text: 'Edit', media: [revision], reply_to: note.id });
  legacyV04(store).forget(forgotten.id);
  const history = read();
  assert.equal(history.messages.length, 200);
  assert.deepEqual(history.messages.slice(-2).map(m => m.text), ['Line 204', 'Edit']);
  assert.deepEqual(history.stories.map(s => s.id), [edit.id, first.id]);
  assert.deepEqual(history.stories[0]?.entries.map(m => m.text), ['Source', 'First', 'Which colors?', 'Edit']);
  assert.doesNotMatch(JSON.stringify(history), /Guest|Unconfirmed|Redacted|private/);
  assert.ok(!JSON.stringify(history).includes(encodeURIComponent(guestOnly)));
  store.db.prepare("UPDATE events SET source=json_remove(source,'$.instance','$.own') WHERE id=?").run(guest.id);
  assert.deepEqual(read(), history);
  // Evidence can expire even when the guest action survives retention.
  store.setAside([guest.id]);
  store.retain(1, Date.now() + 2 * 86_400_000);
  assert.deepEqual(read(), history);
  legacyV04(store).forget(photo.id, { planVersion: legacyV04(store).forgetPreview(photo.id).planVersion, deleteDrawings: true });
  // Neither share has a verified participant after the original disappears.
  // A reply to the resident's own note cannot establish who received the edit.
  assert.deepEqual(read().stories, []);
});

test('Life caps the retained gallery at 24 shares and each story at 12 entries independently of chat', async t => {
  const { share, draw, read, fillOutgoing } = await fixture(t, 1);
  const shares: string[] = [];
  let previous: string | undefined;
  for (let i = 0; i < 25; i++) {
    previous = await draw(previous ? [{ drawingId: previous }] : []);
    shares.push((await share({ media: [previous], text: 'Sketch ' + i })).id);
  }
  await fillOutgoing();
  const { messages, stories } = read();
  assert.deepEqual(messages.map(m => m.text), Array.from({ length: 200 }, (_, i) => 'Line ' + (i + 5)));
  assert.deepEqual(stories.map(s => s.id), shares.slice(-24).reverse());
  assert.deepEqual(stories[0]?.entries.map(m => m.id), shares.slice(-12));
  assert.deepEqual(stories.at(-1)?.entries.map(m => m.id), shares.slice(0, 2));
});
