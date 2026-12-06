import sharp, { type Metadata } from 'sharp';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, ImageContent, Model, TextContent } from '@earendil-works/pi-ai';

export interface ResolvedImageLimits {
  maxWidth: number;
  maxHeight: number;
  maxBytes: number;
  jpegQuality: number;
}

const DEFAULT_MAX_WIDTH = 2000;
const DEFAULT_MAX_HEIGHT = 2000;
/** ~3.5 MB raw stays under ~4.67 MB base64, safely below Anthropic's 5 MB base64 image limit. */
const DEFAULT_MAX_BYTES = 3_500_000;
/** Keep total inline base64 images per model request comfortably below common 4-5 MB gateway/proxy HTTP body limits. */
export const DEFAULT_MAX_REQUEST_IMAGE_BYTES = 2_800_000;
const DEFAULT_JPEG_QUALITY = 80;
const PASS_THROUGH_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

function normalizeMime(mimeType: string): string {
  const clean = mimeType.split(';', 1)[0]!.trim().toLowerCase();
  return clean === 'image/jpg' ? 'image/jpeg' : clean || 'image/jpeg';
}

export function resolveImageResizeOptions(
  model?: Pick<Model<Api>, 'inputLimits'>,
  override?: Partial<ResolvedImageLimits>,
): ResolvedImageLimits {
  const resize = model?.inputLimits?.images?.resize;
  const clampMax = (base: number, a?: number, b?: number) => {
    let out = base;
    if (a && a > 0) out = Math.min(out, a);
    if (b && b > 0) out = Math.min(out, b);
    return out;
  };
  const baseQuality = resize?.jpegQuality && resize.jpegQuality >= 20 && resize.jpegQuality <= 100
    ? resize.jpegQuality
    : DEFAULT_JPEG_QUALITY;
  const jpegQuality = override?.jpegQuality && override.jpegQuality >= 20 && override.jpegQuality <= 100
    ? Math.min(baseQuality, override.jpegQuality)
    : baseQuality;
  return {
    maxWidth: clampMax(DEFAULT_MAX_WIDTH, resize?.maxWidth, override?.maxWidth),
    maxHeight: clampMax(DEFAULT_MAX_HEIGHT, resize?.maxHeight, override?.maxHeight),
    maxBytes: clampMax(DEFAULT_MAX_BYTES, resize?.maxBytes, override?.maxBytes),
    jpegQuality,
  };
}

export interface PreparedImage {
  data: Buffer;
  mimeType: string;
  resized: boolean;
}

export interface AnimationSamplePlan {
  indices: number[];
  cols: number;
  rows: number;
}

/** Choose evenly spaced frame indices (always including first and last) and a compact contact-sheet grid. */
export function sampleAnimationFrames(pages: number): AnimationSamplePlan {
  const total = Math.max(1, Math.floor(pages));
  if (total <= 1) return { indices: [0], cols: 1, rows: 1 };
  if (total === 2) return { indices: [0, 1], cols: 2, rows: 1 };
  if (total === 3) return { indices: [0, 1, 2], cols: 3, rows: 1 };
  const count = total >= 7 ? 6 : 4;
  const cols = count === 6 ? 3 : 2;
  const rows = 2;
  const indices = Array.from({ length: count }, (_, i) => Math.round((i * (total - 1)) / (count - 1)));
  return { indices, cols, rows };
}

function buildContactSheetSvg(
  canvasW: number,
  canvasH: number,
  headerH: number,
  formatLabel: string,
  totalPages: number,
  tileW: number,
  tileH: number,
  tiles: readonly { left: number; top: number }[],
): Buffer {
  const count = tiles.length;
  const parts: string[] = [
    `<svg width="${canvasW}" height="${canvasH}" viewBox="0 0 ${canvasW} ${canvasH}" xmlns="http://www.w3.org/2000/svg">`,
  ];
  if (headerH > 0) {
    const title = canvasW >= 280
      ? `ANIMATED ${formatLabel} · ${count}/${totalPages} frames (1→${count})`
      : `ANIMATED ${formatLabel} (${count}/${totalPages})`;
    const fontSize = Math.max(10, Math.min(14, Math.round(headerH * 0.54)));
    const baseline = Math.round(headerH * 0.68);
    parts.push(
      `<rect x="0" y="0" width="${canvasW}" height="${headerH}" fill="#1c1e24"/>`,
      `<text x="8" y="${baseline}" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="${fontSize}" font-weight="700" fill="#f3f4f6">${title}</text>`,
    );
  }
  for (let i = 0; i < count; i++) {
    const { left, top } = tiles[i]!;
    parts.push(
      `<rect x="${left}" y="${top}" width="${tileW}" height="${tileH}" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="1"/>`,
    );
    if (tileW >= 28 && tileH >= 24) {
      const label = tileW >= 72 ? `${i + 1}/${count}` : `${i + 1}`;
      const fontSize = Math.max(10, Math.min(16, Math.round(Math.min(tileW, tileH) * 0.16)));
      const pillH = Math.min(tileH - 4, Math.round(fontSize * 1.45));
      const pillW = Math.min(tileW - 4, Math.max(pillH, Math.round(label.length * fontSize * 0.68 + 10)));
      const margin = Math.max(2, Math.min(6, Math.round(Math.min(tileW, tileH) * 0.04)));
      const rx = Math.max(3, Math.round(pillH * 0.25));
      const cx = (left + margin + pillW / 2).toFixed(1);
      const cy = (top + margin + pillH * 0.72).toFixed(1);
      parts.push(
        `<rect x="${left + margin}" y="${top + margin}" width="${pillW}" height="${pillH}" rx="${rx}" fill="rgba(0,0,0,0.72)"/>`,
        `<text x="${cx}" y="${cy}" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="${fontSize}" font-weight="700" fill="#ffffff" text-anchor="middle">${label}</text>`,
      );
    }
  }
  parts.push('</svg>');
  return Buffer.from(parts.join(''), 'utf8');
}

async function renderAnimatedContactSheet(
  data: Buffer,
  meta: Metadata,
  mime: string,
  limits: ResolvedImageLimits,
  scales: readonly number[],
  qualities: readonly number[],
): Promise<Buffer | undefined> {
  const pages = meta.pages ?? 1;
  const frameW = meta.width ?? 0;
  const frameH = meta.pageHeight ?? (meta.height && pages > 1 ? Math.floor(meta.height / pages) : meta.height ?? 0);
  if (pages <= 1 || frameW <= 0 || frameH <= 0) return;

  const { indices, cols, rows } = sampleAnimationFrames(pages);
  const formatLabel = meta.format === 'webp' || mime === 'image/webp'
    ? 'WEBP'
    : meta.format === 'gif' || mime === 'image/gif'
      ? 'GIF'
      : 'ANIM';

  let best: Buffer | undefined;
  for (const scale of scales) {
    const maxW = Math.max(64, Math.round(limits.maxWidth * scale));
    const maxH = Math.max(64, Math.round(limits.maxHeight * scale));
    const gap = Math.max(2, Math.min(6, Math.round(Math.min(maxW / cols, maxH / rows) * 0.015)));
    const candidateHeaderH = maxW >= 180 && maxH >= 120 ? Math.max(20, Math.min(28, Math.round(maxH * 0.035))) : 0;
    const availTileW = Math.max(1, Math.floor((maxW - gap * (cols + 1)) / cols));
    const availTileH = Math.max(1, Math.floor((maxH - candidateHeaderH - gap * (rows + 1)) / rows));
    const tileScale = Math.min(1, availTileW / frameW, availTileH / frameH);
    const tileW = Math.max(1, Math.min(availTileW, Math.round(frameW * tileScale)));
    const tileH = Math.max(1, Math.min(availTileH, Math.round(frameH * tileScale)));
    const canvasW = cols * tileW + (cols + 1) * gap;
    const headerH = canvasW >= 180 && candidateHeaderH > 0 ? candidateHeaderH : 0;
    const canvasH = headerH + rows * tileH + (rows + 1) * gap;

    const tiles = await Promise.all(
      indices.map(async (page, slot) => {
        const frame = await sharp(data, { page, pages: 1, limitInputPixels: 80_000_000, failOn: 'none' })
          .flatten({ background: '#ffffff' })
          .resize({ width: tileW, height: tileH, fit: 'contain', background: '#ffffff' })
          .png()
          .toBuffer();
        const col = slot % cols;
        const row = Math.floor(slot / cols);
        return {
          input: frame,
          left: gap + col * (tileW + gap),
          top: headerH + gap + row * (tileH + gap),
        };
      }),
    );

    const overlay = buildContactSheetSvg(canvasW, canvasH, headerH, formatLabel, pages, tileW, tileH, tiles);
    const composited = await sharp({
      create: { width: canvasW, height: canvasH, channels: 4, background: { r: 28, g: 30, b: 36, alpha: 1 } },
    })
      .composite([...tiles, { input: overlay, top: 0, left: 0 }])
      .png()
      .toBuffer();

    for (const quality of qualities) {
      const candidate = await sharp(composited).flatten({ background: '#1c1e24' }).jpeg({ quality, mozjpeg: true }).toBuffer();
      if (!best || candidate.byteLength < best.byteLength) best = candidate;
      if (candidate.byteLength <= limits.maxBytes) return candidate;
    }
  }
  return best;
}

/**
 * Prepare an image for multimodal LLM input, respecting `model.inputLimits.images.resize`
 * and provider size/dimension caps deterministically.
 * - Already-compliant static PNG/JPEG/WebP images pass through untouched.
 * - Animated GIF/WebP images are rendered as a multi-frame contact-sheet grid with frame index markers
 *   so the model sees the motion sequence while original bytes remain untouched.
 * - Oversized images are resized and compressed deterministically until within `maxBytes`.
 * - Undecodable inputs (e.g. synthetic test buffers) pass through without throwing.
 */
export async function prepareModelImage(
  input: Buffer | Uint8Array,
  mimeType: string,
  model?: Pick<Model<Api>, 'inputLimits'>,
  override?: Partial<ResolvedImageLimits>,
): Promise<PreparedImage> {
  const data = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const mime = normalizeMime(mimeType);
  const limits = resolveImageResizeOptions(model, override);

  let meta: Metadata;
  try {
    meta = await sharp(data, { animated: true, failOn: 'none' }).metadata();
  } catch {
    return { data, mimeType: mime, resized: false };
  }

  const width = meta.width ?? 0;
  const height = meta.pageHeight ?? meta.height ?? 0;
  const animated = (meta.pages ?? 1) > 1;
  const hasOrientation = (meta.orientation ?? 1) > 1;

  if (
    !animated &&
    !hasOrientation &&
    PASS_THROUGH_MIMES.has(mime) &&
    width > 0 &&
    height > 0 &&
    width <= limits.maxWidth &&
    height <= limits.maxHeight &&
    data.byteLength <= limits.maxBytes
  ) {
    return { data, mimeType: mime, resized: false };
  }

  const qualities = [...new Set([limits.jpegQuality, 70, 55, 40])].filter(q => q <= limits.jpegQuality);
  const scales = [1, 0.75, 0.5, 0.35, 0.25];

  if (animated) {
    try {
      const sheet = await renderAnimatedContactSheet(data, meta, mime, limits, scales, qualities);
      if (sheet) return { data: sheet, mimeType: 'image/jpeg', resized: true };
    } catch {
      // Fall back to static frame 0 if a malformed animation fails multi-frame extraction.
    }
  }

  const render = async (maxW: number, maxH: number, format: 'png' | 'jpeg', quality: number) => {
    let pipeline = sharp(data, { pages: 1, failOn: 'none' })
      .rotate()
      .resize({ width: Math.max(64, Math.round(maxW)), height: Math.max(64, Math.round(maxH)), fit: 'inside', withoutEnlargement: true });
    if (format === 'png') {
      pipeline = pipeline.png({ compressionLevel: 9 });
    } else {
      pipeline = pipeline.flatten({ background: '#ffffff' }).jpeg({ quality, mozjpeg: true });
    }
    return pipeline.toBuffer();
  };

  try {
    // Keep PNG when input is PNG with alpha and fits comfortably within maxBytes.
    if (mime === 'image/png' && meta.hasAlpha) {
      const png = await render(limits.maxWidth, limits.maxHeight, 'png', limits.jpegQuality);
      if (png.byteLength <= limits.maxBytes) return { data: png, mimeType: 'image/png', resized: true };
    }

    let best: Buffer | undefined;
    for (const scale of scales) {
      const w = limits.maxWidth * scale;
      const h = limits.maxHeight * scale;
      for (const quality of qualities) {
        const candidate = await render(w, h, 'jpeg', quality);
        if (!best || candidate.byteLength < best.byteLength) best = candidate;
        if (candidate.byteLength <= limits.maxBytes) {
          return { data: candidate, mimeType: 'image/jpeg', resized: true };
        }
      }
    }
    return best ? { data: best, mimeType: 'image/jpeg', resized: true } : { data, mimeType: mime, resized: false };
  } catch {
    return { data, mimeType: mime, resized: false };
  }
}

/** Normalize any image content blocks returned by a tool call for the active model. */
export async function normalizeImageBlocks(
  content: (TextContent | ImageContent)[],
  model?: Pick<Model<Api>, 'inputLimits'>,
): Promise<{ content: (TextContent | ImageContent)[]; changed: boolean }> {
  if (!content.some(block => block.type === 'image')) return { content, changed: false };
  let changed = false;
  const next = await Promise.all(
    content.map(async block => {
      if (block.type !== 'image') return block;
      const raw = Buffer.from(block.data, 'base64');
      const prepared = await prepareModelImage(raw, block.mimeType, model);
      if (!prepared.resized && prepared.mimeType === block.mimeType) return block;
      changed = true;
      return { type: 'image' as const, data: prepared.data.toString('base64'), mimeType: prepared.mimeType };
    }),
  );
  return { content: next, changed };
}

/**
 * Keep total inline base64 images across a model request (single batch, steered observations, and tool results)
 * within `maxTotalBase64Bytes`. Images below their water-filled fair share stay untouched; larger ones are
 * recompressed to fit without mutating existing message objects.
 */
export async function fitRequestImages(
  messages: AgentMessage[],
  maxTotalBase64Bytes = DEFAULT_MAX_REQUEST_IMAGE_BYTES,
  model?: Pick<Model<Api>, 'inputLimits'>,
  signal?: AbortSignal,
): Promise<{ messages: AgentMessage[]; changed: boolean; beforeBytes: number; afterBytes: number; resized: number }> {
  const slots: { msgIndex: number; blockIndex: number; block: ImageContent; b64Len: number }[] = [];
  let beforeBytes = 0;
  for (let msgIndex = 0; msgIndex < messages.length; msgIndex++) {
    const content = messages[msgIndex]!.content;
    if (!Array.isArray(content)) continue;
    for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
      const block = content[blockIndex]!;
      if (block.type !== 'image') continue;
      const b64Len = block.data.length;
      beforeBytes += b64Len;
      slots.push({ msgIndex, blockIndex, block, b64Len });
    }
  }
  if (!slots.length || beforeBytes <= maxTotalBase64Bytes) {
    return { messages, changed: false, beforeBytes, afterBytes: beforeBytes, resized: 0 };
  }

  // Water-fill budget allocation: keep small images (stickers/faces) untouched and split remaining budget among large ones.
  const sorted = [...slots].sort((a, b) => a.b64Len - b.b64Len);
  let remaining = maxTotalBase64Bytes;
  let left = sorted.length;
  let perLargeBase64 = Math.floor(remaining / left);
  const toCompress = new Set<typeof slots[number]>();
  for (let i = 0; i < sorted.length; i++) {
    const item = sorted[i]!;
    const fair = Math.floor(remaining / left);
    if (item.b64Len <= fair) {
      remaining -= item.b64Len;
      left--;
    } else {
      perLargeBase64 = Math.max(24_000, fair);
      for (let j = i; j < sorted.length; j++) toCompress.add(sorted[j]!);
      break;
    }
  }

  const targetRawBytes = Math.max(16_000, Math.floor(perLargeBase64 * 0.75) - 1024);
  const dimCap = targetRawBytes <= 100_000 ? 768 : targetRawBytes <= 250_000 ? 1024 : targetRawBytes <= 600_000 ? 1280 : DEFAULT_MAX_WIDTH;
  const overrides: Partial<ResolvedImageLimits> = { maxWidth: dimCap, maxHeight: dimCap, maxBytes: targetRawBytes };

  const replacements = new Map<number, Map<number, ImageContent>>();
  let afterBytes = beforeBytes;
  let resized = 0;
  for (const slot of toCompress) {
    signal?.throwIfAborted();
    const raw = Buffer.from(slot.block.data, 'base64');
    const prepared = await prepareModelImage(raw, slot.block.mimeType, model, overrides);
    const nextB64 = prepared.data.toString('base64');
    if (nextB64.length >= slot.b64Len) continue;
    afterBytes -= slot.b64Len - nextB64.length;
    resized++;
    let byBlock = replacements.get(slot.msgIndex);
    if (!byBlock) replacements.set(slot.msgIndex, byBlock = new Map());
    byBlock.set(slot.blockIndex, { type: 'image', data: nextB64, mimeType: prepared.mimeType });
  }

  if (!resized) return { messages, changed: false, beforeBytes, afterBytes: beforeBytes, resized: 0 };
  const nextMessages = messages.map((message, msgIndex) => {
    const byBlock = replacements.get(msgIndex);
    if (!byBlock || !Array.isArray(message.content)) return message;
    return {
      ...message,
      content: message.content.map((block, blockIndex) => byBlock.get(blockIndex) ?? block),
    } as AgentMessage;
  });
  return { messages: nextMessages, changed: true, beforeBytes, afterBytes, resized };
}
