import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const pkgRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(pkgRoot, '../..');

/**
 * The static projection of a local catalog, produced by the package's own `catalog.ts`.
 * `catalog.json` is what offline discovery reads without running the App (ADR-0020), so it
 * has to carry the same frequent operations and normalised schemas the running App declares.
 */
async function staticCatalog(catalogPath) {
  const bundled = await build({
    entryPoints: [join(pkgRoot, 'catalog.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    external: ['node:*'],
    write: false,
  });
  const scratch = mkdtempSync(join(tmpdir(), 'qiuyue-snowluma-catalog-'));
  try {
    const file = join(scratch, 'catalog.mjs');
    writeFileSync(file, bundled.outputFiles[0].text);
    const { loadSnowlumaStaticCatalog } = await import(pathToFileURL(file).href);
    return loadSnowlumaStaticCatalog(catalogPath);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Build the optional external `snowluma` SDK v3 App package locally into `targetDir`
 * (default: `<repo>/output/apps/snowluma`).
 *
 * Keeps `@snowluma/sdk` external (never vendored into `index.mjs`); copy or install
 * `node_modules/@snowluma/sdk` alongside the deployed `apps/snowluma/` folder, and
 * run `npm run sync` here to generate the local catalog + upstream LICENSE.
 * The deployed `package.json` and `package-lock.json` repeat this package's own pins, so
 * installing there fetches the same versions and checks the same integrity hashes.
 */
export async function buildSnowlumaApp(targetDir = resolve(repoRoot, 'output/apps/snowluma'), options = {}) {
  const allowMissingCatalog = Boolean(options.allowMissingCatalog);
  const sdkPkg = join(pkgRoot, 'node_modules/@snowluma/sdk/package.json');
  if (!existsSync(sdkPkg)) {
    throw new Error('Missing @snowluma/sdk. Run "npm --prefix packages/snowluma install" (or "npm run app:install -- snowluma") first.');
  }
  const manifestPath = join(pkgRoot, 'app.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(pkgRoot, 'package-lock.json'), 'utf8'));

  const catalogPath = process.env.QIUYUE_SNOWLUMA_CATALOG
    ? resolve(process.env.QIUYUE_SNOWLUMA_CATALOG)
    : resolve(repoRoot, '.qiuyue-cache/snowluma/catalog.json');
  const hasCatalog = existsSync(catalogPath);
  if (!hasCatalog && !allowMissingCatalog) {
    throw new Error(
      `Missing local SnowLuma catalog at ${catalogPath}. Run "npm --prefix packages/snowluma run sync" first, set QIUYUE_SNOWLUMA_CATALOG to an existing catalog file, or pass --allow-missing-catalog.`,
    );
  }

  const result = await build({
    entryPoints: [join(pkgRoot, 'index.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    external: ['@snowluma/sdk', 'node:*'],
    write: false,
  });

  mkdirSync(targetDir, { recursive: true });
  writeFileSync(join(targetDir, 'index.mjs'), result.outputFiles[0].text);
  writeFileSync(join(targetDir, 'app.json'), JSON.stringify(manifest, null, 2) + '\n');
  const deployed = {
    name: pkg.name,
    version: manifest.version ?? pkg.version,
    private: true,
    type: 'module',
    dependencies: pkg.dependencies,
    overrides: pkg.overrides,
  };
  writeFileSync(join(targetDir, 'package.json'), JSON.stringify(deployed, null, 2) + '\n');
  writeFileSync(
    join(targetDir, 'package-lock.json'),
    JSON.stringify({
      ...lock,
      name: deployed.name,
      version: deployed.version,
      packages: {
        ...lock.packages,
        '': { name: deployed.name, version: deployed.version, dependencies: deployed.dependencies },
      },
    }, null, 2) + '\n',
  );

  if (hasCatalog) {
    const rawCatalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
    const projected = await staticCatalog(catalogPath);
    const src = rawCatalog.source ?? {};
    const sdkVersion = src.sdkVersion ?? pkg.dependencies['@snowluma/sdk'];
    const normalized = {
      source: {
        name: src.name ?? 'SnowLuma',
        version: src.version ?? `${sdkVersion}${src.commit ? ` (${String(src.commit).slice(0, 12)})` : ''}`,
        license: src.license ?? 'SnowLuma Source-Available Non-Commercial License 1.0',
        ...(src.repository ? { url: src.repository } : {}),
        ...(src.commit ? { commit: src.commit } : {}),
        ...(src.sdkVersion ? { sdkVersion: src.sdkVersion } : {}),
      },
      ...(projected.frequent ? { frequent: projected.frequent } : {}),
      actions: projected.actions,
    };
    writeFileSync(join(targetDir, 'catalog.json'), JSON.stringify(normalized, null, 2) + '\n');
    const licensePath = join(dirname(catalogPath), 'LICENSE');
    if (existsSync(licensePath)) {
      cpSync(licensePath, join(targetDir, 'LICENSE'));
    }
  }

  return { targetDir, hasCatalog };
}

export const buildApp = buildSnowlumaApp;
export default buildSnowlumaApp;

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const allowMissingCatalog = args.includes('--allow-missing-catalog');
  const positional = args.filter(arg => !arg.startsWith('--'));
  const target = positional[0] ? resolve(positional[0]) : resolve(repoRoot, 'output/apps/snowluma');
  const { targetDir, hasCatalog } = await buildSnowlumaApp(target, { allowMissingCatalog });
  console.log(`snowluma: ${targetDir}${hasCatalog ? ' (with local catalog.json + LICENSE)' : ' (built without catalog.json via --allow-missing-catalog)'}`);
}
