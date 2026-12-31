import { Type } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { conversationPolicyMode, type Config } from './config.js';
import { Store, entryTitle } from './store.js';
import { parsePersonRef } from './identity.js';
import type { PersonLinkProvenance } from './store/person-links.js';
import { memoryKinds, type EnvironmentEvent, type Memory } from './domain.js';
import { actionSummary, developmentBudgets, parseRuntimeMessage, runtimeEvidence } from './runtime-context.js';
import { readRedactionSecrets, type RedactionSecrets } from './credentials.js';
import { redactActionRecord } from './store/conversations.js';
import { ChatRecord } from './record.js';
import { MAX_RECALL_IDS, recallPage } from './deliberate-recall.js';
import { recalledEntries } from './recall-presentation.js';
import type { SemanticRecall } from './recall.js';
import { AppHost, type PluginTool } from './app-host.js';
import { ensureCurrent, jsonResult, kindModality, stillLabel, ToolRuntime, watchEventMedia, watchedLabel, watchVideoStills, type ThoughtContext } from './tool-runtime.js';
import { mediaCarriage } from './model-config.js';
import type { Api, Model } from '@earendil-works/pi-ai';
import { validatedMemoryTool } from './memory-tool.js';
import { loadsToolsOnDemand, type ModelOwner } from './model.js';
import { RUNTIME_FRAMES } from './prompts/runtime-frames.js';
import { findTools } from './tool-discovery.js';
export { ensureCurrent, type ThoughtContext } from './tool-runtime.js';

const string = (description: string, maxLength = 6000) => Type.String({ description, minLength: 1, maxLength });
export const FIND_TOOLS = 'find_tools';
export interface ToolSet {
  /** Every enabled tool: what the digital life may do. */
  current(): AgentTool[];
  /** What a model call declares. Where a tool can be declared mid-conversation, the deferred tools not yet loaded are left out (ADR-0023); elsewhere this is current(). */
  declared(): AgentTool[];
  /** The deferred tools, loaded or not, as the instructions list them. Empty where nothing is deferred. */
  deferred(): { name: string; summary: string }[];
  readonly loading: {
    /** Whether seldom-used tools wait to be asked for. */
    readonly enabled: boolean;
    /** Take what a working context declares as what is loaded: nothing for a new one, its declared tools for a restored one. */
    restore(declared: Iterable<string>): void;
    /** Load one deferred tool; false when it is not one or is loaded already. */
    add(name: string): boolean;
    /** Space for new declarations and the lookup result in this brain's next request. */
    setBudget(remaining: () => number): void;
  };
  /** The same tools narrowed to those a filter keeps, loading on their own for the model that will use them. */
  only(keep: (tool: AgentTool) => boolean, owner: ModelOwner): ToolSet;
  /** Name the model the thinking process holding these tools uses, so that media it cannot take is not fetched for it (ADR-0029). */
  perceiveWith(model: Pick<Model<Api>, 'api' | 'input'>): void;
  readonly plugins: AppHost;
}
/** A review reads what happened and keeps what it learns, and schedules a commitment it finds still owed; it sends nothing, and activity and life plans stay with the conversations (ADR-0012). */
const reviewTools = new Set(['read_chat_record', 'read_context', 'read_event', 'view_event_image', 'view_event_media', 'recall', 'inspect_actions', 'remember', 'retire_memory', 'schedule_activity', FIND_TOOLS]);
/**
 * Calls that only look something up: they change nothing and reach no one. A thought that called nothing else leaves
 * none of them behind when it ends (ADR-0024). Read-only native operations count, and the plugin tools a review may use.
 */
const lookupTools = new Set(['read_chat_record', 'read_context', 'read_event', 'view_event_image', 'view_event_media', 'recall', 'inspect_actions', FIND_TOOLS]);
export function isLookup(tools: ToolSet, name: string): boolean { return lookupTools.has(name) || tools.plugins.reviewAllowed(name) || tools.plugins.readOnlyNative(name); }
export function forReview(tools: ToolSet): ToolSet {
  return tools.only(tool => reviewTools.has(tool.name) || tools.plugins.reviewAllowed(tool.name), 'review');
}

function recallSubjects(store: Store, subjects: string[]): string[] {
  const expanded = new Set<string>();
  for (const subject of subjects) {
    const ref = subject.startsWith('person:') ? subject.slice('person:'.length) : subject;
    if (!expanded.has(ref) && parsePersonRef(ref)) {
      for (const linked of store.linkedPersons(ref)) expanded.add(linked);
    }
    expanded.add(subject);
  }
  return [...expanded];
}

export function createTools(config: Config, store: Store, context: () => ThoughtContext, recall?: SemanticRecall, plugins: AppHost = new AppHost([]), redaction: RedactionSecrets = []): ToolSet {
  /** What bounds her own writes; operator corrections pass none. */
  const limits = { ...config.development, experienceChars: config.memory.experienceChars };
  const allowFiction = config.life.allowFiction;
  const rememberFictionGuidance = allowFiction
    ? 'Use experience for an episode and note for a diary entry. Set fictional: true for fictional daily life.'
    : 'Use note for personal diary entries and notes.';
  const rememberParams = Type.Object({
    kind: Type.Union(memoryKinds.map(x => Type.Literal(x))),
    title: Type.Optional(string('Short search title. Defaults to the opening words.', 200)),
    description: Type.Optional(string('30–80 char recall cue with names, aliases, abbreviations, topics and when to recall', 240)),
    content: string('Evidence-backed text without source IDs or #xxxxxxxx references.', 12000),
    importance: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: '5 when left out' })),
    sources: Type.Optional(Type.Array(string('Event ID (e:… or #xxxxxxxx) or current memory ID (m:…). Defaults to messages in view. Required in review.', 100), { maxItems: 50 })),
    subjects: Type.Optional(Type.Array(Type.String(), { maxItems: 20 })),
    supersedes: Type.Optional(string('ID of the previous memory being updated', 100)),
    confirms: Type.Optional(string('Current memory ID in sources independently confirmed by a new event in sources', 100)),
    standing: Type.Optional(Type.Boolean({ description: 'An impression recording an ongoing boundary or standing request' })),
    scope: Type.Optional(string('global, conversation:<canonical conversation reference>, or person:<canonical person reference>.', 1024)),
    ...(allowFiction ? { fictional: Type.Optional(Type.Boolean({ description: 'The content includes fictional daily life' })) } : {}),
  });
  const updatePursuitParams = allowFiction
    ? Type.Object({
      id: Type.Optional(string('ID of the pursuit to update', 100)),
      title: string('What you are pursuing', 200),
      progress: string('Where it stands now', 1000),
      fictional: Type.Boolean({ description: 'It belongs to fictional daily life' }),
    })
    : Type.Object({
      id: Type.Optional(string('ID of the pursuit to update', 100)),
      title: string('What you are pursuing', 200),
      progress: string('Where it stands now', 1000),
    });
  const runtime = new ToolRuntime(config, store, context, plugins);
  const tool = runtime.jsonTool.bind(runtime);
  const actorRef = Type.String({ minLength: 1, maxLength: 1024 });
  const personLinkParams = Type.Object({
    refA: actorRef, refB: actorRef,
    reason: Type.String({ minLength: 1, maxLength: 240 }),
    sources: Type.Optional(Type.Array(string('Event or memory ID. Defaults to triggers.', 100), { maxItems: 50 })),
  });
  function provenance(args: { reason: string; sources?: string[] }): PersonLinkProvenance {
    const reason = args.reason.trim();
    if (!reason || [...reason].length > 240) throw new Error('Give a reason of 1–240 characters.');
    const { sources, problems } = store.inspectMemoryWrite({ sources: args.sources?.length ? args.sources : [...context().triggers] });
    if (problems.length) throw new Error(problems.join('\n'));
    // The reason can quote a private memory outside the supplied sources. Keep only validated IDs.
    return { via: 'agent', sourceIds: sources };
  }
  /** The model the thinking process holding these tools uses; unnamed, media is fetched whatever it takes. */
  let perceiver: Pick<Model<Api>, 'api' | 'input'> | undefined;
  const withPlugins = plugins.bind(runtime);
  const builtins: AgentTool[] = [
    {
      name: 'view_event_image', label: 'view_event_image', description: 'View an image by event ID or #xxxxxxxx. Omit index for a single image or drawing. For several images, choose an index starting at 0. For a feed post or webpage in a tool result, use url instead of index with an image URL present in the event.',
      parameters: Type.Object({ id: string('Event ID', 100), index: Type.Optional(Type.Integer({ minimum: 0 })), url: Type.Optional(string('Image URL as it appears in the event', 2000)) }), replay: 'never', executionMode: 'sequential',
      execute: async (_callId, args: any, signal) => {
        ensureCurrent(store, context(), signal);
        const resolved = runtime.resolveEventImage(args);
        const picture = await resolved.load(signal);
        ensureCurrent(store, context(), signal);
        context().sources.add(resolved.event.id);
        resolved.onShown?.();
        return { content: [{ type: 'text', text: resolved.label }, { type: 'image', data: picture.data.toString('base64'), mimeType: picture.mimeType }], details: {} };
      },
    },
    // Declared whatever the model takes: the tools a working context declares are part of its identity, and a model that takes none reads a line saying so (ADR-0029).
    runtime.tool('view_event_media', 'Listen to a voice message or an audio file, watch a video, or read a PDF document, in an original event. index counts the voice, audio, video, and documents in that event from 0, as an observation numbers them ([voice 0], [video 0], [file paper.pdf, document 0]); a tool result that found a video says which. You hear, see, and read it yourself; what you cannot take comes back as a line saying so, and if you take no video you are shown stills of it instead, without motion or sound. A video too long or large to take at once is watched in parts: each part says where it ends, and from continues there.',
      Type.Object({ id: string('Event ID', 100), index: Type.Optional(Type.Integer({ minimum: 0, description: 'Which one in the event; 0 if omitted' })), from: Type.Optional(Type.Integer({ minimum: 0, description: 'For a video: the second to start watching from; 0 if omitted' })) }), async (args, signal) => {
        const { event, index, source } = runtime.resolveEventMedia(args);
        const modality = kindModality(source.kind);
        // Nothing is fetched for a model that cannot take it: audio and documents are refused, and a video is shown as stills.
        if (perceiver && !mediaCarriage(perceiver, modality)) {
          if (modality !== 'video') throw new Error(`The model you are thinking with takes no ${modality === 'pdf' ? 'documents' : 'audio'}, so this ${source.kind} was not fetched.`);
          const { stills, part, every } = await watchVideoStills(config.limits, source, { from: args.from ?? 0, ...(signal ? { signal } : {}) });
          ensureCurrent(store, context(), signal);
          context().sources.add(event.id);
          const note = `shown as ${stills.length} ${stills.length === 1 ? 'still' : `stills, one every ${Math.round(every)}s,`} without motion or sound, as the model you are thinking with takes no video`;
          return { content: [{ type: 'text', text: watchedLabel(source, index, event.id, part, note) }, ...stills.flatMap(still => [
            { type: 'text' as const, text: stillLabel(still.at, index, event.id) }, { type: 'image' as const, data: still.data.toString('base64'), mimeType: 'image/jpeg' },
          ])], details: {} };
        }
        const { media, part } = await watchEventMedia(config.limits, source, { from: args.from ?? 0, ...(signal ? { signal } : {}) });
        ensureCurrent(store, context(), signal);
        context().sources.add(event.id);
        return { content: [{ type: 'text', text: watchedLabel(source, index, event.id, part) }, media], details: {} };
      }),
    tool('inspect_actions', 'View recent action outcomes; specify an id to read the full record in chunks.', Type.Object({ id: Type.Optional(string('Action ID', 100)), offset: Type.Optional(Type.Integer({ minimum: 0 })) }), args => {
      const secrets = readRedactionSecrets(redaction);
      if (args.id) {
        const action = store.actionById(args.id); if (!action) throw new Error('Action does not exist.');
        const safeAction = redactActionRecord(action, secrets);
        const text = JSON.stringify(safeAction); const offset = args.offset ?? 0;
        if (offset < text.length) for (const source of action.sources) context().sources.add(source);
        return { id: action.id, text: text.slice(offset, offset + 8000), nextOffset: offset + 8000 < text.length ? offset + 8000 : null };
      }
      return store.actions().map(action => {
        for (const source of action.sources) context().sources.add(source);
        return actionSummary(action, 500, secrets);
      });
    }, { executionMode: 'parallel' }),
    tool('read_context', 'Read original working exchanges from before compaction or pruning in chunks.', Type.Object({ id: string('Working record ID starting with ctx:', 100), offset: Type.Optional(Type.Integer({ minimum: 0 })) }), args => {
      const record = store.contextRecord(args.id); if (!record) throw new Error('The working record does not exist, has expired, or has been deleted.');
      const text = JSON.stringify(record.message); const offset = args.offset ?? 0;
      if (offset < text.length) {
        const sources = context().sources;
        const data = parseRuntimeMessage(record.message);
        const archivedRecall = record.message.role === 'toolResult' && record.message.toolName === 'recall' ? record.message : undefined;
        if (data || archivedRecall) {
          // A background snapshot can be archived by a different thought. Locate each
          // displayed entry in the serialized user message (its content is itself JSON).
          for (const item of data ? runtimeEvidence(data, 'archive') : recalledEntries(archivedRecall!)) {
            const encoded = JSON.stringify(JSON.stringify(item)).slice(1, -1);
            const start = text.indexOf(encoded, Math.max(0, offset + 1 - encoded.length));
            if (start < 0 || start >= offset + 8000) continue;
            if (item.id.startsWith('a:')) {
              for (const source of store.actionById(item.id)?.sources ?? []) sources.add(source);
            } else sources.add(item.id);
          }
        } else if (record.message.role === 'observation') {
          for (const id of record.message.eventIds) sources.add(id);
          for (const id of record.message.recordEventIds ?? []) sources.add(id);
          for (const id of record.message.recordActionSources ?? []) sources.add(id);
        } else if (('seedEventIds' in record.message && Array.isArray(record.message.seedEventIds)) || ('seedActionIds' in record.message && Array.isArray(record.message.seedActionIds))) {
          if ('seedEventIds' in record.message && Array.isArray(record.message.seedEventIds)) {
            for (const id of record.message.seedEventIds) if (typeof id === 'string') sources.add(id);
          }
          if ('seedActionIds' in record.message && Array.isArray(record.message.seedActionIds)) {
            for (const id of record.message.seedActionIds) {
              if (typeof id !== 'string') continue;
              for (const source of store.actionById(id)?.sources ?? []) sources.add(source);
            }
          }
        } else if ('summarySources' in record.message && Array.isArray(record.message.summarySources)) {
          for (const source of record.sources) sources.add(source);
          for (const id of record.message.summarySources) if (typeof id === 'string') sources.add(id);
        } else {
          for (const source of record.sources) sources.add(source);
        }
      }
      return { id: record.id, text: text.slice(offset, offset + 8000), nextOffset: offset + 8000 < text.length ? offset + 8000 : null };
    }, { executionMode: 'parallel' }),
    tool('read_event', 'Read the original event in chunks by event ID or #xxxxxxxx, including its message_id when available.', Type.Object({ id: string('Event source ID', 100), offset: Type.Optional(Type.Integer({ minimum: 0 })) }), args => {
      const event = store.eventForModel(args.id); if (!event) throw new Error('The experience does not exist or has been deleted.');
      const text = JSON.stringify(event); const offset = args.offset ?? 0;
      if (offset < text.length) context().sources.add(event.id);
      const messageId = offset === 0 && event.kind === 'message' && event.source?.messageId;
      return { id: event.id, ...(messageId ? { message_id: messageId } : {}), text: text.slice(offset, offset + 8000), nextOffset: offset + 8000 < text.length ? offset + 8000 : null };
    }, { executionMode: 'parallel' }),
    tool('link_person', 'Link two observed <platform>:user:<id> actors as one person.', personLinkParams, args => {
      const result = store.linkPersons(args.refA, args.refB, provenance(args));
      if (result.created) context().onPersonLinksChanged?.(false);
      return result;
    }),
    tool('unlink_person', 'Remove a direct link. stillLinked indicates another path.', personLinkParams, args => {
      const result = store.unlinkPersons(args.refA, args.refB, provenance(args));
      if (result.removed) context().onPersonLinksChanged?.(!result.stillLinked);
      return result;
    }),
    runtime.tool('recall', `Search memories${recall ? ' by meaning and by exact words such as names, handles, or account IDs' : ''}. Priority: id and ids (up to ${MAX_RECALL_IDS} distinct), scope, query. Person scopes and subjects include linked accounts. Retry remainingIds in smaller batches. Continue by id with offset set to nextOffset.`, Type.Object({
      query: Type.Optional(Type.String({ maxLength: 500 })),
      id: Type.Optional(string('ID of one memory to read in full', 100)),
      ids: Type.Optional(Type.Array(string('Memory ID to read in full', 100), { minItems: 1, maxItems: MAX_RECALL_IDS, description: 'Read several memories in one call' })),
      offset: Type.Optional(Type.Integer({ minimum: 0, description: 'Unicode code point position for a single memory, as given by nextOffset' })),
      scope: Type.Optional(string('person:<canonical person ref>, conversation:<canonical conversation ref>, or global', 1024)),
      subjects: Type.Optional(Type.Array(Type.String())),
      historical: Type.Optional(Type.Boolean({ description: 'Include earlier versions' })),
    }), async (args, signal) => {
      const requestedIds = [...new Set<string>([...(args.id ? [args.id] : []), ...(args.ids ?? [])])];
      if (requestedIds.length > MAX_RECALL_IDS) throw new Error(`Read at most ${MAX_RECALL_IDS} distinct memory IDs per call, including id. Split the rest into smaller batches.`);
      if (args.offset !== undefined && requestedIds.length !== 1) throw new Error('Continue one memory by id and offset.');
      const byId = requestedIds.length > 0;
      const foundById = byId
        ? requestedIds.map(id => store.memory(id)).filter((memory): memory is NonNullable<typeof memory> => memory !== undefined)
        : undefined;
      if (byId && !foundById!.length) {
        throw new Error(requestedIds.length === 1 ? 'That memory does not exist.' : 'None of those memories exist.');
      }
      if (!byId && !args.scope && !args.query?.trim()) throw new Error('Give a query to search for, an id to read, or a scope to read.');
      let unindexedHistoricalCount = 0;
      let historicalProgressed = false;
      let memories: (Memory & { matchedLine?: string })[];
      if (byId) {
        memories = foundById!;
      } else if (args.scope) {
        const scopes = args.scope.startsWith('person:') ? store.linkedPersons(args.scope).map(ref => `person:${ref}`) : [args.scope];
        memories = store.development(scopes);
      } else {
        const subjects = recallSubjects(store, args.subjects ?? []);
        if (recall) {
          const searchResult = await recall.searchWithStatus(args.query, config.memory.recallLimit, subjects, args.historical ?? false, signal);
          memories = searchResult.hits;
          unindexedHistoricalCount = searchResult.unindexedHistoricalCount;
          historicalProgressed = searchResult.historicalProgressed;
        } else {
          memories = store.search(args.query, config.memory.recallLimit, subjects, args.historical ?? false);
        }
      }
      ensureCurrent(store, context(), signal);
      const thought = context();
      // Conversation search/scope lookups omit raw source UUID arrays to avoid context bloat; recall({ id / ids }) returns full provenance.
      const entries = memories.map(memory => {
        const { formedAt, stabilityDays, lastReinforcedAt, strengthScale, ...entry } = memory;
        const status = memory.active ? {} : { historical: true };
        if (byId || thought.reviewing) return { ...entry, ...status };
        const { sources, description: _description, ...rest } = entry;
        return {
          ...rest, ...status,
          ...(sources.length ? { sourceCount: sources.length } : {}),
        };
      });
      const result = recallPage(entries, thought.recallBudget ?? Infinity, args.offset);
      if (thought.recallBudget === undefined) {
        // A direct caller receives this result now. Pi waits for the decision that actually sees it.
        for (const memory of memories) {
          thought.sources.add(memory.id);
          (thought.deliberateReads ??= new Set()).add(memory.id);
        }
        store.noteRecalled('deliberate', memories.map(memory => ({ id: memory.id })), thought.reviewing ? { reviewing: true } : {});
      }
      if (unindexedHistoricalCount > 0) {
        const payload = {
          ...(Array.isArray(result) ? { memories: result } : result),
          historicalIndexIncomplete: true,
          unindexedHistoricalCount,
          note: `Historical semantic index is still catching up (${unindexedHistoricalCount} older ${unindexedHistoricalCount === 1 ? 'memory' : 'memories'} not yet indexed for the current embedding model); repeat this historical search to continue indexing further back.`,
        };
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
          details: historicalProgressed ? { repeatable: true } : {},
        };
      }
      return jsonResult(result);
    }, { executionMode: 'parallel' }),
    validatedMemoryTool(Object.assign(tool('remember', `Save kind and content or revise one entry via supersedes. Cite event IDs (e:… or #xxxxxxxx) or current memory IDs (m:…) in sources. For an action receipt (a:…), cite the evidence behind it. Limits in Unicode characters: experience ${config.memory.experienceChars}. Each habit, practice or impression says one thing in at most ${config.development.entryChars} characters, ${config.development.scopeChars} total per kind and scope excluding the replaced entry. Up to ${config.development.personChars} characters of relevant impressions load in full. ${rememberFictionGuidance} See find_tools for details.`, rememberParams, args => {
      const input = { ...args };
      // What it wrote is in the call; what the revision reached is all the result adds.
      const reach = input.supersedes ? store.revisionReach(input.supersedes) : undefined;
      // Kept as it is said, a memory rests on what the thought is looking at: of those events, the ones from the person or chat it is about, or all of them (ADR-0028).
      const defaulted: string[] = [];
      // A review has only its own prompt in front of it, and left without sources it would be told its memory rests on nothing of anyone's, which says nothing of what to do.
      if (!input.sources?.length && context().reviewing && input.fictional !== true) throw new Error('A memory review has no message in front of it to rest this on. Give in sources the events from the record that show it; for a revision, the events that show the change. Nothing was saved.');
      if (!input.sources?.length && !context().reviewing) {
        const inView = [...context().triggers].map(eventId => store.event(eventId)).filter((event): event is EnvironmentEvent => event !== undefined);
        const scope = typeof input.scope === 'string' ? input.scope : '';
        const about = inView.filter(event => scope.startsWith('person:') ? event.source?.actor === scope.slice('person:'.length) : scope.startsWith('conversation:') ? event.source?.conversation === scope.slice('conversation:'.length) : true);
        input.sources = (about.length ? about : inView).map(event => event.id); defaulted.push('sources');
      }
      if (!input.sources) input.sources = [];
      if (typeof input.title !== 'string' || !input.title.trim()) { input.title = entryTitle(String(input.content ?? '')); defaulted.push('title'); }
      if (input.importance === undefined || input.importance === null) { input.importance = 5; defaulted.push('importance'); }
      // Going back over an old memory changes how it is kept more often than what it says: what rested on it stays, and the conversations are not woken for it (ADR-0027).
      const revisiting = context().revisiting === true;
      const thought = context();
      if (input.confirms && (!input.confirms.startsWith('m:') || !input.sources.includes(input.confirms) || input.supersedes === input.confirms)) {
        throw new Error('Use confirms only for an existing memory cited in sources alongside the new supporting event.');
      }
      const memory = store.writeMemory(input, config.life.allowFiction, limits, revisiting, {
        deliberate: thought.reviewing ? undefined : thought.deliberateReads,
        observed: thought.evidenceAtDecision ?? thought.triggers,
        reinforced: thought.reinforced ??= new Set(), confirms: input.confirms,
      });
      // What a review writes while going back over memories has just been checked against the record.
      if (revisiting) store.markRevisited([memory.id]);
      // Where each memory was written, and how much of it was left to defaults, shows whether things are kept as they are said.
      store.log('remembered', { id: memory.id, kind: memory.kind, where: context().reviewing ? 'review' : 'conversation', ...(defaulted.length ? { defaulted } : {}) });
      // A review cannot revise what is under way, so the conversations hear of what cites the old version, all at once when the review ends.
      const handedOn = context().reviewing && !revisiting && reach?.cites.length;
      if (handedOn) (context().handedOn ??= []).push({ memory, reach });
      // Count after the write, including any dependents withdrawn by a revision in this batch.
      const budget = memory.scope && developmentBudgets(store.development([memory.scope]), limits).find(item => item.kind === memory.kind);
      return { id: memory.id, kind: memory.kind, ...(memory.scope ? { scope: memory.scope } : {}), ...(budget ? { remainingChars: budget.remaining } : {}), ...(memory.supersedes ? { supersedes: memory.supersedes } : {}), ...(memory.fictional ? { fictional: true } : {}), ...(reach?.withdrawn.length ? revisiting ? { stillRestingOnOldVersion: reach.withdrawn } : { withdrawn: reach.withdrawn } : {}), ...(reach?.cites.length ? { cites: reach.cites } : {}), ...(handedOn ? { citesHandedOn: 'Your conversations hear of these when this review ends and revise or finish them; a review cannot.' } : {}) };
    }), {
      documentation: () => ({
        kinds: {
          experience: `Single episode with its event IDs in sources (≤${config.memory.experienceChars} chars).`,
          understanding: 'Synthesized non-development takeaway backed by sources.',
          note: 'Short personal diary entry or reflection kept in memory (use workspace files for long structured notes/drafts).',
          habit: `Personal way of acting or expressing yourself (≤${config.development.entryChars} chars; global unless clearly group-specific).`,
          practice: `Lasting peer norm or shared slang/joke in a group (≤${config.development.entryChars} chars).`,
          impression: `One lasting fact, trait, nickname, preference, request, or dynamic about one person (scope person:<platform>:user:<id>; ≤${config.development.entryChars} chars; up to ${config.development.personChars} chars load in full).`,
        },
        sourceHygiene: 'Copy source IDs verbatim into sources (#xxxxxxxx refs from read_chat_record are valid without expansion). Never place source IDs or #xxxxxxxx inside content.',
        revisions: 'Use supersedes to update one entry while leaving sibling entries intact. The result lists withdrawn dependents and active plans/pursuits/activities that cite the replaced version.',
      }),
    }), store, limits, allowFiction),
    tool('retire_memory', 'Retire any current memory from everyday use while keeping its history and sources.', Type.Object({ id: string('Memory ID', 100) }), args => {
      const memory = store.retireMemory(args.id);
      return { id: memory.id, kind: memory.kind, active: false, retired: true };
    }),
    {
      name: 'read_chat_record', label: 'read_chat_record',
      description: "Read the complete record of a group or private chat in time order: everyone's messages, your own, reactions, and recalls, as they happened. Without from, it starts where your last review stopped; only a review's reading moves that point forward. from reads forward from any time. query or person instead returns the latest items containing a phrase or written by one person. Results are folded out of working context when the thought ends; read again whenever needed. It looks back over what happened; new messages come to you as observations by themselves, so it is not a way to watch for them.",
      parameters: Type.Object({ conversation: string('Conversation reference from an event; platform:account:group|private|channel|thread:id. ', 1024), from: Type.Optional(string('ISO time with timezone to read forward from', 100)), query: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })), person: Type.Optional(Type.String({ description: 'Use self for your own actions, or a canonical person reference from an event', maxLength: 1024 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })) }),
      replay: 'never', executionMode: 'sequential',
      execute: async (_callId, args: any, signal) => {
        ensureCurrent(store, context(), signal);
        const record = new ChatRecord(store, args.conversation, await plugins.emojiNames(undefined, signal), undefined, action => plugins.actionCaption(action), plugins.recordFormatters(), config.timeZone);
        ensureCurrent(store, context(), signal);
        const sources = context().sources;
        const evidence = { events: new Set<string>(), actionSources: sources };
        const result = (text: string) => {
          for (const id of evidence.events) sources.add(id);
          return { content: [{ type: 'text' as const, text }], details: { recordEventIds: [...evidence.events] } };
        };
        const limit = args.limit ?? config.development.recordLines;
        if (args.query || args.person) return result(record.matches(limit, { query: args.query, person: args.person }, evidence));
        if (args.from && (!/(Z|[+-]\d{2}:\d{2})$/.test(args.from) || !Number.isFinite(Date.parse(args.from)))) throw new Error('from must be an ISO time with a timezone.');
        // Multiple pages in one batch share a provisional cursor. Persist only after a decision sees them.
        const pending = context().reviewMarks;
        const mark = pending?.get(args.conversation) ?? store.reviewMark(args.conversation);
        const from = args.from ? Date.parse(args.from) : mark;
        const page = record.page(from, limit, evidence);
        // Only a review moves the review point, a jump ahead included, since skipping is its choice; a conversation looking back would make it skip lines unread (ADR-0012).
        if (page.through !== undefined && context().reviewing) {
          if (pending) pending.set(args.conversation, Math.max(mark, page.through));
          else store.markReviewed(args.conversation, page.through);
        }
        // Reading on past the end would only wait for what comes anyway, which is how a conversation falls into polling.
        const caughtUp = page.next === undefined && !context().reviewing;
        return result(caughtUp ? `${page.text}\n${RUNTIME_FRAMES.caughtUpChatRecordNote}` : page.text);
      },
    },
    runtime.tool('set_activity', 'Change or clear the current activity when it actually changes.', Type.Object({ activity: Type.String({ maxLength: 2000 }) }), args => {
      const current = store.settings();
      if (args.activity.trim() === current.activity.trim()) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ ...current, unchanged: true, note: 'Current activity is already set to this; end your thought without a tool call if nothing else to do.' }) }],
          details: { noop: true },
        };
      }
      store.setActivity(args.activity, [...context().sources]);
      return jsonResult(store.settings());
    }),
    tool('schedule_activity', 'Schedule a life activity or an accepted social commitment.', Type.Object({
      title: string('Activity and associated people or groups', 1000),
      kind: Type.Union([Type.Literal('life'), Type.Literal('commitment')]),
      at: string('ISO time with timezone, for example 2026-10-28T09:00:00+08:00', 100),
      rest: Type.Optional(Type.Boolean({ description: 'Rest until this activity. Free-time wakes pause. A direct address or watch match can wake you for a conversation.' })),
      watch: Type.Optional(Type.Object({
        people: Type.Optional(Type.Array(string('Canonical person reference (format <platform>:user:<id>)', 256), { maxItems: 10 })),
        conversations: Type.Optional(Type.Array(string('Canonical conversation reference (format <platform>:<account>:<type>:<id>)', 512), { maxItems: 10 })),
        keywords: Type.Optional(Type.Array(string('Case-insensitive keyword or phrase to wake early for', 60), { maxItems: 10 })),
      }, { description: 'Optional conditional wake rules while rest=true: wake early when an incoming non-own event matches any listed person, conversation, or keyword' })),
    }), args => {
      const dueAt = Date.parse(args.at);
      if (!/(Z|[+-]\d{2}:\d{2})$/.test(args.at)) throw new Error('The time must include a timezone.');
      if (context().reviewing && (args.kind !== 'commitment' || args.rest || args.watch !== undefined)) throw new Error('A review schedules only commitments it finds still owed; life plans and rest belong to your conversations.');
      if (args.kind === 'life' && !store.settings().lifeEnabled) throw new Error('Life mode is disabled; life activities cannot be started.');
      if (args.watch !== undefined && !args.rest) throw new Error('watch may only be set when rest is true.');
      if (dueAt < Date.now() + config.life.minWakeMs) throw new Error('The wake interval is too short; adjust the plan.');
      return store.schedule(args.title, args.kind, dueAt, [...context().sources], args.rest, args.watch);
    }),
    tool('resume_rest', 'Return to rest across all chats, keeping your scheduled wake and watch cues. You can send a final message in the same batch.', Type.Object({}), () => {
      store.resumeRest(context().sources);
      return { resting: true };
    }),
    tool('finish_activity', 'End a commitment or life plan: use status="done" when finished or "cancelled" when cancelled. "completed" is accepted as an alias of "done".', Type.Object({ id: string('Activity ID', 100), status: Type.Union([Type.Literal('done'), Type.Literal('cancelled'), Type.Literal('completed')]) }), args => { store.finishWake(args.id, args.status === 'completed' ? 'done' : args.status); return store.wakes(); }),
    runtime.tool('update_pursuit', "Start something you pursue over days, such as a song you are learning, a series you follow, or a hobby project, or record where one stands now. Without id it starts a pursuit; with id it replaces that pursuit's progress. Setbacks and stalls are progress too. Only call it when starting a pursuit or when its progress actually changes.", updatePursuitParams, args => {
      if (!store.settings().lifeEnabled) throw new Error('Life mode is disabled; pursuits cannot be started or advanced.');
      const fictional = Boolean(args.fictional);
      if (args.id) {
        const existing = store.pursuits().find(item => item.id === args.id);
        if (existing && existing.title.trim() === args.title.trim() && existing.progress.trim() === args.progress.trim() && (existing.fictional || !fictional)) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ ...existing, unchanged: true, note: 'This pursuit already has the same title and progress; no update needed.' }) }],
            details: { noop: true },
          };
        }
      }
      return jsonResult(store.updatePursuit({ ...args, fictional }, [...context().sources], config.life.allowFiction));
    }),
    tool('finish_pursuit', 'End a pursuit: done when it is finished, dropped when you have given it up.', Type.Object({ id: string('Pursuit ID', 100), status: Type.Union([Type.Literal('done'), Type.Literal('dropped')]) }), args => { store.finishPursuit(args.id, args.status); return store.pursuits(); }),
  ];
  return view(() => true, 'main');

  /** Block outgoing social actions targeting conversations configured as observe-only (ADR-0030). */
  function enforcePolicy(item: AgentTool): AgentTool {
    if (lookupTools.has(item.name) || plugins.reviewAllowed(item.name) || plugins.readOnlyNative(item.name)) return item;
    return {
      ...item,
      execute: async (callId, args, signal, onUpdate) => {
        const target = plugins.chatTarget(item.name, args);
        if (target && conversationPolicyMode(config.policies, target) === 'observe-only') {
          throw new Error(RUNTIME_FRAMES.observeOnlyPolicyError(target));
        }
        return item.execute(callId, args, signal, onUpdate);
      },
    };
  }

  /** One thinking process's hold on the tools: what it may use, and which of the deferred ones it has loaded. */
  function view(visible: (tool: AgentTool) => boolean, owner: ModelOwner): ToolSet {
    const enabled = loadsToolsOnDemand(config, owner);
    const loaded = new Set<string>();
    let remaining = () => Infinity;
    const all = () => withPlugins(builtins, [finder]).filter(visible).map(enforcePolicy);
    /** The instructions name each activity's tools, and a model calls a tool it has been told of by name without asking for it first, so those are never deferred. */
    const deferrable = (tools: AgentTool[]) => {
      if (!enabled) return new Set<string>();
      const named = new Set(plugins.activities().flatMap(activity => activity.tools));
      return new Set(tools.filter(tool => (tool as PluginTool).defer && !named.has(tool.name)).map(tool => tool.name));
    };
    const add = (name: string) => enabled && !loaded.has(name) && deferrable(all()).has(name) && !!loaded.add(name);
    const finder = runtime.tool(FIND_TOOLS, enabled
      ? 'Load tools on demand and read documentation. List names in priority order. Loaded tools are callable next step. Deferred tools did not fit. For longer documentation, ask for one name with documentationOffset.'
      : 'Read a tool\'s detailed documentation by name: results, examples, and constraints. Every tool is already callable.',
    Type.Object({
      names: Type.Array(string('Tool name', 100), { minItems: 1, maxItems: 8 }),
      documentationOffset: Type.Optional(Type.Integer({ minimum: 0, description: 'Read documentation for one name without loading it. Start at 0 and follow nextOffset.' })),
    }), args => {
      const tools = all();
      return findTools(args, tools, deferrable(tools), loaded, remaining());
    });
    return {
      plugins, current: all,
      declared: () => { const tools = all(); const waiting = deferrable(tools); return tools.filter(item => !waiting.has(item.name) || loaded.has(item.name)); },
      deferred: () => { const tools = all(); const waiting = deferrable(tools); return tools.filter(item => waiting.has(item.name)).map(item => ({ name: item.name, summary: item.description.split('\n', 1)[0]!.replace(/^\[[^\]]+\]\s+/, '').slice(0, 120) })); },
      loading: {
        enabled, add,
        setBudget: read => { remaining = read; },
        restore: declared => { const waiting = deferrable(all()); loaded.clear(); for (const name of declared) if (waiting.has(name)) loaded.add(name); },
      },
      only: (keep, reviewer) => view(item => visible(item) && keep(item), reviewer),
      perceiveWith: model => { perceiver = model; },
    };
  }
}
