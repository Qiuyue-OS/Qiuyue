import type { AppChatPresentation, ChatContent } from '../app-sdk.js';
import { normalizeChatContent } from '../chat-content.js';

// Listings, cursors, quotes, full messages and image requests must all choose
// the same representation. An empty projected body is authoritative too.
export function readChatContent(p: AppChatPresentation | undefined, saved: unknown,
  body?: string) {
  let value: ChatContent | undefined;
  if (typeof saved === 'string') {
    try { value = normalizeChatContent(JSON.parse(saved), body === undefined ? 'outgoing' : 'incoming'); }
    catch { /* A damaged projection can still show the event's own text. */ }
  }
  const parts = value?.body ?? (body ? [body] : []);
  // The installed manifest can revoke a host after ingestion. Never treat
  // the presence of a target in history as permission to fetch it.
  const allowed = (url: string | undefined, hosts?: string[]) =>
    url && hosts?.includes(new URL(url).hostname) ? url : undefined;
  const attachments = (value?.attachments ?? []).map(a => ({
    ...a, target: allowed(a.target, p?.imageHosts),
  }));
  const cards = (value?.cards ?? []).map(card => ({
    ...card, target: allowed(card.target, p?.imageHosts), url: allowed(card.url, p?.linkHosts),
  }));
  const imageOnly = parts.every(part => typeof part === 'string' && !part.trim()) && !cards.length
    && !!attachments.length && attachments.every(a => a.kind === 'image');
  return { body: parts, cards, attachments, drawings: value?.drawings ?? [], imageOnly };
}
