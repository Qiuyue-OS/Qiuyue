import type { AppMediaReferenceContribution } from './media-references.js';
import type { AppManifest } from './types.js';

/** Operator-facing social input. The fixed send/create_group commands publish
 * incoming chat events; they are not administrative buttons or arbitrary RPC. */
export interface AppComposerContribution {
  protocol: 'social-chat-v1';
  /** This App's list view, with newest-first items and roomId/roomType fields. */
  view: string;
  groups: boolean;
  imageUploads: boolean;
  xray: boolean;
  /** Bare keys of non-credential string settings with declared defaults. */
  bindings: { room: string; senderId: string; senderName: string };
}

/** Save under ctx.storage key "roomsMeta" as a map keyed by room ID.
 * A named group may be surfaced before the first message only when it
 * belongs to this account and the App explicitly marks it empty. */
export interface AppComposerRoom {
  roomType: 'private' | 'group';
  createdAt: number;
  accountId?: string;
  title?: string;
  empty?: boolean;
}

export function validateComposer(
  value: unknown, manifest: AppManifest, media: AppMediaReferenceContribution[] | undefined,
): AppComposerContribution {
  function fail(field: string): never {
    throw new Error(`Invalid contributes.composer.${field} in App "${manifest.id}".`);
  }
  function object(raw: unknown, keys: string[], name: string) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      Object.keys(raw).some(key => !keys.includes(key))) fail(name);
    return raw as Record<string, unknown>;
  }
  if (manifest.category !== 'chat' || !manifest.traits?.account || !manifest.traits.multiInstance) {
    fail('account (requires a multi-instance chat App with an account)');
  }
  const c = object(value, ['protocol', 'view', 'groups', 'imageUploads', 'xray', 'bindings'], 'fields');
  if (c.protocol !== 'social-chat-v1') fail('protocol');
  const view = manifest.views?.find(v => v.id === c.view);
  if (!view || view.layout !== 'list' || view.manageCommand !== 'view') fail('view');
  if (typeof c.groups !== 'boolean' || typeof c.imageUploads !== 'boolean' || typeof c.xray !== 'boolean') fail('capabilities');
  if (c.imageUploads && !media?.some(item => item.kind === 'upload')) fail('imageUploads (requires an upload media rule)');
  const fields = object(c.bindings, ['room', 'senderId', 'senderName'], 'bindings');
  const props = manifest.configSchema?.properties;
  function field(name: string) {
    const key = fields[name];
    if (typeof key !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(key)
      || key === 'constructor' || key === 'prototype' || !props || !Object.hasOwn(props, key)) fail('bindings.' + name);
    const prop = (props as Record<string, Record<string, unknown>>)[key];
    const base = manifest.defaults?.[key];
    if (prop?.type !== 'string' || prop.credential === true || typeof base !== 'string'
      || !base.trim() || base.length > 64 || /[\x00-\x1f]/.test(base)
      || (name !== 'senderName' && !/^[A-Za-z0-9_-]+$/.test(base))) fail('bindings.' + name);
    return key;
  }
  const bindings = { room: field('room'), senderId: field('senderId'), senderName: field('senderName') };
  if (new Set(Object.values(bindings)).size !== 3) fail('bindings');
  return { protocol: c.protocol, view: view.id, groups: c.groups, imageUploads: c.imageUploads, xray: c.xray, bindings };
}
