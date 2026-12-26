import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ImageContent, Message, Model, TextContent, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import type { Config } from './config.js';
import { redactKnownValues } from './credentials.js';
import { isMedia, mediaTokens, type ContentBlock } from './media.js';
import { loadEventMedia, mediaLabel } from './tool-runtime.js';
import { eventRef } from './store.js';
import { redactActionPayload, redactHeaderFragments } from './store/conversations.js';
import type { EnvironmentEvent, Memory, MemoryKind, Observation, Wake } from './domain.js';
import { parseConversationRef } from './identity.js';
import type { Store } from './store.js';
import { prepareModelImage } from './image.js';
import type { ThoughtContext, ToolSet } from './tools.js';
import { estimateTokens, IMAGE_TOKENS, OBSERVATION_PREFIX } from './context.js';
import { actionSummary, runtimeActions, serializedRuntimeTokens, type RuntimeSnapshot } from './runtime-context.js';
import { ChatRecord, DEFAULT_TIME_ZONE, observationText, recordOffset, recordTime } from './record.js';
import { memoriesInView, type Recollection, type SemanticRecall } from './recall.js';
import type { OnlineActivity } from './app-host.js';
import { mediaCarriage } from './model-config.js';
import { RUNTIME_FRAMES, renderLifeWakeSection } from './prompts/runtime-frames.js';

export interface ObservationMessage {
  role: 'observation';
  batchId: string;
  content: ContentBlock[];
  eventIds: string[];
  lifeOnly: boolean;
  timestamp: number;
}

declare module '@earendil-works/pi-agent-core' {
  interface CustomAgentMessages {
    observation: ObservationMessage;
  }
}

/** Built-in online activities; plugins contribute their own activities through the host. */
export const onlineActivities: OnlineActivity[] = [
  { activity: 'Write or reread your diary', tools: ['remember', 'recall'], memoryKind: 'note' },
];

/** Canonical JSON for matching repeated tool calls regardless of key order. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value as Record<string, unknown>).sort().map(key => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}

/** Local date, weekday, and time; models often misjudge the weekday when left to work it out from an ISO timestamp. */
export function localParts(at: number, timeZone = DEFAULT_TIME_ZONE) {
  return Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map(part => [part.type, part.value]));
}

export function localTime(at: number, timeZone = DEFAULT_TIME_ZONE) {
  const parts = localParts(at, timeZone);
  return `${parts.year}-${parts.month}-${parts.day} ${parts.weekday} ${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}`;
}

/** The date and weekday of the day of life holding `at`. A day of life runs from 05:00 local time, so staying up past midnight does not start the next one. */
const lifeDayLabel = (at: number, timeZone = DEFAULT_TIME_ZONE) => localTime(at - 5 * 3_600_000, timeZone).slice(0, -6);
export const lifeDay = (at: number, timeZone = DEFAULT_TIME_ZONE) => lifeDayLabel(at, timeZone).slice(0, 10);

const SOUTHERN_ZONE_PREFIXES = ['Australia/', 'Antarctica/', 'Pacific/Auckland', 'Pacific/Chatham', 'Pacific/Fiji', 'America/Argentina/', 'America/Sao_Paulo', 'America/Santiago', 'America/Montevideo', 'America/Asuncion', 'Africa/Johannesburg'];
const INTERNATIONAL_DATE_MARKERS: Record<string, string> = {
  '01-01': "New Year's Day",
  '02-14': "Valentine's Day",
  '10-31': 'Halloween',
  '12-24': 'Christmas Eve',
  '12-25': 'Christmas Day',
  '12-31': "New Year's Eve",
};
const CN_FIXED_DATE_MARKERS: Record<string, string> = {
  ...INTERNATIONAL_DATE_MARKERS,
  '05-01': 'Labor Day',
  '06-01': "Children's Day",
  '10-01': 'National Day',
};
const LUNAR_DATE_MARKERS: Record<string, string> = {
  '1/1': 'Spring Festival',
  '1/15': 'Lantern Festival',
  '5/5': 'Dragon Boat Festival',
  '7/7': 'Qixi Festival',
  '8/15': 'Mid-Autumn Festival',
  '9/9': 'Double Ninth Festival',
};

function lunarMonthDay(at: number, timeZone: string): { month: string; day: string } | undefined {
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US-u-ca-chinese', { timeZone, month: 'numeric', day: 'numeric' }).formatToParts(at).map(part => [part.type, part.value]));
    if (!parts.month || !parts.day || !/^\d+$/.test(parts.month) || !/^\d+$/.test(parts.day)) return undefined;
    return { month: parts.month, day: parts.day };
  } catch { return undefined; }
}

/** Light, non-prescriptive calendar context for the first life wake of a day: date, weekday, season, and optional public date markers. */
export function calendarCues(
  at: number,
  timeZone = DEFAULT_TIME_ZONE,
  markerMode: Config['life']['calendarMarkers'] = 'default',
): { date: string; weekday: string; season: string; markers: string[] } {
  const parts = localParts(at, timeZone);
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const southern = SOUTHERN_ZONE_PREFIXES.some(prefix => timeZone.startsWith(prefix));
  const northernSeasons = ['Winter', 'Winter', 'Spring', 'Spring', 'Spring', 'Summer', 'Summer', 'Summer', 'Autumn', 'Autumn', 'Autumn', 'Winter'];
  const southernSeasons = ['Summer', 'Summer', 'Autumn', 'Autumn', 'Autumn', 'Winter', 'Winter', 'Winter', 'Spring', 'Spring', 'Spring', 'Summer'];
  const season = (southern ? southernSeasons : northernSeasons)[month - 1] ?? 'Autumn';
  const markers: string[] = [];
  if (markerMode !== 'none') {
    const mmdd = `${parts.month}-${parts.day}`;
    const fixed = markerMode === 'international' ? INTERNATIONAL_DATE_MARKERS : CN_FIXED_DATE_MARKERS;
    if (fixed[mmdd]) markers.push(fixed[mmdd]!);
    if (markerMode !== 'international') {
      if (month === 4 && year >= 2000 && year <= 2099) {
        const qingmingDay = Math.floor((year - 2000) * 0.2422 + 4.81) - Math.floor((year - 2000) / 4);
        if (day === qingmingDay) markers.push('Qingming');
      }
      const lunar = lunarMonthDay(at, timeZone);
      if (lunar) {
        const key = `${lunar.month}/${lunar.day}`;
        if (LUNAR_DATE_MARKERS[key]) markers.push(LUNAR_DATE_MARKERS[key]!);
        else {
          const tomorrow = lunarMonthDay(at + 86_400_000, timeZone);
          if (tomorrow && tomorrow.month === '1' && tomorrow.day === '1') markers.push("Lunar New Year's Eve");
        }
      }
    }
  }
  return { date: `${parts.year}-${parts.month}-${parts.day}`, weekday: parts.weekday!, season, markers };
}

export function formatQuiet(ms: number) {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) return 'just active';
  if (minutes < 60) return `quiet ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 ? `quiet ${hours}h${minutes % 60}m` : `quiet ${hours}h`;
  return `quiet ${Math.floor(hours / 24)}d`;
}

export function runtimeMessage(data: RuntimeSnapshot): Message {
  return { role: 'user', content: `<runtime_data>\n${JSON.stringify(data)}\n</runtime_data>`, timestamp: Date.now() };
}

/** What the working context already shows of runtime state: what runtime_data has said, and the actions whose results came back to it as tool results. */
export function shownRuntimeSnapshot(previous: RuntimeSnapshot | undefined, messages: AgentMessage[], runtime: RuntimeSnapshot): RuntimeSnapshot | undefined {
  if (!previous) return;
  const known = new Set(((previous.actualActions ?? []) as { id: string }[]).map(action => action.id));
  // A tool result naming the attempt may predate the operator's verification.
  const fresh = (runtime.actualActions as { id: string; resolvedByOperator?: boolean }[]).filter(action => !known.has(action.id) && !action.resolvedByOperator);
  if (!fresh.length) return previous;
  const results = messages.flatMap(message => message.role === 'toolResult' ? message.content.flatMap(block => block.type === 'text' ? [block.text] : []) : []);
  const seen = fresh.filter(action => results.some(text => text.includes(action.id)));
  return seen.length ? { ...previous, actualActions: [...((previous.actualActions ?? []) as unknown[]), ...seen] } : previous;
}

/** Compact YYYY-MM-DD date tag for runtime_data memories so timestamps stay informative without repeating full ISO strings. */
export function compactMemoryDate(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

/** Compact development entry for runtime_data, preserving ID, non-global scope, distinct title, content, and date (ADR-0025/0026). */
function compactDevelopmentEntry(memory: Memory, clean: (text: string) => string) {
  const title = clean(memory.title);
  const content = clean(memory.content);
  const prefix = title.endsWith('…') ? title.slice(0, -1).trim() : title.trim();
  const redundantTitle = Boolean(prefix) && content.trim().startsWith(prefix);
  return {
    id: memory.id,
    ...(memory.scope && memory.scope !== 'global' ? { scope: memory.scope } : {}),
    ...(redundantTitle ? {} : { title }),
    content,
    createdAt: compactMemoryDate(memory.createdAt),
  };
}

/** Compact spontaneous recall entry: strips raw source UUID arrays and redundant matchedLine copies while keeping id, social context, and provenance cues. */
function compactRecalledMemory(item: Recollection, clean: (text: string) => string) {
  const { memory, line } = item;
  const rawContent = clean(memory.content);
  const truncated = rawContent.length > 2000;
  const content = truncated ? rawContent.slice(0, 2000) : rawContent;
  const title = clean(memory.title);
  const cleanLine = clean(line).trim();
  const keepMatchedLine = Boolean(cleanLine && cleanLine !== content.trim() && cleanLine !== rawContent.trim());
  return {
    id: memory.id,
    kind: memory.kind,
    title,
    content,
    createdAt: compactMemoryDate(memory.createdAt),
    ...(memory.scope ? { scope: memory.scope } : {}),
    ...(memory.conversations.length ? { conversations: memory.conversations } : {}),
    ...(memory.fictional ? { fictional: true } : {}),
    ...(memory.sources.length ? { sourceCount: memory.sources.length } : {}),
    ...(truncated ? { truncated: true } : {}),
    ...(keepMatchedLine ? { matchedLine: cleanLine } : {}),
  };
}

const runtimePrimaryImpressions = new WeakMap<RuntimeSnapshot, ReadonlySet<string>>();

/** Primary (highest-importance) impression IDs tracked for a runtime snapshot without adding JSON wire fields. */
export function snapshotPrimaryImpressions(snapshot: RuntimeSnapshot): ReadonlySet<string> | undefined {
  return runtimePrimaryImpressions.get(snapshot);
}

/** Highest-importance (newest on tie) impression ID per person scope, matching developmentInView selection order (ADR-0026). */
export function primaryImpressionIds(development: readonly Memory[]): Set<string> {
  const best = new Map<string, Memory>();
  for (const memory of development) {
    if (memory.kind !== 'impression' || !memory.scope) continue;
    const prev = best.get(memory.scope);
    if (!prev || memory.importance > prev.importance || (memory.importance === prev.importance && memory.createdAt > prev.createdAt)) {
      best.set(memory.scope, memory);
    }
  }
  return new Set([...best.values()].map(memory => memory.id));
}

/** Compact recent event summary for snapshot runtime_data: drops bulky canonical source wrappers while preserving distinguishing event identity, chat, speaker, time, and text. */
function compactRecentEvent(event: EnvironmentEvent, clean: (text: string) => string, timeZone?: string) {
  const raw = clean(event.text);
  const truncated = raw.length > 300;
  const text = truncated ? raw.slice(0, 300) : raw;
  const src = event.source;
  const by = src?.own
    ? undefined
    : src?.actorName
      ? (src.actor ? `${clean(src.actorName)} (${src.actor})` : clean(src.actorName))
      : src?.actor;
  return {
    id: event.id,
    kind: event.kind,
    at: recordTime(event.at, timeZone),
    ...(src?.conversation ? { chat: src.conversation } : {}),
    ...(src?.own ? { own: true } : by ? { by } : {}),
    ...(src?.addressed ? { addressed: true } : {}),
    text,
    ...(truncated ? { truncated: true } : {}),
  };
}

/** Event IDs already shown verbatim in observation messages of a working context. */
export function observedEventIds(messages: readonly AgentMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'observation') continue;
    for (const id of message.eventIds) ids.add(id);
  }
  return ids;
}

/**
 * Prepare a complete post-compaction snapshot for a retained tail:
 * deduplicates recentEvents against observations already in `tail`, then enforces the snapshot serialized token budget.
 */
export function snapshotForTail(runtime: RuntimeSnapshot, tail: readonly AgentMessage[], budget: number): RuntimeSnapshot {
  const seen = observedEventIds(tail);
  const snapshotBudget = Math.floor(budget * 0.2);
  const next: RuntimeSnapshot = {
    ...runtime,
    recentEvents: ((runtime.recentEvents ?? []) as { id: string }[]).filter(entry => !seen.has(entry.id)),
    recalled: [...((runtime.recalled ?? []) as { id: string }[])],
    impressionIndex: [...((runtime.impressionIndex ?? []) as { id: string }[])],
    impressions: [...((runtime.impressions ?? []) as { id: string; scope?: string }[])],
  };
  const primary = snapshotPrimaryImpressions(runtime);
  const cost = () => serializedRuntimeTokens({ format: 'snapshot', ...next });
  const recentEvents = next.recentEvents as { id: string }[];
  while (cost() > snapshotBudget && recentEvents.length) recentEvents.shift();
  const recalled = next.recalled as { id: string }[];
  while (cost() > snapshotBudget && recalled.length) recalled.pop();
  const impressionIndex = next.impressionIndex as { id: string }[];
  while (cost() > snapshotBudget && impressionIndex.length) impressionIndex.pop();
  const impressions = next.impressions as { id: string; scope?: string }[];
  const protectedIds = new Set<string>(primary ?? []);
  if (!protectedIds.size) {
    const scopes = new Set<string>();
    for (const item of impressions) {
      if (item.scope && !scopes.has(item.scope)) {
        scopes.add(item.scope);
        protectedIds.add(item.id);
      }
    }
  }
  while (cost() > snapshotBudget) {
    const dropIndex = impressions.findLastIndex(item => !protectedIds.has(item.id));
    if (dropIndex < 0) break;
    impressions.splice(dropIndex, 1);
  }
  if (primary) runtimePrimaryImpressions.set(next, primary);
  return next;
}

/** The runtime state for a model call; thinking stages fresh recollections to be counted once a turn completes. */
export function buildRuntimeSnapshot(params: {
  config: Config;
  store: Store;
  secrets?: readonly string[];
  shown?: RuntimeSnapshot;
  shownEventIds?: ReadonlySet<string>;
  recall?: SemanticRecall;
  observations: EnvironmentEvent[];
  contextTokens: number;
  inputBudget?: number;
  thought: ThoughtContext;
  broughtToMind: ReadonlySet<string>;
  pendingRecalls?: Map<string, number>;
  memoryView?: { recalled: Recollection[]; development: Memory[]; listed: Memory[] };
  actionPerKindCap?: (kind: string) => number | undefined;
  thinking?: boolean;
}): RuntimeSnapshot {
  const { config, store, recall, observations, contextTokens, thought, broughtToMind, pendingRecalls, memoryView, actionPerKindCap, thinking = false } = params;
  const { secrets = [] } = params;
  const budget = params.inputBudget ?? contextTokens;
  // Filter free text before clipping it, without changing IDs used for recall and forgetting.
  const clean = (text: string) => redactKnownValues(redactHeaderFragments(text), secrets);
  const settings = store.settings();
  const excludedEvents = new Set<string>(params.shownEventIds ?? []);
  for (const obs of observations) excludedEvents.add(obs.id);
  const recent: EnvironmentEvent[] = [];
  const seenRecent = new Set<string>();
  for (const event of store.recent(config.memory.recentEvents)) {
    if (excludedEvents.has(event.id) || seenRecent.has(event.id)) continue;
    seenRecent.add(event.id);
    recent.push(event);
  }
  const { recalled, development, listed } = memoryView ?? memoriesInView(config, store, recall, observations);
  // When each was formed, so a judgment from last night's review reads as that rather than as settled.
  const entries = (kind: MemoryKind) => development
    .filter(memory => memory.kind === kind)
    .map(memory => compactDevelopmentEntry(memory, clean));
  const primaryImpressions = primaryImpressionIds(development);
  const impressionRank = new Map(development.filter(m => m.kind === 'impression').map(m => [m.id, { importance: m.importance, createdAt: m.createdAt }]));
  const runtime = {
    platformAccounts: store.setting('platformAccounts', {}),
    now: new Date().toISOString(),
    timeZone: config.timeZone,
    apps: Object.entries(config.apps)
      .filter(([, entry]) => entry.enabled)
      .map(([instanceId, entry]) => ({
        instanceId,
        app: entry.app,
        ...(entry.accountId !== undefined ? { accountId: entry.accountId } : {}),
        tools: entry.tools,
      })),
    settings: { ...settings, activity: clean(settings.activity) },
    allowFiction: config.life.allowFiction,
    activeCommitmentsAndPlans: store.wakes().map(wake => ({ ...wake, title: clean(wake.title) })),
    pursuits: store.pursuits().map(item => ({ ...item, title: clean(item.title), progress: clean(item.progress) })),
    recentEvents: recent.map(event => compactRecentEvent(event, clean, config.timeZone)),
    recalled: recalled.map(item => compactRecalledMemory(item, clean)),
    actualActions: runtimeActions(store, params.shown, secrets, actionPerKindCap),
    myHabits: entries('habit'),
    practices: entries('practice'),
    impressions: entries('impression'),
    impressionIndex: listed.map(memory => ({ id: memory.id, scope: memory.scope, title: clean(memory.title) })),
  };
  // Enforce a serialized-cost budget on what will actually be emitted (snapshot includes recentEvents; deltas omit them).
  const isDelta = params.shown !== undefined;
  const runtimeBudget = Math.floor(budget * 0.2);
  const emittedTokens = () => {
    if (!isDelta) return serializedRuntimeTokens({ format: 'snapshot', ...runtime });
    const { recentEvents: _ignored, ...withoutRecent } = runtime;
    return serializedRuntimeTokens(withoutRecent);
  };
  if (!isDelta) {
    while (emittedTokens() > runtimeBudget && runtime.recentEvents.length) runtime.recentEvents.shift();
  }
  while (emittedTokens() > runtimeBudget && runtime.recalled.length) runtime.recalled.pop();
  while (emittedTokens() > runtimeBudget && runtime.impressionIndex.length) runtime.impressionIndex.pop();
  // Trim secondary impressions (lowest importance first) while preserving every present person's primary entry (ADR-0026).
  while (emittedTokens() > runtimeBudget) {
    let dropIndex = -1;
    let lowestImp = Infinity;
    let oldestAt = Infinity;
    for (let i = 0; i < runtime.impressions.length; i++) {
      const entry = runtime.impressions[i]!;
      if (primaryImpressions.has(entry.id)) continue;
      const rank = impressionRank.get(entry.id);
      const imp = rank?.importance ?? 0;
      const at = rank?.createdAt ?? 0;
      if (imp < lowestImp || (imp === lowestImp && at < oldestAt)) {
        lowestImp = imp;
        oldestAt = at;
        dropIndex = i;
      }
    }
    if (dropIndex < 0) break;
    runtime.impressions.splice(dropIndex, 1);
  }
  // Plans and actions must be withdrawn or redacted when a memory in view is forgotten (ADR-0017).
  for (const entry of runtime.recentEvents) thought.sources.add(entry.id);
  for (const entry of runtime.recalled) thought.sources.add(entry.id);
  for (const entry of runtime.myHabits) thought.sources.add(entry.id);
  for (const entry of runtime.practices) thought.sources.add(entry.id);
  for (const entry of runtime.impressions) thought.sources.add(entry.id);
  for (const entry of runtime.impressionIndex) thought.sources.add(entry.id);
  if (thinking && pendingRecalls) {
    // Staged per prepared request and committed once a turn succeeds, so failed or aborted retries do not inflate counts.
    const keptRecalled = new Set(runtime.recalled.map(item => item.id));
    const fresh = recalled.filter(item => keptRecalled.has(item.memory.id) && !broughtToMind.has(item.memory.id));
    for (const item of fresh) pendingRecalls.set(item.memory.id, item.similarity);
  }
  runtimePrimaryImpressions.set(runtime, primaryImpressions);
  return runtime;
}

/** The group chat a rest held, read as a chat record from where it began. Each group's share of a quarter of the context bounds its record (ADR-0016). */
export function buildRestRecord(params: {
  store: Store;
  tools: ToolSet;
  contextTokens: number;
  payload: Record<string, unknown>;
  faces: Record<string, string>;
  timeZone?: string;
}): string {
  const { store, tools, contextTokens, payload, faces, timeZone = DEFAULT_TIME_ZONE } = params;
  const { until, chats } = payload as { until: number; chats: { conversation: string; from: number; messages: number; notices: number }[] };
  const items = chats.reduce((sum, chat) => sum + chat.messages + chat.notices, 0) || 1;
  return chats.map(chat => {
    const share = Math.floor(contextTokens / 4 * (chat.messages + chat.notices) / items);
    const { text, omitted } = new ChatRecord(store, chat.conversation, faces, undefined, action => tools.plugins.actionCaption(action), tools.plugins.recordFormatters(), timeZone).span(chat.from, until, share);
    return omitted ? `${text}\n${RUNTIME_FRAMES.restOverflowNote(omitted, recordTime(chat.from, timeZone))}` : text;
  }).join('\n\n');
}

/** How long each tracked group chat has been quiet, so a life wake need not guess which chats are in a lull (ADR-0014). */
export function buildGroupQuietness(store: Store, tools: ToolSet, now: number): string | undefined {
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const ref of tools.plugins.trackedConversations(store)) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    const parsed = parseConversationRef(ref);
    if (!parsed) continue;
    const latest = store.latestConversationActivity(ref);
    if (!latest) continue;
    const label = latest.name ? `${parsed.id} (${latest.name})` : parsed.id;
    entries.push(`${label}: ${formatQuiet(now - latest.at)}`);
  }
  return entries.length ? RUNTIME_FRAMES.groupChatsHeader(entries.join('; ')) : undefined;
}

/** When each available online activity was last done, so a life wake knows what it can actually do. */
export function buildOnlineLife(config: Config, store: Store, tools: ToolSet): string | undefined {
  const available = new Set(tools.current().map(tool => tool.name));
  const activities = tools.plugins.activities(onlineActivities, available);
  if (!activities.length) return;
  // A native action records no event; its success is in the action ledger under the tool's own name.
  const experienceKinds = (tool: string): string[] => {
    const kind = tools.plugins.experienceKind(tool);
    return [...new Set([tool, kind, ...(kind.startsWith('app:') ? [`adapter:${kind.slice(4)}`] : [])])];
  };
  const last = store.lastExperienced(activities.flatMap(item => item.tools.flatMap(experienceKinds)));
  const status = activities.map(({ activity, tools: activityTools, memoryKind, currentValue }) => {
    const at = memoryKind ? store.lastMemoryAt(memoryKind) ?? 0 : Math.max(0, ...activityTools.flatMap(name => experienceKinds(name).map(kind => last[kind] ?? 0)));
    const setter = currentValue && activityTools.includes(currentValue.tool) ? currentValue : undefined;
    const args = setter && store.lastSuccessfulAction(setter.tool)?.args;
    const current = args ? setter!.read(args) : undefined;
    return { activity, tools: activityTools, lastDone: at ? new Date(at).toISOString() : `not in the last ${config.memory.retentionDays} days`, ...(current !== undefined ? { lastSetTo: current } : {}) };
  });
  return renderLifeWakeSection('online-activities', { statusJson: JSON.stringify(status) });
}

/** Days before today whose plans a life wake sees, enough for a routine repeated day after day to show (ADR-0014). */
const PLAN_DAYS = 3;
/** A bound on the plans shown should a day hold unusually many. */
const PLAN_LIMIT = 60;

/** Plans in time order, one line for each day of life; a plan scheduled again for the same time shows once, as done if it was ever done. */
function planDays(plans: Wake[], today: string, timeZone: string): string {
  const days = new Map<string, Map<string, { at: number; title: string; done: boolean }>>();
  for (const wake of plans) {
    const day = lifeDayLabel(wake.dueAt, timeZone);
    const entries = days.get(day) ?? days.set(day, new Map()).get(day)!;
    const key = `${wake.dueAt} ${wake.title}`;
    entries.set(key, { at: wake.dueAt, title: wake.title, done: Boolean(entries.get(key)?.done) || wake.status === 'done' });
  }
  return [...days].map(([day, entries]) => `${day.startsWith(today) ? 'Today, ' : ''}${day}: ${[...entries.values()].map(plan => `${localTime(plan.at, timeZone).slice(-5)} ${plan.title}${plan.done ? '' : ' (cancelled)'}`).join('; ')}`).join('\n');
}

/** What a life wake sees of its own days: the local time, how its plans of the past few days went, what happens to come to mind, and what it can actually do online. */
export function buildLifeContext(params: { config: Config; store: Store; tools: ToolSet; thought: ThoughtContext; now?: number }): string {
  const { config, store, tools, thought, now = Date.now() } = params;
  const tz = config.timeZone;
  const today = lifeDay(now, tz); const hour = Number(localParts(now, tz).hour);
  const parts = [renderLifeWakeSection('local-time', { localTime: localTime(now, tz), timeZone: tz })];
  const earliest = lifeDay(now - PLAN_DAYS * 86_400_000, tz);
  const plans = store.pastLifePlans(now - (PLAN_DAYS + 1) * 86_400_000, PLAN_LIMIT).filter(wake => lifeDay(wake.dueAt, tz) >= earliest);
  const firstToday = !plans.some(wake => lifeDay(wake.dueAt, tz) === today);
  if (firstToday) {
    parts.push(renderLifeWakeSection('first-today'));
    const cues = calendarCues(now, tz, config.life.calendarMarkers);
    const upcomingCommitments = store.wakes()
      .filter(wake => wake.kind === 'commitment' && wake.status === 'pending' && wake.dueAt <= now + 48 * 3_600_000)
      .map(wake => `"${wake.title}" at ${localTime(wake.dueAt, tz)}`);
    const markerText = cues.markers.length ? `; ${cues.markers.join(', ')}` : '';
    const commitmentText = upcomingCommitments.length ? ` Upcoming commitments within 48h: ${upcomingCommitments.join('; ')}.` : '';
    parts.push(renderLifeWakeSection('calendar', {
      date: cues.date,
      weekday: cues.weekday,
      season: cues.season,
      markerText,
      commitmentText,
    }));
  }
  if (plans.length) parts.push(renderLifeWakeSection('plans', { planDays: String(PLAN_DAYS), planLines: planDays(plans, today, tz) }));
  if (!store.pursuits().length) parts.push(renderLifeWakeSection('no-pursuits'));
  if (config.life.allowFiction) parts.push(renderLifeWakeSection('fiction'));
  const diary = store.lastMemoryAt('note');
  if ((hour >= 21 || hour < 5) && (diary === undefined || lifeDay(diary, tz) !== today)) parts.push(renderLifeWakeSection('diary'));
  // Chance recollections keep each wake from starting at the same blank page.
  const surfaced = [store.randomMemory(['experience', 'note', 'fiction'], now - 86_400_000), store.randomMemory(['impression'])].filter((memory): memory is Memory => memory !== undefined);
  for (const memory of surfaced) thought.sources.add(memory.id);
  if (surfaced.length) parts.push(renderLifeWakeSection('surfaced', {
    surfacedJson: JSON.stringify(surfaced.map(memory => ({ id: memory.id, kind: memory.kind, ...(memory.scope ? { scope: memory.scope } : {}), title: memory.title, content: memory.content.slice(0, 300), fictional: memory.fictional, createdAt: new Date(memory.createdAt).toISOString() }))),
  }));
  const groups = buildGroupQuietness(store, tools, now);
  if (groups) parts.push(groups);
  const online = buildOnlineLife(config, store, tools);
  if (online) parts.push(online);
  return parts.join('\n\n');
}

export async function buildObservationMessage(params: {
  config: Config;
  store: Store;
  tools: ToolSet;
  model: Model<any>;
  contextTokens: number;
  thought: ThoughtContext;
  observation: Observation;
  signal: AbortSignal;
}): Promise<ObservationMessage> {
  const { config, store, tools, model, contextTokens, thought, signal } = params;
  // Built from what the store holds now, not as claimed: a forget in between rewrites or removes events (ADR-0003).
  const observation = { ...params.observation, events: params.observation.events.flatMap(event => store.current(event) ?? []) };
  const preview = Math.max(80, Math.min(2000, Math.floor(contextTokens / (observation.events.length * 8))));
  const rests = observation.events.filter(event => event.kind === 'rest_backlog');
  const faces = await tools.plugins.emojiNames(observation.events, signal);
  // Lines in the form of the chat record, less than half the size of event objects (ADR-0019).
  const offset = recordOffset(Date.now(), config.timeZone);
  const content: ContentBlock[] = [{ type: 'text', text: `${RUNTIME_FRAMES.observationHeader(OBSERVATION_PREFIX, offset)}\n${observationText(store, observation.events, faces, preview, tools.plugins.recordFormatters(), config.timeZone)}` }];
  if (observation.events.some(event => event.kind === 'wake' && event.payload.wakeKind === 'life')) {
    content.push({ type: 'text', text: buildLifeContext({ config, store, tools, thought }) });
  }
  for (const rest of rests) content.push({ type: 'text', text: buildRestRecord({ store, tools, contextTokens, payload: rest.payload, faces, timeZone: config.timeZone }) });
  for (const text of tools.plugins.observation(observation.events, thought)) content.push({ type: 'text', text });
  /** What the observation holds so far besides its images, which are counted as they are admitted. */
  const held = () => estimateTokens(content.filter(item => item.type === 'text')) + content.reduce((sum, item) => sum + (isMedia(item) ? mediaTokens(item) : 0), 0);
  // A model that takes audio hears a voice message as it reads the line that brought it; video and audio files wait to be asked for (ADR-0029).
  if (mediaCarriage(model, 'audio')) {
    let heard = 0;
    for (const event of observation.events) {
      if (event.source?.own) continue;
      for (const [index, source] of tools.plugins.media(event).entries()) {
        if (source.kind !== 'voice') continue;
        const from = eventRef(event.id);
        if (heard >= config.limits.maxMedia) { content.push({ type: 'text', text: `${mediaLabel(source, index, from)} was not loaded; use view_event_media to hear it` }); continue; }
        let voice;
        // The thought waits on this, so a conversion that hangs is given up on; the voice can still be asked for.
        try { voice = await loadEventMedia(config.limits, source, AbortSignal.any([signal, AbortSignal.timeout(15_000)])); } catch { signal.throwIfAborted(); }
        if (!voice) { content.push({ type: 'text', text: RUNTIME_FRAMES.voiceReadFailed(mediaLabel(source, index, from)) }); continue; }
        if (held() + mediaTokens(voice) > contextTokens * 0.4) { content.push({ type: 'text', text: RUNTIME_FRAMES.voiceContextLimit(mediaLabel(source, index, from)) }); continue; }
        content.push({ type: 'text', text: RUNTIME_FRAMES.voiceFollowingLabel(mediaLabel(source, index, from)) }, voice);
        heard++;
      }
    }
  }
  let count = 0;
  const fits = () => count++ < config.limits.maxImages && held() + count * IMAGE_TOKENS <= contextTokens * 0.4;
  // App-produced pictures are seen before incoming chat images, within the same context budget.
  const eventImages = observation.events.flatMap(event => tools.plugins.images(event).filter(image => image.autoView));
  const orderedImages = [
    ...eventImages.filter(image => (image.priority ?? 'primary') === 'primary'),
    ...eventImages.filter(image => image.priority === 'message'),
    ...eventImages.filter(image => image.priority === 'quoted'),
  ];
  // A quoted message's image or repeated platform image sharing the same dedupKey is shown once per observation.
  const seenImages = new Set<string>();
  for (const image of orderedImages) {
    const key = image.dedupKey ?? image.viewLabel;
    if (key !== undefined && seenImages.has(key)) continue;
    if (!fits()) {
      // Another copy of a picture left for later would be left for later too; say so once.
      if (image.deferred) content.push({ type: 'text', text: image.deferred });
      if (key !== undefined) seenImages.add(key);
      continue;
    }
    let picture;
    try { picture = await image.load(signal); } catch { signal.throwIfAborted(); }
    if (!picture) { count--; if (image.unavailable) content.push({ type: 'text', text: image.unavailable }); continue; }
    const prepared = await prepareModelImage(picture.data, picture.mimeType, model);
    content.push({ type: 'text', text: image.label }, { type: 'image', data: prepared.data.toString('base64'), mimeType: prepared.mimeType });
    // A later copy can have a working download even if the first copy failed.
    if (key !== undefined) seenImages.add(key);
    image.onShown?.();
  }
  return {
    role: 'observation',
    batchId: observation.batchId,
    eventIds: observation.events.map(event => event.id),
    lifeOnly: observation.events.every(event => event.kind === 'wake' && event.payload.wakeKind === 'life'),
    content,
    timestamp: Date.now(),
  };
}

/**
 * Build seeded turns for a fresh main working context from recent successful chat actions interleaved with surrounding chat
 * events (ADR-0024). Starting with only consecutive user observations and zero assistant turns leaves thinking models
 * out of distribution and pushes them to invent placeholder tool calls just to close silent turns. They are also the only
 * lines of her own a fresh context has: without them, and without habits that say how she writes, her messages grow longer
 * and more composed.
 *
 * A seeded call carries its thought signature when the archive still has one, and goes without otherwise. Seeded turns are
 * always followed by the observation that starts the thought, so they are history, never the turn being continued, and
 * Gemini 3+ on generateContent takes unsigned calls there: fresh contexts ran with them from 2026-11-25 to 2026-11-27, and
 * leaving them out on 2026-11-28 left a context with at most one of her own sends.
 */
export function buildSeedTurns(params: { config: Config; store: Store; tools: ToolSet; model: Model<any>; budget: number; secrets?: readonly string[] }): AgentMessage[] {
  const { config, store, tools, model, budget, secrets = [] } = params;
  if (config.memory.recentEvents <= 0) return [];
  const declared = new Set(tools.declared().map(tool => tool.name));
  const actions = store.actions(40)
    .filter(action => action.status === 'success'
      && action.conversation !== undefined
      && declared.has(action.kind)
      && !(action.result && typeof action.result === 'object' && (action.result as { redacted?: unknown }).redacted === true))
    .slice(0, 6)
    .reverse();
  if (!actions.length) return [];
  const signatures = new Map<string, { id: string; thoughtSignature?: string }>();
  for (const archived of store.recentAssistantMessages(200)) {
    if (archived.role !== 'assistant' || archived.provider !== model.provider || archived.api !== model.api || archived.model !== model.id) continue;
    for (const block of archived.content) {
      if (block.type !== 'toolCall') continue;
      const key = `${block.name}:${stableJson(block.arguments)}`;
      if (!signatures.has(key) || (!signatures.get(key)!.thoughtSignature && block.thoughtSignature)) {
        signatures.set(key, { id: block.id, ...(block.thoughtSignature ? { thoughtSignature: block.thoughtSignature } : {}) });
      }
    }
  }
  const emittedEvents = new Set<string>();
  const usedCallIds = new Set<string>();
  const turns: AgentMessage[][] = [];
  for (const action of actions) {
    // Only reuse a signature for the exact arguments that the model will see.
    const args = redactActionPayload(action.args, secrets) as ToolCall['arguments'];
    const match = signatures.get(`${action.kind}:${stableJson(args)}`);
    const candidates = new Map<string, EnvironmentEvent>();
    for (const item of [...store.actionTriggers(action.id), ...store.recentConversationEvents(action.conversation!, action.createdAt, 3)]) {
      candidates.set(item.id, item);
    }
    const surrounding = [...candidates.values()].sort((a, b) => a.at - b.at);
    if (!surrounding.length) continue;
    const freshEvents = surrounding.filter(item => !emittedEvents.has(item.id));
    for (const item of freshEvents) emittedEvents.add(item.id);
    const callId = match && !usedCallIds.has(match.id) ? match.id : `seed_${action.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    usedCallIds.add(callId);
    const callBlock: ToolCall = { type: 'toolCall', id: callId, name: action.kind, arguments: args, ...(match?.thoughtSignature ? { thoughtSignature: match.thoughtSignature } : {}) };
    const resultMsg: ToolResultMessage = { role: 'toolResult', toolCallId: callId, toolName: action.kind, content: [{ type: 'text', text: JSON.stringify(actionSummary(action, 2000, secrets)) }], isError: false, timestamp: action.createdAt };
    if (!freshEvents.length && turns.length) {
      // Same-batch action with no intervening incoming events: append to the previous seeded assistant turn.
      const previous = turns.at(-1)!;
      const assistant = previous[1] as AssistantMessage;
      assistant.content = [...assistant.content, callBlock];
      assistant.timestamp = action.createdAt;
      previous.push(resultMsg);
      continue;
    }
    if (!freshEvents.length) continue;
    const seedOffset = recordOffset(freshEvents.at(-1)!.at, config.timeZone);
    const userMsg: Message = {
      role: 'user',
      content: [{ type: 'text', text: `${RUNTIME_FRAMES.seedConversationHeader(seedOffset)}\n${observationText(store, freshEvents, {}, 500, tools.plugins.recordFormatters(), config.timeZone)}` }],
      timestamp: freshEvents.at(-1)!.at,
    };
    const assistantMsg: AssistantMessage = {
      role: 'assistant',
      content: [callBlock],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'toolUse',
      timestamp: action.createdAt,
    };
    turns.push([userMsg, assistantMsg, resultMsg]);
  }
  const seedBudget = Math.min(4000, Math.floor(budget * 0.15));
  while (turns.length && estimateTokens(turns.flat()) > seedBudget) turns.shift();
  return turns.flat();
}
