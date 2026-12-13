type Message = Record<string, any>;

/** Attachment URLs can be re-signed. Prefer the native attachment ID and ignore URL signatures. */
export function discordAttachmentId(attachment: Record<string, any>): string | undefined {
  const url = attachment?.url ?? attachment?.proxy_url;
  return attachment?.id ?? (typeof url === 'string' ? url.split('?')[0] : undefined);
}

/** Only a reference to this channel can name a local event. A null snapshot denotes a deleted target. */
export function localDiscordReply(message: Message): boolean {
  const ref = message.message_reference;
  const quoted = message.referenced_message;
  return quoted !== null
    && (ref?.channel_id == null || ref.channel_id === message.channel_id)
    && (quoted?.channel_id == null || quoted.channel_id === message.channel_id)
    && (quoted?.id == null || ref?.message_id == null || quoted.id === ref.message_id);
}

/**
 * MESSAGE_UPDATE is a separate notice, so the retained MESSAGE_CREATE may predate the quoted version. What the record
 * shows is compared: link previews arrive in an update without an edit, and flags change when a thread starts, so
 * neither counts while there are words; a message without words is shown by its first embed, so then that does.
 */
export function matchesDiscordQuote(payload: Record<string, unknown>, snapshot: Message): boolean {
  const held = payload.d as Message | undefined;
  const version = (m: Message) => JSON.stringify([
    m.author?.id, m.edited_timestamp ?? null, m.content ?? '',
    Array.isArray(m.attachments) ? m.attachments.map(a => [discordAttachmentId(a), a?.filename, a?.content_type]) : [],
    Array.isArray(m.sticker_items) ? m.sticker_items.map((sticker: Message) => [sticker?.id, sticker?.name]) : [],
    m.content ? null : [m.embeds?.[0]?.title ?? null, m.embeds?.[0]?.description ?? null],
  ]);
  return !!held && version(held) === version(snapshot);
}
