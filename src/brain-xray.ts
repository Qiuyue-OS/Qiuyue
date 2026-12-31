import type { ModelRequest } from './brain-compaction.js';
import { readRedactionSecrets, redactKnownValues, type RedactionSecrets } from './credentials.js';
import { eventChat, type Action, type EnvironmentEvent, type Memory } from './domain.js';
import { startsRunAction } from './monitor.js';
import type { RuntimeSnapshot } from './runtime-context.js';
import type { Store } from './store.js';
import { containsSensitiveHeaderPattern } from './store/conversations.js';

/** Project the current thought, never the model's output, tool arguments or full runtime snapshot. */
export class ThoughtXray {
  private readonly startedAt = Date.now();
  private readonly tools = new Set<string>();
  private readonly running = new Set<string>();
  private readonly actions = new Map<string, Action['status']>();
  private readonly written = new Set<string>();
  private readonly unsubscribe: () => void;
  private requestCount = 0;
  private prepared = false;
  private forgotten = false;
  preemptedByEventId?: string;

  constructor(private store: Store, private runId: string, private secrets: RedactionSecrets) {
    this.unsubscribe = store.subscribe(notice => {
      if (notice.kind === 'trace' && notice.name === 'memory_forgotten') this.forgotten = true;
      if (notice.kind === 'trace' && notice.name === 'model_request_started'
        && (notice.data as ModelRequest).runId === this.runId) this.requestCount++;
      if (!this.running.size || this.forgotten) return;
      if (notice.kind === 'action' && (this.actions.has(notice.action.id) || startsRunAction(notice.action, this.runId, this.running))) {
        this.actions.set(notice.action.id, notice.action.status);
      }
      if (notice.kind === 'trace' && notice.name === 'remembered') {
        const { id, where } = notice.data as { id?: string; where?: string };
        if (where === 'conversation' && id) this.written.add(id);
      }
    });
  }

  private emit(payload: Record<string, unknown>) {
    // Like the live display, telemetry cannot change the outcome of an action.
    try { this.store.log('thought_xray', payload); } catch {}
  }

  private redact(text: string) {
    if (containsSensitiveHeaderPattern(text)) return '<REDACTED>';
    text = redactKnownValues(text, readRedactionSecrets(this.secrets));
    // A matched line may itself quote headers, JSON or a data URL. Withhold the
    // entire field instead of guessing where a multi-part credential ends.
    if (/\b(?:Bearer|Basic)\s+\S+|\bsk-[\w-]+|\b(?:api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|password|secret|authorization|cookie|credential|session[_-]?key|thinking|reasoning)["']?\s*[:=]|<\s*(?:think(?:ing)?|analysis|reasoning)\b/i.test(text)) return '<REDACTED>';
    return text.replace(/(?:data:[\w+./-]+;base64,|base64:\/\/)[a-z\d+/=]+|[a-z\d+/]{80,}={0,2}/gi, '[media]')
      .replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  }

  private summary(text: string) {
    return [...this.redact(text)].slice(0, 120).join('');
  }

  prepare(runtime: RuntimeSnapshot, observations: EnvironmentEvent[], scores: ReadonlyMap<string, number>) {
    if (this.prepared || this.forgotten) return;
    this.prepared = true;
    // Keep the JSON below the live display's string limit even in large contexts.
    const entries = (key: string) => (runtime[key] as (Partial<Memory> & { id: string; matchedLine?: string })[]).slice(0, 12);
    const title = (item: { id: string; title?: string }) => ({ id: item.id, title: this.summary(item.title ?? this.store.memory(item.id)?.title ?? '') });
    this.emit({
      stage: 'prepared', runId: this.runId,
      observationEventIds: observations.map(event => event.id),
      conversations: [...new Set(observations.map(eventChat).filter((ref): ref is string => Boolean(ref)).map(ref => this.redact(ref)))],
      recalled: entries('recalled').map(item => ({
        ...title(item), kind: item.kind,
        ...(scores.has(item.id) ? { similarity: scores.get(item.id) } : {}),
        ...(item.matchedLine ? { matchedLine: this.summary(item.matchedLine) } : {}),
      })),
      activeDevelopment: {
        habits: entries('myHabits').map(title),
        practices: entries('practices').map(title),
        impressions: entries('impressions').map(item => ({ ...title(item), scope: this.summary(item.scope ?? '') })),
      },
      impressionIndexCount: (runtime.impressionIndex as unknown[]).length,
      activePursuits: entries('pursuits').map(title),
    });
  }

  startTool(id: string, name: string) {
    this.running.add(id);
    this.tools.add(this.summary(name));
  }

  endTool(id: string, details: unknown) {
    if (!this.running.delete(id)) return;
    // A reused receipt may not cause a new ledger notification. Keep model
    // tool-call IDs separate from the ledger IDs used to recognize later updates.
    const outcome = (details as { outcome?: unknown } | undefined)?.outcome;
    if (outcome === 'unknown' || outcome === 'pending' || outcome === 'failed' || outcome === 'success') {
      this.actions.set(`tool:${id}`, outcome);
    }
  }

  settle(result: 'done' | 'error' | 'interrupted', turnLimit: boolean) {
    this.unsubscribe();
    if (this.forgotten) return;
    const states = [...this.actions.values()];
    const outcome = states.some(state => state === 'unknown' || state === 'pending') ? 'unknown'
      : result !== 'done' ? result : this.preemptedByEventId ? 'preempted'
      : states.includes('failed') ? 'error' : states.includes('success') ? 'acted' : turnLimit ? 'turn_limit' : 'silent';
    const memoriesWritten = [...this.written].slice(0, 40).flatMap(id => {
      const memory = this.store.memory(id);
      return memory ? [{ id: memory.id, kind: memory.kind, title: this.summary(memory.title) }] : [];
    });
    this.emit({
      stage: 'settled', runId: this.runId, outcome, actionKinds: [...this.tools], memoriesWritten,
      ...(this.preemptedByEventId ? { preemptedByEventId: this.preemptedByEventId } : {}),
      durationMs: Math.max(0, Date.now() - this.startedAt), requestCount: this.requestCount,
    });
  }
}
