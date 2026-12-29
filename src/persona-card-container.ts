import { crc32, inflateRawSync, inflateSync } from 'node:zlib';

export const MAX_CARD_BYTES = 10 * 1024 * 1024;
const MAX_TEXT = 2 * 1024 * 1024;
export const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const utf8 = new TextDecoder('utf-8', { fatal: true });

export function decodeCardBase64(text: string, limit = MAX_CARD_BYTES): Buffer {
  if (text.length > Math.ceil(limit / 3) * 4) throw new Error('Card exceeds the size limit.');
  // Buffer.from alone silently skips invalid bytes and ignores trailing data.
  const bytes = Buffer.from(text, 'base64');
  if (!bytes.length || bytes.toString('base64') !== text) throw new Error('Invalid base64 card data.');
  if (bytes.length > limit) throw new Error('Card exceeds the size limit.');
  return bytes;
}

function inflate(data: Buffer, limit: number, raw = false) {
  try {
    return (raw ? inflateRawSync : inflateSync)(data, { maxOutputLength: limit });
  } catch {
    throw new Error('Invalid compressed data or decompression limit exceeded.');
  }
}

function pngText(type: string, data: Buffer) {
  let compressed = type === 'zTXt';
  if (type === 'iTXt') {
    if (data[0] !== 0 && data[0] !== 1 || data[1] !== 0) throw new Error('Invalid PNG iTXt flags.');
    compressed = data[0] === 1;
    data = data.subarray(2);
    for (let i = 0; i < 2; i++) {
      const end = data.indexOf(0);
      if (end < 0) throw new Error('Invalid PNG iTXt header.');
      data = data.subarray(end + 1);
    }
  } else if (compressed) {
    if (data[0] !== 0) throw new Error('Invalid PNG compression method.');
    data = data.subarray(1);
  }
  const encoded = compressed ? inflate(data, MAX_TEXT) : data;
  if (encoded.length > MAX_TEXT) throw new Error('PNG text exceeds the size limit.');
  return decodeCardBase64(encoded.toString('latin1').trim(), MAX_TEXT);
}

// Keep only the raster for <img>. In particular never forward compressed metadata,
// embedded card data or animations to the browser's PNG decoder.
function readPng(bytes: Buffer, readCard: boolean) {
  if (!bytes.subarray(0, 8).equals(pngSignature)) throw new Error('Expected PNG image data.');
  const raster: Buffer[] = [pngSignature];
  const chunks = new Map<string, { type: string; data: Buffer }>();
  let offset = 8, count = 0, pixels = 0, imageData = false;
  while (offset + 12 <= bytes.length && ++count <= 8192) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 8 + length;
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) {
      throw new Error('Corrupt PNG chunk.');
    }
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, end);
    if (type === 'IHDR') {
      if (count !== 1 || length !== 13) throw new Error('Invalid PNG header.');
      pixels = data.readUInt32BE(0) * data.readUInt32BE(4);
    }
    if (!pixels) throw new Error('Missing or invalid PNG header.');
    if (type === 'IDAT' && length) imageData = true;
    if (['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(type)) raster.push(bytes.subarray(offset, end + 4));
    if (readCard && ['tEXt', 'zTXt', 'iTXt'].includes(type)) {
      const split = data.indexOf(0);
      if (split < 1 || split > 79) throw new Error('Invalid PNG text keyword.');
      const key = data.toString('latin1', 0, split).toLowerCase();
      if (key === 'ccv3' || key === 'chara') chunks.set(key, { type, data: data.subarray(split + 1) });
    }
    offset = end + 4;
    if (type === 'IEND') {
      if (length || offset !== bytes.length || !imageData) throw new Error('Invalid PNG ending.');
      // Inflate at most one chunk even if there are thousands of duplicates.
      const card = chunks.get('ccv3') ?? chunks.get('chara');
      if (readCard && !card) throw new Error('No ccv3 or chara data in PNG.');
      return {
        json: card && pngText(card.type, card.data),
        raster: pixels <= 16_000_000 ? Buffer.concat(raster) : undefined,
      };
    }
  }
  throw new Error('Incomplete or excessive PNG chunks.');
}

export function readPortraitPng(bytes: Buffer) {
  if (bytes.length > MAX_CARD_BYTES) throw new Error('Portrait exceeds the size limit.');
  const { raster } = readPng(bytes, false);
  if (!raster) throw new Error('Portrait exceeds 16 megapixels.');
  return raster;
}

const pngUrl = (raster?: Buffer) => raster && 'data:image/png;base64,' + raster.toString('base64');

type Entry = { data: Buffer; size: number; method: number; crc: number };

// A single-disk, non-Zip64 central directory. Validate even unused entries, but
// only ever decompress card.json and one selected image. Never resolve paths on disk.
function readArchive(bytes: Buffer) {
  const invalid = () => new Error('Invalid or unsupported CHARX archive.');
  let end = bytes.length - 22;
  while (end >= Math.max(0, bytes.length - 65557) && bytes.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < Math.max(0, bytes.length - 65557) || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length
    || bytes.readUInt32LE(end + 4) !== 0) throw invalid();
  const count = bytes.readUInt16LE(end + 10);
  const directory = bytes.readUInt32LE(end + 16);
  if (count > 512 || count !== bytes.readUInt16LE(end + 8) || directory + bytes.readUInt32LE(end + 12) !== end) throw invalid();
  const entries = new Map<string, Entry>();
  let at = directory, total = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || bytes.readUInt32LE(at) !== 0x02014b50) throw invalid();
    const flags = bytes.readUInt16LE(at + 8), method = bytes.readUInt16LE(at + 10);
    const crc = bytes.readUInt32LE(at + 16), packed = bytes.readUInt32LE(at + 20), size = bytes.readUInt32LE(at + 24);
    const length = bytes.readUInt16LE(at + 28), local = bytes.readUInt32LE(at + 42);
    const next = at + 46 + length + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
    if (next > end || !length || length > 1024 || bytes.readUInt16LE(at + 34) || (flags & ~0x80e)
      || (method !== 0 && method !== 8) || (method === 0 && packed !== size)
      || (bytes.readUInt32LE(at + 38) >>> 28) === 10) throw invalid();
    const rawName = bytes.subarray(at + 46, at + 46 + length);
    const name = utf8.decode(rawName);
    if (/[\\:\0]/.test(name) || name.replace(/\/$/, '').split('/').some(part => !part || part === '.' || part === '..')
      || entries.has(name)) throw new Error('Unsafe or duplicate CHARX path.');
    total += size;
    if (size > (name === 'card.json' ? MAX_TEXT : MAX_CARD_BYTES) || total > 32 * 1024 * 1024) {
      throw new Error('CHARX entry exceeds the size limit.');
    }
    if (local + 30 > directory || bytes.readUInt32LE(local) !== 0x04034b50
      || bytes.readUInt16LE(local + 6) !== flags || bytes.readUInt16LE(local + 8) !== method
      || bytes.readUInt16LE(local + 26) !== length || !bytes.subarray(local + 30, local + 30 + length).equals(rawName)) throw invalid();
    // With bit 3 set the sizes and CRC can be in a trailing data descriptor.
    if (!(flags & 8) && (bytes.readUInt32LE(local + 14) !== crc || bytes.readUInt32LE(local + 18) !== packed
      || bytes.readUInt32LE(local + 22) !== size)) throw invalid();
    const start = local + 30 + length + bytes.readUInt16LE(local + 28);
    if (start + packed > directory) throw invalid();
    entries.set(name, { data: bytes.subarray(start, start + packed), size, method, crc });
    at = next;
  }
  if (at !== end) throw invalid();
  return entries;
}

function extract({ data, size, method, crc }: Entry) {
  const result = method === 0 ? data : inflate(data, Math.max(1, size), true);
  if (result.length !== size || crc32(result) !== crc) throw new Error('Corrupt CHARX entry.');
  return result;
}

function avatar(entries: Map<string, Entry>, assets: unknown) {
  const icon = Array.isArray(assets) && assets.find(item => item?.type === 'icon' && item.name === 'main');
  const path = typeof icon?.uri === 'string' ? icon.uri.replace(/^embedd?ed:\/\//, '') : undefined;
  const key = path ?? [...entries.keys()].find(name => /^(?:assets\/icon\/(?:image\/)?)?main\.(?:png|jpe?g|webp)$/i.test(name));
  const entry = key && entries.get(key);
  if (!entry) return;
  const bytes = extract(entry);
  if (bytes.subarray(0, 8).equals(pngSignature)) return pngUrl(readPng(bytes, false).raster);
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'data:image/jpeg;base64,' + bytes.toString('base64');
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') {
    return 'data:image/webp;base64,' + bytes.toString('base64');
  }
}

export function readPersonaCard(bytes: Buffer) {
  if (bytes.length > MAX_CARD_BYTES) throw new Error('Card exceeds the 10 MiB upload limit.');
  let json = bytes, avatarDataUrl: string | undefined;
  let entries: Map<string, Entry> | undefined;
  if (bytes.subarray(0, 8).equals(pngSignature)) {
    const png = readPng(bytes, true);
    json = png.json!;
    avatarDataUrl = pngUrl(png.raster);
  } else if (bytes.toString('latin1', 0, 2) === 'PK') {
    entries = readArchive(bytes);
    const card = entries.get('card.json');
    if (!card) throw new Error('Missing card.json in CHARX archive.');
    json = extract(card);
  }
  if (json.length > MAX_TEXT) throw new Error('Card JSON exceeds the 2 MiB limit.');
  let card;
  try { card = JSON.parse(utf8.decode(json)); }
  catch { throw new Error('Expected a UTF-8 JSON card, PNG card or CHARX archive.'); }
  if (!card || typeof card !== 'object' || Array.isArray(card)) throw new Error('Invalid card JSON.');
  if (entries) avatarDataUrl = avatar(entries, card.data?.assets);
  return { card: card as Record<string, unknown>, avatarDataUrl };
}
