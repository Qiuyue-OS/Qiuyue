import sharp from 'sharp';
import { decodeCardBase64, readPortraitPng } from '../persona-card-container.js';

const prefix = 'data:image/png;base64,';

// Use the same bounded decoder as gallery previews. A valid chunk CRC alone
// does not prove a complete pixel stream. Re-encoding drops all metadata.
async function portrait(bytes: Buffer) {
  try {
    const png = await sharp(bytes, { limitInputPixels: 16_000_000, failOn: 'warning' })
      .rotate().resize(1024, 1024, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    return readPortraitPng(png);
  } catch { throw new Error('Invalid or oversized portrait.'); }
}

/** CHARX can also embed JPEG or WebP. Normalize the preview before it leaves the server. */
export async function portraitPreview(url: string) {
  const bytes = decodeCardBase64(url.slice(url.indexOf(',') + 1));
  return prefix + (await portrait(bytes)).toString('base64');
}

export async function decodePortrait(value: unknown) {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string' || !value.startsWith(prefix)) throw new Error('Expected a PNG portrait or null.');
  return portrait(readPortraitPng(decodeCardBase64(value.slice(prefix.length))));
}
