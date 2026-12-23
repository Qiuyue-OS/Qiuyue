import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const websiteAssetsDir = join(rootDir, 'website', 'assets');

const ASSETS = [
  ['src/webui/public/favicon.svg', 'favicon.svg'],
  ['docs/assets/first-launch.svg', 'first-launch.svg'],
  ['docs/assets/qiuyue-mascot.png', 'qiuyue-mascot.png'],
  ['docs/assets/social-preview.png', 'social-preview.png'],
  ['docs/assets/social-preview-zh.png', 'social-preview-zh.png'],
  ['docs/assets/architecture-zh-light.svg', 'architecture-zh-light.svg'],
  ['docs/assets/architecture-zh-dark.svg', 'architecture-zh-dark.svg'],
  ['docs/assets/architecture-en-light.svg', 'architecture-en-light.svg'],
  ['docs/assets/architecture-en-dark.svg', 'architecture-en-dark.svg'],
  ['docs/assets/preview-local-chat-zh.png', 'preview-local-chat-zh.png'],
  ['docs/assets/preview-local-chat.png', 'preview-local-chat.png'],
  ['docs/assets/preview-chronicle-zh.png', 'preview-chronicle-zh.png'],
  ['docs/assets/preview-chronicle.png', 'preview-chronicle.png'],
  ['docs/assets/preview-memories-zh.png', 'preview-memories-zh.png'],
  ['docs/assets/preview-memories.png', 'preview-memories.png'],
  ['docs/assets/demo-overview.gif', 'demo-overview.gif'],
  ['docs/assets/demo-overview-zh.gif', 'demo-overview-zh.gif'],
  ['docs/assets/demo-overview.mp4', 'demo-overview.mp4'],
  ['docs/assets/demo-overview-zh.mp4', 'demo-overview-zh.mp4'],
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

copyFileSync(join(rootDir, 'docker-compose.yml'), join(rootDir, 'website', 'docker-compose.yml'));
console.log(`Synced ${copied} assets and docker-compose.yml into website/`);
