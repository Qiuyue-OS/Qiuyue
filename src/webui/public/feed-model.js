import { actionLabel, sendsText } from './action-labels.js';
import { t } from './lib.js';
import { retainedPreview } from './preview-path.js';
import { isSilentRun, thoughtXrayRuns, turnLimitStatus } from './reply-status.js';

let configuredIdentityName = '';
export function setIdentityName(name) {
  configuredIdentityName = typeof name === 'string' ? name.trim() : '';
}
export function getIdentityName() {
  return configuredIdentityName || t('Digital Life', '数字生命');
}

const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
/** Only the two built-in opening prompts are instructions to the model.
 * Show a plain description in the feed, keeping the raw event in Details. */
export function wakeLabel(text) {
  if (text === 'Consider what you want to do and schedule your next activity; you may also rest.') {
    return t('First start · deciding what to do next', '首次启动，安排接下来的活动');
  }
  if (text === 'Plan your own life according to your current persona and interests.') {
    return t('Autonomous life enabled · making plans', '自主生活已开启，正在安排活动');
  }
  return text;
}

export function parseDetails(value) { try { return object(JSON.parse(value)); } catch { return {}; } }
const str = value => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
export const outcomeKind = state => ({ success: 'ok', done: 'ok', running: 'info', streaming: 'info', pending: 'info', error: 'bad', failed: 'bad', unknown: 'warn', interrupted: 'warn', aborted: 'warn' })[state] ?? '';
export const outcomeLabel = state => ({
  success: t('Succeeded', '已成功'), done: t('Done', '已完成'), running: t('In progress', '进行中'), streaming: t('Writing', '正在写'), preparing: t('Preparing', '准备中'),
  pending: t('Pending', '待处理'), processing: t('Reading', '正在读取'), processed: t('Recorded', '已记录'), accepted: t('Read', '已读取'), queued: t('Waiting', '等待中'),
  error: t('Error', '出现错误'), failed: t('Failed', '未成功'), unknown: t('Outcome unconfirmed', '结果未确认'), interrupted: t('Interrupted', '已中断'), aborted: t('Stopped', '已中止'), stop: t('Done', '已完成'), toolUse: t('Continuing', '继续处理中'),
})[state] ?? t('Status recorded', '状态已记录');

export function conversationLabel(source, name) {
  if (name) return name;
  const match = /^([^:]+):[^:]+:(private|group|channel|thread):(.+)$/.exec(source ?? '');
  if (match) {
    let id = match[3]; try { id = decodeURIComponent(id); } catch { /* Keep the original identifier. */ }
    return `${({ private: t('Private chat', '私聊'), group: t('Group', '群聊'), channel: t('Channel', '频道'), thread: t('Thread', '话题') })[match[2]]} · ${id}`;
  }
  return source && !['Environment', '环境'].includes(source) ? source : '';
}
export function referenceName(ref, name) {
  if (typeof name === 'string' && name.trim() && name !== ref) return name.trim();
  return ref?.includes(':user:') ? ref.replace(':user:', ' · ') : conversationLabel(ref);
}

// Disambiguate names only where two different references would look identical.
export function distinctNames(pairs) {
  const seen = new Map();
  for (const [ref, name] of pairs) {
    if (!ref) continue;
    const label = referenceName(ref, name);
    if (!seen.has(label)) seen.set(label, ref);
    else if (seen.get(label) !== ref) seen.set(label, null);
  }
  return (ref, name) => {
    const label = referenceName(ref, name);
    return ref && seen.get(label) === null ? `${label} · ${ref}` : label;
  };
}

const personLabel = name => name?.replace(/^[^:]+:user:/, '') || t('Someone', '有人');
export function imageUrl(value) {
  if (typeof value !== 'string') return;
  if (retainedPreview(value, 'image')) return value;
  // Earlier preview hooks also supplied short drawing labels. They are never persisted.
  if (/^\/api\/gallery\/drawing(?::|%3A)[a-f0-9-]+\/image$/i.test(value)) return value;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !/\/bot\d+:/i.test(url.pathname)) return url.href;
  } catch { /* Unsupported and local file URLs are shown as unavailable attachments. */ }
}
const routine = new Set(['model_request_started', 'model_request_finished', 'context_summary_completed', 'context_pruned', 'context_folded', 'context_budget', 'context_compaction_skipped', 'thought_turns_kept']);
const alerts = new Set(['error', 'failed', 'unknown', 'interrupted', 'aborted']);
/** States that need no mention: the entry ended the ordinary way. Every other state is shown on the entry. */
const settled = new Set(['success', 'done', 'processed', 'accepted', 'stop', 'turn_limit']);
export const isSettled = state => !state || settled.has(state);
/**
 * How much room an entry takes in the feed. Chat ('primary') is the story being followed; what they do alongside
 * it annotates the story; the runtime's own bookkeeping only marks time. A failure outranks its kind, except a
 * tool's: they see that result and carry on, so it stays a note that says it failed.
 */
const levelOf = view => view.tone === 'bad' && view.item.type !== 'tool' ? 'alert' : ['system', 'run', 'observation'].includes(view.item.type) ? 'minor' : 'secondary';
const labels = () => ({
  thought_xray: t('Thought details', '思考透视'),
  model_request_started: t('Waiting for the model', '正在等待模型'), model_request_finished: t('Model request finished', '模型调用结束'),
  context_summary_completed: t('Working context summarized', '工作上下文已整理'), context_compacted: t('Working context organized', '工作上下文已整理'), context_pruned: t('Older results condensed', '较早的结果已精简'), context_folded: t('Older content folded', '较早的内容已收起'), context_compaction_skipped: t('Context summarization skipped', '本次跳过上下文整理'),
  review_started: t('Looking back on recent experiences', '开始整理最近的记忆'), review_finished: t('Memory review completed', '记忆整理完成'), review_stopped: t('Memory review stopped', '记忆整理已中止'),
  connection_opened: t('Connected again', '连接已恢复'), connection_closed: t('Connection interrupted', '连接已断开'), connection_error: t('Connection needs attention', '连接出现异常'),
  runtime_error: t('Something needs attention', '运行出现异常'), thought_error: t('This thought ran into a problem', '这轮思考遇到了问题'), thought_interrupted: t('A management change ended this thought', '管理操作中止了这轮思考'), thought_preempted: t('New information shifted attention', '新消息打断了当前思考'), thought_turns_kept: t('What the thought had already done was kept', '已保留这轮思考做过的事'),
  memory_retired: t('Memory retired', '记忆已停用'), memory_restored: t('Memory restored', '记忆已恢复'),
  memory_weakened: t('Memory weakened', '记忆已淡化'),
  memory_forgotten: t('Memory removed', '已遗忘指定记忆'), control: t('Runtime settings changed', '运行状态已调整'),
});

/** Both feeds share this projection; raw records remain available only in their disclosure. */
export function presentItem(item, options) {
  const data = parseDetails(item.text);
  const event = object(item.eventData);
  const kind = item.eventKind ?? item.title;
  const op = item.actionKind ?? item.title;
  const state = item.type === 'system' && ['error', 'aborted'].includes(data.status) ? data.status : item.state;
  const identityName = (typeof options?.identityName === 'string' && options.identityName.trim()) || getIdentityName();
  const view = { item, category: 'life', icon: 'spark', title: item.title, text: '', state, tone: outcomeKind(state), source: (options?.sourceLabel ?? conversationLabel)(item.source, item.sourceName), quiet: Boolean(item.quiet), facts: [] };
  const activity = item.type === 'action' || item.type === 'tool' ? item.activity : undefined;
  const target = str(activity?.target);
  if (target && target !== view.source) view.facts.push({ label: t('Target', '对象'), value: target });
  if (Array.isArray(activity?.media)) view.media = activity.media;
  let message = item.message;
  // Older daemons still provide readable text and action arguments, without rich media.
  if (!message && item.type === 'environment' && kind === 'message') message = { direction: 'incoming', parts: [{ kind: 'text', text: item.text }] };
  if (!message && item.type === 'action' && !item.appId && !item.operationTitle && !activity && sendsText(op, options?.instanceMeta)) {
    // Older packets expose plain captions. Structured content requires
    // the originating App's display projection, even on replay.
    const text = [data.content, data.message, data.text].find(value => typeof value === 'string');
    if (text) message = { direction: 'outgoing', parts: [{ kind: 'text', text }] };
  }
  if (message) {
    const outgoing = message.direction === 'outgoing';
    return { ...view, level: 'primary', category: 'messages', icon: 'chat', title: outgoing ? identityName : personLabel(item.sender), message,
      action: item.type === 'action' ? actionLabel(op, options?.instanceMeta, item) : undefined,
      stateLabel: outgoing ? item.type === 'environment' || state === 'success' ? t('Sent', '已发送') : state === 'unknown' ? t('Delivery unconfirmed', '发送结果未确认') : state === 'failed' ? t('Not sent', '发送失败') : state === 'pending' ? t('Sending', '正在发送') : outcomeLabel(state) : undefined,
      text: message.parts.map(part => part.text).join('') };
  }
  if (item.type === 'environment') {
    if (kind === 'recovery_backlog') {
      const chats = Array.isArray(event.chats) ? event.chats : [];
      view.icon = 'connection'; view.title = t('Catching up after reconnecting', '重新连接后补读');
      view.text = t('Messages from the offline period are ready to read together.', '离线期间错过的消息已整理好，可以一起补读。');
      view.facts = chats.map(chat => ({ label: conversationLabel(chat.conversation), value: t(`${chat.messages} messages`, `${chat.messages} 条消息`) }));
    } else if (kind === 'rest_backlog') {
      const chats = Array.isArray(event.chats) ? event.chats : [];
      view.icon = 'moon'; view.title = t('Catching up after a rest', '休息过后，接上大家的话题');
      view.text = chats.length ? t(`${chats.length} conversations continued during rest. Their records are ready to read.`, `休息期间，${chats.length} 个会话有了新动态，现在一起补读。`) : t('Messages that arrived during rest are ready to read together.', '休息期间积攒的聊天消息，现在一起补读。');
      view.facts = chats.map(chat => ({ label: conversationLabel(chat.conversation), value: t(`${chat.messages ?? 0} messages${chat.notices ? ` · ${chat.notices} notices` : ''}`, `${chat.messages ?? 0} 条消息${chat.notices ? ` · ${chat.notices} 条通知` : ''}`) }));
    } else if (kind === 'memory_revision') {
      view.icon = 'memory'; view.title = t('Understanding has changed', '一些理解有了新的版本');
      view.text = t('Revised memories are available for the next thought.', '更新后的理解会带入接下来的思考。');
      if (Array.isArray(event.revisions)) view.facts.push({ label: t('Updated', '更新理解'), value: t(`${event.revisions.length} memories`, `${event.revisions.length} 条`) });
      if (event.cites?.length) view.facts.push({ label: t('To reconsider', '需要重新确认'), value: t(`${event.cites.length} related items`, `${event.cites.length} 项关联事项`) });
    } else if (kind === 'wake') {
      view.icon = 'sun'; view.title = event.freeTime ? t('A little free time', '有了一段自己的空闲时间') : t('Time to revisit a plan', '到了约定的时间');
      view.text = event.freeTime ? t('The chats are quiet. They can continue their own activities or rest.', '聊天暂时安静下来，可以继续自己的事，也可以休息。') : wakeLabel(item.text.replace(/^Activity due \(decide whether it is still appropriate now\):\s*/, ''));
    } else if (kind === 'memory_maintenance') {
      view.icon = 'memory'; view.title = t('Time to organize memories', '该整理一下最近的经历了'); view.text = t('Recent experiences are waiting to become lasting memories.', '把最近经历的事回顾一下，留下值得记住的部分。');
    } else if (kind === 'perception_gap') {
      view.icon = 'connection'; view.title = t('There may be a gap in recent messages', '有一段时间的消息可能没有听全'); view.text = t('The connection changed; some messages or notices may be missing.', '连接发生过变化，期间的消息或通知可能不完整。'); view.tone = 'warn';
    } else if (kind?.startsWith('notice:')) {
      view.icon = 'chat'; view.category = 'messages';
      view.title = kind.includes('poke') ? t('A little nudge', '有人戳了戳') : kind.includes('emoji') || kind.includes('reaction') ? t('A reaction to a message', '消息收到了表情回应') : kind.includes('recall') ? t('A message was recalled', '有人撤回了一条消息') : kind.includes('increase') ? t('Someone joined the group', '有新朋友加入群聊') : kind.includes('decrease') ? t('Someone left the group', '有人离开了群聊') : t('A conversation update', '会话有了新动态');
      view.text = item.sender ? personLabel(item.sender) : '';
      view.quiet ||= kind.includes('input_status');
    } else { view.title = t('A new event', '有了新的动态'); view.text = Object.keys(data).length ? '' : item.text; }
  } else if (item.type === 'run' || item.type === 'observation') {
    view.icon = 'spark'; view.quiet = item.type === 'observation';
    const outcome = item.outcome ?? options?.outcomes?.get(item.runId ?? item.id?.replace(/^run:/, ''));
    if (item.type === 'run' && (state === 'turn_limit' || state === 'done' && outcome === 'turn_limit')) {
      const limit = turnLimitStatus();
      return { ...view, level: 'minor', title: limit.label, tone: limit.tone, href: limit.href, action: limit.action };
    }
    const silent = item.type === 'run' && isSilentRun({ state, outcome });
    view.title = item.type === 'observation'
      ? t('Reading new events', '读到了新的动态')
      : state === 'running'
        ? t('Connecting the dots', '正在想一想')
        : state === 'error' || state === 'failed'
          ? t('Thought ended with an error', '本轮思考出现错误')
          : state === 'unknown'
            ? t('Thought ended with unconfirmed outcome', '本轮思考存在未确认结果')
            : state === 'interrupted' || state === 'aborted'
              ? t('Thought was interrupted', '本轮思考已中断')
              : silent
                ? t('Chose not to reply', '本次选择不回复')
                : t('A thought came to a close', '一轮思考告一段落');
    if (silent) view.tone = '';
    view.text = item.summary ?? (silent ? t('No external action taken', '未采取对外行动') : '');
    if (item.eventIds?.length) view.facts.push({ label: t('New events', '相关动态'), value: t(`${item.eventIds.length} events`, `${item.eventIds.length} 条`) });
  } else if (item.type === 'assistant') {
    view.icon = 'writing'; view.title = t('Words from this thought', '这一轮写下的话'); view.text = item.text;
    view.facts.push({ label: t('Visibility', '去向'), value: t('Not sent to a conversation', '未发送到聊天') });
  } else {
    view.category = item.type === 'system' ? 'system' : 'life';
    view.icon = item.type === 'system' ? 'pulse' : /remember|recall|memory|review/.test(op) ? 'memory' : /image|drawing|imagen/.test(op) ? 'gallery' : 'spark';
    const system = item.type === 'system';
    const systemLabels = system && labels();
    const known = system && Object.hasOwn(systemLabels, op);
    view.title = system ? (known ? systemLabels[op] : t('A runtime update', '一条运行动态')) : actionLabel(op, options?.instanceMeta, item);
    view.quiet ||= system && routine.has(op) || (item.type === 'tool' && view.title !== op && /^(read_|view_)/.test(op));
    // Only display an App's explicit projection. Native argument names are
    // not a contract for showing the contents of a request in the timeline.
    const appRecord = item.appId || item.operationTitle || activity || item.type === 'action' || op?.includes('__');
    view.text = system ? str(data.message || data.error || data.title || data.activity || data.query || data.prompt || data.content || data.progress || data.text)
      : appRecord ? str(activity?.summary) : str(data.error || data.title || data.activity || data.query || data.progress);
    if (system && !Object.keys(data).length && item.text && !/^[\s]*[\[{]/.test(item.text)) view.text = item.text;
    if (system && !known) view.facts.push({ label: t('Event', '事件'), value: op });
    if ((system || !appRecord) && data.model) view.facts.push({ label: t('Model', '模型'), value: str(data.model) });
    if ((system || !appRecord) && Number.isFinite(data.calls)) view.facts.push({ label: t('Requests', '调用'), value: str(data.calls) });
    if (system && op === 'connection_opened') { view.icon = 'connection'; view.tone = 'ok'; view.text = t('Ready to receive new events again.', '可以继续接收新的动态了。'); }
    if (system && op === 'review_finished') { view.icon = 'memory'; view.text ||= t('Recent experiences have been reviewed.', '最近的经历已经回顾完毕。'); }
  }
  // Keep trace payloads and failed run summaries in the explicit disclosure.
  if ((item.type === 'system' && (state === 'error' || /_stopped$|^chatgpt_/.test(kind)))
      || (item.type === 'run' && ['error', 'failed'].includes(state))) {
    view.text = '';
    view.facts = [];
  }
  if (alerts.has(state) || /error|stopped|closed/.test(kind ?? '')) { view.quiet = false; view.tone ||= 'warn'; }
  view.level = levelOf(view);
  return view;
}

export function feedItems(items, { filter = 'all', quiet = false, compact = false, limit = compact ? 4 : 120, identityName, instanceMeta } = {}) {
  // A short digest has no room for bookkeeping; the full feed keeps it as one-line marks.
  const outcomes = new Map(thoughtXrayRuns(items).map(card => [card.runId, card.outcome]));
  const opts = { identityName, instanceMeta, outcomes, sourceLabel: distinctNames(items.map(item => [item.source, item.sourceName])) };
  // One tool call can produce several distinct receipts. Keep all of them
  // and fold only the matching call into the receipt's technical details.
  // Matching by operation, time or conversation would merge independent calls.
  const tools = new Map(items.filter(item => item.type === 'tool').map(item => [item.id, item]));
  const linked = new Map();
  const folded = new Set();
  for (const item of items) {
    if (item.type !== 'action' || !item.toolCallId) continue;
    const tool = tools.get('tool:' + item.toolCallId);
    if (!tool || (tool.runId && item.runId && tool.runId !== item.runId)) continue;
    // A wrapper can fail after a successful send. Keep that failure visible.
    if (alerts.has(tool.state) && !alerts.has(item.state)) continue;
    linked.set(item, tool);
    folded.add(tool);
  }
  return items.filter(item => !folded.has(item)).map(item => {
    const view = presentItem(item, opts);
    if (linked.has(item)) view.tool = linked.get(item);
    return view;
  }).filter(view => (quiet || !view.quiet) && (filter === 'all' || view.category === filter) && !(compact && view.level === 'minor'))
    .sort((a, b) => b.item.at - a.item.at || b.item.id.localeCompare(a.item.id)).slice(0, limit);
}
