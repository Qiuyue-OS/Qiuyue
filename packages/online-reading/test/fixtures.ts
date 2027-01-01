import type { AppStorage } from '../index.js';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { once } from 'node:events';
import { AppHost } from '../../../src/app-host.js';
import { AppManager } from '../../../src/app-manager.js';
import { AppRegistry } from '../../../src/app-registry.js';
import { Store } from '../../../src/store.js';
import { ToolRuntime, type ThoughtContext } from '../../../src/tool-runtime.js';
import {
  installPackagedApp,
  makeAppTestConfig
} from '../../../test/helpers/packaged-apps.js';

export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
export function fastClock(t: TestContext) { let now = Date.now(); t.mock.method(Date, 'now', () => now += 2000); return (ms: number) => { now += ms; }; }

export async function imageTransport(t: TestContext) {
  const requests: { path: string; authorization?: string; cookie?: string }[] = [];
  const server = http.createServer((request, response) => {
    requests.push({ path: request.url!, authorization: request.headers.authorization, cookie: request.headers.cookie });
    response.writeHead(request.url!.includes('failed') ? 404 : 200, { 'Content-Type': 'image/png' });
    response.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL1sAAAAASUVORK5CYII=', 'base64'));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const originalRequest = http.request;
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  t.mock.method(https, 'request', (url: URL, options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) => originalRequest(new URL(`http://image.example:${address.port}${url.pathname}`), {
    ...options, autoSelectFamily: false, lookup: (_hostname, _options, done) => done(null, '127.0.0.1', 4),
  } as http.RequestOptions, callback));
  syncBuiltinESMExports();
  t.after(async () => { t.mock.restoreAll(); syncBuiltinESMExports(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return requests;
}

export const instanceIdFor = (platform: 'bilibili' | 'xiaohongshu') => (platform === 'bilibili' ? 'bili_main' : 'xhs_main');

export async function harness(
  t: TestContext,
  platform: 'bilibili' | 'xiaohongshu',
  fetcher: typeof fetch,
  existing?: Store,
  settings: Record<string, unknown> = {},
  credential?: string,
) {
  const imageRequests = platform === 'xiaohongshu' ? await imageTransport(t) : [];
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-online-app-'));
  const appsDir = join(dir, 'apps');
  await installPackagedApp(appsDir, platform);
  t.mock.method(globalThis, 'fetch', fetcher);

  const instanceId = instanceIdFor(platform);
  const store = existing ?? new Store(':memory:');
  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data'),
    apps: {
      [instanceId]: { app: platform, enabled: true, settings },
    },
  });
  const registry = new AppRegistry({ appsDirectory: appsDir });
  const host = new AppHost();
  const manager = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    credential: () => credential ?? (platform === 'bilibili' ? 'SESSDATA=private-session; bili_jct=private-csrf; unrelated=secret' : 'private-token'),
  });
  await manager.start();
  t.after(async () => {
    await manager.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
  const tools = host.bind(new ToolRuntime(cfg as any, store, () => thought, host))([]);
  const raw = (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const target = tools.find(tool => tool.name === name);
    assert.ok(target, `tool ${name} not found`);
    return target.execute('test', args, signal);
  };
  const run = async (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const result = await raw(name, args, signal);
    return JSON.parse((result.content[0] as { text: string }).text);
  };
  return { cfg, thought, host, manager, registry, store, run, raw, imageRequests };
}

export const storage = (store: Store, instanceId: string): AppStorage => ({
  get: (key, fallback) => store.setting(`app:${instanceId}:${key}`, fallback),
  set: (key, value) => store.setSetting(`app:${instanceId}:${key}`, value),
});
