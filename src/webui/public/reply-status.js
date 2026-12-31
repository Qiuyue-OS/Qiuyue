import { actionLabel } from './action-labels.js';
import { t } from './lib.js';
import { runtimeState } from './runtime-state.js';

const ERROR_TRACE_NAMES = new Set(['thought_error', 'runtime_error', 'connection_error']);

/** A zero action count alone says nothing about why a thought ended. */
export function isSilentRun(item) {
  return item?.state === 'done' && item.outcome === 'silent';
}

export function turnLimitStatus() {
  return {
    kind: 'turn_limit', tone: 'warn', label: t('Turn limit reached without a reply', '思考步数用完，没有回复'),
    detail: '', href: '#/config/limits', action: t('View turn limit', '查看思考步数上限'),
  };
}

function runtimeNotice(overview, live) {
  if (!overview?.daemon) return null;
  const state = runtimeState(overview, live);
  if (state.transitioning) return { kind: 'transition', label: state.label, tone: state.tone, detail: '' };
  return state.attention;
}

function busyDetail(busy, instances) {
  if (!busy) return t('Working on a thought…', '正在思考中…');
  const tool = busy.tool ? ` (${actionLabel(busy.tool, instances)})` : '';
  switch (busy.stage) {
    case 'preparing':
      return t('Preparing context for this thought.', '正在整理本轮思考的上下文。');
    case 'compacting':
      return t('Organizing earlier working context.', '正在压缩整理较早的工作上下文。');
    case 'waiting':
      return t('Waiting for the model to reply.', '正在等待模型返回。');
    case 'thinking':
      return t('Thinking through what just happened.', '正在认真思考刚才的内容。');
    case 'writing':
      return t('Writing out a response.', '正在组织并输出回复。');
    case 'calling':
      return t(`Preparing an action${tool}.`, `正在准备调用工具${tool}。`);
    case 'tool':
      return t(`Running an action${tool}.`, `正在执行工具行动${tool}。`);
    default:
      return t('Working on a thought…', '正在处理中…');
  }
}

function busyLabelShort(busy) {
  if (!busy) return t('Thinking', '思考中');
  if (busy.stage === 'tool' || busy.stage === 'calling') return t('Acting', '执行行动中');
  if (busy.stage === 'writing') return t('Writing', '正在写回复');
  return t('Thinking', '思考中');
}

function parseErrorText(item) {
  if (!item) return '';
  if (typeof item.text === 'string' && item.text.trim()) {
    try {
      const parsed = JSON.parse(item.text);
      if (parsed && typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
      if (parsed && typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
    } catch {
      return item.text.trim().slice(0, 200);
    }
  }
  return typeof item.summary === 'string' && item.summary.trim() ? item.summary.trim() : '';
}

function isRestingState(overview, live, now) {
  const items = Array.isArray(live?.items) ? live.items : [];
  const embodiment = items.find(item => item?.kind === 'embodiment' || item?.id === 'embodiment:state');
  if (embodiment?.embodiment?.resting) return true;
  const display = live?.status ?? {};
  const status = overview?.status ?? {};
  const lifeEnabled = display.lifeEnabled ?? status.lifeEnabled;
  return Boolean(lifeEnabled && (status.wakes ?? []).some(wake => wake?.rest && wake.status === 'pending' && wake.dueAt > now));
}

/** Reconstruct the last five thoughts from the current display snapshot, without caching past a forget. */
export function thoughtXrayRuns(items) {
  const runs = new Map();
  const strings = values => Array.isArray(values) ? values.filter(value => typeof value === 'string') : [];
  const titles = values => Array.isArray(values) ? values.flatMap(value => {
    if (typeof value?.id !== 'string' || typeof value.title !== 'string') return [];
    return [{
      id: value.id, title: value.title,
      ...(typeof value.matchedLine === 'string' ? { matchedLine: value.matchedLine } : {}),
      ...(Number.isFinite(value.similarity) ? { similarity: value.similarity } : {}),
    }];
  }) : [];
  for (const item of items ?? []) {
    if (item?.type !== 'system') continue;
    if (item.title === 'memory_forgotten') runs.clear();
    if (item.title !== 'thought_xray') continue;
    let trace;
    try { trace = JSON.parse(item.text); } catch { continue; }
    if (typeof trace?.runId !== 'string' || !['prepared', 'settled'].includes(trace.stage)) continue;
    const { runId } = trace;
    const card = runs.get(runId) ?? { runId, at: 0, conversations: [], observationEventIds: [], recalled: [], growth: [], pursuits: [], actionKinds: [], memoriesWritten: [] };
    card.at = Math.max(card.at, Number(item.at) || 0);
    if (trace.stage === 'prepared') {
      card.observationEventIds = strings(trace.observationEventIds);
      card.conversations = strings(trace.conversations);
      card.recalled = titles(trace.recalled);
      card.growth = ['habits', 'practices', 'impressions'].flatMap(kind =>
        titles(trace.activeDevelopment?.[kind]).map(entry => ({ ...entry, kind })));
      card.pursuits = titles(trace.activePursuits);
      card.impressionIndexCount = Number(trace.impressionIndexCount) || 0;
    } else {
      card.outcome = ['acted', 'silent', 'turn_limit', 'preempted', 'error', 'unknown', 'interrupted'].includes(trace.outcome) ? trace.outcome : 'unknown';
      card.actionKinds = strings(trace.actionKinds);
      card.memoriesWritten = titles(trace.memoriesWritten);
      card.durationMs = Number(trace.durationMs) || 0;
      card.requestCount = Number(trace.requestCount) || 0;
    }
    runs.set(runId, card);
  }
  return [...runs.values()].reverse().sort((a, b) => b.at - a.at).slice(0, 5);
}

function collectRuns(live) {
  const items = Array.isArray(live?.items) ? live.items : [];
  const byId = new Map();
  for (const item of items) {
    if (item?.type !== 'run') continue;
    const runId = item.runId ?? (typeof item.id === 'string' ? item.id.replace(/^run:/, '') : '');
    if (!runId) continue;
    byId.set(runId, {
      runId,
      // The feed dates a run at its start. status.lastRun dates it at completion.
      at: Number(item.at ?? 0) + Number(item.durationMs ?? 0),
      state: item.state,
      outcome: item.outcome,
      actionCount: item.actionCount,
      eventIds: Array.isArray(item.eventIds) ? item.eventIds : [],
      summary: item.summary,
    });
  }
  const lastRun = live?.status?.lastRun;
  if (lastRun && typeof lastRun.id === 'string') {
    const existing = byId.get(lastRun.id);
    byId.set(lastRun.id, {
      runId: lastRun.id,
      at: Math.max(existing?.at ?? 0, Number(lastRun.at ?? 0)),
      state: lastRun.state ?? existing?.state,
      outcome: lastRun.outcome ?? existing?.outcome,
      actionCount: lastRun.actionCount ?? existing?.actionCount,
      eventIds: Array.isArray(lastRun.eventIds) ? lastRun.eventIds : existing?.eventIds ?? [],
      summary: lastRun.summary ?? existing?.summary,
    });
  }
  // On older displays, only the settled X-Ray identifies the decision.
  for (const card of thoughtXrayRuns(items)) {
    const run = byId.get(card.runId);
    if (run) run.outcome ??= card.outcome;
  }
  return [...byId.values()].sort((a, b) => b.at - a.at);
}

function latestErrorTrace(live, run, latestRun) {
  const items = Array.isArray(live?.items) ? live.items : [];
  let latest = null;
  for (const item of items) {
    if (item?.type !== 'system' || !ERROR_TRACE_NAMES.has(item.title)) continue;
    if (run) {
      if (run.state !== 'error' || item.title !== 'thought_error') continue;
      // Older daemons only identify the most recent failure by its position after the run.
      if (item.runId) {
        if (item.runId !== run.runId) continue;
      } else if (run !== latestRun || item.at < run.at) continue;
    }
    if (!latest || Number(item.at ?? 0) >= Number(latest.at ?? 0)) latest = item;
  }
  return latest;
}

function latestFinishedRun(runs) {
  return runs.find(run => run.state && run.state !== 'running') ?? null;
}

function connectionNotice(live) {
  // The page's reconnect notice already describes the interruption. A
  // daemon disconnect can instead carry a separate diagnostic message.
  if (live.state === 'reconnecting' && live.message) return { label: live.message, detail: '' };
  return {
    label: t('Connection lost', '连接断开'),
    detail: live.message || t('Waiting to reconnect…', '等待重连…'),
  };
}

/**
 * Compute an unambiguous operator-facing status across the single-attention resident.
 * Separates errors/disconnections, pause, active thinking, received/queued events,
 * explicit silence, the turn limit, and unconfirmed/interrupted runs.
 */
export function computeOverallReplyStatus({ overview, live, now = Date.now() } = {}) {
  const daemon = overview?.daemon;
  const display = live?.status ?? {};
  const status = overview?.status ?? {};
  const connected = live ? Boolean(live.connected) : Boolean(overview?.live?.connected);
  const paused = Boolean(display.paused ?? status.paused);
  const busy = display.busy;
  const pendingEvents = Number(display.pendingEvents ?? status.pendingEvents ?? 0);
  const resting = isRestingState(overview, live, now);
  const notice = runtimeNotice(overview, live);
  if (notice) return notice;

  if (daemon && !daemon.running) {
    return {
      kind: 'error',
      tone: 'bad',
      label: t('Service stopped', '服务未运行'),
      detail: t('Start the daemon before sending messages or receiving replies.', '请先启动常驻进程，才能接收消息并回复。'),
    };
  }
  if (live && !connected) {
    return {
      kind: 'error',
      tone: 'bad',
      ...connectionNotice(live),
    };
  }
  if (paused) {
    return {
      kind: 'paused',
      tone: 'warn',
      label: t('Paused', '已暂停'),
      detail: pendingEvents > 0
        ? t(`Thinking is paused; ${pendingEvents} event(s) are saved and waiting for you to resume.`, `思考已暂停；已有 ${pendingEvents} 条事件保存等待，恢复后会继续处理。`)
        : t('Thinking is paused; new messages will still be saved until you resume.', '思考已暂停；新消息仍会保存，恢复思考后会继续处理。'),
    };
  }
  if (busy) {
    return {
      kind: 'thinking',
      tone: 'info',
      label: busyLabelShort(busy),
      detail: busyDetail(busy, overview?.instanceMeta),
    };
  }

  const runs = collectRuns(live);
  const lastDone = latestFinishedRun(runs);
  const lastErr = latestErrorTrace(live);
  const lastErrAt = Number(lastErr?.at ?? 0);
  const lastDoneAt = Number(lastDone?.at ?? 0);

  if (lastErr && lastErrAt > lastDoneAt && lastDone?.state !== 'unknown') {
    return {
      kind: 'error',
      tone: 'bad',
      label: t('Error occurred', '出错了'),
      detail: parseErrorText(lastErr) || t('The latest thought or runtime step failed.', '最近一轮思考或运行步骤出现异常。'),
    };
  }
  if (pendingEvents > 0) {
    return {
      kind: 'received',
      tone: 'info',
      label: t('Received · waiting', '已收到，等待处理'),
      detail: resting
        ? t(`${pendingEvents} event(s) saved while resting; they will catch up after waking.`, `休息期间已收到 ${pendingEvents} 条事件，醒来后会一起处理。`)
        : t(`${pendingEvents} event(s) queued and waiting for the next thought.`, `有 ${pendingEvents} 条事件正在队列中等待处理。`),
    };
  }
  if (lastDone) {
    if (lastDone.state === 'error' || lastDone.state === 'failed') {
      return {
        kind: 'error',
        tone: 'bad',
        label: t('Error occurred', '出错了'),
        detail: parseErrorText(latestErrorTrace(live, lastDone, runs[0])) || lastDone.summary || t('The latest thought ended with an error.', '最近一轮思考因错误结束。'),
      };
    }
    if (lastDone.state === 'unknown') {
      return {
        kind: 'unknown',
        tone: 'warn',
        label: t('Outcome unconfirmed', '结果未确认'),
        detail: lastDone.summary || t('An external action from the last thought could not be confirmed.', '上一轮思考中有对外行动的结果尚未确认。'),
      };
    }
    if (lastDone.state === 'interrupted' || lastDone.state === 'aborted') {
      return {
        kind: 'interrupted',
        tone: 'warn',
        label: t('Interrupted', '已中断'),
        detail: lastDone.summary || t('The previous thought was interrupted before finishing.', '上一轮思考在结束前被中断。'),
      };
    }
    if (lastDone.state === 'turn_limit' || lastDone.outcome === 'turn_limit') return turnLimitStatus();
    if (isSilentRun(lastDone)) {
      return {
        kind: 'silent',
        tone: 'muted',
        label: t('Chose not to reply', '本次选择不回复'),
        detail: '',
      };
    }
    if (lastDone.state === 'done' && Number(lastDone.actionCount ?? 0) > 0) {
      return {
        kind: 'replied',
        tone: 'ok',
        label: t('Thought ended', '本轮思考结束'),
        detail: t('Check the action record for its outcome.', '请在行动记录中核对结果。'),
      };
    }
  }
  if (resting) {
    return {
      kind: 'resting',
      tone: 'warn',
      label: t('Resting', '休息中'),
      detail: t('Currently resting; incoming messages are saved.', '当前正在休息，收到的消息会自动保存。'),
    };
  }
  return {
    kind: 'idle',
    tone: '',
    label: t('Ready', '空闲待命'),
    detail: t('Listening for new events; no thought is running right now.', '正在留意新动态，当前没有运行中的思考。'),
  };
}

function viewItemMetaRoom(meta) {
  if (typeof meta !== 'string') return '';
  const match = /(?:^|·\s*)room:([a-zA-Z0-9_-]+)/.exec(meta);
  return match ? match[1] : '';
}

function viewItemIsOutgoing(meta) {
  return typeof meta === 'string' && /^outgoing\b/.test(meta.trim());
}

function isOutgoingLocalAction(item, instance) {
  if (!item || item.type !== 'action') return false;
  if (item.message?.direction === 'outgoing') return true;
  return instance?.appId === 'local-chat' && item.actionKind === `${instance.instanceId}__send_message`;
}

export function hasChatReceipt(sent, liveItems, viewItems) {
  return liveItems?.some(item => item?.messageId === sent.messageId && item.source === sent.conversation)
    || viewItems.some(item => item?.id === sent.messageId);
}

/**
 * Compute the status of one conversation. Local Chat can also supply a room
 * and account before the conversation appears in the directory.
 */
export function computeRoomReplyStatus({
  overview,
  live,
  instance,
  roomId,
  roomType,
  conversationRef,
  viewItems = [],
  lastSent,
  sendError,
  now = Date.now(),
} = {}) {
  if (sendError) {
    return {
      kind: 'error',
      tone: 'bad',
      label: t('Check your message', '请检查消息'),
      detail: String(sendError),
    };
  }
  const hasRuntimeContext = Boolean(overview?.daemon || live);
  if (!conversationRef && (!roomId || roomId === '*')) {
    if (!hasRuntimeContext) {
      return { kind: 'idle', tone: '', label: t('Ready', '准备就绪'), detail: t('Select a room to send a message.', '选择一个房间即可发送消息。') };
    }
    return computeOverallReplyStatus({ overview, live, now });
  }

  const daemon = overview?.daemon;
  const display = live?.status ?? {};
  const status = overview?.status ?? {};
  const connected = live ? Boolean(live.connected) : Boolean(overview?.live?.connected);
  const paused = Boolean(display.paused ?? status.paused);
  const busy = display.busy;
  const notice = runtimeNotice(overview, live);
  if (notice?.kind === 'transition') return notice;
  if (daemon && !daemon.running) {
    return {
      kind: 'error',
      tone: 'bad',
      label: t('Service stopped', '服务未运行'),
      detail: t('Start the service to chat.', '启动服务后即可收发消息。'),
    };
  }
  if (live && !connected) {
    return {
      kind: 'error',
      tone: 'bad',
      ...connectionNotice(live),
    };
  }

  const accountId = instance?.account?.accountId ?? instance?.accountId ?? 'default';
  const items = Array.isArray(live?.items) ? live.items : [];
  const matchingView = (Array.isArray(viewItems) ? viewItems : []).filter(item => {
    const itemRoom = item?.roomId ?? viewItemMetaRoom(item?.meta);
    return !itemRoom || itemRoom === roomId;
  });
  const groupRef = `local:${accountId}:group:${roomId}`;
  const knownType = roomType ?? matchingView.find(item => item?.roomType)?.roomType;
  const isGroup = knownType ? knownType === 'group' : items.some(item => item?.source === groupRef);
  const conversation = (lastSent?.roomId === roomId && lastSent?.conversation)
    ? lastSent.conversation
    : conversationRef ?? (isGroup ? groupRef : `local:${accountId}:private:${roomId}`);
  const resting = isRestingState(overview, live, now)
    && !display.temporaryRestChats?.some(chat => chat.conversation === conversation && chat.until > now);
  let roomIncoming = null;
  let roomOutgoing = null;
  for (const item of items) {
    if (!item || item.source !== conversation) continue;
    if (item.type === 'environment' && item.eventKind === 'message' && item.message?.direction !== 'outgoing') {
      if (!roomIncoming || Number(item.at ?? 0) >= Number(roomIncoming.at ?? 0)) roomIncoming = item;
    } else if (isOutgoingLocalAction(item, instance)) {
      if (!roomOutgoing || Number(item.at ?? 0) >= Number(roomOutgoing.at ?? 0)) roomOutgoing = item;
    }
  }

  let latestViewIncoming = null;
  let latestViewOutgoing = null;
  for (const item of matchingView) {
    const out = item?.direction ? item.direction === 'outgoing' : viewItemIsOutgoing(item?.meta);
    if (out && !latestViewOutgoing) latestViewOutgoing = item;
    if (!out && !latestViewIncoming) latestViewIncoming = item;
    if (latestViewIncoming && latestViewOutgoing) break;
  }

  // A receipt can arrive before the event stream or history catches up. Compare only
  // server timestamps, and keep the previous message's result hidden until we see this ID.
  const hasPendingSent = lastSent?.roomId === roomId && lastSent.messageId && !hasChatReceipt(lastSent, items, matchingView);
  const viewIncomingAt = Date.parse(latestViewIncoming?.createdAt) || 0;
  const incomingAt = Math.max(Number(roomIncoming?.at ?? 0), viewIncomingAt);
  const outgoingActionAt = Number(roomOutgoing?.at ?? 0);
  const outgoingAt = Math.max(outgoingActionAt, Date.parse(latestViewOutgoing?.createdAt) || 0);
  const hasUnrepliedIncoming = hasPendingSent || incomingAt > outgoingAt;
  const incomingCoveredByLive = !hasPendingSent && roomIncoming && roomIncoming.at >= incomingAt
    && (roomIncoming.at > viewIncomingAt || !roomIncoming.messageId || roomIncoming.messageId === latestViewIncoming?.id);

  if (paused) {
    return {
      kind: 'paused',
      tone: 'warn',
      label: t('Paused', '已暂停'),
      detail: hasUnrepliedIncoming
        ? t('Message saved for when thinking resumes.', '消息已保存，恢复思考后处理。')
        : t('New messages are saved now and processed when thinking resumes.', '新消息会先保存，恢复思考后处理。'),
    };
  }

  if (!hasPendingSent && roomOutgoing && outgoingActionAt >= incomingAt) {
    if (roomOutgoing.state === 'failed') {
      return {
        kind: 'error',
        tone: 'bad',
        label: t('Reply failed', '回复发送失败'),
        detail: parseErrorText(roomOutgoing),
      };
    }
    if (roomOutgoing.state === 'unknown') {
      return {
        kind: 'unknown',
        tone: 'warn',
        label: t('Delivery unconfirmed', '发送结果未确认'),
        detail: t('A reply was attempted. Check the conversation history.', '回复已发起，请核对对话记录。'),
      };
    }
    if (roomOutgoing.state === 'pending') {
      return {
        kind: 'thinking',
        tone: 'info',
        label: t('Sending reply', '正在发送回复'),
        detail: '',
      };
    }
  }

  // A model wait must not hide an unconfirmed outgoing message.
  if (notice) return notice;
  const runs = collectRuns(live);
  let matchingRun = incomingCoveredByLive
    ? runs.find(run => roomIncoming.runId ? run.runId === roomIncoming.runId : run.eventIds.includes(roomIncoming.id))
    : null;
  // A reconnected display can have a retained trace but no live run object.
  if (!matchingRun && incomingCoveredByLive) {
    const card = thoughtXrayRuns(items).find(run => run.observationEventIds.includes(roomIncoming.id));
    if (card?.outcome) matchingRun = {
      runId: card.runId, outcome: card.outcome,
      state: ({ acted: 'done', silent: 'done', preempted: 'interrupted' })[card.outcome] ?? card.outcome,
    };
  }

  if (busy) {
    const coversRoom = Boolean(
      (matchingRun && matchingRun.runId === busy.runId)
      || (incomingCoveredByLive && ['processing', 'accepted'].includes(roomIncoming.state ?? '') && (!roomIncoming.runId || roomIncoming.runId === busy.runId)),
    );
    return {
      kind: 'thinking',
      tone: 'info',
      label: busyLabelShort(busy),
      detail: coversRoom
        ? busyDetail(busy, overview?.instanceMeta)
        : hasUnrepliedIncoming
          ? t('Your message is queued while they finish another thought.', '正在想别的事，你的消息已排队。')
          : t('Thinking about something else.', '正在想别的事。'),
    };
  }

  if (matchingRun && matchingRun.state === 'running') {
    return {
      kind: 'thinking',
      tone: 'info',
      label: t('Thinking', '思考中'),
      detail: t('Reading your message and deciding how to respond.', '正在阅读你的消息并决定如何回应。'),
    };
  }

  if (!hasUnrepliedIncoming && (roomOutgoing || latestViewOutgoing)) {
    return {
      kind: 'replied',
      tone: 'ok',
      label: t('Replied', '已回复'),
      detail: '',
    };
  }

  if (hasUnrepliedIncoming) {
    if (matchingRun) {
      if (matchingRun.state === 'error' || matchingRun.state === 'failed') {
        return {
          kind: 'error',
          tone: 'bad',
          label: t('Error occurred', '出错了'),
          detail: parseErrorText(latestErrorTrace(live, matchingRun, runs[0])) || matchingRun.summary || t('Failed while handling this message.', '处理消息时出错。'),
        };
      }
      if (matchingRun.state === 'unknown') {
        return {
          kind: 'unknown',
          tone: 'warn',
          label: t('Outcome unconfirmed', '结果未确认'),
          detail: matchingRun.summary || t('An action triggered by this thought has an unconfirmed outcome.', '本轮思考触发的行动结果尚未确认。'),
        };
      }
      if (matchingRun.state === 'interrupted' || matchingRun.state === 'aborted') {
        return {
          kind: 'interrupted',
          tone: 'warn',
          label: t('Interrupted', '已中断'),
          detail: matchingRun.summary || t('This thought was interrupted before finishing.', '这轮思考在完成前被中断。'),
        };
      }
      if (matchingRun.state === 'turn_limit' || matchingRun.outcome === 'turn_limit') return turnLimitStatus();
      if (matchingRun.state === 'done') {
        if (isSilentRun(matchingRun)) {
          return {
            kind: 'silent',
            tone: 'muted',
            label: isGroup ? t('Chose to stay silent', '本次选择保持沉默') : t('Chose not to reply', '本次选择不回复'),
            detail: '',
          };
        }
        return {
          kind: 'no_reply',
          tone: 'muted',
          label: t('No reply in this room', '本房间暂未回复'),
          detail: t('No reply is recorded for this room in that thought.', '本轮没有这个房间的回复记录。'),
        };
      }
    }

    if (hasPendingSent || !incomingCoveredByLive || ['pending', 'processing', 'accepted'].includes(roomIncoming.state)) {
      const addressed = hasPendingSent ? lastSent.addressed : roomIncoming?.addressed
        ?? (viewIncomingAt === incomingAt ? latestViewIncoming?.addressed : undefined);
      if (conversation === groupRef && addressed === false && !resting) return {
        kind: 'received', tone: 'info',
        label: t('Group message queued for the next batch', '已收到群消息，等待合批处理'),
        detail: '',
      };
      return {
        kind: 'received',
        tone: 'info',
        label: t('Received · waiting', '已收到，等待处理'),
        detail: resting
          ? t('Message saved while resting; they will read it when they wake.', '消息已保存，当前正在休息，醒来后会阅读。')
          : t('Message saved and waiting for the next thought.', '消息已保存，等待进入下一轮思考。'),
      };
    }

    // Policies can record an event without ever dispatching it to a thought.
    return {
      kind: 'received',
      tone: 'muted',
      label: t('Recorded', '已记录'),
      detail: t('This message was saved. No matching thought is available.', '消息已保存，没有找到对应的思考记录。'),
    };
  }

  if (resting) {
    return {
      kind: 'resting',
      tone: 'warn',
      label: t('Resting', '休息中'),
      detail: t('Currently resting; messages sent here are saved for later.', '当前正在休息，发送的消息会保存并在醒来后处理。'),
    };
  }

  return {
    kind: 'idle',
    tone: '',
    label: t('Ready', '准备就绪'),
    detail: '',
  };
}
