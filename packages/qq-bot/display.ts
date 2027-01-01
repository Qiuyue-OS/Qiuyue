import {
  displayImageUrl,
  type AppActionDisplayProjection,
  type AppDisplayMessagePart,
  type AppDisplayProjector,
  type AppEvent,
  type AppEventDisplayProjection,
  type ChatContent,
  type DisplayImageUrlResolver,
  type DisplayProjector,
} from '../../src/app-sdk.js';
import { formatEmoji } from './record.js';
import { safeQqBotAttachmentUrl, stripLeadingBotMention } from './client.js';

export function qqBotContent(data: any, botIds: readonly string[], apiBaseUrl?: string) {
  const text = typeof data?.content === 'string' ? stripLeadingBotMention(data.content, botIds) : '';
  const attachments: { kind: 'image' | 'video' | 'audio' | 'file'; filename: string; mimeType: string; target?: string }[] = [];
  if (Array.isArray(data?.attachments)) {
    for (const item of data.attachments.slice(0, 10)) {
      const mimeType = typeof item?.content_type === 'string' ? item.content_type.split(';')[0].trim().toLowerCase() : '';
      const filename = typeof item?.filename === 'string' && item.filename ? item.filename : 'attachment';
      const kind = mimeType.startsWith('image/') ? 'image' : mimeType.startsWith('video/') ? 'video'
        : mimeType.startsWith('audio/') || /\.(silk|amr)$/i.test(filename) ? 'audio' : 'file';
      attachments.push({ kind, filename, mimeType, target: kind === 'image' ? safeQqBotAttachmentUrl(item?.url, apiBaseUrl) : undefined });
    }
  }
  const cards = [];
  if (Array.isArray(data?.embeds)) {
    for (const embed of data.embeds.slice(0, 5)) {
      const title = [embed?.title, embed?.prompt].filter(value => typeof value === 'string' && value).join(' — ');
      if (title) cards.push({ title });
    }
  }
  return { body: text ? [text] : [], attachments, cards } satisfies ChatContent;
}

export function qqBotSendContent(args: Record<string, unknown>): ChatContent {
  const markdown = args.markdown as { content?: unknown } | undefined;
  const body = [args.content, markdown?.content].filter((value): value is string => typeof value === 'string' && !!value.trim());
  const drawings = [args.media_ref, args.file_image, args.image].filter((ref): ref is string => typeof ref === 'string' && ref.startsWith('drawing:'));
  return { body: body.length ? [body.join('\n')] : [], drawings };
}

function projectQqBotEvent(
  event: AppEvent,
  apiBaseUrl?: string,
  getBotIds?: () => readonly string[],
  accountId?: string,
): AppEventDisplayProjection | undefined {
  if (event.source?.platform !== 'qqbot') return undefined;
  if (accountId && event.source.accountId && event.source.accountId !== accountId) return undefined;
  const payload = event.payload as { t?: string; d?: any } | null;
  const data = payload?.d;
  const sender = event.source.actorName ?? event.source.actor;
  const sourceName = event.source.conversationName;

  if (event.kind === 'message' && data && typeof data === 'object') {
    const parts: AppDisplayMessagePart[] = [];
    if (typeof data.message_reference?.message_id === 'string') {
      parts.push({ kind: 'reply', text: data.message_reference.message_id });
    }
    const content = qqBotContent(data, [event.source.accountId ?? '', ...(getBotIds?.() ?? [])], apiBaseUrl);
    for (const text of content.body) {
      parts.push({ kind: 'text', text: text.slice(0, 8000) });
    }
    for (const { kind, filename, target } of content.attachments) {
      parts.push({ kind: kind === 'audio' ? 'record' : kind,
        text: filename, ...(target && { url: target }) });
    }
    for (const card of content.cards) parts.push({ kind: 'card', text: card.title.slice(0, 400) });
    if (!parts.length && event.text) parts.push({ kind: 'text', text: event.text.slice(0, 8000) });
    return {
      sender,
      sourceName,
      message: { direction: event.source.own ? 'outgoing' : 'incoming', parts },
    };
  }

  return { sender, sourceName };
}

function projectQqBotActionParts(
  operation: string,
  args: Record<string, unknown>,
  imageUrl: DisplayImageUrlResolver = displayImageUrl,
  conversation?: string,
): AppActionDisplayProjection | undefined {
  const fallbackSource =
    typeof args.group_openid === 'string'
      ? args.group_openid
      : typeof args.openid === 'string'
        ? args.openid
        : typeof args.channel_id === 'string'
          ? args.channel_id
          : typeof args.guild_id === 'string'
            ? args.guild_id
            : undefined;
  const source = conversation ?? fallbackSource;

  if (
    operation === 'sendGroupMessage'
    || operation === 'sendC2CMessage'
    || operation === 'sendChannelMessage'
    || operation === 'sendDirectMessage'
  ) {
    const parts: AppDisplayMessagePart[] = [];
    const refId = (args.message_reference as { message_id?: unknown } | undefined)?.message_id;
    if (typeof refId === 'string') parts.push({ kind: 'reply', text: refId });
    if (typeof args.content === 'string' && args.content.trim()) {
      parts.push({ kind: 'text', text: args.content.trim().slice(0, 8000) });
    }
    if (typeof args.image === 'string') {
      parts.push({ kind: 'image', text: 'image', url: imageUrl(args.image) });
    }
    if (args.file_image !== undefined) {
      parts.push({
        kind: 'image',
        text: 'image',
        ...(typeof args.file_image === 'string' ? { url: imageUrl(args.file_image) } : {}),
      });
    }
    if (args.media_ref !== undefined) {
      const refStr = typeof args.media_ref === 'string' ? args.media_ref : '';
      const ft = args.media_file_type;
      if (ft === 3) parts.push({ kind: 'record', text: 'voice' });
      else if (ft === 2) parts.push({ kind: 'video', text: 'video' });
      else if (ft === 4) parts.push({ kind: 'file', text: 'file' });
      else parts.push({ kind: 'image', text: 'media', ...(refStr ? { url: imageUrl(refStr) } : {}) });
    } else if (args.media && typeof args.media === 'object') {
      parts.push({ kind: 'attachment', text: 'rich media' });
    }
    const markdown = args.markdown as { content?: unknown } | undefined;
    if (typeof markdown?.content === 'string' && markdown.content.trim()) {
      parts.push({ kind: 'text', text: markdown.content.trim().slice(0, 8000) });
    }
    return {
      ...(source ? { source } : {}),
      ...(parts.length ? { message: { direction: 'outgoing', parts } } : {}),
    };
  }

  const target = typeof args.message_id === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(args.message_id)
    ? '#' + args.message_id : undefined;
  if (operation === 'createReaction' || operation === 'deleteReaction') {
    const summary = (args.type === '1' || args.type === '2') && typeof args.id === 'string' && /^\d{1,10}$/.test(args.id)
      ? formatEmoji(args) : undefined;
    return { source, activity: { target, summary } };
  }
  if (target && ['pinMessage', 'unpinMessage', 'recallGroupMessage', 'recallC2CMessage',
    'recallChannelMessage', 'recallDirectMessage'].includes(operation)) {
    return { source, activity: { target } };
  }

  return source ? { source } : undefined;
}

export const qqBotDisplayProjector: DisplayProjector = {
  platform: 'qqbot',
  projectEvent: event => projectQqBotEvent(event as AppEvent),
  projectAction(action, imageUrl) {
    const operation = action.kind.includes('__') ? action.kind.slice(action.kind.indexOf('__') + 2) : action.kind;
    if (!action.conversation?.startsWith('qqbot:')) return undefined;
    return projectQqBotActionParts(operation, action.args, imageUrl, action.conversation);
  },
};

export function createQqBotDisplayProjector(
  instanceId: string,
  apiBaseUrl?: string,
  getBotIds?: () => readonly string[],
  accountId?: string,
): AppDisplayProjector {
  const prefix = `${instanceId}__`;
  return {
    platform: 'qqbot',
    event: event => projectQqBotEvent(event, apiBaseUrl, getBotIds, accountId),
    projectAction(action, imageUrl) {
      if (!action.kind.startsWith(prefix)) return undefined;
      const operation = action.kind.slice(prefix.length);
      return projectQqBotActionParts(operation, action.args, imageUrl, action.conversation);
    },
  };
}
