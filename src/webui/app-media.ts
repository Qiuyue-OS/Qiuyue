import { APP_MEDIA_AUDIO_EXTS, detectVerifiedAudioMime } from '../media-signatures.js';
export { APP_MEDIA_AUDIO_EXTS, detectVerifiedAudioMime } from '../media-signatures.js';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppMediaDescriptor } from '@qiuyue-os/app-sdk';
import type { AppRegistry } from '../app-registry.js';
import { createConfigAppRegistry, type Config } from '../config.js';
import { DEFAULT_LOCAL_CHAT_APP_ID } from '../chat-composer.js';
import { legacyVoice } from '../app-manifest.js';
import { legacyMediaRules, type ChatMediaRules } from './public/media-reference.js';
import { readSetting } from '../store/queries.js';
import { isRealDirectoryPath, readVerifiedRegularFile } from './fs-guards.js';

export const APP_MEDIA_AUDIO_LIMIT = 12_000_000;
export const APP_MEDIA_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const INSTANCE_PATH_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export class BinaryMedia {
  constructor(readonly data: Buffer, readonly mimeType: string, readonly filename?: string) {}
}

export class UnsafeMediaDirectoryError extends Error {
  constructor(message = 'Unsafe app media directory.') {
    super(message);
  }
}

export function isValidAppMediaId(value: unknown): value is string {
  return typeof value === 'string'
    && APP_MEDIA_ID_RE.test(value)
    && value !== '.'
    && value !== '..'
    && !value.includes('..');
}

export function localMediaDirectory(root: string, parts: string[], create = false): string {
  if (create) mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory()) throw new UnsafeMediaDirectoryError('Unsafe app data directory.');
  let directory = realpathSync(root);
  for (const part of parts) {
    directory = join(directory, part);
    if (create && !lstatSync(directory, { throwIfNoEntry: false })) mkdirSync(directory, { mode: 0o700 });
    if (!isRealDirectoryPath(directory)) {
      throw new UnsafeMediaDirectoryError('Unsafe app media directory.');
    }
  }
  return directory;
}

export function readLocalMedia(directory: string, name: string, limit: number): Buffer | undefined {
  return readVerifiedRegularFile(join(directory, name), { maxBytes: limit });
}

/** Strictly parse an untrusted `AppMediaDescriptor` returned by a read-only `mediaCommand` handler. */
export function parseSafeAudioDescriptor(raw: unknown): { dirs: string[]; file: string; ext: string } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const descriptor = raw as Partial<AppMediaDescriptor>;
  if (descriptor.kind !== 'audio') return undefined;
  const ext = typeof descriptor.ext === 'string' ? descriptor.ext.trim().toLowerCase() : '';
  if (!APP_MEDIA_AUDIO_EXTS.has(ext)) return undefined;
  const rawPath = typeof descriptor.path === 'string' ? descriptor.path : '';
  if (!rawPath || rawPath.length > 256 || rawPath.startsWith('/') || rawPath.includes('://') || /[\\\x00-\x1f?#]/.test(rawPath)) {
    return undefined;
  }
  const segments = rawPath.split('/');
  if (segments.length < 1 || segments.length > 4) return undefined;
  for (const segment of segments) {
    if (!SAFE_PATH_SEGMENT_RE.test(segment) || segment === '.' || segment === '..' || segment.includes('..')) {
      return undefined;
    }
  }
  const file = segments[segments.length - 1]!;
  if (extname(file).slice(1).toLowerCase() !== ext) return undefined;
  return { dirs: segments.slice(0, -1), file, ext };
}

/**
 * Safely read and magic-byte-verify an audio file described by an app's read-only
 * `mediaCommand` within `appsDataDir/<instanceId>/` (blocks traversal, URLs, symlinks,
 * hardlinks, size overflow, and spoofed MIME types).
 */
export function readVerifiedAppAudio(
  appsDataDir: string,
  instanceId: string,
  rawDescriptor: unknown,
  limit = APP_MEDIA_AUDIO_LIMIT,
): BinaryMedia | undefined {
  if (!INSTANCE_PATH_ID_RE.test(instanceId)) return undefined;
  const parsed = parseSafeAudioDescriptor(rawDescriptor);
  if (!parsed) return undefined;
  try {
    const dir = localMediaDirectory(appsDataDir, [instanceId, ...parsed.dirs]);
    const data = readLocalMedia(dir, parsed.file, limit);
    const mimeType = data && detectVerifiedAudioMime(data, parsed.ext);
    if (!data || !mimeType) return undefined;
    return new BinaryMedia(data, mimeType);
  } catch {
    return undefined;
  }
}

interface AudioProvider {
  appId: string;
  instanceId: string;
  command?: string;
  offlineIndex?: string;
}

/** Only the prefix list crosses into the browser. The server discovers owners and read commands afresh. */
export function chatMediaBindings(config: Config, instanceId: string, registry: AppRegistry = createConfigAppRegistry(config.appsDirectory)) {
  const app = config.apps[instanceId]?.app;
  const manifest = app && registry.get(app)?.manifest;
  const local = app === DEFAULT_LOCAL_CHAT_APP_ID;
  const rules: ChatMediaRules = { route: local ? 'local-chat' : 'composer', upload: [], audio: [], artwork: [] };
  if (manifest) for (const item of manifest.contributes?.media ?? []) {
    if (item.kind === 'upload') rules.upload.push(item.prefix);
  }
  // Keep old profiles readable without granting new Apps these prefixes.
  if (local && !rules.upload.length) rules.upload.push(...legacyMediaRules.upload);
  const enabled = new Map(Object.entries(config.apps).filter(([, value]) => value.enabled).map(([id, value]) => [id, value.app]));
  for (const entry of registry.list()) {
    if (!entry.traits.multiInstance && entry.manifest.defaultEnabled && !Object.hasOwn(config.apps, entry.id)) {
      enabled.set(entry.id, entry.id);
    }
    if (entry.origin !== 'builtin') continue;
    for (const item of entry.manifest.contributes?.media ?? []) {
      if (item.kind === 'artwork') rules.artwork.push(item.prefix);
    }
  }
  const producers = new Map<string, AudioProvider[]>();
  for (const [id, producer] of enabled) {
    if (!INSTANCE_PATH_ID_RE.test(id)) continue;
    const entry = registry.get(producer);
    if (!entry || entry.catalogError) continue;
    const declared = entry.manifest.contributes?.media;
    const references = declared ?? (entry.id === legacyVoice.appId ? [legacyVoice.rule] : []);
    for (const reference of references) {
      if (reference.kind !== 'audio') continue;
      const { prefix, view, offlineIndex } = reference;
      const owners = producers.get(prefix) ?? [];
      const command = entry.manifest.views?.find(candidate => candidate.id === view)?.mediaCommand;
      owners.push({ appId: entry.id, instanceId: id, command, offlineIndex });
      producers.set(prefix, owners);
    }
  }
  for (const [prefix, owners] of producers) {
    if (rules.artwork.includes(prefix) || rules.upload.includes(prefix)
      || owners.some(item => item.appId !== owners[0]!.appId)) {
      producers.delete(prefix);
    } else rules.audio.push(prefix);
  }
  return { rules, producers, enabled };
}

/** Check the confirmed action and the instance's retained social message, not just a guessed reference. */
export function authorizedChatMedia(db: DatabaseSync, instanceId: string, platform: string, accountId: string, ref: string, resource = false) {
  type Message = { direction: string; id: string; senderId: string; conversation: string; media?: { ref: string }[] };
  const messages = readSetting<Message[]>(db, `app:${instanceId}:messages`, []);
  const sent = db.prepare(`SELECT 1 FROM actions a WHERE status='success' AND chat_action IS NOT 0
    AND coalesce(json_extract(result,'$.redacted'),0)=0
    AND json_extract(result,'$.message_id')=? AND conversation=?
    AND EXISTS(SELECT 1 FROM json_each(a.result,'$.media') WHERE json_extract(value,'$.ref')=?)
    ${resource ? 'AND EXISTS(SELECT 1 FROM json_each(a.media_refs) WHERE value=?)' : ''}`);
  return messages.some(item => item.direction === 'outgoing' && item.senderId === accountId
    && item.conversation?.startsWith(`${platform}:${encodeURIComponent(accountId)}:`)
    && item.media?.some(media => media.ref === ref)
    && Boolean(sent.get(item.id, item.conversation, ref, ...(resource ? [ref] : []))));
}

/** An offline index is scoped to its own instance. A duplicate UUID is never resolved by iteration order. */
export function resolveAudioOwner(db: DatabaseSync, providers: AudioProvider[], ref: string) {
  const matches: { provider: AudioProvider; ext?: string }[] = [];
  for (const provider of providers) {
    if (!provider.offlineIndex) {
      matches.push({ provider });
      continue;
    }
    const library = readSetting<{ id: string; ext: string }[]>(db, `app:${provider.instanceId}:${provider.offlineIndex}`, []);
    if (!Array.isArray(library)) continue;
    for (const item of library) {
      if (item?.id === ref && APP_MEDIA_AUDIO_EXTS.has(item.ext)) matches.push({ provider, ext: item.ext });
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}
