import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mascotPath = join(rootDir, 'docs', 'assets', 'qiuyue-mascot.png');
const outPath = join(rootDir, 'docs', 'assets', 'social-preview.png');

const WIDTH = 1280;
const HEIGHT = 640;

if (!existsSync(mascotPath)) {
  throw new Error(`Mascot image not found: ${mascotPath}`);
}

// Build circular radial ticks around the mascot's lunar orbit to echo hero-dark.svg.
function buildOrbitTicks(cx, cy, radius) {
  const ticks = [];
  for (let deg = 0; deg < 360; deg += 6) {
    const rad = (deg * Math.PI) / 180;
    const major = deg % 30 === 0;
    const len = major ? 12 : 5;
    const x1 = (cx + Math.cos(rad) * radius).toFixed(2);
    const y1 = (cy + Math.sin(rad) * radius).toFixed(2);
    const x2 = (cx + Math.cos(rad) * (radius + len)).toFixed(2);
    const y2 = (cy + Math.sin(rad) * (radius + len)).toFixed(2);
    ticks.push(
      `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#89aa96" stroke-width="${major ? 1.4 : 1}" opacity="${major ? 0.42 : 0.2}" />`,
    );
  }
  return ticks.join('\n');
}

const backgroundSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#111f1a" />
      <stop offset="55%" stop-color="#172a24" />
      <stop offset="100%" stop-color="#1b352c" />
    </linearGradient>
    <pattern id="dots" patternUnits="userSpaceOnUse" width="22" height="22">
      <circle cx="11" cy="11" r="1.05" fill="#aac9b4" opacity="0.16" />
    </pattern>
    <linearGradient id="dotMaskGrad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#000000" />
      <stop offset="38%" stop-color="#000000" />
      <stop offset="72%" stop-color="#ffffff" />
      <stop offset="100%" stop-color="#ffffff" />
    </linearGradient>
    <mask id="dotMask">
      <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#dotMaskGrad)" />
    </mask>
    <radialGradient id="lunarAura" cx="50%" cy="46%" r="52%">
      <stop offset="0%" stop-color="#f6e9bd" stop-opacity="0.34" />
      <stop offset="34%" stop-color="#d8b96f" stop-opacity="0.19" />
      <stop offset="68%" stop-color="#315f4b" stop-opacity="0.18" />
      <stop offset="100%" stop-color="#172a24" stop-opacity="0" />
    </radialGradient>
    <radialGradient id="topGlow" cx="18%" cy="10%" r="48%">
      <stop offset="0%" stop-color="#315f4b" stop-opacity="0.30" />
      <stop offset="100%" stop-color="#111f1a" stop-opacity="0" />
    </radialGradient>
    <linearGradient id="accentRule" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#e9cd84" stop-opacity="0.95" />
      <stop offset="55%" stop-color="#89aa96" stop-opacity="0.45" />
      <stop offset="100%" stop-color="#89aa96" stop-opacity="0" />
    </linearGradient>
    <linearGradient id="streamCurve" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#89aa96" stop-opacity="0.15" />
      <stop offset="65%" stop-color="#89aa96" stop-opacity="0.48" />
      <stop offset="100%" stop-color="#e9cd84" stop-opacity="0.85" />
    </linearGradient>
    <radialGradient id="moonOrb" cx="35%" cy="30%" r="70%">
      <stop offset="0%" stop-color="#fffdf3" />
      <stop offset="48%" stop-color="#f6e9bd" />
      <stop offset="82%" stop-color="#e9cd84" />
      <stop offset="100%" stop-color="#bf8a3c" />
    </radialGradient>
  </defs>

  <!-- Base canvas -->
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#bg)" />
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#topGlow)" />
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#dots)" mask="url(#dotMask)" />

  <!-- Lunar backdrop & orbital rings behind mascot -->
  <circle cx="1010" cy="310" r="340" fill="url(#lunarAura)" />
  <circle cx="1010" cy="310" r="145" fill="none" stroke="#e9cd84" stroke-opacity="0.24" stroke-width="1.2" />
  <circle cx="1010" cy="310" r="208" fill="none" stroke="#89aa96" stroke-opacity="0.28" stroke-width="1.2" stroke-dasharray="3 7" />
  <circle cx="1010" cy="310" r="265" fill="none" stroke="#89aa96" stroke-opacity="0.2" stroke-width="1" />
  <circle cx="1010" cy="310" r="335" fill="none" stroke="#89aa96" stroke-opacity="0.12" stroke-width="1" />
  ${buildOrbitTicks(1010, 310, 208)}

  <!-- Subtle converging attention streams -->
  <path d="M 730 140 C 830 165, 895 235, 975 290" fill="none" stroke="url(#streamCurve)" stroke-width="1.6" />
  <path d="M 740 315 C 835 315, 895 312, 975 310" fill="none" stroke="url(#streamCurve)" stroke-width="1.8" />
  <path d="M 730 485 C 830 460, 895 390, 975 335" fill="none" stroke="url(#streamCurve)" stroke-width="1.6" />

  <!-- Small decorative crescent badge top-right -->
  <circle cx="1192" cy="86" r="14" fill="url(#moonOrb)" opacity="0.92" />
  <circle cx="1198" cy="81" r="11" fill="#182d26" />
</svg>`;

const foregroundSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <defs>
    <linearGradient id="bottomFade" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#13231e" stop-opacity="0" />
      <stop offset="72%" stop-color="#13231e" stop-opacity="0.55" />
      <stop offset="100%" stop-color="#111f1a" stop-opacity="0.96" />
    </linearGradient>
    <linearGradient id="accentRule2" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#e9cd84" stop-opacity="0.95" />
      <stop offset="55%" stop-color="#89aa96" stop-opacity="0.45" />
      <stop offset="100%" stop-color="#89aa96" stop-opacity="0" />
    </linearGradient>
    <radialGradient id="badgeMoon" cx="35%" cy="30%" r="70%">
      <stop offset="0%" stop-color="#fffdf3" />
      <stop offset="60%" stop-color="#f6e9bd" />
      <stop offset="100%" stop-color="#c99642" />
    </radialGradient>
  </defs>

  <!-- Soft full-width bottom fade so the mascot blends smoothly into the bottom frame -->
  <rect x="0" y="510" width="${WIDTH}" height="130" fill="url(#bottomFade)" />

  <!-- Outer subtle frame (above bottom vignette so corners stay crisp) -->
  <rect x="20" y="20" width="${WIDTH - 40}" height="${HEIGHT - 40}" rx="20" fill="none" stroke="#89aa96" stroke-opacity="0.22" stroke-width="1.2" />

  <!-- Eyebrow pill -->
  <rect x="74" y="68" width="336" height="36" rx="18" fill="#213d33" fill-opacity="0.88" stroke="#53856e" stroke-opacity="0.65" stroke-width="1.2" />
  <circle cx="96" cy="86" r="5" fill="url(#badgeMoon)" />
  <text x="112" y="92" fill="#d9eadf" font-family="HarmonyOS Sans SC, DejaVu Sans, sans-serif" font-size="14" font-weight="600" letter-spacing="1.6">LOCAL-FIRST · MIT OPEN SOURCE</text>

  <!-- Brand title lockup -->
  <text x="72" y="186" fill="#f6f4ee" font-family="HarmonyOS Sans SC, DejaVu Sans, sans-serif" font-size="74" font-weight="700" letter-spacing="-1.2">Qiuyue OS</text>
  <line x1="454" y1="138" x2="454" y2="188" stroke="#e9cd84" stroke-opacity="0.55" stroke-width="2" />
  <text x="476" y="182" fill="#e9cd84" font-family="HarmonyOS Sans SC, WenQuanYi Zen Hei, sans-serif" font-size="40" font-weight="600">秋月 OS</text>

  <!-- Bilingual positioning subtitle -->
  <text x="76" y="246" fill="#e4eee8" font-family="HarmonyOS Sans SC, DejaVu Sans, sans-serif" font-size="29" font-weight="500">A Digital Life Operating System</text>
  <text x="76" y="290" fill="#a8c9b6" font-family="HarmonyOS Sans SC, WenQuanYi Zen Hei, sans-serif" font-size="22" font-weight="400">跨平台单一注意力  ·  群聊克制沉默  ·  外部证据记忆</text>

  <!-- Gold hairline divider -->
  <rect x="76" y="322" width="560" height="2" rx="1" fill="url(#accentRule2)" />

  <!-- 2x2 capability highlight cards -->
  <g font-family="HarmonyOS Sans SC, WenQuanYi Zen Hei, DejaVu Sans, sans-serif">
    <!-- Card 1 -->
    <rect x="76" y="354" width="318" height="74" rx="14" fill="#1d352d" fill-opacity="0.74" stroke="#89aa96" stroke-opacity="0.30" stroke-width="1.2" />
    <rect x="86" y="370" width="3.5" height="42" rx="1.75" fill="#e9cd84" />
    <text x="104" y="385" fill="#f6f4ee" font-size="18" font-weight="600">Single Attention Stream</text>
    <text x="104" y="411" fill="#b8d4c4" font-size="14.5">跨平台统一主体 · 适时主动沉默</text>

    <!-- Card 2 -->
    <rect x="410" y="354" width="318" height="74" rx="14" fill="#1d352d" fill-opacity="0.74" stroke="#89aa96" stroke-opacity="0.30" stroke-width="1.2" />
    <rect x="420" y="370" width="3.5" height="42" rx="1.75" fill="#e9cd84" />
    <text x="438" y="385" fill="#f6f4ee" font-size="18" font-weight="600">Evidence-Backed Memory</text>
    <text x="438" y="411" fill="#b8d4c4" font-size="14.5">外部证据溯源 · 级联彻底遗忘</text>

    <!-- Card 3 -->
    <rect x="76" y="444" width="318" height="74" rx="14" fill="#1d352d" fill-opacity="0.74" stroke="#89aa96" stroke-opacity="0.30" stroke-width="1.2" />
    <rect x="86" y="460" width="3.5" height="42" rx="1.75" fill="#89aa96" />
    <text x="104" y="475" fill="#f6f4ee" font-size="18" font-weight="600">Thought X-Ray &amp; Chronicle</text>
    <text x="104" y="501" fill="#b8d4c4" font-size="14.5">思考透视窗 · 她的一天编年史</text>

    <!-- Card 4 -->
    <rect x="410" y="444" width="318" height="74" rx="14" fill="#1d352d" fill-opacity="0.74" stroke="#89aa96" stroke-opacity="0.30" stroke-width="1.2" />
    <rect x="420" y="460" width="3.5" height="42" rx="1.75" fill="#89aa96" />
    <text x="438" y="475" fill="#f6f4ee" font-size="18" font-weight="600">Desktop &amp; 11 Official Apps</text>
    <text x="438" y="501" fill="#b8d4c4" font-size="14.5">Win / macOS / Linux · Ollama &amp; MCP</text>
  </g>

  <!-- Footer bar -->
  <text x="76" y="576" fill="#aac9b6" font-family="FiraCode Nerd Font, DejaVu Sans Mono, monospace" font-size="16" font-weight="500">github.com/dixiatielu/Qiuyue</text>
  <circle cx="386" cy="570" r="2.5" fill="#e9cd84" opacity="0.82" />
  <text x="402" y="576" fill="#9ab8a6" font-family="HarmonyOS Sans SC, DejaVu Sans, sans-serif" font-size="15">SQLite · App SDK v3 · Social Benchmark</text>
</svg>`;

async function main() {
  // Prepare mascot portrait: preserve full head, headphones, bow, shoulder bag and upper skirt.
  const mascotResized = await sharp(mascotPath)
    .resize({ width: 455, fit: 'inside' })
    .extract({ left: 0, top: 0, width: 455, height: 604 })
    .png()
    .toBuffer();

  const bgPng = await sharp(Buffer.from(backgroundSvg)).png().toBuffer();
  const fgPng = await sharp(Buffer.from(foregroundSvg)).png().toBuffer();

  const finalPng = await sharp(bgPng)
    .composite([
      { input: mascotResized, left: 792, top: 36 },
      { input: fgPng, left: 0, top: 0 },
    ])
    .png({ compressionLevel: 9, palette: false })
    .toBuffer();

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, finalPng);
  const meta = await sharp(finalPng).metadata();
  console.log(`Generated ${outPath} (${meta.width}x${meta.height}, ${(finalPng.byteLength / 1024).toFixed(1)} KiB)`);
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
