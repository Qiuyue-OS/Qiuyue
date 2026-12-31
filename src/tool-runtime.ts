import type { MessageDispatch } from './store/messages.js';
import type { QuerySources } from './app-sdk.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { callTimer, waitFor } from './async.js';
import { ui } from './ui-language.js';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import type { TSchema } from 'typebox';
import type { Config } from './config.js';
import type { Action, EnvironmentEvent, Memory } from './domain.js';
import { Store, type RevisionReach } from './store.js';
import { ActionNotDispatchedError, definitelyFailed, nativeErrorResult, nativeToolName, type NativeActionDefinition } from './platform.js';
import type { AppActivitySummary, EventMedia, MediaLocation } from './app-sdk.js';
import { fetchImage, publicFetch, publicTarget } from './web.js';
import { mediaModality, mediaSeconds, mediaTokens, pdfPages, type ContentBlock, type MediaContent, type MediaModality } from './media.js';
import { linkMediaUses } from './app-resources.js';
import { IMAGE_TOKENS } from './context.js';
import { cutVideo, videoStills, type StillTaker, type VideoCutter, type VideoInput, type VideoStill } from './media-cut.js';

// Persist only the activity's public fields. Provenance and lifeOnly always come from the runtime.
function activitySummary({ kind, title, firstPage }: AppActivitySummary): AppActivitySummary {
  if (!['reading', 'browsing', 'listening', 'watching', 'creating'].includes(kind)
    || typeof title !== 'string' || !title.trim() || (firstPage !== undefined && typeof firstPage !== 'boolean')) {
    throw new Error('Invalid App activity summary.');
  }
  return { kind, title: title.trim().replace(/\s+/g, ' ').slice(0, 240), ...(firstPage === undefined ? {} : { firstPage }) };
}

export interface AdapterInfo {
  readonly instance: string;
  readonly platform: string;
  readonly accountId: string;
}

export interface PluginTool extends AgentTool {
  insertBefore?: string;
  available?(): boolean;
  /** Whether the app declared this tool read-only (non-mutating, safe for review or stateful cursor continuation). */
  readOnly?: boolean;
  /** Seldom used. Where a tool can be declared to the model mid-conversation, it is listed by name and declared when the model asks for it (ADR-0023); elsewhere it is declared from the start like any other. */
  defer?: boolean;
  /** What find_tools adds to the declaration when asked about this tool: results, examples, constraints, or parameter prose the declaration leaves out. */
  documentation?(): unknown;
}

export interface ToolImage {
  label: string;
  /** Optional alternate label used when viewed explicitly via view_event_image; defaults to label. */
  viewLabel?: string;
  /** App- and conversation-scoped identity for this observation, independent of how a quote is labelled. */
  dedupKey?: string;
  unavailable: string;
  deferred: string;
  autoView: boolean;
  /** Plugin-produced pictures ('primary', default) are seen before incoming chat images ('message'), and those before images of a quoted message ('quoted'). */
  priority?: 'primary' | 'message' | 'quoted';
  /** If set, explicit lookup via resolveEventImage fails synchronously with this reason (e.g. missing URL). */
  missingReason?: string;
  load(signal?: AbortSignal): { data: Buffer; mimeType: string } | undefined | Promise<{ data: Buffer; mimeType: string } | undefined>;
  onShown?(): void;
}
/** A voice message, an audio file, a video, or a PDF in an event, described before any of it is fetched (ADR-0029). */
export interface ToolMedia {
  kind: 'voice' | 'audio' | 'video' | 'document';
  /** Where the platform says so; otherwise the bytes are asked once they are loaded. */
  seconds?: number;
  bytes?: number;
  /** If set, the media cannot be fetched at all, as when its message carries no address for it. */
  missingReason?: string;
  /** Fetch it in a form a model takes, refusing anything larger than `maxBytes`. */
  load?(maxBytes: number, signal?: AbortSignal): Promise<{ data: Buffer; mimeType: string; seconds?: number }>;
  /** Where it can be read now, for the host to fetch whole or, for a video, cut a part of. */
  locate?(signal?: AbortSignal): Promise<MediaLocation>;
}
type MediaLimits = { maxMediaBytes: number; maxMediaSeconds: number; contextTokens?: number };
/** A plugin's or adapter's media as the host takes it: its bytes as a Buffer, and nothing fetched once its owner has stopped. */
export function hostMedia(item: EventMedia, guard: () => void, lifetime: AbortSignal): ToolMedia {
  const within = (signal?: AbortSignal) => AbortSignal.any([lifetime, ...(signal ? [signal] : [])]);
  const { load, locate } = item;
  return {
    kind: item.kind,
    ...(typeof item.seconds === 'number' && item.seconds > 0 ? { seconds: item.seconds } : {}),
    ...(typeof item.bytes === 'number' && item.bytes > 0 ? { bytes: item.bytes } : {}),
    ...(load ? { load: async (maxBytes: number, signal?: AbortSignal) => { guard(); const loaded = await load.call(item, maxBytes, within(signal)); return { ...loaded, data: Buffer.from(loaded.data) }; } } : {}),
    ...(locate ? { locate: async (signal?: AbortSignal) => { guard(); return await locate.call(item, within(signal)); } } : {}),
  };
}
export const isEventMedia = (item: unknown): item is EventMedia => {
  const media = item as EventMedia | null;
  return typeof media === 'object' && media !== null && ['voice', 'audio', 'video', 'document'].includes(media.kind) && (typeof media.load === 'function' || typeof media.locate === 'function');
};
export const mediaLabel = (source: Pick<ToolMedia, 'kind'>, index: number, from: string) => `${source.kind} ${index} from ${from}`;
const megabytes = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;
/** A time in a video, as a player shows it: `4:05`, `1:02:09`. */
export function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds)); const hours = Math.floor(whole / 3600); const minutes = Math.floor(whole / 60) % 60; const rest = String(whole % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}
const tooLarge = (kind: string, bytes: number, limits: MediaLimits) => new Error(`This ${kind} is ${megabytes(bytes)}; at most ${megabytes(limits.maxMediaBytes)} can be perceived.`);
const tooLong = (kind: string, seconds: number, limits: MediaLimits) => new Error(`This ${kind} runs ${Math.round(seconds)}s; at most ${limits.maxMediaSeconds}s can be perceived.`);
/** Fetched bytes as the block a model perceives, within the operator's limits. */
function perceivable(limits: MediaLimits, kind: ToolMedia['kind'], loaded: { data: Buffer; mimeType: string; seconds?: number }): MediaContent {
  if (loaded.data.byteLength > limits.maxMediaBytes) throw tooLarge(kind, loaded.data.byteLength, limits);
  const modality = mediaModality(loaded.mimeType);
  if (!modality || (modality === 'pdf') !== (kind === 'document')) throw new Error(`Unsupported media format: ${loaded.mimeType || 'unknown'}.`);
  const seconds = modality === 'pdf' ? undefined : loaded.seconds ?? mediaSeconds(loaded.data, loaded.mimeType);
  if (seconds !== undefined && seconds > limits.maxMediaSeconds) throw tooLong(kind, seconds, limits);
  const pages = modality === 'pdf' ? pdfPages(loaded.data) : undefined;
  const media: MediaContent = { type: 'media', mimeType: loaded.mimeType, data: loaded.data.toString('base64'), ...(seconds === undefined ? {} : { seconds: Math.round(seconds * 10) / 10 }), ...(pages === undefined ? {} : { pages }) };
  // A long document costs by the page whatever its size, and one tool result must not crowd out the rest of the context.
  if (limits.contextTokens !== undefined && mediaTokens(media) > limits.contextTokens / 4) throw new Error(`This ${kind} would take about ${mediaTokens(media)} tokens, more than a quarter of the context; it cannot be perceived whole.`);
  return media;
}
/** Where located media is, checked before anything is read from it. */
async function located(source: ToolMedia, signal?: AbortSignal): Promise<MediaLocation> {
  const location = await source.locate!(signal);
  if (typeof location?.url !== 'string' || typeof location.mimeType !== 'string') throw new Error(`No address was found for this ${source.kind}.`);
  if (!mediaModality(location.mimeType)) throw new Error(`Unsupported media format: ${location.mimeType || 'unknown'}.`);
  return location;
}
const fetchLocated = async (location: MediaLocation, maxBytes: number, signal: AbortSignal | undefined, fetchUrl: typeof publicFetch) => {
  const fetched = await fetchUrl(location.url, { maxBytes, timeoutMs: 120_000, ...(signal ? { signal } : {}), ...(location.headers ? { headers: location.headers } : {}) });
  return { data: fetched.data, mimeType: location.mimeType, ...(location.seconds === undefined ? {} : { seconds: location.seconds }) };
};
/** Fetch one piece of media whole, within the operator's limits, as the block a model perceives. */
export async function loadEventMedia(limits: MediaLimits, source: ToolMedia, signal?: AbortSignal, fetchUrl: typeof publicFetch = publicFetch): Promise<MediaContent> {
  if (source.missingReason) throw new Error(source.missingReason);
  if (source.bytes !== undefined && source.bytes > limits.maxMediaBytes) throw tooLarge(source.kind, source.bytes, limits);
  if (source.seconds !== undefined && source.seconds > limits.maxMediaSeconds) throw tooLong(source.kind, source.seconds, limits);
  const loaded = source.load ? await source.load(limits.maxMediaBytes, signal) : source.locate ? await fetchLocated(await located(source, signal), limits.maxMediaBytes, signal, fetchUrl) : undefined;
  if (!loaded) throw new Error(`This ${source.kind} cannot be fetched.`);
  return perceivable(limits, source.kind, { ...loaded, seconds: loaded.seconds ?? source.seconds });
}
/** The line before media perceived on request: which it is and, for a part of a long video, where it lies and where the next begins. */
export function watchedLabel(source: Pick<ToolMedia, 'kind'>, index: number, eventId: string, part?: WatchedMedia['part'], note?: string): string {
  const label = mediaLabel(source, index, `event ${eventId}`);
  const named = label[0]!.toUpperCase() + label.slice(1);
  const noted = note ? `; ${note}` : '';
  if (!part) return named + noted;
  const span = `${named}, ${clock(part.from)} to ${clock(part.to)}${part.of === undefined ? '' : ` of ${clock(part.of)}`}`;
  return (part.of !== undefined && part.to >= part.of - 1 ? `${span}, to its end` : `${span}; from=${Math.floor(part.to)} continues${part.of === undefined ? ' if it goes on' : ''}`) + noted;
}
/** The modality a model must take to perceive media of this kind. */
export const kindModality = (kind: ToolMedia['kind']): MediaModality => kind === 'document' ? 'pdf' : kind === 'video' ? 'video' : 'audio';
/** The line before a still, which says once it is folded how to see its part again. */
export const stillLabel = (at: number, index: number, eventId: string) => `Still at ${clock(at)} of video ${index} from event ${eventId}`;
export const stillViewer = (label: string) => /^Still at [\d:]+ of video \d+ from event /.test(label) ? 'view_event_media' : undefined;
/** Stills of a part of a video, from and to seconds into it, and how far apart they were taken. */
export interface VideoStills { stills: VideoStill[]; part: { from: number; to: number; of?: number }; every: number }
/**
 * Frames of a part of a video, for a model that takes images and no video: up to `limits.maxVideoStills` of them,
 * spread over a part as long as `maxMediaSeconds`, a few seconds apart at least, and no more than a quarter of the
 * context holds. They show what is on screen, without motion or sound.
 */
export async function watchVideoStills(limits: MediaLimits & { maxVideoStills: number }, source: ToolMedia, options: { from?: number; signal?: AbortSignal; stills?: StillTaker } = {}): Promise<VideoStills> {
  const { from = 0, signal, stills = videoStills } = options;
  if (source.missingReason) throw new Error(source.missingReason);
  if (source.kind !== 'video') throw new Error(`Stills are taken of a video, not of this ${source.kind}.`);
  if (limits.maxVideoStills < 1) throw new Error('limits.maxVideoStills is 0, so no stills of a video can be shown.');
  // As for a document: one tool result must not crowd out the rest of the context.
  const count = limits.contextTokens === undefined ? limits.maxVideoStills : Math.min(limits.maxVideoStills, Math.max(1, Math.floor(limits.contextTokens / 4 / IMAGE_TOKENS)));
  const within = AbortSignal.any([AbortSignal.timeout(180_000), ...(signal ? [signal] : [])]);
  let input: VideoInput; let total: number | undefined;
  if (source.locate) {
    const location = await located(source, within);
    if (mediaModality(location.mimeType) !== 'video') throw new Error(`Unsupported media format: ${location.mimeType}.`);
    total = location.seconds ?? source.seconds;
    await publicTarget(new URL(location.url), within);
    input = { url: location.url, ...(location.headers ? { headers: location.headers } : {}) };
  } else if (source.load) {
    // A video its platform hands over whole is fetched whole, within the byte limit, and the stills are taken from its bytes.
    if (source.bytes !== undefined && source.bytes > limits.maxMediaBytes) throw tooLarge('video', source.bytes, limits);
    const loaded = await source.load(limits.maxMediaBytes, within);
    if (loaded.data.byteLength > limits.maxMediaBytes) throw tooLarge('video', loaded.data.byteLength, limits);
    total = loaded.seconds ?? source.seconds ?? mediaSeconds(loaded.data, loaded.mimeType);
    input = { data: loaded.data };
  } else throw new Error('This video cannot be fetched.');
  if (total !== undefined && from >= total) throw new Error(`This video is ${clock(total)} long; from must be under ${Math.floor(total)}.`);
  const length = total === undefined ? limits.maxMediaSeconds : Math.min(limits.maxMediaSeconds, total - from);
  const shown = Math.max(1, Math.min(count, Math.floor(length / 3)));
  const every = length / shown;
  // Each from within its stretch, so none is the black of a first frame. ffmpeg keeps the frame nearest each point and
  // decides on the last only once it sees half a stretch beyond it; at the middle that fell on the end of the video.
  const taken = await stills(input, { start: from + every * 0.4, every, count: shown }, within);
  if (!taken.length) throw new Error('No stills could be taken from this part of the video.');
  return { stills: taken, part: { from, to: from + length, ...(total === undefined ? {} : { of: total }) }, every };
}
/** Media perceived on request: whole, or the part of a long video that was cut, from and to seconds into it. */
export interface WatchedMedia { media: MediaContent; part?: { from: number; to: number; of?: number } }
/**
 * Perceive media as `view_event_media` does. A video whose address is known is fetched whole when it is within the
 * limits; one that is longer or larger is watched in parts, each as long as the limits allow, cut from `from` by ffmpeg.
 */
export async function watchEventMedia(limits: MediaLimits, source: ToolMedia, options: { from?: number; signal?: AbortSignal; fetchUrl?: typeof publicFetch; cut?: VideoCutter } = {}): Promise<WatchedMedia> {
  const { from = 0, signal, fetchUrl = publicFetch, cut = cutVideo } = options;
  if (source.missingReason) throw new Error(source.missingReason);
  if (source.kind !== 'video' || !source.locate) {
    if (from > 0) throw new Error(`This ${source.kind} is perceived whole; from applies to a long video.`);
    return { media: await loadEventMedia(limits, source, signal, fetchUrl) };
  }
  const location = await located(source, signal);
  if (mediaModality(location.mimeType) !== 'video') throw new Error(`Unsupported media format: ${location.mimeType}.`);
  const total = location.seconds ?? source.seconds;
  const bytes = location.bytes ?? source.bytes;
  if (total !== undefined && from >= total) throw new Error(`This video is ${clock(total)} long; from must be under ${Math.floor(total)}.`);
  if (from === 0 && total !== undefined && total <= limits.maxMediaSeconds && (bytes === undefined || bytes <= limits.maxMediaBytes)) {
    try { return { media: perceivable(limits, 'video', await fetchLocated({ ...location, seconds: total }, limits.maxMediaBytes, signal, fetchUrl)) }; }
    // A video larger than it said is cut instead, like one known to be.
    catch (error) { signal?.throwIfAborted(); if (!/size limit/.test(error instanceof Error ? error.message : '')) throw error; }
  }
  // As long as the limits allow, and shorter where the video's own bit rate would carry a part past the byte limit.
  const rate = total && bytes ? bytes / total : undefined;
  let length = Math.min(limits.maxMediaSeconds, rate ? Math.floor(limits.maxMediaBytes * 0.9 / rate) : Infinity);
  if (total !== undefined) length = Math.min(length, Math.ceil(total - from));
  if (length < 1) throw new Error(`This video's bit rate is too high for any part of it to fit within ${megabytes(limits.maxMediaBytes)}.`);
  const within = AbortSignal.any([AbortSignal.timeout(180_000), ...(signal ? [signal] : [])]);
  await publicTarget(new URL(location.url), within);
  const part = await cut({ url: location.url, ...(location.headers ? { headers: location.headers } : {}) }, from, length, limits.maxMediaBytes, within);
  // The container may round a part a fraction of a second past what was asked; it plays no more than that.
  const seconds = Math.min(length, part.seconds);
  const media = perceivable(limits, 'video', { data: part.data, mimeType: 'video/mp4', seconds });
  return { media, part: { from, to: from + seconds, ...(total === undefined ? {} : { of: total }) } };
}
export interface ToolExtensions {
  mediaFields?(tool: string): ReadonlySet<string> | undefined;
  resolveMedia(value: unknown, actionName?: string, uses?: Set<string>): unknown;
  decorate(original: AgentTool, runtime: ToolRuntime): AgentTool;
  nativeDefinition(name: string): NativeActionDefinition;
  nativeAllowed(name: string): boolean;
  hasNativeAllowed(name: string): boolean;
  nativeExecute(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> | undefined;
  adapters(): readonly AdapterInfo[];
  chatTarget(tool: string, args: unknown, staleOnly?: boolean): string | undefined;
  chatAction?(tool: string): boolean | undefined;
  messageAction?(tool: string, args: Record<string, unknown>): MessageDispatch | undefined;
  images(event: EnvironmentEvent): ToolImage[];
  media(event: EnvironmentEvent): ToolMedia[];
}
const emptyExtensions: ToolExtensions = {
  resolveMedia: value => value,
  decorate: original => original,
  nativeDefinition: name => { throw new Error(`Unknown native interface: ${name}`); },
  nativeAllowed: name => { throw new Error(`Unknown native interface: ${name}`); },
  hasNativeAllowed: () => false,
  nativeExecute: () => undefined,
  adapters: () => [],
  chatTarget: () => undefined,
  images: () => [],
  media: () => [],
};

/** Every http(s) URL in an event's strings, with HTML's &amp; and JSON-escaped \/ decoded, so an image named in a tool result or card can be viewed or referenced by its exact URL. */
export function urlsIn(value: unknown, found = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    const normalized = value.replaceAll('\\/', '/').replaceAll('&amp;', '&');
    for (const match of normalized.matchAll(/https?:\/\/[\w\-.~:/?#@!$&()*+,;=%]+/g)) found.add(match[0]);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) urlsIn(item, found);
  }
  return found;
}

export interface ResolvedEventImage {
  event: EnvironmentEvent;
  label: string;
  url?: string;
  unavailable: string;
  load(signal?: AbortSignal): Promise<{ data: Buffer; mimeType: string }>;
  onShown?(): void;
}

/** Validate and resolve an image inside an event (plugin/adapter-provided or exact URL in payload), deferring any network read to load(). */
export function resolveEventImage(
  store: Store,
  plugins: Pick<ToolExtensions, 'images'>,
  args: { id: string; index?: number; url?: string },
  loadUrl: typeof fetchImage = fetchImage,
): ResolvedEventImage {
  if (args.index !== undefined && args.url !== undefined) throw new Error('Specify exactly one of index or url.');
  if (args.index !== undefined && (!Number.isSafeInteger(args.index) || args.index < 0)) throw new Error('Image index must be a non-negative integer.');
  const event = store.eventForModel(args.id);
  if (!event) throw new Error('The experience does not exist or has been deleted.');
  if (args.url === undefined) {
    const images = plugins.images(event);
    if (args.index === undefined && images.length !== 1) {
      if (!images.length) throw new Error('Specify exactly one of index or url. This event has no indexed images, so use url only if it contains an image URL.');
      throw new Error(`This event has ${images.length} images. Choose an index from 0 to ${images.length - 1}.`);
    }
    const provided = images[args.index ?? 0];
    if (!provided) throw new Error('The image does not exist or has no readable URL.');
    if (provided.missingReason) throw new Error(provided.missingReason);
    return {
      event, label: provided.viewLabel ?? provided.label, unavailable: provided.unavailable, onShown: provided.onShown,
      load: async signal => {
        const picture = await provided.load(signal);
        if (!picture) throw new Error(provided.unavailable);
        return picture;
      },
    };
  }
  const url = String(args.url).replaceAll('&amp;', '&');
  if (!urlsIn(event.payload).has(url)) throw new Error('That URL does not appear in the event.');
  return {
    event, url, label: `Image ${url} from event ${event.id}`, unavailable: 'The image could not be read.',
    load: async signal => {
      const result = await loadUrl(url, signal);
      return { data: result.data, mimeType: result.type };
    },
  };
}

/** Find one piece of media inside an event, deferring any network read to load(). */
export function resolveEventMedia(store: Store, plugins: Pick<ToolExtensions, 'media'>, args: { id: string; index?: number }): { event: EnvironmentEvent; index: number; source: ToolMedia } {
  const index = args.index ?? 0;
  if (!Number.isSafeInteger(index) || index < 0) throw new Error('Media index must be a non-negative integer.');
  const event = store.eventForModel(args.id);
  if (!event) throw new Error('The experience does not exist or has been deleted.');
  const source = plugins.media(event)[index];
  if (!source) throw new Error('That event has no voice message, audio, video, or document at this index.');
  return { event, index, source };
}

/** A review hands revisions affecting unfinished matters back to the conversations (ADR-0012). */
export interface ThoughtContext {
  generation: number;
  sources: Set<string>;
  triggers: Set<string>;
  lifeOnly: boolean;
  reviewing?: boolean;
  /** Recheck at dispatch, including writes prepared asynchronously inside a tool. */
  checkTool?: () => void;
  /** A changed identity graph also changes the answers to earlier person lookups. */
  onPersonLinksChanged?: (split: boolean) => void;
  reviewMarks?: Map<string, number>;
  /** A review that goes back over old memories (ADR-0027). */
  revisiting?: boolean;
  handedOn?: { memory: Memory; reach: RevisionReach }[];
  /** Pi owns the first presentation of a lookup. Direct SDK consumers receive it immediately. */
  recallBudget?: number;
}
export function ensureCurrent(store: Store, context: ThoughtContext, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const settings = store.settings();
  if (settings.paused || context.generation !== settings.generation) throw new Error('The run is paused or management state changed; a new reasoning run is required.');
  if (context.lifeOnly && !settings.lifeEnabled) throw new Error('Autonomous life is disabled.');
}
export const errorResult = nativeErrorResult;
/** What a tool learns of its action: the receipt, not the ledger row, whose source list alone can run to tens of kilobytes. */
const receipt = ({ id, status, result }: Action) => ({ id, status, result });
/** What a tool answers with. Pi's result type knows text and images; audio, video and documents pass through its loop as they are (ADR-0029). */
export type ToolResult = Omit<AgentToolResult<any>, 'content'> & { content: ContentBlock[] };
export const jsonResult = (result: unknown): AgentToolResult<any> => ({ content: [{ type: 'text', text: JSON.stringify(result) }], details: {} });

// One deadline follows the model's call through nested operations. Parallel calls never share receipts.
interface TrackedAction { dispatched: () => boolean; settledByTimeout: boolean }
interface AppToolCall { actions?: Map<string, TrackedAction> }
const appCall = new AsyncLocalStorage<AppToolCall>();

/** Only a timeout that settled this row can suppress a late unknown. Definite results still reach the ledger. */
export function trackToolAction(store: Store, id: string, dispatched: () => boolean) {
  const action = { dispatched, settledByTimeout: false };
  appCall.getStore()?.actions?.set(id, action);
  return (status: Action['status'], result: unknown, conversation?: string, message?: MessageDispatch) => {
    if (action.settledByTimeout && status === 'unknown') return;
    store.finishAction(id, status, result, conversation, message);
  };
}

/** Shared execution rules for built-in and plugin tools. Plugins never create their own action receipts. */
export class ToolRuntime {
  constructor(readonly config: Config, readonly store: Store, readonly context: () => ThoughtContext, private extensions: ToolExtensions = emptyExtensions, private namespace?: string) {}
  async executeAppTool(tool: PluginTool, ...[id, args, parent, update]: Parameters<AgentTool['execute']>) {
    const ms = this.config.limits.toolTimeoutMs;
    if (ms == null) return tool.execute(id, args, parent, update);
    const controller = new AbortController();
    const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
    const actions = new Map<string, TrackedAction>();
    const scope: AppToolCall = { actions };
    const timer = callTimer(ms, () => controller.abort(new Error(ui(
      `The app tool timed out after ${ms} ms.`, `应用工具等待 ${ms} 毫秒后超时。`,
    ))));
    try {
      const work = appCall.run(scope, () => tool.execute(id, args, signal, update));
      // Forward parent cancellation to the App, but give it until the original deadline to report the outcome.
      return await waitFor(work, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      // Let immediate abort handlers report a definite outcome before taking the receipt snapshot.
      if (actions.size) await nextTurn();
      const unsent = ui('No external action was dispatched.', '没有发出对外操作。');
      const outcomes = [];
      for (const [actionId, tracked] of actions) {
        const action = this.store.actionById(actionId);
        if (!action) continue;
        if (action.status !== 'pending') {
          // The tool may still have been processing a private upstream result. Expose only its confirmed status.
          outcomes.push({ id: actionId, status: action.status });
          continue;
        }
        const sent = tracked.dispatched();
        const status = sent ? 'unknown' : 'failed';
        const note = sent ? ui('Outcome unknown. Verify before retrying.', '结果未知，请先核实再重试。') : unsent;
        const result = { message: `${error instanceof Error ? error.message : error} ${note}` };
        this.store.finishAction(actionId, status, result);
        tracked.settledByTimeout = true;
        outcomes.push({ id: actionId, status, result });
      }
      if (tool.readOnly) throw error;
      const message = controller.signal.reason.message;
      if (!outcomes.length) throw new ActionNotDispatchedError(`${message} ${unsent}`);
      const outcome = outcomes.find(item => item.status === 'unknown') ?? outcomes.at(-1)!;
      return {
        ...jsonResult({ message, outcome, reused: false, ...(outcomes.length > 1 ? { outcomes } : {}) }),
        details: { outcome: outcome.status },
      };
    } finally {
      timer.stop();
      // Background work may retain this async context beyond the lifetime of the tool.
      scope.actions = undefined;
    }
  }
  scoped(instance: string) { return new ToolRuntime(this.config, this.store, this.context, this.extensions, instance); }
  private name(name: string) { return this.namespace ? nativeToolName(this.namespace, name) : name; }
  private dispatch(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const result = this.extensions.nativeExecute(this.name(name), args, signal);
    if (!result) throw new ActionNotDispatchedError(`Unknown native interface: ${name}`);
    return result;
  }
  adapters() { return this.extensions.adapters(); }
  resolveMedia(value: unknown, actionName?: string): unknown { return this.extensions.resolveMedia(value, actionName ? this.name(actionName) : undefined); }
  resolveEventImage(args: { id: string; index?: number; url?: string }, loadUrl?: typeof fetchImage): ResolvedEventImage { return resolveEventImage(this.store, this.extensions, args, loadUrl); }
  resolveEventMedia(args: { id: string; index?: number }) { return resolveEventMedia(this.store, this.extensions, args); }
  decorate(tool: AgentTool): AgentTool {
    const decorated = this.extensions.decorate({ ...tool, name: this.name(tool.name) }, this);
    return { ...decorated, name: tool.name };
  }
  check(signal?: AbortSignal) {
    const thought = this.context();
    ensureCurrent(this.store, thought, signal);
    thought.checkTool?.();
  }
  allowed(name: string) { return this.extensions.nativeAllowed(this.name(name)); }
  hasAllowed(name: string) { return this.extensions.hasNativeAllowed(this.name(name)); }
  definition(name: string) {
    const definition = this.extensions.nativeDefinition(this.name(name));
    if (!definition) throw new Error(`Unknown native interface: ${name}`);
    return definition;
  }
  tool(
    name: string,
    description: string,
    parameters: TSchema,
    execute: (args: any, signal?: AbortSignal) => Promise<ToolResult> | ToolResult,
    options?: { executionMode?: 'sequential' | 'parallel' },
  ): AgentTool {
    return {
      name, label: name, description, parameters,
      executionMode: options?.executionMode ?? 'sequential',
      replay: 'never',
      execute: async (_callId, args, signal) => {
        this.check(signal);
        return await execute(args, signal) as AgentToolResult<any>;
      },
    };
  }
  jsonTool(
    name: string,
    description: string,
    parameters: TSchema,
    execute: (args: any, signal?: AbortSignal) => Promise<unknown> | unknown,
    options?: { executionMode?: 'sequential' | 'parallel' },
  ): AgentTool {
    return this.tool(name, description, parameters, async (args, signal) => jsonResult(await execute(args, signal)), options);
  }
  record(
    kind: string, result: unknown, origin?: 'self' | 'external', messageRefs?: { conversation: string; messageId: string }[],
    activity?: AppActivitySummary, activitySources: readonly string[] = [],
  ) {
    this.check();
    const thought = this.context();
    // Keep the original references even if a source disappears before graph traversal.
    const triggerSources = activity && thought.lifeOnly && !thought.reviewing
      ? [...new Set([...thought.triggers, ...activitySources])] : [];
    const event = this.store.receive({
      key: `tool:${crypto.randomUUID()}`, kind, at: Date.now(), text: JSON.stringify(result),
      payload: { result, ...(thought.lifeOnly && !thought.reviewing ? { lifeOnly: true } : {}),
        ...(origin ? { origin } : {}), ...(messageRefs?.length ? { messageRefs } : {}),
        ...(activity ? { activity: activitySummary(activity) } : {}),
        ...(triggerSources.length ? { triggerSources } : {}) },
    }, true)!;
    thought.sources.add(event.id);
    return { sourceId: event.id, result };
  }
  /** Register host-verified canonical `e:...` event IDs referenced by a `recordResult: false` query into active `thought.sources` (ADR-0003). */
  citeEventIds(instanceId: string, account: { readonly platform: string; readonly accountId: string } | undefined, value: unknown, explicit?: QuerySources): void {
    const context = this.context();
    const seen = new Set<object>();
    const ownsEvent = (event: EnvironmentEvent): boolean => (
      event.kind.startsWith(`app:${instanceId}:`)
      || (event.source?.instance === instanceId
        ? !account || (event.source.platform === account.platform && event.source.accountId === account.accountId)
        : Boolean(account && event.source?.platform === account.platform && event.source.accountId === account.accountId))
    );
    if (explicit) {
      for (const id of explicit.eventIds ?? []) {
        if (typeof id !== 'string' || !id.startsWith('e:')) continue;
        const event = this.store.eventForModel(id);
        if (event && ownsEvent(event)) context.sources.add(event.id);
      }
      for (const ref of explicit.sent ?? []) {
        if (!account || typeof ref.conversation !== 'string' || !ref.conversation || typeof ref.messageId !== 'string') continue;
        for (const sourceId of this.store.sentMessageSources(ref.messageId, account, ref.conversation)) {
          if (sourceId.startsWith('e:') ? this.store.eventForModel(sourceId) : sourceId.startsWith('m:') && this.store.memory(sourceId)) {
            context.sources.add(sourceId);
          }
        }
      }
      return;
    }
    // Older catalogs returned evidence directly inside their result objects.
    const visit = (node: unknown, depth: number, conversation?: string) => {
      if (depth > 8 || node === null || typeof node !== 'object' || seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) {
        for (const item of node) visit(item, depth + 1, conversation);
        return;
      }
      const record = node as Record<string, unknown>;
      const nextConversation = typeof record.conversation === 'string' && record.conversation
        ? record.conversation
        : conversation;
      if (
        account
        && record.direction === 'outgoing'
        && (typeof record.id === 'string' || typeof record.id === 'number')
      ) {
        for (const sourceId of this.store.sentMessageSources(record.id, account, nextConversation)) {
          if (sourceId.startsWith('e:') ? this.store.event(sourceId) : sourceId.startsWith('m:') ? this.store.memory(sourceId) : false) {
            context.sources.add(sourceId);
          }
        }
      }
      for (const [key, item] of Object.entries(record)) {
        if (key === 'event_id' && typeof item === 'string' && item.startsWith('e:')) {
          const event = this.store.event(item);
          if (event && ownsEvent(event)) context.sources.add(event.id);
        } else {
          visit(item, depth + 1, nextConversation);
        }
      }
    };
    visit(value, 0, undefined);
  }
  async query(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
    this.check(signal);
    if (!this.allowed(name)) throw new Error('The operator has not enabled this native interface.');
    const result = await this.dispatch(name, args, signal);
    this.check(signal);
    return result;
  }
  /** External actions use the same ledger and budget; a dispatched failure cannot be assumed safe to repeat. */
  async externalAction(name: string, args: Record<string, unknown>, dispatch: () => Promise<unknown>, signal?: AbortSignal) {
    this.check(signal);
    const message = this.extensions.messageAction?.(this.name(name), args);
    const attempt = this.store.beginAction(`${this.name(name)}:${crypto.randomUUID()}`, this.name(name), args, [...this.context().sources], [...this.context().triggers], this.config.limits.actionsPerHour, this.extensions.chatTarget?.(this.name(name), args), this.extensions.chatAction?.(this.name(name)), message, this.extensions.mediaFields?.(this.name(name)));
    if (attempt.fresh) {
      let dispatched = false;
      const finish = trackToolAction(this.store, attempt.action.id, () => dispatched);
      try { this.check(signal); dispatched = true; finish('success', await dispatch(), undefined, message); }
      // A callback that gave up before sending anything says so; whatever else it throws may follow a request that went out (ADR-0008).
      catch (error) { finish(dispatched && (error as { dispatched?: unknown } | null)?.dispatched !== false ? 'unknown' : 'failed', errorResult(error)); }
    }
    return { outcome: receipt(this.store.actionById(attempt.action.id)!), reused: !attempt.fresh };
  }
  /** Preparation may read through query; only dispatch can perform the recorded external action. */
  async action(name: string, args: Record<string, unknown>, perform: (dispatch: (name: string, args: Record<string, unknown>) => Promise<unknown>) => Promise<unknown>, signal?: AbortSignal, failure = errorResult, conversation?: string) {
    this.check(signal);
    const target = () => conversation ?? this.extensions.chatTarget?.(this.name(name), args);
    const message = this.extensions.messageAction?.(this.name(name), args);
    const attempt = this.store.beginAction(`${this.name(name)}:${crypto.randomUUID()}`, this.name(name), args, [...this.context().sources], [...this.context().triggers], this.config.limits.actionsPerHour, target(), this.extensions.chatAction?.(this.name(name)), message, this.extensions.mediaFields?.(this.name(name)));
    if (attempt.fresh) {
      let dispatched: string | undefined;
      const finish = trackToolAction(this.store, attempt.action.id, () => dispatched !== undefined);
      try {
        const result = await perform(async (action, parameters) => {
          this.check(signal);
          if (!this.allowed(action)) throw new Error('The operator has not enabled this native interface.');
          const uses = new Set<string>();
          const resolved = this.extensions.resolveMedia(parameters, this.name(action), uses) as Record<string, unknown>;
          linkMediaUses(this.store, attempt.action.id, uses);
          dispatched = this.definition(action).name;
          return this.dispatch(action, resolved, signal);
        });
        finish('success', result, target(), message);
      } catch (error) {
        finish(dispatched === undefined || definitelyFailed(error, dispatched) ? 'failed' : 'unknown', failure(error));
      }
    }
    return { outcome: receipt(this.store.actionById(attempt.action.id)!), reused: !attempt.fresh };
  }
}
