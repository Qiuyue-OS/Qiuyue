import { localImageType } from '../../media-signatures.js';
export { localImageType } from '../../media-signatures.js';
import { randomUUID } from 'node:crypto';
import { conversationRef } from '../../identity.js';
import { lstatSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { setPrivateMode } from '../../platform-io.js';
import { extname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chatComposer, DEFAULT_LOCAL_CHAT_APP_ID } from '../../chat-composer.js';
import { appComposerBinding, appInstanceBinding } from '../../app-manager.js';
import { readResourcePreview } from '../../store/resource-works.js';
import { chatMediaReference, imageToken as LOCAL_IMAGE_TOKEN } from '../public/media-reference.js';
import { readSetting } from '../../store/queries.js';
import { encodeConversationKey } from '../conversations-life.js';
import {
  BinaryMedia,
  UnsafeMediaDirectoryError,
  authorizedChatMedia,
  chatMediaBindings,
  resolveAudioOwner,
  readVerifiedAppAudio,
  localMediaDirectory,
  readLocalMedia,
} from '../app-media.js';
import type { Handler, Routes } from './registry.js';
import { decoded, HttpError, isPlainObject } from './http.js';
import { type Services, identityName, isDaemonOfflineError } from './context.js';
import type { AppViews } from './app-views.js';

// The management process handles bytes only. It never loads the Local Chat package
// or sends image data through the control socket (ADR-0020).
export const LOCAL_IMAGE_LIMIT = 5 * 1024 * 1024;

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
  const localChat = (encodedId: string, generic = false) => {
    const { instanceId, entry, enabled, raw, config, registry } = resolveStaticInstance(decoded(encodedId));
    const composer = generic ? entry.manifest.contributes?.composer
      : entry.id === DEFAULT_LOCAL_CHAT_APP_ID && chatComposer(entry.id, entry.manifest);
    if (!composer) throw new HttpError(400, 'This App does not support the requested chat interface.');
    if (!enabled) {
      throw new HttpError(409, `Chat instance "${instanceId}" is disabled.`);
    }
    const root = config?.appsDataDirectory ?? ctx.files.appsDataDirectory(raw);
    return { instanceId, entry, root, config, raw, composer, registry };
  };

  const target = (encodedId: string, body: unknown, generic: boolean) => {
    const chat = localChat(encodedId, generic);
    const { config, instanceId, entry } = chat;
    if (!generic) return { ...chat, guard: [] };
    if (!config) throw new HttpError(409, 'Check the chat configuration.');
    const expected = appComposerBinding(config, instanceId, entry.manifest);
    if (!isPlainObject(body) || body.binding !== expected) {
      throw new HttpError(409, 'Chat account or App changed. Refresh before sending.');
    }
    return { ...chat, guard: ['--expect-composer', expected] };
  };

  const createGroup = async ({ params, body }: Parameters<Handler>[0], generic = false) => {
    const { instanceId, entry, config, composer, guard } = target(params[0]!, body, generic);
    if (!composer.groups) throw new HttpError(400, 'This chat does not support groups.');
    const accountId = config?.apps[instanceId]?.accountId;
    if (!isPlainObject(body)) throw new HttpError(400, 'Request body must be a JSON object.');
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title || title.length > 64 || /[\x00-\x1f]/.test(title)) throw new HttpError(400, 'Invalid group name.');
    const platform = entry.traits.account?.platform;
    if (!config || !platform || !accountId || accountId !== body.accountId) throw new HttpError(409, 'Chat account changed.');
    try {
      const result = await ctx.callDaemon({
        args: ['apps', 'manage', '--expect-app', entry.id, ...(generic ? guard : ['--expect-binding', appInstanceBinding(config, instanceId)]),
          instanceId, 'create_group', JSON.stringify({ title })],
      });
      if (!isPlainObject(result) || typeof result.roomId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(result.roomId)) {
        throw new HttpError(502, 'Invalid chat group.');
      }
      return { key: encodeConversationKey([platform, instanceId, accountId, 'group', result.roomId]) };
    } catch (error) {
      if (error instanceof Error && error.message.includes('Unknown management command "create_group"')) {
        throw new HttpError(501, 'Update and reload the App to create groups.');
      }
      if (isDaemonOfflineError(error)) throw new HttpError(503, 'The daemon is offline.');
      rethrowManageConflict(error);
    }
  };

  const stage = ({ params, body }: Parameters<Handler>[0], generic = false) => {
    const { root, instanceId, composer } = target(params[0]!, body, generic);
    if (!composer.imageUploads) throw new HttpError(400, 'This chat does not support image uploads.');
    return stageLocalImage(root, instanceId, body);
  };

  const readMedia = async ({ params }: Parameters<Handler>[0], generic = false) => {
    const { root, instanceId, config, entry, composer, registry } = localChat(params[0]!, generic);
    const file = decoded(params[1]!);
    const account = config?.apps[instanceId]?.accountId;
    const platform = entry.traits.account?.platform;
    const missing = new HttpError(404, 'Chat media not found.');
    if (!file || !account || !platform || !config) throw missing;
    const { rules, producers, enabled } = chatMediaBindings(config, instanceId, registry);
    let db: DatabaseSync | undefined;
    try {
      // Always require retained evidence. A file or an untrusted App view cannot authorize a preview.
      db = new DatabaseSync(ctx.paths().database, { readOnly: true });
      const reference = chatMediaReference(file, instanceId, rules);
      if (reference?.kind === 'resource' || reference?.kind === 'audio') {
        const resource = reference.kind === 'resource';
        if (!authorizedChatMedia(db, instanceId, platform, account, file, resource)) throw missing;
        if (resource) {
          const owner = db.prepare('SELECT app,instance FROM app_resources WHERE id=?').get(file);
          const preview = owner && enabled.get(String(owner.instance)) === owner.app && readResourcePreview(db, file);
          if (!preview) throw missing;
          return new BinaryMedia(preview.data, preview.mimeType);
        }
        const resolved = resolveAudioOwner(db, producers.get(reference.prefix) ?? [], file);
        if (!resolved) throw missing;
        const { provider, ext } = resolved;
        if (ext) {
          const clip = readVerifiedAppAudio(root, provider.instanceId, { kind: 'audio', path: reference.token + '.' + ext, ext });
          if (!clip) throw missing;
          return clip;
        }
        if (!provider.command) throw missing;
        const clip = await readDescriptorViaDaemon(provider.instanceId, provider.appId, provider.command, file,
          root, appInstanceBinding(config, provider.instanceId));
        if (!authorizedChatMedia(db, instanceId, platform, account, file)) throw missing;
        return clip;
      }
      if (!composer.imageUploads || !LOCAL_IMAGE_TOKEN.test(file)) throw missing;
      const owner = readSetting<Record<string, { messageId: string; conversation: string }>>(db, `app:${instanceId}:uploadOwners`, {})[file];
      if (!owner || !owner.conversation?.startsWith(`${platform}:${encodeURIComponent(account)}:`)) throw missing;
      const original = db.prepare(`SELECT 1 FROM events e, json_each(e.payload, '$.images') image
        WHERE e.kind='message' AND e.conversation_ref=? AND json_extract(e.source,'$.instance')=?
        AND CAST(json_extract(e.source,'$.messageId') AS TEXT)=? AND json_extract(image.value,'$.ref')=?
        ${rules.route === 'local-chat' ? 'AND e.source_key=?' : ''}`);
      const key = rules.route === 'local-chat' ? [`adapter:${platform}:${account}:msg:${owner.messageId}`] : [];
      if (!rules.upload.some(prefix => original.get(owner.conversation, instanceId, owner.messageId, `${prefix}:${instanceId}:${file}`, ...key))) throw missing;
      const data = readLocalMedia(safeMediaDirectory(root, [instanceId, 'uploads']), file, LOCAL_IMAGE_LIMIT);
      const mimeType = data && localImageType(data);
      const ext = extname(file).slice(1).toLowerCase();
      if (!data || mimeType !== 'image/' + (ext === 'jpg' ? 'jpeg' : ext)) throw missing;
      return new BinaryMedia(data, mimeType);
    } catch { throw missing; }
    finally { db?.close(); }
  };
  routes.on('GET', '/api/apps/:instanceId/local-chat/media/:file', readMedia);
  routes.on('GET', '/api/apps/:instanceId/composer/media/:file', req => readMedia(req, true));

  // Only validated social fields cross the daemon boundary (ADR-0003).
  const sendLocalChat = async ({ params, body }: Parameters<Handler>[0], expectedBinding?: string, generic = false) => {
    const { instanceId, entry, config, raw, composer, guard } = target(params[0]!, body, generic);
    if (!isPlainObject(body)) throw new HttpError(400, 'Request body must be a JSON object.');
    const tokens = body.uploadTokens === undefined ? [] : body.uploadTokens;
    if (!Array.isArray(tokens) || tokens.length > 4 || new Set(tokens).size !== tokens.length
      || tokens.some(item => typeof item !== 'string' || !LOCAL_IMAGE_TOKEN.test(item))) {
      throw new HttpError(400, 'Provide at most four distinct image tokens.');
    }
    if (tokens.length && !composer.imageUploads) throw new HttpError(400, 'This chat does not support image uploads.');
    if (body.roomType === 'group' && !composer.groups) throw new HttpError(400, 'This chat does not support groups.');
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

    const accountId = config?.apps[instanceId]?.accountId;
    const platform = entry.traits.account?.platform;
    const destination = accountId && platform && typeof payload.roomId === 'string'
      && (payload.roomType === 'group' || payload.roomType === 'private')
      ? conversationRef({ accountId, platform }, payload.roomType, payload.roomId) : undefined;
    if (generic && !destination) throw new HttpError(400, 'A chat room ID and type are required.');
    try {
      const receipt = await ctx.callDaemon({
        args: ['apps', 'manage', '--expect-app', entry.id,
          ...(expectedBinding ? ['--expect-binding', expectedBinding] : guard),
          instanceId, 'send', JSON.stringify(payload)],
      });
      if (!generic) return receipt;
      // Only a matching acknowledgement can settle this draft. No arbitrary
      // App return fields become part of an operator-facing chat response.
      if (!isPlainObject(receipt) || receipt.ok !== true || receipt.conversation !== destination
        || receipt.roomId !== payload.roomId || receipt.roomType !== payload.roomType
        || typeof receipt.messageId !== 'string' || !receipt.messageId.trim()) {
        throw new HttpError(502, 'Delivery is unconfirmed. Check the conversation before resending.');
      }
      return { ok: true, messageId: receipt.messageId, conversation: destination, roomId: payload.roomId, roomType: payload.roomType };
    } catch (error) {
      if (isDaemonOfflineError(error)) {
        throw new HttpError(
          503,
          'The daemon is offline. Start it to send messages. / 请启动常驻进程后发送消息。',
        );
      }
      rethrowManageConflict(error);
    }
  };

  routes.on('POST', '/api/apps/:instanceId/composer', request => sendLocalChat(request, undefined, true));
  routes.on('POST', '/api/apps/:instanceId/composer/groups', request => createGroup(request, true));
  routes.on('POST', '/api/apps/:instanceId/composer/uploads', request => stage(request, true));
  // Existing bookmarks, operator clients and limited paired sessions are
  // bound to Local Chat. They cannot address another composer.
  routes.on('POST', '/api/apps/:instanceId/local-chat', sendLocalChat);
  routes.on('POST', '/api/apps/:instanceId/local-chat/groups', createGroup);
  routes.on('POST', '/api/apps/:instanceId/local-chat/uploads', stage);

  return { sendLocalChat, stage: (id: string, data: unknown) => stageLocalImage(localChat(id).root, id, data) };
}
export type LocalChat = ReturnType<typeof registerLocalChat>;
