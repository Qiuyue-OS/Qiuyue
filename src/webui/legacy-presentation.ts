/** Read old retained payloads offline when the writer did not store a normalized projection. */
import { chatAttachments, chatImageOnly, chatSegmentContent, chatSendContent, type AppChatPresentation, type ChatInline } from '../app-sdk.js';
import type { SafeMediaDescriptor } from './conversation-types.js';

export function legacyReply(
  platform: string,
  payload: Record<string, any>,
  args?: Record<string, any>,
  roomId?: string,
): { id: string; sameChat: boolean } | undefined {
  if (args) {
    if (typeof args.reply_to === 'string' && args.reply_to.trim()) {
      return { id: args.reply_to.trim(), sameChat: true };
    }
    const rp = args.reply_parameters as { message_id?: unknown; chat_id?: unknown } | undefined;
    if (rp?.message_id != null) {
      const sameChat = rp.chat_id == null || !roomId || String(rp.chat_id) === roomId.split('/')[0];
      return { id: String(rp.message_id), sameChat };
    }
    if (typeof args.reply_to_message_id === 'string' || typeof args.reply_to_message_id === 'number') {
      return { id: String(args.reply_to_message_id), sameChat: true };
    }
    const mr = args.message_reference as { message_id?: unknown; channel_id?: unknown } | undefined;
    if (mr?.message_id != null) {
      const sameChat = mr.channel_id == null || !roomId || String(mr.channel_id) === roomId;
      return { id: String(mr.message_id), sameChat };
    }
  }
  if (platform === 'local' && typeof payload.replyTo === 'string' && payload.replyTo) {
    return { id: payload.replyTo, sameChat: true };
  }
  const d = payload.d;
  if (d && typeof d === 'object') {
    const refId = d.referenced_message?.id ?? d.message_reference?.message_id;
    const refChan = d.message_reference?.channel_id;
    if (refId != null) {
      const sameChat = refChan == null || !roomId || String(refChan) === roomId;
      return { id: String(refId), sameChat };
    }
  }
  const tgMsg = payload.message ?? payload.edited_message ?? payload.channel_post ?? payload.edited_channel_post;
  if (tgMsg?.reply_to_message?.message_id != null) {
    const refChat = tgMsg.reply_to_message.chat?.id;
    const sameChat = refChat == null || !roomId || String(refChat) === roomId.split('/')[0];
    return { id: String(tgMsg.reply_to_message.message_id), sameChat };
  }
  return undefined;
}

export function legacyAttachments(platform: string, payload: Record<string, any>): SafeMediaDescriptor[] {
  const media: SafeMediaDescriptor[] = [];
  if (platform === 'discord' && Array.isArray(payload.d?.attachments)) {
    for (const att of payload.d.attachments.slice(0, 10)) {
      const mime = typeof att?.content_type === 'string' ? att.content_type.split(';')[0]!.trim().toLowerCase() : null;
      const filename = typeof att?.filename === 'string' ? att.filename : null;
      const kind: SafeMediaDescriptor['kind'] = mime?.startsWith('image/') ? 'image'
        : mime?.startsWith('audio/') ? 'audio'
        : mime?.startsWith('video/') ? 'video'
        : mime === 'application/pdf' ? 'document' : 'file';
      media.push({ kind, filename, mimeType: mime, available: false, reason: 'external_media_unavailable' });
    }
  } else if (platform === 'telegram') {
    const m = payload.message ?? payload.edited_message ?? payload.channel_post ?? payload.edited_channel_post;
    if (m && typeof m === 'object') {
      if (m.photo) media.push({ kind: 'image', filename: null, mimeType: 'image/jpeg', available: false, reason: 'external_media_unavailable' });
      if (m.voice) media.push({ kind: 'voice', filename: null, mimeType: m.voice.mime_type ?? null, available: false, reason: 'external_media_unavailable' });
      if (m.audio) media.push({ kind: 'audio', filename: m.audio.file_name ?? null, mimeType: m.audio.mime_type ?? null, available: false, reason: 'external_media_unavailable' });
      if (m.video || m.video_note) media.push({ kind: 'video', filename: m.video?.file_name ?? null, mimeType: m.video?.mime_type ?? null, available: false, reason: 'external_media_unavailable' });
      if (m.document) media.push({ kind: 'document', filename: m.document.file_name ?? null, mimeType: m.document.mime_type ?? null, available: false, reason: 'external_media_unavailable' });
    }
  }
  return media;
}

function extractActionText(args: Record<string, unknown>, caption: string): string {
  for (const field of ['text', 'content', 'caption', 'message']) {
    const v = args[field];
    if (typeof v === 'string' && v.trim()) return v;
  }
  if (caption) return caption;
  if (typeof args.url === 'string' && args.url.trim()) {
    return typeof args.title === 'string' && args.title.trim() ? `${args.title.trim()}\n${args.url.trim()}` : args.url.trim();
  }
  return '';
}

export function legacyContent(p: AppChatPresentation | undefined, data: Record<string, unknown>, body?: string) {
  const content = chatSegmentContent(p, data, body);
  const text = body === undefined ? extractActionText(data, content.text) : content.text;
  const inline = text === content.text ? content.inline : [];
  const attachments = p && body !== undefined ? chatAttachments(p, data) : [];
  const drawings = p && body === undefined ? chatSendContent(p, data).drawings : [];
  const imageOnly = !!p && !inline.length && !(text.trim() && attachments.some(a => a.segment))
    && chatImageOnly(p, text, attachments);
  const parts: (string | ChatInline)[] = [];
  let at = 0;
  for (const { offset, ...token } of inline) {
    if (offset > at) parts.push(text.slice(at, offset));
    parts.push(token);
    at = offset;
  }
  if (at < text.length) parts.push(text.slice(at));
  return { body: parts, cards: content.cards, replyId: content.replyId, drawings, imageOnly,
    attachments: attachments.map(({ segment, ...item }) => ({ ...item, refreshable: !!segment })) };
}
