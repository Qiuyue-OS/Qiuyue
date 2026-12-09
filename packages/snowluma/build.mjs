import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const pkgRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(pkgRoot, '../..');

/**
 * Build the optional external `snowluma` SDK v3 App package locally into `targetDir`
 * (default: `<repo>/output/apps/snowluma`).
 *
 * Keeps `@snowluma/sdk` external (never vendored into `index.mjs`); copy or install
 * `node_modules/@snowluma/sdk` alongside the deployed `apps/snowluma/` folder, and
 * run `npm run sync` here to generate the local catalog + upstream LICENSE.
 */
export async function buildSnowlumaApp(targetDir = resolve(repoRoot, 'output/apps/snowluma'), options = {}) {
  const allowMissingCatalog = Boolean(options.allowMissingCatalog);
  const sdkPkg = join(pkgRoot, 'node_modules/@snowluma/sdk/package.json');
  if (!existsSync(sdkPkg)) {
    throw new Error('Missing @snowluma/sdk. Run "npm --prefix packages/snowluma install" (or "npm run app:install -- snowluma") first.');
  }
  const manifestPath = join(pkgRoot, 'app.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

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
  writeFileSync(
    join(targetDir, 'package.json'),
    JSON.stringify({
      name: 'qiuyue-app-snowluma',
      version: manifest.version ?? '1.0.0',
      private: true,
      type: 'module',
      dependencies: { '@snowluma/sdk': '2.4.0' },
    }, null, 2) + '\n',
  );

  if (hasCatalog) {
    const rawCatalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
    const frequent = [
      'send_group_msg', 'send_private_msg', 'get_msg', 'get_forward_msg', 'get_group_msg_history',
      'get_friend_msg_history', 'delete_msg', 'set_msg_emoji_like', 'send_poke', 'fetch_custom_face',
      'send_custom_face', 'add_custom_face', 'modify_custom_face', 'get_qzone_feeds', 'like_qzone',
      'comment_qzone', 'send_qzone_msg', 'get_group_list', 'get_friend_list',
    ];
    const actionNames = new Set((rawCatalog.actions ?? []).map(a => a.name));
    const src = rawCatalog.source ?? {};
    const normalized = {
      source: {
        name: src.name ?? 'SnowLuma',
        version: src.version ?? `${src.sdkVersion ?? '2.4.0'}${src.commit ? ` (${String(src.commit).slice(0, 12)})` : ''}`,
        license: src.license ?? 'SnowLuma Source-Available Non-Commercial License 1.0',
        ...(src.repository ? { url: src.repository } : {}),
        ...(src.commit ? { commit: src.commit } : {}),
        ...(src.sdkVersion ? { sdkVersion: src.sdkVersion } : {}),
      },
      frequent: frequent.filter(name => actionNames.has(name)),
      actions: rawCatalog.actions ?? [],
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
