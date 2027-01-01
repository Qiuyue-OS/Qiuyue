import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request, type IncomingHttpHeaders } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { StaticAssets } from '../../src/webui/static.js';
import { workbenchCss } from '../../src/webui/routes/assets.js';
import { deferCleanup } from '../helpers/cleanup.js';
import { startTestWebUi } from '../helpers/webui-server.js';

const token = 'test-static-operator';
const publicDir = fileURLToPath(new URL('../../src/webui/public/', import.meta.url));

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-static-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'config.json');
  copyFileSync(new URL('../../config.example.json', import.meta.url), config);
  writeFileSync(join(dir, 'persona.md'), 'Test resident');
  const { server } = await startTestWebUi(t, config, token);
  const port = (server.address() as AddressInfo).port;
  const origin = 'http://127.0.0.1:' + port;
  // fetch adds Accept-Encoding and decodes responses, hiding the bytes under test.
  const get = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
    new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      request({ host: '127.0.0.1', port, path, method, headers: { Authorization: 'Bearer ' + token, ...headers } }, response => {
        buffer(response).then(body => resolve({ status: response.statusCode!, headers: response.headers, body }), reject);
      }).on('error', reject).end();
    });
  return { dir, origin, get };
}

test('WebUI revalidates both pages and static types with the same security headers and exact file bytes', async t => {
  const { get } = await setup(t);
  for (const [path, file] of [
    ['/', 'index.html'], ['/index.html', 'index.html'], ['/chat', 'chat/index.html'], ['/chat/', 'chat/index.html'],
    ['/app/main.js', 'main.js'], ['/app/style.css', 'style.css'], ['/app/chatgpt-logo-white.svg', 'chatgpt-logo-white.svg'],
    ['/app/tokens.css', 'tokens.css'], ['/app/login.css', 'login.css'], ['/app/workbench.css', 'workbench.css'],
    ['/app/favicon.svg', 'favicon.svg'], ['/app/life/room.webp', 'life/room.webp'],
    ['/vendor/markdown-it/dist/browser/markdown-it.esm.min.mjs', '../../../node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs'],
  ] as const) {
    const source = file === 'workbench.css' ? workbenchCss() : readFileSync(join(publicDir, file));
    const tags = new Set<string>();
    const compressible = source.length >= 1024 && !file.endsWith('.webp');
    for (const accept of ['identity', 'gzip', 'br']) {
      const headers = { 'Accept-Encoding': accept };
      const first = await get(path, headers);
      assert.equal(first.status, 200, path);
      const tag = first.headers.etag!;
      assert.match(tag, /^"[^"]+"$/, path);
      tags.add(tag);
      assert.equal(first.headers['cache-control'], 'no-cache');
      assert.equal(first.headers['x-content-type-options'], 'nosniff');
      assert.equal(first.headers['referrer-policy'], 'no-referrer');
      assert.equal(first.headers['x-frame-options'], 'DENY');
      if (file.endsWith('.html')) assert.match(String(first.headers['content-security-policy']), /script-src 'self' 'sha256-/);
      if (compressible) assert.equal(first.headers.vary, 'Accept-Encoding');
      const coding = compressible && accept !== 'identity' ? accept : undefined;
      assert.equal(first.headers['content-encoding'], coding, path);
      const bytes = coding === 'gzip' ? gunzipSync(first.body) : coding === 'br' ? brotliDecompressSync(first.body) : first.body;
      assert.deepEqual(bytes, source, path);
      const second = await get(path, { ...headers, 'If-None-Match': tag });
      assert.equal(second.status, 304, path);
      assert.equal(second.body.length, 0);
      for (const name of ['etag', 'cache-control', 'vary', 'content-security-policy', 'x-content-type-options', 'referrer-policy', 'x-frame-options']) {
        assert.equal(second.headers[name], first.headers[name], name);
      }
    }
    assert.equal(tags.size, compressible ? 3 : 1, 'strong tags distinguish encoded bytes');
  }
});

test('WebUI negotiates encodings and checks validators against only the selected representation', async t => {
  const { get } = await setup(t);
  const path = '/app/main.js';
  const plain = await get(path);
  assert.equal(plain.headers['content-encoding'], undefined);
  const tag = plain.headers.etag;
  assert.ok(tag);
  for (const accept of ['identity', 'gzip;q=0', 'gzip;q=0, br;q=0, *;q=1', 'br;q=0.5, identity']) {
    const response = await get(path, { 'Accept-Encoding': accept });
    assert.equal(response.headers['content-encoding'], undefined);
    assert.equal(response.headers.etag, tag);
    assert.deepEqual(response.body, plain.body);
  }
  const gzip = await get(path, { 'Accept-Encoding': 'br;q=0.2, GZip;q=0.8', 'If-None-Match': tag });
  assert.equal(gzip.status, 200);
  assert.equal(gzip.headers['content-encoding'], 'gzip');
  assert.equal((await get(path, { 'Accept-Encoding': 'gzip;q=0, *;q=1' })).headers['content-encoding'], 'br');
  assert.equal((await get(path, { 'Accept-Encoding': 'identity;q=0, gzip;q=0' })).status, 406);
  assert.equal((await get(path, { 'If-None-Match': '"old", W/' + tag })).status, 304);
  assert.equal((await get(path, { 'If-None-Match': '*' })).status, 304);
});

test('same-size HTML changes refresh the compressed body, ETag and import-map CSP together', async t => {
  const { dir, get } = await setup(t);
  const file = join(dir, 'index.html');
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (...[path, ...options]: Parameters<typeof read>) =>
    read(path === join(publicDir, 'index.html') ? file : path, ...options));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  let tag = '"old"';
  for (const version of ['a', 'b']) {
    const map = JSON.stringify({ imports: { main: '/' + version } });
    const source = '<script type="importmap">' + map + '</script>' + ' '.repeat(1200);
    writeFileSync(file, source);
    const page = await get('/', { 'Accept-Encoding': 'br', 'If-None-Match': tag });
    assert.equal(page.status, 200);
    assert.equal(page.headers['content-encoding'], 'br');
    assert.notEqual(page.headers.etag, tag);
    assert.equal(brotliDecompressSync(page.body).toString(), source);
    assert.ok(page.headers['content-security-policy']!.includes('sha256-' + createHash('sha256').update(map).digest('base64')));
    tag = page.headers.etag!;
  }
});

test('static compression shares concurrent work and evicts old representations', async () => {
  const assets = new StaticAssets();
  const get = (version: number) => assets.get(Buffer.from(' '.repeat(1024) + version), 'text/javascript', { 'accept-encoding': 'gzip' });
  const [first, concurrent] = await Promise.all([get(0), get(0)]);
  assert.strictEqual(first.body, concurrent.body);
  assert.strictEqual((await get(0)).body, first.body);
  for (let i = 1; i <= 256; i++) await get(i);
  const again = await get(0);
  assert.notStrictEqual(again.body, first.body);
  assert.deepEqual(again.body, first.body);
});

test('authentication, path checks and HEAD precede static revalidation, and dynamic responses stay no-store', async t => {
  const { get, origin } = await setup(t);
  const headers = { 'Accept-Encoding': 'br, gzip', 'If-None-Match': '*' };
  const anonymous = { ...headers, Authorization: '' };
  for (const [path, status, extra] of [
    ['/login', 401, anonymous], ['/chat', 401, anonymous], ['/app/main.js', 401, anonymous],
    ['/vendor/preact/dist/preact.module.js', 401, anonymous], ['/api/overview', 200, headers], ['/api/secrets', 200, headers],
    ['/app/..%2fserver.js', 404, headers], ['/app/%zz.js', 404, headers], ['/vendor/unknown/main.js', 404, headers],
    ['/app/main.js', 421, { ...headers, Host: 'foreign.example' }],
  ] as const) {
    const response = await get(path, extra);
    assert.equal(response.status, status, path);
    assert.equal(response.headers['cache-control'], 'no-store', path);
    assert.equal(response.headers['content-encoding'], undefined, path);
    assert.equal(response.headers.etag, undefined, path);
  }
  assert.equal((await get('/app/main.js', headers, 'HEAD')).status, 405);
  assert.equal((await get('/app/main.js', anonymous, 'HEAD')).status, 401);
  const stream = await fetch(origin + '/api/live', { headers: { ...headers, Authorization: 'Bearer ' + token } });
  try {
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type')!, /^text\/event-stream/);
    assert.equal(stream.headers.get('cache-control'), 'no-store');
    assert.equal(stream.headers.get('content-encoding'), null);
    assert.equal(stream.headers.get('etag'), null);
  } finally { await stream.body?.cancel(); }
});
