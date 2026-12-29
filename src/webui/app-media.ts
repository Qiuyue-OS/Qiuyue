import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { extname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AppDeclarativeView, AppMediaDescriptor } from '@qiuyue-os/app-sdk';
import type { AppRegistryEntry } from '../app-registry.js';
import type { Config } from '../config.js';
import { readSetting } from '../store/queries.js';
import { isRealDirectoryPath, readVerifiedRegularFile } from './fs-guards.js';

export const APP_MEDIA_AUDIO_LIMIT = 12_000_000;
export const APP_MEDIA_AUDIO_EXTS = new Set(['mp3', 'ogg', 'wav', 'flac']);
export const APP_MEDIA_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const LOCAL_VOICE_REF_RE = /^voice:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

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

export function detectVerifiedAudioMime(data: Buffer, ext: string): string | undefined {
  if (!data.byteLength || !APP_MEDIA_AUDIO_EXTS.has(ext)) return;
  const header = data.toString('latin1', 0, Math.min(12, data.byteLength));
  if (ext === 'wav' && data.byteLength >= 12 && header.startsWith('RIFF') && header.endsWith('WAVE')) return 'audio/wav';
  if (ext === 'ogg' && header.startsWith('OggS')) return 'audio/ogg';
  if (ext === 'flac' && header.startsWith('fLaC')) return 'audio/flac';
  if (ext === 'mp3' && (header.startsWith('ID3') || (data.byteLength >= 2 && data[0] === 0xff && (data[1]! & 0xe0) === 0xe0))) {
    return 'audio/mpeg';
  }
  return undefined;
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

export function findAudioMediaView(entry: AppRegistryEntry): AppDeclarativeView | undefined {
  return (entry.manifest.views ?? []).find(view => view.layout === 'audio' && typeof view.mediaCommand === 'string');
}

// ============================================================================
// Isolated legacy compatibility boundary for pre-mediaCommand `voice-tts`
// packages and offline `/api/apps/:instanceId/voice/:voiceId` links.
// No other WebUI server module may reference `voice-tts` IDs or `app:*:library`.
// ============================================================================

const LEGACY_VOICE_APP_ID = 'voice-tts';

export function isLegacyVoiceCompatApp(entry: Pick<AppRegistryEntry, 'id'>): boolean {
  return entry.id === LEGACY_VOICE_APP_ID;
}

export function readLegacyVoiceCompatClip(options: {
  databasePath: string;
  appsDataDir: string;
  instanceId: string;
  voiceId: string;
}): BinaryMedia | undefined {
  const { databasePath, appsDataDir, instanceId, voiceId } = options;
  const uuid = LOCAL_VOICE_REF_RE.exec(voiceId)?.[1];
  if (!uuid || !INSTANCE_PATH_ID_RE.test(instanceId) || !existsSync(databasePath)) return undefined;

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    const library = readSetting<{ id: string; ext: string }[]>(db, `app:${instanceId}:library`, []);
    const clip = library.find(item => item.id === voiceId);
    if (!clip || !APP_MEDIA_AUDIO_EXTS.has(clip.ext)) return undefined;
    return readVerifiedAppAudio(appsDataDir, instanceId, {
      path: `${uuid}.${clip.ext}`,
      kind: 'audio',
      ext: clip.ext,
    });
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

/** Verify that a Local Chat instance actually sent `ref`, then resolve audio via generic media contract or isolated legacy fallback. */
export function hasAuthorizedLocalChatVoiceRef(db: DatabaseSync, config: Config, instanceId: string, ref: string): boolean {
  const uuid = LOCAL_VOICE_REF_RE.exec(ref)?.[1];
  const account = config.apps[instanceId]?.accountId;
  if (!uuid || !account) return false;
  type Message = { direction: string; id: string; conversation: string; media?: { ref: string }[] };
  const messages = readSetting<Message[]>(db, `app:${instanceId}:messages`, []);
  const sent = db.prepare("SELECT 1 FROM actions WHERE status='success' AND json_extract(result,'$.message_id')=? AND conversation=?");
  return messages.some(item => item.direction === 'outgoing'
    && item.conversation?.startsWith(`local:${account}:`)
    && item.media?.some(media => media.ref === ref)
    && Boolean(sent.get(item.id, item.conversation)));
}

export function readLegacyLocalChatVoiceFallback(db: DatabaseSync, config: Config, ref: string): BinaryMedia | undefined {
  const uuid = LOCAL_VOICE_REF_RE.exec(ref)?.[1];
  if (!uuid) return undefined;
  for (const [id, instance] of Object.entries(config.apps)) {
    if (!instance.enabled || instance.app !== LEGACY_VOICE_APP_ID || !INSTANCE_PATH_ID_RE.test(id)) continue;
    const library = readSetting<{ id: string; ext: string }[]>(db, `app:${id}:library`, []);
    const ext = library.find(clip => clip.id === ref)?.ext;
    if (!ext || !APP_MEDIA_AUDIO_EXTS.has(ext)) continue;
    const media = readVerifiedAppAudio(config.appsDataDirectory, id, {
      path: `${uuid}.${ext}`,
      kind: 'audio',
      ext,
    });
    if (media) return media;
  }
  return undefined;
}
