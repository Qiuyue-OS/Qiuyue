import { loadPromptTemplate, parsePromptSections, renderPromptTemplate } from './registry.js';

/** Centralized runtime framing templates and short LLM-facing messages. */
export const RUNTIME_FRAMES = {
  lastThoughtStep: 'This is the last step in this thought. If you want to reply, use a chat tool to send it now.',
  openingLifeWakes: {
    firstStart: 'Consider what you want to do and schedule your next activity; you may also rest.',
    switchedOn: 'Plan your own life according to your current persona and interests.',
  },
  freeTimeWake: (minutes: number | undefined) =>
    `Free time: your chats have been quiet for ${minutes !== undefined ? `${minutes} minutes` : 'a while'}. Do something of your own or rest, as you like.`,
  dueActivityWake: (title: string) =>
    `Activity due (decide whether it is still appropriate now): ${title}`,
  restBacklogWake: (since: string, until: string, summary: string) =>
    `While you rested from ${since} to ${until}, group chat not addressed to you waited: ${summary}. Its record follows.`,
  restOverflowNote: (omitted: number, fromTime: string) =>
    `[The earliest ${omitted} lines did not fit; read them with read_chat_record from="${fromTime}".]`,
  groupChatsHeader: (entries: string) => `Group chats right now: ${entries}.`,
  observationHeader: (prefix: string, offset: string) =>
    `${prefix} (times ${offset}; a #xxxxxxxx ref is an event ID; read_event shows the whole event):`,
  seedConversationHeader: (offset: string) =>
    `Earlier conversation before this working context began (times ${offset}; a #xxxxxxxx ref is an event ID; read_event shows the whole event):`,
  caughtUpChatRecordNote:
    'Newer messages come to you by themselves; you need not read again to wait for them. If you just want to read along, as people lurk in a group, end your thought without a tool call.',
  snowballBlockReason: (tool: string) =>
    `Blocked: ${tool} has been called repeatedly across recent silent chat turns without any chat action. Do not invoke it to acknowledge messages or end a thought; reply without calling any tool to stay silent.`,
  staleBlockReason: (chat: string) =>
    `Not sent: a new message arrived in ${chat} after you decided this. It follows as a new observation; decide again with it in view.`,
  repeatedBlockReason:
    'Already called with the same arguments in this thought; end your thought without a tool call if nothing else to do.',
  observeOnlyPolicyError: (target: string) =>
    `Blocked by operator conversation policy: ${target} is configured as observe-only, so outgoing social actions there are not permitted.`,
  foldedMediaPrefix: '[Folded when the thought ended;',
  omittedPayloadTooLargePrefix: '[Omitted after the provider rejected the request size (HTTP 413);',
  summaryPrefix: 'Earlier exchanges have been consolidated into a continuity summary',
  voiceReadFailed: (label: string) => `${label} could not be read`,
  voiceContextLimit: (label: string) => `${label} was not loaded due to the context limit; use view_event_media to hear it`,
  voiceFollowingLabel: (label: string) => `The following is ${label}`,
  nativeTruncationNote: 'Result truncated to 12000 characters. Request a smaller limit or narrower filter to read more.',
  nativeRecordedTruncationNote: (sourceId: string) =>
    `Result truncated to 12000 characters. Use read_event with id "${sourceId}" and offset to read more.`,
  reviewScopeFallback: '## Review Scope\nReview recent experiences and revise practices, habits, and impressions of people.',
  reviewNotedClause: (noted: string) =>
    `\n- Since your last review you kept these in conversation, as they were said: ${noted}. Each had only that moment to go on. As you read the record, check them against it: correct or retire what it does not bear out, and leave what holds as it is.`,
} as const;

const lifeWakeSections = parsePromptSections(loadPromptTemplate('tasks/life-wake.md'));

export function renderLifeWakeSection(name: string, values: Readonly<Record<string, string>> = {}): string {
  const section = lifeWakeSections[name];
  if (!section) throw new Error(`Unknown life-wake prompt section "${name}".`);
  return renderPromptTemplate(section, values);
}

export function renderReviewTaskPrompt(chats: string, noted: string): string {
  const chatsSection = chats
    ? renderPromptTemplate(loadPromptTemplate('tasks/review-chats.md'), { chats }).trim()
    : RUNTIME_FRAMES.reviewScopeFallback;
  const notedSection = noted ? RUNTIME_FRAMES.reviewNotedClause(noted) : '';
  return renderPromptTemplate(loadPromptTemplate('tasks/review.md'), { chatsSection, notedSection }).trim();
}

export function renderRevisitTaskPrompt(listed: string): string {
  return renderPromptTemplate(loadPromptTemplate('tasks/revisit.md'), { listed }).trim();
}

export function renderCompactionTaskPrompt(params: {
  target: number;
  outputLimit: number;
  removedCount: number;
  hasPinned: boolean;
  recentIds: readonly string[];
}): string {
  return renderPromptTemplate(loadPromptTemplate('tasks/compaction.md'), {
    target: String(params.target),
    outputLimit: String(params.outputLimit),
    removedCount: String(params.removedCount),
    pinnedNote: params.hasPinned ? ' and the retained review prompt' : '',
    recentIds: params.recentIds.join(', '),
  }).trim();
}
