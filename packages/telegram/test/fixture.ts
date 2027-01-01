import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../../../test/helpers/runtime.js';
import { Store } from '../../../src/store.js';
import { AppHost, createAppInstance } from '../../../src/app-host.js';
import { ToolRuntime, type ThoughtContext } from '../../../src/tool-runtime.js';
import { createTelegramApp, loadTelegramStaticCatalog, TELEGRAM_MANIFEST } from '../index.js';

export const telegramCatalog = loadTelegramStaticCatalog();
export const tgDefaults = TELEGRAM_MANIFEST.defaults as Record<string, unknown>;
export const tgSettings = (overrides: Record<string, unknown> = {}) => ({ ...tgDefaults, receive: 'manual', maxFileBytes: 1_000_000, ...overrides });
export const response = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } });

export function bind(store: Store, host: AppHost) {
  const cfg = config();
  cfg.apps = {};
  const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
  const runtime = new ToolRuntime(cfg, store, () => thought, host);
  const tools = host.bind(runtime)([]);
  const run = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.find(tool => tool.name === name);
    assert.ok(tool, name);
    return JSON.parse(((await tool.execute('test', args)).content[0] as { text: string }).text);
  };
  return { run, tools, thought, runtime };
}

export async function makeTelegramInstance(
  store: Store,
  host: AppHost,
  fetcher: typeof fetch,
  options: {
    instanceId?: string;
    accountId?: string;
    settings?: Record<string, unknown>;
    permissions?: { allow: '*' | string[]; deny: string[] };
    token?: string;
    dataDir?: string;
  } = {},
) {
  const dir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'qiuyue-tg-inst-'));
  const instanceId = options.instanceId ?? 'tg_main';
  const instance = await createAppInstance({
    definition: createTelegramApp({ fetcher }),
    instanceId,
    account: { platform: 'telegram', accountId: options.accountId ?? '900' },
    tokenEnv: 'TG_TOKEN',
    settings: tgSettings(options.settings),
    permissions: options.permissions ?? { allow: '*', deny: [] },
    directory: dir,
    dataDirectory: join(dir, instanceId),
    store,
    credential: () => options.token ?? '900:test',
    host,
  });
  return { instance, dir, cleanupDir: () => { if (!options.dataDir) rmSync(dir, { recursive: true, force: true }); } };
}
