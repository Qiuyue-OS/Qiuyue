import type { ConversationType } from './identity.js';
import { array, command, fail, field, host, object, string, target, text } from './chat-fields.js';
import { validateLegacySelectors, type LegacyChatSelectors } from './legacy-chat-presentation.js';
import type { MessageAttachment } from './messages.js';

/** Static identity and permissions. Used even when the App is stopped. */
export interface AppChatPresentation extends LegacyChatSelectors {
  /** Exact hosts for public HTTPS card links without queries or fragments. */
  linkHosts?: string[];
  /** Optional read-only command to renew an incoming image by eventId and attachment index. */
  refreshCommand?: string;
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
}

export interface ChatInline {
  kind: 'mention' | 'face' | 'record' | 'video' | 'file' | 'forward';
  id?: string;
  name?: string;
  everyone?: boolean;
  symbol?: string;
}

export interface ChatCard {
  title: string;
  source?: string;
  description?: string;
  url?: string;
  /** Server-side preview target. Never serialize directly to a browser. */
  target?: string;
}

/** Inert display data for one retained message. Never include copies of quoted
 * messages, credentials or media bytes. Only quotes establish reply identity.
 * Targets are private to the host and subject to the current manifest on every read. */
export interface ChatContent {
  /** Strings are literal authored text, including anything resembling a marker. */
  body: readonly (string | ChatInline)[];
  cards?: readonly ChatCard[];
  /** Incoming only. Only images may have a fetch target. */
  attachments?: readonly (MessageAttachment & { target?: string })[];
  /** Outgoing gallery references, previewed only after confirmed delivery. */
  drawings?: readonly string[];
}

/** Validate the complete static contract at discovery, including nested keys. */
export function validateChatPresentation(value: unknown): AppChatPresentation {
  const data = object(value, 'chatPresentation', ['label', 'imageHosts', 'linkHosts', 'refreshCommand', 'avatars', 'privatePeer', 'segments', 'attachments', 'sentDrawingFields']);
  if (data.label !== undefined) string(data.label, 'label');
  if (data.imageHosts !== undefined) array(data.imageHosts, 'imageHosts', host);
  if (data.linkHosts !== undefined) array(data.linkHosts, 'linkHosts', host);
  if (data.refreshCommand !== undefined) string(data.refreshCommand, 'refreshCommand', command);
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
  validateLegacySelectors(data);
  return value as AppChatPresentation;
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
