import { requireConversationRef } from './identity.js';
import { eventChat, type Action, type EnvironmentEvent } from './domain.js';
import { eventRef, type Store } from './store.js';
import { textTokens } from './context.js';
import { RUNTIME_FRAMES } from './prompts/runtime-frames.js';
import {
  DEFAULT_TIME_ZONE,
  RECORD_LINE_LIMIT,
  clipRecordText,
  dayStartMs,
  emojiLabel,
  formatChatRecordLegend,
  isValidTimeZone,
  recordClock,
  recordDay,
  recordDetails,
  recordOffset,
  recordParts,
  recordTime,
  withRecordTimeZone,
  type ChatRecordContext,
  type ChatRecordFormatter,
  type ChatRecordPage,
  type ChatRecordSession,
} from './record-format.js';
import { builtinRecordFormatters } from './apps/index.js';

export {
  DEFAULT_TIME_ZONE,
  clipRecordText,
  dayStartMs,
  emojiLabel,
  formatChatRecordLegend,
  isValidTimeZone,
  recordOffset,
  recordParts,
  recordTime,
  withRecordTimeZone,
  type ChatRecordContext,
  type ChatRecordFormatter,
  type ChatRecordPage,
  type ChatRecordSession,
};

/** How an observation shows a chat: a thought acts on what it sees, so each person comes with their ID and each message with its message_id, and text runs up to limit characters. */
interface Observed { limit: number }

/** Fallback session for platforms without a dedicated ChatRecordFormatter. */
class GenericChatRecordSession implements ChatRecordSession {
  private people = new Map<string, string>();
  constructor(private readonly ctx: ChatRecordContext) {}
  heading(): string {
    const name = this.ctx.identity.type !== 'private' ? this.ctx.store.conversationName(this.ctx.conversation) : undefined;
    return name ? `${name} [${this.ctx.conversation}]:` : `${this.ctx.conversation}:`;
  }
  title(): string {
    const name = this.ctx.identity.type !== 'private' ? this.ctx.store.conversationName(this.ctx.conversation) : undefined;
    return name ? `Chat record of ${name} (${this.ctx.conversation})` : `Chat record of ${this.ctx.conversation}`;
  }
  legend(page: ChatRecordPage): string {
    if (!page.lines.length) return '';
    return formatChatRecordLegend({
      conversation: this.ctx.conversation,
      people: [...this.people].map(([ref, name]) => `${name}=${ref}`),
      timeZone: this.ctx.timeZone,
      referenceAt: page.last,
    });
  }
  render(events: EnvironmentEvent[], actions: Action[], today = ''): ChatRecordPage {
    const tz = this.ctx.timeZone ?? DEFAULT_TIME_ZONE;
    for (const event of events) {
      if (event.source?.actor && !event.source.own) {
        const label = event.source.actorName || event.source.actor;
        if (!this.people.has(event.source.actor)) this.people.set(event.source.actor, label);
      }
    }
    const limit = this.ctx.observed?.limit ?? RECORD_LINE_LIMIT;
    const messageId = (event: EnvironmentEvent) => this.ctx.observed && event.kind === 'message' && event.source?.messageId
      ? ` [message_id ${event.source.messageId}]` : '';
    const items = [
      ...events.map(event => ({
        at: event.at,
        text: `${eventRef(event.id)}${messageId(event)} [${event.kind}] ${event.source?.own ? 'me' : [event.source?.actorName, event.source?.actor].filter(Boolean).join(' ')}: ${clipRecordText(event.text, eventRef(event.id), limit)}`,
      })),
      ...actions.map(action => {
        const caption = this.ctx.actionCaption?.(action);
        return {
          at: action.createdAt,
          text: caption !== undefined
            ? `${action.id} ${caption}`
            : `${action.id} me: ${action.kind} ${clipRecordText(JSON.stringify(action.args), action.id, limit)} → ${clipRecordText(JSON.stringify(action.result), action.id, limit)}`,
        };
      }),
    ].sort((a, b) => a.at - b.at);
    return {
      lines: items.map(item => `${recordDay(item.at, tz) === today ? '' : `${recordDay(item.at, tz)} `}${recordClock(item.at, tz)} ${item.text}`),
      last: items.at(-1)?.at,
    };
  }
}

/** Only events displayed in their own right can be omitted from recentEvents. */
export interface RecordEvidence {
  events: Set<string>;
  actionSources: Set<string>;
}

// Match only the start of a formatter's item. Quotes and folded reactions can contain other references.
const recordHeader = /^(?:\d{4}-\d{2}-\d{2} )?(?:(\d{2}:\d{2}(?::\d{2})?) )?(#[0-9a-f]{8}(?=\s|$)|a:[0-9a-f-]+|me:)/i;

/** Keep an App's compact record layout while making the held messages quotable (ADR-0016). */
function restMessageIds(lines: string[], events: EnvironmentEvent[]): string[] {
  const ids = new Map<string, string | undefined>();
  for (const event of events) {
    const ref = eventRef(event.id);
    // A short reference shared by two rows cannot safely identify a message.
    ids.set(ref, !ids.has(ref) && event.kind === 'message' ? event.source?.messageId : undefined);
  }
  return lines.map(line => {
    const header = recordHeader.exec(line);
    if (!header) return line;
    const id = ids.get(header[2]!.toLowerCase());
    if (!id) return line;
    const rest = line.slice(header[0].length);
    if (/^[ \t]+\[message_id [^\]\r\n]+\]/.test(rest)) return line;
    return `${header[0]} [message_id ${id}]${rest}`;
  });
}

// Cite the selected records, not every event in the conversation. Most formatters
// emit one chronological line per item, with optional standalone date separators.
// An App may merge reactions or suppress echoes. In that case only trust record
// headers matched against this query's own rows, never references inside chat text.
function citeRecord(
  evidence: RecordEvidence | undefined, events: EnvironmentEvent[], actions: Action[], lines: string[], timeZone: string, omitted = 0, sources?: ChatRecordPage['sources'],
) {
  if (!evidence || omitted === lines.length) return;
  if (sources && Array.isArray(sources) && sources.length === lines.length && sources.every(Array.isArray)) {
    // The formatter may collapse reactions or omit echoes. Resolve only IDs from
    // this query and only surviving lines, never IDs embedded in user text.
    const visible = new Set(sources.slice(omitted).flat());
    for (const event of events) if (visible.has(event.id)) evidence.events.add(event.id);
    for (const action of actions) if (visible.has(action.id)) {
      for (const id of action.sources) evidence.actionSources.add(id);
    }
    return;
  }
  const body = lines.flatMap((line, index) => /^[-—]+ \d{4}-\d{2}-\d{2} [-—]+$/.test(line) ? [] : [{ line, index }]);
  if (body.length === events.length + actions.length) {
    if (!omitted) {
      for (const event of events) evidence.events.add(event.id);
      for (const action of actions) for (const id of action.sources) evidence.actionSources.add(id);
      return;
    }
    const items = [
      ...events.map(event => ({ at: event.at, ids: [event.id], target: evidence.events })),
      ...actions.map(action => ({ at: action.createdAt, ids: action.sources, target: evidence.actionSources })),
    ].sort((a, b) => a.at - b.at);
    for (const [i, item] of items.entries()) {
      if (body[i]!.index >= omitted) for (const id of item.ids) item.target.add(id);
    }
    return;
  }
  const refs = new Set<string>();
  const captions: { clock: string; index: number }[] = [];
  for (const { line, index } of body) {
    const header = recordHeader.exec(line);
    if (header?.[2] === 'me:' && header[1]) captions.push({ clock: header[1], index });
    else if (header && index >= omitted) refs.add(header[2]!);
  }
  for (const event of events) if (refs.has(eventRef(event.id))) evidence.events.add(event.id);
  // Some formatters suppress incoming echoes and label sends by time and speaker
  // alone. Match them only if every send has a corresponding caption in order.
  const captioned = captions.length === actions.length && actions.every((a, i) => recordClock(a.createdAt, timeZone) === captions[i]!.clock);
  for (const [i, action] of actions.entries()) {
    if (refs.has(action.id) || (captioned && captions[i]!.index >= omitted)) {
      for (const id of action.sources) evidence.actionSources.add(id);
    }
  }
}

/** Render one conversation faithfully and in order; what to learn from it is left to the reader. */
export class ChatRecord {
  private readonly session: ChatRecordSession;
  private readonly timeZone: string;
  /** faces names platform system faces by ID, so reactions read as what they show. */
  constructor(
    private store: Store,
    private conversation: string,
    faces: Record<string, string> = {},
    private mode?: Observed | 'rest',
    actionCaption?: (action: Action) => string | undefined,
    extraFormatters: readonly ChatRecordFormatter[] = [],
    timeZone = DEFAULT_TIME_ZONE,
  ) {
    this.timeZone = timeZone;
    const identity = requireConversationRef(conversation);
    const context: ChatRecordContext = { store, conversation, identity, faces, observed: mode === 'rest' ? undefined : mode, actionCaption, timeZone };
    const formatters = extraFormatters.length ? [...extraFormatters, ...builtinRecordFormatters] : builtinRecordFormatters;
    const formatter = formatters.find(item => item.platform === identity.platform && (item.matches?.(identity) ?? true));
    this.session = formatter ? formatter.create(context) : new GenericChatRecordSession(context);
  }

  private legendFor(page: ChatRecordPage, referenceAt: number): string {
    return withRecordTimeZone(this.timeZone, () => this.session.legend({ ...page, last: page.last ?? referenceAt }));
  }

  /** Events an observation brings from this conversation, under a heading naming it; a date is given only when it is not today. */
  observe(events: EnvironmentEvent[]): string {
    const heading = this.session.heading();
    const lines = withRecordTimeZone(this.timeZone, () => this.session.render(events, [], recordDay(Date.now(), this.timeZone)).lines);
    return [heading, ...lines].join('\n');
  }

  /** Read forward from a time; reports the time of the first item not included. */
  page(from: number, limit: number, evidence?: RecordEvidence): { text: string; next?: number; through?: number } {
    const { events, actions, complete } = this.store.conversationRecord(this.conversation, from, limit);
    const page = withRecordTimeZone(this.timeZone, () => this.session.render(events, actions));
    const next = page.last === undefined ? undefined : page.last + 1;
    const header = page.lines.length ? `${this.session.title()}, from ${recordTime(from, this.timeZone)}:` : `${this.session.title()}: nothing from ${recordTime(from, this.timeZone)} on.`;
    const footer = complete ? 'This is the end of the record so far.' : `More follows: read_chat_record with from="${recordTime(next!, this.timeZone)}".`;
    const text = [header, this.legendFor(page, from), ...page.lines, footer].filter(Boolean).join('\n');
    citeRecord(evidence, events, actions, page.lines, this.timeZone, 0, page.sources);
    return { text, next: complete ? undefined : next, through: next };
  }

  /** Everything from one time through another, as it happened. Beyond budget tokens, the earliest lines are left out and counted. */
  span(from: number, until: number, budget: number, evidence?: RecordEvidence, recoveredIds?: string[]): { text: string; omitted: number } {
    const { events, actions } = recoveredIds
      ? { events: this.store.recoveredMessages(this.conversation, recoveredIds), actions: [] }
      : this.store.conversationRecord(this.conversation, from, Number.MAX_SAFE_INTEGER, until);
    const page = withRecordTimeZone(this.timeZone, () => this.session.render(events, actions));
    const lines = this.mode === 'rest' ? restMessageIds(page.lines, events) : page.lines;
    const header = `${this.session.title()}, from ${recordTime(from, this.timeZone)} through ${recordTime(until, this.timeZone)}:`;
    const overflow = (count: number) => RUNTIME_FRAMES.restOverflowNote(count, recordTime(from, this.timeZone));
    let omitted = 0; let tokens = lines.reduce((sum, line) => sum + textTokens(line) + 1, 0);
    let available = budget;
    if (this.mode === 'rest') {
      // Charge the framing too. Reserve the longest possible omission count before cutting whole lines.
      available -= textTokens(`${header}\n${this.legendFor({ lines }, until)}`);
      if (tokens > available) available -= textTokens(`\n${overflow(lines.length)}`);
    }
    while (omitted < lines.length && tokens > available) tokens -= textTokens(lines[omitted++]!) + 1;
    const kept = lines.slice(omitted);
    const text = [header, this.legendFor({ lines: kept }, until), ...(kept.length ? kept : ['(nothing)']),
      this.mode === 'rest' && omitted ? overflow(omitted) : ''].filter(Boolean).join('\n');
    if (this.mode === 'rest' && textTokens(text) > budget) {
      const note = `${this.conversation}: ${overflow(lines.length)}`;
      return { text: textTokens(note) <= budget ? note : '', omitted: lines.length };
    }
    citeRecord(evidence, events, actions, lines, this.timeZone, omitted, page.sources);
    return { text, omitted };
  }

  /** The latest items containing a phrase or written by one person, in order. */
  matches(limit: number, match: { query?: string; person?: string }, evidence?: RecordEvidence): string {
    const { events, actions } = this.store.conversationMatches(this.conversation, limit, match);
    const page = withRecordTimeZone(this.timeZone, () => this.session.render(events, actions));
    const what = [match.query && `containing "${match.query}"`, match.person && `from ${match.person}`].filter(Boolean).join(' and ');
    const text = [`${this.session.title()}: latest items ${what}.`, this.legendFor(page, Date.now()), ...(page.lines.length ? page.lines : ['(none)'])].filter(Boolean).join('\n');
    citeRecord(evidence, events, actions, page.lines, this.timeZone, 0, page.sources);
    return text;
  }
}

/** Fields a non-chat pushed event already says, by its kind or envelope. */
const pushKeys = new Set(['time', 'self_id', 'post_type', 'notice_type', 'request_type', 'meta_event_type', 'sub_type']);

/**
 * The events of one observation as lines: each chat's events in the form of its record, and the program's own events, such as wakes,
 * notes, and requests, one line each, in the order each first appears. Text runs up to limit characters before read_event is needed.
 */
export function observationText(
  store: Store,
  events: EnvironmentEvent[],
  faces: Record<string, string>,
  limit: number,
  extraFormatters: readonly ChatRecordFormatter[] = [],
  timeZone = DEFAULT_TIME_ZONE,
): string {
  const groups = new Map<string, EnvironmentEvent[]>();
  for (const event of events) { const key = eventChat(event) ?? event.id; groups.set(key, [...groups.get(key) ?? [], event]); }
  const today = recordDay(Date.now(), timeZone);
  return [...groups].map(([key, items]) => {
    if (key !== items[0]!.id) return new ChatRecord(store, key, faces, { limit }, undefined, extraFormatters, timeZone).observe(items);
    const event = items[0]!; const ref = eventRef(event.id);
    const pushed = typeof event.payload.post_type === 'string';
    // A push's text only repeats its kind. A review's prompt is its instructions, which must arrive whole.
    const text = pushed && event.kind.includes(event.text) ? '' : ` ${event.kind === 'memory_maintenance' ? event.text : clipRecordText(event.text, ref, limit)}`;
    const extra = event.kind === 'wake' || pushed ? recordDetails(event.payload, pushKeys) : '';
    return `${recordDay(event.at, timeZone) === today ? '' : `${recordDay(event.at, timeZone)} `}${recordClock(event.at, timeZone)} ${ref} [${event.kind}]${event.source?.actor ? ` ${event.source.actor}` : ''}${text}${extra}`;
  }).join('\n');
}
