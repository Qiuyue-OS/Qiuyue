import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformNetwork, ReadingHistory, canShareInChat, chatShareTarget, networkDefaults } from '../index.js';
import type { AppInspector } from '../../../src/app-sdk.js';
import { conversationRef } from '../../../src/identity.js';
import { Store } from '../../../src/store.js';
import { json, storage } from './fixtures.js';

test('rate limits and cooldown survive new clients; aborted requests, redirects and oversized responses do not become readings', async () => {
  const store = new Store(':memory:'); let calls = 0;
  const options = { ...networkDefaults, requestGapMs: 0, requestsPerDay: 1 };
  const transport = (async () => { calls++; return json({ ok: true }); }) as typeof fetch;
  try {
    const client = new PlatformNetwork('bilibili', storage(store, 'bili_main'), options, transport);
    await assert.rejects(client.json('https://api.bilibili.com/test', {}, AbortSignal.abort())); assert.equal(calls, 0);
    await client.json('https://api.bilibili.com/test');
    await assert.rejects(new PlatformNetwork('bilibili', storage(store, 'bili_main'), options, transport).json('https://api.bilibili.com/test'), /budget exhausted/); assert.equal(calls, 1);
    // A write refused by the app's own limits throws ActionNotDispatchedError (dispatched === false); one the platform answered does not.
    await assert.rejects(new PlatformNetwork('bilibili', storage(store, 'bili_main'), options, transport).write('https://api.bilibili.com/test'), (error: Error & { dispatched?: boolean }) => /budget exhausted/.test(error.message) && error.dispatched === false); assert.equal(calls, 1);
    await assert.rejects(new PlatformNetwork('xiaohongshu', storage(store, 'xhs_write'), { ...options, requestsPerDay: 10 }, (async () => json({}, 500)) as typeof fetch).write('http://127.0.0.1:18060/api/v1/feeds/like'), (error: Error & { dispatched?: boolean }) => /HTTP 500/.test(error.message) && error.dispatched === undefined);
    const blocked = new PlatformNetwork('xiaohongshu', storage(store, 'xhs_main'), { ...options, requestsPerDay: 10 }, (async () => json({}, 429)) as typeof fetch);
    await assert.rejects(blocked.json('http://127.0.0.1:18060/api/v1/feeds/list'), /HTTP 429/);
    await assert.rejects(new PlatformNetwork('xiaohongshu', storage(store, 'xhs_main'), options, transport).json('http://127.0.0.1:18060/api/v1/feeds/list'), /cooling down/);
    store.setSetting('app:bili_main:requests', { day: '', count: 0, at: 0 });
    const redirect = new PlatformNetwork('bilibili', storage(store, 'bili_main'), { ...options, requestsPerDay: 10 }, (async (_url, init) => { assert.equal(init?.redirect, 'manual'); return new Response(null, { status: 302, headers: { location: 'https://evil.example' } }); }) as typeof fetch);
    await assert.rejects(redirect.json('https://api.bilibili.com/test'), /HTTP 302/);
    const large = new PlatformNetwork('bilibili', storage(store, 'bili_main'), { ...options, requestsPerDay: 10 }, (async () => new Response('a'.repeat(4_000_001))) as typeof fetch);
    await assert.rejects(large.json('https://api.bilibili.com/test'), /size limit/);
  } finally { store.close(); }
});

test('kept items survive history eviction, local notes are not evidence, and list pagination is bounded', () => {
  const store = new Store(':memory:'), history = new ReadingHistory(storage(store, 'bili_main'));
  try {
    history.discover([{ id: 'kept', title: 'Keep this', url: 'https://example.com/keep', author: 'A' }]); history.keep('kept', true, 'My intention');
    history.discover(Array.from({ length: 240 }, (_, i) => ({ id: String(i), title: `Video ${i}`, url: `https://example.com/${i}`, author: 'B' })));
    assert.equal(history.list(false, 0).items.length, 20); assert.equal(history.list(false, 0).nextOffset, 20);
    assert.equal(history.list(true, 0).items[0]?.note, 'My intention'); assert.equal(history.list(true, 0).items[0]?.sourceId, undefined);
    assert.equal(history.get('kept')?.readAt, undefined); assert.throws(() => history.keep('invented', true), /before keeping/);
  } finally { store.close(); }
});

test('chatShareTarget resolves a conversation through the chat App providing the capability, with strict validation', () => {
  const chatApps = [
    { instanceId: 'discord_main', appId: 'discord', platform: 'discord', accountId: '1234567890123456789' },
    { instanceId: 'telegram_main', appId: 'telegram', platform: 'telegram', accountId: '1000000002' },
  ];
  const dm = 'discord:1234567890123456789:channel:876543210987654321';
  const channel = 'discord:1234567890123456789:channel:987654321098765432';
  const topic = conversationRef({ platform: 'telegram', accountId: '1000000002' }, 'thread', '-100123/17');
  const inspector: AppInspector = {
    list: () => chatApps,
    allowed: () => true,
    chatTarget: () => undefined,
    providers: capability => chatApps.map(app => ({ ...app, capability })),
    // What the sending App knows about a chat: one Discord channel ID is a DM.
    capabilityTarget: (instance, _capability, args) => args.conversation === dm ? { instance, type: 'private', id: '876543210987654321' } : undefined,
  };
  assert.equal(canShareInChat(inspector), true);

  // The sending App's own answer wins over what the reference suggests, so policy and the action record see the real chat.
  assert.deepEqual(chatShareTarget(inspector, { conversation: dm }).chat, { instance: 'discord_main', type: 'private', id: '876543210987654321' });

  const dc = chatShareTarget(inspector, { conversation: channel });
  assert.equal(dc.platform, 'discord');
  assert.deepEqual(dc.target, { conversation: channel });
  assert.deepEqual(dc.chat, { instance: 'discord_main', type: 'channel', id: '987654321098765432' });
  assert.equal(dc.extractMessageId({ id: '555555555555555555' }), '555555555555555555');

  const tg = chatShareTarget(inspector, { conversation: topic });
  assert.equal(tg.platform, 'telegram');
  assert.deepEqual(tg.chat, { instance: 'telegram_main', type: 'thread', id: '-100123/17' });
  assert.equal(tg.extractMessageId({ message_id: 42 }), 42);

  assert.throws(() => chatShareTarget(inspector, { conversation: ' ' }), /must not be blank/);
  assert.throws(() => chatShareTarget(inspector, { platform: 'qq', conversation: channel }), /conflicts with platform/);
  assert.throws(() => chatShareTarget(inspector, { instance: 'telegram_main', conversation: channel }), /does not match app instance/);
  assert.throws(() => chatShareTarget(inspector, { conversation: 'qq:1000000001:private:7' }), /No chat app instance providing messaging\.sendLink/);
});
