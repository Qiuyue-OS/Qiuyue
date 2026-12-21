import {
  displayImageUrl,
  type AppActionDisplayProjection,
  type AppDisplayMessagePart,
  type AppDisplayProjector,
  type AppEvent,
  type AppEventDisplayProjection,
  type DisplayImageUrlResolver,
  type DisplayProjector,
} from '../../src/app-sdk.js';
import { safeQqBotAttachmentUrl, stripLeadingBotMention } from './client.js';

function attachmentPart(attachment: any, apiBaseUrl?: string): AppDisplayMessagePart {
  const type = typeof attachment?.content_type === 'string' ? attachment.content_type.toLowerCase() : '';
  const name = typeof attachment?.filename === 'string' && attachment.filename ? attachment.filename : 'attachment';
  const safeUrl = safeQqBotAttachmentUrl(attachment?.url, apiBaseUrl);
  if (type.startsWith('image/')) return { kind: 'image', text: name, ...(safeUrl ? { url: safeUrl } : {}) };
  if (type.startsWith('video/')) return { kind: 'video', text: name };
  if (type.startsWith('audio/') || name.toLowerCase().endsWith('.silk') || name.toLowerCase().endsWith('.amr')) {
    return { kind: 'record', text: name };
  }
  return { kind: 'file', text: name };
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
    if (typeof data.content === 'string') {
      const botIds = [event.source.accountId ?? '', ...(getBotIds?.() ?? [])].filter(Boolean);
      const text = stripLeadingBotMention(data.content, botIds);
      if (text) {
        parts.push({ kind: 'text', text: text.slice(0, 8000) });
      }
    }
    if (Array.isArray(data.attachments)) {
      for (const att of data.attachments.slice(0, 10)) parts.push(attachmentPart(att, apiBaseUrl));
    }
    if (Array.isArray(data.embeds)) {
      for (const embed of data.embeds.slice(0, 5)) {
        const label = [embed?.title, embed?.prompt].filter(Boolean).join(' — ');
        if (label) parts.push({ kind: 'card', text: String(label).slice(0, 400) });
      }
    }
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

  if (operation === 'createReaction' && typeof args.id === 'string') {
    return {
      ...(source ? { source } : {}),
      message: { direction: 'outgoing', parts: [{ kind: 'face', text: `${String(args.type ?? '')}:${args.id}` }] },
    };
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
