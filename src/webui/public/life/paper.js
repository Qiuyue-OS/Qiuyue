import { t } from '../lib.js';

const width = 1320, margin = 96, column = width - margin * 2;
const ink = '#402a22', orange = '#b44d19', gold = '#f7b23f', muted = '#805e49';
const serif = 'Georgia, "Songti SC", "Noto Serif CJK SC", serif';
const sans = 'system-ui, "PingFang SC", sans-serif';

export function thumbnail(url) {
  return typeof url === 'string' && /^\/api\/gallery\/[\w%:-]+\/image\?thumbnail=only$/.test(url) ? url : null;
}

async function picture(url, signal) {
  if (!thumbnail(url)) return;
  try {
    const response = await fetch(url, { signal, mode: 'same-origin', credentials: 'same-origin', redirect: 'error' });
    if (response.ok) return await createImageBitmap(await response.blob());
  } catch { /* A missing thumbnail should not cost the reader the entry. */ }
}

export const counts = card => t(
  `${card.diaryCount} ${card.diaryCount === 1 ? 'diary entry' : 'diary entries'}   ·   ${card.drawingCount} ${card.drawingCount === 1 ? 'drawing' : 'drawings'}`,
  `${card.diaryCount} 篇日记   ·   ${card.drawingCount} 幅画`,
);

// Keep words together when possible. Break long words and CJK at character
// boundaries, and mark any excerpt that would exceed the canvas budget.
export function lines(ctx, text, space, limit) {
  const fits = value => ctx.measureText(value).width <= space;
  const out = [];
  let line = '';
  function append(part) {
    if (line && !fits(line + part)) {
      out.push(line.trimEnd());
      line = '';
    }
    if (line || part.trim()) line += part;
  }
  for (const part of text.matchAll(/\n|[a-zA-Z0-9'’-]+|./gu)) {
    if (part[0] === '\n') { out.push(line.trimEnd()); line = ''; }
    else if (part[0].length > 1 && !fits(part[0])) {
      for (const char of part[0]) {
        append(char);
        if (out.length === limit) break;
      }
    } else append(part[0]);
    if (out.length === limit) {
      const chars = [...out.pop()];
      while (chars.length && !fits(chars.join('') + '…')) chars.pop();
      return [...out, chars.join('') + '…'];
    }
  }
  return [...out, line.trimEnd()];
}

function blossom(ctx, x, y, size) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(x / 17);
  ctx.fillStyle = gold;
  for (let i = 0; i < 4; i++) {
    ctx.beginPath();
    ctx.ellipse(0, -size, size * .67, size, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.rotate(Math.PI / 2);
  }
  ctx.fillStyle = orange;
  ctx.beginPath();
  ctx.arc(0, 0, size * .32, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function paper(ctx, height) {
  const wash = ctx.createLinearGradient(0, 0, width * .3, height);
  wash.addColorStop(0, '#fff1dc');
  wash.addColorStop(.3, '#fff7ee');
  wash.addColorStop(.8, '#fbf8f3');
  wash.addColorStop(1, '#fff3e0');
  ctx.fillStyle = wash;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#9352210b';
  for (let i = 0; i < height * 15; i++) ctx.fillRect(Math.random() * width, Math.random() * height, 3, 1);
  ctx.strokeStyle = '#e9bc8c';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(width, 36);
  ctx.bezierCurveTo(1190, 35, 1210, 148, 1048, 174);
  ctx.moveTo(1175, 112);
  ctx.quadraticCurveTo(1186, 176, 1140, 206);
  ctx.stroke();
  for (const args of [[1225, 66, 24], [1176, 111, 15], [1196, 148, 10], [1144, 207, 15], [1081, 161, 12], [1046, 202, 6]]) {
    blossom(ctx, ...args);
  }
  blossom(ctx, width / 2, height - 85, 10);
}

function print(ctx, card, images) {
  // Lay out text once before sizing the backing store. Changing canvas.height
  // resets the context, so replay only measured lines and their drawing styles.
  const draw = [];
  let y = 96;
  const printText = (value, size, lead, color, limit, font = serif, weight = 400, space = column) => {
    const style = `${weight} ${size}px ${font}`;
    ctx.font = style;
    for (const line of lines(ctx, value, space, limit)) {
      const baseline = y + size;
      draw.push(() => { ctx.fillStyle = color; ctx.font = style; ctx.fillText(line, margin, baseline); });
      y += lead;
    }
  };
  const rule = () => {
    const top = y;
    draw.push(() => {
      ctx.fillStyle = '#e8cbb1';
      ctx.fillRect(margin, top, column, 2);
      ctx.fillStyle = gold;
      ctx.fillRect(margin, top - 2, 84, 6);
    });
    y += 46;
  };
  const pictures = () => {
    if (!images.length) return;
    const w = (column - (images.length - 1) * 24) / images.length;
    const h = Math.min(624, w);
    const top = y;
    images.forEach((image, i) => draw.push(() => {
      const scale = Math.max(w / image.width, h / image.height);
      const sw = w / scale, sh = h / scale;
      ctx.drawImage(image, (image.width - sw) / 2, (image.height - sh) / 2, sw, sh, margin + (w + 24) * i, top, w, h);
    }));
    y += h + 42;
  };

  const week = card.kind === 'week';
  printText(week ? t('Seven days', '七日小记') : t('Diary', '日记'), 36, 65, orange, 1, sans, 600);
  printText(card.name, 68, 91, ink, 2, serif, 600, column - 220);
  y += 12;
  printText(week ? card.startDate + '   —   ' + card.endDate : card.date, 36, 84, muted, 1, sans);
  rule();
  if (week) {
    printText(counts(card), 48, 90, ink, 2, serif, 600);
    if (card.themes.length) {
      ctx.font = '37px ' + sans;
      const themes = card.themes.map(title => lines(ctx, '# ' + title, column, 1)[0]);
      printText(themes.join('    '), 37, 58, orange, 5, sans);
      y += 36;
    }
    pictures();
    for (const entry of card.featuredDiaries) {
      y += 14;
      printText(entry.date, 32, 58, orange, 1, sans, 500);
      printText(entry.title, 49, 70, ink, 2, serif, 600);
      y += 10;
      printText(entry.excerpt, 40, 65, muted, 3);
      y += 36;
    }
  } else {
    printText(card.title, 62, 88, orange, 4, serif, 600);
    y += 43;
    pictures();
    printText(card.body, 46, 79, ink, 108);
  }
  const height = Math.ceil(y + 164);
  ctx.canvas.width = width;
  ctx.canvas.height = height;
  paper(ctx, height);
  for (const paint of draw) paint();
}

export async function renderPaper(canvas, card, signal) {
  const urls = card.kind === 'diary' ? [card.drawingUrl] : card.drawingUrls;
  const images = (await Promise.all(urls.map(url => picture(url, signal)))).filter(Boolean);
  try {
    if (signal.aborted) return;
    print(canvas.getContext('2d'), card, images);
    return await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  } finally {
    for (const image of images) image.close();
  }
}
