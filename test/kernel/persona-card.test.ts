import assert from 'node:assert/strict';
import { linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { crc32, deflateRawSync, deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { exportPersonaPack, importPersonaCard } from '../../src/persona-card.js';
import { readPersonaCard } from '../../src/persona-card-container.js';
import { personaCardPng } from '../../src/persona-card-png.js';
import { OperatorFiles } from '../../src/webui/files.js';
import { loadStarterPersonas } from '../../src/starter-personas.js';
import { WebUi } from '../../src/webui/server.js';

const v1 = { name: 'X', description: 'desc', personality: 'p', scenario: 's', mes_example: '<START>\n{{char}}: *action* test' };
const v2 = { spec: 'chara_card_v2', data: v1 };
const v3 = { spec: 'chara_card_v3', data: { ...v1, name: '乙' } };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');

function chunk(name: string, data: Buffer) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length);
  out.write(name, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}

function png(...chunks: Buffer[]) {
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000001000000010800000000', 'hex')),
    ...chunks, chunk('IDAT', deflateSync(Buffer.from([0, 0]))), chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('PNG reads base64 UTF-8 tEXt, zTXt and both iTXt forms and prefers ccv3 in either order', () => {
  const chara = chunk('tEXt', Buffer.from('chara\0' + encode(v2)));
  const ccv3 = chunk('tEXt', Buffer.from('ccv3\0' + encode(v3)));
  const compressed = deflateSync(encode(v3));
  const z = chunk('zTXt', Buffer.concat([Buffer.from('ccv3\0\0'), compressed]));
  const i = chunk('iTXt', Buffer.from('ccv3\0\0\0zh\0测试\0' + encode(v3)));
  const iz = chunk('iTXt', Buffer.concat([Buffer.from('ccv3\0\x01\0\0\0'), compressed]));
  assert.equal(importPersonaCard(png(chara)).sourceFormat, 'chara_card_v2');
  for (const bytes of [png(chara, ccv3), png(ccv3, chara), png(z), png(i), png(iz)]) {
    const result = importPersonaCard(bytes);
    assert.equal(result.sourceFormat, 'chara_card_v3');
    assert.equal(result.name, '乙');
    assert.equal(result.avatarDataUrl, 'data:image/png;base64,' + png().toString('base64'));
  }
});

test('PNG rejects bad signature, CRC, bounds, base64, truncation and compressed text bombs', () => {
  const good = png(chunk('tEXt', Buffer.from('chara\0' + encode(v1))));
  const badCRC = Buffer.from(good);
  badCRC[31] = badCRC[31]! ^ 1;
  const badSize = Buffer.from(good);
  badSize.writeUInt32BE(0xffffffff, 33);
  for (const bytes of [png(), badCRC, badSize, good.subarray(1), good.subarray(0, -1),
    png(chunk('tEXt', Buffer.from('chara\0' + encode(v1) + '!')))]) assert.throws(() => importPersonaCard(bytes));
  const bomb = deflateSync(Buffer.alloc(2 * 1024 * 1024 + 1));
  for (const [type, header] of [['zTXt', 'chara\0\0'], ['iTXt', 'ccv3\0\x01\0\0\0']] as const) {
    assert.throws(() => importPersonaCard(png(chunk(type, Buffer.concat([Buffer.from(header), bomb])))), /decompression limit/);
  }
});

function archive(files: { path: string; data: Buffer; deflate?: boolean; size?: number }[]) {
  const locals: Buffer[] = [], directory: Buffer[] = [];
  let offset = 0;
  for (const { path, data, deflate, size } of files) {
    const name = Buffer.from(path);
    const packed = deflate ? deflateRawSync(data) : data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(size ?? data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE(offset, 42);
    directory.push(central, name);
    locals.push(local, name, packed);
    offset += local.length + name.length + packed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...directory, end]);
}

const jsonFile = { path: 'card.json', data: Buffer.from(JSON.stringify(v3)) };

test('CHARX extracts stored and deflated card.json and the primary embedded raster only', () => {
  const path = 'assets/icon/image/1.png';
  const assets = [{ type: 'icon', name: 'main', uri: 'embeded://' + path }];
  const data = Buffer.from(JSON.stringify({ ...v3, data: { ...v3.data, assets } }));
  for (const deflate of [true, false]) {
    const result = importPersonaCard(archive([{ ...jsonFile, data, deflate }, { path, data: png(), deflate: !deflate }]));
    assert.equal(result.name, '乙');
    assert.equal(result.avatarDataUrl, 'data:image/png;base64,' + png().toString('base64'));
  }
  assert.equal(importPersonaCard(archive([jsonFile, { path: 'main.png', data: Buffer.from('<svg/>') }])).avatarDataUrl, undefined);
});

test('CHARX validates unused paths, local names, declared and actual inflated sizes, CRC and directory bounds', () => {
  for (const path of ['../x', 'a/../x', 'a\\..\\x', '/x', 'x\0', 'C:/x', 'card.json']) {
    assert.throws(() => importPersonaCard(archive([jsonFile, { path, data: Buffer.alloc(0) }])), /path/);
  }
  const original = archive([jsonFile]);
  for (const offset of [30, 40]) {
    const tampered = Buffer.from(original);
    tampered[offset] = 0;
    assert.throws(() => importPersonaCard(tampered));
  }
  assert.throws(() => importPersonaCard(original.subarray(0, -1)));
  assert.throws(() => importPersonaCard(archive([{ ...jsonFile, deflate: true, size: 2_097_153 }])), /size limit/);
  assert.throws(() => importPersonaCard(archive([{ ...jsonFile, deflate: true, size: 12 }])), /decompression limit/);
  assert.throws(() => importPersonaCard(archive([jsonFile, { ...jsonFile, path: 'ignored', deflate: true, size: 12_000_000 }])), /size limit/);
});

test('V1, V2 and V3 produce localized markdown. Peer adaptation can be disabled without disabling sanitation', () => {
  for (const [version, input] of [v1, v2, v3].entries()) {
    const result = importPersonaCard(JSON.stringify(input), { lang: 'zh' });
    assert.equal(result.sourceFormat, 'chara_card_v' + (version + 1));
    assert.match(result.persona, /^# 身份与世界观/);
    assert.ok(result.persona.includes(result.name + ': test'));
    assert.doesNotMatch(result.persona, /START|\{\{char\}\}|action/);
  }
  const data = {
    ...v1, description: '{{user}} {{char}} <SCRIPT>x()</SCRIPT><style>css</style><img onerror="bad"> {{setvar::x::{{user}}}}',
    creator_notes: 'notes<script>hidden</script>', creator: 'author', character_version: '2.1', tags: ['tag'],
    system_prompt: 'override', post_history_instructions: 'jailbreak', extensions: { regex_scripts: ['danger'] },
    alternate_greetings: ['alt'], first_mes: 'first', mes_example: v1.mes_example + '{{run::bad}}',
  };
  const json = JSON.stringify({ ...v2, data });
  const plain = importPersonaCard(json, { adaptForPeerChat: false });
  const peer = importPersonaCard(json, { previewVariants: true });
  assert.match(plain.persona, /\{\{user\}\} \{\{char\}\}/);
  assert.match(plain.persona, /\*action\*/);
  assert.match(peer.persona, /the other person X/);
  assert.equal(peer.variants?.find(draft => !draft.adaptForPeerChat)?.persona, plain.persona);
  for (const result of [peer, plain]) {
    assert.doesNotMatch(result.persona, /author|notes|tag|first|alt|setvar|bad|css|x\(\)|<|override|jailbreak|danger/);
    assert.equal(result.creatorNotes, 'notes ');
    assert.equal(result.creator, 'author');
    assert.equal(result.characterVersion, '2.1');
    assert.deepEqual(result.tags, ['tag']);
    for (const field of ['system_prompt', 'post_history_instructions', 'extensions', 'script', 'style', 'html', 'macros']) {
      assert.ok(result.strippedFields.includes(field), field);
    }
    for (const code of ['first_mes', 'alternate_greetings', 'roleplay_narration', '{{user}}']) assert.ok(result.warnings.includes(code));
  }
  assert.throws(() => importPersonaCard('{"name":"X"}'));
  assert.throws(() => importPersonaCard(JSON.stringify({ ...v1, spec: 'unknown' })));
});

test('quoted markup and adjacent replacements cannot smuggle active blocks or control macros into drafts', () => {
  const convert = (name: string, description: string) => importPersonaCard(JSON.stringify({ name, description }));
  const quoted = convert('X', '<script title="</script>">hidden</script><STYLE data-test="<">hidden</STYLE>ok');
  assert.doesNotMatch(quoted.persona, /hidden/);
  assert.match(quoted.persona, /ok/);
  assert.deepEqual(quoted.strippedFields, ['script', 'style']);
  const macro = convert('{', '{{char}}{{char}}run::bad}}');
  assert.doesNotMatch(macro.persona, /run/);
  assert.ok(macro.strippedFields.includes('macros'));
  assert.doesNotMatch(convert('script', '<{{char}}>bad').persona, /bad/);
  assert.throws(() => convert('a'.repeat(80), '{{char}}'.repeat(2000)), /size limit/);
});

test('lorebook only contributes bounded static enabled text on opt-in', () => {
  const entries = [{ content: 'omit', enabled: false }, { content: '{{char}} world<script>bad</script>', keys: ['trigger'] }, { content: 'x'.repeat(8001) }];
  const json = JSON.stringify({ ...v3, data: { ...v3.data, character_book: { name: 'book', entries } } });
  const result = importPersonaCard(json);
  assert.deepEqual(result.lorebookSummary, { name: 'book', entryCount: 3, enabledCount: 2 });
  assert.doesNotMatch(result.persona, /world/);
  const included = importPersonaCard(json, { includeLorebook: true });
  assert.match(included.persona, /乙 world/);
  assert.doesNotMatch(included.persona, /bad|omit|trigger|xxx/);
  assert.ok(included.warnings.includes('lorebook_limit'));
});

const fields = { name: 'X', persona: '# X\n', creatorNotes: 'note', tags: ['tag'] };
test('pack round-trip uses a closed export projection, never a snapshot, with typed metadata and sanitized import', () => {
  const input = { ...fields, credentialsFile: 'secret', credentials: { key: 'secret' }, accountId: '123', memories: ['history'], database: 'life.sqlite' };
  const pack = exportPersonaPack(input);
  assert.deepEqual(Object.keys(pack).sort(), ['creatorNotes', 'exportedAt', 'format', 'language', 'name', 'persona', 'tags', 'version']);
  assert.equal(pack.version, 1);
  assert.equal(pack.format, 'qiuyue-persona-pack');
  const result = importPersonaCard(JSON.stringify(pack));
  assert.equal(result.persona, fields.persona);
  assert.equal(result.creatorNotes, fields.creatorNotes);
  assert.equal(result.language, 'en');
  assert.equal(result.version, 1);
  const unsafe = importPersonaCard(JSON.stringify({ ...pack, persona: '# X<script>bad</script>{{exec::bad}}', extensions: {} }));
  assert.doesNotMatch(unsafe.persona, /bad/);
  assert.ok(unsafe.strippedFields.includes('extensions'));
  for (const bad of [{ version: 2 }, { id: '../' }, { language: 'xx' }, { creatorNotes: {} }, { tags: [{}] }, { name: '' }, { persona: '' }]) {
    assert.throws(() => importPersonaCard(JSON.stringify({ ...pack, ...bad })));
  }
  for (const creatorNotes of ['local:desk:private:abc', 'credentialsFile', 'api_key=secret', 'life.sqlite']) {
    assert.throws(() => exportPersonaPack({ ...fields, creatorNotes }));
  }
});

test('starter loader preserves both repository examples verbatim, discovers only valid packs and deduplicates by language and ID', t => {
  const directory = mkdtempSync(join(tmpdir(), 'starter-personas-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const defaults = loadStarterPersonas(directory);
  assert.equal(defaults.starters.length, 2);
  for (const item of defaults.starters) {
    const file = item.language === 'zh' ? 'persona.example.zh.md' : 'persona.example.md';
    assert.equal(item.persona, readFileSync(new URL('../../' + file, import.meta.url), 'utf8'));
    writeFileSync(join(directory, item.language + '.qiuyue-persona.json'), JSON.stringify(exportPersonaPack(item)));
  }
  const withExports = loadStarterPersonas(directory);
  assert.equal(withExports.starters.length, 4);
  assert.ok(withExports.starters.filter(item => item.id !== 'default').every(item => !item.persona.includes('<!--')));
  const pack = { ...exportPersonaPack(fields), id: 'test', tagline: 't' };
  for (const [id, data] of Object.entries({ a: pack, b: pack, c: { ...pack, language: 'zh' }, d: v3, e: { ...pack, persona: '<script>x</script>' } })) {
    writeFileSync(join(directory, id + '.qiuyue-persona.json'), JSON.stringify(data));
  }
  writeFileSync(join(directory, 'ignored.json'), 'null');
  const list = loadStarterPersonas(directory);
  assert.equal(list.starters.length, 6);
  assert.equal(list.skipped.length, 3);
  assert.equal(list.starters[0]!.tagline, 't');
  assert.equal(list.starters[0]!.persona, fields.persona);
});

test('authenticated WebUI previews without writes, checks upload limits and exports only the saved persona and shareable metadata', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'persona-http-'));
  const config = join(dir, 'config.json'), persona = join(dir, 'persona.md');
  const base = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  const raw = { ...base, apps: { example: { accountId: 'private-id' } }, identity: { name: 'saved' } };
  writeFileSync(config, JSON.stringify(raw));
  writeFileSync(persona, fields.persona);
  const secret = 'stored-value-123';
  const credentials = join(dir, 'credentials.json');
  writeFileSync(credentials, JSON.stringify({ version: 1, credentials: { KEY: secret }, changes: [] }));
  const token = 'test-session-token';
  const app = new WebUi(config, token, WebUi.paths(config));
  const server = await app.listen('127.0.0.1', 0);
  t.after(() => { app.close(); server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); });
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/persona/';
  const call = (path: string, body?: unknown) => fetch(url + path, {
    method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
  });
  const before = readdirSync(dir, { recursive: true });
  assert.equal((await fetch(url + 'starters')).status, 401);
  assert.deepEqual(await (await call('starters')).json(), loadStarterPersonas());
  const upload = { filename: 'test.json', text: JSON.stringify(v1), lang: 'zh', previewVariants: true };
  assert.deepEqual(await (await call('import-card', upload)).json(),
    JSON.parse(JSON.stringify(importPersonaCard(upload.text, { lang: 'zh', previewVariants: true }))));
  const bytes = png(chunk('tEXt', Buffer.from('ccv3\0' + encode(v3))));
  const preview = await call('import-card', { filename: 'test.png', dataBase64: bytes.toString('base64') });
  assert.equal((await preview.json() as { name: string }).name, '乙');
  assert.equal((await call('import-card', { filename: 'test.charx', dataBase64: archive([jsonFile]).toString('base64') })).status, 200);
  for (const bad of [{ lang: 'fr' }, { dataBase64: 'a' }, { includeLorebook: 1 }, { text: '{}' }, { text: 'a'.repeat(2_097_153) }]) {
    assert.equal((await call('import-card', { ...upload, ...bad })).status, 400);
  }
  assert.equal((await call('import-card', { filename: 'test.png', dataBase64: 'A'.repeat(14_000_000) })).status, 413);
  assert.deepEqual(readdirSync(dir, { recursive: true }), before);
  assert.equal(readFileSync(persona, 'utf8'), fields.persona);
  const response = await call('export-pack', { ...fields, name: 'ignored', persona: 'ignored', config: raw, credentialsFile: secret });
  const pack = await response.json() as ReturnType<typeof exportPersonaPack>;
  assert.equal(response.status, 200);
  assert.deepEqual(pack, { ...exportPersonaPack({ ...fields, name: 'saved' }), exportedAt: pack.exportedAt });
  assert.equal((await call('export-pack', { hash: 'stale' })).status, 409);
  assert.equal((await call('export-card-png', { hash: 'stale' })).status, 409);
  for (const creatorNotes of [secret, token, 'private-id', 'local:desk:private:abc', '/home/pat/work/file', 'api_key=private', 'a'.repeat(32_001)]) {
    for (const route of ['export-pack', 'export-card-png']) {
      const failed = await call(route, { creatorNotes });
      assert.equal(failed.status, 400);
      assert.equal((await failed.text()).includes(creatorNotes), false);
    }
  }
  writeFileSync(persona, secret);
  assert.equal((await call('export-pack', {})).status, 400);
  linkSync(credentials, join(dir, 'alias.md'));
  writeFileSync(config, JSON.stringify({ ...raw, personaFile: 'alias.md' }));
  assert.equal((await call('export-pack', {})).status, 400);
  assert.equal((await call('export-card-png', {})).status, 400);
});

test('portrait save validates the raster, strips metadata, persists across reads and supports explicit removal', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'persona-portrait-'));
  const config = join(dir, 'config.json'), file = join(dir, 'persona.md');
  const raw = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(config, JSON.stringify({ ...raw, apps: {}, identity: { name: '阿叶' } }));
  writeFileSync(file, '# A\n');
  const app = new WebUi(config, 'portrait-test-session', WebUi.paths(config));
  const server = await app.listen('127.0.0.1', 0);
  t.after(() => { app.close(); server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); });
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/';
  const call = (path: string, body?: unknown) => fetch(url + path, {
    method: body ? path === 'persona' ? 'PUT' : 'POST' : 'GET', body: JSON.stringify(body),
    headers: { Authorization: 'Bearer portrait-test-session', 'Content-Type': 'application/json' },
  });
  const avatar = () => call('persona/avatar');
  const initial = await (await call('persona')).json();
  const card = png(chunk('tEXt', Buffer.from('chara\0' + encode(v2))), chunk('tEXt', Buffer.from('Comment\0private marker')));
  const draft = await (await call('persona/import-card', { filename: 'leaf.png', dataBase64: card.toString('base64') })).json();
  assert.ok(draft.avatarDataUrl.startsWith('data:image/png;base64,'));
  const webp = await sharp(png()).withMetadata().webp().toBuffer();
  const charx = archive([jsonFile, { path: 'main.webp', data: webp }]);
  const converted = await (await call('persona/import-card', { filename: 'leaf.charx', dataBase64: charx.toString('base64') })).json();
  assert.match(converted.avatarDataUrl, /^data:image\/png;base64,/);
  assert.equal((await sharp(Buffer.from(converted.avatarDataUrl.split(',')[1], 'base64')).metadata()).exif, undefined);
  assert.equal(initial.avatarUrl, null);
  assert.equal((await avatar()).status, 404);
  const text = '# 阿叶\n\n喜欢画树叶。\n';
  const data = (bytes: Buffer) => 'data:image/png;base64,' + bytes.toString('base64');
  const corrupt = Buffer.from(card);
  corrupt[20] = 99;
  const malformed = png();
  const invalidPixels = Buffer.concat([malformed.subarray(0, 33), chunk('IDAT', Buffer.from('bad pixels')), malformed.subarray(-12)]);
  for (const avatarDataUrl of ['data:image/jpeg;base64,AAAA', data(Buffer.from('invalid')), data(corrupt), data(invalidPixels),
    'data:image/png;base64,' + 'A'.repeat(14_000_000)]) {
    assert.equal((await call('persona', { hash: initial.hash, text, avatarDataUrl })).status, 400);
    assert.equal(readFileSync(file, 'utf8'), initial.text);
  }
  const saved = await (await call('persona', { hash: initial.hash, text, avatarDataUrl: draft.avatarDataUrl })).json();
  assert.equal(saved.avatarUrl, '/api/persona/avatar');
  assert.equal((await (await call('life/welcome')).json()).avatarUrl, saved.avatarUrl);
  assert.equal((await call('persona', { hash: initial.hash, text, avatarDataUrl: null })).status, 409);
  assert.equal((await call('persona', { hash: saved.hash, text, avatarDataUrl: data(card) })).status, 200);
  assert.equal((await call('persona', { hash: saved.hash, text })).status, 200);
  const image = await avatar();
  assert.equal(image.headers.get('cache-control'), 'no-store');
  assert.equal(image.headers.get('content-type'), 'image/png');
  const bytes = Buffer.from(await image.arrayBuffer());
  assert.deepEqual(new OperatorFiles(config).portrait(), bytes);
  assert.deepEqual(bytes, Buffer.from(draft.avatarDataUrl.split(',')[1], 'base64'));
  assert.doesNotMatch(bytes.toString('latin1'), /private marker|chara|tEXt/);
  assert.equal((await sharp(bytes).metadata()).width, 1);
  const metadata = { tags: ['画画', '绘本'], creatorNotes: '一片叶子 🍂' };
  const result = await call('persona/export-card-png', { hash: saved.hash, ...metadata, persona: 'ignored', name: 'ignored' });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('content-type'), 'image/png');
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(result.headers.get('content-disposition'), 'attachment; filename="qiuyue-card.png"');
  const output = Buffer.from(await result.arrayBuffer());
  const types = [];
  for (let at = 8; at < output.length;) {
    const end = at + 8 + output.readUInt32BE(at);
    types.push(output.toString('ascii', at + 4, at + 8));
    assert.equal(crc32(output.subarray(at + 4, end)), output.readUInt32BE(end));
    at = end + 4;
  }
  assert.deepEqual(types, ['IHDR', 'IDAT', 'tEXt', 'IEND']);
  assert.equal((await sharp(output).raw().toBuffer({ resolveWithObject: true })).info.width, 640);
  const { card: pack } = readPersonaCard(output);
  assert.deepEqual(pack, { ...exportPersonaPack({ name: '阿叶', persona: text, ...metadata }), exportedAt: pack.exportedAt });
  const adopted = importPersonaCard(output);
  assert.deepEqual(adopted.warnings, []);
  assert.deepEqual(adopted.strippedFields, []);
  assert.equal(adopted.name, '阿叶');
  assert.equal(adopted.persona, text);
  assert.deepEqual(adopted.tags, metadata.tags);
  assert.equal(adopted.creatorNotes, metadata.creatorNotes);
  assert.equal((await (await call('persona', { hash: saved.hash, text, avatarDataUrl: null })).json()).avatarUrl, null);
  assert.equal((await avatar()).status, 404);
});

test('every shipped persona can be adopted from PNG without warnings or publishing operator comments', () => {
  for (const starter of loadStarterPersonas().starters) {
    const bytes = personaCardPng(exportPersonaPack(starter));
    const adopted = importPersonaCard(bytes);
    assert.deepEqual(adopted.warnings, []);
    assert.equal(adopted.name, starter.name);
    assert.equal(adopted.persona, readPersonaCard(bytes).card.persona);
    assert.doesNotMatch(adopted.persona, /<!--/);
  }
});

test('bundled starter persona packs load cleanly with bilingual pairs and zero warnings', () => {
  const { starters, skipped } = loadStarterPersonas();
  assert.deepEqual(skipped, []);
  const idsByLang = {
    en: starters.filter(item => item.language === 'en').map(item => item.id).sort(),
    zh: starters.filter(item => item.language === 'zh').map(item => item.id).sort(),
  };
  assert.deepEqual(idsByLang.en, ['chaotic-indie-buff', 'default', 'lin-cheng', 'night-owl-sound', 'warm-tea-archive']);
  assert.deepEqual(idsByLang.zh, idsByLang.en);
  assert.equal(starters.find(item => item.language === 'zh' && item.id === 'default')?.name, '秋月');
  assert.equal(starters.find(item => item.language === 'en' && item.id === 'default')?.name, 'Qiuyue');
  assert.equal(starters.find(item => item.language === 'zh' && item.id === 'lin-cheng')?.name, '林澄');
  assert.equal(starters.find(item => item.language === 'en' && item.id === 'lin-cheng')?.name, 'Lin Cheng');
  const packDir = new URL('../../src/starter-personas/', import.meta.url);
  for (const name of readdirSync(packDir).filter(file => file.endsWith('.qiuyue-persona.json'))) {
    const raw = readFileSync(new URL(name, packDir));
    const parsed = importPersonaCard(raw);
    assert.equal(parsed.sourceFormat, 'qiuyue-persona-pack', name);
    assert.deepEqual(parsed.strippedFields, [], name);
    assert.deepEqual(parsed.warnings, [], name);
    assert.ok(parsed.tagline && parsed.creatorNotes && parsed.tags.length > 0, name);
    assert.doesNotThrow(() => exportPersonaPack(parsed), name);
  }
});
