import { join } from 'node:path';
import { loadAppManifestFromDir } from '../../app-manifest.js';
import {
  ConversationNotFoundError,
  decodeConversationKey,
  RevisionMismatchError,
  listConversationsReadOnly,
  readAutonomousLifeFeed,
  readConversationMessagesReadOnly,
} from '../conversations-life.js';
import { BinaryMedia } from '../app-media.js';
import { checkConversationImageUrl, conversationImageTarget, effectivePresentation, imageScope } from '../conversation-images.js';
import { hash } from '../files.js';
import type { publicFetch } from '../../web.js';
import type { Routes } from './registry.js';
import { decoded, HttpError } from './http.js';
import { type Services, drawingDirectory } from './context.js';
import { LOCAL_IMAGE_LIMIT, localImageType } from './local-chat.js';

type ConversationsContext = Pick<Services, 'current' | 'files' | 'paths' | 'reader' | 'allKnownSecrets'> & {
  fetchConversationImage: typeof publicFetch;
};

export function registerConversations(routes: Routes, ctx: ConversationsContext) {
  routes.on('GET', '/api/conversations', ({ url }) => {
    const { config, configHash } = ctx.current();
    const secrets = ctx.allKnownSecrets();
    try {
      return listConversationsReadOnly(ctx.paths().database, config, configHash, {
        platform: url.searchParams.get('platform') ?? undefined,
        type: url.searchParams.get('type') ?? undefined,
        q: url.searchParams.get('q') ?? undefined,
        limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
        before: url.searchParams.get('before') ?? undefined,
        revision: url.searchParams.get('revision') ?? undefined,
        secrets,
      });
    } catch (error) {
      if (error instanceof RevisionMismatchError) {
        throw new HttpError(409, error.message, { code: 'revision_mismatch', revision: error.revision });
      }
      throw error;
    }
  });
  routes.on('GET', '/api/conversations/:key/messages', ({ params, url }) => {
    const key = decoded(params[0]!);
    if (!key) throw new HttpError(404, 'Conversation not found.');
    const { config, configHash } = ctx.current();
    const secrets = ctx.allKnownSecrets();
    try {
      return readConversationMessagesReadOnly(ctx.paths().database, config, configHash, drawingDirectory(ctx.files), key, {
        limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
        before: url.searchParams.get('before') ?? undefined,
        revision: url.searchParams.get('revision') ?? undefined,
        secrets,
      });
    } catch (error) {
      if (error instanceof RevisionMismatchError) {
        throw new HttpError(409, error.message, { code: 'revision_mismatch', revision: error.revision });
      }
      if (error instanceof ConversationNotFoundError) {
        throw new HttpError(404, error.message);
      }
      throw error;
    }
  });
  routes.on('GET', '/api/conversations/:key/images/:token', async ({ params }) => {
    const missing = new HttpError(404, 'Image unavailable.');
    try {
      const [key = '', token] = params;
      const tuple = decodeConversationKey(key);
      if (!tuple || !token) throw missing;
      const [platform, instanceId, accountId] = tuple;
      const { config } = ctx.current();
      const instance = config?.apps[instanceId];
      if (!config || !instance?.enabled || instance.accountId !== accountId) throw missing;
      const resolveImage = () => {
        const manifest = loadAppManifestFromDir(join(config.appsDirectory, instance.app), instance.app);
        const presentation = effectivePresentation(manifest);
        if (!presentation || manifest.traits?.account?.platform !== platform) throw missing;
        const scope = imageScope(hash(ctx.files.configText()), ctx.reader().forgetRevision());
        const target = conversationImageTarget(ctx.paths().database, scope, key, tuple, token, presentation);
        if (!target) throw missing;
        return { target, presentation };
      };
      const { target, presentation } = resolveImage();
      const { data } = await ctx.fetchConversationImage(target, {
        checkUrl: url => checkConversationImageUrl(presentation, url), timeoutMs: 10_000, maxBytes: LOCAL_IMAGE_LIMIT,
      });
      const mime = localImageType(data);
      if (!mime || resolveImage().target !== target) throw missing;
      return new BinaryMedia(data, mime);
    } catch {
      // Upstream errors can contain the signed URL.
      throw missing;
    }
  });
  routes.on('GET', '/api/life-feed', ({ url }) => {
    const { config, configHash } = ctx.current();
    const secrets = ctx.allKnownSecrets();
    try {
      return readAutonomousLifeFeed(ctx.paths().database, config, configHash, drawingDirectory(ctx.files), {
        category: url.searchParams.get('category') ?? undefined,
        limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
        before: url.searchParams.get('before') ?? undefined,
        revision: url.searchParams.get('revision') ?? undefined,
        secrets,
      });
    } catch (error) {
      if (error instanceof RevisionMismatchError) {
        throw new HttpError(409, error.message, { code: 'revision_mismatch', revision: error.revision });
      }
      throw error;
    }
  });
}
