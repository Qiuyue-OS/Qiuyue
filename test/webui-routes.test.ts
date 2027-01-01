import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { preProcessFile } from 'typescript';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/store.js';
import { Routes } from '../src/webui/routes/registry.js';
import { deferCleanup } from './cleanup.js';
import { installStaticPackageApp } from './packaged-apps.js';
import { startTestWebUi } from './webui-server.js';

// Recorded against 5cad7de. Columns: method, path, access, anonymous, paired Life,
// foreign Origin (operator for protected routes, anonymous for public ones).
// Leave logout last so the paired cookie stays valid throughout the matrix.
// Sign-in and device connection need tokens, base elements and the login form.
// Life also links the public tokens, so no duplicate Life route is required.
const routes = `
GET /api/setup/local-probes operator 401 403 200
GET /api/diagnostics/bundle operator 401 403 200
GET /api/overview operator 401 403 200
GET /api/desktop/info operator 401 403 200
PUT /api/desktop/settings operator 401 403 403
GET /api/desktop/updates operator 401 403 200
POST /api/desktop/shutdown operator 401 403 403
GET /api/apps/packages operator 401 403 200
POST /api/apps/packages/install operator 401 403 403
POST /api/apps/packages/upgrade operator 401 403 403
DELETE /api/apps/packages/:id operator 401 403 403
POST /api/onboarding/model operator 401 403 403
POST /api/onboarding/init operator 401 403 403
POST /api/onboarding/local-chat operator 401 403 403
POST /api/control operator 401 403 403
POST /api/service operator 401 403 403
DELETE /api/service/job operator 401 403 403
GET /api/logs operator 401 403 200
GET /api/events/recent operator 401 403 200
GET /api/conversations operator 401 403 200
GET /api/conversations/:key/messages operator 401 403 404
GET /api/conversations/:key/images/:token operator 401 403 404
GET /api/life-feed operator 401 403 200
GET /api/model-usage operator 401 403 200
GET /api/pricing operator 401 403 200
POST /api/pricing/lookup operator 401 403 403
PUT /api/pricing operator 401 403 403
GET /api/events/quarantined operator 401 403 200
POST /api/events/quarantined/retry operator 401 403 403
POST /api/events/quarantined/dismiss operator 401 403 403
GET /api/actions/unknown operator 401 403 200
GET /api/actions/:id operator 401 403 404
POST /api/actions/:id/resolve operator 401 403 403
GET /api/health operator 401 403 200
GET /api/tasks operator 401 403 200
POST /api/tasks/cancel operator 401 403 403
GET /api/backups operator 401 403 200
POST /api/backups/restore operator 401 403 403
POST /api/backup operator 401 403 403
POST /api/models/resolve operator 401 403 403
GET /api/config operator 401 403 200
POST /api/config/check operator 401 403 403
PUT /api/config operator 401 403 403
GET /api/history/:kind operator 401 403 404
GET /api/history/:kind/:id operator 401 403 404
GET /api/persona operator 401 403 200
GET /api/persona/avatar operator 401 403 404
GET /api/persona/starters operator 401 403 200
POST /api/persona/import-card operator 401 403 403
POST /api/persona/export-pack operator 401 403 403
POST /api/persona/export-card-png operator 401 403 403
PUT /api/persona operator 401 403 403
GET /api/prompt operator 401 403 200
PUT /api/prompt operator 401 403 403
DELETE /api/prompt operator 401 403 403
GET /api/context/breakdown operator 401 403 200
POST /api/prompt/preview operator 401 403 403
POST /api/apps/:instanceId/local-chat/uploads operator 401 403 403
GET /api/apps/:instanceId/local-chat/media/:file operator 401 403 404
GET /api/apps/:instanceId/composer/media/:file operator 401 403 404
GET /api/life-access operator 401 403 200
POST /api/life-access/issue operator 401 403 403
POST /api/life-access/revoke operator 401 403 403
GET /api/life life 401 200 200
GET /api/life/welcome operator 401 403 200
GET /api/life/away-summary operator 401 403 200
GET /api/life/share-card operator 401 403 400
POST /api/life/uploads life 401 409 403
POST /api/life/messages life 401 409 403
POST /api/apps/qq-bot/qr operator 401 403 403
GET /api/apps/qq-bot/qr/:id operator 401 403 403
DELETE /api/apps/qq-bot/qr/:id operator 401 403 403
POST /api/apps/discord/diagnose operator 401 403 403
POST /api/apps/discord/test-message operator 401 403 403
POST /api/apps/telegram/diagnose operator 401 403 403
POST /api/apps/telegram/test-message operator 401 403 403
GET /api/apps operator 401 403 200
POST /api/apps/reload operator 401 403 403
POST /api/apps/instances operator 401 403 403
PUT /api/apps/instances/:instanceId operator 401 403 403
DELETE /api/apps/instances/:instanceId operator 401 403 403
GET /api/apps/:appId/catalog operator 401 403 404
POST /api/apps/:instanceId/actions/:actionId operator 401 403 403
GET /api/apps/:instanceId/view/:viewId/media/:mediaId operator 401 403 404
GET /api/apps/:instanceId/view/:viewId operator 401 403 404
GET /api/apps/:instanceId/read operator 401 403 404
POST /api/apps/:instanceId/local-chat operator 401 403 403
POST /api/apps/:instanceId/local-chat/groups operator 401 403 403
POST /api/apps/:instanceId/composer operator 401 403 403
POST /api/apps/:instanceId/composer/groups operator 401 403 403
POST /api/apps/:instanceId/composer/uploads operator 401 403 403
GET /api/collections/:instanceId/:collectionId operator 401 403 404
GET /api/collections/:instanceId/:collectionId/:id/media operator 401 403 404
GET /api/gallery operator 401 403 200
GET /api/gallery/:id operator 401 403 404
PUT /api/gallery/:id operator 401 403 403
DELETE /api/gallery/:id operator 401 403 403
GET /api/development operator 401 403 200
GET /api/memories operator 401 403 200
GET /api/chronicle/days operator 401 403 200
GET /api/chronicle operator 401 403 200
GET /api/diary operator 401 403 200
GET /api/people operator 401 403 200
POST /api/people/link operator 401 403 403
POST /api/people/unlink operator 401 403 403
GET /api/people/:ref operator 401 403 404
GET /api/memory/:id operator 401 403 200
POST /api/memory/:id/correct operator 401 403 403
POST /api/memory/:id/retire operator 401 403 403
POST /api/memory/:id/weaken operator 401 403 403
POST /api/memory/:id/restore operator 401 403 403
GET /api/providers operator 401 403 200
GET /api/oauth/deepseek/status operator 401 403 403
POST /api/oauth/deepseek/start operator 401 403 403
POST /api/oauth/deepseek/cancel operator 401 403 403
POST /api/oauth/deepseek/logout operator 401 403 403
GET /api/deepseek/balance operator 401 403 403
GET /api/oauth/pi/:provider/status operator 401 403 400
POST /api/oauth/pi/:provider/start operator 401 403 403
POST /api/oauth/pi/:provider/cancel operator 401 403 403
POST /api/oauth/pi/:provider/logout operator 401 403 403
GET /api/oauth/openai/status operator 401 403 200
POST /api/oauth/openai/start operator 401 403 403
POST /api/oauth/openai/complete operator 401 403 403
POST /api/oauth/openai/logout operator 401 403 403
PUT /api/providers operator 401 403 403
POST /api/providers/models operator 401 403 403
GET /api/catalog operator 401 403 200
POST /api/test/model operator 401 403 403
POST /api/probe/model operator 401 403 403
GET /api/eval/cases operator 401 403 200
GET /api/eval/history operator 401 403 200
DELETE /api/eval/history/:id operator 401 403 403
GET /api/eval/progress/:id operator 401 403 200
POST /api/eval/run operator 401 403 403
GET /api/replay-drafts operator 401 403 200
POST /api/replay-drafts operator 401 403 403
PUT /api/replay-drafts/:id operator 401 403 403
DELETE /api/replay-drafts/:id operator 401 403 403
POST /api/test/embedding operator 401 403 403
POST /api/test/rerank operator 401 403 403
GET /api/secrets operator 401 403 200
PUT /api/secrets operator 401 403 403
DELETE /api/secrets operator 401 403 403
GET /oauth/callback public 400 403 400
GET /auth/callback public 400 400 400
GET /auth/openai/callback public 400 400 400
GET /login public 401 401 401
POST /login public 401 401 403
POST /chat/connect public 401 401 403
GET /app/tokens.css public 200 200 200
GET /app/style.css public 200 200 200
GET /app/login.css public 200 200 200
GET /app/favicon.svg public 200 200 200
GET /app/login.js public 200 200 200
GET /app/theme.js public 200 200 200
GET /chat life 401 200 200
GET /chat/ life 401 200 200
GET /app/lib.js life 401 200 200
GET /app/navigation.js life 401 200 200
GET /app/desktop-bridge.js life 401 200 200
GET /app/icons.js life 401 200 200
GET /app/chat/main.js life 401 200 200
GET /app/chat/window.css life 401 200 200
GET /app/chat/chat.js life 401 200 200
GET /app/chat/chat.css life 401 200 200
GET /app/chat/stories.js life 401 200 200
GET /app/chat/stories.css life 401 200 200
GET /app/chat/client.js life 401 200 200
GET /app/chat/dialog.js life 401 200 200
GET /app/chat/companion.js life 401 200 200
GET /app/chat/companion.css life 401 200 200
GET /app/life/portrait.webp life 401 200 200
GET /vendor/preact/dist/preact.module.js life 401 200 200
GET /vendor/preact/hooks/dist/hooks.module.js life 401 200 200
GET /vendor/htm/dist/htm.module.js life 401 200 200
GET /vendor/htm/preact/index.module.js life 401 200 200
GET / operator 401 401 200
GET /index.html operator 401 401 200
GET /app/* operator 401 401 200
GET /vendor/* operator 401 401 200
GET /api/live operator 401 403 200
GET /api/chronicle/export operator 401 403 200
GET /api/replay-drafts/export operator 401 403 200
GET /api/gallery/:id/image operator 401 403 404
GET /api/life/media/:id life 401 404 404
POST /api/life/logout life 401 200 403
`.trim().split('\n').map(row => {
  const [method, path, access, ...statuses] = row.split(' ');
  return { method: method!, path: path!, access: access!, statuses: statuses.map(Number) };
});

function sample(path: string) {
  if (path === '/app/*') return '/app/main.js';
  if (path === '/vendor/*') return '/vendor/preact/dist/preact.min.js';
  if (path === '/api/life/media/:id') return '/api/life/media/' + '0'.repeat(64);
  return path.replace(/:\w+/g, 'sample');
}

test('WebUI route inventory and access responses for anonymous, paired Life and foreign requests', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'webui-routes-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  const config = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  config.apps = { local_main: { app: 'local-chat', accountId: 'desk' } };
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(join(dir, config.personaFile), 'Test resident.');
  installStaticPackageApp(join(dir, 'apps'), 'local-chat');
  new Store(loadConfig(configPath).database).close();

  // Only the test client may make HTTP requests. Stub update checks and model probes.
  const client = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  const { app, server } = await startTestWebUi(t, configPath, 'test-operator');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const operator = { Authorization: 'Bearer test-operator' };
  const issue = await client(origin + '/api/life-access/issue', {
    method: 'POST', headers: { ...operator, 'Content-Type': 'application/json' }, body: '{"label":"Test"}',
  });
  assert.equal(issue.status, 200);
  const pair = await client(origin + '/chat/connect', {
    method: 'POST', headers: { Origin: origin }, body: new URLSearchParams({ code: (await issue.json()).code }), redirect: 'manual',
  });
  assert.equal(pair.status, 303);
  const cookie = pair.headers.get('set-cookie')!.split(';')[0]!;

  const label = ({ method, path, access }: { method: string; path: string; access: string }) =>
    [method, path, access].join(' ');
  assert.deepEqual(app.listRoutes().map(label).sort(), routes.map(label).sort());

  for (const path of [
    '/app/workbench.css', '/app/shell.css', '/app/routes.js', '/app/pages/apps.css',
    '/app/pages/apps.js', '/app/pages/participation.js', '/app/pages/chat-devices.js', '/app/pages/backups.js',
  ]) {
    assert.equal((await client(origin + path)).status, 401, path);
    assert.equal((await client(origin + path, { headers: { Cookie: cookie } })).status, 401, path);
  }
  for (const [path, headers] of [['/login', {}], ['/chat', { Cookie: cookie }]] as const) {
    const html = await (await client(origin + path, { headers })).text();
    const styles = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(match => match[1]!);
    assert.ok(styles.includes('/app/tokens.css'));
    for (const style of styles) {
      const response = await client(origin + style, { headers });
      assert.equal(response.status, 200, style);
      assert.match(response.headers.get('content-type')!, /^text\/css/);
    }
  }

  for (const { method, path, access, statuses } of routes) {
    const request = async (headers: Record<string, string>) => {
      const form = path === '/login' || path === '/chat/connect';
      const response = await client(origin + sample(path), {
        method, redirect: 'manual',
        headers: { Origin: origin, 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json', ...headers },
        body: method === 'GET' ? undefined : form ? 'invalid=1' : '{}',
      });
      await response.body?.cancel(); // Includes the open /api/live stream.
      return response.status;
    };
    const actual = [
      await request({}),
      await request({ Cookie: cookie }),
      await request({ ...(access === 'public' ? {} : operator), Origin: 'https://other.invalid' }),
    ];
    assert.deepEqual(actual, statuses, method + ' ' + path);
  }
});

test('WebUI routes without declared access require the operator', () => {
  const table = new Routes();
  table.on('POST', '/api/ordinary', () => {});
  table.direct('GET', '/download', () => {});
  assert.deepEqual(table.list().map(route => route.access), ['operator', 'operator']);
});

test('WebUI modules never import the server or participate in an import cycle', () => {
  const root = fileURLToPath(new URL('../src/', import.meta.url));
  const files = new Set(readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(name => /\.[jt]s$/.test(name) && !name.endsWith('.d.ts')));
  const graph = new Map<string, string[]>();
  for (const name of files) {
    // Include type-only dependencies and follow paths through the kernel too.
    const { importedFiles } = preProcessFile(readFileSync(join(root, name), 'utf8'), true, true);
    const imports = importedFiles.filter(ref => ref.fileName.startsWith('.')).map(ref => {
      const path = join(dirname(name), ref.fileName);
      return files.has(path) ? path : path.replace(/\.js$/, '.ts');
    });
    graph.set(name, imports);
  }
  for (const name of files) {
    if (!name.startsWith('webui' + sep)) continue;
    assert.ok(!graph.get(name)!.includes(join('webui', 'server.ts')), name + ' imports server.ts');
    const visited = new Set<string>();
    function visit(file: string) {
      if (visited.has(file)) return;
      visited.add(file);
      for (const next of graph.get(file) ?? []) {
        assert.notEqual(next, name, 'Import cycle from ' + name + ' back through ' + file);
        visit(next);
      }
    }
    visit(name);
  }
});
