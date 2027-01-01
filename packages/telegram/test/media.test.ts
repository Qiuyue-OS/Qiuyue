import test from 'node:test';
import assert from 'node:assert/strict';
import { config, makeTestAppInstance } from '../../../test/helpers/runtime.js';
import { AppHost } from '../../../src/app-host.js';
import { createTelegramApp } from '../index.js';
import { Store } from '../../../src/store.js';
import { loadEventMedia, ToolRuntime, type ThoughtContext } from '../../../src/tool-runtime.js';

const limits = { maxMediaBytes: 1_000_000, maxMediaSeconds: 60 };

test('Telegram voice, audio, and video come in the formats Telegram holds them, with the length it gives', async () => {
  const response = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } });
  const updates = [
    { update_id: 1, message: { message_id: 1, chat: { id: 7, type: 'private' }, from: { id: 7 }, date: 1, voice: { file_id: 'voice_file', duration: 7, mime_type: 'audio/ogg', file_size: 3 } } },
    { update_id: 2, message: { message_id: 2, chat: { id: 7, type: 'private' }, from: { id: 7 }, date: 2, video_note: { file_id: 'note_file', duration: 12, length: 240 } } },
    { update_id: 3, message: { message_id: 3, chat: { id: 7, type: 'private' }, from: { id: 7 }, date: 3, audio: { file_id: 'song_file', duration: 200, mime_type: 'audio/mp4', title: 'Song' } } },
    { update_id: 4, message: { message_id: 4, chat: { id: 7, type: 'private' }, from: { id: 7 }, date: 4, text: 'no media' } },
    { update_id: 5, message: { message_id: 5, chat: { id: 7, type: 'private' }, from: { id: 7 }, date: 5, document: { file_id: 'paper_file', file_name: 'paper.pdf', mime_type: 'application/pdf', file_size: 3 } } },
    { update_id: 6, message: { message_id: 6, chat: { id: 7, type: 'private' }, from: { id: 7 }, date: 6, document: { file_id: 'zip_file', file_name: 'a.zip', mime_type: 'application/zip' } } },
  ];
  const downloads: string[] = [];
  const store = new Store(':memory:');
  const host = new AppHost();
  const tgInstance = makeTestAppInstance(
    createTelegramApp({
      fetcher: (async url => {
        const value = String(url);
        if (value.includes('/file/bot')) { downloads.push(value.split('/file/bot900:test/')[1]!); return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'application/octet-stream' } }); }
        const method = value.split('/').at(-1);
        return response(method === 'getMe' ? { id: 900 } : method === 'getWebhookInfo' ? { url: '' } : method === 'getFile' ? { file_id: 'any', file_path: 'voice/file_1.oga', file_size: 3 } : updates);
      }) as typeof fetch,
    }),
    {
      instanceId: 'tg_main',
      account: { platform: 'telegram', accountId: '900' },
      tokenEnv: 'TG_TOKEN',
      credential: () => '900:test',
      settings: { url: 'https://api.telegram.org', receive: 'manual', maxFileBytes: 50_000_000 },
      store,
      host,
      activate: false,
    },
  );
  host.install([tgInstance]);
  try {
    const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
    const tools = host.bind(new ToolRuntime({ ...config(), apps: {} }, store, () => thought, host))([]);
    await host.start(); await tools.find(tool => tool.name === 'tg_main__getUpdates')!.execute('test', {});
    const events = store.claim(10)!.events.filter(event => event.kind === 'message');
    const [voice, note, song, plain, paper, archive] = events.map(event => host.media(event));
    assert.deepEqual(voice!.map(({ kind, seconds, bytes }) => ({ kind, seconds, bytes })), [{ kind: 'voice', seconds: 7, bytes: 3 }]);
    assert.deepEqual(note!.map(({ kind, seconds }) => ({ kind, seconds })), [{ kind: 'video', seconds: 12 }]);
    assert.deepEqual(song!.map(({ kind, seconds }) => ({ kind, seconds })), [{ kind: 'audio', seconds: 200 }]);
    assert.deepEqual(plain, []);
    // A PDF sent as a document is read as one; a file of any other kind stays a name.
    assert.deepEqual(paper!.map(({ kind, bytes }) => ({ kind, bytes })), [{ kind: 'document', bytes: 3 }]);
    assert.deepEqual(archive, []);
    // The download names no type, so the message's own does; a video note is an MP4.
    assert.deepEqual(await loadEventMedia(limits, voice![0]!), { type: 'media', mimeType: 'audio/ogg', data: Buffer.from([1, 2, 3]).toString('base64'), seconds: 7 });
    assert.equal((await loadEventMedia(limits, note![0]!)).mimeType, 'video/mp4');
    assert.deepEqual(downloads, ['voice/file_1.oga', 'voice/file_1.oga']);
    await assert.rejects(loadEventMedia(limits, song![0]!), /runs 200s; at most 60s/);
    // A failure says nothing of the address, which holds the account's token.
    await assert.rejects(voice![0]!.load!(2), error => error instanceof Error && error.message === 'Telegram media unavailable; it has not been perceived.');
  } finally { await host.stop(); store.close(); }
});
