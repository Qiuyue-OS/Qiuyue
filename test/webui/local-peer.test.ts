// A container sees the host's connections to a published port as coming from its
// network gateway. The deployments that publish on the host's loopback address only
// say so, and the endpoints that need a local connection then accept that address.
import assert from 'node:assert/strict';
import fs, { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { credentialPaths, Credentials } from '../../src/credentials.js';
import { DEEPSEEK, PLATFORM } from '../../src/deepseek-store.js';
import { defaultGateway, isPublishedLoopbackPeer, PUBLISHED_ON_LOOPBACK } from '../../src/local-peer.js';
import { deferCleanup } from '../helpers/cleanup.js';
import { TestWebUi } from '../helpers/webui-server.js';

const header = 'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n';
const route = (destination: string, gateway: string, flags = '0003', metric = 0, mask = '00000000') =>
  `eth0\t${destination}\t${gateway}\t${flags}\t0\t0\t${metric}\t${mask}\t0\t0\t0\n`;
const link = route('000012AC', '00000000', '0001', 0, '0000FFFF');
// A Docker bridge container on 172.18.0.0/16 whose gateway is 172.18.0.1.
const table = header + route('00000000', '010012AC') + link;

/** Sets the deployment's statement and fakes the route table; `null` makes it unreadable. */
function deployment(t: TestContext, value: string | undefined, routes: string | null = table) {
  const previous = process.env[PUBLISHED_ON_LOOPBACK];
  if (value === undefined) delete process.env[PUBLISHED_ON_LOOPBACK];
  else process.env[PUBLISHED_ON_LOOPBACK] = value;
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', ((path: fs.PathOrFileDescriptor, options?: any) => {
    if (path !== '/proc/net/route') return read(path, options);
    if (routes === null) throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
    return routes;
  }) as typeof fs.readFileSync);
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env[PUBLISHED_ON_LOOPBACK];
    else process.env[PUBLISHED_ON_LOOPBACK] = previous;
  });
}

test('the default gateway comes from the IPv4 default route in /proc/net/route', () => {
  assert.equal(defaultGateway(table), '172.18.0.1');
  assert.equal(defaultGateway(header + link + route('00000000', '010011AC')), '172.17.0.1');
  // The preferred route wins when a container is on several networks.
  assert.equal(defaultGateway(header + route('00000000', '010013AC', '0003', 100) + route('00000000', '010012AC', '0003', 5)), '172.18.0.1');
  for (const [what, routes] of Object.entries({
    empty: '',
    'header only': header,
    'no default route': header + link,
    'a default route without a gateway': header + route('00000000', '00000000', '0001'),
    'a default route that is down': header + route('00000000', '010012AC', '0002'),
    'half of the address space': header + route('00000000', '010012AC', '0003', 0, '00000080'),
    'a route to one network': header + route('000013AC', '010012AC', '0003', 0, '0000FFFF'),
    'a malformed gateway': header + route('00000000', '10012AC'),
    'not a route table': 'nameserver 172.18.0.1\n',
  })) assert.equal(defaultGateway(routes), undefined, what);
});

test('a gateway peer counts only when the deployment states a loopback-only publish', async t => {
  for (const value of [undefined, '', '0', 'true', 'yes']) {
    await t.test('value ' + value, t => {
      deployment(t, value);
      assert.equal(isPublishedLoopbackPeer('172.18.0.1'), false);
    });
  }
});

test('only the exact gateway address counts, also in its IPv4-mapped form', t => {
  deployment(t, '1');
  for (const peer of ['172.18.0.1', '::ffff:172.18.0.1']) assert.equal(isPublishedLoopbackPeer(peer), true, peer);
  for (const peer of [undefined, '', '172.18.0.2', '172.18.0.10', '172.18.0.100', '172.17.0.1', '192.168.1.20',
    '::ffff:172.18.0.3', '64:ff9b::172.18.0.1', 'fe80::1', '127.0.0.1', '::1']) {
    assert.equal(isPublishedLoopbackPeer(peer), false, String(peer));
  }
});

test('an unreadable route table accepts nothing', t => {
  deployment(t, '1', null);
  assert.equal(isPublishedLoopbackPeer('172.18.0.1'), false);
});

// The host's random port, which differs from the port the container listens on.
const published = '127.0.0.1:49153';

/** The management page as the container runs it: any Host is admitted up to the endpoints' own checks. */
async function container(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-local-peer-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(config, JSON.stringify({ ...raw, model: { provider: 'deepseek', id: 'deepseek-flash', apiKeyEnv: DEEPSEEK } }));
  copyFileSync(new URL('../../persona.example.md', import.meta.url), join(dir, raw.personaFile));
  const app = new TestWebUi(config, 'operator', TestWebUi.paths(config));
  const server = createServer((req, res) => void app.handle(req, res, '0.0.0.0'));
  let peer = '172.18.0.1';
  server.on('connection', socket => Object.defineProperty(socket, 'remoteAddress', { get: () => peer }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  deferCleanup(t, () => app.closeServer(server));
  const call = (path: string, { body, headers = {}, token = 'operator' }: { body?: object; headers?: Record<string, string>; token?: string } = {}) =>
    new Promise<{ status: number; location?: string; data: any }>((resolve, reject) => {
      const req = request({
        host: '127.0.0.1', port: (server.address() as AddressInfo).port, path, method: body ? 'POST' : 'GET', agent: false,
        headers: { host: published, ...(token && { authorization: 'Bearer ' + token }),
          ...(body && { 'content-type': 'application/json' }), ...headers },
      }, res => {
        let text = '';
        res.setEncoding('utf8').on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({
          status: res.statusCode!, location: res.headers.location,
          data: res.headers['content-type']?.includes('json') ? JSON.parse(text) : text,
        }));
      });
      req.on('error', reject).end(body && JSON.stringify(body));
    });
  return {
    call,
    from(address: string) { peer = address; },
    revision: () => new Credentials(credentialPaths(config), {}).revision,
  };
}

type Call = Awaited<ReturnType<typeof container>>['call'];

// An accepted setup request reaches its handler, which rejects the empty draft.
const setup = (call: Call, headers?: Record<string, string>) => call('/api/apps/telegram/test-message', { body: {}, headers });
const deepseek = (call: Call, headers?: Record<string, string>) => call('/api/oauth/deepseek/status', { headers });

async function accepted(call: Call, headers?: Record<string, string>) {
  const first = await setup(call, headers);
  assert.equal(first.status, 400, JSON.stringify(first.data));
  assert.equal(first.data.code, undefined);
  const second = await deepseek(call, headers);
  assert.equal(second.status, 200, JSON.stringify(second.data));
}

async function refused(call: Call, headers?: Record<string, string>) {
  const first = await setup(call, headers);
  assert.deepEqual([first.status, first.data.code], [403, 'local_access_required']);
  const second = await deepseek(call, headers);
  assert.deepEqual([second.status, second.data.code], [400, 'local_access_required']);
}

test('without the statement both checks refuse the gateway', async t => {
  deployment(t, undefined);
  const { call } = await container(t);
  await refused(call);
});

test('with the statement both checks accept the gateway and nobody else', async t => {
  deployment(t, '1');
  const { call, from } = await container(t);
  for (const address of ['172.18.0.1', '::ffff:172.18.0.1']) {
    from(address);
    await accepted(call);
    await accepted(call, { host: 'localhost:49153', origin: 'http://localhost:49153', 'sec-fetch-site': 'same-origin' });
  }
  // Another container on the network, and another machine.
  for (const address of ['172.18.0.3', '::ffff:172.18.0.3', '172.18.0.10', '192.168.1.20']) {
    from(address);
    await refused(call);
  }
});

test('an unreadable route table leaves both checks refusing the gateway', async t => {
  deployment(t, '1', null);
  const { call } = await container(t);
  await refused(call);
});

test('the gateway still needs the token, a loopback Host and the same origin', async t => {
  deployment(t, '1');
  const { call } = await container(t);
  assert.equal((await call('/api/apps/telegram/test-message', { body: {}, token: '' })).status, 401);
  assert.equal((await call('/api/oauth/deepseek/status', { token: 'guess' })).status, 401);
  for (const host of ['qiuyue.lan:49153', '172.18.0.2:8848', '192.168.1.5:8848', '127.0.0.1.example.com:49153']) {
    await refused(call, { host });
  }
  // A GET passes the general check on writes, so these are the local checks' own.
  const scan = (headers: Record<string, string>) => call('/api/apps/qq-bot/qr/unknown', { headers });
  assert.equal((await scan({ origin: 'http://' + published })).status, 404);
  for (const headers of [
    { origin: 'http://example.com' }, { origin: 'http://127.0.0.1:1' },
    { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' },
  ] as Record<string, string>[]) {
    const response = await scan(headers);
    assert.deepEqual([response.status, response.data.code], [403, 'local_access_required'], JSON.stringify(headers));
  }
  assert.equal((await deepseek(call, { origin: 'http://example.com' })).status, 403);
  assert.equal((await setup(call, { origin: 'http://example.com' })).status, 403);
});

test('DeepSeek sign-in starts and returns through the published port, and only from the gateway', async t => {
  deployment(t, '1');
  const { call, from, revision } = await container(t);
  let state = '', redirect = '', exchanges = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const sent = JSON.parse(String(options.body));
    const reply = (biz_data: unknown) => Response.json({ code: 0, data: { biz_code: 0, biz_data } });
    if (url === PLATFORM + '/auth-api/v0/dsh/auth_init') {
      ({ state, redirect_uri: redirect } = sent);
      return reply({ authorize_id: 'approval', authorize_url: PLATFORM + '/dsh/authorize?id=approval', expires_in: 300 });
    }
    assert.equal(url, PLATFORM + '/auth-api/v0/dsh/auth_exchange');
    exchanges++;
    return reply({ token: 'dsh-test-token', authorized_url: PLATFORM + '/dsh/authorized?id=approval', user: { email: 'example@invalid' } });
  });
  const origin = 'http://' + published;
  const started = await call('/api/oauth/deepseek/start', {
    headers: { origin }, body: { configHash: (await call('/api/config')).data.hash, secretRevision: revision() },
  });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  assert.equal(redirect, origin + '/oauth/callback');
  // The browser comes back without the operator's cookie.
  const callback = () => call('/oauth/callback?code=example&state=' + state, { token: '' });
  from('172.18.0.3');
  assert.equal((await callback()).status, 400);
  assert.equal(exchanges, 0);
  from('172.18.0.1');
  const done = await callback();
  assert.equal(done.status, 302, JSON.stringify(done.data));
  assert.equal(done.location, PLATFORM + '/dsh/authorized?id=approval&login_source=web');
  assert.equal(exchanges, 1);
  assert.equal((await call('/api/oauth/deepseek/status')).data.status, 'ok');
});
