import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const svgPath = join(rootDir, 'src', 'webui', 'public', 'favicon.svg');
const outDir = join(rootDir, 'desktop', 'src-tauri', 'icons');

/** Build a valid Windows .ico container wrapping PNG-encoded frames (supported on Vista+). */
function buildIco(pngFrames) {
  const count = pngFrames.length;
  const headerSize = 6 + count * 16;
  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = icon
  header.writeUInt16LE(count, 4);

  let offset = headerSize;
  const chunks = [header];
  for (let i = 0; i < count; i++) {
    const { size, data } = pngFrames[i];
    const entryOffset = 6 + i * 16;
    header.writeUInt8(size >= 256 ? 0 : size, entryOffset);
    header.writeUInt8(size >= 256 ? 0 : size, entryOffset + 1);
    header.writeUInt8(0, entryOffset + 2); // color palette
    header.writeUInt8(0, entryOffset + 3); // reserved
    header.writeUInt16LE(1, entryOffset + 4); // color planes
    header.writeUInt16LE(32, entryOffset + 6); // bits per pixel
    header.writeUInt32LE(data.length, entryOffset + 8);
    header.writeUInt32LE(offset, entryOffset + 12);
    offset += data.length;
    chunks.push(data);
  }
  return Buffer.concat(chunks);
}

/** Build a valid macOS .icns container wrapping modern PNG icon chunks (ic07..ic10). */
function buildIcns(entries) {
  const blocks = entries.map(({ type, data }) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, 4, 'ascii');
    head.writeUInt32BE(8 + data.length, 4);
    return Buffer.concat([head, data]);
  });
  const body = Buffer.concat(blocks);
  const fileHead = Buffer.alloc(8);
  fileHead.write('icns', 0, 4, 'ascii');
  fileHead.writeUInt32BE(8 + body.length, 4);
  return Buffer.concat([fileHead, body]);
}

async function renderPng(svgBuffer, size) {
  return sharp(svgBuffer, { density: Math.max(144, Math.ceil((size / 64) * 72 * 2)) })
    .resize(size, size)
    .png({ compressionLevel: 9 })
    .toBuffer();
}

mkdirSync(outDir, { recursive: true });
const svg = readFileSync(svgPath);

const sizes = [16, 32, 48, 64, 128, 256, 512];
const pngBySize = new Map();
for (const size of sizes) {
  pngBySize.set(size, await renderPng(svg, size));
}

writeFileSync(join(outDir, '32x32.png'), pngBySize.get(32));
writeFileSync(join(outDir, '128x128.png'), pngBySize.get(128));
writeFileSync(join(outDir, '128x128@2x.png'), pngBySize.get(256));
writeFileSync(join(outDir, 'icon.png'), pngBySize.get(512));

const ico = buildIco([16, 32, 48, 64, 128, 256].map(size => ({ size, data: pngBySize.get(size) })));
writeFileSync(join(outDir, 'icon.ico'), ico);

const icns = buildIcns([
  { type: 'ic07', data: pngBySize.get(128) },
  { type: 'ic08', data: pngBySize.get(256) },
  { type: 'ic09', data: pngBySize.get(512) },
]);
writeFileSync(join(outDir, 'icon.icns'), icns);

console.log(`Generated desktop icons in ${outDir}`);
