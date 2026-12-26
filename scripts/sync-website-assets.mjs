import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { buildWebsiteEn } from './build-website-en.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const websiteAssetsDir = join(rootDir, 'website', 'assets');

const ASSETS = [
  ['src/webui/public/favicon.svg', 'favicon.svg'],
  ['docs/assets/first-launch.svg', 'first-launch.svg'],
  ['docs/assets/social-preview.png', 'social-preview.png'],
  ['docs/assets/social-preview-zh.png', 'social-preview-zh.png'],
];

mkdirSync(websiteAssetsDir, { recursive: true });

let copied = 0;
for (const [srcRel, dstName] of ASSETS) {
  const srcPath = join(rootDir, srcRel);
  const dstPath = join(websiteAssetsDir, dstName);
  if (!existsSync(srcPath)) {
    throw new Error(`Missing source asset: ${srcRel}`);
  }
  copyFileSync(srcPath, dstPath);
  copied += 1;
}

// Crop the mascot to its opaque figure bounds and encode at 760px height for crisp 2x display.
const mascotSrc = join(rootDir, 'docs', 'assets', 'qiuyue-mascot.png');
if (!existsSync(mascotSrc)) {
  throw new Error('Missing source asset: docs/assets/qiuyue-mascot.png');
}
await sharp(mascotSrc)
  .extract({ left: 24, top: 24, width: 597, height: 1208 })
  .resize({ height: 760, kernel: sharp.kernel.lanczos3 })
  .webp({ quality: 90, effort: 6 })
  .toFile(join(websiteAssetsDir, 'qiuyue-mascot.webp'));

copyFileSync(join(rootDir, 'docker-compose.yml'), join(rootDir, 'website', 'docker-compose.yml'));
buildWebsiteEn();
console.log(`Synced ${copied} assets, qiuyue-mascot.webp, docker-compose.yml, and website/en/index.html`);
