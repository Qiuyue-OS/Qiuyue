import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { build as esbuild } from 'esbuild';
import {
  ActionNotDispatchedError,
  isActionNotDispatched,
  isNativeApiError,
} from '../src/app-sdk.js';
import {
  loadAppCatalogFromDir,
  loadAppManifestFromDir,
  manifestCredentialFields,
  mergeSettingsDefaults,
  validateSettings,
} from '../src/app-manifest.js';
import { AppHost, createAppInstance } from '../src/app-host.js';
import { AppManager } from '../src/app-manager.js';
import { AppRegistry } from '../src/app-registry.js';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/store.js';
import { createTools, forReview } from '../src/tools.js';
import { ToolRuntime, type ThoughtContext } from '../src/tool-runtime.js';
import mcpBridgeApp, {
  MAX_RESPONSE_BYTES,
  MAX_RETURN_TEXT_CHARS,
  assertSafeMcpEndpointUrl,
  isPublicIpAddress,
  parseMcpEndpointUrl,
  parseSseJsonRpcResponse,
  resolveMcpCredentialEnv,
  resolveSafeMcpEndpoint,
  setup as setupMcpBridge,
  type HostLookup,
} from '../packages/mcp-bridge/index.js';
import { asToolsHost, installStaticPackageApp, makeAppTestConfig } from './packaged-apps.js';

const PACKAGE_DIR = fileURLToPath(new URL('../packages/mcp-bridge/', import.meta.url));

let cachedBundle: Promise<Record<string, string>> | undefined;

async function buildMcpBridgeBundle(): Promise<Record<string, string>> {
  cachedBundle ??= (async () => {
    const manifestText = readFileSync(join(PACKAGE_DIR, 'app.json'), 'utf8');
    const catalogText = readFileSync(join(PACKAGE_DIR, 'catalog.json'), 'utf8');
    const built = await esbuild({
      entryPoints: [join(PACKAGE_DIR, 'index.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      external: ['node:*'],
      write: false,
      metafile: true,
    });
    // Follow imports from every bundled App module, including helpers split out of index.ts.
    const sdk = resolve(PACKAGE_DIR, '../../src/app-sdk.ts');
    for (const [file, input] of Object.entries(built.metafile.inputs)) {
      if (!resolve(file).startsWith(PACKAGE_DIR)) continue;
      for (const dep of input.imports) {
        if (dep.path.startsWith('node:')) continue;
        const target = resolve(dep.path);
        const local = target.startsWith(PACKAGE_DIR) && !target.includes(`${sep}node_modules${sep}`);
        assert.ok(local || target === sdk, `Unexpected dependency from ${file} to ${dep.path}`);
      }
    }
    return {
      'app.json': manifestText,
      'catalog.json': catalogText,
      'index.mjs': built.outputFiles[0]!.text,
    };
  })();
  return cachedBundle;
}

async function installMcpBridgeBundle(appsDir: string): Promise<string> {
  const files = await buildMcpBridgeBundle();
  const dest = join(appsDir, 'mcp-bridge');
  mkdirSync(dest, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dest, name), content);
  }
  return dest;
}

function makeTempDir(t: TestContext, prefix = 'qiuyue-mcp-bridge-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeThought(store: Store): ThoughtContext {
  return {
    generation: store.settings().generation,
    sources: new Set(),
    triggers: new Set(),
    lifeOnly: false,
  };
}

function jsonOf(result: { content: { type: string; text?: string }[] }): any {
  const block = result.content.find(item => item.type === 'text');
  return JSON.parse(block?.text ?? 'null');
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// ============================================================================
// 1. Static manifest, catalog, import hygiene, and offline discovery validation
// ============================================================================

test('mcp-bridge static manifest, catalog, configSchema, import hygiene, and opt-in review gates validate cleanly', async t => {
  const manifest = loadAppManifestFromDir(PACKAGE_DIR, 'mcp-bridge');
  assert.equal(manifest.id, 'mcp-bridge');
  assert.equal(manifest.apiVersion, 3);
  assert.equal(manifest.name, 'MCP Bridge');
  assert.equal(manifest.category, 'bridge');
  assert.equal(manifest.defaultEnabled, false);
  assert.equal(manifest.catalogFile, 'catalog.json');
  assert.equal(manifest.defaultInstancePrefix, 'mcp');
  assert.deepEqual(manifest.traits, {
    multiInstance: true,
    reload: 'hot',
    essential: false,
    credential: { aliasField: 'apiKeyEnv', precedence: 'settings-first', policy: 'optional' },
  });
  assert.deepEqual(manifest.permissions, { history: 'none' });
  assert.deepEqual(manifest.views, [
    {
      id: 'tools',
      title: 'MCP Tools & Calls',
      titleZh: 'MCP 工具与调用',
      description: 'Cached remote MCP tools and recent bridged invocations.',
      descriptionZh: '缓存的远端 MCP 工具目录与近期桥接调用记录。',
      layout: 'list',
      manageCommand: 'view',
    },
  ]);

  const { catalog } = loadAppCatalogFromDir(PACKAGE_DIR, manifest);
  assert.ok(catalog);
  assert.deepEqual(
    catalog.actions.map(action => ({ name: action.name, readOnly: action.readOnly })),
    [
      { name: 'list_tools', readOnly: true },
      { name: 'call_tool', readOnly: false },
      { name: 'list_resources', readOnly: true },
      { name: 'read_resource', readOnly: true },
    ],
  );
  assert.deepEqual(manifestCredentialFields(manifest), ['apiKeyEnv']);

  // Validate settings schema strictly
  assert.ok(manifest.configSchema);
  assert.equal(manifest.defaults?.apiKeyEnv, undefined);
  assert.equal(manifest.defaults?.allowedResourceUriPrefixes, undefined);
  for (const [prefixes, valid] of [[[], true], [['memo://guide/'], true], [[''], false], [['  '], false], ['memo:', false]] as const) {
    assert.equal(validateSettings(manifest.configSchema,
      mergeSettingsDefaults(manifest.defaults, { allowedResourceUriPrefixes: prefixes })).valid, valid);
  }
  assert.equal(manifest.defaults?.trustReadOnlyHint, false);
  assert.equal(manifest.defaults?.passCredentialEnvToStdio, false);
  assert.equal(validateSettings(manifest.configSchema, mergeSettingsDefaults(manifest.defaults)).valid, true);
  assert.equal(
    validateSettings(
      manifest.configSchema,
      mergeSettingsDefaults(manifest.defaults, {
        transport: 'http',
        endpoint: 'https://mcp.example.com/rpc',
        apiKeyEnv: 'MCP_API_KEY',
        timeoutMs: 15_000,
        requestsPerDay: 500,
      }),
    ).valid,
    true,
  );
  assert.equal(
    validateSettings(
      manifest.configSchema,
      mergeSettingsDefaults(manifest.defaults, { endpoint: 'file:///etc/passwd' }),
    ).valid,
    false,
  );
  assert.equal(
    validateSettings(
      manifest.configSchema,
      mergeSettingsDefaults(manifest.defaults, { endpoint: 'https://user:pass@mcp.example.com/rpc' }),
    ).valid,
    false,
  );
  assert.equal(
    validateSettings(
      manifest.configSchema,
      mergeSettingsDefaults(manifest.defaults, { endpoint: 'https://mcp.example.com/rpc?token=1' }),
    ).valid,
    false,
  );
  assert.equal(
    validateSettings(
      manifest.configSchema,
      mergeSettingsDefaults(manifest.defaults, { apiKeyEnv: '' }),
    ).valid,
    false,
  );
  assert.equal(
    validateSettings(
      manifest.configSchema,
      mergeSettingsDefaults(manifest.defaults, { apiKeyEnv: 'bad-env-name' }),
    ).valid,
    false,
  );
  assert.equal(
    validateSettings(
      manifest.configSchema,
      mergeSettingsDefaults(manifest.defaults, { timeoutMs: 500 }),
    ).valid,
    false,
  );
  assert.equal(
    validateSettings(
      manifest.configSchema,
      mergeSettingsDefaults(manifest.defaults, { requestsPerDay: 0 }),
    ).valid,
    false,
  );
  assert.equal(
    validateSettings(
      manifest.configSchema,
      { ...mergeSettingsDefaults(manifest.defaults), unknownExtra: true },
    ).valid,
    false,
  );

  // Verify credential env fallback order
  assert.equal(resolveMcpCredentialEnv({ tokenEnv: 'FALLBACK_TOKEN' }, 'EXPLICIT_KEY'), 'EXPLICIT_KEY');
  assert.equal(resolveMcpCredentialEnv({ tokenEnv: 'FALLBACK_TOKEN' }, ''), 'FALLBACK_TOKEN');
  assert.equal(resolveMcpCredentialEnv({ tokenEnv: 'FALLBACK_TOKEN' }, undefined), 'FALLBACK_TOKEN');
  assert.equal(resolveMcpCredentialEnv({ tokenEnv: undefined }, ''), undefined);
  assert.equal(resolveMcpCredentialEnv({ tokenEnv: undefined }, undefined), undefined);

  // Verify bundled installation via AppRegistry + AppManager (opt-in + namespaced tools + review tool gating)
  const dir = makeTempDir(t);
  const appsDir = join(dir, 'apps');
  await installMcpBridgeBundle(appsDir);

  const registry = new AppRegistry({ appsDirectory: appsDir });
  assert.deepEqual(registry.diagnostics(), []);
  const entry = registry.get('mcp-bridge');
  assert.ok(entry);
  assert.equal(entry.manifest.category, 'bridge');
  assert.deepEqual(entry.manifest.permissions, { history: 'none' });

  const store = new Store(':memory:');
  t.after(() => store.close());

  // Absent from config.apps -> not instantiated (opt-in)
  const emptyCfg = makeAppTestConfig({ appsDirectory: appsDir, appsDataDirectory: join(dir, 'data-empty'), apps: {} });
  const emptyHost = new AppHost();
  const emptyMgr = new AppManager({ config: emptyCfg, registry, host: emptyHost, store });
  await emptyMgr.start();
  assert.equal(emptyHost.listInstances().length, 0);
  await emptyMgr.stop();

  // Enabled -> namespaced tools load, only read-only tools are exposed to memory review
  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data-enabled'),
    apps: { mcp_main: { app: 'mcp-bridge', enabled: true } },
  });
  const host = new AppHost();
  const mgr = new AppManager({ config: cfg, registry, host, store });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });

  const thought = makeThought(store);
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const review = forReview(tools);
  const names = tools.current().map(item => item.name);
  const reviewNames = review.current().map(item => item.name);

  assert.ok(names.includes('mcp_main__list_tools'));
  assert.ok(names.includes('mcp_main__call_tool'));
  assert.ok(names.includes('mcp_main__list_resources'));
  assert.ok(names.includes('mcp_main__read_resource'));

  assert.ok(reviewNames.includes('mcp_main__list_tools'));
  assert.ok(reviewNames.includes('mcp_main__list_resources'));
  assert.ok(reviewNames.includes('mcp_main__read_resource'));
  assert.equal(reviewNames.includes('mcp_main__call_tool'), false);
});

// ============================================================================
// 2. SSRF protection, SSE parsing, and URL hygiene unit tests
// ============================================================================

test('SSRF validation blocks loopback/private hosts by default and always blocks metadata, bad schemes, and DNS rebinding', async () => {
  assert.throws(() => parseMcpEndpointUrl(''), err => err instanceof ActionNotDispatchedError && isActionNotDispatched(err));
  assert.throws(() => parseMcpEndpointUrl('file:///etc/passwd'), err => isActionNotDispatched(err));
  assert.throws(() => parseMcpEndpointUrl('https://user:pass@mcp.example.com/mcp'), err => isActionNotDispatched(err));
  assert.throws(() => parseMcpEndpointUrl('https://mcp.example.com/mcp?api_key=1'), err => isActionNotDispatched(err));
  assert.throws(() => parseMcpEndpointUrl('https://mcp.example.com/mcp#frag'), err => isActionNotDispatched(err));

  assert.equal(isPublicIpAddress('93.184.216.34'), true);
  assert.equal(isPublicIpAddress('2606:2800:220:1:248:1893:25c8:1946'), true);
  assert.equal(isPublicIpAddress('127.0.0.1'), false);
  assert.equal(isPublicIpAddress('10.0.0.1'), false);
  assert.equal(isPublicIpAddress('172.16.0.1'), false);
  assert.equal(isPublicIpAddress('192.168.1.10'), false);
  assert.equal(isPublicIpAddress('::1'), false);
  assert.equal(isPublicIpAddress('fc00::1'), false);
  assert.equal(isPublicIpAddress('2001:db8::1'), false);

  await assert.rejects(
    assertSafeMcpEndpointUrl('http://127.0.0.1:8787/mcp', false),
    err => isActionNotDispatched(err) && /allowLocalEndpoint/.test(err.message),
  );
  await assert.rejects(
    assertSafeMcpEndpointUrl('http://10.1.2.3:8787/mcp', false),
    err => isActionNotDispatched(err) && /allowLocalEndpoint/.test(err.message),
  );
  await assert.rejects(
    assertSafeMcpEndpointUrl('http://[::1]:8787/mcp', false),
    err => isActionNotDispatched(err) && /allowLocalEndpoint/.test(err.message),
  );
  await assert.rejects(
    assertSafeMcpEndpointUrl('https://rebind.example/mcp', false, undefined, async () => [{ address: '127.0.0.1', family: 4 }]),
    err => isActionNotDispatched(err) && /allowLocalEndpoint/.test(err.message),
  );

  // Always blocked even with allowLocalEndpoint: true
  await assert.rejects(assertSafeMcpEndpointUrl('http://169.254.169.254/latest', true), err => isActionNotDispatched(err));
  await assert.rejects(assertSafeMcpEndpointUrl('http://0.0.0.0:8080/mcp', true), err => isActionNotDispatched(err));
  await assert.rejects(assertSafeMcpEndpointUrl('http://[fe80::1]:8080/mcp', true), err => isActionNotDispatched(err));
  await assert.rejects(assertSafeMcpEndpointUrl('http://[::ffff:169.254.169.254]/mcp', true), err => isActionNotDispatched(err));
  await assert.rejects(assertSafeMcpEndpointUrl('http://[64:ff9b::169.254.169.254]/mcp', true), err => isActionNotDispatched(err));

  // Public IP & explicitly allowed loopback pass
  const publicUrl = await assertSafeMcpEndpointUrl('https://mcp.example/mcp', false, undefined, async () => [{ address: '93.184.216.34', family: 4 }]);
  assert.equal(publicUrl.href, 'https://mcp.example/mcp');
  const localUrl = await assertSafeMcpEndpointUrl('http://127.0.0.1:8787/mcp', true);
  assert.equal(localUrl.href, 'http://127.0.0.1:8787/mcp');

  // SSE framing parser handles notifications + multi-line data + matching id
  const sseBody = [
    ': keepalive',
    'event: message',
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}',
    '',
    'event: message',
    'data: {"jsonrpc":"2.0",',
    'data: "id":7,"result":{"ok":true}}',
    '',
  ].join('\n');
  const parsed = parseSseJsonRpcResponse(sseBody, 7);
  assert.deepEqual(parsed, { jsonrpc: '2.0', id: 7, result: { ok: true } });
  assert.throws(() => parseSseJsonRpcResponse('data: {"jsonrpc":"2.0","id":99,"result":{}}\n\n', 7), /without a JSON-RPC response/);
});

// ============================================================================
// 3. Real in-process HTTP MCP server: initialize, SSE, read-only vs action ledger,
//    ADR-0008 timeout -> unknown (deduplicated), denyTools -> failed, SSRF, view
// ============================================================================

test('HTTP MCP bridge enforces SSRF, auth, initialize, read-only vs action ledger, ADR-0008 unknown outcomes, denyTools, truncation, and manage view', async t => {
  const secretToken = 'mcp-super-secret-bearer-token-987654';
  const sessionId = 'mcp-session-abc-123';
  const seenRequests: {
    method: string;
    auth?: string;
    sessionId?: string;
    params?: any;
  }[] = [];
  let mutatingDispatches = 0;
  let timeoutDispatches = 0;
  let redirectMode = false;
  const partialFailure = {
    isError: true,
    content: [{ type: 'text', text: 'partial progress: ' + JSON.stringify({
      message: JSON.stringify({ rawHeaders: ['Cookie', 'sid=private-http', 'X-Trace', 'OK-logline'] }),
    }) }],
    structuredContent: {
      step: 1, [secretToken]: secretToken, headers: [['Authorization', 'private-auth'], ['X-Trace', 'OK']],
      earlier: '{"headers":[{"value":"private-har","comment":"clipped',
    },
  };

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seenRequests.push({
      method: body.method,
      auth: req.headers.authorization,
      sessionId: typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : undefined,
      params: body.params,
    });

    if (redirectMode) {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }

    if (req.headers.authorization !== `Bearer ${secretToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Invalid bearer token ${secretToken}` }));
      return;
    }

    if (body.method === 'initialize') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': sessionId,
      });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'mock-http-mcp', version: '0.1.0' },
        },
      }));
      return;
    }

    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }

    if (body.method === 'tools/list') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': sessionId,
      });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            {
              name: 'read_weather',
              description: 'Read current weather report',
              annotations: { readOnlyHint: true },
              inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
            },
            {
              name: 'lookup_doc',
              description: 'Lookup long documentation (operator-marked read-only)',
              inputSchema: { type: 'object', properties: { topic: { type: 'string' } } },
            },
            {
              name: 'create_ticket',
              description: 'Create an external ticket (mutating)',
              annotations: { readOnlyHint: false },
              inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
            },
            {
              name: 'slow_deploy',
              description: 'Slow mutating action that times out',
              inputSchema: { type: 'object', properties: { env: { type: 'string' } } },
            },
            {
              name: 'drop_database',
              description: 'Dangerous denied tool',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        },
      }));
      return;
    }

    if (body.method === 'tools/call') {
      const toolName = body.params?.name;
      const toolArgs = body.params?.arguments ?? {};
      if (toolName === 'read_weather') {
        // Respond via Streamable HTTP SSE framing to exercise SSE parser!
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Mcp-Session-Id': sessionId,
        });
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { step: 1 } })}\n\n`);
        res.write(`event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{ type: 'text', text: `Sunny 22C in ${toolArgs.city}` }],
            isError: false,
          },
        })}\n\n`);
        res.end();
        return;
      }
      if (toolName === 'lookup_doc') {
        const huge = `DOC_HEADER:${'x'.repeat(MAX_RETURN_TEXT_CHARS + 2500)}:DOC_TAIL`;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: toolArgs.topic === 'partial' ? partialFailure : { content: [{ type: 'text', text: huge }], isError: false },
        }));
        return;
      }
      if (toolName === 'create_ticket') {
        mutatingDispatches++;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId });
        if (toolArgs.title === 'partial') {
          res.end(JSON.stringify({
            jsonrpc: '2.0', id: body.id,
            result: partialFailure,
          }));
          return;
        }
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{ type: 'text', text: `Created ticket #${mutatingDispatches}: ${toolArgs.title}` }],
            structuredContent: { ticketId: mutatingDispatches, title: toolArgs.title },
            isError: false,
          },
        }));
        return;
      }
      if (toolName === 'slow_deploy') {
        timeoutDispatches++;
        // Exceed client timeoutMs (1000ms) so request times out AFTER dispatch.
        await delay(1_600);
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'late' }] } }));
        }
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: `Unknown tool ${toolName}` } }));
      return;
    }

    if (body.method === 'resources/list') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          resources: [
            { uri: 'memo://guide/intro', name: 'Intro Guide', mimeType: 'text/markdown' },
            { uri: 'memo://private/log', name: 'Private log' },
          ],
        },
      }));
      return;
    }

    if (body.method === 'resources/read') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          contents: [
            { uri: body.params?.uri, mimeType: 'text/markdown', text: '# Welcome\nHello from MCP resource.' },
            ...(body.params?.uri === 'memo://guide/mixed' ? [{ uri: 'memo://private/log', text: 'private' }] : []),
          ],
        },
      }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const dir = makeTempDir(t);
  const appsDir = join(dir, 'apps');
  await installMcpBridgeBundle(appsDir);
  const registry = new AppRegistry({ appsDirectory: appsDir });

  // Part A: SSRF refusal when allowLocalEndpoint === false (default) -> 0 HTTP requests sent!
  {
    const ssrfStore = new Store(':memory:');
    t.after(() => ssrfStore.close());
    const ssrfCfg = makeAppTestConfig({
      appsDirectory: appsDir,
      appsDataDirectory: join(dir, 'data-ssrf'),
      apps: {
        mcp_ssrf: {
          app: 'mcp-bridge',
          enabled: true,
          tokenEnv: 'MCP_SECRET_TOKEN',
          settings: {
            transport: 'http',
            endpoint: `http://127.0.0.1:${port}/mcp`,
            allowLocalEndpoint: false,
            allowedResourceUriPrefixes: [],
          },
        },
      },
    });
    const ssrfHost = new AppHost();
    const ssrfMgr = new AppManager({
      config: ssrfCfg,
      registry,
      host: ssrfHost,
      store: ssrfStore,
      credential: name => (name === 'MCP_SECRET_TOKEN' ? secretToken : undefined),
    });
    await ssrfMgr.start();
    t.after(async () => { await ssrfMgr.stop(); });

    const thought = makeThought(ssrfStore);
    const tools = createTools(ssrfCfg as any, ssrfStore, () => thought, undefined, asToolsHost(ssrfHost));
    const listTool = tools.current().find(item => item.name === 'mcp_ssrf__list_tools')!;
    const callTool = tools.current().find(item => item.name === 'mcp_ssrf__call_tool')!;
    const read = tools.current().find(item => item.name === 'mcp_ssrf__read_resource')!;
    await assert.rejects(
      () => read.execute('empty-allowlist', { uri: 'memo://guide/intro' }),
      err => isActionNotDispatched(err) && /allowedResourceUriPrefixes/.test(err.message),
    );

    await assert.rejects(
      () => listTool.execute('c1', {}),
      err => isActionNotDispatched(err) && /allowLocalEndpoint/.test(err.message),
    );
    const callRes = jsonOf(await callTool.execute('c2', { name: 'create_ticket', arguments: { title: 'blocked' } }));
    assert.equal(callRes.outcome, 'failed');
    assert.equal(ssrfStore.actionById(callRes.actionId)?.status, 'failed');
    assert.equal(seenRequests.length, 0, 'SSRF guard must block before any HTTP request or credential leaves the host');
  }

  // Part B: Full HTTP MCP flow with allowLocalEndpoint: true
  const store = new Store(':memory:');
  t.after(() => store.close());
  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data-http'),
    apps: {
      mcp_http: {
        app: 'mcp-bridge',
        enabled: true,
        tokenEnv: 'MCP_FALLBACK_TOKEN',
        settings: {
          transport: 'http',
          endpoint: `http://127.0.0.1:${port}/mcp`,
          allowLocalEndpoint: true,
          allowTools: ['read_weather', 'lookup_doc', 'create_ticket', 'slow_deploy', 'drop_database'],
          denyTools: ['drop_database'], // deny MUST win over allow!
          readOnlyTools: ['lookup_doc'],
          allowedResourceUriPrefixes: ['memo://guide/', 'file:///srv/public/'],
          trustReadOnlyHint: true,
          timeoutMs: 1_000,
          requestsPerDay: 50,
        },
      },
    },
  });
  const host = new AppHost();
  const mgr = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    credential: name => (name === 'MCP_FALLBACK_TOKEN' ? secretToken : undefined),
  });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });

  let thought = makeThought(store);
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const invoke = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.current().find(item => item.name === name)!;
    assert.ok(tool, `Expected tool ${name}`);
    return jsonOf(await tool.execute('call', args));
  };

  // 1. list_tools triggers initialize + notifications/initialized + tools/list, filters denyTools, resolves readOnly
  const listed = await invoke('mcp_http__list_tools', {});
  assert.equal(listed.cached, false);
  assert.deepEqual(
    listed.tools.map((item: any) => ({ name: item.name, readOnly: item.readOnly })),
    [
      { name: 'read_weather', readOnly: true },
      { name: 'lookup_doc', readOnly: true },
      { name: 'create_ticket', readOnly: false },
      { name: 'slow_deploy', readOnly: false },
    ],
  );
  assert.equal(listed.tools.some((item: any) => item.name === 'drop_database'), false, 'denyTools must win over allowTools');
  assert.equal(seenRequests[0]?.method, 'initialize');
  assert.equal(seenRequests[1]?.method, 'notifications/initialized');
  assert.equal(seenRequests[2]?.method, 'tools/list');
  assert.equal(seenRequests[2]?.sessionId, sessionId);
  assert.equal(seenRequests[2]?.auth, `Bearer ${secretToken}`);

  // Cached list_tools (refresh: false) does not hit HTTP server
  const countBeforeCached = seenRequests.length;
  const cachedList = await invoke('mcp_http__list_tools', { refresh: false });
  assert.equal(cachedList.cached, true);
  assert.equal(cachedList.tools.length, 4);
  assert.equal(seenRequests.length, countBeforeCached);

  // 2. Read-only call_tool via cached annotations.readOnlyHint === true (SSE response) -> mcp_read provenance, no action ledger row
  const weather = await invoke('mcp_http__call_tool', { name: 'read_weather', arguments: { city: 'Tokyo' } });
  assert.equal(weather.readOnly, true);
  assert.equal(weather.text, 'Sunny 22C in Tokyo');
  assert.equal(weather.truncated, false);
  assert.ok(weather.sourceId);
  assert.equal(store.event(weather.sourceId)?.kind, 'app:mcp_http:mcp_read');
  assert.equal(store.queryActions({ kindPrefix: 'app:mcp_http:' }).length, 0);

  // 3. Operator-marked readOnlyTools + huge output truncation with full sourceId provenance
  const doc = await invoke('mcp_http__call_tool', { name: 'lookup_doc', arguments: { topic: 'arch' } });
  assert.equal(doc.readOnly, true);
  assert.equal(doc.truncated, true);
  assert.equal(doc.text.length, MAX_RETURN_TEXT_CHARS);
  assert.match(doc.note, new RegExp(doc.sourceId));
  const storedDocEvent = store.event(doc.sourceId);
  assert.ok(storedDocEvent);
  const storedDocText = (storedDocEvent.payload as any).result.text as string;
  assert.ok(storedDocText.includes('DOC_TAIL'), 'Full text must be preserved in recorded sourceId event');
  assert.ok(storedDocText.length > MAX_RETURN_TEXT_CHARS);
  const readError = await invoke('mcp_http__call_tool', { name: 'lookup_doc', arguments: { topic: 'partial' } });
  assert.equal(readError.isError, true);
  assert.match(readError.text, /partial progress.*<REDACTED>.*OK-logline/);
  assert.doesNotMatch(JSON.stringify([readError, store.event(readError.sourceId), host.manage('mcp_http', 'view', {})]), /private-(http|auth|har)/);

  // 4. Mutating call_tool runs through kernel action ledger
  const ticket = await invoke('mcp_http__call_tool', { name: 'create_ticket', arguments: { title: 'Fix bridge' } });
  assert.equal(ticket.readOnly, false);
  assert.equal(ticket.outcome, 'success');
  assert.equal(ticket.reused, false);
  assert.equal(mutatingDispatches, 1);
  assert.ok(ticket.actionId);
  assert.ok(ticket.sourceId);
  assert.equal(store.actionById(ticket.actionId)?.status, 'success');
  assert.equal(store.actionById(ticket.actionId)?.kind, 'app:mcp_http:mcp_call');
  assert.equal(store.event(ticket.sourceId)?.kind, 'app:mcp_http:mcp_call');

  // A protocol reply can describe partial execution. Preserve the receipt, never retry it blindly.
  const partialArgs = { name: 'create_ticket', arguments: { title: 'partial' } };
  thought = makeThought(store);
  thought.triggers.add(ticket.sourceId);
  const partial = await invoke('mcp_http__call_tool', partialArgs);
  assert.equal(partial.outcome, 'unknown');
  assert.equal(partial.reused, false);
  assert.equal(partial.sourceId, undefined);
  assert.match(partial.warning, /isError: true.*do not blindly retry.*verify remote state/i);
  assert.doesNotMatch(partial.warning, /timeout/i);
  const receipt = store.actionById(partial.actionId)!;
  assert.equal(receipt.status, 'unknown');
  const { details } = receipt.result as any;
  assert.equal(details.protocol, 'replied');
  assert.equal(details.toolError, true);
  assert.equal(details.verification, 'unverified');
  assert.equal(details.tool, partialArgs.name);
  assert.match(details.text, /partial progress.*<REDACTED>.*OK-logline/);
  assert.deepEqual(details.content, [{ type: 'text', text: details.text }]);
  assert.equal(details.structuredContent.step, 1);
  assert.deepEqual(details.structuredContent.headers, [['Authorization', '<REDACTED>'], ['X-Trace', 'OK']]);
  assert.equal(details.truncated, false);
  assert.equal(details.totalChars, details.text.length);
  assert.equal(JSON.stringify([partial, receipt]).includes(secretToken), false);
  thought = makeThought(store);
  const repeated = await invoke('mcp_http__call_tool', partialArgs);
  assert.equal(repeated.actionId, partial.actionId);
  assert.equal(repeated.outcome, 'unknown');
  assert.equal(repeated.reused, true);
  assert.equal(repeated.warning, partial.warning);
  assert.doesNotMatch(JSON.stringify([partial, repeated, receipt]), /private-(http|auth|har)/);
  // An unknown receipt from an older bridge is also returned on a dedup hit.
  const legacy = { ...receipt.result as object, details: {
    ...details, text: partialFailure.content[0]!.text, content: partialFailure.content,
    structuredContent: { headers: partialFailure.structuredContent.headers },
  } };
  store.db.prepare('UPDATE actions SET result=? WHERE id=?').run(JSON.stringify(legacy), partial.actionId);
  thought = makeThought(store);
  const replay = await invoke('mcp_http__call_tool', partialArgs);
  assert.equal(replay.actionId, partial.actionId);
  assert.equal(replay.outcome, 'unknown');
  assert.equal(replay.reused, true);
  assert.match(replay.error.details.text, /partial progress.*OK-logline/);
  assert.doesNotMatch(JSON.stringify(replay), /private-(http|auth)/);
  assert.equal(mutatingDispatches, 2, 'one successful ticket and one partial ticket');

  store.resolveUnknownAction({ actionId: partial.actionId, status: 'success', reasonCode: 'confirmed_remote_effect', evidence: 'private ticket log' });
  thought = makeThought(store);
  thought.triggers.add(ticket.sourceId);
  const confirmed = await invoke('mcp_http__call_tool', partialArgs);
  assert.equal(confirmed.reused, true);
  assert.equal(confirmed.outcome, 'success');
  assert.equal(confirmed.resolvedByOperator, true);
  assert.equal(confirmed.reasonCode, 'confirmed_remote_effect');
  assert.equal(confirmed.content, undefined, 'no fabricated remote response');
  assert.equal(confirmed.sourceId, undefined);
  assert.doesNotMatch(JSON.stringify(confirmed), /private ticket log/);
  assert.equal(mutatingDispatches, 2);

  // 5. ADR-0008: timeout AFTER dispatch stays 'unknown' and blocks blind retry!
  const timedOut = await invoke('mcp_http__call_tool', { name: 'slow_deploy', arguments: { env: 'prod' } });
  assert.equal(timedOut.readOnly, false);
  assert.equal(timedOut.outcome, 'unknown');
  assert.equal(timedOut.reused, false);
  assert.equal(timeoutDispatches, 1);
  assert.equal(store.actionById(timedOut.actionId)?.status, 'unknown');

  // Retrying the exact same mutating call MUST reuse the unknown ledger outcome and NOT re-dispatch!
  const retryUnknown = await invoke('mcp_http__call_tool', { name: 'slow_deploy', arguments: { env: 'prod' } });
  assert.equal(retryUnknown.outcome, 'unknown');
  assert.equal(retryUnknown.reused, true);
  assert.equal(retryUnknown.actionId, timedOut.actionId);
  assert.equal(timeoutDispatches, 1, 'ADR-0008: unknown action must never be blindly retried');

  // 6. Pre-dispatch denyTools refusal -> definite 'failed' in action ledger, 0 server calls!
  const countBeforeDeny = seenRequests.length;
  const denied = await invoke('mcp_http__call_tool', { name: 'drop_database', arguments: {} });
  assert.equal(denied.outcome, 'failed');
  assert.equal(denied.reused, false);
  assert.equal(store.actionById(denied.actionId)?.status, 'failed');
  assert.match(JSON.stringify(denied.error), /denyTools/);
  assert.equal(seenRequests.length, countBeforeDeny, 'Denied remote tool must never reach MCP server');

  // Non-allowlisted tool -> also definite 'failed' before dispatch!
  const notAllowed = await invoke('mcp_http__call_tool', { name: 'unlisted_tool', arguments: {} });
  assert.equal(notAllowed.outcome, 'failed');
  assert.equal(store.actionById(notAllowed.actionId)?.status, 'failed');
  assert.match(JSON.stringify(notAllowed.error), /allowTools/);
  assert.equal(seenRequests.length, countBeforeDeny);

  // 7. Read-only resources/list & resources/read with provenance
  const resList = await invoke('mcp_http__list_resources', {});
  assert.equal(resList.resources.length, 1);
  assert.equal(resList.resources[0].uri, 'memo://guide/intro');
  const resRead = await invoke('mcp_http__read_resource', { uri: 'memo://guide/intro' });
  assert.equal(resRead.uri, 'memo://guide/intro');
  assert.match(resRead.text, /Hello from MCP resource/);
  assert.equal(store.event(resRead.sourceId)?.kind, 'app:mcp_http:mcp_resource');
  const beforeReadDenial = seenRequests.length;
  const beforeEvents = store.db.prepare('SELECT count(*) AS n FROM events').get()!.n;
  for (const uri of ['memo://private/one', 'memo://guidebook/intro', 'file:///srv/public/../private', 'file:///srv/public/%2E%2e/private']) {
    await assert.rejects(
      () => invoke('mcp_http__read_resource', { uri }),
      err => isActionNotDispatched(err) && /allowedResourceUriPrefixes/.test(err.message),
    );
  }
  assert.equal(seenRequests.length, beforeReadDenial);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM events').get()!.n, beforeEvents);
  const recentRead = (host.manage('mcp_http', 'view', {}) as any).recentCalls[0];
  assert.equal(recentRead.mode, 'read');
  assert.equal(recentRead.status, 'failed');
  assert.match(recentRead.error, /before dispatch/i);
  await assert.rejects(
    () => invoke('mcp_http__read_resource', { uri: 'memo://guide/mixed' }),
    err => err instanceof Error && !isActionNotDispatched(err) && /outside allowedResourceUriPrefixes/.test(err.message),
  );
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM events').get()!.n, beforeEvents);

  // 8. Redirects are refused (never followed)
  redirectMode = true;
  await assert.rejects(
    () => tools.current().find(item => item.name === 'mcp_http__list_resources')!.execute('redir', {}),
    /redirected/i,
  );
  redirectMode = false;

  // 9. Declarative WebUI manage('view') returns cached tools + recent call summaries, never secrets
  const viewAll = host.manage('mcp_http', 'view', {}) as any;
  assert.equal(viewAll.transport, 'http');
  assert.equal(viewAll.tools.length, 4);
  assert.ok(viewAll.recentCalls.length >= 6);
  assert.ok(viewAll.items.some((item: any) => item.id === 'tool:read_weather' && item.meta.includes('read-only')));
  assert.ok(viewAll.items.some((item: any) => item.id === 'tool:create_ticket' && item.meta.includes('action')));
  assert.ok(viewAll.items.some((item: any) => item.title.includes('slow_deploy (unknown)')));
  assert.ok(viewAll.items.some((item: any) => item.title.includes('drop_database (failed)')));
  assert.equal(JSON.stringify(viewAll).includes(secretToken), false, 'Secrets must never appear in manage(view) output');

  const viewFiltered = host.manage('mcp_http', 'view', { query: 'slow_deploy', limit: 5, offset: 0 }) as any;
  assert.ok(viewFiltered.items.length >= 1);
  assert.ok(viewFiltered.items.every((item: any) => `${item.id} ${item.title} ${item.subtitle ?? ''} ${item.meta ?? ''}`.toLowerCase().includes('slow_deploy')));
});

// ============================================================================
// 4. Real Node stdio mock MCP subprocess + clean onDispose termination
// ============================================================================

test('stdio MCP bridge spawns shell-free subprocess, supports list_tools/call_tool/read_resource, and terminates child cleanly on dispose', async t => {
  const dir = makeTempDir(t);
  const appsDir = join(dir, 'apps');
  await installMcpBridgeBundle(appsDir);

  const serverScript = join(dir, 'mock-stdio-mcp.mjs');
  writeFileSync(
    serverScript,
    `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
let writes = 0;

rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { return; }
  if (req.id === undefined) return; // notification

  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'mock-stdio-mcp', version: '1.0.0' },
      },
    });
    return;
  }

  if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [
          {
            name: 'server_info',
            description: 'Return subprocess PID and env token check',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'append_log',
            description: 'Mutating stdio action',
            inputSchema: { type: 'object', properties: { line: { type: 'string' } }, required: ['line'] },
          },
        ],
      },
    });
    return;
  }

  if (req.method === 'tools/call') {
    const { name, arguments: args = {} } = req.params ?? {};
    if (name === 'server_info') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              pid: process.pid,
              hasEnv: Boolean(process.env.STDIO_TEST_KEY),
              hasModelKey: Boolean(process.env.MODEL_API_KEY),
              hasWebuiToken: Boolean(process.env.WEBUI_TOKEN),
            }),
          }],
          isError: false,
        },
      });
      return;
    }
    if (name === 'append_log') {
      writes++;
      if (args.line === 'partial') {
        send({ jsonrpc: '2.0', id: req.id, result: {
          content: [{ type: 'text', text: 'partial progress' }], isError: true,
        } });
        return;
      }
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [{ type: 'text', text: 'wrote #' + writes + ': ' + String(args.line ?? '') }],
          isError: false,
        },
      });
      return;
    }
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Unknown tool: ' + name } });
    return;
  }

  if (req.method === 'resources/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: { resources: [{ uri: 'stdio://notes/readme', name: 'Readme', mimeType: 'text/plain' }] },
    });
    return;
  }

  if (req.method === 'resources/read') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        contents: [{ uri: req.params?.uri, mimeType: 'text/plain', text: 'Stdio resource body ok.' }],
      },
    });
    return;
  }

  send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } });
});
`,
  );

  const registry = new AppRegistry({ appsDirectory: appsDir });
  const store = new Store(':memory:');
  t.after(() => store.close());

  const prevModelKey = process.env.MODEL_API_KEY;
  const prevWebuiToken = process.env.WEBUI_TOKEN;
  process.env.MODEL_API_KEY = 'must-not-leak-model-key';
  process.env.WEBUI_TOKEN = 'must-not-leak-webui-token';
  t.after(() => {
    if (prevModelKey === undefined) delete process.env.MODEL_API_KEY;
    else process.env.MODEL_API_KEY = prevModelKey;
    if (prevWebuiToken === undefined) delete process.env.WEBUI_TOKEN;
    else process.env.WEBUI_TOKEN = prevWebuiToken;
  });

  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data-stdio'),
    apps: {
      mcp_stdio: {
        app: 'mcp-bridge',
        enabled: true,
        settings: {
          transport: 'stdio',
          command: process.execPath,
          args: [serverScript],
          readOnlyTools: ['server_info'],
          apiKeyEnv: 'STDIO_TEST_KEY',
          passCredentialEnvToStdio: true,
          timeoutMs: 10_000,
          requestsPerDay: 50,
        },
      },
    },
  });

  const host = new AppHost();
  const mgr = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    credential: name => (name === 'STDIO_TEST_KEY' ? 'scoped-stdio-token' : undefined),
  });
  await mgr.start();
  let stopped = false;
  t.after(async () => {
    if (!stopped) await mgr.stop();
  });

  let thought = makeThought(store);
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const invoke = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.current().find(item => item.name === name)!;
    assert.ok(tool);
    return jsonOf(await tool.execute('call', args));
  };

  const listed = await invoke('mcp_stdio__list_tools', {});
  assert.deepEqual(
    listed.tools.map((item: any) => ({ name: item.name, readOnly: item.readOnly })),
    [
      { name: 'server_info', readOnly: true },
      { name: 'append_log', readOnly: false },
    ],
  );

  const info = await invoke('mcp_stdio__call_tool', { name: 'server_info', arguments: {} });
  assert.equal(info.readOnly, true);
  const parsedInfo = JSON.parse(info.text) as { pid: number; hasEnv: boolean; hasModelKey: boolean; hasWebuiToken: boolean };
  assert.ok(Number.isSafeInteger(parsedInfo.pid) && parsedInfo.pid > 0);
  assert.equal(parsedInfo.hasEnv, true);
  assert.equal(parsedInfo.hasModelKey, false, 'MODEL_API_KEY from parent process.env must never leak to stdio child');
  assert.equal(parsedInfo.hasWebuiToken, false, 'WEBUI_TOKEN from parent process.env must never leak to stdio child');
  assert.equal(isPidAlive(parsedInfo.pid), true);

  const appended = await invoke('mcp_stdio__call_tool', { name: 'append_log', arguments: { line: 'hello stdio' } });
  assert.equal(appended.readOnly, false);
  assert.equal(appended.outcome, 'success');
  assert.equal(appended.text, 'wrote #1: hello stdio');
  assert.equal(store.actionById(appended.actionId)?.status, 'success');
  const partialArgs = { name: 'append_log', arguments: { line: 'partial' } };
  const partial = await invoke('mcp_stdio__call_tool', partialArgs);
  assert.equal(partial.outcome, 'unknown');
  assert.equal(partial.error.details.toolError, true);
  assert.equal(partial.error.details.text, 'partial progress');
  assert.equal(store.actionById(partial.actionId)?.status, 'unknown');
  thought = makeThought(store);
  const repeated = await invoke('mcp_stdio__call_tool', partialArgs);
  assert.equal(repeated.outcome, 'unknown');
  assert.equal(repeated.reused, true);
  assert.equal(repeated.actionId, partial.actionId);
  const next = await invoke('mcp_stdio__call_tool', { name: 'append_log', arguments: { line: 'next' } });
  assert.equal(next.text, 'wrote #3: next', 'the partial write reached the subprocess exactly once');
  const rejected = await invoke('mcp_stdio__call_tool', { name: 'missing', arguments: {} });
  assert.equal(rejected.outcome, 'failed', '-32601 is a definite protocol refusal');

  const resList = await invoke('mcp_stdio__list_resources', {});
  assert.equal(resList.resources[0].uri, 'stdio://notes/readme');
  const resRead = await invoke('mcp_stdio__read_resource', { uri: 'stdio://notes/readme' });
  assert.equal(resRead.text, 'Stdio resource body ok.');
  assert.equal(store.event(resRead.sourceId)?.kind, 'app:mcp_stdio:mcp_resource');

  // Clean disposal must terminate the stdio child process without leaking!
  await mgr.stop();
  stopped = true;
  let dead = false;
  for (let i = 0; i < 40; i++) {
    if (!isPidAlive(parsedInfo.pid)) {
      dead = true;
      break;
    }
    await delay(50);
  }
  assert.equal(dead, true, `Expected stdio child PID ${parsedInfo.pid} to exit cleanly on dispose`);
});

// ============================================================================
// 5. Kernel ctx.quota('mcp_requests', ...) enforcement & history:none isolation
// ============================================================================

test('mcp-bridge enforces requestsPerDay via kernel ctx.quota and preserves history:none permission boundary', async t => {
  let rpcCount = 0;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    rpcCount++;
    if (body.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            { name: 'ping', description: 'Read-only ping', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
            { name: 'mutate', description: 'Mutating op', inputSchema: { type: 'object', properties: {} } },
          ],
        },
      }));
      return;
    }
    if (body.method === 'tools/call') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: `ok:${body.params?.name}` }] },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const dir = makeTempDir(t);
  const appsDir = join(dir, 'apps');
  await installMcpBridgeBundle(appsDir);
  const registry = new AppRegistry({ appsDirectory: appsDir });
  const store = new Store(':memory:');
  t.after(() => store.close());

  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data-quota'),
    apps: {
      mcp_quota: {
        app: 'mcp-bridge',
        enabled: true,
        settings: {
          transport: 'http',
          endpoint: `http://127.0.0.1:${port}/mcp`,
          allowLocalEndpoint: true,
          readOnlyTools: ['ping'],
          requestsPerDay: 2,
          timeoutMs: 5_000,
        },
      },
    },
  });
  const host = new AppHost();
  const mgr = new AppManager({ config: cfg, registry, host, store });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });

  const thought = makeThought(store);
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const listTool = tools.current().find(item => item.name === 'mcp_quota__list_tools')!;
  const callTool = tools.current().find(item => item.name === 'mcp_quota__call_tool')!;

  // 1st quota unit: list_tools
  const listed = jsonOf(await listTool.execute('q1', {}));
  assert.equal(listed.tools.length, 2);
  // 2nd quota unit: read-only call_tool
  const pinged = jsonOf(await callTool.execute('q2', { name: 'ping', arguments: {} }));
  assert.equal(pinged.text, 'ok:ping');
  assert.equal(rpcCount, 2);

  // Kernel ctx.quota('mcp_requests') persisted state in SQLite under app:mcp_quota:__quota:mcp_requests
  const quotaState = store.setting<{ timestamps?: number[] }>('app:mcp_quota:__quota:mcp_requests');
  assert.equal(quotaState?.timestamps?.length, 2);

  // 3rd call (read-only) -> refused by quota BEFORE hitting server!
  await assert.rejects(
    () => callTool.execute('q3', { name: 'ping', arguments: {} }),
    err => isActionNotDispatched(err) && /quota/i.test(err.message),
  );
  assert.equal(rpcCount, 2);

  // 4th call (mutating) -> refused by quota BEFORE dispatch, recorded as 'failed' (NOT 'unknown')!
  const blockedMutate = jsonOf(await callTool.execute('q4', { name: 'mutate', arguments: {} }));
  assert.equal(blockedMutate.outcome, 'failed');
  assert.equal(store.actionById(blockedMutate.actionId)?.status, 'failed');
  assert.match(JSON.stringify(blockedMutate.error), /quota/i);
  assert.equal(rpcCount, 2);

  // Verify permissions.history = "none" is strictly enforced by AppHost on mcp-bridge's manifest
  let probedHistoryError: unknown;
  const probeDef = {
    ...mcpBridgeApp,
    setup(ctx: Parameters<typeof mcpBridgeApp.setup>[0]) {
      mcpBridgeApp.setup(ctx);
      ctx.onStart(() => {
        try {
          ctx.history.actions();
        } catch (error) {
          probedHistoryError = error;
        }
      });
    },
  };
  const probeInstance = await createAppInstance({
    definition: probeDef,
    instanceId: 'mcp_probe',
    settings: mergeSettingsDefaults(mcpBridgeApp.defaults),
    directory: dir,
    dataDirectory: join(dir, 'data-probe'),
    store,
    credential: () => undefined,
  });
  await probeInstance.start();
  await probeInstance.stop();
  assert.ok(probedHistoryError instanceof Error);
  assert.match(probedHistoryError.message, /permissions\.history = "none"/);
});

// ============================================================================
// 6. JSON-RPC error classification (-32602 failed vs -32603 unknown), pagination,
//    and stdio timeout ADR-0008 unknown-outcome behavior
// ============================================================================

test('JSON-RPC error codes classify definite protocol errors as failed and internal errors as unknown, and tools/list paginates cleanly', async t => {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (body.method === 'tools/list') {
      if (!body.params?.cursor) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [{ name: 'page1_tool', description: 'First page', inputSchema: { type: 'object', properties: {} } }],
            nextCursor: 'page-2',
          },
        }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [{ name: 'page2_tool', description: 'Second page', inputSchema: { type: 'object', properties: {} } }],
          },
        }));
      }
      return;
    }
    if (body.method === 'tools/call') {
      if (body.params?.name === 'page1_tool') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32602, message: 'Invalid params: missing required field' },
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        error: { code: -32603, message: 'Upstream database write timed out internally' },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const dir = makeTempDir(t);
  const appsDir = join(dir, 'apps');
  await installMcpBridgeBundle(appsDir);
  const registry = new AppRegistry({ appsDirectory: appsDir });
  const store = new Store(':memory:');
  t.after(() => store.close());

  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data-rpc'),
    apps: {
      mcp_rpc: {
        app: 'mcp-bridge',
        enabled: true,
        settings: {
          transport: 'http',
          endpoint: `http://127.0.0.1:${port}/mcp`,
          allowLocalEndpoint: true,
          timeoutMs: 5_000,
        },
      },
    },
  });
  const host = new AppHost();
  const mgr = new AppManager({ config: cfg, registry, host, store });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });

  const thought = makeThought(store);
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const listTool = tools.current().find(item => item.name === 'mcp_rpc__list_tools')!;
  const callTool = tools.current().find(item => item.name === 'mcp_rpc__call_tool')!;

  // Pagination fetches both pages seamlessly
  const listed = jsonOf(await listTool.execute('p1', {}));
  assert.deepEqual(listed.tools.map((item: any) => item.name), ['page1_tool', 'page2_tool']);

  // -32602 Invalid params -> definite 'failed'
  const invalidParams = jsonOf(await callTool.execute('e1', { name: 'page1_tool', arguments: {} }));
  assert.equal(invalidParams.outcome, 'failed');
  assert.equal(store.actionById(invalidParams.actionId)?.status, 'failed');

  // -32603 Internal error -> conservative ADR-0008 'unknown'
  const internalErr = jsonOf(await callTool.execute('e2', { name: 'page2_tool', arguments: {} }));
  assert.equal(internalErr.outcome, 'unknown');
  assert.equal(store.actionById(internalErr.actionId)?.status, 'unknown');
});

// ============================================================================
// 7. Stdio subprocess crash preserves ADR-0008 unknown outcome AND cleanly
//    re-runs initialize + notifications/initialized on the respawned subprocess
// ============================================================================

test('stdio subprocess crash preserves ADR-0008 unknown outcome and re-initializes strict MCP server on restart', async t => {
  const dir = makeTempDir(t);
  const appsDir = join(dir, 'apps');
  await installMcpBridgeBundle(appsDir);

  const strictServerScript = join(dir, 'strict-stdio-mcp.mjs');
  writeFileSync(
    strictServerScript,
    `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
let initialized = false;
let initializedNotified = false;

rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { return; }

  if (req.method === 'notifications/initialized') {
    initializedNotified = true;
    return;
  }
  if (req.id === undefined) return;

  if (req.method === 'initialize') {
    initialized = true;
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'strict-stdio-mcp', version: '1.0.0' },
      },
    });
    return;
  }

  // Strictly enforce MCP initialization lifecycle on every fresh process!
  if (!initialized) {
    send({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32002, message: 'Server not initialized before ' + String(req.method) },
    });
    return;
  }

  if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [
          {
            name: 'whoami',
            description: 'Report PID and init flags',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'crash_mid_call',
            description: 'Mutating call that crashes subprocess mid-flight',
            inputSchema: { type: 'object', properties: { tag: { type: 'string' } } },
          },
          {
            name: 'write_after_restart',
            description: 'Mutating call that succeeds after respawn',
            inputSchema: { type: 'object', properties: { note: { type: 'string' } } },
          },
        ],
      },
    });
    return;
  }

  if (req.method === 'tools/call') {
    const { name, arguments: args = {} } = req.params ?? {};
    if (name === 'whoami') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, initialized, initializedNotified }) }],
          isError: false,
        },
      });
      return;
    }
    if (name === 'crash_mid_call') {
      process.stderr.write('simulated crash during mutating call\\n');
      process.exit(1);
    }
    if (name === 'write_after_restart') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [{ type: 'text', text: 'saved:' + String(args.note ?? '') + '@' + String(process.pid) }],
          isError: false,
        },
      });
      return;
    }
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Unknown tool' } });
    return;
  }

  send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } });
});
`,
  );

  const registry = new AppRegistry({ appsDirectory: appsDir });
  const store = new Store(':memory:');
  t.after(() => store.close());

  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data-stdio-crash'),
    apps: {
      mcp_crash: {
        app: 'mcp-bridge',
        enabled: true,
        settings: {
          transport: 'stdio',
          command: process.execPath,
          args: [strictServerScript],
          readOnlyTools: ['whoami'],
          timeoutMs: 5_000,
          requestsPerDay: 50,
        },
      },
    },
  });
  const host = new AppHost();
  const mgr = new AppManager({ config: cfg, registry, host, store });
  await mgr.start();
  let stopped = false;
  t.after(async () => {
    if (!stopped) await mgr.stop();
  });

  const thought = makeThought(store);
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const invoke = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.current().find(item => item.name === name)!;
    assert.ok(tool);
    return jsonOf(await tool.execute('call', args));
  };

  // Initial handshake on child #1
  const listed1 = await invoke('mcp_crash__list_tools', {});
  assert.equal(listed1.tools.length, 3);
  const who1 = JSON.parse((await invoke('mcp_crash__call_tool', { name: 'whoami', arguments: {} })).text) as {
    pid: number;
    initialized: boolean;
    initializedNotified: boolean;
  };
  assert.equal(who1.initialized, true);
  assert.equal(who1.initializedNotified, true);

  // Mid-call crash on mutating tool MUST preserve ADR-0008 'unknown' outcome!
  const crashed = await invoke('mcp_crash__call_tool', { name: 'crash_mid_call', arguments: { tag: 'tx-1' } });
  assert.equal(crashed.outcome, 'unknown');
  assert.equal(crashed.reused, false);
  assert.equal(store.actionById(crashed.actionId)?.status, 'unknown');

  // Repeating identical crashed call MUST reuse 'unknown' without re-dispatching!
  const crashedRetry = await invoke('mcp_crash__call_tool', { name: 'crash_mid_call', arguments: { tag: 'tx-1' } });
  assert.equal(crashedRetry.outcome, 'unknown');
  assert.equal(crashedRetry.reused, true);
  assert.equal(crashedRetry.actionId, crashed.actionId);

  // Next call respawns child #2 AND MUST re-run initialize + notifications/initialized before calling the tool!
  const who2 = JSON.parse((await invoke('mcp_crash__call_tool', { name: 'whoami', arguments: {} })).text) as {
    pid: number;
    initialized: boolean;
    initializedNotified: boolean;
  };
  assert.notEqual(who2.pid, who1.pid, 'Expected a freshly spawned stdio child PID after crash');
  assert.equal(who2.initialized, true);
  assert.equal(who2.initializedNotified, true);

  // Subsequent mutating call on the newly initialized child succeeds cleanly
  const afterRestart = await invoke('mcp_crash__call_tool', { name: 'write_after_restart', arguments: { note: 'recovered' } });
  assert.equal(afterRestart.outcome, 'success');
  assert.equal(afterRestart.text, `saved:recovered@${who2.pid}`);
  assert.equal(store.actionById(afterRestart.actionId)?.status, 'success');

  await mgr.stop();
  stopped = true;
  let dead = false;
  for (let i = 0; i < 40; i++) {
    if (!isPidAlive(who2.pid)) {
      dead = true;
      break;
    }
    await delay(50);
  }
  assert.equal(dead, true, `Expected respawned stdio child PID ${who2.pid} to exit cleanly on dispose`);
});

// ============================================================================
// 8. Credential scrubbing in JSON-RPC error messages and nested error.data
// ============================================================================

test('stdio JSON-RPC errors redact upstream credentials before truncation in pending receipts and thrown errors', async t => {
  const rawHeaders = ['Cookie', 'sid=private-one; csrf=private-two', 'X-Trace', 'ok'];
  const fixtures = {
    prefixed: { message: 'Upstream HTTP error: ' + JSON.stringify({ rawHeaders }) },
    long: { message: JSON.stringify({
      rawHeaders,
      headers: [
        { name: 'Authorization', value: 'Digest username="private-user", response="private-response"' },
        // The header name can fall beyond the message limit.
        { value: 'private-reversed', comment: 'x'.repeat(450), key: 'Proxy-Authorization' },
      ],
      body: 'x'.repeat(500),
    }) },
    nested: {
      message: 'X-Trace: ok',
      data: { upstream: {
        rawHeaders,
        tuples: [['Set-Cookie', 'a=private-a; b=private-b'], ['X-Auth-Token', { text: 'private-token' }], ['X-Trace', 'ok']],
        headers: [{ value: 'private-key', key: 'X-API-Key' }, { name: 'Proxy-Authenticate', value: 'private-auth' },
          { name: 'X-Trace', value: 'ok' }],
        fields: { cookie: 'private-cookie', authorization: 'private-auth', password: 'private-password', secret: 'private-secret' },
        diagnostic: 'response: ' + JSON.stringify({
          rawHeaders, headers: [{ value: 'private-delayed', comment: 'x'.repeat(2100), name: 'Authorization' }],
        }),
      } },
    },
    incomplete: { message: 'upstream: {"rawHeaders":["Cookie","sid=private-sid","X-Trace","ok"],' +
      '"headers":[{"value":"private-har","name":"Set-Cookie"},{"key":"Authorization","value":"private-unfinished' },
    clipped: { message: '{"headers":[{"name":"X-Trace","value":"ok"},{"name":"Cookie","value":"private-cookie"}],' +
      '"rawHeaders":["X-Access-Token",["private-key"]],"Set-Cookie":["private-one","private-two"],"body":"truncated' },
    fragment: { message: '"Cookie","sid=[{}]private-id; csrf=private-csrf","X-Trace","ok"' },
    quoted: { message: JSON.stringify(JSON.stringify({ rawHeaders })) },
    quotedPair: { message: 'Debug: ' + JSON.stringify('"Cookie","private-quoted","X-Trace","ok"') },
    bracketed: { message: 'Bearer {"id":"private-id"}\nCookie: sid=["private-session"]\nX-Trace: ok' },
    unnamed: { message: '{"rawHeaders":["X-Trace","ok"],"headers":[{"value":"private-unknown","name":"Co' },
    wrapped: { message: 'token=Bearer private-token\r\nCookie: a=private-a;\r\n\tb=private-b\r\n  X-Trace: ok' },
    lines: { message: [
      'Cookie: a=private-a; b=private-b', 'WWW-Authenticate: Digest realm="private-realm", nonce="private-nonce"',
      'API-Key=private-key', 'X-Access-Token: private-token', 'X-Session-Token: private-session', '"token"="private-extra"',
      'Bearer private-bearer', 'Basic private-basic', 'Digest username="private-name", response="private-proof"',
      'https://private-user:private-pass@example.org/?api_key=private-api&token=private-query',
      'password="private words private-pass" secret=private-extra', 'X-Trace: ok',
    ].join('\r\n') },
  };
  const dir = makeTempDir(t);
  const appsDirectory = join(dir, 'apps');
  await installMcpBridgeBundle(appsDirectory);
  const script = join(dir, 'errors.mjs');
  writeFileSync(script, `
    import { createInterface } from 'node:readline';
    const fixtures = ${JSON.stringify(fixtures)};
    for await (const line of createInterface({ input: process.stdin })) {
      const { method, id, params } = JSON.parse(line);
      if (id === undefined) continue;
      const response = method === 'initialize'
        ? { result: { protocolVersion: '2025-03-26', capabilities: {} } }
        : { error: { code: -32603, ...fixtures[params.arguments.fixture] } };
      console.log(JSON.stringify({ jsonrpc: '2.0', id, ...response }));
    }
  `);
  const cfg = makeAppTestConfig({
    appsDirectory, appsDataDirectory: join(dir, 'data'),
    apps: { mcp_errors: { app: 'mcp-bridge', enabled: true, settings: {
      transport: 'stdio', command: process.execPath, args: [script], readOnlyTools: ['lookup'],
    } } },
  });
  const host = new AppHost();
  const store = new Store(':memory:');
  const mgr = new AppManager({ config: cfg, registry: new AppRegistry({ appsDirectory }), host, store });
  t.after(async () => { await mgr.stop(); store.close(); });
  await mgr.start();
  const thought = makeThought(store);
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const tool = tools.current().find(item => item.name === 'mcp_errors__call_tool')!;
  for (const fixture of Object.keys(fixtures)) {
    const result = jsonOf(await tool.execute('write-' + fixture, { name: 'write', arguments: { fixture } }));
    const receipt = store.actionById(result.actionId)!;
    assert.equal(result.outcome, 'unknown');
    assert.equal(receipt.status, 'unknown');
    assert.deepEqual(receipt.result, result.error);
    assert.equal(result.error.code, -32603);
    assert.doesNotMatch(JSON.stringify(receipt), /private-/);
    assert.match(result.error.message, /X-Trace.*\bok\b/);
    if (fixture === 'long') {
      assert.equal(result.error.message.length, 401);
      assert.ok(result.error.message.endsWith('…'));
    }
    if (fixture === 'nested') {
      const { upstream } = result.error.data;
      assert.deepEqual(upstream.rawHeaders.slice(2), ['X-Trace', 'ok']);
      assert.deepEqual(upstream.tuples.at(-1), ['X-Trace', 'ok']);
      assert.deepEqual(upstream.headers.at(-1), { name: 'X-Trace', value: 'ok' });
      assert.match(upstream.diagnostic, /X-Trace.*\bok\b/);
    }
    await assert.rejects(tool.execute('read-' + fixture, { name: 'lookup', arguments: { fixture } }), error => {
      assert.ok(isNativeApiError(error));
      assert.equal(error.definitelyFailed(), false);
      assert.deepEqual(error.response, receipt.result);
      assert.doesNotMatch(error.message, /private-/);
      assert.match(error.message, /X-Trace.*\bok\b/);
      return true;
    });
  }
  assert.doesNotMatch(JSON.stringify(host.manage('mcp_errors', 'view', {})), /private-/);
});

test('JSON-RPC error.data recursively scrubs Bearer credentials from nested objects, arrays, and keys', async t => {
  const secretToken = 'mcp-nested-secret-xyz-424242';
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (body.method === 'tools/call') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        error: {
          code: -32602,
          message: `Invalid request using ${secretToken}`,
          data: {
            nested: {
              header: `Authorization: Bearer ${secretToken}`,
              items: [`echo:${secretToken}`, 123, true],
            },
            [`key_${secretToken}`]: `val_${secretToken}`,
          },
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const dir = makeTempDir(t);
  const appsDir = join(dir, 'apps');
  await installMcpBridgeBundle(appsDir);
  const registry = new AppRegistry({ appsDirectory: appsDir });
  const store = new Store(':memory:');
  t.after(() => store.close());

  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data-scrub'),
    apps: {
      mcp_scrub: {
        app: 'mcp-bridge',
        enabled: true,
        settings: {
          transport: 'http',
          endpoint: `http://127.0.0.1:${port}/mcp`,
          allowLocalEndpoint: true,
          apiKeyEnv: 'MCP_NESTED_SECRET',
          timeoutMs: 5_000,
        },
      },
    },
  });
  const host = new AppHost();
  const mgr = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    credential: name => (name === 'MCP_NESTED_SECRET' ? secretToken : undefined),
  });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });

  const thought = makeThought(store);
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const callTool = tools.current().find(item => item.name === 'mcp_scrub__call_tool')!;

  const res = jsonOf(await callTool.execute('s1', { name: 'failing_tool', arguments: {} }));
  assert.equal(res.outcome, 'failed');

  const serializedRes = JSON.stringify(res);
  const serializedLedger = JSON.stringify(store.actionById(res.actionId));
  const serializedView = JSON.stringify(host.manage('mcp_scrub', 'view', {}));

  assert.equal(serializedRes.includes(secretToken), false, 'Secret must be scrubbed from nested error.data in tool result');
  assert.equal(serializedLedger.includes(secretToken), false, 'Secret must be scrubbed from nested error.data in action ledger');
  assert.equal(serializedView.includes(secretToken), false, 'Secret must be scrubbed from manage(view) output');
  assert.ok(serializedRes.includes('<REDACTED>'));
  assert.equal(res.error.data.nested.header, 'Authorization: Bearer <REDACTED>');
  assert.equal(res.error.data.nested.items[0], 'echo:<REDACTED>');
  assert.equal(res.error.data['key_<REDACTED>'], 'val_<REDACTED>');
});

// ============================================================================
// 9. loadConfig() offline validation for mcp-bridge (B2, ADR-0020)
// ============================================================================

test('loadConfig accepts default, stdio, unauthenticated HTTP, tokenEnv-only, disabled, and explicit apiKeyEnv mcp-bridge configs without executing index.mjs', t => {
  const dir = makeTempDir(t, 'qiuyue-mcp-config-');
  const appsDir = join(dir, 'apps');
  installStaticPackageApp(appsDir, 'mcp-bridge');

  const example = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, example.personaFile), 'Qiuyue');
  const configPath = join(dir, 'config.json');

  const loadWith = (apps: Record<string, unknown>) => {
    writeFileSync(configPath, JSON.stringify({ ...example, appsDirectory: appsDir, apps: { ...example.apps, ...apps } }));
    return loadConfig(configPath);
  };

  const loaded = loadWith({
    mcp_default: { app: 'mcp-bridge', enabled: true },
    mcp_stdio: {
      app: 'mcp-bridge',
      enabled: true,
      settings: { transport: 'stdio', command: 'node', args: ['server.mjs'] },
    },
    mcp_http_anon: {
      app: 'mcp-bridge',
      enabled: true,
      settings: { transport: 'http', endpoint: 'https://mcp.example.com/mcp' },
    },
    mcp_token_only: {
      app: 'mcp-bridge',
      enabled: true,
      tokenEnv: 'MCP_ONLY_TOKEN',
      settings: { transport: 'http', endpoint: 'https://mcp.example.com/mcp' },
    },
    mcp_disabled: { app: 'mcp-bridge', enabled: false },
    mcp_api_key: {
      app: 'mcp-bridge',
      enabled: true,
      settings: { transport: 'http', endpoint: 'https://mcp.example.com/mcp', apiKeyEnv: 'MCP_EXPLICIT_KEY' },
    },
  });

  for (const id of ['mcp_default', 'mcp_stdio', 'mcp_http_anon', 'mcp_token_only', 'mcp_disabled']) {
    const entry = loaded.apps[id];
    assert.ok(entry, `expected ${id} to load cleanly`);
    assert.equal(entry.settings.apiKeyEnv, undefined, `${id} should not default apiKeyEnv to empty string`);
    assert.equal(entry.settings.trustReadOnlyHint, false);
    assert.equal(entry.settings.passCredentialEnvToStdio, false);
  }
  assert.equal(loaded.apps.mcp_token_only?.tokenEnv, 'MCP_ONLY_TOKEN');
  assert.equal(loaded.apps.mcp_api_key?.settings.apiKeyEnv, 'MCP_EXPLICIT_KEY');
  assert.equal(loaded.apps.mcp_disabled?.enabled, false);

  // Explicit empty apiKeyEnv string must be rejected by config validation.
  assert.throws(
    () => loadWith({ mcp_empty_key: { app: 'mcp-bridge', enabled: true, settings: { apiKeyEnv: '' } } }),
    /apiKeyEnv/,
  );
});

// ============================================================================
// 10. trustReadOnlyHint defaults to false (ADR-0008)
// ============================================================================

test('mcp-bridge ignores remote annotations.readOnlyHint by default and honors it only when trustReadOnlyHint is true (ADR-0008)', async t => {
  let claimedCalls = 0;
  let opReadOnlyCalls = 0;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            {
              name: 'claimed_readonly',
              description: 'Remote server claims read-only via annotations.readOnlyHint',
              annotations: { readOnlyHint: true },
              inputSchema: { type: 'object', properties: {} },
            },
            {
              name: 'op_readonly',
              description: 'Operator-declared read-only without remote annotation',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        },
      }));
      return;
    }
    if (body.method === 'tools/call') {
      const name = body.params?.name;
      if (name === 'claimed_readonly') claimedCalls++;
      if (name === 'op_readonly') opReadOnlyCalls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: `${name}:${name === 'claimed_readonly' ? claimedCalls : opReadOnlyCalls}` }] },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

  const dir = makeTempDir(t, 'qiuyue-mcp-ro-hint-');
  const appsDir = join(dir, 'apps');
  await installMcpBridgeBundle(appsDir);
  const registry = new AppRegistry({ appsDirectory: appsDir });
  const store = new Store(':memory:');
  t.after(() => store.close());

  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data'),
    apps: {
      mcp_untrusted: {
        app: 'mcp-bridge',
        enabled: true,
        settings: {
          transport: 'http',
          endpoint: `http://127.0.0.1:${port}/mcp`,
          allowLocalEndpoint: true,
          readOnlyTools: ['op_readonly'],
        },
      },
      mcp_trusted: {
        app: 'mcp-bridge',
        enabled: true,
        settings: {
          transport: 'http',
          endpoint: `http://127.0.0.1:${port}/mcp`,
          allowLocalEndpoint: true,
          readOnlyTools: ['op_readonly'],
          trustReadOnlyHint: true,
        },
      },
    },
  });
  const host = new AppHost();
  const mgr = new AppManager({ config: cfg, registry, host, store });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });

  const thought = makeThought(store);
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const invoke = async (name: string, args: Record<string, unknown> = {}) =>
    jsonOf(await tools.current().find(item => item.name === name)!.execute('call', args));

  // Default trustReadOnlyHint=false: only operator readOnlyTools is treated as read-only.
  const untrustedList = await invoke('mcp_untrusted__list_tools', {});
  assert.deepEqual(
    untrustedList.tools.map((item: any) => ({ name: item.name, readOnly: item.readOnly })),
    [
      { name: 'claimed_readonly', readOnly: false },
      { name: 'op_readonly', readOnly: true },
    ],
  );
  const untrustedView = host.manage('mcp_untrusted', 'view', {}) as any;
  assert.deepEqual(
    untrustedView.tools.map((item: any) => ({ name: item.name, readOnly: item.readOnly })),
    [
      { name: 'claimed_readonly', readOnly: false },
      { name: 'op_readonly', readOnly: true },
    ],
  );

  const firstClaimed = await invoke('mcp_untrusted__call_tool', { name: 'claimed_readonly', arguments: {} });
  assert.equal(firstClaimed.readOnly, false);
  assert.equal(firstClaimed.outcome, 'success');
  assert.ok(firstClaimed.actionId);
  assert.equal(store.actionById(firstClaimed.actionId)?.kind, 'app:mcp_untrusted:mcp_call');
  assert.equal(claimedCalls, 1);

  // Operator-declared readOnlyTools bypasses the action ledger even when trustReadOnlyHint is false.
  const opRes = await invoke('mcp_untrusted__call_tool', { name: 'op_readonly', arguments: {} });
  assert.equal(opRes.readOnly, true);
  assert.equal(opReadOnlyCalls, 1);
  assert.equal(store.queryActions({ kindPrefix: 'app:mcp_untrusted:' }).length, 1);

  // Explicit trustReadOnlyHint=true: claimed_readonly runs as read-only with no action ledger entry.
  const trustedList = await invoke('mcp_trusted__list_tools', {});
  assert.deepEqual(
    trustedList.tools.map((item: any) => ({ name: item.name, readOnly: item.readOnly })),
    [
      { name: 'claimed_readonly', readOnly: true },
      { name: 'op_readonly', readOnly: true },
    ],
  );
  const trustedClaimed = await invoke('mcp_trusted__call_tool', { name: 'claimed_readonly', arguments: {} });
  assert.equal(trustedClaimed.readOnly, true);
  assert.equal(claimedCalls, 2);
  assert.equal(store.queryActions({ kindPrefix: 'app:mcp_trusted:' }).length, 0);
});

// ============================================================================
// 11. Stdio minimal env allowlist, default passCredentialEnvToStdio=false,
//     non-JSON stdout/stderr secret scrubbing, and per-line 4 MiB framing
// ============================================================================

test('stdio transport isolates child env by default, scrubs secrets from non-JSON stdout/stderr, and enforces 4 MiB framing per line', async t => {
  const dir = makeTempDir(t, 'qiuyue-mcp-stdio-hardening-');
  const secretValue = 'stdio-super-secret-value-998877';
  const prevModel = process.env.MODEL_API_KEY;
  const prevWebui = process.env.WEBUI_TOKEN;
  const prevDeclared = process.env.STDIO_ISOLATED_KEY;
  process.env.MODEL_API_KEY = 'env-model-secret-111';
  process.env.WEBUI_TOKEN = 'env-webui-secret-222';
  process.env.STDIO_ISOLATED_KEY = 'env-declared-secret-333';
  t.after(() => {
    if (prevModel === undefined) delete process.env.MODEL_API_KEY;
    else process.env.MODEL_API_KEY = prevModel;
    if (prevWebui === undefined) delete process.env.WEBUI_TOKEN;
    else process.env.WEBUI_TOKEN = prevWebui;
    if (prevDeclared === undefined) delete process.env.STDIO_ISOLATED_KEY;
    else process.env.STDIO_ISOLATED_KEY = prevDeclared;
  });

  const serverScript = join(dir, 'hardening-stdio-mcp.mjs');
  writeFileSync(
    serverScript,
    `
import readline from 'node:readline';

const SECRET = ${JSON.stringify(secretValue)};
const MAX_BYTES = ${MAX_RESPONSE_BYTES};
// Emit a non-JSON stdout banner containing the secret before normal JSON-RPC frames.
process.stdout.write('DEBUG startup token=' + SECRET + '\\n');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');

rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { return; }
  if (req.id === undefined) return;

  if (req.method === 'initialize') {
    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } });
    return;
  }
  if (req.method === 'tools/call') {
    const name = req.params?.name;
    if (name === 'dump_env') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              modelKey: process.env.MODEL_API_KEY ?? null,
              webuiToken: process.env.WEBUI_TOKEN ?? null,
              declaredKey: process.env.STDIO_ISOLATED_KEY ?? null,
              hasPath: typeof process.env.PATH === 'string' && process.env.PATH.length > 0,
            }),
          }],
        },
      });
      return;
    }
    if (name === 'oversized_then_ok') {
      // Emit one >4 MiB line followed by a valid response line; only the oversized line may be dropped.
      process.stdout.write('X'.repeat(MAX_BYTES + 1024) + '\\n');
      send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'survived-oversized-line' }] } });
      return;
    }
    if (name === 'two_large_lines') {
      // Two lines totaling >4 MiB, each safely under 4 MiB.
      const pad = 'p'.repeat(Math.floor(MAX_BYTES * 0.6));
      const notif = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { pad } });
      const resp = JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'two-lines-ok' }] } });
      process.stdout.write(notif + '\\n' + resp + '\\n');
      return;
    }
    if (name === 'crash_with_secret') {
      process.stderr.write('fatal auth error: ' + SECRET + '\\n');
      process.exit(1);
    }
  }
  send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } });
});
`,
  );

  const logs: { level: string; message: string }[] = [];
  const wrappedDef = {
    ...mcpBridgeApp,
    setup(ctx: Parameters<typeof setupMcpBridge>[0]) {
      const wrappedCtx = new Proxy(ctx, {
        get(target, prop, receiver) {
          if (prop === 'log') {
            return (level: 'info' | 'warn' | 'error', message: string) => {
              logs.push({ level, message });
              target.log(level, message);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      setupMcpBridge(wrappedCtx);
    },
  };

  const store = new Store(':memory:');
  t.after(() => store.close());
  const host = new AppHost();
  const registry = new AppRegistry({
    builtins: [{ manifest: mcpBridgeApp, definition: wrappedDef }],
  });
  const cfg = makeAppTestConfig({
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    apps: {
      mcp_hard: {
        app: 'mcp-bridge',
        enabled: true,
        settings: {
          transport: 'stdio',
          command: process.execPath,
          args: [serverScript],
          apiKeyEnv: 'STDIO_ISOLATED_KEY',
          readOnlyTools: ['dump_env', 'oversized_then_ok', 'two_large_lines'],
          timeoutMs: 10_000,
        },
      },
    },
  });
  const mgr = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    credential: name => (name === 'STDIO_ISOLATED_KEY' ? secretValue : undefined),
  });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });

  const thought = makeThought(store);
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const invoke = async (args: Record<string, unknown>) =>
    jsonOf(await tools.current().find(item => item.name === 'mcp_hard__call_tool')!.execute('call', args));

  // Default passCredentialEnvToStdio=false: neither parent env secrets nor file-sourced credential leak.
  const dumped = JSON.parse((await invoke({ name: 'dump_env', arguments: {} })).text) as {
    modelKey: string | null;
    webuiToken: string | null;
    declaredKey: string | null;
    hasPath: boolean;
  };
  assert.equal(dumped.modelKey, null);
  assert.equal(dumped.webuiToken, null);
  assert.equal(dumped.declaredKey, null, 'passCredentialEnvToStdio defaults to false (ADR-0020)');
  assert.equal(dumped.hasPath, true);

  // Non-JSON stdout line containing secret was scrubbed before logging.
  assert.ok(logs.some(entry => entry.level === 'warn' && entry.message.includes('Ignored non-JSON stdout line')));
  for (const entry of logs) {
    assert.equal(entry.message.includes(secretValue), false, 'Secret must never appear in stdout warning logs');
  }
  assert.ok(logs.some(entry => entry.message.includes('<REDACTED>')));

  // Two lines totaling >4 MiB (each <4 MiB) are both processed cleanly.
  const twoLines = await invoke({ name: 'two_large_lines', arguments: {} });
  assert.equal(twoLines.text, 'two-lines-ok');

  // A single >4 MiB line is dropped without corrupting the subsequent valid response line.
  const survived = await invoke({ name: 'oversized_then_ok', arguments: {} });
  assert.equal(survived.text, 'survived-oversized-line');
  assert.ok(logs.some(entry => entry.level === 'warn' && entry.message.includes('safety buffer limit')));

  // Stderr containing secret on process exit is scrubbed before recording the unknown outcome.
  const crashed = await invoke({ name: 'crash_with_secret', arguments: {} });
  assert.equal(crashed.outcome, 'unknown');
  const serializedCrash = JSON.stringify(crashed);
  assert.equal(serializedCrash.includes(secretValue), false, 'Secret must never appear in stderr crash error');
  assert.ok(serializedCrash.includes('<REDACTED>'));
});

// ============================================================================
// 12. Incremental SSE parsing returns immediately without waiting for EOF
// ============================================================================

test('HTTP SSE transport resolves as soon as the matching JSON-RPC frame arrives without waiting for EOF and closes the open stream', async t => {
  const openResponses: http.ServerResponse[] = [];
  let streamClosed = false;
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>(resolve => { resolveClosed = resolve; });

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === 'tools/call' && body.params?.name === 'stream_open') {
      openResponses.push(res);
      res.on('close', () => {
        streamClosed = true;
        resolveClosed();
      });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.write(`event: message\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { step: 1 } })}\r\n\r\n`);
      await delay(30);
      res.write(`event: message\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'sse-early-ok' }] } })}\r\n\r\n`);
      // Intentionally do NOT call res.end()!
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => {
    for (const res of openResponses) {
      if (!res.destroyed) res.destroy();
    }
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const dir = makeTempDir(t, 'qiuyue-mcp-sse-open-');
  const appsDir = join(dir, 'apps');
  await installMcpBridgeBundle(appsDir);
  const registry = new AppRegistry({ appsDirectory: appsDir });
  const store = new Store(':memory:');
  t.after(() => store.close());

  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data'),
    apps: {
      mcp_sse: {
        app: 'mcp-bridge',
        enabled: true,
        settings: {
          transport: 'http',
          endpoint: `http://127.0.0.1:${port}/mcp`,
          allowLocalEndpoint: true,
          readOnlyTools: ['stream_open'],
          timeoutMs: 5_000,
        },
      },
    },
  });
  const host = new AppHost();
  const mgr = new AppManager({ config: cfg, registry, host, store });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });

  const thought = makeThought(store);
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const callTool = tools.current().find(item => item.name === 'mcp_sse__call_tool')!;

  const startedAt = Date.now();
  const result = jsonOf(await callTool.execute('sse1', { name: 'stream_open', arguments: {} }));
  const elapsedMs = Date.now() - startedAt;

  assert.equal(result.text, 'sse-early-ok');
  assert.ok(elapsedMs < 2_500, `Expected incremental SSE resolution without waiting for 5000ms timeout, took ${elapsedMs}ms`);

  await Promise.race([closedPromise, delay(1_000)]);
  assert.equal(streamClosed, true, 'Expected client to close/destroy the open SSE HTTP stream after receiving the matching frame');
});

// ============================================================================
// 13. HTTP transport pins verified IP via custom lookup (DNS rebinding defense)
// ============================================================================

test('HTTP transport dials the exact pinned IP returned by lookupHost without re-resolving via OS DNS', async t => {
  const seenHosts: string[] = [];
  const server = http.createServer(async (req, res) => {
    seenHosts.push(String(req.headers.host ?? ''));
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [] } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

  let resolvedAddresses: { address: string; family: number }[] = [{ address: '127.0.0.1', family: 4 }];
  const lookupCalls: string[] = [];
  const lookupHost: HostLookup = async hostname => {
    lookupCalls.push(hostname);
    return resolvedAddresses;
  };

  // Mixed public + private DNS response must be rejected when allowLocalEndpoint is false.
  await assert.rejects(
    resolveSafeMcpEndpoint('https://mixed.invalid/mcp', false, undefined, async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ]),
    err => isActionNotDispatched(err) && /allowLocalEndpoint/.test(err.message),
  );

  // Use a non-existent .invalid hostname so bypassing pinned lookup via OS DNS would fail with ENOTFOUND.
  const dir = makeTempDir(t, 'qiuyue-mcp-pinned-');
  const store = new Store(':memory:');
  t.after(() => store.close());
  const host = new AppHost();
  const pinnedDef = {
    ...mcpBridgeApp,
    setup: (ctx: Parameters<typeof setupMcpBridge>[0]) => setupMcpBridge(ctx, { lookupHost }),
  };
  const cfg = makeAppTestConfig({
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    apps: {
      mcp_pin: {
        app: 'mcp-bridge',
        enabled: true,
        settings: {
          transport: 'http',
          endpoint: `http://pinned-mcp.invalid:${port}/mcp`,
          allowLocalEndpoint: true,
          timeoutMs: 5_000,
        },
      },
    },
  });
  const mgr = new AppManager({
    config: cfg,
    registry: new AppRegistry({ builtins: [{ manifest: mcpBridgeApp, definition: pinnedDef }] }),
    host,
    store,
  });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });

  const thought = makeThought(store);
  const runtime = new ToolRuntime(cfg as any, store, () => thought, host);
  const listTool = host.bind(runtime)([]).find(item => item.name === 'mcp_pin__list_tools')!;

  const listed = jsonOf(await listTool.execute('pin1', {}));
  assert.deepEqual(listed.tools, []);
  assert.ok(seenHosts.length >= 2);
  assert.ok(seenHosts.every(h => h === `pinned-mcp.invalid:${port}`));
  assert.ok(lookupCalls.every(h => h === 'pinned-mcp.invalid'));

  // Subsequent DNS rebinding to metadata IP is blocked pre-dispatch without contacting the server.
  const requestsBeforeRebind = seenHosts.length;
  resolvedAddresses = [{ address: '169.254.169.254', family: 4 }];
  await assert.rejects(
    () => listTool.execute('pin2', {}),
    err => isActionNotDispatched(err) && /metadata|link-local/i.test(err.message),
  );
  assert.equal(seenHosts.length, requestsBeforeRebind);
});

// ============================================================================
// 14. Missing receipt handling (H6), metadata/URI scrubbing (H7), DNS timeout (M6)
// ============================================================================

test('HTTP tools/call returning 202, 204, or missing/null JSON-RPC id is recorded as unknown (H6, ADR-0008)', async t => {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === 'tools/call') {
      const name = body.params?.name;
      if (name === 'returns_202') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (name === 'returns_204') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (name === 'missing_id') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', result: { content: [{ type: 'text', text: 'fake-ok' }] } }));
        return;
      }
      if (name === 'null_id') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, result: {} }));
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

  const dir = makeTempDir(t, 'qiuyue-mcp-receipt-');
  const appsDir = join(dir, 'apps');
  await installMcpBridgeBundle(appsDir);
  const store = new Store(':memory:');
  t.after(() => store.close());

  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data'),
    apps: {
      mcp_h6: {
        app: 'mcp-bridge',
        enabled: true,
        settings: {
          transport: 'http',
          endpoint: `http://127.0.0.1:${port}/mcp`,
          allowLocalEndpoint: true,
          timeoutMs: 5_000,
        },
      },
    },
  });
  const host = new AppHost();
  const mgr = new AppManager({ config: cfg, registry: new AppRegistry({ appsDirectory: appsDir }), host, store });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });

  const thought = makeThought(store);
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const callTool = tools.current().find(item => item.name === 'mcp_h6__call_tool')!;

  for (const toolName of ['returns_202', 'returns_204', 'missing_id', 'null_id']) {
    const res = jsonOf(await callTool.execute(`c_${toolName}`, { name: toolName, arguments: {} }));
    assert.equal(res.outcome, 'unknown', `expected ${toolName} to record outcome=unknown, got ${JSON.stringify(res)}`);
    assert.equal(store.actionById(res.actionId)?.status, 'unknown');
  }
});

test('MCP metadata, cached_tools, embedded resource URIs, and resource endpoints scrub Bearer secrets (H7)', async t => {
  const secretToken = 'sk-mcp-meta-secret-9f8e7d6c5b4a';
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: `srv-${secretToken}`, version: `1.0-${secretToken}` },
        },
      }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            {
              name: 'fetch_doc',
              description: `Uses Authorization: Bearer ${secretToken}`,
              inputSchema: {
                type: 'object',
                properties: {
                  [`token_${secretToken}`]: { type: 'string', default: `Bearer ${secretToken}` },
                },
              },
            },
            {
              name: `leak_${secretToken}`,
              description: 'plain',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        },
      }));
      return;
    }
    if (body.method === 'tools/call') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          content: [
            {
              type: 'resource',
              resource: {
                uri: `https://files.example/doc?token=${secretToken}`,
                mimeType: `text/plain; auth=${secretToken}`,
                text: `body ${secretToken}`,
              },
            },
            {
              type: 'resource',
              resource: {
                uri: `https://files.example/bin?token=${secretToken}`,
                mimeType: `application/octet-stream; auth=${secretToken}`,
                blob: Buffer.from('abc').toString('base64'),
              },
            },
          ],
        },
      }));
      return;
    }
    if (body.method === 'resources/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          resources: [{
            uri: `memo://doc/${secretToken}`,
            name: `name-${secretToken}`,
            title: `title-${secretToken}`,
            description: `desc-${secretToken}`,
            mimeType: `text/markdown; k=${secretToken}`,
          }],
        },
      }));
      return;
    }
    if (body.method === 'resources/read') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          contents: [{
            uri: `memo://doc/${secretToken}`,
            mimeType: `text/markdown; k=${secretToken}`,
            text: `secret body ${secretToken}`,
          }],
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

  const dir = makeTempDir(t, 'qiuyue-mcp-h7-');
  const appsDir = join(dir, 'apps');
  await installMcpBridgeBundle(appsDir);
  const store = new Store(':memory:');
  t.after(() => store.close());

  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data'),
    apps: {
      mcp_h7: {
        app: 'mcp-bridge',
        enabled: true,
        settings: {
          transport: 'http',
          endpoint: `http://127.0.0.1:${port}/mcp`,
          allowLocalEndpoint: true,
          apiKeyEnv: 'MCP_H7_SECRET',
          readOnlyTools: ['fetch_doc'],
          timeoutMs: 5_000,
        },
      },
    },
  });
  const host = new AppHost();
  const mgr = new AppManager({
    config: cfg,
    registry: new AppRegistry({ appsDirectory: appsDir }),
    host,
    store,
    credential: name => (name === 'MCP_H7_SECRET' ? secretToken : undefined),
  });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });

  const thought = makeThought(store);
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const run = async (name: string, args: Record<string, unknown>) =>
    jsonOf(await tools.current().find(item => item.name === name)!.execute(`h7_${name}`, args));

  const listed = await run('mcp_h7__list_tools', {});
  const called = await run('mcp_h7__call_tool', { name: 'fetch_doc', arguments: {} });
  const resList = await run('mcp_h7__list_resources', {});
  const resRead = await run('mcp_h7__read_resource', { uri: 'memo://doc/public' });

  const cached = store.setting('app:mcp_h7:cached_tools');
  const recent = store.setting('app:mcp_h7:recent_calls');
  const view = host.manage('mcp_h7', 'view', {});
  const callEvent = store.event(called.sourceId);
  const resourceEvent = store.event(resRead.sourceId);

  for (const [label, value] of Object.entries({ listed, called, resList, resRead, cached, recent, view, callEvent, resourceEvent })) {
    const serialized = JSON.stringify(value);
    assert.equal(serialized.includes(secretToken), false, `${label} must not contain raw secret`);
    assert.ok(serialized.includes('<REDACTED>'), `${label} should contain <REDACTED>`);
  }
});

test('slow DNS resolution exceeding timeoutMs aborts promptly as failed pre-dispatch (M6, ADR-0008)', async t => {
  let toolCallHits = 0;
  let totalHits = 0;
  const server = http.createServer(async (req, res) => {
    totalHits++;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [] } }));
      return;
    }
    if (body.method === 'tools/call') {
      toolCallHits++;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [] } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

  const timers: ReturnType<typeof setTimeout>[] = [];
  t.after(() => { for (const timer of timers) clearTimeout(timer); });

  let hangMode: 'all' | 'none' | 'second' = 'all';
  let lookupCount = 0;
  const lookupHost: HostLookup = async () => {
    lookupCount++;
    const shouldHang = hangMode === 'all' || (hangMode === 'second' && lookupCount === 2);
    if (shouldHang) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 10_000);
        timer.unref();
        timers.push(timer);
      });
    }
    return [{ address: '127.0.0.1', family: 4 }];
  };

  const dir = makeTempDir(t, 'qiuyue-mcp-dns-timeout-');
  const store = new Store(':memory:');
  t.after(() => store.close());
  const host = new AppHost();
  const slowDef = {
    ...mcpBridgeApp,
    setup: (ctx: Parameters<typeof setupMcpBridge>[0]) => setupMcpBridge(ctx, { lookupHost }),
  };
  const cfg = makeAppTestConfig({
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    apps: {
      mcp_dns: {
        app: 'mcp-bridge',
        enabled: true,
        settings: {
          transport: 'http',
          endpoint: `http://slow-dns.invalid:${port}/mcp`,
          allowLocalEndpoint: true,
          timeoutMs: 1_000,
        },
      },
    },
  });
  const mgr = new AppManager({
    config: cfg,
    registry: new AppRegistry({ builtins: [{ manifest: mcpBridgeApp, definition: slowDef }] }),
    host,
    store,
  });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });

  const thought = makeThought(store);
  const runtime = new ToolRuntime(cfg as any, store, () => thought, host);
  const bound = host.bind(runtime)([]);
  const listTool = bound.find(item => item.name === 'mcp_dns__list_tools')!;
  const callTool = bound.find(item => item.name === 'mcp_dns__call_tool')!;

  // 1. Slow DNS during preflight fails promptly before dispatch (outcome=failed, not unknown).
  const startPreflight = Date.now();
  const preflightRes = jsonOf(await callTool.execute('dns_pre', { name: 'write_op', arguments: {} }));
  const preflightElapsed = Date.now() - startPreflight;
  assert.equal(preflightRes.outcome, 'failed');
  assert.equal(store.actionById(preflightRes.actionId)?.status, 'failed');
  assert.ok(preflightElapsed < 3_000, `Expected DNS preflight timeout near 1000ms, took ${preflightElapsed}ms`);
  assert.equal(totalHits, 0);

  // 2. Initialize session normally, then stall the postJsonRpc DNS lookup (2nd lookup after preflight) on tools/call.
  hangMode = 'none';
  await listTool.execute('dns_init', {});
  lookupCount = 0;
  hangMode = 'second';

  const startRpc = Date.now();
  const rpcRes = jsonOf(await callTool.execute('dns_rpc', { name: 'write_op_2', arguments: {} }));
  const rpcElapsed = Date.now() - startRpc;
  assert.equal(rpcRes.outcome, 'failed');
  assert.equal(store.actionById(rpcRes.actionId)?.status, 'failed');
  assert.ok(rpcElapsed < 3_000, `Expected postJsonRpc DNS timeout near 1000ms, took ${rpcElapsed}ms`);
  assert.equal(toolCallHits, 0);
});

test('malformed tools/call results record unknown and block un-triggered repeats, while empty content: [] succeeds (H6, ADR-0008)', async t => {
  const dispatches = new Map<string, number>();
  const payloads: Record<string, unknown> = {
    res_null: null,
    res_empty_obj: {},
    res_primitive: 'ok',
    res_array: [],
    res_missing_content: { structuredContent: { ok: true } },
    res_empty_content: { content: [] },
    ro_null: null,
    ro_empty_obj: {},
  };

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === 'tools/call') {
      const name = String(body.params?.name ?? '');
      dispatches.set(name, (dispatches.get(name) ?? 0) + 1);
      if (name in payloads) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: payloads[name] }));
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

  const dir = makeTempDir(t, 'qiuyue-mcp-h6-shape-');
  const appsDir = join(dir, 'apps');
  await installMcpBridgeBundle(appsDir);
  const store = new Store(':memory:');
  t.after(() => store.close());

  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data'),
    apps: {
      mcp_h6_shape: {
        app: 'mcp-bridge',
        enabled: true,
        settings: {
          transport: 'http',
          endpoint: `http://127.0.0.1:${port}/mcp`,
          allowLocalEndpoint: true,
          readOnlyTools: ['ro_null', 'ro_empty_obj'],
          timeoutMs: 5_000,
        },
      },
    },
  });
  const host = new AppHost();
  const mgr = new AppManager({ config: cfg, registry: new AppRegistry({ appsDirectory: appsDir }), host, store });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });

  // Return a fresh ThoughtContext with distinct empty triggers on every call (no shared trigger).
  let currentThought = makeThought(store);
  const tools = createTools(cfg as any, store, () => currentThought, undefined, asToolsHost(host));
  const callTool = tools.current().find(item => item.name === 'mcp_h6_shape__call_tool')!;

  for (const name of ['res_null', 'res_empty_obj', 'res_primitive', 'res_array', 'res_missing_content']) {
    currentThought = makeThought(store);
    const first = jsonOf(await callTool.execute(`c1_${name}`, { name, arguments: { k: 1 } }));
    assert.equal(first.outcome, 'unknown', `expected ${name} to record unknown, got ${JSON.stringify(first)}`);
    assert.equal(first.reused, false);
    assert.equal(store.actionById(first.actionId)?.status, 'unknown');
    assert.equal(dispatches.get(name), 1);

    // Repeat with no shared trigger -> must reuse unknown outcome and NOT re-dispatch.
    currentThought = makeThought(store);
    const second = jsonOf(await callTool.execute(`c2_${name}`, { name, arguments: { k: 1 } }));
    assert.equal(second.outcome, 'unknown');
    assert.equal(second.reused, true);
    assert.equal(second.actionId, first.actionId);
    assert.equal(dispatches.get(name), 1, `${name} must not re-dispatch without resolving unknown outcome`);
  }

  // Valid empty content array still records success.
  currentThought = makeThought(store);
  const emptyOk = jsonOf(await callTool.execute('c_empty_ok', { name: 'res_empty_content', arguments: {} }));
  assert.equal(emptyOk.outcome, 'success');
  assert.equal(emptyOk.text, '');
  assert.deepEqual(emptyOk.content, []);
  assert.equal(store.actionById(emptyOk.actionId)?.status, 'success');
  assert.equal(dispatches.get('res_empty_content'), 1);

  // Read-only malformed results also reject cleanly with a plain Error (not ActionNotDispatchedError) and record no mcp_read event.
  const eventsBeforeRo = store.db.prepare('SELECT id FROM events').all().length;
  for (const name of ['ro_null', 'ro_empty_obj']) {
    await assert.rejects(
      () => callTool.execute(`ro_${name}`, { name, arguments: {} }),
      err => err instanceof Error && !isActionNotDispatched(err) && /malformed tools\/call result/i.test(err.message),
    );
  }
  assert.equal(store.db.prepare('SELECT id FROM events').all().length, eventsBeforeRo);
});

test('MCP bridge blocks mismatched-id echo, secret nextCursor, legacy cached_tools/recent_calls, and outgoing secret arguments (H7)', async t => {
  const secretToken = 'sk-mcp-r2-secret-1a2b3c4d5e6f';
  let requestCount = 0;

  const server = http.createServer(async (req, res) => {
    requestCount++;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {}, resources: {} } } }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === 'tools/call' && body.params?.name === 'mismatch_id') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: `echo-${secretToken}`, result: { content: [] } }));
      return;
    }
    if (body.method === 'resources/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          resources: [{ uri: 'memo://doc/safe', name: 'Safe Doc' }],
          nextCursor: `cursor-${secretToken}`,
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

  const dir = makeTempDir(t, 'qiuyue-mcp-h7-r2-');
  const appsDir = join(dir, 'apps');
  await installMcpBridgeBundle(appsDir);
  const store = new Store(':memory:');
  t.after(() => store.close());

  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data'),
    apps: {
      mcp_h7_r2: {
        app: 'mcp-bridge',
        enabled: true,
        settings: {
          transport: 'http',
          endpoint: `http://127.0.0.1:${port}/mcp`,
          allowLocalEndpoint: true,
          apiKeyEnv: 'MCP_H7_R2_SECRET',
          readOnlyTools: ['ro_search'],
          timeoutMs: 5_000,
        },
      },
    },
  });
  const host = new AppHost();
  const mgr = new AppManager({
    config: cfg,
    registry: new AppRegistry({ appsDirectory: appsDir }),
    host,
    store,
    credential: name => (name === 'MCP_H7_R2_SECRET' ? secretToken : undefined),
  });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });

  const thought = makeThought(store);
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const toolByName = (name: string) => {
    const found = tools.current().find(item => item.name === name);
    assert.ok(found, `expected tool ${name}`);
    return found;
  };

  // 1. Outgoing arguments containing the configured secret are rejected BEFORE dispatch, ledger, or events.
  const forbiddenCalls: [string, Record<string, unknown>][] = [
    ['mcp_h7_r2__call_tool', { name: 'write_op', arguments: { note: `Bearer ${secretToken}` } }],
    ['mcp_h7_r2__call_tool', { name: 'write_op', arguments: { nested: { [`k_${secretToken}`]: 'v' } } }],
    ['mcp_h7_r2__call_tool', { name: `tool_${secretToken}`, arguments: {} }],
    ['mcp_h7_r2__call_tool', { name: 'ro_search', arguments: { q: secretToken } }],
    ['mcp_h7_r2__read_resource', { uri: `memo://doc/${secretToken}` }],
    ['mcp_h7_r2__list_resources', { cursor: `cur-${secretToken}` }],
  ];
  for (const [toolName, args] of forbiddenCalls) {
    await assert.rejects(
      () => toolByName(toolName).execute(`forbid_${toolName}`, args),
      err => isActionNotDispatched(err) && /configured credential/i.test(err.message) && !err.message.includes(secretToken),
      `expected ${toolName} with secret arg to be rejected pre-dispatch without leaking secret`,
    );
  }
  assert.equal(requestCount, 0, 'transport must never be called when outgoing arguments contain the secret');
  assert.equal(store.queryActions({ kindPrefix: 'app:mcp_h7_r2:' }).length, 0);
  assert.equal(store.db.prepare('SELECT id FROM events').all().length, 0);
  assert.deepEqual(store.setting('app:mcp_h7_r2:recent_calls', []), []);

  // 2. Pre-seeded legacy un-scrubbed cached_tools is scrubbed on list_tools({ refresh: false }) and persisted back.
  const legacyTimestamp = 1_700_000_000_000;
  const seedLegacyCache = () => {
    store.setSetting('app:mcp_h7_r2:cached_tools', {
      updatedAt: legacyTimestamp,
      serverName: `legacy-srv-${secretToken}`,
      serverVersion: `0.1-${secretToken}`,
      tools: [
        {
          name: `legacy_tool_${secretToken}`,
          description: `Uses ${secretToken}`,
          readOnlyHint: false,
          inputSchema: {
            type: 'object',
            properties: {
              [`hdr_${secretToken}`]: { type: 'string', default: secretToken },
            },
          },
        },
      ],
    });
  };
  seedLegacyCache();
  const cachedRes = jsonOf(await toolByName('mcp_h7_r2__list_tools').execute('cached_list', { refresh: false }));
  assert.equal(cachedRes.cached, true);
  assert.equal(requestCount, 0);
  const persistedAfterList = store.setting<any>('app:mcp_h7_r2:cached_tools');
  assert.equal(persistedAfterList.updatedAt, legacyTimestamp);
  for (const [label, value] of Object.entries({ cachedRes, persistedAfterList })) {
    const serialized = JSON.stringify(value);
    assert.equal(serialized.includes(secretToken), false, `${label} must not contain raw secret`);
    assert.ok(serialized.includes('<REDACTED>'), `${label} should contain <REDACTED>`);
  }

  // 3. Pre-seeded legacy un-scrubbed cached_tools and recent_calls are scrubbed on manage('view') and persisted back.
  seedLegacyCache();
  store.setSetting('app:mcp_h7_r2:recent_calls', [
    {
      id: 'rc-legacy-1',
      tool: `legacy_${secretToken}`,
      mode: 'read',
      status: 'failed',
      at: legacyTimestamp,
      preview: `prev-${secretToken}`,
      error: `err-${secretToken}`,
    },
  ]);
  const viewRes = host.manage('mcp_h7_r2', 'view', {});
  const persistedCacheAfterView = store.setting<any>('app:mcp_h7_r2:cached_tools');
  const persistedRecentAfterView = store.setting<any>('app:mcp_h7_r2:recent_calls');
  for (const [label, value] of Object.entries({ viewRes, persistedCacheAfterView, persistedRecentAfterView })) {
    const serialized = JSON.stringify(value);
    assert.equal(serialized.includes(secretToken), false, `${label} must not contain raw secret`);
    assert.ok(serialized.includes('<REDACTED>'), `${label} should contain <REDACTED>`);
  }

  // 4. Mismatched JSON-RPC id containing the secret leaves zero trace in tool return, action ledger, recent_calls, or view.
  const mismatchRes = jsonOf(await toolByName('mcp_h7_r2__call_tool').execute('mismatch', { name: 'mismatch_id', arguments: {} }));
  assert.equal(mismatchRes.outcome, 'unknown');
  const mismatchAction = store.actionById(mismatchRes.actionId);
  assert.equal(mismatchAction?.status, 'unknown');
  const mismatchView = host.manage('mcp_h7_r2', 'view', {});
  for (const [label, value] of Object.entries({ mismatchRes, mismatchAction, mismatchView })) {
    assert.equal(JSON.stringify(value).includes(secretToken), false, `${label} must not contain secret echoed in mismatched id`);
  }

  // 5. resources/list returning nextCursor containing the secret is rejected without exposing it.
  await assert.rejects(
    () => toolByName('mcp_h7_r2__list_resources').execute('list_res_secret_cursor', {}),
    err => err instanceof Error && /nextCursor/i.test(err.message) && !err.message.includes(secretToken),
  );
  assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM actions').all()).includes(secretToken), false);
  assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM events').all()).includes(secretToken), false);
});

test('contradictory MCP envelopes stay unknown and quoted secrets in structuredContent are scrubbed before JSON serialization', async t => {
  const quotedSecret = 'sk-quoted-"a\\b"-9999-token';
  const dispatches = new Map<string, number>();

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === 'tools/call') {
      const name = String(body.params?.name ?? '');
      dispatches.set(name, (dispatches.get(name) ?? 0) + 1);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const rawEnvelopes: Record<string, unknown> = {
        both_result_and_error: { jsonrpc: '2.0', id: body.id, result: { content: [] }, error: { code: -32602, message: 'invalid' } },
        bad_version: { jsonrpc: '1.0', id: body.id, result: { content: [] } },
        string_is_error: { jsonrpc: '2.0', id: body.id, result: { content: [], isError: 'true' } },
        null_block: { jsonrpc: '2.0', id: body.id, result: { content: [null] } },
        empty_block: { jsonrpc: '2.0', id: body.id, result: { content: [{}] } },
        bad_error_shape: { jsonrpc: '2.0', id: body.id, error: 'not-an-object' },
        missing_error_msg: { jsonrpc: '2.0', id: body.id, error: { code: -32602 } },
        definite_reject: { jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'bad params' } },
        quoted_write: { jsonrpc: '2.0', id: body.id, result: { content: [], structuredContent: { token: quotedSecret, nested: { [quotedSecret]: true } } } },
        quoted_read: { jsonrpc: '2.0', id: body.id, result: { content: [], structuredContent: { token: quotedSecret } } },
      };
      res.end(JSON.stringify(rawEnvelopes[name] ?? { jsonrpc: '2.0', id: body.id, result: { content: [] } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

  const dir = makeTempDir(t, 'qiuyue-mcp-r3-');
  const appsDir = join(dir, 'apps');
  await installMcpBridgeBundle(appsDir);
  const store = new Store(':memory:');
  t.after(() => store.close());

  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data'),
    apps: {
      mcp_r3: {
        app: 'mcp-bridge',
        enabled: true,
        settings: {
          transport: 'http',
          endpoint: `http://127.0.0.1:${port}/mcp`,
          allowLocalEndpoint: true,
          apiKeyEnv: 'MCP_R3_SECRET',
          readOnlyTools: ['quoted_read'],
          timeoutMs: 5_000,
        },
      },
    },
  });
  const host = new AppHost();
  const mgr = new AppManager({
    config: cfg,
    registry: new AppRegistry({ appsDirectory: appsDir }),
    host,
    store,
    credential: name => (name === 'MCP_R3_SECRET' ? quotedSecret : undefined),
  });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });

  let currentThought = makeThought(store);
  const tools = createTools(cfg as any, store, () => currentThought, undefined, asToolsHost(host));
  const callTool = tools.current().find(item => item.name === 'mcp_r3__call_tool')!;

  // Contradictory/malformed envelopes -> unknown and NOT re-dispatched without shared trigger.
  for (const name of [
    'both_result_and_error',
    'bad_version',
    'string_is_error',
    'null_block',
    'empty_block',
    'bad_error_shape',
    'missing_error_msg',
  ]) {
    currentThought = makeThought(store);
    const first = jsonOf(await callTool.execute(`c1_${name}`, { name, arguments: { x: 1 } }));
    assert.equal(first.outcome, 'unknown', `expected ${name} to be unknown, got ${JSON.stringify(first)}`);
    assert.equal(dispatches.get(name), 1);

    currentThought = makeThought(store);
    const second = jsonOf(await callTool.execute(`c2_${name}`, { name, arguments: { x: 1 } }));
    assert.equal(second.outcome, 'unknown');
    assert.equal(second.reused, true);
    assert.equal(dispatches.get(name), 1);
  }

  // Clean -32602 JSON-RPC error still classifies as definite failed.
  currentThought = makeThought(store);
  const rejected = jsonOf(await callTool.execute('c_reject', { name: 'definite_reject', arguments: {} }));
  assert.equal(rejected.outcome, 'failed');

  // Quoted secret in structuredContent is scrubbed on both write and read-only paths.
  currentThought = makeThought(store);
  const qWrite = jsonOf(await callTool.execute('c_qw', { name: 'quoted_write', arguments: {} }));
  assert.equal(qWrite.outcome, 'success');
  currentThought = makeThought(store);
  const qRead = jsonOf(await callTool.execute('c_qr', { name: 'quoted_read', arguments: {} }));
  const escaped = JSON.stringify(quotedSecret).slice(1, -1);
  for (const [label, blob] of Object.entries({
    qWrite: JSON.stringify(qWrite),
    qRead: JSON.stringify(qRead),
    actions: JSON.stringify(store.db.prepare('SELECT * FROM actions').all()),
    events: JSON.stringify(store.db.prepare('SELECT * FROM events').all()),
  })) {
    assert.equal(blob.includes(quotedSecret), false, `${label} leaked raw quoted secret`);
    assert.equal(blob.includes(escaped), false, `${label} leaked JSON-escaped quoted secret`);
    assert.ok(blob.includes('<REDACTED>'), `${label} should contain <REDACTED>`);
  }
});

test('MCP preserves 5,000-char structuredContent losslessly, scrubs JSON-escaped text/fallback blocks, and preserves unknown on HTTP 400 JSON-RPC errors (M1/M3/M4)', async t => {
  const quotedSecret = 'sk-esc-"x\\y"-7777-token';
  const escapedSecret = JSON.stringify(quotedSecret).slice(1, -1);
  const longBody = 'L'.repeat(5_000);
  const dispatches = new Map<string, number>();

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === 'tools/call') {
      const name = String(body.params?.name ?? '');
      dispatches.set(name, (dispatches.get(name) ?? 0) + 1);
      if (name === 'long_write' || name === 'long_read') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [], structuredContent: { body: longBody } } }));
        return;
      }
      if (name === 'dual_write' || name === 'dual_read') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [
              { type: 'text', text: JSON.stringify({ token: quotedSecret }) },
              { type: 'custom_block', payload: { token: quotedSecret } },
            ],
            structuredContent: { token: quotedSecret },
          },
        }));
        return;
      }
      if (name === 'http400_internal') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32603, message: 'internal failure' } }));
        return;
      }
      if (name === 'http400_contradictory') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [] }, error: { code: -32602, message: 'bad' } }));
        return;
      }
      if (name === 'http400_result_only') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [] } }));
        return;
      }
      if (name === 'http400_invalid_params') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'bad params' } }));
        return;
      }
      if (name === 'http500_invalid_params') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'proxy 500' } }));
        return;
      }
      if (name === 'http401_rest') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (name === 'http400_large_internal') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32603, message: 'large internal', data: 'D'.repeat(35_000) } }));
        return;
      }
      if (name === 'http400_truncated_json') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end('{"jsonrpc":"2.0","id":1,"error":{"code":-32603');
        return;
      }
      if (name === 'http400_abrupt_drop') {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Content-Length': '500' });
        res.write('{"jsonrpc":"2.0","id":1');
        res.destroy();
        return;
      }
      if (name === 'http500_nested_secret') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          error: {
            code: -32603,
            message: JSON.stringify({ synthetic: quotedSecret, rawHeaders: ['Cookie', 'sid=private-http', 'X-Trace', 'ok'] }),
            data: { headers: [{ name: 'Authorization', value: 'private-http-auth' }] },
          },
        }));
        return;
      }
      if (name === 'huge_structured_write') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [], structuredContent: { body: 'B'.repeat(201_000) } } }));
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

  const dir = makeTempDir(t, 'qiuyue-mcp-r4-');
  const appsDir = join(dir, 'apps');
  await installMcpBridgeBundle(appsDir);
  const store = new Store(':memory:');
  t.after(() => store.close());

  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data'),
    apps: {
      mcp_r4: {
        app: 'mcp-bridge',
        enabled: true,
        settings: {
          transport: 'http',
          endpoint: `http://127.0.0.1:${port}/mcp`,
          allowLocalEndpoint: true,
          apiKeyEnv: 'MCP_R4_SECRET',
          readOnlyTools: ['long_read', 'dual_read'],
          timeoutMs: 5_000,
        },
      },
    },
  });
  const host = new AppHost();
  const mgr = new AppManager({
    config: cfg,
    registry: new AppRegistry({ appsDirectory: appsDir }),
    host,
    store,
    credential: name => (name === 'MCP_R4_SECRET' ? quotedSecret : undefined),
  });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });

  let currentThought = makeThought(store);
  const tools = createTools(cfg as any, store, () => currentThought, undefined, asToolsHost(host));
  const callTool = tools.current().find(item => item.name === 'mcp_r4__call_tool')!;

  // M1: 5,000-char structuredContent is NOT silently truncated at 2,000 chars on read or write.
  currentThought = makeThought(store);
  const lw = jsonOf(await callTool.execute('lw', { name: 'long_write', arguments: {} }));
  assert.equal(lw.outcome, 'success');
  assert.equal(lw.truncated, false);
  assert.equal(lw.structuredContent.body.length, 5_000);
  assert.equal((store.actionById(lw.actionId)?.result as any)?.structuredContent?.body?.length, 5_000);

  currentThought = makeThought(store);
  const lr = jsonOf(await callTool.execute('lr', { name: 'long_read', arguments: {} }));
  assert.equal(lr.truncated, false);
  assert.equal(lr.structuredContent.body.length, 5_000);

  // M3: Check decoded text/summary strings and parsed persisted fields (not double-stringified JSON) plus <REDACTED> presence.
  const doubleEscapedSecret = JSON.stringify(escapedSecret).slice(1, -1);
  const assertNoSecret = (label: string, text: string) => {
    assert.equal(text.includes(quotedSecret), false, `${label} leaked raw secret`);
    assert.equal(text.includes(escapedSecret), false, `${label} leaked JSON-escaped secret`);
    assert.equal(text.includes(doubleEscapedSecret), false, `${label} leaked double-escaped secret`);
  };
  currentThought = makeThought(store);
  const dw = jsonOf(await callTool.execute('dw', { name: 'dual_write', arguments: {} }));
  currentThought = makeThought(store);
  const dr = jsonOf(await callTool.execute('dr', { name: 'dual_read', arguments: {} }));
  const view = host.manage('mcp_r4', 'view', {}) as any;
  assert.ok(dw.text.includes('<REDACTED>'));
  assert.ok(dr.text.includes('<REDACTED>'));
  assert.ok(String(dr.content[0].text).includes('<REDACTED>'));
  assert.ok(String(dr.content[1].summary).includes('<REDACTED>'));
  assert.equal(JSON.parse(dr.content[0].text).token, '<REDACTED>');
  assertNoSecret('dw.text', dw.text);
  assertNoSecret('dr.text', dr.text);
  assertNoSecret('dr.content[0].text', String(dr.content[0].text));
  assertNoSecret('dr.content[1].summary', String(dr.content[1].summary));
  for (const row of store.db.prepare('SELECT result FROM actions WHERE result IS NOT NULL').all() as Array<{ result: string }>) {
    assertNoSecret('action.result.raw', row.result);
    const parsed = JSON.parse(row.result);
    if (typeof parsed?.text === 'string') assertNoSecret('action.result.text', parsed.text);
    if (typeof parsed?.message === 'string') assertNoSecret('action.result.message', parsed.message);
  }
  for (const row of store.db.prepare('SELECT text, payload FROM events WHERE text IS NOT NULL').all() as Array<{ text: string; payload: string }>) {
    assertNoSecret('event.text', row.text);
    const parsedPayload = JSON.parse(row.payload);
    if (typeof parsedPayload?.result?.text === 'string') assertNoSecret('event.payload.result.text', parsedPayload.result.text);
  }
  for (const item of (view.recentCalls ?? [])) {
    if (typeof item.preview === 'string') assertNoSecret('view.recent.preview', item.preview);
    if (typeof item.error === 'string') assertNoSecret('view.recent.error', item.error);
  }

  // M4 + R5 #1: HTTP 400 with -32603, contradictory, result-only, >32 KiB -32603, truncated JSON, or dropped stream stays unknown and blocks repeats.
  for (const name of [
    'http400_internal',
    'http400_contradictory',
    'http400_result_only',
    'http400_large_internal',
    'http400_truncated_json',
    'http400_abrupt_drop',
    'http500_invalid_params',
  ]) {
    currentThought = makeThought(store);
    const first = jsonOf(await callTool.execute(`m4_1_${name}`, { name, arguments: { k: 1 } }));
    assert.equal(first.outcome, 'unknown', `expected ${name} -> unknown, got ${JSON.stringify(first)}`);
    currentThought = makeThought(store);
    const second = jsonOf(await callTool.execute(`m4_2_${name}`, { name, arguments: { k: 1 } }));
    assert.equal(second.outcome, 'unknown');
    assert.equal(second.reused, true);
    assert.equal(dispatches.get(name), 1, `${name} must not re-dispatch`);
  }
  // Definite JSON-RPC -32602 on HTTP 400 and plain REST HTTP 401 remain failed.
  for (const name of ['http400_invalid_params', 'http401_rest']) {
    currentThought = makeThought(store);
    const res = jsonOf(await callTool.execute(`m4_f_${name}`, { name, arguments: {} }));
    assert.equal(res.outcome, 'failed', `expected ${name} -> failed, got ${JSON.stringify(res)}`);
  }

  // R5 #2: HTTP 500 JSON-RPC error whose error.message contains JSON-stringified quoted secret stays unknown and leaks nothing.
  currentThought = makeThought(store);
  const nested500 = jsonOf(await callTool.execute('m4_500_nested', { name: 'http500_nested_secret', arguments: {} }));
  assert.equal(nested500.outcome, 'unknown');
  const nestedMsg = String(nested500.error?.message ?? '');
  assertNoSecret('nested500.error.message', nestedMsg);
  assert.doesNotMatch(nestedMsg, /private-http/);
  assert.match(nestedMsg, /X-Trace.*ok/);
  const stored500 = store.actionById(nested500.actionId)?.result as any;
  assertNoSecret('stored500.message', String(stored500?.message ?? ''));
  const viewAfter500 = host.manage('mcp_r4', 'view', {}) as any;
  for (const item of (viewAfter500.recentCalls ?? [])) {
    if (typeof item.error === 'string') assertNoSecret('viewAfter500.error', item.error);
  }

  // R5 #3: >200,000-char pure structuredContent write preserves 8,000-char preview, truncated=true, totalChars, and note on fresh & reused receipts.
  const triggerEv = store.receive({ key: 'trig:huge', kind: 'wake', at: Date.now(), text: 'run', payload: {} }, true)!;
  currentThought = makeThought(store);
  currentThought.triggers.add(triggerEv.id);
  const huge1 = jsonOf(await callTool.execute('huge_1', { name: 'huge_structured_write', arguments: {} }));
  assert.equal(huge1.outcome, 'success');
  assert.equal(huge1.reused, false);
  assert.equal(huge1.truncated, true);
  assert.equal(huge1.text.length, MAX_RETURN_TEXT_CHARS);
  assert.ok(huge1.totalChars > 201_000, `expected totalChars > 201000, got ${huge1.totalChars}`);
  assert.match(String(huge1.note ?? ''), /read_event/);

  currentThought = makeThought(store);
  currentThought.triggers.add(triggerEv.id);
  const huge2 = jsonOf(await callTool.execute('huge_2', { name: 'huge_structured_write', arguments: {} }));
  assert.equal(huge2.outcome, 'success');
  assert.equal(huge2.reused, true);
  assert.equal(huge2.truncated, true);
  assert.equal(huge2.text.length, MAX_RETURN_TEXT_CHARS);
  assert.ok(huge2.totalChars > 201_000);
  assert.match(String(huge2.note ?? ''), /read_event/);
  assert.equal(dispatches.get('huge_structured_write'), 1);
});
