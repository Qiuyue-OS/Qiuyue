import type { AppActivityKind, AppLabel } from './app-sdk.js';
import { readActionPresentation, readOutgoingPresentation, saveActionPresentation, type ActionPresentation } from './store/action-presentations.js';
import { subscription } from './oauth-store.js';
import { environmentCredential, readRedactionSecrets, redactKnownValues, redactionSecrets, type CredentialReader, type RedactionSecrets } from './credentials.js';
import { ui } from './ui-language.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import type { AgentEvent, AgentMessage } from '@earendil-works/pi-agent-core';
import type { Config } from './config.js';
import { ambientEvent, type Action, type EnvironmentEvent, type Observation } from './domain.js';
import { Store, type StoreNotice } from './store.js';
import { visibleToolArguments, visibleToolResult } from './context.js';
import { redactHeaderFragments } from './store/conversations.js';
import type { AttentionHealth } from './attention-health.js';
import { parseConversationRef } from './identity.js';
import { describeMedia, isMedia } from './media.js';
import { projectActionDisplay, projectEventDisplay, type DisplayMessage, type DisplayProjector, type MediaPreviewResolver } from './display-message.js';

// Store notices are shared with operator requests and background App jobs. Only
// a new ledger entry made inside this tool call belongs to its thinking run.
export const toolExecution = new AsyncLocalStorage<{ runId: string; callId: string }>();
export function startsRunAction(action: Action, runId: string | undefined, running: { has(id: string): boolean }) {
  const tool = toolExecution.getStore();
  return action.status === 'pending' && tool !== undefined && tool.runId === runId && running.has(tool.callId);
}

export type EmbodimentPhase = 'idle' | 'thinking' | 'acting' | 'resting' | 'paused' | 'reviewing';

export interface EmbodimentState {
  phase: EmbodimentPhase;
  activity: string;
  resting: boolean;
  paused: boolean;
  lifeEnabled: boolean;
  at: number;
}

export type EmbodimentStateInput =
  | EmbodimentPhase
  | (Partial<Omit<EmbodimentState, 'at'>> & { at?: number });

interface OperationDisplay {
  appId: string;
  operationTitle: AppLabel;
  projectors: readonly DisplayProjector[];
}

export interface DisplayItem extends ActionPresentation {
  id: string; at: number;
  type: 'environment' | 'observation' | 'assistant' | 'tool' | 'action' | 'system' | 'run';
  kind?: 'embodiment';
  title: string; text: string; state?: string; details?: string; source?: string;
  sender?: string; actionKind?: string; operationLabel?: string;
  quiet?: boolean; runId?: string;
  eventKind?: string; eventIds?: string[]; messageId?: string; observationId?: string; receivedAt?: number;
  startedAt?: number; durationMs?: number; summary?: string;
  actionCount?: number;
  sourceName?: string; message?: DisplayMessage;
  eventData?: Record<string, unknown>;
  embodiment?: EmbodimentState;
}
export interface DisplayLastRun {
  id: string; at: number; state: string; actionCount: number;
  eventIds?: string[]; summary?: string; durationMs?: number;
}
export interface DisplayStatus {
  appActivity?: AppActivityKind;
  billingMode?: 'subscription';
  model: string; connection: string; phase: string; paused: boolean; lifeEnabled: boolean;
  pendingEvents: number; modelCallsToday: number; actionsThisHour: number; activity: string;
  contextTokens?: number; inputBudget?: number; contextLimit: number;
  busy?: DisplayBusy;
  lastRun?: DisplayLastRun;
  temporaryRestChats?: { conversation: string; until: number }[];
  /** Whether it can think now, decided by the runtime. Absent from a daemon older than this field. */
  health?: AttentionHealth;
}
export type BusyStage = 'preparing' | 'compacting' | 'waiting' | 'thinking' | 'writing' | 'calling' | 'tool';
/** What the current thinking run is doing; `since` is when the run started. */
export interface DisplayBusy {
  stage: BusyStage; since: number; tool?: string; runId?: string; stageSince?: number;
  requestCount?: number; requestStartedAt?: number; lastOutputAt?: number; outputChunks?: number;
  completedTools?: number; lastCompletedTool?: string;
}
export function busyLabel(busy: DisplayBusy) {
  const tool = busy.tool ?? ui('tool', '工具');
  return { preparing: ui('Preparing context', '准备上下文'), compacting: ui('Compacting context', '整理上下文'), waiting: ui('Waiting for model', '等待模型返回'), thinking: ui('Model generating', '模型正在生成'), writing: ui('Writing', '输出文字'), calling: ui(`Preparing ${tool}`, `准备调用 ${tool}`), tool: ui(`Running ${tool}`, `执行 ${tool}`) }[busy.stage];
}
export interface DisplayCursor { instanceId: string; seq: number }
export type DisplayChange = { type: 'item'; item: DisplayItem } | { type: 'status'; status: DisplayStatus };
export type DisplayPacket =
  | { type: 'snapshot'; cursor: DisplayCursor; status: DisplayStatus; items: DisplayItem[]; reason?: string }
  | { type: 'ready'; cursor: DisplayCursor }
  | { type: 'event'; cursor: DisplayCursor; change: DisplayChange };

type BufferedEvent = { packet: Extract<DisplayPacket, { type: 'event' }>; bytes: number };
interface Subscription {
  listener: (packet: DisplayPacket) => unknown;
  phase: 'replaying' | 'live' | 'closed';
  epoch: number;
  replay: DisplayPacket[];
  staged: BufferedEvent[];
  stagedBytes: number;
  overflow: boolean;
  deliveredSeq: number;
}

/** Plain external text only: terminal escape sequences are never executable UI markup. */
export function plainText(value: string) {
  return stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}
const sensitive = /api[_-]?key|(?:^|[_-])(?:key|token|ticket|skey|pskey|bkn)(?:$|[_-])|access[_-]?token|authorization|password|secret|cookie|credential|session[_-]?key|clientkey|pt4token/i;
const textContent = (message: AgentMessage) => 'content' in message && Array.isArray(message.content)
  ? message.content.filter(block => block.type === 'text').map(block => block.text).join('\n') : '';

/** A bounded projection of existing records and live Pi events. It never drives the Agent. */
export class Monitor {
  readonly instanceId = randomUUID();
  private seq = 0;
  private replayFloor = 0;
  private ring: BufferedEvent[] = [];
  private ringBytes = 0;
  private items = new Map<string, DisplayItem>();
  private itemBytes = new Map<string, number>();
  private totalItemBytes = 0;
  private subscribers = new Set<Subscription>();
  private replayEpoch = 0;
  private secretsSignature: string;
  private pending = new Map<string, DisplayItem>();
  private timer?: ReturnType<typeof setTimeout>;
  private statusDirty = false;
  private disconnect: () => void;
  private connection = ui('Connecting', '连接中');
  private busy?: DisplayBusy;
  private runningTools = new Map<string, string>();
  private runId?: string;
  private runActions = new Map<string, Action['status']>();
  private lastRun?: DisplayLastRun;
  private generation = 0;
  private conversationNames = new Map<string, { name: string | undefined; until: number }>();
  private assistantId?: string;
  private contextTokens?: number;
  private inputBudget?: number;
  private reviewing = false;
  private explicitEmbodiment?: Partial<Omit<EmbodimentState, 'at'>>;
  private lastEmbodiment!: EmbodimentState;
  private readonly appActivity?: (tool?: string) => AppActivityKind | undefined;
  private readonly projectors: () => readonly DisplayProjector[];
  private readonly previewUrl?: MediaPreviewResolver;
  private readonly operation?: (name: string) => OperationDisplay | undefined;
  private readonly operationLabel?: (name: string) => AppLabel | undefined;
  constructor(
    private config: Config,
    private store: Store,
    private capacity = 2000,
    credential: CredentialReader = environmentCredential,
    display?: {
      appActivity?: (tool?: string) => AppActivityKind | undefined;
      projectors?: () => readonly DisplayProjector[];
      previewUrl?: MediaPreviewResolver;
      operation?: (name: string) => OperationDisplay | undefined;
      operationLabel?: (name: string) => AppLabel | undefined;
    },
    private readonly secrets: RedactionSecrets = redactionSecrets(config, credential),
  ) {
    this.appActivity = display?.appActivity;
    this.projectors = display?.projectors ?? (() => []);
    this.previewUrl = display?.previewUrl;
    this.operation = display?.operation;
    this.operationLabel = display?.operationLabel;
    this.secretsSignature = JSON.stringify(readRedactionSecrets(this.secrets));
    this.loadHistory();
    this.syncEmbodiment(Date.now(), false);
    this.disconnect = store.subscribe(notice => this.onStore(notice));
  }
  private safe(value: unknown, depth = 0, secrets = readRedactionSecrets(this.secrets)): unknown {
    if (typeof value === 'string') {
      let text = redactKnownValues(redactHeaderFragments(plainText(value)), secrets);
      if (depth < 8 && /^[\s]*[\[{]/.test(text)) {
        try { text = JSON.stringify(this.safe(JSON.parse(text), depth + 1, secrets), null, 2); } catch {}
      }
      return text.length > 32000 ? text.slice(0, 32000) + ui('\n[Content truncated]', '\n[内容已截断]') : text;
    }
    if (depth > 8) return ui('[Nested content truncated]', '[嵌套内容已截断]');
    if (Array.isArray(value)) return value.slice(0, 100).map(item => this.safe(item, depth + 1, secrets));
    if (value && typeof value === 'object') {
      if ('type' in value && value.type === 'image') return { type: 'image', text: ui('[Image bytes omitted from display]', '[图片字节不进入展示]') };
      if (isMedia(value)) return { type: 'media', text: ui(`[${describeMedia(value)}: bytes omitted from display]`, `[${describeMedia(value)}：字节不进入展示]`) };
      if ('type' in value && value.type === 'thinking') return { type: 'thinking', text: ui('[Internal reasoning omitted from display]', '[内部思考不进入展示]') };
      return Object.fromEntries(Object.entries(value).slice(0, 100).filter(([key]) => !['thinking', 'thinkingSignature', 'signature', 'chunk_data', 'base64'].includes(key)).map(([key, item]) => [plainText(key), sensitive.test(key) ? '<REDACTED>' : this.safe(item, depth + 1, secrets)]));
    }
    return value;
  }
  private describe(value: unknown) { return String(this.safe(JSON.stringify(this.safe(value), null, 2))); }
  private status(): DisplayStatus {
    const temporaryRestChats = this.store.temporaryRestChats();
    const appActivity = this.appActivity?.(this.busy?.stage === 'tool' ? this.busy.tool : undefined);
    return this.safe({
      ...(temporaryRestChats.length && { temporaryRestChats }),
      ...(appActivity && { appActivity }),
      ...subscription(this.config.model.apiKeyEnv),
      model: `${this.config.model.provider}/${this.config.model.id}`, connection: this.connection,
      phase: this.busy ? busyLabel(this.busy) : ui('Idle', '空闲'), busy: this.busy, ...this.store.settings(), pendingEvents: this.store.pending(),
      health: this.store.attentionHealth(), modelCallsToday: this.store.dailyCalls(Date.now(), this.config.timeZone), actionsThisHour: this.store.hourlyActions(),
      contextTokens: this.contextTokens, inputBudget: this.inputBudget, contextLimit: this.config.limits.contextTokens,
      ...(this.lastRun ? { lastRun: this.lastRun } : {}),
    }) as DisplayStatus;
  }
  private cursor(): DisplayCursor { return { instanceId: this.instanceId, seq: this.seq }; }
  snapshot(reason?: string): Extract<DisplayPacket, { type: 'snapshot' }> {
    this.flush();
    return this.currentSnapshot(reason);
  }
  private currentSnapshot(reason?: string): Extract<DisplayPacket, { type: 'snapshot' }> {
    return { type: 'snapshot', cursor: this.cursor(), status: this.status(), items: [...this.items.values()], ...(reason ? { reason } : {}) };
  }
  subscribe(cursor: DisplayCursor | undefined, listener: Subscription['listener']) {
    this.flush();
    const cutoffSeq = this.seq;
    const epoch = this.replayEpoch;
    const replay = cursor && cursor.instanceId === this.instanceId && cursor.seq >= this.replayFloor && cursor.seq <= cutoffSeq
      ? this.ring.filter(({ packet }) => packet.cursor.seq > cursor.seq).map(({ packet }) => packet)
      : [this.currentSnapshot(cursor ? ui('Live records exceeded the buffer or the daemon restarted; resynchronized.', '实时记录已超出缓冲或进程已重启，已重新同步。') : undefined)];
    const sub: Subscription = { listener, phase: 'replaying', epoch, replay, staged: [], stagedBytes: 0, overflow: false, deliveredSeq: cutoffSeq };
    this.subscribers.add(sub);
    void this.drain(sub, true);
    return () => this.unsubscribe(sub);
  }
  private discard(sub: Subscription) {
    sub.replay.length = sub.staged.length = sub.stagedBytes = 0;
    sub.overflow = false;
  }
  private unsubscribe(sub: Subscription) {
    sub.phase = 'closed';
    this.discard(sub);
    this.subscribers.delete(sub);
  }
  /** Stay synchronous for socket writers. An async observer suspends only its own queue. */
  private async drain(sub: Subscription, needsReady: boolean) {
    try {
      while (sub.phase !== 'closed') {
        let packet: DisplayPacket;
        if (sub.epoch !== this.replayEpoch || sub.overflow) {
          packet = this.snapshot(sub.epoch !== this.replayEpoch
            ? ui('Display refreshed after credentials changed.', '凭据已更改，展示已刷新。')
            : ui('Live changes exceeded the buffer; resynchronized.', '实时变化已超出缓冲，已重新同步。'));
          if (!this.subscribers.has(sub)) return;
          this.discard(sub);
          sub.epoch = this.replayEpoch;
          sub.deliveredSeq = packet.cursor.seq;
        } else if (sub.replay.length) {
          packet = sub.replay.shift()!;
        } else if (needsReady) {
          needsReady = false;
          packet = { type: 'ready', cursor: { instanceId: this.instanceId, seq: sub.deliveredSeq } };
        } else {
          const next = sub.staged.shift();
          if (!next) { sub.phase = 'live'; return; }
          sub.stagedBytes -= next.bytes;
          if (next.packet.cursor.seq <= sub.deliveredSeq) continue;
          packet = next.packet;
          sub.deliveredSeq = packet.cursor.seq;
        }
        const result = sub.listener(packet);
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
          await result;
          // Credentials can rotate while this listener is suspended, even
          // without a store notice or another viewer requesting a snapshot.
          if (this.subscribers.has(sub)) this.refreshSecrets();
        }
      }
    } catch { this.unsubscribe(sub); }
  }
  private send(change: DisplayChange) {
    const packet: Extract<DisplayPacket, { type: 'event' }> = { type: 'event', cursor: { instanceId: this.instanceId, seq: ++this.seq }, change };
    const bytes = Buffer.byteLength(JSON.stringify(packet));
    const entry = { packet, bytes };
    this.ring.push(entry); this.ringBytes += bytes;
    while (this.ring.length > this.capacity || this.ringBytes > 4_000_000) {
      const removed = this.ring.shift()!; this.ringBytes -= removed.bytes; this.replayFloor = removed.packet.cursor.seq;
    }
    // Queue for everyone first. One listener may synchronously publish another
    // change before a second live listener receives this one.
    for (const sub of this.subscribers) {
      if (sub.overflow || sub.epoch !== this.replayEpoch) continue;
      if (sub.staged.length >= 512 || sub.stagedBytes + bytes > 2_000_000) {
        this.discard(sub); sub.overflow = true;
      } else {
        sub.staged.push(entry); sub.stagedBytes += bytes;
      }
    }
    this.drainLive();
  }
  private drainLive() {
    for (const sub of this.subscribers) if (sub.phase === 'live') {
      sub.phase = 'replaying';
      void this.drain(sub, false);
    }
  }
  private put(raw: DisplayItem, live = true) {
    const op = raw.type === 'tool' ? raw.title : raw.actionKind;
    const owner = raw.type === 'tool' && op ? this.operation?.(op) : undefined;
    const label = raw.operationTitle ?? owner?.operationTitle ?? (op && this.operationLabel?.(op));
    const item = this.safe(label ? { ...raw, ...(owner && { appId: owner.appId }),
      operationTitle: label, operationLabel: ui(label.en, label.zh) } : raw) as DisplayItem;
    const bytes = Buffer.byteLength(JSON.stringify(item));
    this.totalItemBytes += bytes - (this.itemBytes.get(item.id) ?? 0); this.itemBytes.set(item.id, bytes);
    this.items.set(item.id, item);
    while (this.items.size > 200 || this.totalItemBytes > 500_000) {
      // Keep both the active trigger and current embodiment across heavy traffic.
      const id = [...this.items.keys()].find(id => id !== `run:${this.runId}` && id !== 'embodiment:state');
      if (!id) break;
      this.totalItemBytes -= this.itemBytes.get(id) ?? 0; this.itemBytes.delete(id); this.items.delete(id);
    }
    if (live) this.send({ type: 'item', item });
  }
  private queue(item?: DisplayItem) {
    if (item) this.pending.set(item.id, item);
    if (!this.timer) this.timer = setTimeout(() => this.flush(), 50);
  }
  private computeEmbodiment(now = Date.now(), override = this.explicitEmbodiment): EmbodimentState {
    const settings = this.store.settings();
    const lifeEnabled = override?.lifeEnabled ?? settings.lifeEnabled;
    const storeResting = this.store.resting(now);
    const effectivePaused = override?.paused ?? (override?.phase === 'paused' ? true : settings.paused);
    const effectiveResting = override?.resting ?? (override?.phase === 'resting' ? true : storeResting);
    const derivedPhase: EmbodimentPhase = effectivePaused
      ? 'paused'
      : (this.busy?.stage === 'tool' || this.runningTools.size > 0)
        ? 'acting'
        : this.busy
          ? 'thinking'
          : this.reviewing
            ? 'reviewing'
            : effectiveResting
              ? 'resting'
              : 'idle';
    const phase = override?.phase ?? derivedPhase;
    const activity = String(this.safe(override?.activity ?? settings.activity));
    return { phase, activity, resting: effectiveResting, paused: effectivePaused, lifeEnabled, at: now };
  }
  private sameEmbodiment(a: EmbodimentState, b: EmbodimentState): boolean {
    return a.phase === b.phase
      && a.activity === b.activity
      && a.resting === b.resting
      && a.paused === b.paused
      && a.lifeEnabled === b.lifeEnabled;
  }
  private syncEmbodiment(at = Date.now(), live = true): EmbodimentState {
    const next = this.computeEmbodiment(at);
    if (live && this.sameEmbodiment(this.lastEmbodiment, next)) return { ...this.lastEmbodiment };
    this.lastEmbodiment = next;
    this.put({
      id: 'embodiment:state',
      at: next.at,
      type: 'system',
      kind: 'embodiment',
      eventKind: 'embodiment',
      title: 'embodiment',
      state: next.phase,
      text: this.describe(next),
      quiet: true,
      eventData: { ...next },
      embodiment: { ...next },
    }, live);
    return { ...next };
  }
  /** Current normalized embodiment snapshot (`idle` | `thinking` | `acting` | `resting` | `paused` | `reviewing`). */
  currentEmbodiment(): EmbodimentState {
    const next = this.computeEmbodiment();
    if (this.sameEmbodiment(this.lastEmbodiment, next)) return { ...this.lastEmbodiment };
    return next;
  }
  /**
   * Synchronize or explicitly update the embodiment lifecycle state, emitting a deduplicated
   * display item (`kind: 'embodiment'`) only when the normalized state changes.
   */
  embodimentState(input?: EmbodimentStateInput): EmbodimentState {
    if (input === undefined) {
      this.explicitEmbodiment = undefined;
      return this.syncEmbodiment();
    }
    if (typeof input === 'string') {
      this.explicitEmbodiment = { phase: input };
      return this.syncEmbodiment();
    }
    const { at, ...rest } = input;
    this.explicitEmbodiment = Object.keys(rest).length > 0 ? { ...rest } : undefined;
    return this.syncEmbodiment(at ?? Date.now());
  }
  flush() {
    this.refreshSecrets();
    if (this.timer) clearTimeout(this.timer); this.timer = undefined;
    const updates = [...this.pending.values()]; this.pending.clear();
    for (const item of updates) this.put(item);
    this.syncEmbodiment();
    if (this.statusDirty) { this.statusDirty = false; this.send({ type: 'status', status: this.status() }); }
  }
  /** A background job can start or finish without a trace or a new thought. */
  activityChanged() { this.refresh(); }
  private refresh() { this.statusDirty = true; this.queue(); }
  private environment(event: EnvironmentEvent, live = true) {
    const previous = this.items.get(event.id);
    const source = event.source?.conversation ?? ui('Environment', '环境');
    const payload = event.payload as Record<string, any>;
    const projected = projectEventDisplay(event, this.projectors(), this.previewUrl);
    const eventData = Object.fromEntries(['since', 'until', 'chats', 'revisions', 'withdrawn', 'cites', 'wakeKind', 'freeTime', 'dueAt', 'backlog'].filter(key => payload[key] !== undefined).map(key => [key, payload[key]]));
    if (event.kind === 'recovery_backlog' && Array.isArray(eventData.chats)) {
      eventData.chats = eventData.chats.map(({ conversation, messages }) => ({ conversation, messages }));
    }
    this.put({ id: event.id, at: event.at, type: 'environment', source, sender: projected.sender,
      title: `${event.status === 'processed' ? ui('Recorded', '已记录') : ui('Received', '收到')} · ${source}${projected.sender ? ` · ${projected.sender}` : ''}`,
      text: event.text, state: event.status === 'processing' && previous?.state === 'accepted' ? 'accepted' : event.status,
      runId: event.status === 'pending' ? undefined : previous?.runId,
      eventKind: event.kind, messageId: event.source?.messageId, receivedAt: event.receivedAt ?? event.at,
      sourceName: projected.sourceName ?? (event.source?.conversation ? this.conversationName(event.source.conversation) : undefined),
      message: projected.message,
      eventData: Object.keys(eventData).length ? eventData : undefined,
      quiet: event.source?.attention === 'transport' || event.kind.includes('heartbeat'), details: this.describe({ id: event.id, kind: event.kind, status: event.status }),
    }, live);
  }
  /** A conversation's name is looked up from its latest event that carries one, which reads back through the whole chat when none does; it is kept for ten minutes. */
  private conversationName(conversation: string) {
    const parsed = parseConversationRef(conversation);
    if (!parsed || parsed.type === 'private') return undefined;
    const kept = this.conversationNames.get(conversation);
    if (kept && kept.until > Date.now()) return kept.name;
    const name = this.store.conversationName(conversation);
    this.conversationNames.set(conversation, { name, until: Date.now() + 600_000 });
    return name;
  }
  private action(action: Action, live = true) {
    const starting = startsRunAction(action, this.runId, this.runningTools);
    const previous = this.items.get(action.id);
    const runId = previous?.runId ?? (this.runActions.has(action.id) || starting ? this.runId : undefined);
    if (runId && runId === this.runId) this.runActions.set(action.id, action.status);
    const secrets = readRedactionSecrets(this.secrets);
    const retained = readActionPresentation(this.store.db, action.id, secrets);
    const owner = live ? this.operation?.(action.kind) : undefined;
    const toolCallId = starting ? toolExecution.getStore()?.callId : previous?.toolCallId ?? retained?.toolCallId;
    // A historical action belongs to its original binding, even if the same ID now names another App.
    const redacted = (action.result as { redacted?: boolean } | null)?.redacted === true;
    const sameOwner = !retained?.appId || retained.appId === owner?.appId;
    const active = live && sameOwner && !redacted;
    const projectors = active ? owner?.projectors ?? (this.operation ? [] : this.projectors()) : [];
    const projected = projectActionDisplay(action, projectors, this.previewUrl);
    const presentation: ActionPresentation = {
      appId: retained?.appId ?? owner?.appId,
      operationTitle: retained?.operationTitle ?? owner?.operationTitle ?? this.operationLabel?.(action.kind),
      source: projected.source ?? retained?.source,
      toolCallId,
      ...(!redacted && {
        activity: projected.activity ?? retained?.activity,
        message: projected.message ?? retained?.message ?? (action.chatAction ? readOutgoingPresentation(this.store.db, action.id) : undefined),
      }),
    };
    if (active && (presentation.operationTitle || presentation.message || presentation.activity || toolCallId)) {
      // Observability is secondary to the committed receipt and must never change its outcome.
      try { saveActionPresentation(this.store.db, action.id, presentation, secrets); }
      catch { /* Live delivery still works when the optional cache is unavailable. */ }
    }
    this.put({ ...presentation, id: action.id, at: action.createdAt, type: 'action',
      title: ui(`Action · ${action.kind}`, `行动 · ${action.kind}`), state: action.status, runId, actionKind: action.kind,
      sourceName: action.conversation ? this.conversationName(action.conversation) : undefined,
      text: this.describe(action.args), details: this.describe({ id: action.id, status: action.status, result: action.result }),
    }, live);
  }
  private trace(id: number, at: number, name: string, data: unknown, live = true) {
    const detail = data as Record<string, unknown>;
    // A review has a working context and budget of its own; the status shows the conversations'.
    if (name === 'context_budget' && (detail.owner ?? 'main') === 'main') { this.contextTokens = Number(detail.tokens); this.inputBudget = Number(detail.inputBudget); }
    if (name === 'review_started') this.reviewing = true;
    if (name === 'review_finished' || name === 'review_stopped') this.reviewing = false;
    if (live && name === 'connection_opened') this.connection = ui('Connected', '已连接');
    if (live && (name === 'connection_closed' || name === 'connection_error')) this.connection = ui('Disconnected', '已断开');
    // The runtime logs thought_error just after the failed run ends, before starting another.
    const runId = live && name === 'thought_error' && this.lastRun?.state === 'error' ? this.lastRun.id : undefined;
    if (!['context_budget', 'action_result', 'thought_turn_completed', 'observation_dispatched', 'observation_entered'].includes(name)) this.put({ id: `trace:${id}`, at, type: 'system', title: name, runId, text: this.describe(data), state: name.includes('error') ? 'error' : undefined }, live);
  }
  private loadHistory() {
    const history = this.store.visibleHistory();
    for (const event of history.events) this.environment(event, false);
    for (const record of history.messages) {
      if (record.message.role === 'assistant' && textContent(record.message)) this.put({ id: record.id, at: record.at, type: 'assistant', title: ui('Model output · not sent to a conversation', '模型输出 · 未发送到聊天'), text: textContent(record.message), state: 'done' }, false);
      // A reply folded at the end of its thought is archived again after its results (ADR-0024); its calls are shown once.
      if (record.message.role === 'assistant') for (const block of record.message.content) if (block.type === 'toolCall' && !block.id.startsWith('seed_') && !this.items.has(`tool:${block.id}`)) this.put({ id: `tool:${block.id}`, at: record.at, type: 'tool', title: block.name, text: this.describe(visibleToolArguments(block.name, block.arguments)), state: 'interrupted' }, false);
      if (record.message.role === 'toolResult' && !record.message.toolCallId.startsWith('seed_')) {
        const id = `tool:${record.message.toolCallId}`;
        const outcome = (record.message.details as { outcome?: unknown } | undefined)?.outcome;
        const failed = record.message.isError || outcome === 'failed' || outcome === 'unknown';
        this.put({ id, at: record.at, type: 'tool', title: record.message.toolName, text: this.items.get(id)?.text ?? ui('Previous tool result', '历史工具结果'), details: textContent(record.message), state: failed ? 'error' : 'done' }, false);
      }
    }
    for (const action of history.actions) this.action(action, false);
    for (const log of history.logs) this.trace(Number(log.id), Number(log.at), String(log.kind), log.data, false);
    this.items = new Map([...this.items].sort((a, b) => a[1].at - b[1].at));
  }
  private refreshSecrets() {
    const signature = JSON.stringify(readRedactionSecrets(this.secrets));
    if (signature === this.secretsSignature) return;
    this.secretsSignature = signature;
    // Discard even a partially delivered replay or a suspended callback. A
    // credential change invalidates the display, but leaves the active run alone.
    this.replayEpoch++;
    for (const sub of this.subscribers) this.discard(sub);
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const active = [
      ...[...this.items.values()].filter(item => this.runId && item.runId === this.runId),
      ...this.pending.values(),
    ];
    this.conversationNames.clear();
    this.pending.clear(); this.items.clear(); this.itemBytes.clear(); this.totalItemBytes = 0;
    this.ring = []; this.ringBytes = 0; this.replayFloor = ++this.seq;
    // The replacement snapshot carries the status, without a gap in the event stream.
    this.statusDirty = false;
    this.loadHistory();
    for (const item of active) this.put(item, false);
    this.syncEmbodiment(Date.now(), false);
    this.drainLive();
  }
  private onStore(notice: StoreNotice) {
    this.refreshSecrets();
    if (notice.kind === 'environment') this.environment(notice.event);
    if (notice.kind === 'action') this.action(notice.action);
    if (notice.kind === 'state') this.explicitEmbodiment = undefined;
    if (notice.kind === 'trace') {
      if (notice.name === 'review_started' || notice.name === 'review_finished' || notice.name === 'review_stopped') this.explicitEmbodiment = undefined;
      this.trace(notice.id, notice.at, notice.name, notice.data);
    }
    this.refresh();
  }
  startRun(runId: string, observation: Observation) {
    this.runId = runId; this.generation = this.store.settings().generation; this.assistantId = undefined;
    const now = Date.now();
    this.busy = { stage: 'preparing', since: now, stageSince: now, runId, requestCount: 0, completedTools: 0 };
    this.runningTools.clear(); this.runActions.clear(); this.explicitEmbodiment = undefined;
    this.put({ id: `run:${runId}`, at: now, type: 'run', title: ui('Thinking run', '本轮思考'), text: this.observationText(observation),
      state: 'running', runId, observationId: observation.batchId, eventIds: observation.events.map(event => event.id),
      details: this.describe(observation.events.map(event => ({ id: event.id, kind: event.kind, source: event.source?.conversation ?? event.source?.actor, text: event.text }))),
    });
    this.observation(observation); this.syncEmbodiment(now); this.refresh();
  }
  private observationText(observation: Observation) {
    // Ambient signals accompany the events that wake a thought; lead with those waking events.
    const ambient = (event: EnvironmentEvent) => ambientEvent(event);
    return [...observation.events.filter(event => !ambient(event)), ...observation.events.filter(ambient)].map(event => {
      const source = event.source?.conversation ?? event.kind;
      const projected = projectEventDisplay(event, this.projectors(), this.previewUrl);
      const name = projected.sender && (event.kind === 'message' || projected.sender !== event.source?.actor) ? projected.sender : undefined;
      const text = event.kind === 'perception_gap' ? ui('Perception gap notification', '感知缺口通知') : event.kind.startsWith('meta_event:lifecycle') ? ui('Connection state notification', '连接状态通知') : event.text;
      return `${source}${name ? ` / ${name}` : ''}: ${text.replace(/\s+/g, ' ').slice(0, 180)}`;
    }).join('\n') || ui('No environment events', '无环境事件');
  }
  observation(observation: Observation) {
    this.put({ id: observation.batchId, at: Date.now(), type: 'observation', title: ui(`Observation · ${observation.events.length} events`, `观察 · ${observation.events.length} 条事件`), text: this.observationText(observation), state: 'queued', eventIds: observation.events.map(event => event.id), details: this.describe(observation.events.map(event => ({ id: event.id, kind: event.kind, source: event.source }))), runId: this.runId });
    for (const event of observation.events) {
      const received = this.items.get(event.id);
      if (received) this.put({ ...received, state: 'processing', runId: undefined });
    }
    this.refresh();
  }
  private stage(stage: BusyStage, tool?: string) {
    if (!this.busy || (this.busy.stage === stage && this.busy.tool === tool)) return;
    this.explicitEmbodiment = undefined;
    this.busy = { ...this.busy, stage, stageSince: Date.now(), tool }; this.syncEmbodiment(); this.refresh();
  }
  preparingRequest() { this.stage('preparing'); }
  requestStarted(stage: 'waiting' | 'compacting' = 'waiting') {
    if (!this.busy) return;
    const now = Date.now();
    this.busy = { ...this.busy, stage, stageSince: now, tool: undefined, requestCount: (this.busy.requestCount ?? 0) + 1,
      requestStartedAt: now, lastOutputAt: undefined, outputChunks: stage === 'waiting' ? 0 : undefined };
    this.refresh();
  }
  agentEvent(event: AgentEvent) {
    if (this.generation !== this.store.settings().generation) return;
    if (event.type === 'message_start' && event.message.role === 'observation') {
      const message = event.message as AgentMessage & { batchId: string; eventIds: string[] };
      const item = this.items.get(message.batchId);
      if (item) this.put({ ...item, state: 'accepted' });
      for (const id of message.eventIds) { const received = this.items.get(id); if (received) this.put({ ...received, state: 'accepted', runId: this.runId }); }
    }
    if (event.type === 'turn_start') this.preparingRequest();
    if (event.type === 'message_update' && event.message.role === 'assistant') {
      const update = event.assistantMessageEvent;
      // Only timing and counts enter the display; reasoning text and signatures do not.
      if (this.busy && 'delta' in update && typeof update.delta === 'string' && update.delta.length) {
        this.busy = { ...this.busy, lastOutputAt: Date.now(), outputChunks: (this.busy.outputChunks ?? 0) + 1 }; this.refresh();
      }
      if (update.type.startsWith('thinking')) this.stage('thinking');
      if (update.type.startsWith('text')) this.stage('writing');
      if (update.type === 'toolcall_start' || update.type === 'toolcall_delta' || update.type === 'toolcall_end') { const block = update.partial.content[update.contentIndex]; this.stage('calling', block?.type === 'toolCall' && block.name ? block.name : undefined); }
    }
    if (event.type === 'message_start' && event.message.role === 'assistant') this.assistantId = `assistant:${randomUUID()}`;
    if ((event.type === 'message_update' || event.type === 'message_end') && event.message.role === 'assistant') {
      const id = this.assistantId ??= `assistant:${randomUUID()}`;
      const text = textContent(event.message);
      if (text) this.queue({ id, at: this.items.get(id)?.at ?? Date.now(), type: 'assistant', title: ui('Model output · not sent to a conversation', '模型输出 · 未发送到聊天'), text, state: event.type === 'message_end' ? event.message.stopReason : 'streaming', runId: this.runId });
      for (const block of event.message.content) if (block.type === 'toolCall') {
        const toolId = `tool:${block.id}`;
        if (!this.items.has(toolId) || this.items.get(toolId)?.state === 'preparing') this.queue({ id: toolId, at: this.items.get(toolId)?.at ?? Date.now(), type: 'tool', title: block.name, text: this.describe(visibleToolArguments(block.name, block.arguments)), state: 'preparing', runId: this.runId });
      }
    }
    if (event.type === 'tool_execution_start' || event.type === 'tool_execution_update' || event.type === 'tool_execution_end') {
      this.flush();
      if (event.type === 'tool_execution_end') this.runningTools.delete(event.toolCallId); else this.runningTools.set(event.toolCallId, event.toolName);
      const running = [...this.runningTools.values()].at(-1);
      this.explicitEmbodiment = undefined;
      if (running) this.stage('tool', running); else this.stage('preparing');
      this.syncEmbodiment();
      const id = `tool:${event.toolCallId}`; const old = this.items.get(id);
      const now = Date.now();
      const startedAt = event.type === 'tool_execution_start' ? now : old?.startedAt;
      if (event.type === 'tool_execution_end' && this.busy && !['done', 'error'].includes(old?.state ?? '')) {
        this.busy = { ...this.busy, completedTools: (this.busy.completedTools ?? 0) + 1, lastCompletedTool: event.toolName };
      }
      const outcome = event.type === 'tool_execution_end' ? (event.result?.details as { outcome?: unknown } | undefined)?.outcome : undefined;
      const toolError = event.type === 'tool_execution_end' && (event.isError || outcome === 'failed' || outcome === 'unknown');
      this.put({ id, at: old?.at ?? Date.now(), type: 'tool', title: event.toolName, runId: this.runId,
        startedAt, durationMs: event.type === 'tool_execution_end' ? event.durationMs ?? (startedAt === undefined ? undefined : Math.max(0, now - startedAt)) : undefined,
        text: event.type === 'tool_execution_end' ? old?.text ?? '' : this.describe(visibleToolArguments(event.toolName, event.args)),
        state: event.type === 'tool_execution_end' ? toolError ? 'error' : 'done' : 'running',
        details: event.type === 'tool_execution_end' ? this.describe({ result: visibleToolResult(event.toolName, event.isError, event.result.content), durationMs: event.durationMs }) : event.type === 'tool_execution_update' ? this.describe(event.partialResult?.content ?? []) : undefined,
      }); this.refresh();
    }
  }
  endRun(outcome: 'done' | 'error' | 'interrupted' = 'done') {
    this.flush();
    for (const item of this.items.values()) if (item.runId === this.runId && ['running', 'preparing', 'streaming'].includes(item.state ?? '')) this.put({ ...item, state: 'interrupted' });
    const run = this.items.get(`run:${this.runId}`);
    if (run && this.busy) {
      const actions = [...this.runActions.values()];
      const unknown = actions.filter(state => state === 'unknown' || state === 'pending').length;
      const failed = actions.filter(state => state === 'failed').length;
      const success = actions.filter(state => state === 'success').length;
      const result = actions.length ? ui(`${success} actions succeeded${failed ? ` · ${failed} failed` : ''}${unknown ? ` · ${unknown} unknown` : ''}`, `${success} 次行动成功${failed ? ` · ${failed} 次失败` : ''}${unknown ? ` · ${unknown} 次结果未知` : ''}`) : ui('No external action', '未采取对外行动');
      const finalState = outcome === 'done' ? unknown ? 'unknown' : failed ? 'failed' : 'done' : outcome;
      const durationMs = Math.max(0, Date.now() - this.busy.since);
      const summary = `${result} · ${ui(`${this.busy.requestCount ?? 0} model requests · ${this.busy.completedTools ?? 0} tools`, `${this.busy.requestCount ?? 0} 次模型请求 · ${this.busy.completedTools ?? 0} 次工具`)}`;
      this.put({ ...run, state: finalState, actionCount: actions.length, durationMs, summary });
      this.lastRun = {
        id: run.runId ?? this.runId!,
        at: Date.now(),
        state: finalState,
        actionCount: actions.length,
        ...(run.eventIds?.length ? { eventIds: [...run.eventIds] } : {}),
        summary,
        durationMs,
      };
    }
    this.busy = undefined; this.runningTools.clear(); this.runActions.clear(); this.runId = undefined; this.explicitEmbodiment = undefined; this.syncEmbodiment(); this.refresh();
  }
  close() { this.flush(); this.disconnect(); for (const sub of this.subscribers) this.unsubscribe(sub); if (this.timer) clearTimeout(this.timer); }
}
