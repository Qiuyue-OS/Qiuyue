import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') chmodSync(new URL('../dist/cli.js', import.meta.url), 0o755);

for (const dir of ['prompts', 'webui/public', 'starter-personas']) {
  if (dir === 'starter-personas' && !existsSync(new URL('../src/starter-personas/', import.meta.url))) continue;
  cpSync(new URL(`../src/${dir}/`, import.meta.url), new URL(`../dist/${dir}/`, import.meta.url), {
    recursive: true,
    ...(dir === 'prompts' ? { filter: src => !src.endsWith('.ts') } : {}),
  });
}

function copyAppStaticAssets(srcDir, distDir) {
  if (!existsSync(srcDir)) return;
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = join(srcDir, entry.name);
    const distPath = join(distDir, entry.name);
    if (entry.isDirectory()) {
      copyAppStaticAssets(srcPath, distPath);
    } else if (entry.isFile() && (entry.name.endsWith('.json') || entry.name === 'LICENSE')) {
      mkdirSync(dirname(distPath), { recursive: true });
      cpSync(srcPath, distPath);
    }
  }
}

copyAppStaticAssets(
  fileURLToPath(new URL('../src/apps', import.meta.url)),
  fileURLToPath(new URL('../dist/apps', import.meta.url)),
);
