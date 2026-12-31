import type { AppChatPresentation, ChatContent } from '../app-sdk.js';
import { normalizeChatContent } from '../chat-content.js';
import { legacyContent } from './legacy-presentation.js';

// Listings, cursors, quotes, full messages and image requests must all choose
// the same representation. An empty projected body is authoritative too.
export function readChatContent(p: AppChatPresentation | undefined, saved: unknown,
  data: Record<string, unknown>, body?: string) {
  if (typeof saved !== 'string') return legacyContent(p, data, body);
  let value: ChatContent | undefined;
  try { value = normalizeChatContent(JSON.parse(saved), body === undefined ? 'outgoing' : 'incoming'); } catch { /* damaged projection */ }
  const parts = value?.body ?? [];
  // The installed manifest can revoke a host after ingestion. Never treat
  // the presence of a target in history as permission to fetch it.
  const allowed = (url: string | undefined, hosts?: string[]) =>
    url && hosts?.includes(new URL(url).hostname) ? url : undefined;
  const attachments = (value?.attachments ?? []).map(a => ({
    ...a, target: allowed(a.target, p?.imageHosts), refreshable: a.kind === 'image',
  }));
  const cards = (value?.cards ?? []).map(card => ({
    ...card, target: allowed(card.target, p?.imageHosts), url: allowed(card.url, p?.linkHosts),
  }));
  const imageOnly = parts.every(part => typeof part === 'string' && !part.trim()) && !cards.length
    && !!attachments.length && attachments.every(a => a.kind === 'image');
  return { body: parts, cards, attachments, drawings: value?.drawings ?? [], imageOnly, replyId: undefined };
}
