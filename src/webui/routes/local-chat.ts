import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { setPrivateMode } from '../../platform-io.js';
import { dirname, extname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { appInstanceBinding } from '../../app-manager.js';
import { createConfigAppRegistry } from '../../config.js';
import { readSetting } from '../../store/queries.js';
import { encodeConversationKey } from '../conversations-life.js';
import {
  BinaryMedia,
  LOCAL_VOICE_REF_RE,
  UnsafeMediaDirectoryError,
  findAudioMediaView,
  hasAuthorizedLocalChatVoiceRef,
  localMediaDirectory,
  readLegacyLocalChatVoiceFallback,
  readLocalMedia,
} from '../app-media.js';
import type { Handler, Routes } from './registry.js';
import { decoded, HttpError, isPlainObject } from './http.js';
import { type Services, identityName, isDaemonOfflineError } from './context.js';
import type { AppViews } from './app-views.js';

// The management process handles bytes only. It never loads the Local Chat package
// or sends image data through the control socket (ADR-0020).
const LOCAL_IMAGE_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpe?g|webp|gif)$/i;
export const LOCAL_IMAGE_LIMIT = 5 * 1024 * 1024;

export function localImageType(data: Buffer) {
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (/^GIF8[79]a/.test(data.toString('latin1', 0, 6))) return 'image/gif';
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
}

function safeMediaDirectory(root: string, parts: string[], create = false): string {
  try {
    return localMediaDirectory(root, parts, create);
  } catch (error) {
    if (error instanceof UnsafeMediaDirectoryError) throw new HttpError(400, error.message);
    throw error;
  }
}

function stageLocalImage(root: string, instanceId: string, body: unknown) {
  if (!isPlainObject(body) || typeof body.mimeType !== 'string' || typeof body.dataBase64 !== 'string'
    || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(body.mimeType)) {
    throw new HttpError(400, 'Upload a PNG, JPEG, WebP or GIF image.');
  }
  const { mimeType, dataBase64, filename } = body;
  if (filename !== undefined && (typeof filename !== 'string' || filename.length > 255 || /[\\/\x00-\x1f]/.test(filename))) {
    throw new HttpError(400, 'Invalid image filename.');
  }
  const data = Buffer.from(dataBase64, 'base64');
  if (data.byteLength > LOCAL_IMAGE_LIMIT) throw new HttpError(413, 'Images must be at most 5 MiB.');
  if (!data.length || data.toString('base64') !== dataBase64 || localImageType(data) !== mimeType) {
    throw new HttpError(400, 'Invalid image data or MIME type mismatch.');
  }
  const staging = safeMediaDirectory(root, [instanceId, '.staging'], true);
  setPrivateMode(staging, 0o700);
  const expired = Date.now() - 10 * 60_000;
  for (const name of readdirSync(staging)) {
    if (!LOCAL_IMAGE_TOKEN.test(name)) continue;
    const path = join(staging, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.mtimeMs < expired) {
      try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }
  const token = randomUUID() + '.' + (mimeType === 'image/jpeg' ? 'jpg' : mimeType.slice(6));
  const file = join(staging, token);
  writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
  try { setPrivateMode(file, 0o600); }
  catch (error) { unlinkSync(file); throw error; }
  return { token, mimeType, bytes: data.byteLength, filename: filename?.trim() || token };
}

type LocalChatContext = Pick<Services, 'files' | 'paths' | 'callDaemon'> & {
  views: AppViews;
};

export function registerLocalChat(routes: Routes, ctx: LocalChatContext) {
  const { resolveStaticInstance, readDescriptorViaDaemon, rethrowManageConflict } = ctx.views;
  const localChat = (encodedId: string) => {
    const { instanceId, entry, enabled, raw, config } = resolveStaticInstance(decoded(encodedId));
    if (entry.id !== 'local-chat') {
      throw new HttpError(400, `App instance "${instanceId}" (${entry.id}) is not a local-chat instance.`);
    }
    if (!enabled) {
      throw new HttpError(409, `Local Chat instance "${instanceId}" is disabled.`);
    }
    const root = config?.appsDataDirectory ?? resolve(dirname(ctx.files.configPath),
      typeof raw.appsDataDirectory === 'string' && raw.appsDataDirectory.trim() ? raw.appsDataDirectory : 'data/apps');
    return { instanceId, entry, root, config, raw };
  };

  routes.on('POST', '/api/apps/:instanceId/local-chat/groups', async ({ params, body }) => {
    const { instanceId, entry, config } = localChat(params[0]!);
    const accountId = config?.apps[instanceId]?.accountId;
    if (!isPlainObject(body)) throw new HttpError(400, 'Request body must be a JSON object.');
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title || title.length > 64 || /[\x00-\x1f]/.test(title)) throw new HttpError(400, 'Invalid group name.');
    if (!config || !accountId || accountId !== body.accountId) throw new HttpError(409, 'Local Chat account changed.');
    try {
      const result = await ctx.callDaemon({
        args: ['apps', 'manage', '--expect-app', entry.id, '--expect-binding', appInstanceBinding(config, instanceId),
          instanceId, 'create_group', JSON.stringify({ title })],
      });
      if (!isPlainObject(result) || typeof result.roomId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(result.roomId)) {
        throw new HttpError(502, 'Invalid Local Chat group.');
      }
      return { key: encodeConversationKey(['local', instanceId, accountId, 'group', result.roomId]) };
    } catch (error) {
      if (error instanceof Error && error.message.includes('Unknown management command "create_group"')) {
        throw new HttpError(501, 'Update and reload Local Chat to create groups.');
      }
      if (isDaemonOfflineError(error)) throw new HttpError(503, 'The daemon is offline.');
      rethrowManageConflict(error);
    }
  });

  routes.on('POST', '/api/apps/:instanceId/local-chat/uploads', ({ params, body }) => {
    const { root, instanceId } = localChat(params[0]!);
    return stageLocalImage(root, instanceId, body);
  });

  routes.on('GET', '/api/apps/:instanceId/local-chat/media/:file', async ({ params }) => {
    const { root, instanceId, config } = localChat(params[0]!);
    const file = decoded(params[1]!);
    const account = config?.apps[instanceId]?.accountId;
    const missing = new HttpError(404, 'Local media not found.');
    if (!file || !account || !config || (!LOCAL_IMAGE_TOKEN.test(file) && !LOCAL_VOICE_REF_RE.test(file))) throw missing;
    let db: DatabaseSync | undefined;
    try {
      // Offline forget can remove evidence before the next App startup. Always
      // require the original event as well as the private file, even then.
      db = new DatabaseSync(ctx.paths().database, { readOnly: true });
      if (LOCAL_VOICE_REF_RE.test(file)) {
        if (!hasAuthorizedLocalChatVoiceRef(db, config, instanceId, file)) throw missing;
        const registry = createConfigAppRegistry(config.appsDirectory);
        for (const [id, inst] of Object.entries(config.apps)) {
          if (!inst.enabled) continue;
          const targetEntry = registry.get(inst.app);
          const audioView = targetEntry && findAudioMediaView(targetEntry);
          if (!targetEntry || !audioView?.mediaCommand) continue;
          try {
            return await readDescriptorViaDaemon(id, targetEntry.id, audioView.mediaCommand, file, config.appsDataDirectory);
          } catch (error) {
            if (error instanceof HttpError && (error.status === 404 || error.status === 409 || error.status === 503)) continue;
            throw error;
          }
        }
        const clip = readLegacyLocalChatVoiceFallback(db, config, file);
        if (!clip) throw missing;
        return clip;
      }
      const owner = readSetting<Record<string, { messageId: string }>>(db, `app:${instanceId}:uploadOwners`, {})[file];
      if (!owner || !db.prepare(`SELECT 1 FROM events e, json_each(e.payload, '$.images') image
        WHERE e.source_key=? AND json_extract(e.source,'$.instance')=? AND json_extract(image.value,'$.ref')=?`)
        .get(`adapter:local:${account}:msg:${owner.messageId}`, instanceId, `local-upload:${instanceId}:${file}`)) throw missing;
      const data = readLocalMedia(safeMediaDirectory(root, [instanceId, 'uploads']), file, LOCAL_IMAGE_LIMIT);
      const mimeType = data && localImageType(data);
      const ext = extname(file).slice(1).toLowerCase();
      if (!data || mimeType !== 'image/' + (ext === 'jpg' ? 'jpeg' : ext)) throw missing;
      return new BinaryMedia(data, mimeType);
    } catch { throw missing; }
    finally { db?.close(); }
  });

  // Only validated social fields cross the daemon boundary (ADR-0003).
  const sendLocalChat = async ({ params, body }: Parameters<Handler>[0], expectedBinding?: string) => {
    const { instanceId, entry, config, raw } = localChat(params[0]!);
    if (!isPlainObject(body)) throw new HttpError(400, 'Request body must be a JSON object.');
    const tokens = body.uploadTokens === undefined ? [] : body.uploadTokens;
    if (!Array.isArray(tokens) || tokens.length > 4 || new Set(tokens).size !== tokens.length
      || tokens.some(item => typeof item !== 'string' || !LOCAL_IMAGE_TOKEN.test(item))) {
      throw new HttpError(400, 'Provide at most four distinct image tokens.');
    }
    if (body.text !== undefined && typeof body.text !== 'string') throw new HttpError(400, 'Message text must be a string.');
    const text = body.text?.trim() ?? '';
    if (!text && !tokens.length) throw new HttpError(400, 'Provide text or an image.');
    if (text.length > 4000) throw new HttpError(400, 'Message text must be at most 4000 characters.');

    const payload: Record<string, unknown> = { text };
    if (tokens.length) payload.uploadTokens = tokens;
    if (body.roomType !== undefined) {
      if (body.roomType !== 'private' && body.roomType !== 'group') throw new HttpError(400, 'Invalid roomType.');
      payload.roomType = body.roomType;
    }
    if (body.addressed !== undefined) {
      if (typeof body.addressed !== 'boolean') throw new HttpError(400, 'Invalid addressed flag.');
      payload.addressed = body.addressed;
    }
    if (text.includes(`@${identityName(config, raw)}`)) payload.addressed = true;
    for (const [field, maxLen, pattern] of [
      ['roomId', 64, /^[a-zA-Z0-9_-]{1,64}$/],
      ['senderId', 64, /^[a-zA-Z0-9_-]{1,64}$/],
      ['senderName', 64, null],
    ] as const) {
      if (body[field] === undefined || body[field] === null) continue;
      if (typeof body[field] !== 'string') throw new HttpError(400, `${field} must be a string.`);
      const value = body[field].trim();
      if (value.length > maxLen || /[\0\r\n]/.test(value) || (value && pattern && !pattern.test(value))) {
        throw new HttpError(400, `Invalid ${field}.`);
      }
      if (value) payload[field] = value;
    }

    try {
      return await ctx.callDaemon({
        args: ['apps', 'manage', '--expect-app', entry.id,
          ...(expectedBinding ? ['--expect-binding', expectedBinding] : []),
          instanceId, 'send', JSON.stringify(payload)],
      });
    } catch (error) {
      if (isDaemonOfflineError(error)) {
        throw new HttpError(
          503,
          'The daemon is offline. Start it to send Local Chat messages. / 请启动常驻进程后发送本地对话消息。',
        );
      }
      rethrowManageConflict(error);
    }
  };

  routes.on('POST', '/api/apps/:instanceId/local-chat', sendLocalChat);

  return { sendLocalChat, stage: (id: string, data: unknown) => stageLocalImage(localChat(id).root, id, data) };
}
export type LocalChat = ReturnType<typeof registerLocalChat>;
