import {
  ConversationNotFoundError,
  RevisionMismatchError,
  listConversationsReadOnly,
  readAutonomousLifeFeed,
  readConversationMessagesReadOnly,
} from '../conversations-life.js';
import type { Routes } from './registry.js';
import { decoded, HttpError } from './http.js';
import { type Services, drawingDirectory } from './context.js';

type ConversationsContext = Pick<Services, 'current' | 'files' | 'paths' | 'allKnownSecrets'>;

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
