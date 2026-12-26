import { build } from 'esbuild';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const APP_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const VALID_CATEGORIES = new Set([
  'chat',
  'social',
  'creative',
  'utility',
  'embodiment',
  'sense',
  'workspace',
  'bridge',
]);
const VALID_RELOAD_MODES = new Set(['hot', 'restart']);

export const CHAT_APPS = Object.freeze(['discord', 'telegram', 'qq-bot', 'local-chat']);
export const APPS = Object.freeze([
  'discord',
  'telegram',
  'qq-bot',
  'local-chat',
  'bilibili',
  'xiaohongshu',
  'rss',
  'youtube',
  'music',
  'voice-tts',
  'mcp-bridge',
]);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Return true when `packages/<id>/package.json` declares its own runtime npm dependencies. */
export function hasIsolatedDependencies(id) {
  const pkgPath = join(root, id, 'package.json');
  if (!existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    return isPlainObject(pkg.dependencies) && Object.keys(pkg.dependencies).length > 0;
  } catch {
    return false;
  }
}

/** List all App package IDs present under `packages/` (those carrying `app.json`). */
export function listPackageApps({ includeIsolated = true } = {}) {
  const order = [...APPS, ...CHAT_APPS];
  return readdirSync(root, { withFileTypes: true })
    .filter(entry =>
      entry.isDirectory()
      && existsSync(join(root, entry.name, 'app.json'))
      && (includeIsolated || !hasIsolatedDependencies(entry.name)),
    )
    .map(entry => entry.name)
    .sort((a, b) => {
      const ia = order.indexOf(a);
      const ib = order.indexOf(b);
      if (ia >= 0 && ib >= 0) return ia - ib;
      if (ia >= 0) return -1;
      if (ib >= 0) return 1;
      return a.localeCompare(b);
    });
}

function validateManifestJson(rawText, expectedId) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Invalid JSON in packages/${expectedId}/app.json: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(parsed)) throw new Error(`packages/${expectedId}/app.json must be a JSON object.`);
  if (parsed.id !== expectedId) {
    throw new Error(`packages/${expectedId}/app.json id "${String(parsed.id)}" must match directory "${expectedId}".`);
  }
  if (parsed.apiVersion !== 3) {
    throw new Error(`packages/${expectedId}/app.json must declare apiVersion: 3 (got ${String(parsed.apiVersion)}).`);
  }
  if (parsed.category !== undefined && !VALID_CATEGORIES.has(parsed.category)) {
    throw new Error(`packages/${expectedId}/app.json has invalid category "${String(parsed.category)}".`);
  }
  if (parsed.traits !== undefined) {
    if (!isPlainObject(parsed.traits)) throw new Error(`packages/${expectedId}/app.json traits must be an object.`);
    if (parsed.traits.reload !== undefined && !VALID_RELOAD_MODES.has(parsed.traits.reload)) {
      throw new Error(`packages/${expectedId}/app.json traits.reload must be "hot" or "restart".`);
    }
  }
  if (parsed.catalogFile !== undefined) {
    if (typeof parsed.catalogFile !== 'string' || !parsed.catalogFile.trim() || parsed.catalogFile.includes('..') || parsed.catalogFile.includes('\\') || parsed.catalogFile.startsWith('/')) {
      throw new Error(`packages/${expectedId}/app.json catalogFile must be a safe relative path.`);
    }
  }
  return parsed;
}

function validateCatalogJson(rawText, label) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Invalid JSON in ${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(parsed)) throw new Error(`${label} must be a JSON object.`);
  if (!Array.isArray(parsed.actions)) throw new Error(`${label}.actions must be an array.`);
  const names = new Set();
  for (let i = 0; i < parsed.actions.length; i++) {
    const action = parsed.actions[i];
    if (!isPlainObject(action) || typeof action.name !== 'string' || !action.name.trim()) {
      throw new Error(`${label}.actions[${i}].name must be a non-empty string.`);
    }
    if (names.has(action.name)) throw new Error(`${label} contains duplicate action "${action.name}".`);
    names.add(action.name);
    if (typeof action.readOnly !== 'boolean') {
      throw new Error(`${label}.actions["${action.name}"].readOnly must be a boolean.`);
    }
    if (!isPlainObject(action.inputSchema) || action.inputSchema.type !== 'object') {
      throw new Error(`${label}.actions["${action.name}"].inputSchema must be an object schema.`);
    }
  }
  if (parsed.frequent !== undefined) {
    if (!Array.isArray(parsed.frequent) || parsed.frequent.some(item => typeof item !== 'string' || !names.has(item))) {
      throw new Error(`${label}.frequent must only reference declared action names.`);
    }
  }
  return parsed;
}

/**
 * Bundle an external SDK v3 App package (`index.mjs`, validated `app.json`, optional `catalog.json` and `LICENSE`).
 * Packages that provide their own `packages/<id>/build.mjs` (for isolated external runtime dependencies) are delegated to directly.
 */
export async function packageApp(id, targetDir, options = {}) {
  if (typeof id !== 'string' || id === 'all' || !APP_ID_PATTERN.test(id)) {
    throw new Error(`Invalid app ID "${String(id)}".`);
  }
  const sourceDir = join(root, id);
  const customBuilder = join(sourceDir, 'build.mjs');
  if (existsSync(customBuilder)) {
    const mod = await import(pathToFileURL(customBuilder).href);
    const run = mod.buildApp ?? mod.default;
    if (typeof run !== 'function') {
      throw new Error(`packages/${id}/build.mjs must export buildApp(targetDir, options).`);
    }
    const destination = targetDir ?? resolve(root, '../output/apps', id);
    await run(destination, options);
    const files = {};
    for (const entry of readdirSync(destination, { withFileTypes: true })) {
      if (entry.isFile()) files[entry.name] = readFileSync(join(destination, entry.name), 'utf8');
    }
    return files;
  }

  const manifestPath = join(sourceDir, 'app.json');
  const manifestText = readFileSync(manifestPath, 'utf8');
  const manifest = validateManifestJson(manifestText, id);

  const catalogName = manifest.catalogFile ?? 'catalog.json';
  const catalogPath = join(sourceDir, catalogName);
  let catalogText;
  if (existsSync(catalogPath)) {
    catalogText = readFileSync(catalogPath, 'utf8');
    validateCatalogJson(catalogText, `packages/${id}/${catalogName}`);
  } else if (manifest.catalogFile) {
    throw new Error(`packages/${id}/app.json declares catalogFile "${manifest.catalogFile}", which does not exist.`);
  }

  const licensePath = join(sourceDir, 'LICENSE');
  const licenseText = existsSync(licensePath) ? readFileSync(licensePath, 'utf8') : undefined;

  const result = await build({
    entryPoints: [join(sourceDir, 'index.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    external: ['node:*'],
    write: false,
  });

  const files = {
    'index.mjs': result.outputFiles[0].text,
    'app.json': manifestText,
    ...(catalogText !== undefined ? { [catalogName]: catalogText } : {}),
    ...(licenseText !== undefined ? { LICENSE: licenseText } : {}),
  };

  if (targetDir) {
    mkdirSync(targetDir, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      const dest = join(targetDir, name);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content);
    }
  }

  return files;
}

export async function buildApp(id, directory, options) {
  return packageApp(id, directory, options);
}

function isMainScript() {
  if (!process.argv[1]) return false;
  const normalize = p => {
    const resolved = resolve(p);
    let real = resolved;
    if (existsSync(resolved)) {
      real = typeof realpathSync.native === 'function' ? realpathSync.native(resolved) : realpathSync(resolved);
    }
    const stripped = process.platform === 'win32'
      ? real.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\([A-Za-z]:(?:\\|$))/, '$1')
      : real;
    return process.platform === 'win32' ? stripped.toLowerCase() : stripped;
  };
  return normalize(process.argv[1]) === normalize(fileURLToPath(import.meta.url));
}

if (isMainScript()) {
  const args = process.argv.slice(2);
  const allowMissingCatalog = args.includes('--allow-missing-catalog');
  const requested = args.filter(arg => !arg.startsWith('--'));
  const ids = requested.length ? requested : listPackageApps({ includeIsolated: false });
  for (const id of ids) {
    const destination = resolve(root, '../output/apps', id);
    await packageApp(id, destination, { allowMissingCatalog });
    console.log(`${id}: ${destination}`);
  }
}
