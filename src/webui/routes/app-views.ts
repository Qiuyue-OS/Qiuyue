import { dirname, resolve } from 'node:path';
import { appActionRevision, appInstanceBinding } from '../../app-manager.js';
import { createConfigAppRegistry, type Config } from '../../config.js';
import { errorText } from '../../domain.js';
import { MANAGE_COMMAND_PATTERN, VIEW_ID_PATTERN, VIEW_MANAGE_COMMAND_PATTERN } from '../../app-manifest.js';
import {
  type BinaryMedia,
  INSTANCE_PATH_ID_RE,
  LOCAL_VOICE_REF_RE,
  findAudioMediaView,
  isLegacyVoiceCompatApp,
  isValidAppMediaId,
  readLegacyVoiceCompatClip,
  readVerifiedAppAudio,
} from '../app-media.js';
import type { Routes } from './registry.js';
import { decoded, HttpError, isPlainObject } from './http.js';
import { type Services, isDaemonOfflineError } from './context.js';

const MAX_APP_READ_LIMIT = 65_536;

type AppViewsContext = Pick<Services, 'files' | 'current' | 'paths' | 'callDaemon'>;

export function registerAppViews(routes: Routes, ctx: AppViewsContext) {
  const resolveStaticInstance = (rawInstanceId: string | undefined) => {
    if (!rawInstanceId || rawInstanceId === 'all' || rawInstanceId.includes('__') || !INSTANCE_PATH_ID_RE.test(rawInstanceId)) {
      throw new HttpError(400, 'Invalid app instance ID.');
    }
    const { raw, config } = ctx.current();
    const appsDir = config?.appsDirectory ?? resolve(dirname(ctx.files.configPath), typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
    // Strictly static discovery (`app.json` only — ADR-0020: never executes external app code).
    const registry = createConfigAppRegistry(appsDir);
    const rawAppsObj: Record<string, unknown> = isPlainObject(raw.apps) ? raw.apps : {};
    const cfgEntry = config?.apps[rawInstanceId];
    let appId: string | undefined;
    let enabled = false;

    if (cfgEntry) {
      appId = cfgEntry.app;
      enabled = cfgEntry.enabled;
    } else if (Object.hasOwn(rawAppsObj, rawInstanceId)) {
      const rawEntry = rawAppsObj[rawInstanceId];
      if (typeof rawEntry === 'boolean') {
        appId = rawInstanceId;
        enabled = rawEntry;
      } else if (isPlainObject(rawEntry)) {
        appId = typeof rawEntry.app === 'string' && rawEntry.app.trim() ? rawEntry.app.trim() : rawInstanceId;
        enabled = typeof rawEntry.enabled === 'boolean' ? rawEntry.enabled : true;
      } else {
        appId = rawInstanceId;
        enabled = false;
      }
    } else {
      const singleton = registry.get(rawInstanceId);
      if (singleton && !singleton.traits.multiInstance && singleton.manifest.defaultEnabled === true) {
        appId = singleton.id;
        enabled = true;
      }
    }

    if (!appId) throw new HttpError(404, `Unknown app instance "${rawInstanceId}".`);
    const entry = registry.get(appId);
    if (!entry) {
      const regError = registry.error(appId);
      if (regError) throw new HttpError(400, `Invalid manifest for app "${appId}": ${regError}`);
      throw new HttpError(404, `Unknown app "${appId}" for instance "${rawInstanceId}".`);
    }
    return { instanceId: rawInstanceId, appId: entry.id, enabled, entry, raw, config };
  };

  const rethrowManageConflict = (error: unknown): never => {
    const message = errorText(error);
    if (message.includes('does not match expected app') || message.includes('is unavailable for management')) {
      throw new HttpError(409, `${message} / 请先重载或重启常驻进程后再试。`);
    }
    throw error;
  };

  const viewAppInstance = async ({ params, url }: { params: string[]; url: URL }) => {
    const instanceId = decoded(params[0]!);
    const viewId = decoded(params[1]!);
    if (!instanceId) throw new HttpError(400, 'Invalid app instance ID.');
    if (!viewId || !VIEW_ID_PATTERN.test(viewId)) throw new HttpError(400, 'Invalid view ID.');
    if (url.searchParams.has('command') || url.searchParams.has('manageCommand')) {
      throw new HttpError(400, 'Arbitrary management commands are not allowed; views use only manifest-declared commands.');
    }

    const { entry } = resolveStaticInstance(instanceId);
    const view = (entry.manifest.views ?? []).find(candidate => candidate.id === viewId);
    if (!view) throw new HttpError(404, `View "${viewId}" is not declared by app "${entry.id}".`);
    if (!MANAGE_COMMAND_PATTERN.test(view.manageCommand) || !VIEW_MANAGE_COMMAND_PATTERN.test(view.manageCommand)) {
      throw new HttpError(
        400,
        `Manifest manageCommand "${view.manageCommand}" for view "${viewId}" is not an allowed read-only command. / 视图 "${viewId}" 声明的 manageCommand "${view.manageCommand}" 不是允许的只读命令。`,
      );
    }

    const viewArgs: Record<string, unknown> = {};
    if (url.searchParams.has('query')) {
      const query = url.searchParams.get('query') ?? '';
      if (query.length > 200 || query.includes('\0')) throw new HttpError(400, 'Invalid query parameter.');
      if (query) viewArgs.query = query;
    }
    if (url.searchParams.has('limit')) {
      const rawLimit = url.searchParams.get('limit') ?? '';
      const limit = Number(rawLimit);
      if (!rawLimit.trim() || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
        throw new HttpError(400, 'limit must be an integer between 1 and 200.');
      }
      viewArgs.limit = limit;
    }
    if (url.searchParams.has('offset')) {
      const rawOffset = url.searchParams.get('offset') ?? '';
      const offset = Number(rawOffset);
      if (!rawOffset.trim() || !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
        throw new HttpError(400, 'offset must be a non-negative integer (<= 100000).');
      }
      viewArgs.offset = offset;
    }
    if (url.searchParams.has('id')) {
      const id = url.searchParams.get('id') ?? '';
      if (id.length > 256 || id.includes('\0')) throw new HttpError(400, 'Invalid id parameter.');
      if (id) viewArgs.id = id;
    }
    if (url.searchParams.has('roomId')) {
      const roomId = url.searchParams.get('roomId') ?? '';
      if (roomId.length > 64 || /[\0\r\n]/.test(roomId)) throw new HttpError(400, 'Invalid roomId parameter.');
      if (roomId) viewArgs.roomId = roomId;
    }

    try {
      const data = await ctx.callDaemon({
        args: ['apps', 'manage', '--read-only', '--expect-app', entry.id, instanceId, view.manageCommand, JSON.stringify(viewArgs)],
      });
      return { instanceId, appId: entry.id, view, data };
    } catch (error) {
      if (isDaemonOfflineError(error)) {
        throw new HttpError(
          503,
          'The daemon is offline. Start it to view app content. / 请启动常驻进程后查看应用内容。',
        );
      }
      rethrowManageConflict(error);
    }
  };

  const readAppInstanceItem = async ({ params, url }: { params: string[]; url: URL }) => {
    const instanceId = decoded(params[0]!);
    if (!instanceId) throw new HttpError(400, 'Invalid app instance ID.');
    if (url.searchParams.has('command') || url.searchParams.has('manageCommand')) {
      throw new HttpError(400, 'Arbitrary management commands are not allowed; this endpoint only invokes read-only "read".');
    }

    const { entry } = resolveStaticInstance(instanceId);
    const rawPath = url.searchParams.get('path') ?? url.searchParams.get('id') ?? '';
    if (!rawPath || rawPath.length > 256 || /[\0\r\n\\]/.test(rawPath) || rawPath.startsWith('/')) {
      throw new HttpError(400, 'A safe relative path parameter is required.');
    }
    if (rawPath.split('/').some(seg => !seg || seg === '.' || seg === '..' || seg.includes('..'))) {
      throw new HttpError(400, 'path must not contain traversal or empty segments.');
    }

    const readArgs: Record<string, unknown> = { path: rawPath };
    if (url.searchParams.has('offset')) {
      const rawOffset = url.searchParams.get('offset') ?? '';
      const offset = Number(rawOffset);
      if (!rawOffset.trim() || !Number.isSafeInteger(offset) || offset < 0 || offset > 10_000_000) {
        throw new HttpError(400, 'offset must be a non-negative integer.');
      }
      readArgs.offset = offset;
    }
    if (url.searchParams.has('limit')) {
      const rawLimit = url.searchParams.get('limit') ?? '';
      const limit = Number(rawLimit);
      if (!rawLimit.trim() || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_APP_READ_LIMIT) {
        throw new HttpError(400, `limit must be an integer between 1 and ${MAX_APP_READ_LIMIT}.`);
      }
      readArgs.limit = limit;
    }

    try {
      // Strictly passes `--read-only` and hardcoded command `read` so non-read-only commands can never execute.
      const data = await ctx.callDaemon({
        args: ['apps', 'manage', '--read-only', '--expect-app', entry.id, instanceId, 'read', JSON.stringify(readArgs)],
      });
      return { instanceId, appId: entry.id, data };
    } catch (error) {
      if (isDaemonOfflineError(error)) {
        throw new HttpError(
          503,
          'The daemon is offline. Start it to read app items. / 请启动常驻进程后读取内容。',
        );
      }
      const message = errorText(error);
      if (message.includes('is not read-only')) {
        throw new HttpError(403, message);
      }
      if (message.includes('Unknown management command') || message.includes('does not exist')) {
        throw new HttpError(404, message);
      }
      rethrowManageConflict(error);
    }
  };

  const appsDataDirectoryFor = (config: Config | undefined, raw: Record<string, any>) => config?.appsDataDirectory ?? resolve(
    dirname(ctx.files.configPath),
    typeof raw.appsDataDirectory === 'string' && raw.appsDataDirectory.trim() ? raw.appsDataDirectory.trim() : 'data/apps',
  );

  const readDescriptorViaDaemon = async (
    instanceId: string,
    appId: string,
    mediaCommand: string,
    mediaId: string,
    appsDataDir: string,
  ): Promise<BinaryMedia> => {
    let descriptor: unknown;
    try {
      descriptor = await ctx.callDaemon({
        args: ['apps', 'manage', '--read-only', '--expect-app', appId, instanceId, mediaCommand, JSON.stringify({ id: mediaId })],
      });
    } catch (error) {
      if (isDaemonOfflineError(error)) {
        throw new HttpError(
          503,
          'The daemon is offline. Start it to stream app media. / 请启动常驻进程后播放应用媒体。',
        );
      }
      const message = errorText(error);
      if (message.includes('is not read-only')) throw new HttpError(403, message);
      if (message.includes('Unknown management command') || message.includes('does not exist')) throw new HttpError(404, message);
      rethrowManageConflict(error);
    }
    const media = readVerifiedAppAudio(appsDataDir, instanceId, descriptor);
    if (!media) throw new HttpError(404, 'Media item not found.');
    return media;
  };

  const readAppViewMedia = async ({ params, url }: { params: string[]; url: URL }) => {
    if (url.searchParams.has('command') || url.searchParams.has('manageCommand') || url.searchParams.has('mediaCommand')) {
      throw new HttpError(400, 'Arbitrary management commands are not allowed; views use only manifest-declared commands.');
    }
    const instanceId = decoded(params[0]!);
    const viewId = decoded(params[1]!);
    const mediaId = decoded(params[2]!);
    if (!instanceId) throw new HttpError(400, 'Invalid app instance ID.');
    if (!viewId || !VIEW_ID_PATTERN.test(viewId)) throw new HttpError(400, 'Invalid view ID.');
    if (!isValidAppMediaId(mediaId)) throw new HttpError(400, 'Invalid media ID.');

    const { entry, config, raw } = resolveStaticInstance(instanceId);
    const view = (entry.manifest.views ?? []).find(candidate => candidate.id === viewId);
    if (!view) throw new HttpError(404, `View "${viewId}" is not declared by app "${entry.id}".`);
    if (!view.mediaCommand) throw new HttpError(404, `View "${viewId}" does not declare read-only media access.`);
    if (!MANAGE_COMMAND_PATTERN.test(view.mediaCommand) || !VIEW_MANAGE_COMMAND_PATTERN.test(view.mediaCommand)) {
      throw new HttpError(400, `Manifest mediaCommand "${view.mediaCommand}" for view "${viewId}" is not an allowed read-only command.`);
    }
    return readDescriptorViaDaemon(instanceId, entry.id, view.mediaCommand, mediaId, appsDataDirectoryFor(config, raw));
  };

  // Legacy `/api/apps/:instanceId/voice/:voiceId` route: delegates to the generic read-only
  // media contract whenever declared & online, and isolates pre-mediaCommand / offline compatibility.
  const readLegacyVoiceRoute = async ({ params }: { params: string[] }) => {
    const { instanceId, entry, config, raw } = resolveStaticInstance(decoded(params[0]!));
    const audioView = findAudioMediaView(entry);
    const isLegacyVoice = isLegacyVoiceCompatApp(entry);
    if (!audioView && !isLegacyVoice) {
      throw new HttpError(400, `App instance "${instanceId}" (${entry.id}) does not expose voice audio.`);
    }
    const voiceId = decoded(params[1]!);
    if (!voiceId || !LOCAL_VOICE_REF_RE.test(voiceId)) {
      throw new HttpError(400, 'Invalid voice clip ID (expected voice:<uuid>).');
    }
    const appsDataDir = appsDataDirectoryFor(config, raw);
    if (audioView?.mediaCommand && MANAGE_COMMAND_PATTERN.test(audioView.mediaCommand) && VIEW_MANAGE_COMMAND_PATTERN.test(audioView.mediaCommand)) {
      try {
        return await readDescriptorViaDaemon(instanceId, entry.id, audioView.mediaCommand, voiceId, appsDataDir);
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 503 && isLegacyVoice)) throw error;
      }
    }
    const legacy = isLegacyVoice
      ? readLegacyVoiceCompatClip({ databasePath: ctx.paths().database, appsDataDir, instanceId, voiceId })
      : undefined;
    if (!legacy) throw new HttpError(404, 'Voice clip not found.');
    return legacy;
  };

  routes.on('POST', '/api/apps/:instanceId/actions/:actionId', async ({ params, body, url }) => {
    const id = decoded(params[1]!);
    if (!id || !VIEW_ID_PATTERN.test(id) || url.search || !isPlainObject(body)
      || typeof body.hash !== 'string' || typeof body.revision !== 'string' || Object.keys(body).length !== 2) {
      throw new HttpError(400, 'An action ID, configuration hash and action revision are required.');
    }
    ctx.files.guardConfig(body.hash);
    const { instanceId, entry, config, enabled } = resolveStaticInstance(decoded(params[0]!));
    if (!entry.manifest.contributes?.actions?.some(action => action.id === id)) {
      throw new HttpError(404, 'App action not found.');
    }
    if (!config || !enabled || body.revision !== appActionRevision(entry.manifest)) {
      throw new HttpError(409, 'App action unavailable or changed. Refresh the Apps page.');
    }
    try {
      await ctx.callDaemon({
        args: ['apps', 'action', instanceId, id, appInstanceBinding(config, instanceId), body.revision],
      });
      return { ok: true };
    } catch (error) {
      if (isDaemonOfflineError(error)) throw new HttpError(503, 'The daemon is offline.');
      if (errorText(error) === 'App action unavailable or changed.') {
        throw new HttpError(409, 'App action unavailable or changed. Reload the App or restart the daemon.');
      }
      throw new HttpError(502, 'App action could not be confirmed. Check the App before retrying.');
    }
  });

  routes.on('GET', '/api/apps/:instanceId/view/:viewId/media/:mediaId', readAppViewMedia);
  routes.on('GET', '/api/apps/:instanceId/view/:viewId', viewAppInstance);
  routes.on('GET', '/api/apps/:instanceId/read', readAppInstanceItem);
  routes.on('GET', '/api/apps/:instanceId/voice/:voiceId', readLegacyVoiceRoute);

  return { resolveStaticInstance, readDescriptorViaDaemon, rethrowManageConflict };
}
export type AppViews = ReturnType<typeof registerAppViews>;
