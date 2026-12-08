import test from 'node:test';
import assert from 'node:assert/strict';
import { createModels, fauxAssistantMessage as answer, type Model } from '@earendil-works/pi-ai';
import { config, fixture, makeTestAppInstance, qqEvent } from '../../../test/helpers.js';
import { PiBrain } from '../../../src/brain.js';
import { AppHost } from '../../../src/app-host.js';
import { createSnowlumaApp } from '../index.js';
import type { SocialAdapter } from '../../../src/platform.js';
import { Store } from '../../../src/store.js';
import { loadEventMedia } from '../../../src/tool-runtime.js';
import { createTools } from '../../../src/tools.js';

function mp3(frames: number, rate = 9): Buffer {
  const kbps = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128][rate]!;
  const frame = Buffer.alloc(Math.floor(144_000 * kbps / 44_100)); frame.set([0xff, 0xfb, rate << 4, 0]);
  return Buffer.concat(Array.from({ length: frames }, () => frame));
}
function box(type: string, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content); const head = Buffer.alloc(8); head.writeUInt32BE(body.length + 8); head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
}
function mp4(timescale: number, duration: number): Buffer {
  const header = Buffer.alloc(100);
  header.writeUInt32BE(timescale, 12); header.writeUInt32BE(duration, 16);
  return Buffer.concat([box('ftyp', Buffer.from('isom\0\0\x02\0', 'latin1')), box('mdat', Buffer.alloc(64)), box('moov', box('mvhd', header))]);
}
function pdf(pages: number): Buffer {
  const tree = `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, index) => `${index + 3} 0 R`).join(' ')}] /Count ${pages} >>`;
  return Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n${tree}\nendobj\n%%EOF\n`, 'latin1');
}

const VOICE = mp3(100);
const limits = { maxMediaBytes: 1_000_000, maxMediaSeconds: 60 };

test('QQ voice is converted by SnowLuma and video fetched from its address, numbered together as the record numbers them', async () => {
  const cfg = config();
  const accountId = cfg.apps.qq_main!.accountId!;
  const calls: { action: string; args: Record<string, unknown> }[] = [];
  const adapter: SocialAdapter = { execute: async (action, args) => { calls.push({ action, args }); return args.file === 'broken.amr' ? { file: '', url: '', file_size: '0', file_name: '' } : { base64: VOICE.toString('base64'), out_format: 'mp3' }; } };
  const fetched: string[] = [];
  const store = new Store(':memory:');
  const host = new AppHost();
  host.install([makeTestAppInstance(
    createSnowlumaApp({
      store,
      social: adapter,
      fetchUrl: async (url, options) => { fetched.push(`${url} ${options.maxBytes}`); return { data: mp4(1000, 5016), type: 'application/octet-stream', url }; },
    }),
    { instanceId: 'qq_main', account: { platform: 'qq', accountId }, settings: cfg.apps.qq_main!.settings, store, host },
  )]);
  try {
    const message = [
      { type: 'record', data: { file: 'spoken.amr', url: 'https://multimedia.nt.qq.com.cn/voice' } },
      { type: 'text', data: { text: 'look' } },
      { type: 'video', data: { file: 'clip.mp4', url: 'https://multimedia.nt.qq.com.cn/clip' } },
      { type: 'record', data: { file: 'broken.amr' } },
      { type: 'video', data: { file: 'lost.mp4' } },
    ];
    const event = store.receive(qqEvent({ key: 'qq:media', kind: 'message', at: Date.now(), text: 'look', groupId: 100, actorId: 7, payload: { message } }, store))!;
    const media = host.media(event);
    assert.deepEqual(media.map(item => item.kind), ['voice', 'video', 'voice', 'video']);
    assert.deepEqual(await media[0]!.load!(1_000_000), { data: VOICE, mimeType: 'audio/mpeg' });
    assert.deepEqual(calls, [{ action: 'get_record', args: { file: 'spoken.amr', out_format: 'mp3' } }]);
    const clip = await loadEventMedia({ maxMediaBytes: 500_000, maxMediaSeconds: 60 }, media[1]!);
    assert.equal(clip.mimeType, 'video/mp4'); assert.equal(clip.seconds, 5);
    assert.deepEqual(fetched, ['https://multimedia.nt.qq.com.cn/clip 500000']);
    await assert.rejects(media[2]!.load!(1_000_000), /no converted audio/);
    await assert.rejects(media[0]!.load!(100), /exceeds the size limit/);
    await assert.rejects(media[3]!.load!(1_000_000), /no readable address/);
  } finally { store.close(); }
});

test('a QQ file is seen as an image or perceived as media by its name, fetched from a current address', async () => {
  const cfg = config(); const accountId = cfg.apps.qq_main!.accountId!;
  const asked: { action: string; args: Record<string, unknown> }[] = []; let refuse = false;
  const adapter: SocialAdapter = { execute: async (action, args) => { asked.push({ action, args }); if (refuse) throw new Error('not allowed'); return { url: `https://current.example/${args.file_id}` }; } };
  const fetched: string[] = [];
  const store = new Store(':memory:');
  const host = new AppHost();
  host.install([makeTestAppInstance(
    createSnowlumaApp({
      store,
      social: adapter,
      fetchUrl: async (url, options) => { fetched.push(`${url} ${options.maxBytes}`); return { data: url.includes('paper') ? pdf(7) : Buffer.from('bytes'), type: 'application/octet-stream', url }; },
    }),
    { instanceId: 'qq_main', account: { platform: 'qq', accountId }, settings: cfg.apps.qq_main!.settings, store, host },
  )]);
  const file = (name: string, id: string, size = 1000, extra: Record<string, unknown> = {}) => ({ type: 'file', data: { file: name, name, file_id: id, id, file_size: size, size, url: `https://stale.example/${id}`, file_hash: '', ...extra } });
  try {
    const message = [
      { type: 'image', data: { url: 'https://multimedia.nt.qq.com.cn/picture', summary: '' } },
      file('photo.PNG', 'photo'), file('paper.pdf', 'paper', 2_000_000), file('archive.zip', 'archive'), file('song.flac', 'song'), file('huge.jpg', 'huge', 9_000_000),
    ];
    const group = store.receive(qqEvent({ key: 'qq:files', kind: 'message', at: Date.now(), text: 'files', groupId: 100, actorId: 7, payload: { message } }, store))!;
    const images = host.images(group);
    assert.deepEqual(images.map(image => [image.label.replace(/#[0-9a-f]+/, '#ref').replace(/; url.*/, ''), image.autoView]), [
      ['The following is image 0 from #ref', true],
      ['The following is image 1 from #ref, sent as the file photo.PNG', true],
      ['The following is image 2 from #ref, sent as the file huge.jpg', false],
    ]);
    assert.deepEqual(await images[1]!.load(), { data: Buffer.from('bytes'), mimeType: 'image/png' });
    assert.deepEqual(asked, [{ action: 'get_group_file_url', args: { group_id: 100, file_id: 'photo' } }]);
    assert.deepEqual(fetched, [`https://current.example/photo ${cfg.limits.maxMediaBytes}`]);
    const media = host.media(group);
    assert.deepEqual(media.map(item => [item.kind, item.bytes]), [['document', 2_000_000], ['audio', 1000]]);
    const paper = await loadEventMedia({ ...cfg.limits, maxMediaBytes: 3_000_000 }, media[0]!);
    assert.equal(paper.mimeType, 'application/pdf'); assert.equal(paper.pages, 7);
    assert.equal(fetched.at(-1), 'https://current.example/paper 3000000');
    await assert.rejects(loadEventMedia({ ...cfg.limits, maxMediaBytes: 1_000_000 }, media[0]!), /This document is 2\.0 MB; at most 1\.0 MB/);
    refuse = true;
    assert.equal((await media[1]!.load!(1_000_000)).mimeType, 'audio/flac');
    assert.equal(fetched.at(-1), 'https://stale.example/song 1000000');
    refuse = false; asked.length = 0;
    const direct = store.receive(qqEvent({ key: 'qq:private-file', kind: 'message', at: Date.now(), text: 'file', actorId: 7, payload: { message: [file('notes.pdf', 'notes', 500, { file_hash: 'HASH' })] } }, store))!;
    await host.media(direct)[0]!.load!(1_000_000);
    assert.deepEqual(asked, [{ action: 'get_private_file_url', args: { user_id: 7, file_id: 'notes', file_hash: 'HASH' } }]);
  } finally { store.close(); }
});

test('an observation numbers what a file can be asked for as, and leaves other files as names', async () => {
  const social: SocialAdapter = { execute: async () => ({ message_id: -1 }) };
  const f = fixture(social, undefined, undefined, (store, cfg, { host }) => [
    makeTestAppInstance(createSnowlumaApp({ store, social }), {
      instanceId: 'qq_main',
      account: { platform: 'qq', accountId: '900' },
      settings: cfg.apps.qq_main!.settings,
      store,
      host,
    }),
  ]);
  const models = createModels(); models.setProvider(f.faux.provider);
  let brain!: PiBrain;
  const tools = createTools(f.cfg, f.store, () => brain.thought, undefined, f.plugins);
  const hearing = { api: 'google-generative-ai', input: ['text', 'image', 'audio'] } as unknown as Partial<Model<any>>;
  brain = new PiBrain(f.cfg, f.store, tools, { model: { ...f.faux.getModel(), ...hearing } as Model<any>, stream: (_target: any, context: any, options: any) => models.streamSimple(f.faux.getModel(), context, { ...options, cacheRetention: 'none' }) });
  try {
    const file = (name: string, size: number) => ({ type: 'file', data: { file: name, name, file_id: name, id: name, file_size: size, size, url: '', file_hash: '' } });
    f.store.receive(qqEvent({ key: 'qq:file-lines', kind: 'message', at: Date.now(), text: 'files', groupId: 100, actorId: 7, payload: { message: [file('huge.jpg', 9_000_000), file('paper.pdf', 1000), file('archive.zip', 1000), file('clip.mp4', 1000)] } }, f.store));
    let text = '';
    f.faux.setResponses([context => { text = JSON.stringify(context.messages); return answer('Quiet'); }]);
    await brain.run(f.store.claim(10)!);
    assert.match(text, /\[file huge\.jpg, image 0\]\[file paper\.pdf, document 0\]\[file archive\.zip\]\[file clip\.mp4, video 1\]/);
  } finally { f.store.close(); }
});

test('an image or video whose address has lapsed is fetched from the one the message carries when read again', async () => {
  const cfg = config(); const accountId = cfg.apps.qq_main!.accountId!;
  const read: unknown[] = []; let held = true;
  const png = Buffer.from('renewed picture');
  const adapter: SocialAdapter = { execute: async (action, args) => {
    read.push([action, args.message_id]);
    if (!held) throw new Error('message not found');
    return { message: [{ type: 'image', data: { file: 'a.jpg', url: 'https://multimedia.nt.qq.com.cn/fresh-a' } }, { type: 'image', data: { file: 'b.jpg', url: 'https://multimedia.nt.qq.com.cn/fresh-b' } }, { type: 'video', data: { file: 'clip.mp4', url: 'https://multimedia.nt.qq.com.cn/fresh-clip' } }] };
  } };
  const fetched: string[] = [];
  const store = new Store(':memory:');
  const host = new AppHost();
  host.install([makeTestAppInstance(
    createSnowlumaApp({
      store,
      social: adapter,
      fetchUrl: async (url, options) => {
        fetched.push(url.split('/').at(-1)!);
        if (url.includes('stale')) throw new Error('HTTP 400');
        if (url.includes('oversized')) throw new Error('The response exceeds the size limit.');
        return url.includes('clip') ? { data: mp4(1000, 3000), type: 'application/octet-stream', url } : { data: png, type: options.maxBytes === 5_000_000 ? 'image/png' : 'text/html', url };
      },
    }),
    { instanceId: 'qq_main', account: { platform: 'qq', accountId }, settings: cfg.apps.qq_main!.settings, store, host },
  )]);
  try {
    const message = [
      { type: 'image', data: { file: 'a.jpg', url: 'https://multimedia.nt.qq.com.cn/stale-a' } },
      { type: 'image', data: { file: 'b.jpg', url: 'https://multimedia.nt.qq.com.cn/current-b' } },
      { type: 'video', data: { file: 'clip.mp4', url: 'https://multimedia.nt.qq.com.cn/stale-clip' } },
    ];
    const event = store.receive(qqEvent({ key: 'qq:lapsed', kind: 'message', at: Date.now(), text: 'old', groupId: 100, actorId: 7, payload: { message_id: 555, message } }, store))!;
    const [first, second] = host.images(event);
    assert.deepEqual(await first!.load(), { data: png, mimeType: 'image/png' });
    assert.deepEqual(fetched, ['stale-a', 'fresh-a']); assert.deepEqual(read, [['get_msg', 555]]);
    await second!.load();
    assert.deepEqual(fetched.slice(2), ['current-b']); assert.equal(read.length, 1);
    const clip = await loadEventMedia(limits, host.media(event)[0]!);
    assert.equal(clip.seconds, 3); assert.deepEqual(fetched.slice(3), ['stale-clip', 'fresh-clip']);
    read.length = 0;
    await host.images({ ...event, source: { ...event.source!, messageId: undefined } })[0]!.load();
    assert.deepEqual(read, [['get_msg', 555]]);
    held = false;
    await assert.rejects(Promise.resolve(first!.load()), /HTTP 400/);
    held = true; read.length = 0;
    const large = store.receive(qqEvent({ key: 'qq:large', kind: 'message', at: Date.now(), text: 'big', groupId: 100, actorId: 7, payload: { message_id: 556, message: [{ type: 'video', data: { file: 'big.mp4', url: 'https://multimedia.nt.qq.com.cn/oversized' } }] } }, store))!;
    await assert.rejects(host.media(large)[0]!.load!(1000), /exceeds the size limit/);
    assert.deepEqual(read, []);
  } finally { store.close(); }
});
