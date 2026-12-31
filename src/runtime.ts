import { statSync } from 'node:fs';
import { DeepSeekTurnInterrupted } from './deepseek-store.js';
import { CHATGPT, oauthFile, oauthStatus } from './oauth-store.js';
import { SubscriptionChanged, USAGE_URL } from './oauth-openai.js';
import { loadConfig, type Config } from './config.js';
import { Credentials } from './credentials.js';
import type { AttentionHealth, FailureCategory } from './attention-health.js';
import { stableJson } from './brain-observation.js';
import { classifyError, contentRefusal, providerRetryAt, retryDelay, summaryDiagnostic } from './failure-policy.js';
import { dayStartMs } from './record-format.js';
import type { Brain } from './brain.js';
import { Store, digest, isolationThreshold, type FailureStreak, type PendingTiming } from './store.js';
import { RuntimePresence } from './store/runtime-presence.js';
import { errorText, OPENING_LIFE_WAKES, type EnvironmentEvent, type Wake } from './domain.js';
import { recordTime } from './record.js';
import { waitFor } from './async.js';
import { RUNTIME_FRAMES, renderReviewTaskPrompt, renderRevisitTaskPrompt } from './prompts/runtime-frames.js';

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
  health?: AttentionHealth;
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
export function inspectOfflineTasks(store: Store, appJobs?: readonly KernelAppJobSummary[], now = Date.now()): KernelTaskSnapshot & { health: AttentionHealth } {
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
    health: store.attentionHealth(),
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

/** Structured Markdown review prompt loaded from src/prompts/tasks/review.md preserving ADR-0012 / ADR-0025 / ADR-0026 / ADR-0028 rules. */
export function buildReviewPrompt(chats: string, noted: string): string {
  return renderReviewTaskPrompt(chats, noted);
}

/** The daemon builds its model clients against an immutable credential snapshot. */
interface ModelRecovery {
  credentials: Credentials;
  rebuild(config: Config, credentials: Credentials): { brain: Brain; reviewer?: Brain } | undefined;
}

export class LifeRuntime {
  private timer?: ReturnType<typeof setInterval>;
  private work?: Promise<void>;
  private steering: Promise<void> = Promise.resolve();
  private consolidating?: Promise<void>;
  private consolidationGeneration = -1;
  private consolidated = false;
  private activeThought?: { startedAt: number; cancelled: boolean; isolated?: boolean };
  private activeReview?: { kind: 'review' | 'revisit'; startedAt: number; cancelled: boolean };
  private activeCompaction?: { startedAt: number; cancelled: boolean };
  private settledAt = 0;
  private ticking = false;
  private failures = 0;
  private streakIdentity?: string;
  private wait?: { category: FailureCategory; until: number } | { category: 'auth' | 'not_found'; identity: string };
  private checkedModel?: { revision: string; model: Config['model'] };
  private stopped = false;
  private started = false;
  private maintenance = false;
  private nextRetention = 0;
  private readonly presence = new RuntimePresence();
  private nextFreeTime = 0;
  /** The quiet stretch being waited out: since when, and how long this one must last. */
  private quiet = { heardAt: -1, needMs: 0 };
  /** The memory review under way, which runs beside the thoughts rather than taking their turn (ADR-0012). */
  private reviewing?: Promise<void>;
  /** Not before this does the next batch of old memories start: at once after one that finished, later after one that did not. */
  private revisitAfter = 0;
  private reviewAfter = 0;
  /** Without a reviewer, no review runs. */
  constructor(readonly config: Config, readonly store: Store, public brain: Brain, public reviewer?: Brain,
    private random = Math.random, private recovery?: ModelRecovery) {}
  start() {
    if (this.started) throw new Error('The runtime has already started.');
    this.started = true;
    this.store.recover();
    const streak = this.store.failureStreak();
    if (streak && streak.ids.length >= isolationThreshold) {
      this.streakIdentity = this.modelIdentity();
      const source = this.failureSource();
      if (source.modelSettings !== streak.modelSettings || (source.credentialEdit && source.credentialEdit !== streak.credentialEdit)) {
        this.store.requestFailureRecovery(source);
      } else if (streak.retry) {
        this.failures = streak.retry.failures;
        this.wait = streak.retry;
      }
    }
    // Lists kept from before entries said one thing each are split once, before any thought reads them (ADR-0025).
    this.store.splitDevelopment(this.config.development.entryChars);
    if (this.store.setting<number | null>('lastReviewAt', null) === null) {
      const prior = this.store.setting<number>('notedReviewedAt', 0);
      this.store.setSetting('lastReviewAt', prior > 0 ? prior : Date.now());
    }
    if (this.store.settings().lifeEnabled && !this.store.wakes().some(wake => wake.kind === 'life')) this.store.schedule(OPENING_LIFE_WAKES.firstStart, 'life', Date.now());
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
      const now = Date.now();
      this.presence.observe(this.store, now, !settings.paused);
      if (settings.paused) { this.updateHealth(now); return; }
      if (now >= this.nextRetention) {
        this.store.retain(this.config.memory.retentionDays);
        this.nextRetention = now + 3_600_000;
        if (this.brain.maintenanceDue?.()) this.consolidated = false;
      }
      this.store.enqueueDue(now);
      // Persist-only suppression for operator conversation policies and ignored bots (ADR-0011 / ADR-0030).
      this.store.applyPolicies(this.config.policies);
      // After due wakes are queued, so the wake a rest was for ends it.
      const resting = this.rest(now);
      const identity = this.wait && 'identity' in this.wait ? this.wait.identity : this.streakIdentity;
      if (identity) this.checkModelChange(identity);
      if (this.wait && 'until' in this.wait && now >= this.wait.until) this.wait = undefined;
      const blocked = this.updateHealth(now);
      if (this.wait || blocked === 'budget') return;
      // Life wakes wait for thoughts, while background compaction does not hold any observation.
      let pending = this.store.pendingTiming(settings.lifeEnabled && !this.work, resting, now);
      // Events received above (due wakes) are stamped after `now`; time them against a later clock.
      let checkedAt = Date.now();
      const idle = !this.work && pending.first === undefined && checkedAt - this.settledAt >= this.config.compaction.idleAfterMs;
      if (this.reviewer && !this.reviewer.subscriptionRefusal?.('thinking')
        && !this.subscriptionPause((this.config.review?.model ?? this.config.model).apiKeyEnv)) {
        this.startReview(idle || (!!blocked && !this.work), now);
        if (idle) this.startRevisit(now);
      }
      if (this.work && (!this.brain.streaming || this.activeThought?.isolated)) return;
      if (!blocked && idle && settings.lifeEnabled && this.offerFreeTime(now)) { pending = this.store.pendingTiming(settings.lifeEnabled, resting, now); checkedAt = Date.now(); }
      if (blocked || !this.ready(pending, checkedAt, resting)) {
        if (idle && !this.consolidated && !this.consolidating && pending.first === undefined
          && !this.brain.subscriptionRefusal?.('compaction')
          && !this.subscriptionPause((this.config.compaction.model ?? this.config.model).apiKeyEnv)) this.consolidate();
        return;
      }
      // Anything that wakes or steers a thought during rest brings the held chat with it.
      if (resting) this.store.transaction(() => this.setAsideRest(this.store.setting<number>('restingSince'), checkedAt));
      // A life wake waits for the thought under way to end rather than steering it.
      const observation = this.store.claim(this.config.limits.batchSize, settings.lifeEnabled && !this.work, resting, checkedAt, !!this.work);
      if (!observation) return;
      this.store.log('observation_dispatched', { batchId: observation.batchId, mode: this.work ? 'steer' : 'run', events: observation.events.length, waitedMs: checkedAt - Math.min(...observation.events.map(event => event.receivedAt ?? checkedAt)) });
      if (this.work) {
        // Image downloads must not hold the tick; chaining keeps steered observations in arrival order.
        this.steering = this.steering.then(() => this.brain.steer(observation)).then(accepted => { if (!accepted) this.store.releaseBatch(observation.batchId); }, error => {
          this.store.log('runtime_error', { message: errorText(error) }); this.store.releaseBatch(observation.batchId);
        });
      } else {
        const thoughtState = { startedAt: Date.now(), cancelled: false, isolated: observation.isolated };
        this.activeThought = thoughtState;
        const identity = this.modelIdentity();
        const entered = new Set([observation.batchId]);
        let preempted = false;
        let runId: string | undefined;
        let summarizing = false;
        // Steering can be queued or still downloading when a call fails. Only count batches that entered.
        const unsubscribe = this.store.subscribe(notice => {
          if (notice.kind !== 'trace') return;
          if (notice.name === 'thought_preempted') preempted = true;
          if (notice.name === 'model_request_started' || notice.name === 'context_summary_unavailable') {
            // A background summary or review can start alongside this thought.
            const request = notice.data as { runId: string; purpose?: string };
            if (request.runId === runId) summarizing = notice.name === 'context_summary_unavailable' || request.purpose === 'compaction';
          }
          if (notice.name !== 'observation_entered') return;
          const { batchId, runId: enteredRun } = notice.data as { batchId: string; runId: string };
          if (batchId === observation.batchId) runId = enteredRun;
          if (runId !== enteredRun) return;
          entered.add(batchId);
        });
        const { runTimeoutMs } = this.config.limits;
        const timeout = runTimeoutMs === null ? undefined : setTimeout(() => this.brain.cancelThought({ timeoutMs: runTimeoutMs }), runTimeoutMs);
        let fresh = false;
        this.work = this.brain.run(observation).catch(error => {
          // Only the isolated, still-unperceived event about to cross the
          // threshold can test a clean context. Keep its claim and deadline.
          if (!observation.isolated || summarizing || preempted || thoughtState.cancelled || this.stopped
            || classifyError(error) !== 'rejected' || this.store.settings().generation !== settings.generation
            || this.budgetSpent(Date.now()) || this.brain.subscriptionRefusal?.('thinking')) throw error;
          const streak = this.store.failureStreak();
          const id = observation.events[0]!.id;
          if (!streak || streak.contextTrial || streak.ids.length !== isolationThreshold - 1
            || streak.ids.includes(id) || this.store.event(id)?.status !== 'processing') throw error;
          this.store.setSetting('failureStreak', { ...streak, contextTrial: 'tried' });
          fresh = true;
          return this.brain.run(observation, { freshContext: true });
        }).then(() => {
          // A preempted call can resolve normally without a response from the provider.
          if (preempted || thoughtState.cancelled || this.stopped || this.store.settings().generation !== settings.generation) return;
          this.failures = 0;
          this.streakIdentity = undefined;
          const streak = this.store.failureStreak();
          if (fresh && streak) {
            // The trial itself is already perceived. Only earlier quarantines need requeueing.
            streak.restore = streak.ids;
            this.store.log('working_context_reset', { category: 'rejected', events: streak.ids.length + 1 });
          }
          if (streak) this.store.completeFailureStreak(streak);
        }, error => {
          // A thought the operator's change ended did not fail: its events are observed again at once, with nothing to wait out.
          const now = this.store.settings();
          // Do not let the ordinary ADR-0024 retry silently bill another account. The
          // existing durable pause keeps input pending across restarts until operator resume.
          if (error instanceof DeepSeekTurnInterrupted && now.generation === settings.generation) {
            this.store.transaction(() => {
              this.store.setSetting('paused', true);
              this.store.bumpGeneration(true);
              this.store.log('thought_interrupted', {
                reason: 'deepseek_account_changed', runId: error.runId, batchId: error.batchIds[0], batchIds: error.batchIds, message: error.message,
              });
            });
            this.abort();
            return;
          }
          if (this.stopped || error instanceof SubscriptionChanged || thoughtState.cancelled || now.paused || now.generation !== settings.generation) {
            this.store.log('thought_interrupted', { message: errorText(error), ...(thoughtState.cancelled ? { reason: 'task_cancelled' } : {}) });
            return;
          }
          const pause = this.subscriptionPause(this.config.model.apiKeyEnv);
          if (pause) {
            this.store.log(pause.quota ? 'chatgpt_quota_cooldown' : 'chatgpt_unavailable', {
              billingMode: 'subscription', retryAfter: pause.until, usageUrl: USAGE_URL,
            });
            return;
          }
          this.store.log('thought_error', { message: errorText(error) });
          if (this.brain.subscriptionRefusal?.('thinking')) return;
          if (errorText(error).includes('The daily model call budget has been exhausted.') && this.budgetSpent(Date.now())) return;
          const diagnostic = summarizing ? summaryDiagnostic(error) : error;
          const category = classifyError(diagnostic);
          const failedAt = Date.now();
          if (category === 'auth' || category === 'not_found') {
            this.wait = { category, identity };
            return;
          }
          // A summary failure says nothing about the waiting observations.
          // Leave their claims for releaseClaims and wait on the provider.
          if (!summarizing && (category === 'rejected' || category === 'unknown' || category === 'timeout')) {
            this.recordInputFailure(entered, category, failedAt, identity, fresh, category === 'rejected' && contentRefusal(error));
            return;
          }
          this.failures++;
          const retryAt = category === 'quota_or_rate_limit' ? providerRetryAt(diagnostic, failedAt) : undefined;
          this.wait = { category, until: retryAt ?? failedAt + retryDelay(this.failures, this.random) };
        }).finally(() => {
          unsubscribe();
          if (timeout !== undefined) clearTimeout(timeout);
          this.store.releaseClaims(); this.work = undefined;
          if (this.activeThought === thoughtState) this.activeThought = undefined;
          this.settledAt = Date.now(); this.consolidated = false;
          this.updateHealth(this.settledAt);
        });
      }
    } catch (error) { this.store.log('runtime_error', { message: errorText(error) }); }
    finally { this.ticking = false; }
  }
  /** Configuration excludes credentials. Across restarts compare only model
   * settings and non-secret edit times, never the in-memory credential digest. */
  private failureSource(credentials = this.recovery?.credentials): Pick<FailureStreak, 'modelSettings' | 'credentialEdit'> {
    const { model, credentialsFile } = this.config;
    let credentialEdit: string | undefined;
    try { credentialEdit = (credentials ?? new Credentials({ file: credentialsFile })).editTime(model.apiKeyEnv); }
    catch { /* An unreadable file cannot supply evidence of a repair. */ }
    return { modelSettings: digest(stableJson(model)), credentialEdit };
  }
  private recordInputFailure(entered: Set<string>, category: 'rejected' | 'unknown' | 'timeout', now: number, identity: string, fresh: boolean, filtered: boolean) {
    // Commit the isolated outcome, its membership and the next wait together.
    this.store.transaction(() => {
      const id = this.store.failObservations(entered, category, now);
      let streak = this.store.failureStreak();
      if (id) {
        streak ??= { ids: [], ...this.failureSource() };
        if (!streak.ids.includes(id)) streak.ids.push(id);
        // A probe that failed again under the repaired settings is already accounted for.
        if (streak.restore) streak.restore = streak.restore.filter(prior => prior !== id);
      }
      const general = streak && streak.ids.length >= isolationThreshold ? streak : undefined;
      if (general) this.streakIdentity = identity;
      if (general && fresh && filtered) general.contextTrial = 'filtered';
      if (general?.contextTrial === 'filtered' && filtered) {
        delete general.retry;
        this.failures = 0;
      } else if (general || category !== 'rejected') {
        this.wait = { category, until: now + retryDelay(++this.failures, this.random) };
        if (general) general.retry = { ...this.wait, failures: this.failures };
      }
      if (streak) this.store.setSetting('failureStreak', streak);
    });
  }
  /** Compare only the active model and its effective credential, never unrelated file edits.
   * This fingerprint stays in memory and is never part of a status value or trace. */
  private modelIdentity(model = this.config.model, credentials = this.recovery?.credentials) {
    try {
      const reader = credentials ?? new Credentials({ file: this.config.credentialsFile });
      return digest([stableJson(model), reader.get(model.apiKeyEnv)]);
    } catch { return digest([model, null]); }
  }
  /** While waiting for an operator, avoid parsing the full profile and persona on every tick. */
  private configuredModel(path?: string) {
    if (!path) return this.config.model;
    const stat = statSync(path, { bigint: true });
    const revision = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
    if (this.checkedModel?.revision === revision) return this.checkedModel.model;
    const current = loadConfig(path);
    if (current.database !== this.config.database || current.socket !== this.config.socket || current.credentialsFile !== this.config.credentialsFile) return;
    this.checkedModel = { revision, model: current.model };
    return current.model;
  }
  private checkModelChange(identity: string) {
    if (this.work || this.reviewing || this.consolidating) return;
    try {
      const paths = this.recovery?.credentials.paths ?? { file: this.config.credentialsFile };
      const model = this.configuredModel(paths.configPath);
      if (!model) return;
      const credentials = new Credentials(paths);
      const currentIdentity = this.modelIdentity(model, credentials);
      if (currentIdentity === identity) {
        // A file rewrite observed live with exactly the same key cannot later
        // count as a repair just because the daemon was restarted.
        if (this.streakIdentity) {
          const streak = this.store.failureStreak();
          const credentialEdit = credentials.editTime(model.apiKeyEnv);
          if (streak && credentialEdit !== streak.credentialEdit) this.store.setSetting('failureStreak', { ...streak, credentialEdit });
        }
        return;
      }
      if (this.recovery) {
        const next = this.recovery.rebuild({ ...this.config, model }, credentials);
        if (!next) return;
        this.brain = next.brain;
        this.reviewer = next.reviewer;
        this.config.model = model;
        this.recovery.credentials = credentials;
      }
      this.wait = undefined;
      if (this.streakIdentity) {
        this.streakIdentity = currentIdentity;
        this.failures = 0;
        this.store.requestFailureRecovery(this.failureSource(credentials));
      }
      return true;
    } catch { /* A partially written configuration or credential cannot release the wait. */ }
  }
  private budgetSpent(now: number) {
    const limit = this.config.limits.modelCallsPerDay;
    return limit !== null && this.store.dailyCalls(now, this.config.timeZone) >= limit;
  }
  /** One decision for scheduling, the control plane and live status. Subscription waits remain account-local. */
  private updateHealth(now: number) {
    if (this.budgetSpent(now)) {
      const zone = this.config.timeZone;
      // Sample well inside tomorrow even on a 23- or 25-hour day.
      const tomorrow = dayStartMs(dayStartMs(now, zone) + 36 * 3_600_000, zone);
      this.store.publishHealth(now, 'budget_exhausted', null, tomorrow);
      return 'budget';
    }
    const pause = this.subscriptionPause(this.config.model.apiKeyEnv);
    const refused = !pause && this.brain.subscriptionRefusal?.('thinking');
    if (pause || refused) {
      if (pause?.until) this.store.publishHealth(now, 'retrying', 'quota_or_rate_limit', pause.until);
      else this.store.publishHealth(now, 'model_unavailable', 'auth');
    } else if (this.wait && 'identity' in this.wait) {
      this.store.publishHealth(now, 'model_unavailable', this.wait.category);
    } else if (this.wait && this.wait.until > now) {
      this.store.publishHealth(now, 'retrying', this.wait.category, this.wait.until);
    } else {
      this.store.publishHealth(now, 'ok');
    }
    return pause || refused ? 'subscription' : undefined;
  }
  /** Re-read the selected session instead of copying account deadlines onto the whole runtime. */
  private subscriptionPause(name: string): { quota: boolean; until?: number } | undefined {
    if (name !== CHATGPT) return;
    try {
      const file = oauthFile(this.config.credentialsFile);
      const status = oauthStatus(file);
      if (status.status !== 'ok') return { quota: false };
      if (status.retryAt) return { quota: status.quotaExceeded, until: status.retryAt };
    } catch { return { quota: false }; }
  }
  /** Review waits for a quiet moment, unless the backlog has grown well past its threshold. Counts substantive processed events (excluding ambient/transport) or triggers on reflectionMaxHours when unread chat exists. One runs at a time, apart from the conversations (ADR-0012). */
  private startReview(idle: boolean, now: number) {
    const reviewer = this.reviewer;
    if (!reviewer || this.reviewing || now < this.reviewAfter) return;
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
    const notes = this.store.notedSince(this.store.setting<number>('notedReviewedAt', 0));
    const noted = notes.map(memory => `${memory.id} (${memory.kind}: ${memory.title})`).join('; ');
    const text = buildReviewPrompt(chats, noted);
    const key = timeDue ? `maintenance:time:${now}` : `maintenance:${watermark}:${count}:${now}`;
    // Perceived by the review alone, so no thought claims it.
    const event = this.store.receive({ key, kind: 'memory_maintenance', at: now, text, payload: { backlog, notedIds: notes.map(memory => memory.id) } }, true);
    if (event) this.review(reviewer, event, 'review', () => this.store.transaction(() => {
      this.store.setSetting('reflectionWatermark', count);
      this.store.setSetting('notedReviewedAt', now);
      this.store.setSetting('lastReviewAt', now);
    }));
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
    const text = renderRevisitTaskPrompt(listed);
    const ids = due.map(({ memory }) => memory.id);
    const event = this.store.receive({ key: `revisit:${now}`, kind: 'memory_maintenance', at: now, text, payload: { revisit: ids, backlog: due.flatMap(({ spans }) => spans.map(span => ({ conversation: span.conversation, since: span.from, until: span.to }))) } }, true);
    if (event) this.review(reviewer, event, 'revisit', () => { this.store.markRevisited(ids); this.store.log('revisit_finished', { memories: ids }); this.revisitAfter = 0; });
  }
  /** Run one review beside the thoughts. What it read and saved before stopping stays; the next reads on from there. */
  private review(reviewer: Brain, event: EnvironmentEvent, kind: 'review' | 'revisit', finished?: () => void) {
    const reviewState = { kind, startedAt: Date.now(), cancelled: false };
    this.activeReview = reviewState;
    const { runTimeoutMs } = this.config.limits;
    const timeout = runTimeoutMs === null ? undefined : setTimeout(() => reviewer.cancelThought({ timeoutMs: runTimeoutMs }), runTimeoutMs);
    this.reviewing = reviewer.review({ batchId: `review:${event.id}`, events: [event] }).then(() => {
      if (reviewState.cancelled) throw new Error('Review cancelled.');
      finished?.();
    }).catch(error => {
      const paused = this.subscriptionPause((this.config.review?.model ?? this.config.model).apiKeyEnv);
      const retry = error instanceof SubscriptionChanged || paused || reviewer.subscriptionRefusal?.('thinking') ? 0 : Date.now() + 600_000;
      if (kind === 'review') this.reviewAfter = retry;
      else this.revisitAfter = retry;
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
    this.store.receive({ key: `free-time:${now}`, kind: 'wake', at: now, text: RUNTIME_FRAMES.freeTimeWake(heardAt ? minutes : undefined), payload: { wakeKind: 'life', freeTime: true } });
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
    const lines = chats.map(chat => `${chat.conversation}: ${chat.messages} messages${chat.notices ? ` and ${chat.notices} notices such as reactions` : ''} from ${recordTime(chat.from, tz)}`);
    this.store.receive({ key: `rest:${held[0]!.id}`, kind: 'rest_backlog', at: now, text: RUNTIME_FRAMES.restBacklogWake(recordTime(since, tz), recordTime(now, tz), lines.join('; ')), payload: { since, until: now, chats } });
  }
  /** Compact an oversized working context once per idle period, so a later observation does not wait for it. */
  private consolidate() {
    const compactionState = { startedAt: Date.now(), cancelled: false };
    this.consolidated = true; this.consolidationGeneration = this.store.settings().generation;
    this.activeCompaction = compactionState;
    this.consolidating = this.brain.consolidate().catch(error => {
      if (this.brain.subscriptionRefusal?.('compaction')) this.consolidated = false;
      this.store.log('consolidation_stopped', { message: errorText(error), ...(compactionState.cancelled ? { reason: 'task_cancelled' } : {}) });
    }).finally(() => {
      this.consolidating = undefined;
      if (this.activeCompaction === compactionState) this.activeCompaction = undefined;
    });
  }
  /** Inspect active kernel tasks, rest state, event queue, and optional App background jobs. */
  inspectTasks(appJobs?: readonly KernelAppJobSummary[], now = Date.now()): KernelTaskSnapshot & { health: AttentionHealth } {
    const base = inspectOfflineTasks(this.store, appJobs, now);
    const thoughtActive = Boolean(this.work || this.activeThought);
    const reviewActive = Boolean(this.reviewing || this.activeReview);
    const compactionActive = Boolean(this.consolidating || this.activeCompaction);
    return {
      ...base,
      running: this.started && !this.stopped,
      maintenance: this.maintenance,
      retryAfter: base.health.state === 'retrying' && (base.health.resumesAt ?? 0) > now ? base.health.resumesAt : null,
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
  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.abort();
    await this.idle();
    this.presence.observe(this.store, Date.now(), false);
  }
  control(command: string, value?: boolean) {
    this.store.transaction(() => {
      if (command === 'pause' || command === 'resume') this.store.setSetting('paused', command === 'pause');
      else if (command === 'life' && typeof value === 'boolean') this.store.setSetting('lifeEnabled', value);
      else throw new Error('Unknown control command.');
      this.store.bumpGeneration(true);
    });
    this.abort();
    if (command === 'resume') {
      const identity = this.wait && 'identity' in this.wait ? this.wait.identity : this.streakIdentity;
      const changed = identity && this.checkModelChange(identity);
      if (this.streakIdentity && !changed) this.store.requestFailureRecovery(this.failureSource());
      this.wait = undefined;
      this.failures = 0;
      this.updateHealth(Date.now());
    }
    if (command === 'life' && value && !this.store.wakes().some(wake => wake.kind === 'life')) this.store.schedule(OPENING_LIFE_WAKES.switchedOn, 'life', Date.now());
    this.store.log('control', { command, value });
    return this.store.status(this.config.timeZone);
  }
}
