import type { AppMessages, MessageAttachment, MessageQuote } from '../../src/app-sdk.js';

type Body = Record<string, any>;
function quotes(body: Body, path: string[], self: string): MessageQuote[] {
  const result: MessageQuote[] = [];
  while (body && path.length < 120) {
    const snapshot = body.referenced_message, ref = body.message_reference;
    const id = snapshot?.id ?? ref?.message_id;
    if (id == null || snapshot === null || (ref?.channel_id != null && ref.channel_id !== body.channel_id)
      || (snapshot?.channel_id != null && snapshot.channel_id !== body.channel_id)
      || (snapshot?.id != null && ref?.message_id != null && snapshot.id !== ref.message_id)) break;
    const copy = [...path, 'referenced_message'];
    result.push({ messageId: String(id), ...(snapshot?.author?.id && { own: snapshot.author.id === self }),
      copies: [copy, [...path, 'message_reference']] });
    path = copy;
    body = snapshot;
  }
  return result;
}

function attachments(body: Body): MessageAttachment[] {
  if (!Array.isArray(body?.attachments)) return [];
  return body.attachments.slice(0, 10).map((item: Body) => {
    const mimeType = typeof item?.content_type === 'string' ? item.content_type.split(';')[0]?.trim().toLowerCase() : undefined;
    const kind = mimeType?.startsWith('image/') ? 'image' : mimeType?.startsWith('audio/') ? 'audio'
      : mimeType?.startsWith('video/') ? 'video' : mimeType === 'application/pdf' ? 'document' : 'file';
    return { kind, mimeType, filename: item?.filename };
  });
}

export function discordMessages(self: string): AppMessages {
  return {
    event(event) {
      if (!event.conversation || !event.messageId) return;
      if (event.kind === 'notice:message_delete') return { type: 'retract' };
      if (event.kind !== 'message' && event.kind !== 'notice:message_update') return;
      const body = event.payload?.d as Body;
      return { type: event.kind === 'message' ? 'message' : 'edit', quotes: quotes(body, ['d'], self), content: { body: [event.text], attachments: attachments(body) } };
    },
    action(operation, args) {
      if (operation === 'createReaction') return { effect: 'reaction' };
      if (operation !== 'createMessage' && operation !== 'editMessage') return;
      return {
        effect: operation === 'createMessage' ? 'send' : 'edit',
        ...(operation === 'editMessage' && typeof args.message_id === 'string' && { targetId: args.message_id }),
        content: { body: typeof args.content === 'string' ? [args.content] : [] },
        quotes: quotes(args, [], self),
        receipt(value) {
          const body = value as Body;
          const matches = (!body?.channel_id || body.channel_id === args.channel_id) && (!body?.author?.id || body.author.id === self);
          return { ids: matches && typeof body?.id === 'string' ? [body.id] : [], quotes: quotes(body, [], self) };
        },
      };
    },
  };
}
