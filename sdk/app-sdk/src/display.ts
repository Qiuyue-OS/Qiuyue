import type { AppLabel } from './management.js';
import type { Action, EnvironmentEvent } from './types.js';

/** A small, inert message projection. Never includes image bytes or arbitrary native payloads. */
export interface DisplayMessagePart {
  kind: 'text' | 'image' | 'mention' | 'reply' | 'face' | 'record' | 'video' | 'file' | 'forward' | 'card' | 'attachment';
  text: string;
  url?: string;
}

export interface DisplayMessage {
  direction: 'incoming' | 'outgoing';
  parts: DisplayMessagePart[];
}

export interface EventDisplayProjection {
  sender?: string;
  sourceName?: string;
  message?: DisplayMessage;
}

/** Operator-only display facts. The host alone supplies status and time. */
export interface ActionActivity {
  title?: AppLabel;
  target?: string;
  summary?: string;
  media?: DisplayMessagePart[];
}

export interface ActionDisplayProjection {
  /** For actions other than a chat message, such as reacting to a post. */
  activity?: ActionActivity;
  source?: string;
  message?: DisplayMessage;
}

export type DisplayImageUrlResolver = (value: unknown) => string | undefined;
export type MediaPreviewResolver = (value: string) => string | undefined;

export interface DisplayProjector {
  /** Platform identifier handled by this projector (e.g. 'qqbot', 'telegram'), or undefined to inspect any platform. */
  readonly platform?: string;
  projectEvent?(event: EnvironmentEvent, imageUrl: DisplayImageUrlResolver): EventDisplayProjection | undefined;
  projectAction?(action: Action, imageUrl: DisplayImageUrlResolver): ActionDisplayProjection | undefined;
}

const defaultPreview: MediaPreviewResolver = value =>
  /^drawing:[a-f0-9-]+$/i.test(value) ? `/api/gallery/${encodeURIComponent(value)}/image` : undefined;

export function displayImageUrl(value: unknown, preview?: MediaPreviewResolver): string | undefined {
  if (typeof value !== 'string') return;
  const local = preview?.(value) ?? defaultPreview(value);
  if (local !== undefined) return local;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
    // Telegram download URLs embed the bot credential; never put them in a browser.
    if (/\/bot\d+:/i.test(url.pathname)) return;
    return url.href;
  } catch {
    return;
  }
}

/** Plain text projection for adapters that have no structured segment representation. */
export function displayTextParts(value: unknown, fallback = ''): DisplayMessagePart[] {
  const text = typeof value === 'string' && value ? value : fallback;
  return text ? [{ kind: 'text', text: text.slice(0, 8000) }] : [];
}

/** Sanitize every part URL returned by a projector so untrusted extensions cannot inject unsafe URLs. */
export function sanitizeDisplayMessage(
  message: DisplayMessage | undefined,
  imageUrl: DisplayImageUrlResolver,
): DisplayMessage | undefined {
  if (!message || !Array.isArray(message.parts)) return undefined;
  return {
    direction: message.direction === 'outgoing' ? 'outgoing' : 'incoming',
    parts: message.parts.slice(0, 80).map(part => ({
      kind: part.kind,
      text: typeof part.text === 'string' ? part.text.slice(0, 8000) : '',
      ...(part.url !== undefined ? { url: imageUrl(part.url) } : {}),
    })),
  };
}
