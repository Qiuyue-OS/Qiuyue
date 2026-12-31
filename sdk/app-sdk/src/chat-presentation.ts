import type { ConversationType } from './identity.js';

/** Static, read-only rules for displaying retained chat history. Paths select
 * own properties of the event payload or send arguments, never app settings. */
export interface AppChatPresentation {
  label?: string;
  imageHosts?: string[];
  avatars?: {
    /** HTTPS templates with a fixed host and {id}, optionally {accountId}. */
    user?: string;
    group?: string;
    /** Prefer a platform-supplied image when the event carries one. */
    userField?: string;
    groupField?: string;
    numericIds?: boolean;
    minIdLength?: number;
    maxIdLength?: number;
  };
  /** Opt in only if the private conversation ID identifies the peer. */
  privatePeer?: {
    nameFields?: string[];
    groupNicknameField?: string;
    showMaskedId?: boolean;
  };
  /** Segment arrays shared by received messages and sent message arguments. */
  segments?: {
    path: string;
    kindField: string;
    imageKinds?: string[];
    imageFields?: string[];
    textKind?: string;
    textField?: string;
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
  /** MIME-typed attachments separate from the message text. */
  attachments?: {
    path: string;
    mimeField: string;
    filenameField: string;
    urlField: string;
    allowBareHost?: boolean;
    imageMarker?: string;
  };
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

export interface ChatCard {
  title: string;
  source?: string;
  description?: string;
  url?: string;
  /** Server-side preview target. Never serialize directly to a browser. */
  target?: string;
}

const field = (s: string) => s.length <= 128 && /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+){0,7}$/.test(s)
  && !s.split('.').some(key => ['__proto__', 'constructor', 'prototype'].includes(key));
const token = (s: string) => !!s.trim() && s.length <= 120;
const host = (s: string) => s.length <= 253 && /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(s)
  && URL.parse('https://' + s)?.hostname === s;

/** Validate the complete static contract at discovery, including nested keys. */
export function validateChatPresentation(value: unknown): AppChatPresentation {
  const fail = (key: string): never => { throw new Error(`Invalid chatPresentation field "${key}".`); };
  function object(raw: unknown, key: string, allowed: string[]) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail(key);
    for (const name of Object.keys(raw)) if (!allowed.includes(name)) fail(key + '.' + name);
    return raw as Record<string, unknown>;
  }
  function string(raw: unknown, key: string, valid = token) {
    if (typeof raw !== 'string' || !valid(raw)) fail(key);
  }
  function array(raw: unknown, key: string, valid = field) {
    if (!Array.isArray(raw) || !raw.length || raw.length > 16) return fail(key);
    for (const item of raw) string(item, key, valid);
  }
  const data = object(value, 'chatPresentation', ['label', 'imageHosts', 'avatars', 'privatePeer', 'segments', 'attachments', 'sentDrawingFields']);
  if (data.label !== undefined) string(data.label, 'label');
  if (data.imageHosts !== undefined) array(data.imageHosts, 'imageHosts', host);
  if (data.sentDrawingFields !== undefined) array(data.sentDrawingFields, 'sentDrawingFields');
  if (data.avatars !== undefined) {
    const a = object(data.avatars, 'avatars', ['user', 'group', 'userField', 'groupField', 'numericIds', 'minIdLength', 'maxIdLength']);
    if (a.numericIds !== undefined && typeof a.numericIds !== 'boolean') fail('avatars.numericIds');
    for (const key of ['minIdLength', 'maxIdLength']) {
      const n = a[key];
      if (n !== undefined && (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 256)) fail(key);
    }
    if (Number(a.minIdLength ?? 1) > Number(a.maxIdLength ?? 256)) fail('avatars.minIdLength');
    for (const key of ['userField', 'groupField']) if (a[key] !== undefined) string(a[key], key, field);
    for (const key of ['user', 'group']) {
      if (a[key] === undefined) continue;
      string(a[key], key, template => {
        const url = URL.parse(template.replaceAll('{id}', '1').replaceAll('{accountId}', '2'));
        return !!url && template.length <= 1024 && template.startsWith('https://' + url.hostname + '/')
          && template.includes('{id}') && !/[{}]/.test(template.replace(/\{(?:id|accountId)\}/g, ''))
          && Array.isArray(data.imageHosts) && data.imageHosts.includes(url.hostname);
      });
    }
  }
  if (data.privatePeer !== undefined) {
    const p = object(data.privatePeer, 'privatePeer', ['nameFields', 'groupNicknameField', 'showMaskedId']);
    if (p.nameFields !== undefined) array(p.nameFields, 'nameFields');
    if (p.groupNicknameField !== undefined) string(p.groupNicknameField, 'groupNicknameField', field);
    if (p.showMaskedId !== undefined && typeof p.showMaskedId !== 'boolean') fail('showMaskedId');
  }
  if (data.segments !== undefined) {
    const s = object(data.segments, 'segments', ['path', 'kindField', 'imageKinds', 'imageFields', 'textKind', 'textField',
      'drawingField', 'imageMarkers', 'refreshCommand', 'reply', 'card']);
    for (const key of ['path', 'kindField']) string(s[key], key, field);
    if (s.imageKinds !== undefined || s.imageFields !== undefined || s.drawingField !== undefined
      || s.imageMarkers !== undefined || s.refreshCommand !== undefined) {
      array(s.imageKinds, 'imageKinds', token);
      array(s.imageFields, 'imageFields');
    }
    if (s.refreshCommand !== undefined) {
      string(s.refreshCommand, 'refreshCommand', name => /^read[._-][a-z0-9][a-z0-9._-]{0,57}$/.test(name));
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
  return value as AppChatPresentation;
}

function get(data: unknown, path: string) {
  for (const key of path.split('.')) {
    if (!data || typeof data !== 'object' || !Object.hasOwn(data, key)) return;
    data = (data as Record<string, unknown>)[key];
  }
  return data;
}

function text(data: unknown, path: string) {
  const value = get(data, path);
  return typeof value === 'string' ? value : undefined;
}

function target(p: AppChatPresentation, value?: string, allowBareHost = false) {
  if (!value || value.length > 8192) return;
  const url = URL.parse(allowBareHost && /^[a-zA-Z0-9.-]+\//.test(value) ? 'https://' + value : value);
  if (!url || !p.imageHosts?.includes(url.hostname) || url.port || url.username || url.password || !/^https?:$/.test(url.protocol)) return;
  url.protocol = 'https:';
  return url.href;
}

export function chatAvatarTarget(p: AppChatPresentation, role: 'user' | 'group', accountId: string,
  id: string, type: ConversationType, payload?: unknown) {
  const a = p.avatars;
  if (!a) return;
  const path = role === 'user' ? a.userField : a.groupField;
  const explicit = path && target(p, text(payload, path));
  if (explicit) return explicit;
  if (!['private', 'group'].includes(type) || !a[role] || id.length < (a.minIdLength ?? 1) || id.length > (a.maxIdLength ?? 256)
    || !(a.numericIds ? /^[1-9]\d*$/ : /^[a-zA-Z0-9_-]+$/).test(id)) return;
  return target(p, a[role].replaceAll('{accountId}', encodeURIComponent(accountId)).replaceAll('{id}', encodeURIComponent(id)));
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
    if (link?.protocol === 'https:' && rule.linkHosts?.includes(link.hostname)
      && !link.username && !link.password && !link.port && !link.search && !link.hash) {
      url = link.href;
      break;
    }
  }
  return { title, source: first(rule.sourceFields), description: first(rule.descriptionFields), target: image, url };
}

/** Match generated markers at their segment position. A literal marker in
 * authored text, an unknown part or a malformed card must not eat a caption. */
const isMessageId = (value: unknown) => Number.isSafeInteger(value)
  || (typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f]/.test(value));

export function chatSegmentContent(p: AppChatPresentation | undefined, payload: unknown, body: string) {
  const s = p?.segments;
  const cards: ChatCard[] = [];
  let replyId: string | undefined;
  const parts = s && get(payload, s.path);
  if (!p || !s || (!s.reply && !s.card) || !Array.isArray(parts)) return { text: body, replyId, cards };
  let offset = 0;
  let kept = '';
  let aligned = true;
  let cardAttempts = 0;
  for (const part of parts) {
    const kind = text(part, s.kindField);
    let marker: string | undefined;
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
    }
    if (!aligned) continue;
    const value = marker ?? (s.textField && kind === s.textKind ? text(part, s.textField) : undefined);
    if (value === undefined || !body.startsWith(value, offset)) {
      aligned = false;
      continue;
    }
    if (!marker) kept += value;
    offset += value.length;
  }
  return { text: kept + body.slice(offset), replyId, cards };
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
