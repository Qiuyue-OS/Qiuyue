import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mascotPath = join(rootDir, 'docs', 'assets', 'qiuyue-mascot.png');
const outPath = join(rootDir, 'docs', 'assets', 'social-preview.png');

const WIDTH = 1280;
const HEIGHT = 640;
const FONT = 'HarmonyOS Sans SC, Noto Sans CJK SC, DejaVu Sans, sans-serif';

// The persimmon palette shared with the website, README banners and the console's default theme.
const ink = '#42291f';
const muted = '#7a5f52';
const accent = '#b44d19';
const honey = '#f7b23f';
const honeyDeep = '#9c6208';
const peach = '#ffc39b';
const leaf = '#8ba862';

if (!existsSync(mascotPath)) {
  throw new Error(`Mascot image not found: ${mascotPath}`);
}

const text = (x, y, size, weight, fill, body, extra = '') =>
  `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="${fill}" ${extra}>${body}</text>`;

const pill = (x, y, label, dot) => `<rect x="${x}" y="${y}" width="208" height="40" rx="20" fill="#ffffff" fill-opacity="0.9" filter="url(#lift)" />
  <circle cx="${x + 20}" cy="${y + 20}" r="5.5" fill="${dot}" />
  ${text(x + 34, y + 26, 17, 600, ink, label)}`;

/** Osmanthus flowers like the ones in her hair: [x, y, scale, rotation, opacity]. */
const flowers = [[700, 96, 2.1, 18, 1], [742, 150, 1.2, 50, 0.8], [1210, 110, 1.8, -12, 1], [1176, 420, 1.3, 30, 0.85],
  [690, 470, 1.6, 42, 0.9], [1226, 560, 2.2, 10, 0.9], [34, 446, 1.4, 25, 0.75], [560, 58, 1.1, 5, 0.7]]
  .map(([x, y, scale, turn, opacity]) => `<g transform="translate(${x} ${y}) rotate(${turn}) scale(${scale})" opacity="${opacity}" fill="${honey}">
    <ellipse cy="-5.2" rx="3.5" ry="5" /><ellipse cx="5.2" rx="5" ry="3.5" /><ellipse cy="5.2" rx="3.5" ry="5" /><ellipse cx="-5.2" rx="5" ry="3.5" />
    <circle r="1.9" fill="${honeyDeep}" /></g>`).join('');

const card = `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#fff7ee" />
      <stop offset="0.48" stop-color="#ffefd6" />
      <stop offset="1" stop-color="#f6f2da" />
    </linearGradient>
    <radialGradient id="warm"><stop offset="0" stop-color="${peach}" stop-opacity="0.75" /><stop offset="1" stop-color="${peach}" stop-opacity="0" /></radialGradient>
    <radialGradient id="blush"><stop offset="0" stop-color="#ffe0ca" /><stop offset="1" stop-color="#ffe0ca" stop-opacity="0" /></radialGradient>
    <radialGradient id="moon" cx="42%" cy="38%" r="62%">
      <stop offset="0" stop-color="#fffdf2" />
      <stop offset="0.62" stop-color="#fff0bf" />
      <stop offset="1" stop-color="${honey}" stop-opacity="0.78" />
    </radialGradient>
    <radialGradient id="halo"><stop offset="0.55" stop-color="${honey}" stop-opacity="0.34" /><stop offset="1" stop-color="${honey}" stop-opacity="0" /></radialGradient>
    <filter id="lift" x="-30%" y="-40%" width="160%" height="200%"><feDropShadow dx="0" dy="5" stdDeviation="7" flood-color="${accent}" flood-opacity="0.14" /></filter>
  </defs>
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#sky)" />
  <circle cx="160" cy="40" r="430" fill="url(#blush)" />
  <circle cx="640" cy="660" r="400" fill="url(#warm)" />
  <circle cx="985" cy="292" r="372" fill="url(#halo)" />
  <circle cx="985" cy="292" r="236" fill="url(#moon)" />
  ${flowers}

  <rect x="72" y="66" width="286" height="38" rx="19" fill="#ffffff" fill-opacity="0.92" filter="url(#lift)" />
  <circle cx="94" cy="85" r="6" fill="${honey}" />
  ${text(110, 91, 17, 600, accent, 'MIT 开源 · 桌面端一键安装')}
  ${text(70, 204, 92, 800, ink, 'Qiuyue OS', 'letter-spacing="-2"')}
  ${text(74, 278, 52, 700, accent, '秋月 OS')}
  ${text(74, 340, 31, 600, ink, 'A digital life with a life of her own')}
  ${text(74, 386, 24, 400, muted, '有自己的生活，聊起天来像个真朋友')}
  ${pill(74, 432, '有自己的日常', accent)}
  ${pill(296, 432, '群里会接梗', honey)}
  ${pill(74, 488, '记得你，也在成长', peach)}
  ${pill(296, 488, '人设由你来写', leaf)}
  ${text(74, 586, 17, 500, muted, 'github.com/Qiuyue-OS/Qiuyue')}
</svg>`;

async function main() {
  // Keep her head, headphones, bow, shoulder bag and skirt.
  const portrait = await sharp(mascotPath)
    .resize({ width: 438 })
    .extract({ left: 0, top: 0, width: 438, height: 596 })
    .png()
    .toBuffer();

  const png = await sharp(Buffer.from(card))
    .composite([{ input: portrait, left: 766, top: 44 }])
    .png({ compressionLevel: 9 })
    .toBuffer();

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, png);
  const meta = await sharp(png).metadata();
  console.log(`Generated ${outPath} (${meta.width}x${meta.height}, ${(png.byteLength / 1024).toFixed(1)} KiB)`);
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
