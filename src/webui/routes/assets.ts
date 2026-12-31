import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as management from '../bundled-management.mjs';
import { StaticAssets } from '../static.js';
import type { ResponseHandler, Routes } from './registry.js';
import { decoded, htmlType, send } from './http.js';
import { sharedAssets, lifeAssetPattern } from '../life/access.js';

const publicDir = resolve(fileURLToPath(new URL('../public/', import.meta.url)));
const modulesDir = resolve(fileURLToPath(new URL('../../../node_modules/', import.meta.url)));
const vendored = new Set(['preact', 'htm', 'markdown-it']);
const types: Record<string, string> = { '.html': htmlType, '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webp': 'image/webp' };
// These contain presentation only. Management modules and every API still require authentication.
const loginAssets = new Set(['/app/tokens.css', '/app/style.css', '/app/login.css', '/app/favicon.svg', '/app/login.js', '/app/theme.js']);

// Keep the cascade in one operator-only response. Read the sources together so
// edits also invalidate the compressed representation and ETag in development.
const workbenchStyles = [
  'shell', 'pages/life-access', 'components', 'pages/overview', 'pages/memories', 'pages/analytics',
  'pages/workbench', 'pages/models', 'pages/config', 'editors', 'pages/persona', 'pages/prompt',
  'overlays', 'pages/gallery', 'activity-feed', 'pages/apps', 'chat-composer', 'responsive',
  'wizard', 'local-chat', 'pages/chronicle', 'onboarding', 'participation', 'life/share', 'conversations', 'pages/now',
];
export function workbenchCss() {
  return Buffer.concat(workbenchStyles.map(name => readFileSync(resolve(publicDir, name + '.css'))));
}

// Only data imported by the distribution at build time. Nothing under the
// operator's apps directory is ever serialized into an executable module.
const bundledManagement = Buffer.from(Object.entries(management)
  .map(([key, value]) => `export const ${key} = ${JSON.stringify(value)};`).join('\n'));

export function registerAssets(routes: Routes) {
  const staticAssets = new StaticAssets();

  async function sendAsset(response: ServerResponse, source: Buffer, type: string, csp?: string) {
    const { status, body, headers } = await staticAssets.get(source, type, response.req.headers);
    if (csp) headers['Content-Security-Policy'] = csp;
    send(response, status, body, type, headers);
  }
  function asset(pathname: string, response: ServerResponse) {
    if (pathname === '/app/bundled-management.js') return sendAsset(response, bundledManagement, types['.js']!);
    if (pathname === '/app/sdk-credential.js') {
      return sendAsset(response, readFileSync(new URL(import.meta.resolve('@qiuyue-os/app-sdk/credential'))), types['.js']!);
    }
    if (pathname === '/app/workbench.css') return sendAsset(response, workbenchCss(), types['.css']!);
    if (pathname === '/life' || pathname === '/life/') return indexPage(response, 'life/index.html');
    if (pathname === '/' || pathname === '/index.html') return indexPage(response, 'index.html');
    let root: string; let relative: string;
    if (pathname.startsWith('/app/')) { root = publicDir; relative = pathname.slice(5); }
    else if (pathname.startsWith('/vendor/')) {
      const [name, ...rest] = pathname.slice(8).split('/');
      if (!name || !vendored.has(name)) return send(response, 404, 'Not found.', 'text/plain; charset=utf-8');
      root = resolve(modulesDir, name); relative = rest.join('/');
    } else return send(response, 404, 'Not found.', 'text/plain; charset=utf-8');
    const file = decoded(relative);
    if (file === undefined) return send(response, 404, 'Not found.', 'text/plain; charset=utf-8');
    const path = resolve(root, file);
    const type = types[extname(path)];
    if (!path.startsWith(root + sep) || !type || !existsSync(path) || !statSync(path).isFile()) return send(response, 404, 'Not found.', 'text/plain; charset=utf-8');
    return sendAsset(response, readFileSync(path), type);
  }
  /** The page allows its own scripts and the import map inlined in it, by the map's hash. */
  function indexPage(response: ServerResponse, file: string) {
    const html = readFileSync(resolve(publicDir, file));
    const map = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html.toString('utf8'))?.[1] ?? '';
    const digest = createHash('sha256').update(map).digest('base64');
    const csp = `default-src 'self'; script-src 'self' 'sha256-${digest}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: http:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
    return sendAsset(response, html, htmlType, csp);
  }
  const file: ResponseHandler = ({ url, response }) => asset(url.pathname, response);
  for (const path of loginAssets) routes.direct('GET', path, file, 'public');
  for (const path of sharedAssets) routes.direct('GET', path, file, 'life');
  routes.direct('GET', '/app/life/:file', file, 'life', lifeAssetPattern);
  for (const path of ['/', '/index.html', '/app/*', '/vendor/*']) routes.direct('GET', path, file);
}
