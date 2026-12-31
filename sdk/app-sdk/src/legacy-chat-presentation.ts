import type { AppChatPresentation, ChatCard, ChatInline } from './chat-presentation.js';
import { array, command, fail, field, get, host, object, string, target, text, token } from './chat-fields.js';

type InlineKind = ChatInline['kind'];

interface InlineRule {
  kind: string;
  as: InlineKind;
  marker: string;
  idField?: string;
  nameField?: string;
  everyoneId?: string;
  /** Offline text equivalents for app-specific emoji IDs. */
  symbols?: Record<string, string>;
}

interface InlinePart extends ChatInline {
  /** Insertion point in the projected caption, in UTF-16 code units. */
  offset: number;
}

/** Frozen v3 compatibility for existing manifests and rows written without ChatContent.
 * New platform formats belong in the App's messages projector. */
export interface LegacyChatSelectors {
  /** @deprecated Return content from ctx.messages instead. */
  segments?: {
    path: string;
    kindField: string;
    imageKinds?: string[];
    imageFields?: string[];
    textKind?: string;
    textField?: string;
    inline?: InlineRule[];
    drawingField?: string;
    imageMarkers?: string[];
    /** Optional read-only command for expired received image URLs. */
    refreshCommand?: string;
    /** A reference in the same conversation. The marker may contain {id}. */
    reply?: { kind: string; idField: string; marker?: string };
    /** Select fields from a structured part or a JSON object inside it. */
    card?: {
      kind: string;
      dataField?: string;
      marker?: string;
      titleFields: string[];
      sourceFields?: string[];
      descriptionFields?: string[];
      imageFields?: string[];
      urlFields?: string[];
      linkHosts?: string[];
    };
  };
  /** @deprecated Return content from ctx.messages instead. */
  attachments?: {
    path: string;
    mimeField: string;
    filenameField: string;
    urlField: string;
    allowBareHost?: boolean;
    imageMarker?: string;
  };
  /** @deprecated Return content from ctx.messages instead. */
  sentDrawingFields?: string[];
}

export interface ChatAttachment {
  /** Image selected from the typed segment array, before separate attachments. */
  segment?: boolean;
  kind: 'image' | 'audio' | 'video' | 'file';
  filename?: string;
  mimeType?: string;
  /** Server-side fetch target. Never serialize directly to a browser. */
  target?: string;
}

export function validateLegacySelectors(data: Record<string, unknown>) {
  if (data.sentDrawingFields !== undefined) array(data.sentDrawingFields, 'sentDrawingFields');
  if (data.segments !== undefined) {
    const s = object(data.segments, 'segments', ['path', 'kindField', 'imageKinds', 'imageFields', 'textKind', 'textField',
      'drawingField', 'imageMarkers', 'refreshCommand', 'reply', 'card', 'inline']);
    for (const key of ['path', 'kindField']) string(s[key], key, field);
    if (s.imageKinds !== undefined || s.imageFields !== undefined || s.drawingField !== undefined
      || s.imageMarkers !== undefined || s.refreshCommand !== undefined) {
      array(s.imageKinds, 'imageKinds', token);
      array(s.imageFields, 'imageFields');
    }
    if (s.refreshCommand !== undefined) {
      string(s.refreshCommand, 'refreshCommand', command);
    }
    if (s.inline !== undefined) {
      if (!Array.isArray(s.inline) || !s.inline.length || s.inline.length > 16) return fail('inline');
      const kinds = new Set<unknown>();
      for (const raw of s.inline) {
        const rule = object(raw, 'inline', ['kind', 'as', 'marker', 'idField', 'nameField', 'everyoneId', 'symbols']);
        string(rule.kind, 'inline.kind');
        if (kinds.has(rule.kind) || rule.kind === s.textKind) fail('inline.kind');
        kinds.add(rule.kind);
        string(rule.as, 'inline.as', v => ['mention', 'face', 'record', 'video', 'file', 'forward'].includes(v));
        string(rule.marker, 'inline.marker');
        if (rule.as === 'mention' || rule.as === 'face') {
          string(rule.idField, 'inline.idField', field);
          if (rule.nameField !== undefined) string(rule.nameField, 'inline.nameField', field);
        } else if (rule.idField !== undefined || rule.nameField !== undefined) fail('inline.idField');
        if (rule.everyoneId !== undefined) {
          if (rule.as !== 'mention') fail('inline.everyoneId');
          string(rule.everyoneId, 'inline.everyoneId');
        }
        if (rule.symbols !== undefined) {
          const map = rule.symbols;
          if (rule.as !== 'face' || !map || typeof map !== 'object' || Array.isArray(map)
            || Object.keys(map).length > 1024) return fail('inline.symbols');
          for (const [key, value] of Object.entries(map)) {
            if (!field(key)) fail('inline.symbols');
            string(value, 'inline.symbols', v => v.length <= 32 && !!v.trim());
          }
        }
      }
    }
    if (s.reply !== undefined) {
      const r = object(s.reply, 'reply', ['kind', 'idField', 'marker']);
      string(r.kind, 'reply.kind');
      string(r.idField, 'reply.idField', field);
      if (r.marker !== undefined) string(r.marker, 'reply.marker');
    }
    if (s.card !== undefined) {
      const c = object(s.card, 'card', ['kind', 'dataField', 'marker', 'titleFields', 'sourceFields',
        'descriptionFields', 'imageFields', 'urlFields', 'linkHosts']);
      string(c.kind, 'card.kind');
      if (c.marker !== undefined) string(c.marker, 'card.marker');
      if (c.dataField !== undefined) string(c.dataField, 'card.dataField', field);
      array(c.titleFields, 'card.titleFields');
      for (const key of ['sourceFields', 'descriptionFields', 'imageFields']) {
        if (c[key] !== undefined) array(c[key], 'card.' + key);
      }
      if (c.urlFields !== undefined || c.linkHosts !== undefined) {
        array(c.urlFields, 'card.urlFields');
        array(c.linkHosts, 'card.linkHosts', host);
      }
    }
    if (s.drawingField !== undefined) string(s.drawingField, 'drawingField', field);
    if (s.imageMarkers !== undefined) array(s.imageMarkers, 'imageMarkers', token);
    if (s.textKind !== undefined || s.textField !== undefined) {
      string(s.textKind, 'textKind');
      string(s.textField, 'textField', field);
    }
  }
  if (data.attachments !== undefined) {
    const a = object(data.attachments, 'attachments', ['path', 'mimeField', 'filenameField', 'urlField', 'allowBareHost', 'imageMarker']);
    for (const key of ['path', 'mimeField', 'filenameField', 'urlField']) string(a[key], key, field);
    if (a.allowBareHost !== undefined && typeof a.allowBareHost !== 'boolean') fail('allowBareHost');
    if (a.imageMarker !== undefined) string(a.imageMarker, 'imageMarker');
  }
}

export function chatAttachments(p: AppChatPresentation, payload: unknown): ChatAttachment[] {
  const result: ChatAttachment[] = [];
  const s = p.segments;
  const segments = s && get(payload, s.path);
  if (s?.imageKinds && s.imageFields && Array.isArray(segments)) {
    for (const part of segments) {
      if (!s.imageKinds.includes(text(part, s.kindField) ?? '')) continue;
      const url = s.imageFields.map(path => target(p, text(part, path))).find(Boolean);
      result.push({ kind: 'image', target: url, segment: true });
      if (result.length === 10) break;
    }
  }
  const a = p.attachments;
  const attachments = a && get(payload, a.path);
  if (a && Array.isArray(attachments)) {
    for (const part of attachments.slice(0, 10 - result.length)) {
      const mimeType = text(part, a.mimeField)?.split(';')[0]?.trim().toLowerCase();
      const filename = text(part, a.filenameField);
      const kind = mimeType?.startsWith('image/') ? 'image' : mimeType?.startsWith('audio/') ? 'audio'
        : mimeType?.startsWith('video/') ? 'video' : 'file';
      result.push({ kind, mimeType, filename, target: kind === 'image' ? target(p, text(part, a.urlField), a.allowBareHost) : undefined });
    }
  }
  return result;
}

export function chatSendContent(p: AppChatPresentation, args: unknown) {
  const drawings: string[] = [];
  const s = p.segments;
  const segments = s && get(args, s.path);
  let caption = '';
  if (s && Array.isArray(segments)) {
    for (const part of segments) {
      const kind = text(part, s.kindField);
      if (s.textField && kind === s.textKind) caption += text(part, s.textField) ?? '';
      if (s.drawingField && kind && s.imageKinds?.includes(kind)) {
        const ref = text(part, s.drawingField);
        if (ref) drawings.push(ref);
      }
    }
  }
  for (const path of p.sentDrawingFields ?? []) {
    const ref = text(args, path);
    if (ref) drawings.push(ref);
  }
  return { caption, drawings: drawings.filter(ref => ref.startsWith('drawing:')).slice(0, 10) };
}

/** Recognize generated placeholders only when all projected parts are images.
 * User-written captions, even ones containing a marker, remain visible. */
export function chatImageOnly(p: AppChatPresentation, body: string, attachments: ChatAttachment[]) {
  if (!attachments.length || attachments.some(item => item.kind !== 'image')) return false;
  let rest = body.trim();
  if (!rest) return true;
  for (const part of attachments) {
    const label = p.attachments?.imageMarker?.replaceAll('{filename}', () => part.filename ?? '');
    const marker = label && rest.startsWith(label) ? label : p.segments?.imageMarkers?.find(m => rest.startsWith(m));
    if (!marker) return false;
    rest = rest.slice(marker.length).trimStart();
  }
  return !rest;
}

function readCard(p: AppChatPresentation, part: unknown): ChatCard | undefined {
  const rule = p.segments?.card;
  if (!rule) return;
  let data = rule.dataField ? get(part, rule.dataField) : part;
  if (typeof data === 'string') {
    if (data.length > 65_536) return;
    try { data = JSON.parse(data); } catch { return; }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  const first = (fields?: string[]) => fields?.map(path => text(data, path)?.trim()).find(Boolean);
  const title = first(rule.titleFields);
  if (!title) return;
  const image = rule.imageFields?.map(path => target(p, text(data, path))).find(Boolean);
  // Only explicit public permalinks can leave the WebUI. Never pass through
  // query strings, fragments, credentials or app deep links.
  let url: string | undefined;
  for (const path of rule.urlFields ?? []) {
    const raw = text(data, path);
    if (!raw || raw.length > 2048) continue;
    const link = URL.parse(raw);
    if (link?.protocol === 'https:' && (p.linkHosts ?? rule.linkHosts)?.includes(link.hostname)
      && !link.username && !link.password && !link.port && !link.search && !link.hash) {
      url = link.href;
      break;
    }
  }
  return { title, source: first(rule.sourceFields), description: first(rule.descriptionFields), target: image, url };
}

const isMessageId = (value: unknown) => Number.isSafeInteger(value)
  || (typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f]/.test(value));

function readInline(rule: InlineRule, part: unknown, offset: number): InlinePart | undefined {
  const raw = rule.idField ? get(part, rule.idField) : undefined;
  if (rule.idField && !isMessageId(raw)) return;
  const id = rule.idField ? String(raw) : undefined;
  if (id && /[\uD800-\uDFFF]/u.test(id)) return; // IDs must be encodable as person references.
  return {
    offset, kind: rule.as, id,
    name: rule.nameField && text(part, rule.nameField)?.trim(),
    everyone: !!id && id === rule.everyoneId,
    symbol: id && rule.symbols && Object.hasOwn(rule.symbols, id) ? rule.symbols[id] : undefined,
  };
}

/** Match generated markers at their segment position. A literal marker in
 * authored text, an unknown part or a malformed card must not eat a caption.
 * Omit body for sends, where the segments themselves are the original. */
export function chatSegmentContent(p: AppChatPresentation | undefined, payload: unknown, body?: string) {
  const s = p?.segments;
  const cards: ChatCard[] = [];
  const inline: InlinePart[] = [];
  let replyId: string | undefined;
  const parts = s && get(payload, s.path);
  if (!p || !s || !Array.isArray(parts)) return { text: body ?? '', replyId, cards, inline };
  let offset = 0;
  let kept = '';
  let aligned = true;
  let cardAttempts = 0;
  let images = 0;
  for (const part of parts) {
    const kind = text(part, s.kindField);
    let marker: string | undefined;
    let insert: InlinePart | undefined;
    if (s.reply && kind === s.reply.kind && !replyId) {
      const id = get(part, s.reply.idField);
      if (isMessageId(id)) {
        replyId = String(id);
        marker = s.reply.marker?.replaceAll('{id}', () => String(id));
      }
    } else if (s.card && kind === s.card.kind && cardAttempts++ < 4) {
      const card = readCard(p, part);
      if (card) {
        cards.push(card);
        marker = s.card.marker;
      }
    } else if (body !== undefined && kind && s.imageKinds?.includes(kind) && images++ < 10) {
      marker = s.imageMarkers?.find(value => body.startsWith(value, offset));
    } else if (aligned && inline.length < 80 && kept.length < 4000) {
      const rule = s.inline?.find(r => r.kind === kind);
      if (rule) {
        insert = readInline(rule, part, kept.length);
        if (insert) marker = rule.marker.replaceAll('{id}', () => insert?.id ?? '');
      }
    }
    if (!aligned) continue;
    const caption = s.textField && kind === s.textKind ? text(part, s.textField) : undefined;
    const value = marker ?? caption;
    if (body !== undefined && (value === undefined || !body.startsWith(value, offset))) {
      aligned = false;
      continue;
    }
    if (insert) inline.push(insert);
    if (!marker) kept += caption ?? '';
    offset += value?.length ?? 0;
  }
  return { text: kept + (body?.slice(offset) ?? ''), replyId, cards, inline };
}

/** Freeze segment ownership at ingestion, before the manifest can change.
 * A reply segment is wholly about its target. Sibling text stays independent. */
export function chatSegmentQuotes(p: AppChatPresentation | undefined, payload: unknown) {
  const s = p?.segments;
  if (!s?.reply) return;
  const parts = get(payload, s.path);
  if (!Array.isArray(parts)) return;
  const path = s.path.split('.');
  const quotes = [];
  for (const [index, part] of parts.entries()) {
    if (text(part, s.kindField) !== s.reply.kind) continue;
    const id = get(part, s.reply.idField);
    if (isMessageId(id)) {
      quotes.push({ messageId: String(id), copies: [[...path, index]] });
    }
  }
  return quotes.length ? quotes : undefined;
}
