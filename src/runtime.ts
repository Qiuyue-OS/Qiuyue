import type { Config } from './config.js';
import type { Brain } from './brain.js';
import { Store, type PendingTiming } from './store.js';
import { errorText, type EnvironmentEvent, type Wake } from './domain.js';
import { recordTime } from './record.js';
import { waitFor } from './async.js';

export interface FreeTimeView { now: number; heardAt: number; quietMs: number; lifeWakes: { at: number; freeTime: boolean }[]; plans: Wake[] }

/** Duck-typed summary of an App background or periodic job (merged into kernel task snapshots). */
export interface KernelAppJobSummary {
  readonly instanceId: string;
  readonly appId: string;
  readonly kind: 'background' | 'every' | (string & {});
  readonly label: string;
  readonly running: boolean;
  readonly runs: number;
  readonly failures: number;
  readonly lastStartedAt?: number;
  readonly lastFinishedAt?: number;
  readonly lastError?: string;
}

export type KernelTaskTarget = 'thought' | 'review' | 'compaction';

export interface KernelTaskCancelResult {
  target: KernelTaskTarget;
  cancelled: boolean;
}

export interface KernelTaskNextWake {
  id: string;
  title: string;
  kind: Wake['kind'];
  dueAt: number;
  rest: boolean;
}

export interface KernelTaskSnapshot {
  checkedAt: string;
  running: boolean;
  paused: boolean;
  lifeEnabled: boolean;
  maintenance: boolean;
  retryAfter: number | null;
  thought: {
    active: boolean;
    startedAt: number | null;
    streaming: boolean;
  };
  review: {
    active: boolean;
    kind: 'review' | 'revisit' | null;
    startedAt: number | null;
  };
  compaction: {
    active: boolean;
    startedAt: number | null;
  };
  rest: {
    resting: boolean;
    restingSince: number | null;
    nextWake: KernelTaskNextWake | null;
  };
  queue: {
    waking: number;
    ambient: number;
    processing: number;
  };
  appJobs: KernelAppJobSummary[];
}

/** Build a kernel task snapshot directly from the store when no daemon runtime is attached. */
export function inspectOfflineTasks(store: Store, appJobs?: readonly KernelAppJobSummary[], now = Date.now()): KernelTaskSnapshot {
  const settings = store.settings();
  const resting = store.resting(now);
  const restingSince = resting ? store.setting<number | null>('restingSince', null) : null;
  const pendingWakes = store.wakes().filter(wake => wake.status === 'pending' && (wake.kind !== 'life' || settings.lifeEnabled));
  const restWake = resting ? pendingWakes.find(wake => wake.rest && wake.dueAt > now) : undefined;
  const chosenWake = restWake ?? pendingWakes[0];
  const nextWake: KernelTaskNextWake | null = chosenWake
    ? { id: chosenWake.id, title: chosenWake.title, kind: chosenWake.kind, dueAt: chosenWake.dueAt, rest: Boolean(chosenWake.rest) }
    : null;
  const queueRow = store.db.prepare(`SELECT
    sum(CASE WHEN status='pending' AND ambient_flag=0 THEN 1 ELSE 0 END) AS waking,
    sum(CASE WHEN status='pending' AND ambient_flag=1 THEN 1 ELSE 0 END) AS ambient,
    sum(CASE WHEN status='processing' THEN 1 ELSE 0 END) AS processing
    FROM events WHERE status IN ('pending', 'processing')`).get()!;
  return {
    checkedAt: new Date(now).toISOString(),
    running: false,
    paused: settings.paused,
    lifeEnabled: settings.lifeEnabled,
    maintenance: false,
    retryAfter: null,
    thought: { active: false, startedAt: null, streaming: false },
    review: { active: false, kind: null, startedAt: null },
    compaction: { active: false, startedAt: null },
    rest: { resting, restingSince, nextWake },
    queue: {
      waking: Number(queueRow.waking ?? 0),
      ambient: Number(queueRow.ambient ?? 0),
      processing: Number(queueRow.processing ?? 0),
    },
    appJobs: appJobs ? appJobs.map(job => ({ ...job })) : [],
  };
}
/** A quiet stretch offers free time unless the digital life rests, another life wake is near, or the day's free time is spent (ADR-0015). */
export function freeTimeDue({ now, heardAt, quietMs, lifeWakes, plans }: FreeTimeView, { gapMs, perDay }: Config['life']['freeTime']): boolean {
  if (now - heardAt < quietMs || plans.some(wake => wake.rest && wake.status === 'pending')) return false;
  // A plan already woken counts through its wake event; left unfinished, it would otherwise hold free time back for good.
  if (lifeWakes.some(wake => now - wake.at < gapMs) || plans.some(wake => wake.kind === 'life' && wake.status === 'pending' && wake.dueAt - now < gapMs)) return false;
  return lifeWakes.filter(wake => wake.freeTime && now - wake.at < 86_400_000).length < perDay;
}

/** Structured Markdown review prompt preserving all ADR-0012 / ADR-0025 / ADR-0026 / ADR-0028 rules. */
export function buildReviewPrompt(chats: string, noted: string): string {
  const sections: string[] = [
    'Time to consolidate memory, apart from your conversations: new messages go to them as usual, and nothing you do here reaches anyone. If you find something you still owe someone, schedule it as a commitment.',
  ];
  if (chats) {
    sections.push(
      `## Unreviewed Chats\nUnreviewed chat records: ${chats}.\nRead them with read_chat_record, which continues where your last review stopped; you decide how much to read.`,
      `## 1. What Happened First\n- Start with what happened as the record shows it. Find what someone asked of you and whether you did it, where someone corrected, questioned, or contradicted you, or said again something you had not taken up, and check what you said you did or saw against your actions; keep those corrections in what you save.\n- Your own feelings are yours to write, but how someone took your words is only what their replies show, and what they did after their last message, such as going to sleep or back to work, is unknown unless they said so. Where the record does not show whether something helped, leave it unstated rather than guessing how it went.`,
      `## 2. People & Lasting Facts\n- Keep first what lasts about people, shared moments, and the group. Keep as an entry of its own anything the record shows that you would want to have the next time that person or group comes up, however small, and say who said what, and in what order, as the record has it.\n- For impressions, prioritize lasting personal facts, preferences, nicknames, running jokes, promises, and your relationship (with higher importance) over rules for answering someone; put one-off daily events in experience rather than in impressions.`,
      `## 3. Compare Your Lines & Participation\n- Look at how as much as what. After reading a chat, read your own lines there alone with read_chat_record person=self.\n- Quote a few of yours beside a few of theirs from the same moments and say how they differ in form and in how they take up what was said: what most of their lines share that yours lack, and what yours share that theirs lack.\n- Look at length, how many clauses a line has, punctuation and tone words, messages that are only a sticker or image, several short messages in a row, joining in, how they play along with jokes, exaggerations, and shared photos instead of describing a picture, restating someone's point, or taking a joke literally, and how they responded to you—treating a single person copying your line verbatim with a deadpan face, or silence after an earnest question at a joke, as signs that your line landed stiffly rather than as a practice to keep.\n- Do the same for reactions and stickers: count yours and ask whether anyone else used them that often over the same stretch, and in which situations they use which.\n- Check your participation in both directions: whether you chimed in on unaddressed lines far more often than others or stepped into exchanges between other people, and whether you stayed silent, stiff, or terse when an open conversation, someone talking with you, or a quiet lull had natural room for you (occasional casual sharing during a lull is not interrupting); describe when to join and when to let pass by the conversational situation rather than by topic keywords.`,
      `## 4. Writing & Retiring Development Entries\n- Record what you see them do as practices, and keep as habits the ways of writing and joining in that suit you. Write a habit when the record shows the same thing more than once, not for a single joke, tease, or slip.\n- Word each habit and practice the way you would say it to yourself in plain speech: the situation, then what you do, in a full short sentence or two, without dates or names, which its sources already hold.\n- Retire a habit or practice only when the record shows it no longer holds: people there doing freely, with nobody minding, what it has you avoid, or another entry already saying it. One about how you write or reply, such as length, wording, quoting, or stickers, is not retired for being a restriction.\n- Whatever you save or revise here, give its sources: the lines of the record that show it. Each habit, practice, and thing you know of a person is an entry of its own that says one thing: revise the entries this record changes, add what is new as new entries, and leave the others as they stand. A habit says when it applies and when it does not. Development holds everywhere unless it belongs to one group alone.\n- Before you revise a habit or practice, see whose lines its examples come from: if they all come from one person, it is about that person even when it is worded for friends in general, so put what still holds into your impression of them and retire the habit or practice instead of revising it.`,
    );
  } else {
    sections.push('## Review Scope\nReview recent experiences and revise practices, habits, and impressions of people.');
  }
  sections.push(
    `## 5. Experiences & Conversation Notes\n- Save experiences that matter in their own right, each telling one thing under a title that names it, and retire entries that no longer hold. When saving or revising an experience or impression, you may include a concise description (30–80 chars of recall cues: people, nicknames, abbreviations, key topics) to help spontaneous recall surface it.${noted ? `\n- Since your last review you kept these in conversation, as they were said: ${noted}. Each had only that moment to go on. As you read the record, check them against it: correct or retire what it does not bear out, and leave what holds as it is.` : ''}`,
  );
  return sections.join('\n\n');
}

export class LifeRuntime {
  private timer?: ReturnType<typeof setInterval>;
  private work?: Promise<void>;
  private steering: Promise<void> = Promise.resolve();
  private consolidating?: Promise<void>;
  private consolidationGeneration = -1;
  private consolidated = false;
  private activeThought?: { startedAt: number; cancelled: boolean };
  private activeReview?: { kind: 'review' | 'revisit'; startedAt: number; cancelled: boolean };
  private activeCompaction?: { startedAt: number; cancelled: boolean };
  private settledAt = 0;
  private ticking = false;
  private retryAfter = 0;
  private stopped = false;
  private started = false;
  private maintenance = false;
  private nextRetention = 0;
  private nextFreeTime = 0;
  /** The quiet stretch being waited out: since when, and how long this one must last. */
  private quiet = { heardAt: -1, needMs: 0 };
  /** The memory review under way, which runs beside the thoughts rather than taking their turn (ADR-0012). */
  private reviewing?: Promise<void>;
  /** Not before this does the next batch of old memories start: at once after one that finished, later after one that did not. */
  private revisitAfter = 0;
  /** Without a reviewer, no review runs. */
  constructor(readonly config: Config, readonly store: Store, readonly brain: Brain, readonly reviewer?: Brain, private random = Math.random) {}
  start() {
    if (this.started) throw new Error('The runtime has already started.');
    this.started = true;
    this.store.recover();
    // Lists kept from before entries said one thing each are split once, before any thought reads them (ADR-0025).
    this.store.splitDevelopment(this.config.development.entryChars);
    if (this.store.setting<number | null>('lastReviewAt', null) === null) {
      const prior = this.store.setting<number>('notedReviewedAt', 0);
      this.store.setSetting('lastReviewAt', prior > 0 ? prior : Date.now());
    }
    if (this.store.settings().lifeEnabled && !this.store.wakes().some(wake => wake.kind === 'life')) this.store.schedule('Consider what you want to do and schedule your next activity; you may also rest.', 'life', Date.now());
    this.timer = setInterval(() => { void this.tick(); }, this.config.limits.tickMs);
    void this.tick();
  }
  async tick() {
    if (!this.started || this.stopped || this.ticking || this.maintenance) return;
    this.ticking = true;
    try {
      const settings = this.store.settings();
      if (settings.paused || (this.work && settings.generation !== this.brain.thought.generation)
        || (this.consolidating && !this.activeCompaction?.cancelled && settings.generation !== this.consolidationGeneration)) this.brain.abort();
      if (settings.paused || (this.reviewing && settings.generation !== this.reviewer!.thought.generation)) this.reviewer?.abort();
      if (settings.paused) return;
      const now = Date.now();
      if (now >= this.nextRetention) { this.store.retain(this.config.memory.retentionDays); this.nextRetention = now + 3_600_000; }
      this.store.enqueueDue(now);
      // Persist-only suppression for operator conversation policies and ignored bots (ADR-0011 / ADR-0030).
      this.store.applyPolicies(this.config.policies);
      // After due wakes are queued, so the wake a rest was for ends it.
      const resting = this.rest(now);
      if ((this.config.limits.modelCallsPerDay !== null && this.store.dailyCalls(now, this.config.timeZone) >= this.config.limits.modelCallsPerDay) || now < this.retryAfter) return;
      // Life wakes wait for thoughts, while background compaction does not hold any observation.
      let pending = this.store.pendingTiming(settings.lifeEnabled && !this.work, resting, now);
      // Events received above (due wakes) are stamped after `now`; time them against a later clock.
      let checkedAt = Date.now();
      const idle = !this.work && pending.first === undefined && checkedAt - this.settledAt >= this.config.compaction.idleAfterMs;
      this.startReview(idle, now);
      if (idle) this.startRevisit(now);
      if (this.work && !this.brain.streaming) return;
      if (idle && settings.lifeEnabled && this.offerFreeTime(now)) { pending = this.store.pendingTiming(settings.lifeEnabled, resting, now); checkedAt = Date.now(); }
      if (!this.ready(pending, checkedAt, resting)) {
        if (idle && !this.consolidated && !this.consolidating && pending.first === undefined) this.consolidate();
        return;
      }
      // Anything that wakes or steers a thought during rest brings the held chat with it.
      if (resting) this.store.transaction(() => this.setAsideRest(this.store.setting<number>('restingSince'), checkedAt));
      // A life wake waits for the thought under way to end rather than steering it.
      const observation = this.store.claim(this.config.limits.batchSize, settings.lifeEnabled && !this.work, resting, checkedAt);
      if (!observation) return;
      this.store.log('observation_dispatched', { batchId: observation.batchId, mode: this.work ? 'steer' : 'run', events: observation.events.length, waitedMs: checkedAt - Math.min(...observation.events.map(event => event.receivedAt ?? checkedAt)) });
      if (this.work) {
        // Image downloads must not hold the tick; chaining keeps steered observations in arrival order.
        this.steering = this.steering.then(() => this.brain.steer(observation)).then(accepted => { if (!accepted) this.store.releaseBatch(observation.batchId); }, error => {
          this.store.log('runtime_error', { message: errorText(error) }); this.store.releaseBatch(observation.batchId);
        });
      } else {
        const thoughtState = { startedAt: Date.now(), cancelled: false };
        this.activeThought = thoughtState;
        const timeout = this.config.limits.runTimeoutMs === null ? undefined : setTimeout(() => this.brain.abort(), this.config.limits.runTimeoutMs);
        this.work = this.brain.run(observation).catch(error => {
          // A thought the operator's change ended did not fail: its events are observed again at once, with nothing to wait out.
          const now = this.store.settings();
          if (thoughtState.cancelled || now.paused || now.generation !== settings.generation) {
            this.store.log('thought_interrupted', { message: errorText(error), ...(thoughtState.cancelled ? { reason: 'task_cancelled' } : {}) });
            return;
          }
          this.store.log('thought_error', { message: errorText(error) }); this.retryAfter = Date.now() + 30_000;
        }).finally(() => {
          if (timeout !== undefined) clearTimeout(timeout);
          this.store.releaseClaims(); this.work = undefined;
          if (this.activeThought === thoughtState) this.activeThought = undefined;
          this.settledAt = Date.now(); this.consolidated = false;
        });
      }
    } catch (error) { this.store.log('runtime_error', { message: errorText(error) }); }
    finally { this.ticking = false; }
  }
  /** Review waits for a quiet moment, unless the backlog has grown well past its threshold. Counts substantive processed events (excluding ambient/transport) or triggers on reflectionMaxHours when unread chat exists. One runs at a time, apart from the conversations (ADR-0012). */
  private startReview(idle: boolean, now: number) {
    const reviewer = this.reviewer;
    if (!reviewer || this.reviewing) return;
    const count = this.store.substantiveProcessedCount();
    const watermark = this.store.setting<number>('reflectionWatermark');
    const every = this.config.memory.reflectionEveryEvents;
    const countDue = count - watermark >= every && (idle || count - watermark >= every * 3);
    const maxHours = this.config.memory.reflectionMaxHours;
    const lastReviewAt = this.store.setting<number>('lastReviewAt', 0) || now;
    let backlog: { conversation: string; messages: number; since: number }[] | undefined;
    const timeDue = !countDue && idle && maxHours > 0 && now - lastReviewAt >= maxHours * 3_600_000
      && (backlog = this.store.reviewBacklog(now, this.config.policies.ignoredActors)).length > 0;
    if (!countDue && !timeDue) return;
    backlog ??= this.store.reviewBacklog(now, this.config.policies.ignoredActors);
    const tz = this.config.timeZone;
    const chats = backlog.map(item => `${item.conversation}: ${item.messages} new messages since ${recordTime(item.since, tz)}`).join('; ');
    // What she kept as it was said had only that moment to go on; the review has the record (ADR-0028).
    const noted = this.store.notedSince(this.store.setting<number>('notedReviewedAt', 0)).map(memory => `${memory.id} (${memory.kind}: ${memory.title})`).join('; ');
    const text = buildReviewPrompt(chats, noted);
    const key = timeDue ? `maintenance:time:${now}` : `maintenance:${watermark}:${count}`;
    // Perceived by the review alone, so no thought claims it.
    const event = this.store.receive({ key, kind: 'memory_maintenance', at: now, text, payload: { backlog } }, true);
    this.store.setSetting('reflectionWatermark', count);
    this.store.setSetting('notedReviewedAt', now);
    this.store.setSetting('lastReviewAt', now);
    if (event) this.review(reviewer, event, 'review');
  }
  /**
   * Going back over old memories is done once (ADR-0028): batch follows batch in any quiet moment with no review under way, and
   * a review that is due takes its turn between them. A batch counts as gone over only when its review finishes, so one that
   * stops is taken up again, after a wait, so that a failure that lasts does not repeat without pause. When none are left it is
   * over for good.
   */
  private startRevisit(now: number) {
    const reviewer = this.reviewer; const { revisitBatch, experienceChars } = this.config.memory;
    if (!reviewer || this.reviewing || !revisitBatch || now < this.revisitAfter || this.store.setting('revisitsDone', false)) return;
    const due = this.store.revisitDue(revisitBatch, experienceChars, now);
    if (!due.length) {
      // Those written within the last day are still settling; ask again later rather than at every tick.
      if (this.store.revisitPending(experienceChars)) this.revisitAfter = now + 600_000;
      else { this.store.setSetting('revisitsDone', true); this.store.log('revisits_done', {}); }
      return;
    }
    this.revisitAfter = now + 600_000;
    const tz = this.config.timeZone;
    const listed = due.map(({ memory, spans }) => `- ${memory.id} (${memory.title}), written ${recordTime(memory.createdAt, tz)}: ${spans.length ? spans.map(span => `${span.events} events in ${span.conversation} from ${recordTime(span.from, tz)} to ${recordTime(span.to, tz)}`).join('; ') : 'the events it rested on are no longer kept'}`).join('\n');
    const text = `Time to go back over memories you wrote a while ago, apart from your conversations: new messages go to them as usual, and nothing you do here reaches anyone. A memory is written in the moment, before you know what will matter. It may tell several things at once, hold something you got wrong, or have in it something lasting about a person that you have since stopped keeping. Going back with the record beside it is how you find out. For each memory below, read it with recall and its id, and read the chat it rests on with read_chat_record from the time given. Then leave it as you would want to find it later. Where the record shows something other than what it says, correct it, keeping who said what, and in what order, as the record has it. Where it tells several separate things, keep each one worth keeping as an experience of its own, under a title that names it and with the events of that thing as its sources, which a review always gives, never the memory it came from: supersede the old memory with one of them, write the others as new, and let go of what is not worth keeping. Where it holds something lasting that you do not already keep, save that as an entry about the person or the group: who a nickname or a running joke means, where someone lives or studies, what someone asked of you, what you told someone about yourself, how a group does things. Say the lasting thing itself in a sentence, one thing to an entry. The occasion stays in the experience, and one occasion shows what happened once, not what someone always does. runtime_data shows what you already keep about the people and chats concerned. A memory that is right and tells one thing needs nothing. The record is what happened: what it does not show stays unknown, and what you felt is yours to keep.\nMemories to go back over:\n${listed}`;
    const ids = due.map(({ memory }) => memory.id);
    const event = this.store.receive({ key: `revisit:${now}`, kind: 'memory_maintenance', at: now, text, payload: { revisit: ids, backlog: due.flatMap(({ spans }) => spans.map(span => ({ conversation: span.conversation, since: span.from, until: span.to }))) } }, true);
    if (event) this.review(reviewer, event, 'revisit', () => { this.store.markRevisited(ids); this.store.log('revisit_finished', { memories: ids }); this.revisitAfter = 0; });
  }
  /** Run one review beside the thoughts. What it read and saved before stopping stays; the next reads on from there. */
  private review(reviewer: Brain, event: EnvironmentEvent, kind: 'review' | 'revisit', finished?: () => void) {
    const reviewState = { kind, startedAt: Date.now(), cancelled: false };
    this.activeReview = reviewState;
    const timeout = this.config.limits.runTimeoutMs === null ? undefined : setTimeout(() => reviewer.abort(), this.config.limits.runTimeoutMs);
    this.reviewing = reviewer.review({ batchId: `review:${event.id}`, events: [event] }).then(finished).catch(error => {
      this.store.log('review_stopped', { message: errorText(error), ...(reviewState.cancelled ? { reason: 'task_cancelled' } : {}) });
    }).finally(() => {
      if (timeout !== undefined) clearTimeout(timeout);
      this.reviewing = undefined;
      if (this.activeReview === reviewState) this.activeReview = undefined;
      // What it handed on comes to the conversations together, so revisions that one plan cites start one thought rather than one each.
      try { this.store.noticeRevisions(reviewer.thought.handedOn ?? []); } catch (error) { this.store.log('runtime_error', { message: errorText(error) }); }
    });
  }
  /** Once a minute while idle, see whether the quiet stretch, its length drawn afresh each time one begins, offers a free-time life wake (ADR-0015). */
  private offerFreeTime(now: number) {
    const free = this.config.life.freeTime;
    if (!free.enabled || now < this.nextFreeTime) return false;
    this.nextFreeTime = now + 60_000;
    const heardAt = this.store.lastHeard() ?? 0;
    if (heardAt !== this.quiet.heardAt) this.quiet = { heardAt, needMs: free.quietMinMs + Math.floor(this.random() * (free.quietMaxMs - free.quietMinMs + 1)) };
    const view = { now, heardAt, quietMs: this.quiet.needMs, lifeWakes: this.store.lifeWakesSince(now - Math.max(free.gapMs, 86_400_000)), plans: this.store.wakes() };
    if (!freeTimeDue(view, free)) return false;
    const minutes = Math.floor((now - heardAt) / 60_000);
    this.store.receive({ key: `free-time:${now}`, kind: 'wake', at: now, text: `Free time: your chats have been quiet for ${heardAt ? `${minutes} minutes` : 'a while'}. Do something of your own or rest, as you like.`, payload: { wakeKind: 'life', freeTime: true } });
    return true;
  }
  /** A burst starts one thought once the environment goes quiet; unaddressed group chatter can use a longer debounce window while addressed/private chats and recalls stay snappy. While a thought is active, only urgent events steer immediately; unaddressed group chatter still waits for its debounce window so active groups batch cleanly instead of chaining single-message turns. Ambient events never wake or steer on their own, and during a rest they wait for something that does. */
  private ready({ first, last, ambient, urgentFirst }: PendingTiming, now: number, resting: boolean) {
    const { debounceMs, maxDelayMs, ambientDelayMs } = this.config.limits;
    const groupDebounceMs = this.config.limits.groupDebounceMs ?? debounceMs;
    const groupMaxDelayMs = this.config.limits.groupMaxDelayMs ?? maxDelayMs;
    if (first === undefined) return !this.work && !resting && ambient !== undefined && now - ambient >= ambientDelayMs;
    if (this.work !== undefined && urgentFirst !== undefined) return true;
    if (urgentFirst !== undefined) {
      return now - (last ?? first) >= debounceMs || now - urgentFirst >= maxDelayMs || now - first >= groupMaxDelayMs;
    }
    return now - (last ?? first) >= groupDebounceMs || now - first >= groupMaxDelayMs;
  }
  /** Whether the digital life rests now. Held group chat accompanies the next thought, or comes when the rest ends, as one chat-record note (ADR-0016). */
  private rest(now: number) {
    const resting = this.store.resting(now);
    const since = this.store.setting<number | null>('restingSince');
    if (resting && since === null) this.store.setSetting('restingSince', now);
    if (!resting && since !== null) this.store.transaction(() => { this.setAsideRest(since, now); this.store.setSetting('restingSince', null); });
    return resting;
  }
  private setAsideRest(since: number, now: number) {
    const held = this.store.restHeld(now);
    if (!held.length) return;
    const groups = new Map<string, EnvironmentEvent[]>();
    for (const event of held) groups.set(event.source!.conversation!, [...groups.get(event.source!.conversation!) ?? [], event]);
    const chats = [...groups].map(([conversation, events]) => {
      const messages = events.filter(event => event.kind === 'message').length;
      return { conversation, from: events[0]!.at, messages, notices: events.length - messages };
    });
    // One observation by events would be several times the size of the same chat as a record, and would come in batches.
    this.store.setAside(held.map(event => event.id));
    const tz = this.config.timeZone;
    const lines = chats.map(chat => `${chat.conversation}: ${chat.messages} messages${chat.notices ? ` and ${chat.notices} notices such as reactions and pokes` : ''} from ${recordTime(chat.from, tz)}`);
    this.store.receive({ key: `rest:${held[0]!.id}`, kind: 'rest_backlog', at: now, text: `While you rested from ${recordTime(since, tz)} to ${recordTime(now, tz)}, group chat not addressed to you waited: ${lines.join('; ')}. Its record follows.`, payload: { since, until: now, chats } });
  }
  /** Compact an oversized working context once per idle period, so a later observation does not wait for it. */
  private consolidate() {
    const compactionState = { startedAt: Date.now(), cancelled: false };
    this.consolidated = true; this.consolidationGeneration = this.store.settings().generation;
    this.activeCompaction = compactionState;
    this.consolidating = this.brain.consolidate().catch(error => {
      this.store.log('consolidation_stopped', { message: errorText(error), ...(compactionState.cancelled ? { reason: 'task_cancelled' } : {}) });
    }).finally(() => {
      this.consolidating = undefined;
      if (this.activeCompaction === compactionState) this.activeCompaction = undefined;
    });
  }
  /** Inspect active kernel tasks, rest state, event queue, and optional App background jobs. */
  inspectTasks(appJobs?: readonly KernelAppJobSummary[], now = Date.now()): KernelTaskSnapshot {
    const base = inspectOfflineTasks(this.store, appJobs, now);
    const thoughtActive = Boolean(this.work || this.activeThought);
    const reviewActive = Boolean(this.reviewing || this.activeReview);
    const compactionActive = Boolean(this.consolidating || this.activeCompaction);
    return {
      ...base,
      running: this.started && !this.stopped,
      maintenance: this.maintenance,
      retryAfter: this.retryAfter > now ? this.retryAfter : null,
      thought: {
        active: thoughtActive,
        startedAt: thoughtActive ? (this.activeThought?.startedAt ?? null) : null,
        streaming: thoughtActive && this.brain.streaming,
      },
      review: {
        active: reviewActive,
        kind: reviewActive ? (this.activeReview?.kind ?? null) : null,
        startedAt: reviewActive ? (this.activeReview?.startedAt ?? null) : null,
      },
      compaction: {
        active: compactionActive,
        startedAt: compactionActive ? (this.activeCompaction?.startedAt ?? null) : null,
      },
    };
  }
  /** Administrative cancellation of one active kernel task (ADR-0003). Never marks unknown actions failed (ADR-0008). */
  cancelTask(target: KernelTaskTarget): KernelTaskCancelResult {
    if (target === 'thought') {
      if (!this.work && !this.activeThought) return { target, cancelled: false };
      if (this.activeThought) this.activeThought.cancelled = true;
      this.brain.cancelThought();
      this.store.log('control', { command: 'tasks.cancel', target });
      return { target, cancelled: true };
    }
    if (target === 'review') {
      if ((!this.reviewing && !this.activeReview) || !this.reviewer) return { target, cancelled: false };
      if (this.activeReview) this.activeReview.cancelled = true;
      this.reviewer.abort();
      this.store.log('control', { command: 'tasks.cancel', target });
      return { target, cancelled: true };
    }
    if (target === 'compaction') {
      if (!this.consolidating && !this.activeCompaction) return { target, cancelled: false };
      const compaction = this.activeCompaction;
      const wasCancelled = compaction?.cancelled ?? false;
      if (compaction) compaction.cancelled = true;
      if (!this.brain.cancelCompaction()) {
        if (compaction) compaction.cancelled = wasCancelled;
        return { target, cancelled: false };
      }
      this.store.log('control', { command: 'tasks.cancel', target });
      return { target, cancelled: true };
    }
    throw new Error(`Unknown task target: ${String(target)}. Use thought, review, or compaction.`);
  }
  async idle() { await this.work; await this.steering; await this.reviewing; await this.consolidating; }
  /** Perception writes directly to the store. Only dispatch pauses while both brains and housekeeping drain. */
  async maintain<T>(signal: AbortSignal, change: () => Promise<T>): Promise<T> {
    if (this.maintenance || this.stopped) throw new Error('The runtime is already in maintenance or stopping.');
    this.maintenance = true;
    try { await waitFor(this.idle(), signal); signal.throwIfAborted(); if (this.stopped) throw new Error('The runtime is stopping.'); return await change(); }
    finally { this.maintenance = false; void this.tick(); }
  }
  abort() { this.brain.abort(); this.reviewer?.abort(); }
  async stop() { this.stopped = true; if (this.timer) clearInterval(this.timer); this.abort(); await this.idle(); }
  control(command: string, value?: boolean) {
    this.store.transaction(() => {
      if (command === 'pause' || command === 'resume') this.store.setSetting('paused', command === 'pause');
      else if (command === 'life' && typeof value === 'boolean') this.store.setSetting('lifeEnabled', value);
      else throw new Error('Unknown control command.');
      this.store.bumpGeneration(true);
    });
    this.abort();
    if (command === 'resume') this.retryAfter = 0;
    if (command === 'life' && value && !this.store.wakes().some(wake => wake.kind === 'life')) this.store.schedule('Plan your own life according to your current persona and interests.', 'life', Date.now());
    this.store.log('control', { command, value });
    return this.store.status(this.config.timeZone);
  }
}
