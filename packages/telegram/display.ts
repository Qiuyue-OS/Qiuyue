import {
  displayImageUrl,
  displayTextParts,
  type AppActionDisplayProjection,
  type AppDisplayProjector,
  type AppEvent,
  type AppEventDisplayProjection,
  type DisplayImageUrlResolver,
  type DisplayMessage,
  type DisplayMessagePart,
  type DisplayProjector,
} from '../../src/app-sdk.js';
import { telegramReactionsText } from './record.js';
import { telegramMessageOf, telegramReply } from './message.js';

const SEND_OPERATIONS = new Set([
  'sendMessage',
  'sendPhoto',
  'sendAnimation',
  'sendSticker',
  'sendDocument',
  'sendVideo',
  'sendVoice',
  'sendAudio',
]);

export function telegramOutgoingMessage(
  kind: string,
  args: Record<string, unknown>,
  imageUrl: DisplayImageUrlResolver = displayImageUrl,
): DisplayMessage | undefined {
  const operation = kind.includes('__') ? kind.slice(kind.indexOf('__') + 2) : kind;
  if (!SEND_OPERATIONS.has(operation)) return undefined;
  const parts: DisplayMessagePart[] = displayTextParts(args.text ?? args.caption);
  if (operation === 'sendPhoto' || operation === 'sendSticker') {
    parts.push({ kind: 'image', text: '', url: imageUrl(args.photo ?? args.sticker) });
  } else if (operation !== 'sendMessage') {
    parts.push({ kind: 'attachment', text: operation.replace('send', '') });
  }
  return { direction: 'outgoing', parts };
}

function projectTelegramEvent(event: AppEvent): AppEventDisplayProjection | undefined {
  if (event.source?.platform !== 'telegram') return undefined;
  const nativeMessage = telegramMessageOf(event.payload)?.message;
  const sourceName =
    event.source.conversationName
    || (typeof nativeMessage?.chat?.title === 'string' ? nativeMessage.chat.title : undefined);
  let message: DisplayMessage | undefined;
  if (event.kind === 'message') {
    const parts: DisplayMessagePart[] = [];
    const quoted = telegramReply(nativeMessage);
    if (quoted) {
      const snippet = String(nativeMessage?.quote?.text || quoted.text || quoted.caption || quoted.message_id);
      parts.push({ kind: 'reply', text: snippet.slice(0, 120) });
    }
    const text =
      typeof nativeMessage?.text === 'string'
        ? nativeMessage.text
        : typeof nativeMessage?.caption === 'string'
          ? nativeMessage.caption
          : undefined;
    if (text) parts.push({ kind: 'text', text: text.slice(0, 8000) });
    if (nativeMessage) {
      if (nativeMessage.photo || nativeMessage.sticker) {
        parts.push({ kind: 'image', text: String(nativeMessage.sticker?.emoji ?? '') });
      } else {
        for (const kind of ['video', 'voice', 'audio', 'document', 'animation'] as const) {
          if (nativeMessage[kind]) {
            const partKind = kind === 'video' ? 'video' : kind === 'voice' ? 'record' : kind === 'document' ? 'file' : 'attachment';
            parts.push({ kind: partKind, text: String(nativeMessage[kind].file_name ?? kind) });
          }
        }
      }
    }
    if (!parts.length && event.text) parts.push({ kind: 'text', text: event.text.slice(0, 8000) });
    message = { direction: event.source.own ? 'outgoing' : 'incoming', parts };
  }
  return {
    sender: event.source.actorName ?? event.source.actor,
    sourceName,
    ...(message ? { message } : {}),
  };
}

function telegramActivity(operation: string, args: Record<string, unknown>): AppActionDisplayProjection['activity'] {
  const id = args.message_id;
  const target = (typeof id === 'string' || typeof id === 'number') && /^\d{1,20}$/.test(String(id))
    ? '#' + id : undefined;
  if (operation === 'setMessageReaction') {
    const reactions = args.reaction;
    if (reactions == null || Array.isArray(reactions) && !reactions.length) {
      return { target, title: { en: 'Remove reaction', zh: '移除表情回应' } };
    }
    if (Array.isArray(reactions)) {
      const visible = reactions.slice(0, 10).filter(item => item?.type === 'paid'
        || (item?.type === 'emoji' && typeof item.emoji === 'string' && /^[\p{Emoji}\p{Emoji_Component}]{1,32}$/u.test(item.emoji))
        || (item?.type === 'custom_emoji' && typeof item.custom_emoji_id === 'string' && /^\d{1,24}$/.test(item.custom_emoji_id)));
      return { target, summary: telegramReactionsText(visible) || undefined };
    }
  }
  if (target && ['deleteMessageReaction', 'pinChatMessage', 'unpinChatMessage', 'deleteMessage'].includes(operation)) {
    return { target };
  }
}

/** Platform-level display projector for offline/historical Telegram records. */
export const telegramDisplayProjector: DisplayProjector = {
  platform: 'telegram',
  projectEvent: event => projectTelegramEvent(event as AppEvent),
  projectAction(action, imageUrl) {
    const message = telegramOutgoingMessage(action.kind, action.args, imageUrl);
    const source = action.conversation ?? (action.args.chat_id !== undefined ? String(action.args.chat_id) : undefined);
    if (!message && action.args.chat_id === undefined && !action.conversation?.startsWith('telegram:')) return undefined;
    const activity = telegramActivity(action.kind.split('__').at(-1)!, action.args);
    return { source, ...(message && { message }), ...(activity && { activity }) };
  },
};

/** Instance-scoped SDK v3 display projector registered via `ctx.display(...)`. */
export function createTelegramDisplayProjector(instanceId: string): AppDisplayProjector {
  const prefix = `${instanceId}__`;
  return {
    platform: 'telegram',
    event: event => projectTelegramEvent(event),
    projectAction(action, imageUrl) {
      if (!action.kind.startsWith(prefix)) return undefined;
      const message = telegramOutgoingMessage(action.kind, action.args, imageUrl);
      const source = action.conversation ?? (action.args.chat_id !== undefined ? String(action.args.chat_id) : undefined);
      if (!message && source === undefined) return undefined;
      const activity = telegramActivity(action.kind.slice(prefix.length), action.args);
      return { source, ...(message && { message }), ...(activity && { activity }) };
    },
  };
}
