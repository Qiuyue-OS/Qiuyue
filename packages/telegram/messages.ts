import type { AppMessages, MessageAttachment, MessageQuote } from '../../src/app-sdk.js';

type Body = Record<string, any>;
type Path = (string | number)[];

function attachments(body: Body): MessageAttachment[] {
  const items: MessageAttachment[] = [];
  if (body.photo) items.push({ kind: 'image', mimeType: 'image/jpeg' });
  for (const kind of ['voice', 'audio', 'video', 'document'] as const) {
    const media = body[kind] ?? (kind === 'video' ? body.video_note : undefined);
    if (media) items.push({ kind, filename: media.file_name, mimeType: media.mime_type });
  }
  return items;
}

const topic = (message: Body) => message.message_thread_id ?? message.direct_messages_topic?.topic_id;
function quotes(body: Body, path: Path, self: string): MessageQuote[] {
  const refs: MessageQuote[] = [];
  while (body?.reply_to_message && !body.external_reply && path.length < 120) {
    const reply = body.reply_to_message;
    if (reply.message_id == null || (reply.chat?.id != null && String(reply.chat.id) !== String(body.chat?.id))
      || (topic(reply) != null && String(topic(reply)) !== String(topic(body)))) break;
    const copy = [...path, 'reply_to_message'];
    refs.push({ messageId: String(reply.message_id), own: String(reply.from?.id) === self, copies: [copy, [...path, 'quote']] });
    path = copy;
    body = reply;
  }
  return refs;
}

export function telegramMessages(self: string, social: readonly string[]): AppMessages {
  return {
    event(event) {
      if (!event.conversation || (event.kind !== 'message' && event.kind !== 'notice:callback_query')) return;
      const payload: Body = event.payload ?? {};
      const field = Object.keys(payload).find(name => name !== 'update_id');
      if (!field) return;
      const callback = field === 'callback_query';
      const body = callback ? payload[field]?.message : payload[field];
      if (!body || !event.messageId) return;
      return {
        type: callback ? 'snapshot' : field.startsWith('edited_') ? 'edit' : 'message',
        ...(callback && body.from?.id != null && { snapshotOwn: String(body.from.id) === self }),
        quotes: quotes(body, callback ? [field, 'message'] : [field], self),
        content: { body: [event.text], attachments: attachments(body) },
      };
    },
    action(operation, args: Body) {
      if (operation === 'setMessageReaction') return { effect: 'reaction' };
      if (!social.includes(operation) && !operation.startsWith('editMessage')) return;
      const p = args.reply_parameters;
      const target = p && p.chat_id != null && String(p.chat_id) !== String(args.chat_id)
        ? undefined : p?.message_id ?? args.reply_to_message_id;
      const copies = ['quote', 'quote_parse_mode', 'quote_entities', 'quote_position'].map(key => ['reply_parameters', key]);
      const text = args.text ?? args.caption;
      return {
        content: { body: typeof text === 'string' ? [text] : [] },
        effect: social.includes(operation) ? 'send' : 'edit',
        ...(operation.startsWith('editMessage') && args.message_id != null && { targetId: String(args.message_id) }),
        quotes: target == null ? [] : [{ messageId: String(target), copies }],
        receipt(result) {
          const ids: string[] = [], refs: MessageQuote[] = [];
          for (const [i, msg] of (Array.isArray(result) ? result : [result]).entries()) {
            if (!msg || typeof msg !== 'object') continue;
            if (Number.isSafeInteger(msg.message_id) && msg.message_id !== 0) ids.push(String(msg.message_id));
            const path = Array.isArray(result) ? [i] : [];
            refs.push(...quotes(msg, path, self));
            if (target != null && msg.quote && !msg.reply_to_message) {
              refs.push({ messageId: String(target), copies: [[...path, 'quote']] });
            }
          }
          return { ids, quotes: refs };
        },
      };
    },
  };
}
