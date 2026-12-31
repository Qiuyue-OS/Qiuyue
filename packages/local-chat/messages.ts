import type { AppMessages } from '../../src/app-sdk.js';

export const localChatMessages: AppMessages = {
  event(event) {
    if (event.kind !== 'message' || !event.conversation) return;
    const target = event.payload?.replyTo;
    return { type: 'message', content: { body: [event.text] }, quotes: typeof target === 'string' ? [{ messageId: target, copies: [['replyTo']] }] : [] };
  },
  action(operation, args) {
    if (operation !== 'send_message') return;
    // The opaque reply_to is also the recipient binding for limited Life sessions.
    // It contains no copied text. Keep it so a missing parent hides the reply.
    const reply = typeof args.reply_to === 'string' ? args.reply_to.trim() : undefined;
    return {
      effect: 'send', content: { body: typeof args.text === 'string' ? [args.text] : [] }, quotes: reply ? [{ messageId: reply }] : [],
      receipt(result) {
        const id = (result as { message_id?: string })?.message_id;
        return { ids: id ? [id] : [] };
      },
    };
  },
};
