import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { prepareModelImage, sampleAnimationFrames } from '../../src/image.js';

/** Build an animated GIF or WebP whose frames each have a distinct solid RGB color. */
async function animatedColors(format: 'gif' | 'webp', width: number, height: number, colors: readonly [number, number, number][]): Promise<Buffer> {
  const buf = Buffer.alloc(width * height * colors.length * 4);
  for (let p = 0; p < colors.length; p++) {
    const [r, g, b] = colors[p]!;
    for (let i = 0; i < width * height; i++) {
      const off = (p * width * height + i) * 4;
      buf[off] = r; buf[off + 1] = g; buf[off + 2] = b; buf[off + 3] = 255;
    }
  }
  const base = sharp(buf, { raw: { width, height: height * colors.length, channels: 4, pageHeight: height } });
  return format === 'gif' ? base.gif().toBuffer() : base.webp().toBuffer();
}

test('sampleAnimationFrames picks evenly spaced indices and grid layouts across frame counts', () => {
  assert.deepEqual(sampleAnimationFrames(1), { indices: [0], cols: 1, rows: 1 });
  assert.deepEqual(sampleAnimationFrames(2), { indices: [0, 1], cols: 2, rows: 1 });
  assert.deepEqual(sampleAnimationFrames(3), { indices: [0, 1, 2], cols: 3, rows: 1 });
  assert.deepEqual(sampleAnimationFrames(4), { indices: [0, 1, 2, 3], cols: 2, rows: 2 });
  assert.deepEqual(sampleAnimationFrames(5), { indices: [0, 1, 3, 4], cols: 2, rows: 2 });
  assert.deepEqual(sampleAnimationFrames(6), { indices: [0, 2, 3, 5], cols: 2, rows: 2 });
  assert.deepEqual(sampleAnimationFrames(7), { indices: [0, 1, 2, 4, 5, 6], cols: 3, rows: 2 });
  const twenty = sampleAnimationFrames(20);
  assert.equal(twenty.cols, 3); assert.equal(twenty.rows, 2);
  assert.equal(twenty.indices.length, 6);
  assert.equal(twenty.indices[0], 0);
  assert.equal(twenty.indices.at(-1), 19);
});

test('prepareModelImage renders animated GIFs and WebPs into multi-frame contact sheets within limits without mutating originals', async () => {
  const gifColors: [number, number, number][] = [[230, 30, 30], [30, 220, 30], [30, 60, 230], [240, 220, 30]];
  const gif = await animatedColors('gif', 120, 90, gifColors);
  const originalCopy = Buffer.from(gif);

  const sheet = await prepareModelImage(gif, 'image/gif');
  assert.deepEqual(gif, originalCopy, 'original animated bytes remain untouched');
  assert.equal(sheet.resized, true);
  assert.equal(sheet.mimeType, 'image/jpeg');
  const meta = await sharp(sheet.data).metadata();
  assert.equal(meta.pages ?? 1, 1);
  // 2x2 grid of 120x90 tiles + gutters + header must be clearly larger than a single 120x90 frame.
  assert.ok((meta.width ?? 0) >= 240 && (meta.height ?? 0) >= 180);

  // Verify the 4 quadrants contain distinct red, green, blue, and yellow sampled frames in reading order.
  const { data: raw, info } = await sharp(sheet.data).raw().toBuffer({ resolveWithObject: true });
  const sampleAt = (xFrac: number, yFrac: number) => {
    const x = Math.floor(info.width * xFrac);
    const y = Math.floor(info.height * yFrac);
    const off = (y * info.width + x) * info.channels;
    return [raw[off]!, raw[off + 1]!, raw[off + 2]!] as const;
  };
  const [tlR, tlG, tlB] = sampleAt(0.28, 0.36); // frame 1: red
  const [trR, trG, trB] = sampleAt(0.78, 0.36); // frame 2: green
  const [blR, blG, blB] = sampleAt(0.28, 0.80); // frame 3: blue
  const [brR, brG, brB] = sampleAt(0.78, 0.80); // frame 4: yellow
  assert.ok(tlR > 180 && tlG < 90 && tlB < 90, `top-left should be red, got ${tlR},${tlG},${tlB}`);
  assert.ok(trG > 170 && trR < 90 && trB < 90, `top-right should be green, got ${trR},${trG},${trB}`);
  assert.ok(blB > 180 && blR < 90 && blG < 110, `bottom-left should be blue, got ${blR},${blG},${blB}`);
  assert.ok(brR > 190 && brG > 180 && brB < 90, `bottom-right should be yellow, got ${brR},${brG},${brB}`);

  // Animated 10-frame WebP produces a 3x2 contact sheet respecting tight model limits.
  const webpColors: [number, number, number][] = [
    [240, 20, 20], [180, 120, 20], [20, 220, 20], [20, 200, 200], [20, 40, 240],
    [160, 30, 220], [230, 40, 160], [240, 230, 30], [100, 200, 120], [40, 180, 240],
  ];
  const webp = await animatedColors('webp', 240, 180, webpColors);
  const constrained = await prepareModelImage(webp, 'image/webp', {
    inputLimits: { images: { resize: { maxWidth: 320, maxHeight: 240, maxBytes: 25_000 } } },
  });
  assert.equal(constrained.resized, true);
  assert.equal(constrained.mimeType, 'image/jpeg');
  assert.ok(constrained.data.byteLength <= 25_000);
  const webpMeta = await sharp(constrained.data).metadata();
  assert.equal(webpMeta.pages ?? 1, 1);
  assert.ok((webpMeta.width ?? 0) <= 320 && (webpMeta.height ?? 0) <= 240);
  // 3x2 grid should be wider than tall for 4:3 tiles.
  assert.ok((webpMeta.width ?? 0) > (webpMeta.height ?? 0));
});
