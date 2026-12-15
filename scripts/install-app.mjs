#!/usr/bin/env node
/**
 * Uniform installer for all App SDK v3 packages under `packages/<id>/`.
 *
 * Usage:
 *   npm run app:install -- <id...> [--dir apps] [--allow-missing-catalog]
 *   npm run app:install -- --list
 *
 * For each requested package:
 *   1. If `packages/<id>/package.json` declares runtime dependencies that are missing, installs them there
 *      (`npm ci` when the package commits a lockfile, so versions and integrity hashes are the recorded ones).
 *   2. If `packages/<id>/package.json` declares a `sync` script and no catalog is cached yet, runs `sync`.
 *   3. Builds the package into `output/apps/<id>/` (delegating to `packages/<id>/build.mjs` when present).
 *   4. Safely stages `<dir>/<id>/` in a hidden sibling directory and swaps it atomically without nesting
 *      subdirectories, preserving `node_modules` and `.qiuyue-cache` (rolling back on any failure, including
 *      lockfile write failures). Everything else there is replaced, so the target must be empty or an earlier
 *      install of the same App, and must not overlap the App's source package or the build output.
 *   5. If the staged `package.json` declares runtime dependencies that changed or are missing/mismatched,
 *      installs them inside the staging directory with `npm install --omit=dev --ignore-scripts` before swap.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packagesRoot = join(repoRoot, 'packages');
const APP_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const PRESERVED_DIRS = new Set(['node_modules', '.qiuyue-cache']);
const INTEGRITY_SKIPPED_TOP_LEVEL_DIRS = new Set(['node_modules', '.qiuyue-cache', '.git']);
export const APPS_LOCKFILE_NAME = '.qiuyue-apps.lock.json';
const VALID_LOCK_SOURCE_KINDS = new Set(['builtin-package', 'local', 'archive', 'git']);
const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function lstatIfExists(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function readJsonIfExists(path) {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, 'utf8'));
}

function readRegularJsonIfExists(path) {
  const stat = lstatIfExists(path);
  if (!stat) return undefined;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Expected regular file, got symlink or non-file: ${path}`);
  }
  return JSON.parse(readFileSync(path, 'utf8'));
}

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function collectAppIntegrityFiles(directory, prefix = '') {
  const entries = readdirSync(join(directory, prefix), { withFileTypes: true })
    .sort((a, b) => compareCodeUnits(a.name, b.name));
  const files = [];
  for (const entry of entries) {
    if (prefix === '' && INTEGRITY_SKIPPED_TOP_LEVEL_DIRS.has(entry.name)) continue;
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) {
      throw new Error(`App directory contains symbolic link: ${relPath}`);
    }
    if (entry.isDirectory()) {
      files.push(...collectAppIntegrityFiles(directory, relPath));
    } else if (entry.isFile()) {
      files.push(relPath);
    } else {
      throw new Error(`App directory contains non-regular file: ${relPath}`);
    }
  }
  return files;
}

/** Compute deterministic SHA-256 integrity over sorted non-preserved files in an installed App directory. */
export function computeAppIntegrity(directory) {
  const stat = lstatIfExists(directory);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`App directory must be a regular directory: ${directory}`);
  }
  const files = collectAppIntegrityFiles(directory);
  const hash = createHash('sha256');
  for (const relPath of files) {
    const data = readFileSync(join(directory, relPath));
    hash.update(relPath, 'utf8').update('\0').update(String(data.length)).update('\0').update(data).update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

function readAppsLockfile(appsDir) {
  const lockPath = join(appsDir, APPS_LOCKFILE_NAME);
  const stat = lstatIfExists(lockPath);
  if (!stat) return { version: 1, apps: {} };
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Apps lockfile must be a regular file: ${lockPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
  } catch (error) {
    throw new Error(`Invalid JSON in ${lockPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(parsed) || parsed.version !== 1 || !isPlainObject(parsed.apps)) {
    throw new Error(`Invalid apps lockfile schema in ${lockPath}: expected { version: 1, apps: {} }.`);
  }
  const apps = {};
  for (const [key, entry] of Object.entries(parsed.apps)) {
    if (key === 'all' || !APP_ID_PATTERN.test(key) || !isPlainObject(entry) || entry.id !== key) {
      throw new Error(`Invalid lockfile entry "${key}" in ${lockPath}.`);
    }
    if (
      !isPlainObject(entry.source)
      || typeof entry.source.kind !== 'string'
      || !VALID_LOCK_SOURCE_KINDS.has(entry.source.kind)
      || typeof entry.source.ref !== 'string'
      || !entry.source.ref.trim()
    ) {
      throw new Error(`Invalid lockfile source for "${key}" in ${lockPath}.`);
    }
    if (typeof entry.installedAt !== 'string' || typeof entry.integrity !== 'string' || !entry.integrity) {
      throw new Error(`Invalid lockfile metadata for "${key}" in ${lockPath}.`);
    }
    apps[key] = entry;
  }
  return { version: 1, apps };
}

function writeAppsLockfile(appsDir, lockfile) {
  const resolvedDir = resolve(appsDir);
  if (existsSync(resolvedDir)) {
    if (!statSync(resolvedDir).isDirectory()) {
      throw new Error(`Apps directory is not a directory: ${resolvedDir}`);
    }
  } else {
    mkdirSync(resolvedDir, { recursive: true });
  }
  const lockPath = join(resolvedDir, APPS_LOCKFILE_NAME);
  const existingStat = lstatIfExists(lockPath);
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
    throw new Error(`Refusing to overwrite non-regular or symlink lockfile: ${lockPath}`);
  }
  const sortedApps = {};
  for (const key of Object.keys(lockfile.apps).sort(compareCodeUnits)) {
    sortedApps[key] = lockfile.apps[key];
  }
  const payload = JSON.stringify({ version: 1, apps: sortedApps }, null, 2) + '\n';
  const tempPath = join(resolvedDir, `.${APPS_LOCKFILE_NAME}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, payload, { mode: 0o600, flag: 'wx' });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, lockPath);
  } finally {
    rmSync(tempPath, { force: true });
  }
  return lockPath;
}

function dependenciesEqual(a, b) {
  const aObj = isPlainObject(a) ? a : undefined;
  const bObj = isPlainObject(b) ? b : undefined;
  const aEntries = aObj ? Object.entries(aObj) : [];
  const bEntries = bObj ? Object.entries(bObj) : [];
  if (aEntries.length !== bEntries.length) return false;
  for (const [name, version] of aEntries) {
    if (!bObj || !Object.hasOwn(bObj, name) || bObj[name] !== version) return false;
  }
  return true;
}

function dependenciesSatisfied(dir, dependencies) {
  if (!dependencies || typeof dependencies !== 'object') return true;
  for (const [name, expected] of Object.entries(dependencies)) {
    let installed;
    try {
      installed = readJsonIfExists(join(dir, 'node_modules', name, 'package.json'));
    } catch {
      return false;
    }
    if (!installed) return false;
    if (typeof expected === 'string' && /^\d+\.\d+\.\d+/.test(expected) && installed.version !== expected) {
      return false;
    }
  }
  return true;
}

function runNpm(args, label) {
  const result = spawnSync(npmBin, args, { cwd: repoRoot, stdio: 'inherit', env: process.env });
  if (result.status !== 0) {
    throw new Error(`${label} failed (exit ${result.status ?? 'signal'}).`);
  }
}

/** The real location of a path whose tail may not exist yet. */
function realLocation(path) {
  const missing = [];
  let current = resolve(path);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    missing.unshift(basename(current));
    current = parent;
  }
  return join(realpathSync(current), ...missing);
}

function contains(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Installing replaces what is in the target, so refuse a target that holds something else:
 * the App's own source, the build it is about to be copied from, or an unrelated directory
 * that happens to carry the App's name.
 */
function assertInstallTarget(id, targetDir, sourceDir, outputDir) {
  const target = realLocation(targetDir);
  for (const [other, what] of [[sourceDir, `the source package packages/${id}`], [outputDir, 'the build output directory']]) {
    const real = realLocation(other);
    if (contains(real, target) || contains(target, real)) {
      throw new Error(`Refusing to install "${id}" into ${targetDir}: it overlaps ${what}. Pass --dir with your apps directory (the "appsDirectory" of config.json).`);
    }
  }
  const stat = lstatIfExists(targetDir);
  if (!stat) return;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing to overwrite non-directory or symlink target: ${targetDir}`);
  }
  for (const preserved of PRESERVED_DIRS) {
    const preservedStat = lstatIfExists(join(targetDir, preserved));
    if (preservedStat && (preservedStat.isSymbolicLink() || !preservedStat.isDirectory())) {
      throw new Error(`Refusing to install "${id}" into ${targetDir}: preserved entry "${preserved}" is a symlink or non-directory.`);
    }
  }
  const replaced = readdirSync(targetDir).filter(entry => !PRESERVED_DIRS.has(entry));
  if (!replaced.length) return;
  let installedId;
  try {
    installedId = readRegularJsonIfExists(join(targetDir, 'app.json'))?.id;
  } catch {
    installedId = undefined;
  }
  if (installedId !== id) {
    throw new Error(`Refusing to install "${id}" into ${targetDir}: the directory has other content and is not an earlier install of this App (no app.json with id "${id}"). Move it away or pass a different --dir.`);
  }
}

function validateCatalogFallback(value, label) {
  if (!isPlainObject(value)) throw new Error(`${label} must be a JSON object.`);
  if (value.source !== undefined) {
    if (!isPlainObject(value.source)) throw new Error(`${label}.source must be an object.`);
    if (typeof value.source.name !== 'string' || !value.source.name.trim()) {
      throw new Error(`${label}.source.name must be a non-empty string.`);
    }
    if (typeof value.source.version !== 'string' || !value.source.version.trim()) {
      throw new Error(`${label}.source.version must be a non-empty string.`);
    }
    if (value.source.license !== undefined && typeof value.source.license !== 'string') {
      throw new Error(`${label}.source.license must be a string.`);
    }
    if (value.source.url !== undefined && typeof value.source.url !== 'string') {
      throw new Error(`${label}.source.url must be a string.`);
    }
  }
  if (!Array.isArray(value.actions)) {
    throw new Error(`${label}.actions must be an array.`);
  }
  const seen = new Set();
  for (let i = 0; i < value.actions.length; i++) {
    const raw = value.actions[i];
    if (!isPlainObject(raw)) throw new Error(`${label}.actions[${i}] must be an object.`);
    if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 512) {
      throw new Error(`${label}.actions[${i}].name must be a non-empty string of at most 512 characters.`);
    }
    if (seen.has(raw.name)) {
      throw new Error(`${label} contains duplicate action "${raw.name}".`);
    }
    seen.add(raw.name);
    if (typeof raw.readOnly !== 'boolean') {
      throw new Error(`${label}.actions["${raw.name}"].readOnly must be a boolean.`);
    }
    if (!isPlainObject(raw.inputSchema) || raw.inputSchema.type !== 'object') {
      throw new Error(`${label}.actions["${raw.name}"].inputSchema must be an object schema with type: "object".`);
    }
    for (const key of ['category', 'summary', 'returns']) {
      if (raw[key] !== undefined && typeof raw[key] !== 'string') {
        throw new Error(`${label}.actions["${raw.name}"].${key} must be a string.`);
      }
    }
    if (raw.recordResult !== undefined && typeof raw.recordResult !== 'boolean') {
      throw new Error(`${label}.actions["${raw.name}"].recordResult must be a boolean.`);
    }
    if (raw.stream !== undefined && typeof raw.stream !== 'boolean') {
      throw new Error(`${label}.actions["${raw.name}"].stream must be a boolean.`);
    }
    if (raw.invariants !== undefined && (!Array.isArray(raw.invariants) || raw.invariants.some(item => typeof item !== 'string'))) {
      throw new Error(`${label}.actions["${raw.name}"].invariants must be an array of strings.`);
    }
    if (raw.returnsSchema !== undefined && !isPlainObject(raw.returnsSchema)) {
      throw new Error(`${label}.actions["${raw.name}"].returnsSchema must be an object.`);
    }
    if (raw.examples !== undefined) {
      if (
        !Array.isArray(raw.examples)
        || raw.examples.some(
          ex => !isPlainObject(ex) || typeof ex.summary !== 'string' || !isPlainObject(ex.params) || (ex.notes !== undefined && typeof ex.notes !== 'string'),
        )
      ) {
        throw new Error(`${label}.actions["${raw.name}"].examples must be an array of { summary, params, notes? }.`);
      }
    }
  }
  if (value.frequent !== undefined) {
    if (!Array.isArray(value.frequent) || value.frequent.some(item => typeof item !== 'string')) {
      throw new Error(`${label}.frequent must be an array of action names.`);
    }
    for (const name of value.frequent) {
      if (!seen.has(name)) {
        throw new Error(`${label}.frequent references unknown action "${name}".`);
      }
    }
  }
}

function validateStagedFallback(stagingDir, id, { allowMissingCatalog }) {
  const manifestPath = join(stagingDir, 'app.json');
  const manifestStat = lstatIfExists(manifestPath);
  if (!manifestStat || manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new Error(`App manifest must be a regular file: ${manifestPath}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(`Invalid JSON in ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(manifest)) {
    throw new Error(`App manifest for "${id}" must be a JSON object.`);
  }
  if (typeof manifest.id !== 'string' || manifest.id === 'all' || !APP_ID_PATTERN.test(manifest.id)) {
    throw new Error(`App manifest id "${String(manifest.id)}" must match /^[a-z][a-z0-9-]{0,63}$/ and not be "all".`);
  }
  if (manifest.id !== id) {
    throw new Error(`App manifest id "${manifest.id}" does not match expected app directory "${id}".`);
  }
  if (manifest.apiVersion !== 3) {
    throw new Error(`App "${id}" must declare apiVersion: 3 (got ${String(manifest.apiVersion)}).`);
  }
  for (const key of ['name', 'version', 'description', 'apiVersionLabel', 'contextVersion']) {
    if (manifest[key] !== undefined && typeof manifest[key] !== 'string') {
      throw new Error(`App "${id}".${key} must be a string.`);
    }
  }
  if (manifest.catalogFile !== undefined) {
    if (
      typeof manifest.catalogFile !== 'string'
      || !manifest.catalogFile.trim()
      || manifest.catalogFile.includes('\0')
      || manifest.catalogFile.includes('\\')
      || isAbsolute(manifest.catalogFile)
      || manifest.catalogFile.split('/').some(seg => seg === '.' || seg === '..' || seg === '')
    ) {
      throw new Error(`App "${id}".catalogFile must be a canonical relative path without ".", "..", or empty segments.`);
    }
  }
  const hasEntry = ['index.mjs', 'index.js'].some(name => {
    const stat = lstatIfExists(join(stagingDir, name));
    return Boolean(stat && !stat.isSymbolicLink() && stat.isFile());
  });
  if (!hasEntry) {
    throw new Error(`App "${id}" in ${stagingDir} is missing an entrypoint (expected index.mjs or index.js).`);
  }

  const catalogRel = manifest.catalogFile ?? 'catalog.json';
  const segments = catalogRel.split('/');
  let cursor = stagingDir;
  let catalogMissing = false;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]);
    const stat = lstatIfExists(cursor);
    if (!stat) {
      catalogMissing = true;
      break;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Catalog path "${catalogRel}" must not traverse symbolic links.`);
    }
    if (i < segments.length - 1 && !stat.isDirectory()) {
      throw new Error(`Catalog path "${catalogRel}" has a non-directory parent segment.`);
    }
    if (i === segments.length - 1 && !stat.isFile()) {
      throw new Error(`App catalog must be a regular file: ${cursor}`);
    }
  }
  if (catalogMissing) {
    if (!allowMissingCatalog && manifest.catalogFile) {
      throw new Error(`App "${id}" is missing declared catalogFile "${manifest.catalogFile}".`);
    }
    return;
  }
  let catalog;
  try {
    catalog = JSON.parse(readFileSync(cursor, 'utf8'));
  } catch (error) {
    throw new Error(`Invalid JSON in ${cursor}: ${error instanceof Error ? error.message : String(error)}`);
  }
  validateCatalogFallback(catalog, cursor);
}

async function loadManifestValidator() {
  // Always prefer live `src/app-manifest.ts` (supported directly via Node 24 type stripping) so a stale `dist/`
  // build from before an upgrade cannot reject new manifest categories or silently accept invalid fields.
  const srcManifestPath = join(repoRoot, 'src', 'app-manifest.ts');
  if (existsSync(srcManifestPath)) {
    return await import(pathToFileURL(srcManifestPath).href);
  }
  const distManifestPath = join(repoRoot, 'dist', 'app-manifest.js');
  if (existsSync(distManifestPath)) {
    return await import(pathToFileURL(distManifestPath).href);
  }
  return undefined;
}

async function validateStagedDir(stagingDir, id, { allowMissingCatalog }) {
  const validator = await loadManifestValidator();
  if (validator) {
    const manifest = validator.loadAppManifestFromDir(stagingDir, id);
    const catalogRel = manifest.catalogFile ?? 'catalog.json';
    if (!allowMissingCatalog || lstatIfExists(join(stagingDir, ...catalogRel.split('/')))) {
      validator.loadAppCatalogFromDir(stagingDir, manifest);
    }
    return;
  }
  validateStagedFallback(stagingDir, id, { allowMissingCatalog });
}

function catalogEnvVar(id) {
  return `QIUYUE_${id.toUpperCase().replaceAll('-', '_')}_CATALOG`;
}

function availableApps() {
  return readdirSync(packagesRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(packagesRoot, entry.name, 'app.json')))
    .map(entry => {
      const manifest = readJsonIfExists(join(packagesRoot, entry.name, 'app.json')) ?? {};
      const pkg = readJsonIfExists(join(packagesRoot, entry.name, 'package.json'));
      const isolated = Boolean(pkg?.dependencies && Object.keys(pkg.dependencies).length > 0);
      return {
        id: entry.name,
        category: manifest.category ?? 'utility',
        name: manifest.name ?? entry.name,
        isolated,
      };
    })
    .sort((a, b) => a.category.localeCompare(b.category) || a.id.localeCompare(b.id));
}

/** Build and safely install `packages/<id>/` into `<appsDir>/<id>/` without nested-directory hazards. */
export async function installApp(id, options = {}) {
  const appsDir = resolve(options.appsDir ?? join(repoRoot, 'apps'));
  const outputDir = resolve(options.outputDir ?? join(repoRoot, 'output/apps', id));
  const allowMissingCatalog = Boolean(options.allowMissingCatalog);
  const runCommand = options.runNpm ?? runNpm;

  if (typeof id !== 'string' || id === 'all' || !APP_ID_PATTERN.test(id)) {
    throw new Error(`Invalid app ID "${String(id)}".`);
  }
  const sourceDir = join(packagesRoot, id);
  if (!existsSync(join(sourceDir, 'app.json'))) {
    const known = availableApps().map(item => item.id).join(', ');
    throw new Error(`Unknown app package "${id}". Available packages: ${known}`);
  }
  if (!existsSync(join(repoRoot, 'node_modules/esbuild/package.json'))) {
    throw new Error('Root build dependencies are missing. Run "npm ci" in the repository root first.');
  }

  const targetDir = join(appsDir, id);
  assertInstallTarget(id, targetDir, sourceDir, outputDir);
  if (existsSync(appsDir)) readAppsLockfile(appsDir);

  const pkg = readJsonIfExists(join(sourceDir, 'package.json'));
  const deps = pkg?.dependencies;
  if (deps && Object.keys(deps).length > 0 && !dependenciesSatisfied(sourceDir, deps)) {
    console.log(`[${id}] Installing isolated package dependencies in packages/${id}...`);
    const command = existsSync(join(sourceDir, 'package-lock.json')) ? 'ci' : 'install';
    runCommand(['--prefix', sourceDir, command], `npm --prefix packages/${id} ${command}`);
  }

  const envVar = catalogEnvVar(id);
  const explicitCatalog = process.env[envVar] ? resolve(process.env[envVar]) : undefined;
  const cachedCatalog = join(repoRoot, '.qiuyue-cache', id, 'catalog.json');
  const bundledCatalog = join(sourceDir, 'catalog.json');
  const hasCatalog = Boolean(
    (explicitCatalog && existsSync(explicitCatalog))
    || existsSync(bundledCatalog)
    || existsSync(cachedCatalog),
  );
  if (!hasCatalog && pkg?.scripts?.sync && !allowMissingCatalog) {
    console.log(`[${id}] Preparing local API catalog via packages/${id} sync script...`);
    try {
      runCommand(['--prefix', sourceDir, 'run', 'sync'], `npm --prefix packages/${id} run sync`);
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)} `
        + `If the download host is unreachable, set HTTPS_PROXY (or HTTP_PROXY) and run this again, or set ${envVar} to an existing local catalog.json.`,
      );
    }
  }

  const { packageApp } = await import(pathToFileURL(join(packagesRoot, 'build.mjs')).href);
  await packageApp(id, outputDir, { allowMissingCatalog });

  const existingTarget = lstatIfExists(targetDir);
  let existingDeps;
  let existingDepsValid = false;
  if (existingTarget) {
    try {
      const existingPkg = readRegularJsonIfExists(join(targetDir, 'package.json'));
      if (existingPkg === undefined || (isPlainObject(existingPkg) && (existingPkg.dependencies === undefined || isPlainObject(existingPkg.dependencies)))) {
        existingDeps = existingPkg?.dependencies;
        existingDepsValid = true;
      }
    } catch {
      existingDepsValid = false;
    }
  }

  mkdirSync(appsDir, { recursive: true });
  const swapId = randomBytes(4).toString('hex');
  const stagingDir = join(appsDir, `.${id}.staging-${swapId}`);
  const backupDir = join(appsDir, `.${id}.backup-${swapId}`);
  mkdirSync(stagingDir, { mode: 0o755 });

  const movedPreserved = [];
  let movedTargetToBackup = false;
  let swappedIntoPlace = false;
  let installedDependencies = false;
  let lockEntry;

  try {
    for (const entry of readdirSync(outputDir, { withFileTypes: true })) {
      if (PRESERVED_DIRS.has(entry.name)) continue;
      cpSync(join(outputDir, entry.name), join(stagingDir, entry.name), {
        recursive: true,
        force: true,
        verbatimSymlinks: true,
      });
    }

    if (typeof options.validateStaged === 'function') {
      await options.validateStaged(stagingDir);
    } else {
      await validateStagedDir(stagingDir, id, { allowMissingCatalog });
    }

    const deployedPkg = readRegularJsonIfExists(join(stagingDir, 'package.json'));
    if (deployedPkg !== undefined && !isPlainObject(deployedPkg)) {
      throw new Error(`package.json must be a JSON object: ${join(stagingDir, 'package.json')}`);
    }
    const runtimeDeps = deployedPkg?.dependencies;
    if (runtimeDeps !== undefined && !isPlainObject(runtimeDeps)) {
      throw new Error(`package.json dependencies must be an object: ${join(stagingDir, 'package.json')}`);
    }
    const depsChanged = !existingTarget || !existingDepsValid || !dependenciesEqual(existingDeps, runtimeDeps);
    const needsNpmInstall =
      !options.skipNpmInstall
      && Boolean(runtimeDeps)
      && Object.keys(runtimeDeps).length > 0
      && (depsChanged || !existingTarget || !dependenciesSatisfied(targetDir, runtimeDeps));
    if (needsNpmInstall) {
      console.log(`[${id}] Installing runtime dependencies in ${stagingDir}...`);
      runCommand(
        ['--prefix', stagingDir, 'install', '--omit=dev', '--ignore-scripts'],
        `npm --prefix ${stagingDir} install --omit=dev --ignore-scripts`,
      );
      installedDependencies = true;
    }

    if (existingTarget) {
      for (const dirName of PRESERVED_DIRS) {
        if (dirName === 'node_modules' && installedDependencies) continue;
        const origPreserved = join(targetDir, dirName);
        if (!lstatIfExists(origPreserved)) continue;
        renameSync(origPreserved, join(stagingDir, dirName));
        movedPreserved.push(dirName);
      }
      renameSync(targetDir, backupDir);
      movedTargetToBackup = true;
    }

    renameSync(stagingDir, targetDir);
    swappedIntoPlace = true;

    const manifest = readRegularJsonIfExists(join(targetDir, 'app.json')) ?? {};
    const integrity = computeAppIntegrity(targetDir);
    lockEntry = {
      id,
      ...(typeof manifest.name === 'string' ? { name: manifest.name } : {}),
      ...(typeof manifest.version === 'string' ? { version: manifest.version } : {}),
      ...(typeof manifest.category === 'string' ? { category: manifest.category } : {}),
      source: { kind: 'builtin-package', ref: id },
      installedAt: typeof options.now === 'function' ? options.now() : new Date().toISOString(),
      integrity,
    };
    const lockfile = readAppsLockfile(appsDir);
    lockfile.apps[id] = lockEntry;
    writeAppsLockfile(appsDir, lockfile);
  } catch (error) {
    let stagedBack = !swappedIntoPlace;
    if (swappedIntoPlace && lstatIfExists(targetDir) && !lstatIfExists(stagingDir)) {
      try {
        renameSync(targetDir, stagingDir);
        stagedBack = true;
      } catch {
        stagedBack = false;
      }
    }
    if (stagedBack) {
      let targetAvailable = !movedTargetToBackup;
      if (movedTargetToBackup && lstatIfExists(backupDir) && !lstatIfExists(targetDir)) {
        try {
          renameSync(backupDir, targetDir);
          targetAvailable = true;
        } catch {
          targetAvailable = false;
        }
      }
      let allPreservedRestored = true;
      for (const dirName of movedPreserved) {
        const stagedPreserved = join(stagingDir, dirName);
        if (!lstatIfExists(stagedPreserved)) continue;
        const origPreserved = join(targetDir, dirName);
        if (targetAvailable && !lstatIfExists(origPreserved)) {
          try {
            renameSync(stagedPreserved, origPreserved);
          } catch {
            allPreservedRestored = false;
          }
        } else {
          allPreservedRestored = false;
        }
      }
      if (allPreservedRestored) {
        try {
          rmSync(stagingDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup; preserve the original install error.
        }
      }
    }
    throw error;
  }

  if (movedTargetToBackup) {
    try {
      rmSync(backupDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup after lockfile commit.
    }
  }

  return { id, outputDir, targetDir, lockEntry, installedDependencies };
}

function parseArgs(argv) {
  const ids = [];
  let appsDir = join(repoRoot, 'apps');
  let list = false;
  let allowMissingCatalog = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--list' || arg === '-l' || arg === '--help' || arg === '-h') {
      list = true;
    } else if (arg === '--allow-missing-catalog') {
      allowMissingCatalog = true;
    } else if (arg === '--dir' || arg === '-d') {
      const next = argv[++i];
      if (!next) throw new Error(`${arg} requires a directory path.`);
      appsDir = resolve(next);
    } else if (arg.startsWith('--dir=')) {
      appsDir = resolve(arg.slice('--dir='.length));
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option "${arg}".`);
    } else {
      ids.push(arg);
    }
  }
  return { ids, appsDir, list, allowMissingCatalog };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { ids, appsDir, list, allowMissingCatalog } = parseArgs(process.argv.slice(2));
  if (list || ids.length === 0) {
    console.log('Usage: npm run app:install -- <app-id...> [--dir apps]\n\nAvailable App packages:');
    for (const app of availableApps()) {
      const note = app.isolated ? ' (isolated dependencies)' : '';
      console.log(`  - ${app.id.padEnd(13)} [${app.category}] ${app.name}${note}`);
    }
    process.exit(0);
  }
  for (const id of ids) {
    const { targetDir } = await installApp(id, { appsDir, allowMissingCatalog });
    const guide = existsSync(join(packagesRoot, id, 'README.md')) ? ` See packages/${id}/README.md.` : '';
    console.log(`Installed "${id}" to ${targetDir}.${guide}`);
  }
  console.log('\nNext: add an instance in config.json (or open WebUI -> Apps -> + Add Instance), then run "npm start -- validate --config config.json".');
}
