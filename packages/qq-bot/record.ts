import {
  RECORD_QUOTE_LIMIT,
  actionOperation,
  clipRecordText,
  eventRef,
  formatChatRecordLegend,
  parsePersonRef,
  personRef,
  recordClock,
  recordDay,
  requireConversationRef,
  type Action,
  type ChatRecordContext,
  type ChatRecordFormatter,
  type ChatRecordPage,
  type ChatRecordSession,
  type EnvironmentEvent,
} from '../../src/app-sdk.js';
import { extractQqBotAttachments, stripLeadingBotMention } from './client.js';

type Item = { at: number; event?: EnvironmentEvent; action?: Action };

const SEND_OPS = new Set(['sendGroupMessage', 'sendC2CMessage', 'sendChannelMessage', 'sendDirectMessage']);

const isSend = (action?: Action) => !!action && SEND_OPS.has(actionOperation(action));

function qqPayloadData(payload: Record<string, any>): Record<string, any> | undefined {
  const d = payload?.d;
  return d && typeof d === 'object' && !Array.isArray(d) ? (d as Record<string, any>) : undefined;
}

function actionResultMessageId(action: Action): string | undefined {
  const result = action.result as Record<string, any> | null;
  return typeof result?.id === 'string' && result.id ? result.id : undefined;
}

function qqBotActorId(event: EnvironmentEvent): string | undefined {
  const parsed = event.source?.actor && parsePersonRef(event.source.actor);
  if (parsed) return parsed.id;
  const data = qqPayloadData(event.payload as Record<string, any>);
  const id = data?.author?.member_openid ?? data?.author?.user_openid ?? data?.author?.id ?? data?.user_id;
  return typeof id === 'string' && id ? id : undefined;
}

export function formatEmoji(emoji: any): string {
  const id = typeof emoji?.id === 'string' || typeof emoji?.id === 'number' ? String(emoji.id) : '';
  const type = typeof emoji?.type === 'string' || typeof emoji?.type === 'number' ? String(emoji.type) : '';
  if (type === '2' && /^\d+$/.test(id)) {
    try {
      return String.fromCodePoint(Number(id));
    } catch {
      /* ignore */
    }
  }
  return id ? `emoji(${type || '?'}:${id})` : 'reaction';
}

class QqBotChatRecordSession implements ChatRecordSession {
  private names = new Map<string, string>();
  constructor(
    private readonly ctx: ChatRecordContext,
    private readonly apiBaseUrl?: string,
    private readonly getBotIds?: () => readonly string[],
  ) {}

  heading(): string {
    const { type, id } = this.ctx.identity;
    const name = type !== 'private' ? this.ctx.store.conversationName(this.ctx.conversation) : undefined;
    const label = type === 'group'
      ? `QQ Group ${id}${name ? ` (${name})` : ''}:`
      : type === 'private'
        ? (id.startsWith('dms:') ? `QQ Guild DM ${id.slice(4)}:` : `QQ C2C ${id}:`)
        : `QQ Channel ${id}${name ? ` (${name})` : ''}:`;
    return `${label} [${this.ctx.conversation}]`;
  }

  title(): string {
    const { type, id } = this.ctx.identity;
    const name = this.ctx.store.conversationName(this.ctx.conversation);
    if (type === 'group') return `Chat record of QQ Group ${id}${name ? ` (${name})` : ''}`;
    if (type === 'private') return id.startsWith('dms:') ? `Chat record of QQ Guild DM ${id.slice(4)}` : `Chat record of QQ C2C ${id}`;
    return `Chat record of QQ Channel ${id}${name ? ` (${name})` : ''}`;
  }

  legend(page: ChatRecordPage): string {
    if (!page.lines.length) return '';
    const people = [...this.names]
      .filter(([id]) => id !== this.ctx.identity.accountId)
      .map(([id, name]) => `${name}=${personRef('qqbot', id)}`);
    return formatChatRecordLegend({
      conversation: this.ctx.conversation,
      people,
      timeZone: this.ctx.timeZone,
      referenceAt: page.last,
    });
  }

  private name(userId: string, hinted?: string): string {
    if (userId === this.ctx.identity.accountId) return 'me';
    let existing = this.names.get(userId);
    if (existing === undefined) {
      const shortId = userId.length > 12 ? `${userId.slice(0, 8)}…` : userId;
      const base = hinted || this.ctx.store.latestActorName(personRef('qqbot', userId)) || shortId;
      existing = this.ctx.observed
        ? (base !== shortId && base !== userId ? `${base}(${shortId})` : shortId)
        : ([...this.names.values()].includes(base) ? `${base}(${shortId})` : base);
      this.names.set(userId, existing);
    }
    return existing;
  }

  render(events: EnvironmentEvent[], actions: Action[], today = ''): ChatRecordPage {
    for (const event of events) {
      const actorId = qqBotActorId(event);
      const label = event.source?.actorName;
      if (actorId && actorId !== this.ctx.identity.accountId && label && !this.names.has(actorId)) {
        this.name(actorId, label);
      }
    }

    const sent = new Set(actions.filter(isSend).map(actionResultMessageId).filter((id): id is string => Boolean(id)));
    const echo = (event: EnvironmentEvent) => {
      if (event.kind === 'message' && event.source?.own === true) {
        const id = event.source.messageId ?? qqPayloadData(event.payload as Record<string, any>)?.id;
        return id != null && sent.has(String(id));
      }
      return false;
    };

    const items: Item[] = [
      ...events.filter(event => !echo(event)).map(event => ({ at: event.at, event })),
      ...actions.map(action => ({ at: action.createdAt, action })),
    ].sort((a, b) => a.at - b.at);

    const messages = new Map<string, number>();
    const lines: string[] = [];
    const sources: string[][] = [];
    let date = today;
    for (const item of items) {
      const source = item.event?.id ?? item.action!.id;
      const reaction = this.reaction(item);
      const lineIdx = reaction && messages.get(reaction.messageId);
      if (lineIdx !== undefined) {
        sources[lineIdx]!.push(source);
        lines[lineIdx] += `\n  ↳ ${reaction!.text}`;
        continue;
      }
      if (recordDay(item.at, this.ctx.timeZone) !== date) {
        date = recordDay(item.at, this.ctx.timeZone);
        sources.push([]);
        lines.push(`— ${date} —`);
      }
      sources.push([source]);
      lines.push(
        `${recordClock(item.at, this.ctx.timeZone)} ${
          reaction
            ? `${reaction.text} to ${this.target(reaction.messageId, true)}${this.messageId(reaction.messageId)}`
            : this.line(item)
        }`,
      );
      if (item.event?.kind === 'message') {
        const id = item.event.source?.messageId ?? qqPayloadData(item.event.payload as Record<string, any>)?.id;
        if (id != null) messages.set(String(id), lines.length - 1);
      } else if (isSend(item.action)) {
        const id = actionResultMessageId(item.action!);
        if (id) messages.set(id, lines.length - 1);
      }
    }
    const times = [...events.map(event => event.at), ...actions.map(action => action.createdAt)];
    return { lines, sources, last: times.length ? Math.max(...times) : undefined };
  }

  private reaction(item: Item): { messageId: string; text: string } | undefined {
    const { event, action } = item;
    if (event?.kind === 'notice:reaction_add' || event?.kind === 'notice:reaction_remove') {
      const data = qqPayloadData(event.payload as Record<string, any>);
      const targetId = data?.target?.id;
      if (!targetId) return undefined;
      const actorId = qqBotActorId(event);
      const who = event.source?.own ? 'me' : actorId ? this.name(actorId, event.source?.actorName) : 'someone';
      const emoji = formatEmoji(data.emoji);
      return {
        messageId: String(targetId),
        text: event.kind === 'notice:reaction_add' ? `${who} reacted ${emoji}` : `${who} removed reaction ${emoji}`,
      };
    }
    if (action) {
      const op = actionOperation(action);
      if ((op === 'createReaction' || op === 'deleteReaction') && typeof action.args.message_id === 'string') {
        const emoji = formatEmoji({ type: action.args.type, id: action.args.id });
        return {
          messageId: action.args.message_id,
          text: op === 'createReaction' ? `me reacted ${emoji}` : `me removed reaction ${emoji}`,
        };
      }
    }
    return undefined;
  }

  private target(messageId: string, quote = false): string {
    const event = this.ctx.store.messageById(this.ctx.conversation, messageId);
    if (event?.source?.own) return 'my message';
    if (event) {
      const actorId = qqBotActorId(event);
      const who = actorId ? this.name(actorId, event.source?.actorName) : 'someone';
      const body = quote ? this.messageBody(event, false).replace(/\s+/g, ' ') : '';
      return `${eventRef(event.id)} (${who}${body ? `: ${body.length > RECORD_QUOTE_LIMIT ? `${body.slice(0, RECORD_QUOTE_LIMIT)}…` : body}` : ''})`;
    }
    if (this.ctx.store.sentMessage(messageId, requireConversationRef(this.ctx.conversation), this.ctx.conversation)) return 'my message';
    return `message ${messageId}`;
  }

  private messageId(id: string | undefined): string {
    return this.ctx.observed && id ? ` [message_id ${id}]` : '';
  }

  private messageBody(event: EnvironmentEvent, withQuote = true): string {
    const data = qqPayloadData(event.payload as Record<string, any>);
    if (!data) return event.text;
    const parts: string[] = [];
    const refId = data.message_reference?.message_id;
    if (withQuote && typeof refId === 'string' && refId) {
      parts.push(`[reply to ${this.target(refId, true)}]`);
    }
    parts.push(...this.contentParts(data, Boolean(this.ctx.observed)));
    return parts.join(' ').trim() || event.text;
  }

  private contentParts(data: Record<string, any>, numbered: boolean): string[] {
    const parts: string[] = [];
    const botIds = [this.ctx.identity.accountId, ...(this.getBotIds?.() ?? [])];
    const rawContent = typeof data.content === 'string' ? data.content : '';
    const content = stripLeadingBotMention(rawContent, botIds);
    if (content) parts.push(content);

    for (const att of extractQqBotAttachments(data.attachments, this.apiBaseUrl)) {
      if (att.kind === 'image') {
        parts.push(numbered && att.imageIndex !== undefined ? `[image ${att.imageIndex}: ${att.name}]` : `[image: ${att.name}]`);
      } else if (att.kind === 'audio') {
        parts.push(numbered && att.mediaIndex !== undefined ? `[audio ${att.mediaIndex}: ${att.name}]` : `[audio: ${att.name}]`);
      } else if (att.kind === 'video') {
        parts.push(numbered && att.mediaIndex !== undefined ? `[video ${att.mediaIndex}: ${att.name}]` : `[video: ${att.name}]`);
      } else if (att.kind === 'document') {
        parts.push(numbered && att.mediaIndex !== undefined ? `[document ${att.mediaIndex}: ${att.name}]` : `[document: ${att.name}]`);
      } else {
        parts.push(`[file: ${att.name}]`);
      }
    }
    return parts;
  }

  private line(item: Item): string {
    if (item.event) {
      const ev = item.event;
      const ref = eventRef(ev.id);
      if (ev.kind === 'message') {
        const actorId = qqBotActorId(ev);
        const who = ev.source?.own ? 'me' : actorId ? this.name(actorId, ev.source?.actorName) : 'someone';
        const body = clipRecordText(this.messageBody(ev), ref, this.ctx.observed?.limit);
        return `${ref}${this.messageId(ev.source?.messageId)} ${who}: ${body}`;
      }
      return `${ref} [${ev.kind}] ${clipRecordText(ev.text, ref, this.ctx.observed?.limit)}`;
    }

    const action = item.action!;
    const op = actionOperation(action);
    const caption = this.ctx.actionCaption?.(action);
    if (caption) return caption;
    if (isSend(action)) {
      const id = actionResultMessageId(action);
      const text = typeof action.args.content === 'string' && action.args.content.trim()
        ? action.args.content.trim()
        : action.args.media_ref !== undefined || action.args.media !== undefined
          ? '[rich media]'
          : action.args.file_image !== undefined || action.args.image !== undefined
            ? '[image]'
            : `[${op}]`;
      const statusSuffix = action.status === 'success' ? '' : ` [${action.status}]`;
      return `me${this.messageId(id)}: ${clipRecordText(text, undefined, this.ctx.observed?.limit)}${statusSuffix}`;
    }
    return `me [${op}] (${action.status})`;
  }
}

export function createQqBotChatRecordFormatter(
  apiBaseUrl?: string,
  getBotIds?: () => readonly string[],
  accountId?: string,
): ChatRecordFormatter {
  return {
    platform: 'qqbot',
    ...(accountId ? { matches: identity => identity.accountId === accountId } : {}),
    create(ctx: ChatRecordContext) {
      return new QqBotChatRecordSession(ctx, apiBaseUrl, getBotIds);
    },
  };
}

export const qqBotChatRecordFormatter: ChatRecordFormatter = createQqBotChatRecordFormatter();
