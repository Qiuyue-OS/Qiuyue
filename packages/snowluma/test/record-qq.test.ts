import test from 'node:test';
import assert from 'node:assert/strict';
import { fauxAssistantMessage as answer } from '@earendil-works/pi-ai';
import { Store, eventRef } from '../../../src/store.js';
import { ChatRecord } from '../../../src/record.js';
import { beginAction, fixture, makeTestAppInstance, qqEvent } from './snowluma-fixture.js';
import { createSnowlumaApp, snowlumaChatRecordFormatter } from '../index.js';

function say(
  store: Store,
  actorId: number,
  text: string,
  options: { groupId?: number; messageId?: number; name?: string; at?: number; segments?: unknown[] } = {},
) {
  const groupId = 'groupId' in options ? options.groupId : 100;
  return store.receive(qqEvent({
    key: crypto.randomUUID(),
    kind: 'message',
    at: options.at ?? Date.now(),
    text,
    groupId,
    actorId,
    payload: {
      message_type: groupId === undefined ? 'private' : 'group',
      message_id: options.messageId,
      sender: options.name ? { nickname: options.name } : {},
      message: options.segments ?? [{ type: 'text', data: { text } }],
    },
  }, store))!;
}

function notice(store: Store, kind: string, actorId: number, payload: Record<string, unknown>, at = Date.now(), groupId = 100) {
  return store.receive(qqEvent({ key: crypto.randomUUID(), kind, at, text: kind, groupId, actorId, payload: { user_id: actorId, ...payload } }, store))!;
}

function sent(store: Store, kind: string, args: Record<string, unknown>, messageId?: number) {
  const { action } = beginAction(store, crypto.randomUUID(), kind, args, []);
  store.finishAction(action.id, 'success', messageId === undefined ? {} : { message_id: messageId });
  return action;
}

test('an observation shows QQ events as rich chat-record lines, with QQ numbers, message IDs, faces, and image URLs', async () => {
  const f = fixture(undefined, undefined, undefined, (store, cfg, { social, host }) => [
    makeTestAppInstance(createSnowlumaApp({ store, social }), {
      instanceId: 'qq_main',
      account: { platform: 'qq', accountId: '900' },
      settings: cfg.apps.qq_main!.settings,
      store,
      host,
    }),
  ]);
  f.store.setSetting('faces', { 424: { name: '续标识' } });
  const receive = (kind: string, actorId: number, payload: Record<string, unknown>, groupId?: number) =>
    f.store.receive(qqEvent({ key: crypto.randomUUID(), kind, at: Date.now(), text: '', groupId, actorId, payload }, f.store))!;
  try {
    const tea = receive('message', 8, { message_type: 'group', message_id: 40, sender: { nickname: '寒火', card: '' }, message: [{ type: 'text', data: { text: 'Tea at five' } }] }, 100);
    f.store.acknowledge(f.store.claim(10)!.batchId);
    const typing = receive('notice:notify:input_status', 7, { status_text: '对方正在输入...' });
    const image = receive('message', 7, { message_type: 'group', message_id: 41, sender: { nickname: 'nick', card: '地铁' }, message: [{ type: 'reply', data: { id: '40' } }, { type: 'image', data: { url: 'http://127.0.0.1/sticker.png', summary: '[动画表情]' } }] }, 100);
    receive('notice:group_msg_emoji_like:add', 7, { message_id: 40, likes: [{ emoji_id: '424', count: 1 }] }, 100);
    const card = receive('notice:group_card:', 7, { group_id: 100, user_id: 7, card_new: '地铁', card_old: '地下铁' }, 100);
    let observed = '';
    f.faux.setResponses([context => {
      observed = (context.messages.findLast(message => JSON.stringify(message).includes('New environment observations'))!.content as { text: string }[])
        .map(block => block.text).join('\n');
      return answer('Quiet');
    }]);
    await f.brain.run(f.store.claim(10)!);
    const time = '\\d\\d:\\d\\d:\\d\\d';
    assert.match(observed, new RegExp(`^Private chat with 地铁\\(7\\): \\[qq:900:private:7\\]\\n${time} ${eventRef(typing.id)} 地铁\\(7\\) is typing\\nGroup 100: \\[qq:900:group:100\\]\\n`, 'm'));
    assert.match(observed, new RegExp(`^${time} ${eventRef(image.id)} \\[message_id 41\\] 地铁\\(7\\): \\[reply to ${eventRef(tea.id)} \\(寒火\\(8\\): Tea at five\\)\\] \\[image 0 \\[动画表情\\]\\]$`, 'm'));
    assert.match(observed, new RegExp(`^${time} 地铁\\(7\\) reacted \\[emoji 424 续标识\\] to ${eventRef(tea.id)} \\(寒火\\(8\\): Tea at five\\) \\[message_id 40\\]$`, 'm'));
    assert.match(observed, new RegExp(`^${time} ${eventRef(card.id)} \\[notice:group_card:\\] 地铁\\(7\\) \\{"card_new":"地铁","card_old":"地下铁"\\}$`, 'm'));
    assert.doesNotMatch(observed, /— \d{4}-\d\d-\d\d —|"segments"|"sender"/);
    assert.ok(observed.includes(`Image 0 in ${eventRef(image.id)} could not be read; url: http://127.0.0.1/sticker.png`));
  } finally { f.store.close(); }
});

test('a quote shows the start of the quoted message, and its images are seen once with the quote', async () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const fetched: string[] = [];
  const f = fixture(undefined, undefined, undefined, (store, cfg, { social, host }) => [
    makeTestAppInstance(createSnowlumaApp({
      store,
      social,
      fetchUrl: async url => { fetched.push(url); return { data: PNG, type: 'image/png', url }; },
    }), {
      instanceId: 'qq_main',
      account: { platform: 'qq', accountId: '900' },
      settings: cfg.apps.qq_main!.settings,
      store,
      host,
    }),
  ]);
  const receive = (actorId: number, messageId: number, message: unknown[]) =>
    f.store.receive(qqEvent({ key: crypto.randomUUID(), kind: 'message', at: Date.now(), text: '', groupId: 100, actorId, payload: { message_type: 'group', message_id: messageId, sender: { nickname: actorId === 8 ? '寒火' : '地铁' }, message } }, f.store))!;
  const observe = async () => {
    let seen: { text: string; images: number } = { text: '', images: 0 };
    f.faux.setResponses([context => {
      const blocks = context.messages.findLast(message => JSON.stringify(message).includes('New environment observations'))!.content as { type: string; text?: string }[];
      seen = { text: blocks.filter(block => block.type === 'text').map(block => block.text).join('\n'), images: blocks.filter(block => block.type === 'image').length };
      return answer('Quiet');
    }]);
    await f.brain.run(f.store.claim(10)!);
    return seen;
  };
  try {
    const photo = receive(8, 50, [{ type: 'text', data: { text: '看' } }, { type: 'image', data: { url: 'http://127.0.0.1/cat.png' } }]);
    f.store.acknowledge(f.store.claim(10)!.batchId);
    const question = receive(7, 51, [{ type: 'reply', data: { id: '50' } }, { type: 'text', data: { text: '这是啥' } }]);
    const later = await observe();
    assert.match(later.text, new RegExp(`\\[reply to ${eventRef(photo.id)} \\(寒火\\(8\\): 看\\[image 0\\]\\)\\] 这是啥`));
    assert.ok(later.text.includes(`The following is image 0 from ${eventRef(photo.id)} (quoted in ${eventRef(question.id)}); url: http://127.0.0.1/cat.png`));
    assert.equal(later.images, 1);
    assert.deepEqual(fetched, ['http://127.0.0.1/cat.png']);

    fetched.length = 0;
    const again = receive(8, 52, [{ type: 'image', data: { url: 'http://127.0.0.1/dog.png' } }]);
    receive(7, 53, [{ type: 'reply', data: { id: '52' } }, { type: 'text', data: { text: '哈哈' } }]);
    const together = await observe();
    assert.ok(together.text.includes(`The following is image 0 from ${eventRef(again.id)}; url: http://127.0.0.1/dog.png`));
    assert.doesNotMatch(together.text, /quoted in/);
    assert.equal(together.images, 1);
    assert.deepEqual(fetched, ['http://127.0.0.1/dog.png']);
  } finally { f.store.close(); }
});

test('the QQ chat record shows everyone in order, folds echoes and reactions into the lines they belong to, and keeps chats apart', () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  try {
    const t = Date.parse('2026-10-28T13:00:00Z');
    const joke = say(store, 7, '地铁以前叫地下高铁', { messageId: 11, name: '寒火', at: t });
    say(store, 8, '1', { messageId: 12, name: '地铁', at: t + 1000 });
    store.receive(qqEvent({ key: 'typing', kind: 'notice:notify:input_status', at: t + 1500, text: 'typing', groupId: 100, actorId: 8, payload: {} }, store));
    const reply = sent(store, 'send_group_msg', { group_id: 100, message: [{ type: 'reply', data: { id: '11' } }, { type: 'text', data: { text: '听着就跑得好累' } }] }, -5);
    store.db.prepare('UPDATE actions SET created_at=? WHERE id=?').run(t + 2000, reply.id);
    say(store, 900, '听着就跑得好累', { messageId: -5, at: t + 2000 });
    notice(store, 'notice:group_msg_emoji_like:add', 8, { operator_id: 8, message_id: -5, likes: [{ emoji_id: '76', count: 1 }] }, t + 3000);
    notice(store, 'notice:group_msg_emoji_like:add', 8, { operator_id: 8, message_id: 11, likes: [{ emoji_id: '424', count: 1 }] }, t + 3500);
    sent(store, 'set_group_reaction', { group_id: 100, message_id: 11, code: '66', is_set: true });
    store.db.prepare("UPDATE actions SET created_at=? WHERE kind='qq_main__set_group_reaction'").run(t + 3600);
    notice(store, 'notice:group_msg_emoji_like:add', 900, { operator_id: 900, message_id: 11, likes: [{ emoji_id: '66', count: 1 }] }, t + 3700);
    notice(store, 'notice:group_recall:', 8, { operator_id: 8, message_id: 12 }, t + 4000);
    notice(store, 'notice:notify:poke', 7, { target_id: 900, action: '拍了拍', suffix: '的头' }, t + 5000);
    say(store, 7, 'private hello', { groupId: undefined, name: '寒火', at: t + 6000 });
    const text = new ChatRecord(store, 'qq:900:group:100', {}, undefined, undefined, [snowlumaChatRecordFormatter]).page(t, 50).text;
    assert.match(text, /^Chat record of group 100, from 2026-10-28T21:00:00\.000\+08:00:/);
    assert.match(text, /People: 寒火=qq:user:7, 地铁=qq:user:8; "me" is you/);
    assert.match(text, new RegExp(`21:00:00 ${eventRef(joke.id)} 寒火: 地铁以前叫地下高铁\\n  ↳ 地铁 reacted \\[emoji 424\\]\\n  ↳ me reacted \\[emoji 66\\]\\n`));
    assert.equal(text.match(/emoji 66/g)?.length, 1);
    assert.match(text, new RegExp(`21:00:02 me: \\[reply to ${eventRef(joke.id)} \\(寒火: 地铁以前叫地下高铁\\)\\] 听着就跑得好累\\n  ↳ 地铁 reacted \\[emoji 76\\]`));
    assert.match(text, /地铁 recalled their message #\w{8} \(地铁\)/);
    assert.match(text, /寒火 拍了拍 me的头/);
    assert.equal(text.match(/听着就跑得好累/g)?.length, 1);
    assert.doesNotMatch(text, /typing|private hello/);
    assert.match(text, /This is the end of the record so far\./);
    assert.match(new ChatRecord(store, 'qq:900:private:7', {}, undefined, undefined, [snowlumaChatRecordFormatter]).page(t, 50).text, /寒火: private hello/);
  } finally { store.close(); }
});

test('the QQ chat record names faces and reactions, shows what its own stickers are, and quotes what a separate reaction was on', async () => {
  const sticker = 'sticker:1';
  const social = { execute: async (kind: string) => kind === 'fetch_sys_faces' ? { packs: [{ pack_name: 'Default', emojis: [{ q_sid: '212', q_des: '/托腮' }, { q_sid: '277', q_des: '/汪汪' }, { q_sid: '🙂', q_des: '/smile' }] }] } : { message_id: -9 } };
  const f = fixture(social, undefined, undefined, (store, cfg, { host }) => [
    makeTestAppInstance(createSnowlumaApp({ store, social }), {
      instanceId: 'qq_main',
      account: { platform: 'qq', accountId: '900' },
      settings: cfg.apps.qq_main!.settings,
      store,
      host,
    }),
  ]);
  f.brain.thought.lifeOnly = false;
  try {
    f.store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
    const t = Date.now() - 60_000;
    say(f.store, 7, 'earlier joke here', { messageId: 30, name: '寒火', at: t - 3_600_000 });
    say(f.store, 8, 'look', { messageId: 31, name: '地铁', at: t, segments: [{ type: 'text', data: { text: 'look' } }, { type: 'face', data: { id: '277' } }] });
    notice(f.store, 'notice:group_msg_emoji_like:add', 7, { operator_id: 7, message_id: 31, likes: [{ emoji_id: '212', count: 1 }, { emoji_id: '128077', count: 1 }] }, t + 1000);
    const note = sent(f.store, 'modify_custom_face', { emoji_id: sticker, desc: 'A cat jumping for joy, for happy moments' });
    const face = sent(f.store, 'send_custom_face', { group_id: 100, emoji_id: sticker }, -6);
    const reaction = sent(f.store, 'set_group_reaction', { group_id: 100, message_id: 30, code: '212' });
    for (const [action, at] of [[note, t + 1500], [face, t + 2000], [reaction, t + 3000]] as const) f.store.db.prepare('UPDATE actions SET created_at=? WHERE id=?').run(at, action.id);
    const read = (args: Record<string, unknown>) => f.tools.current().find(tool => tool.name === 'read_chat_record')!.execute('read', args as never).then(result => (result.content[0] as { text: string }).text);
    const text = await read({ conversation: 'qq:900:group:100', from: new Date(t).toISOString() });
    assert.match(text, /地铁: look\[face 277 汪汪\]\n  ↳ 寒火 reacted \[emoji 212 托腮\]\[emoji 128077 👍\]/);
    assert.match(text, /me: \[saved sticker: A cat jumping for joy, for happy moments\]/);
    assert.match(text, /me reacted \[emoji 212 托腮\] to #\w{8} \(寒火: earlier joke here\)/);
    assert.match(await read({ conversation: 'qq:900:group:100', person: 'self' }), /me: \[saved sticker: A cat.*\n.*me reacted \[emoji 212 托腮\] to #\w{8} \(寒火: earlier joke here\)/);
  } finally { f.store.close(); }
});
