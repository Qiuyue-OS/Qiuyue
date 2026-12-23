import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mascotPath = join(rootDir, 'docs', 'assets', 'qiuyue-mascot.png');
const outPathEn = join(rootDir, 'docs', 'assets', 'social-preview.png');
const outPathZh = join(rootDir, 'docs', 'assets', 'social-preview-zh.png');

const WIDTH = 1280;
const HEIGHT = 640;
const PORTRAIT_W = 438;
const PORTRAIT_H = 596;
const FONT = 'HarmonyOS Sans SC, Noto Sans CJK SC, DejaVu Sans, sans-serif';

// The persimmon palette shared with the website, README banners and the console's default theme.
const ink = '#42291f';
const muted = '#6f5346';
const accent = '#b44d19';
const honey = '#f7b23f';
const honeyDeep = '#8a5406';
const coral = '#e07a3f';
const peach = '#ffc39b';
const leaf = '#8ba862';

// The project mark, from the same file as the favicon.
const mark = readFileSync(join(rootDir, 'src', 'webui', 'public', 'favicon.svg'), 'utf8')
  .replace('<svg ', '<svg x="72" y="52" width="64" height="64" ');

if (!existsSync(mascotPath)) {
  throw new Error(`Mascot image not found: ${mascotPath}`);
}

const text = (x, y, size, weight, fill, body, extra = '') =>
  `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="${fill}" ${extra}>${body}</text>`;

const pill = (x, y, width, label, dot) => `<rect x="${x}" y="${y}" width="${width}" height="42" rx="21" fill="#ffffff" fill-opacity="0.92" filter="url(#lift)" />
  <circle cx="${x + 20}" cy="${y + 21}" r="5.5" fill="${dot}" />
  ${text(x + 35, y + 27, 16.5, 600, ink, label)}`;

/** Osmanthus blossoms matching the mascot hair ornament: [x, y, scale, rotation, opacity]. */
const flowers = [[700, 96, 2.1, 18, 1], [742, 150, 1.2, 50, 0.8], [1210, 110, 1.8, -12, 1], [1176, 420, 1.3, 30, 0.85],
  [690, 470, 1.6, 42, 0.9], [1226, 560, 2.2, 10, 0.9], [34, 446, 1.4, 25, 0.75], [560, 58, 1.1, 5, 0.7]]
  .map(([x, y, scale, turn, opacity]) => `<g transform="translate(${x} ${y}) rotate(${turn}) scale(${scale})" opacity="${opacity}" fill="${honey}">
    <ellipse cy="-5.2" rx="3.5" ry="5" /><ellipse cx="5.2" rx="5" ry="3.5" /><ellipse cy="5.2" rx="3.5" ry="5" /><ellipse cx="-5.2" rx="5" ry="3.5" />
    <circle r="1.9" fill="${honeyDeep}" /></g>`).join('');

function buildCardSvg(spec) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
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

  ${mark}
  <rect x="152" y="65" width="${spec.eyebrowWidth}" height="38" rx="19" fill="#ffffff" fill-opacity="0.92" filter="url(#lift)" />
  <circle cx="174" cy="84" r="6" fill="${honey}" />
  ${text(190, 90, 16.5, 600, accent, spec.eyebrow)}
  ${text(70, spec.brandY, spec.brandSize, 800, ink, spec.brand, spec.brandExtra)}
  ${text(74, 294, 38, 700, ink, spec.headline1)}
  ${text(74, 344, spec.headline2Size, 600, accent, spec.headline2)}
  ${pill(74, 412, spec.pillWidth, spec.pills[0], accent)}
  ${pill(spec.col2X, 412, spec.pillWidth, spec.pills[1], honey)}
  ${pill(74, 470, spec.pillWidth, spec.pills[2], coral)}
  ${pill(spec.col2X, 470, spec.pillWidth, spec.pills[3], leaf)}
  ${text(74, 586, 17, 500, muted, 'github.com/Qiuyue-OS/Qiuyue')}
</svg>`;
}

const SPECS = [
  {
    outPath: outPathEn,
    eyebrowWidth: 370,
    eyebrow: 'Open Source · MIT · Desktop &amp; Docker',
    brand: 'Qiuyue OS',
    brandSize: 92,
    brandY: 206,
    brandExtra: 'letter-spacing="-2"',
    headline1: 'One mind across every app',
    headline2: 'With a life of their own',
    headline2Size: 32,
    pillWidth: 280,
    col2X: 370,
    pills: [
      'One mind across apps',
      'Autonomous daily life',
      'Riffs &amp; knows silence',
      'Any persona · Open Apps',
    ],
  },
  {
    outPath: outPathZh,
    eyebrowWidth: 340,
    eyebrow: '开源 · MIT 许可 · 桌面端 &amp; Docker',
    brand: '秋月 OS',
    brandSize: 88,
    brandY: 204,
    brandExtra: 'letter-spacing="-1"',
    headline1: '所有 App 里的同一个 TA',
    headline2: '过着属于自己的日子',
    headline2Size: 30,
    pillWidth: 244,
    col2X: 334,
    pills: [
      '跨 App 同一个 TA',
      '有自己的日常',
      '会接梗，也懂沉默',
      '人设由你写 · 开放应用',
    ],
  },
];

const fadeMask = `<svg xmlns="http://www.w3.org/2000/svg" width="${PORTRAIT_W}" height="${PORTRAIT_H}" viewBox="0 0 ${PORTRAIT_W} ${PORTRAIT_H}">
  <defs>
    <linearGradient id="fade" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="1" />
      <stop offset="0.91" stop-color="#ffffff" stop-opacity="1" />
      <stop offset="1" stop-color="#ffffff" stop-opacity="0" />
    </linearGradient>
  </defs>
  <rect width="${PORTRAIT_W}" height="${PORTRAIT_H}" fill="url(#fade)" />
</svg>`;

async function main() {
  // Keep mascot portrait (head, headphones, bow, shoulder bag and skirt) with a soft bottom alpha fade (~54px).
  const portrait = await sharp(mascotPath)
    .resize({ width: PORTRAIT_W })
    .extract({ left: 0, top: 0, width: PORTRAIT_W, height: PORTRAIT_H })
    .ensureAlpha()
    .composite([{ input: Buffer.from(fadeMask), blend: 'dest-in' }])
    .png()
    .toBuffer();

  for (const spec of SPECS) {
    const svg = buildCardSvg(spec);
    const png = await sharp(Buffer.from(svg))
      .composite([{ input: portrait, left: 766, top: 44 }])
      .png({ compressionLevel: 9 })
      .toBuffer();

    mkdirSync(dirname(spec.outPath), { recursive: true });
    writeFileSync(spec.outPath, png);
    const meta = await sharp(png).metadata();
    console.log(`Generated ${spec.outPath} (${meta.width}x${meta.height}, ${(png.byteLength / 1024).toFixed(1)} KiB)`);
  }
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
