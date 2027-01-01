import test from 'node:test';
import assert from 'node:assert/strict';
import { displayImageUrl, projectActionDisplay } from '../../src/display-message.js';
import { discordDisplayProjector } from '../../packages/discord/index.js';
import { telegramDisplayProjector } from '../../packages/telegram/index.js';
import { Monitor } from '../../src/monitor.js';

const chatProjectors = [discordDisplayProjector, telegramDisplayProjector];
import { Store } from '../../src/store.js';
import { config } from '../helpers/runtime.js';
import { feedItems as browserFeedItems, getIdentityName, presentItem as browserPresentItem, imageUrl, setIdentityName } from '../../src/webui/public/feed-model.js';
import { setLang } from '../../src/webui/public/lib.js';

// The page's modules are plain JavaScript; what they return is asserted below, not typed.
const feedItems = browserFeedItems as (records: unknown[], options?: Record<string, unknown>) => any[];
const presentItem = browserPresentItem as (item: unknown, options?: Record<string, unknown>) => any;

// The monitor projects a message for every chat event; the feed never builds one from the raw text.
const item = (overrides: Record<string, unknown> = {}) => {
  const record: Record<string, unknown> = { id: 'event', at: 100, type: 'environment', title: 'Received', text: 'Hello', eventKind: 'message', state: 'processed', ...overrides };
  return record.type === 'environment' && record.eventKind === 'message'
    ? { message: { direction: 'incoming', parts: [{ kind: 'text', text: record.text }] }, ...record } : record;
};

test('live and restored messages retain ordered text, quotes and image URLs without carrying image bytes', () => {
  const cfg = config(), store = new Store(':memory:');
  const monitor = new Monitor(cfg, store, 2000, name => name === cfg.model.apiKeyEnv ? 'display-secret' : undefined, { projectors: () => chatProjectors });
  try {
    const event = store.receive({
      key: 'discord:disp:1',
      kind: 'message',
      at: Date.now(),
      text: 'Look at this display-secret',
      source: {
        platform: 'discord',
        accountId: '900000000000000001',
        instance: 'discord_main',
        conversation: 'discord:900000000000000001:channel:100',
        conversationType: 'channel',
        conversationName: 'Rain club',
        actor: 'discord:user:7',
        actorName: 'Lin',
        messageId: '42',
        own: false,
        addressed: true,
        attention: 'normal',
      },
      payload: {
        t: 'MESSAGE_CREATE',
        d: {
          id: '42',
          channel_id: '100',
          content: 'Look at this display-secret',
          author: { id: '7', username: 'Lin' },
          referenced_message: { id: '11', content: 'Earlier note' },
          attachments: [
            { id: 'att1', filename: 'photo.png', content_type: 'image/png', url: 'https://cdn.discordapp.com/attachments/1/2/photo.png', proxy_url: 'base64://private-image-bytes' },
          ],
        },
      },
    })!;
    const project = (view: Monitor) => view.snapshot().items.find(entry => entry.id === event.id)!;
    const live = project(monitor);
    assert.equal(live.sender, 'Lin'); assert.equal(live.sourceName, 'Rain club');
    assert.equal(live.message?.direction, 'incoming');
    assert.deepEqual(live.message?.parts.map(part => part.kind), ['reply', 'text', 'image']);
    assert.equal(live.message?.parts[2]?.url, 'https://cdn.discordapp.com/attachments/1/2/photo.png');
    assert.equal(live.message?.parts[1]?.text, 'Look at this <REDACTED>');
    assert.ok(!JSON.stringify(live).includes('private-image-bytes'));
    const restored = new Monitor(cfg, store, 2000, name => name === cfg.model.apiKeyEnv ? 'display-secret' : undefined, { projectors: () => chatProjectors });
    try { assert.deepEqual(project(restored).message, live.message); } finally { restored.close(); }
  } finally { monitor.close(); store.close(); }
});

test('outgoing messages preserve unknown and failed outcomes in the browser projection', () => {
  const cfg = config(), store = new Store(':memory:'), monitor = new Monitor(cfg, store, 2000, () => undefined, { projectors: () => chatProjectors });
  try {
    const action = store.beginAction('send', 'tg_main__sendPhoto', { chat_id: -100123, caption: 'Hello', photo: 'https://example.com/a.png' }, []).action;
    for (const state of ['pending', 'unknown', 'failed', 'success'] as const) {
      if (state !== 'pending') store.finishAction(action.id, state, {});
      const view = presentItem(monitor.snapshot().items.find(entry => entry.id === action.id));
      assert.equal(view.message.direction, 'outgoing'); assert.equal(view.state, state);
      assert.equal(view.message.parts[1].url, 'https://example.com/a.png');
      assert.equal(view.stateLabel, { pending: 'Sending', unknown: 'Delivery unconfirmed', failed: 'Not sent', success: 'Sent' }[state]);
    }
  } finally { monitor.close(); store.close(); }
});

test('media projections reject local files, executable URLs, embedded credentials and Telegram bot URLs', () => {
  for (const value of ['file:///etc/passwd', 'javascript:alert(1)', 'data:image/svg+xml,<svg/>', 'base64://image-bytes', 'https://user:password@example.com/a', 'https://api.telegram.org/file/bot123:secret/photo.png', '//example.com/a']) {
    assert.equal(displayImageUrl(value), undefined, value); assert.equal(imageUrl(value), undefined, value);
  }
  assert.equal(imageUrl('/api/gallery/drawing%3Aabc-123/image'), '/api/gallery/drawing%3Aabc-123/image');
  assert.equal(displayImageUrl('drawing:abc-123'), '/api/gallery/drawing%3Aabc-123/image');
  const outgoingMessage = (kind: string, args: Record<string, unknown>) => projectActionDisplay({
    id: 'a:1', key: 'send', fingerprint: '', kind, args, sources: [], status: 'pending', result: null, createdAt: 0,
  }, chatProjectors).message;
  assert.equal(outgoingMessage('telegram_main__sendMessage', { text: 'Hello' })?.parts[0]?.text, 'Hello');
  assert.equal(outgoingMessage('discord_main__createMessage', { channel_id: '100', content: 'Hi Discord' })?.parts[0]?.text, 'Hi Discord');
  assert.equal(outgoingMessage('telegram_main__getMe', { message: 'Not a send' }), undefined);
});

test('the feed uses occurrence time, keeps failures visible, and filters routine records without losing details', () => {
  const records = [item({ id: 'new', at: 300 }), item({ id: 'request', at: 400, type: 'system', title: 'model_request_finished', text: '{"status":"success","model":"test"}', eventKind: undefined }), item({ id: 'old-updated', at: 100 }), item({ id: 'failed-request', at: 200, type: 'system', title: 'model_request_finished', text: '{"status":"error"}', eventKind: undefined })];
  assert.deepEqual(feedItems(records).map(view => view.item.id), ['new', 'failed-request', 'old-updated']);
  assert.equal(feedItems(records, { quiet: true }).length, 4);
  assert.equal(feedItems(records, { filter: 'messages' }).length, 2);
  assert.equal(feedItems(records, { filter: 'system' })[0].state, 'error');
  assert.equal(feedItems(records, { quiet: true })[0].item.text, records[1]!.text);
});

test('chat leads the feed, what she does annotates it, bookkeeping folds to a mark, and failures stand out', () => {
  const level = (overrides: Record<string, unknown>) => presentItem(item(overrides)).level;
  assert.equal(level({}), 'primary');
  assert.equal(level({ type: 'action', title: 'qq__send_private_msg', text: '{"message":"Hi"}', message: { direction: 'outgoing', parts: [{ kind: 'text', text: 'Hi' }] }, eventKind: undefined, state: 'unknown' }), 'primary');
  assert.equal(level({ type: 'tool', title: 'remember', text: '{"content":"A note"}', eventKind: undefined, state: 'done' }), 'secondary');
  assert.equal(level({ type: 'assistant', text: 'Thinking aloud.', eventKind: undefined, state: 'stop' }), 'secondary');
  assert.equal(level({ eventKind: 'notice:notify:poke' }), 'secondary');
  assert.equal(level({ type: 'action', title: 'qq__set_msg_emoji_like', text: '{}', eventKind: undefined, state: 'unknown' }), 'secondary');
  assert.equal(level({ type: 'run', title: 'Thinking run', eventKind: undefined, state: 'done', summary: '1 actions succeeded' }), 'minor');
  assert.equal(level({ type: 'system', title: 'model_request_finished', text: '{"status":"aborted"}', eventKind: undefined, state: undefined }), 'minor');
  assert.equal(level({ type: 'system', title: 'thought_error', text: '{"message":"boom"}', eventKind: undefined, state: 'error' }), 'alert');
  assert.equal(level({ type: 'run', title: 'Thinking run', eventKind: undefined, state: 'failed' }), 'alert');
  assert.equal(level({ type: 'action', title: 'qq__set_msg_emoji_like', text: '{}', eventKind: undefined, state: 'failed' }), 'alert');
  // She reads a tool's failure and carries on, so it stays a note that says it failed.
  const tool = presentItem(item({ type: 'tool', title: 'recall', text: '{"query":"x"}', eventKind: undefined, state: 'error' }));
  assert.equal(tool.level, 'secondary'); assert.equal(tool.tone, 'bad');

  const records = [
    item({ id: 'chat', at: 400 }),
    item({ id: 'run', at: 300, type: 'run', title: 'Thinking run', eventKind: undefined, state: 'done' }),
    item({ id: 'error', at: 200, type: 'system', title: 'thought_error', text: '{}', eventKind: undefined, state: 'error' }),
    item({ id: 'note', at: 100, type: 'tool', title: 'remember', text: '{}', eventKind: undefined, state: 'done' }),
  ];
  assert.deepEqual(feedItems(records).map(view => view.item.id), ['chat', 'run', 'error', 'note']);
  assert.deepEqual(feedItems(records, { compact: true }).map(view => view.item.id), ['chat', 'error', 'note']);
});

test('life event summaries describe structured facts and model prose is never presented as a sent message', () => {
  const recovered = presentItem(item({ eventKind: 'recovery_backlog', eventData: { chats: [{ conversation: 'chat:10:group:100', messages: 11 }] } }));
  assert.match(recovered.title, /reconnecting/);
  assert.deepEqual(recovered.facts, [{ label: 'Group · 100', value: '11 messages' }]);
  const rest = presentItem(item({ eventKind: 'rest_backlog', text: 'While you rested: internal refs', eventData: { chats: [{ conversation: 'qq:900:group:100', messages: 11, notices: 2 }] } }));
  assert.equal(rest.message, undefined); assert.match(rest.text, /1 conversations/);
  assert.deepEqual(rest.facts, [{ label: 'Group · 100', value: '11 messages · 2 notices' }]);
  const thought = presentItem(item({ type: 'assistant', text: 'I will say hello.' }));
  assert.equal(thought.message, undefined); assert.equal(thought.facts[0].value, 'Not sent to a conversation');
  const revision = presentItem(item({ eventKind: 'memory_revision', text: 'memory:1 replaces memory:2', eventData: { revisions: [{ memoryId: 'memory:1' }], cites: ['state:activity'] } }));
  assert.ok(!revision.text.includes('memory:1')); assert.equal(revision.facts.length, 2);
});

test('Telegram incoming and outgoing messages project through adapter display hooks, and custom projector URLs are sanitized', () => {
  const cfg = config(), store = new Store(':memory:');
  const monitor = new Monitor(cfg, store, 2000, () => undefined, {
    projectors: () => [...chatProjectors, {
      platform: 'custom',
      projectEvent: event => ({
        sender: 'ExtUser',
        sourceName: 'ExtRoom',
        message: {
          direction: 'incoming',
          parts: [
            { kind: 'text', text: event.text },
            { kind: 'image', text: 'bad', url: 'javascript:alert(1)' },
            { kind: 'image', text: 'api', url: '/api/secrets' },
            { kind: 'image', text: 'drawing', url: 'drawing:abc-123' },
          ],
        },
      }),
    }],
  });
  try {
    const incoming = store.receive({
      key: 'tg:disp:1', kind: 'message', at: Date.now(), text: 'Look at this photo',
      source: { platform: 'telegram', accountId: '900', instance: 'tg_main', conversation: 'telegram:900:group:-100123', conversationType: 'group', conversationName: 'Studio', actor: 'telegram:user:7', actorName: 'Lin', messageId: '55', own: false, addressed: true, attention: 'normal' },
      payload: { update_id: 1, message: { message_id: 55, chat: { id: -100123, type: 'supergroup', title: 'Studio' }, reply_to_message: { message_id: 50, text: 'Earlier note' }, caption: 'Look at this photo', photo: [{ file_id: 'p1' }] } },
    })!;
    const tgItem = monitor.snapshot().items.find(entry => entry.id === incoming.id)!;
    assert.equal(tgItem.sender, 'Lin');
    assert.equal(tgItem.sourceName, 'Studio');
    assert.deepEqual(tgItem.message?.parts.map(part => part.kind), ['reply', 'text', 'image']);
    assert.equal(tgItem.message?.parts[0]?.text, 'Earlier note');
    assert.equal(tgItem.message?.parts[1]?.text, 'Look at this photo');

    const sent = store.beginAction('tg:send:photo', 'tg_main__sendPhoto', { chat_id: -100123, photo: 'drawing:abc-123', caption: 'Finished sketch' }, [], [], null, 'telegram:900:group:-100123').action;
    const sentItem = monitor.snapshot().items.find(entry => entry.id === sent.id)!;
    assert.equal(sentItem.sourceName, 'Studio');
    assert.equal(sentItem.message?.direction, 'outgoing');
    assert.deepEqual(sentItem.message?.parts, [
      { kind: 'text', text: 'Finished sketch' },
      { kind: 'image', text: '', url: '/api/gallery/drawing%3Aabc-123/image' },
    ]);

    const custom = store.receive({
      key: 'custom:1', kind: 'message', at: Date.now() + 1, text: 'Hi from custom',
      source: { platform: 'custom', accountId: '1', instance: 'ext_main', conversation: 'custom:1:channel:general', conversationType: 'channel', own: false, addressed: true, attention: 'normal' },
      payload: {},
    })!;
    const customItem = monitor.snapshot().items.find(entry => entry.id === custom.id)!;
    assert.equal(customItem.sender, 'ExtUser');
    assert.equal(customItem.sourceName, 'ExtRoom');
    assert.equal(customItem.message?.parts[1]?.url, undefined);
    assert.equal(customItem.message?.parts[2]?.url, undefined);
    assert.equal(customItem.message?.parts[3]?.url, '/api/gallery/drawing%3Aabc-123/image');
  } finally { monitor.close(); store.close(); }
});

test('outgoing messages in feed-model use configured resident display name or neutral fallback instead of hardcoded character name', () => {
  const outgoingAction = item({ type: 'action', title: 'discord_main__createMessage', text: '{"content":"Hello"}', message: { direction: 'outgoing', parts: [{ kind: 'text', text: 'Hello' }] }, eventKind: undefined, state: 'success' });
  const prevDocument = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = { documentElement: { lang: 'en' } };
  try {
    setIdentityName('');
    setLang('en');
    assert.equal(getIdentityName(), 'Digital Life');
    assert.equal(presentItem(outgoingAction).title, 'Digital Life');

    setLang('zh');
    assert.equal(getIdentityName(), '数字生命');
    assert.equal(presentItem(outgoingAction).title, '数字生命');

    setIdentityName('Lin Cheng');
    assert.equal(getIdentityName(), 'Lin Cheng');
    assert.equal(presentItem(outgoingAction).title, 'Lin Cheng');
    assert.equal(feedItems([outgoingAction])[0].title, 'Lin Cheng');

    // Per-call override takes precedence over module state.
    assert.equal(presentItem(outgoingAction, { identityName: '林澄' }).title, '林澄');
    assert.equal(feedItems([outgoingAction], { identityName: '林澄' })[0].title, '林澄');
  } finally {
    setIdentityName('');
    setLang('en');
    if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDocument;
  }
});
