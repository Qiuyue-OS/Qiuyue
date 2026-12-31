import { drawingIdPattern } from './store/drawing-files.js';
import type { ChatContent, ChatInline } from './app-sdk.js';

// Copy only display fields. A projection is optional: malformed or oversized
// data must never prevent ingestion, dispatch or recording an action outcome.
function text(value: unknown, limit: number) {
  if (typeof value === 'string') return value.slice(0, limit);
}

function address(value: unknown, publicLink = false) {
  if (typeof value !== 'string' || value.length > (publicLink ? 2048 : 8192)) return;
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.port) return;
  if (!publicLink && url.protocol === 'http:') url.protocol = 'https:';
  if (url.protocol !== 'https:' || (publicLink && (url.search || url.hash))) return;
  return url.href;
}

type Direction = 'incoming' | 'outgoing';

export function normalizeChatContent(value: ChatContent | undefined, direction: Direction): ChatContent | undefined {
  const incoming = direction === 'incoming';
  if (!value || !Array.isArray(value.body) || value.body.length > 160) return;
  const body: (string | ChatInline)[] = [];
  let length = 0;
  for (const part of value.body) {
    if (typeof part === 'string') {
      length += part.length;
      if (length > 64_000) return;
      body.push(part);
    } else if (part?.kind === 'mention' || part?.kind === 'face') {
      const id = part.id;
      if (id !== undefined && (typeof id !== 'string' || !id || id.length > 256 || /[\x00-\x1f\uD800-\uDFFF]/u.test(id))) return;
      body.push({ kind: part.kind, id, name: text(part.name, 80), symbol: text(part.symbol, 32), everyone: part.everyone === true });
    } else if (['record', 'file', 'forward', 'video'].includes(part?.kind)) {
      body.push({ kind: part.kind });
    } else return;
  }
  const content: ChatContent = { body };
  if (Array.isArray(value.cards) && value.cards.length) {
    content.cards = value.cards.slice(0, 4).flatMap(card => {
      const title = text(card?.title, 200)?.trim();
      return title ? [{ title, source: text(card.source, 80), description: text(card.description, 400),
        url: address(card.url, true), target: incoming ? address(card.target) : undefined }] : [];
    });
  }
  if (incoming && Array.isArray(value.attachments) && value.attachments.length) {
    const attachments = [];
    for (const item of value.attachments.slice(0, 10)) {
      if (!['image', 'voice', 'audio', 'video', 'document', 'file'].includes(item?.kind)) return;
      attachments.push({ kind: item.kind, filename: text(item.filename, 256), mimeType: text(item.mimeType, 128),
        target: item.kind === 'image' ? address(item.target) : undefined });
    }
    content.attachments = attachments;
  }
  if (!incoming && Array.isArray(value.drawings) && value.drawings.length) {
    content.drawings = value.drawings.slice(0, 10).filter(ref => typeof ref === 'string' && drawingIdPattern.test(ref));
  }
  return content;
}

export function encodeChatContent(value: ChatContent | undefined, direction: Direction): string | null {
  const content = normalizeChatContent(value, direction);
  return content ? JSON.stringify(content) : null;
}
