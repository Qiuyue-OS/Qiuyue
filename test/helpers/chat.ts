import {
  ActionNotDispatchedError, defineApp, eventRef,
  type AppCatalogAction, type AppMessages,
} from '../../src/app-sdk.js';
import type { SocialAdapter } from '../../src/platform.js';

const quotes = (parts: unknown) => Array.isArray(parts) ? parts.flatMap(part =>
  part?.type === 'reply' && part.data?.id != null ? [{ messageId: String(part.data.id) }] : []) : [];

export const chatMessages: Required<AppMessages> = {
  event(event) {
    if (!event.conversation) return;
    if (event.kind === 'notice:retract') return { type: 'retract' };
    if (event.kind !== 'message') return;
    const parts = event.payload?.message;
    const semanticText = Array.isArray(parts) && parts.length
      ? parts.filter(p => p.type === 'text').map(p => p.data.text).join(' ').trim() : undefined;
    return { type: 'message', semanticText, quotes: quotes(parts) };
  },
  action(operation, args) {
    if (['react', 'nudge', 'nudge_member'].includes(operation)) return { effect: 'reaction' };
    if (!['send_message', 'send_private', 'send_sticker'].includes(operation)) return;
    const replies = quotes(args.message);
    if (!replies.length && args.reply_to != null) replies.push({ messageId: String(args.reply_to) });
    return {
      effect: 'send', quotes: replies,
      receipt(result) {
        const id = (result as { message_id?: unknown })?.message_id;
        return { ids: (typeof id === 'string' && id) || Number.isSafeInteger(id) ? [String(id)] : [] };
      },
    };
  },
};

const integer = { type: 'integer' };
const message = { type: 'array', items: { type: 'object', properties: { type: { type: 'string' }, data: { type: 'object' } }, required: ['type'] } };
function operation(name: string, properties = {}, readOnly = false): AppCatalogAction {
  return {
    name, summary: name.replaceAll('_', ' ') + '.', readOnly,
    inputSchema: { type: 'object', properties, required: Object.keys(properties) },
  };
}
const operations = [
  operation('send_message', { group_id: integer, message }),
  operation('send_private', { user_id: integer, message }),
  operation('send_sticker', { sticker: { type: 'string' } }),
  operation('nudge_member', { group_id: integer, user_id: integer }),
  operation('nudge', { user_id: integer }),
  operation('react', { group_id: integer, message_id: integer }),
  operation('get_message', { message_id: integer }, true),
  operation('get_member', { group_id: integer, user_id: integer }, true),
  operation('get_room', { group_id: integer }, true),
  { ...operation('get_highlights', { group_id: integer }, true), returnsSchema: { type: 'object' } },
  operation('set_signature', { longNick: { type: 'string' } }),
  operation('set_status', { wording: { type: 'string' } }),
  operation('read_feed', {}, true), operation('like_post'), operation('publish_post'), operation('share_post'),
];
export const chatOperations = new Set(operations.map(op => op.name));

/** Synthetic chat for host tests. No network, platform packages or platform record formatter. */
export function chatApp(social?: SocialAdapter) {
  return defineApp({
    id: 'chat', name: 'Test chat', apiVersion: 3, category: 'chat',
    traits: { multiInstance: true, account: { platform: 'chat', required: true } },
    setup(ctx) {
      const participation = operations.filter(op => chatMessages.action(op.name, {})).map(op => op.name);
      ctx.catalog({
        version: '1', actions: operations,
        frequent: ['send_message', 'send_private', 'send_sticker', 'get_message', 'nudge', 'nudge_member', 'set_signature'],
        staleActions: participation, endsThoughtActions: participation,
        conversation: (_, args) => {
          if (args.group_id != null) return { type: 'group', id: String(args.group_id) };
          if (args.user_id != null) return { type: 'private', id: String(args.user_id) };
        },
        execute: (name, args, signal) => {
          if (!social) throw new ActionNotDispatchedError('No test executor');
          return social.execute(name, args, signal);
        },
      });
      ctx.messages(chatMessages);
      ctx.activity({ activity: 'Browse shared posts', tools: ['read_feed', 'like_post'] });
      ctx.activity({ activity: 'Publish a post', tools: ['publish_post'] });
      ctx.activity({
        activity: 'Update your personal signature', tools: ['set_signature'],
        instructions: 'Keep signatures short and authentic.',
        currentValue: { tool: 'set_signature', read: args => args.longNick },
      });
      ctx.activity({
        activity: 'Update your online status', tools: ['set_status'],
        currentValue: { tool: 'set_status', read: args => args.wording },
      });
      ctx.activity({ activity: 'Share a light moment or find in a quiet group chat', tools: ['send_message'] });
      ctx.encodeMedia(asset => `base64://${Buffer.from(asset.data).toString('base64')}`);
      ctx.images(event => {
        if (event.source?.platform !== 'chat' || event.source.accountId !== ctx.account?.accountId) return [];
        const parts = event.payload?.message;
        if (!Array.isArray(parts)) return [];
        return parts.filter(part => part.type === 'image').map((part, index) => {
          const url = part.data?.url;
          return {
            priority: 'message' as const, autoView: true,
            label: `The following is image ${index} from ${eventRef(event.id)}${url ? '; url: ' + url : ''}`,
            viewLabel: `Image ${index} from event ${event.id}`,
            load: async signal => {
              if (!url) return;
              const image = await ctx.http.fetchImage(url, signal);
              return { data: image.data, mimeType: image.type };
            },
          };
        });
      });
    },
  });
}
