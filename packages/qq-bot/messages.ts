import { qqBotContent, qqBotSendContent } from './display.js';
import type { AppMessages, MessageQuote } from '../../src/app-sdk.js';

function quotes(body: any, path: string[], self: readonly string[]) {
  const refs: MessageQuote[] = [];
  while (body && path.length < 120) {
    const copy = body.referenced_message, ref = body.message_reference;
    const id = copy?.id ?? ref?.message_id;
    if (!id || (copy?.channel_id && copy.channel_id !== body.channel_id)
      || (ref?.channel_id && ref.channel_id !== body.channel_id)
      || (copy?.id && ref?.message_id && copy.id !== ref.message_id)) break;
    refs.push({ messageId: String(id), ...(copy?.author?.id && { own: self.includes(copy.author.id) }),
      copies: [[...path, 'message_reference'], [...path, 'referenced_message']] });
    path = [...path, 'referenced_message'];
    body = copy;
  }
  return refs;
}

export function qqBotMessages(botIds: () => readonly string[]): AppMessages {
  return {
    event(event) {
      if (event.kind !== 'message' || !event.conversation) return;
      const ids = botIds();
      const content = qqBotContent(event.payload?.d, ids);
      if (!content.body.length && !content.attachments.length && !content.cards.length) content.body = [event.text];
      return { type: 'message', quotes: quotes(event.payload?.d, ['d'], ids), content };
    },
    action(operation, args) {
      if (operation === 'createReaction') return { effect: 'reaction' };
      if (!['sendGroupMessage', 'sendC2CMessage', 'sendChannelMessage', 'sendDirectMessage'].includes(operation)) return;
      return {
        effect: 'send', quotes: quotes(args, [], botIds()), content: qqBotSendContent(args),
        receipt(value) {
          const body = value as Record<string, any>;
          return { ids: typeof body?.id === 'string' ? [body.id] : [], quotes: quotes(body, [], botIds()) };
        },
      };
    },
  };
}
