import { crc32, deflateSync } from 'node:zlib';
import { pngSignature } from './persona-card-container.js';
import { importPersonaCard, type PersonaPack } from './persona-card.js';

function chunk(type: string, data: Buffer = Buffer.alloc(0)) {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length);
  result.write(type, 4);
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

// A crescent and four-petalled osmanthus blossoms. The artwork is independent
// of the profile, so a private photo can never become the exported cover.
function cover() {
  const size = 640, stride = 1 + size * 3;
  const paper = 0xfbf8f3, ink = 0xb44d19, gold = 0xf7b23f;
  const pixels = Buffer.alloc(stride * size);
  const circle = (cx: number, cy: number, r: number, color: number) => {
    for (let y = cy - r; y <= cy + r; y++) {
      const half = Math.floor(Math.sqrt(r * r - (y - cy) ** 2));
      for (let x = cx - half; x <= cx + half; x++) pixels.writeUIntBE(color, y * stride + 1 + x * 3, 3);
    }
  };
  const flower = (x: number, y: number, r: number) => {
    for (const dx of [-r, r]) for (const dy of [-r, r]) circle(x + dx, y + dy, r, gold);
    circle(x, y, Math.ceil(r * 0.6), ink);
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const edge = Math.min(x, y, size - 1 - x, size - 1 - y);
      const color = edge >= 23 && edge < 28 ? ink : edge === 37 || edge === 38 ? gold : paper;
      pixels.writeUIntBE(color, y * stride + 1 + x * 3, 3);
    }
  }
  circle(309, 326, 181, ink);
  circle(366, 275, 162, paper);
  flower(377, 243, 24);
  flower(441, 332, 13);
  flower(304, 329, 9);
  flower(65, 65, 7);
  flower(574, 574, 7);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([pngSignature, chunk('IHDR', header), chunk('IDAT', deflateSync(pixels))]);
}

let artwork: Buffer | undefined;

/** Encode the same validated native pack as the JSON download. Check that
 * the importer will never silently rewrite an adopted persona. */
export function personaCardPng(pack: PersonaPack) {
  const preview = importPersonaCard(JSON.stringify(pack));
  // Stock persona files begin with an operator-only editing comment.
  if (preview.strippedFields.some(key => key !== 'comments') || preview.name !== pack.name
    || preview.creatorNotes !== pack.creatorNotes || JSON.stringify(preview.tags) !== JSON.stringify(pack.tags)) {
    throw new Error('Remove markup, macros or extra metadata whitespace before exporting a PNG card.');
  }
  const data = Buffer.from(JSON.stringify({ ...pack, persona: preview.persona })).toString('base64');
  return Buffer.concat([artwork ??= cover(), chunk('tEXt', Buffer.from('chara\0' + data)), chunk('IEND')]);
}
