type Message = Record<string, any>;

export function telegramMessageOf(payload: Record<string, any>): { kind: string; message: Message } | undefined {
  for (const kind of ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'business_message', 'edited_business_message'] as const) {
    const value = payload[kind];
    if (value && typeof value === 'object' && !Array.isArray(value)) return { kind, message: value };
  }
  return undefined;
}

/** Only reply_to_message describes a reply in this chat and topic. Never resolve an external ID here. */
export function telegramReply(message?: Message): Message | undefined {
  const reply = message?.reply_to_message;
  if (!message || message.external_reply || reply?.message_id == null) return;
  if (reply.chat?.id != null && String(reply.chat.id) !== String(message.chat?.id)) return;
  const topic = (m: Message) => m.message_thread_id ?? m.direct_messages_topic?.topic_id;
  if (topic(reply) != null && String(topic(reply)) !== String(topic(message))) return;
  return reply;
}

export function telegramPicture(message?: Message) {
  const photo = Array.isArray(message?.photo) ? message.photo.at(-1) : undefined;
  const media = photo ?? (String(message?.document?.mime_type ?? '').startsWith('image/') ? message?.document : undefined) ?? message?.sticker?.thumbnail;
  if (!media?.file_id) return;
  return {
    fileId: String(media.file_id),
    what: `Telegram ${photo ? 'photo' : message?.document ? 'image document' : 'sticker thumbnail'}`,
    dedupKey: message?.message_id == null ? undefined : JSON.stringify([String(message.message_id), media.file_unique_id || media.file_id]),
  };
}

/** Only name an event (and number its media) if it actually holds the version the reply quotes. */
export function matchesTelegramQuote(payload: Record<string, unknown>, snapshot: Message): boolean {
  const held = telegramMessageOf(payload)?.message;
  const version = (m: Message) => JSON.stringify([
    m.from?.id, m.edit_date, m.text, m.caption, telegramPicture(m)?.dedupKey,
    ...['document', 'sticker', 'animation', 'video', 'video_note', 'voice', 'audio'].map(k => m[k]?.file_unique_id ?? m[k]?.file_id),
    m.document?.file_name, m.sticker?.emoji, m.audio?.title, m.poll?.question, m.location,
  ]);
  return !!held && version(held) === version(snapshot);
}
