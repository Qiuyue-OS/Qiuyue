import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  computeOverallReplyStatus as rawOverall,
  computeRoomReplyStatus as rawRoom,
  isSilentRun as rawIsSilentRun,
} from '../../src/webui/public/reply-status.js';
import { presentItem as rawPresentItem } from '../../src/webui/public/feed-model.js';
import { setLang } from '../../src/webui/public/lib.js';

const computeOverallReplyStatus = rawOverall as (args?: Record<string, unknown>) => { kind: string; tone: string; label: string; detail: string };
const computeRoomReplyStatus = rawRoom as (args?: Record<string, unknown>) => { kind: string; tone: string; label: string; detail: string };
const isSilentRun = rawIsSilentRun as (item: unknown) => boolean;
const presentItem = rawPresentItem as (item: unknown, options?: Record<string, unknown>) => any;

const onlineOverview = (overrides: Record<string, unknown> = {}) => ({
  daemon: { running: true },
  live: { connected: true, message: '' },
  status: { paused: false, lifeEnabled: false, pendingEvents: 0, wakes: [] },
  ...overrides,
});

const onlineLive = (overrides: Record<string, unknown> = {}) => ({
  connected: true,
  message: '',
  status: { paused: false, lifeEnabled: false, pendingEvents: 0 },
  items: [],
  ...overrides,
});

const instance = { instanceId: 'local_main', appId: 'local-chat', accountId: 'default',
  management: JSON.parse(readFileSync(new URL('../../packages/local-chat/app.json', import.meta.url), 'utf8')).management };

function withLang(lang: 'en' | 'zh', fn: () => void) {
  const prevDocument = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = { documentElement: { lang } };
  try {
    setLang(lang);
    fn();
  } finally {
    setLang('en');
    if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDocument;
  }
}

test('reply status separates errors, disconnections, pause, thinking, received, and explicit silence', () => {
  withLang('en', () => {
    // 1. Offline / disconnected are errors, never silence.
    const offline = computeRoomReplyStatus({
      overview: onlineOverview({ daemon: { running: false } }),
      live: onlineLive({ connected: false }),
      instance,
      roomId: 'main',
    });
    assert.equal(offline.kind, 'error');
    assert.equal(offline.tone, 'bad');

    const disconnected = computeOverallReplyStatus({
      overview: onlineOverview(),
      live: onlineLive({ connected: false, message: 'stream dropped' }),
    });
    assert.equal(disconnected.kind, 'error');
    assert.match(disconnected.detail, /stream dropped/);
    const reconnecting = onlineLive({ connected: false, state: 'reconnecting', message: 'Page connection lost; reconnecting' });
    for (const notice of [
      computeOverallReplyStatus({ overview: onlineOverview(), live: reconnecting }),
      computeRoomReplyStatus({ overview: onlineOverview(), live: reconnecting, instance, roomId: 'main' }),
    ]) {
      assert.equal(notice.kind, 'error');
      assert.equal(notice.label, reconnecting.message);
      assert.equal(notice.detail, '');
    }

    // 2. Send error always reports error.
    const sendErr = computeRoomReplyStatus({
      overview: onlineOverview(),
      live: onlineLive(),
      instance,
      roomId: 'main',
      sendError: 'HTTP 503',
    });
    assert.equal(sendErr.kind, 'error');
    assert.equal(sendErr.detail, 'HTTP 503');

    // 3. Paused state explains saved message waiting for resume.
    const paused = computeRoomReplyStatus({
      overview: onlineOverview(),
      live: onlineLive({
        status: { paused: true, pendingEvents: 1 },
        items: [{ id: 'e:1', at: 100, type: 'environment', eventKind: 'message', source: 'local:default:private:main', state: 'pending', text: 'hi' }],
      }),
      instance,
      roomId: 'main',
    });
    assert.equal(paused.kind, 'paused');
    assert.equal(paused.tone, 'warn');

    // 4. Active busy stages report thinking.
    const thinking = computeRoomReplyStatus({
      overview: onlineOverview(),
      live: onlineLive({ status: { paused: false, busy: { stage: 'thinking', runId: 'r1', since: 100 } } }),
      instance,
      roomId: 'main',
    });
    assert.equal(thinking.kind, 'thinking');
    const acting = computeOverallReplyStatus({
      overview: onlineOverview(),
      live: onlineLive({ status: { paused: false, busy: { stage: 'tool', tool: 'recall', since: 100 } } }),
    });
    assert.equal(acting.kind, 'thinking');
    assert.match(acting.detail, /Search memories/);

    // 5. Pending / just-sent message reports received.
    const received = computeRoomReplyStatus({
      overview: onlineOverview(),
      live: onlineLive({
        items: [{ id: 'e:2', at: 200, type: 'environment', eventKind: 'message', source: 'local:default:private:main', state: 'pending', text: 'hello' }],
      }),
      instance,
      roomId: 'main',
    });
    assert.equal(received.kind, 'received');

    // 6. Only a recorded decision establishes silence.
    assert.equal(isSilentRun({ state: 'done', actionCount: 0, outcome: 'silent' }), true);
    assert.equal(isSilentRun({ state: 'done', actionCount: 0 }), false);
    assert.equal(isSilentRun({ state: 'done', actionCount: 1 }), false);
    assert.equal(isSilentRun({ state: 'failed', actionCount: 0 }), false);
    const silent = computeRoomReplyStatus({
      overview: onlineOverview(),
      live: onlineLive({
        items: [
          { id: 'e:3', at: 300, type: 'environment', eventKind: 'message', source: 'local:default:private:main', state: 'processed', runId: 'r3' },
          { id: 'run:r3', at: 350, type: 'run', runId: 'r3', state: 'done', outcome: 'silent', actionCount: 0, eventIds: ['e:3'], summary: 'No external action' },
        ],
      }),
      instance,
      roomId: 'main',
    });
    assert.equal(silent.kind, 'silent');
    assert.match(silent.label, /Chose not to reply/);

    // 7. thought_error / failed / unknown / interrupted are never mislabeled as silent.
    const errored = computeRoomReplyStatus({
      overview: onlineOverview(),
      live: onlineLive({
        items: [
          { id: 'e:4', at: 400, type: 'environment', eventKind: 'message', source: 'local:default:private:main', state: 'processed', runId: 'r4' },
          { id: 'run:r4', at: 420, type: 'run', runId: 'r4', state: 'error', actionCount: 0, eventIds: ['e:4'] },
          { id: 'trace:4', at: 421, type: 'system', title: 'thought_error', state: 'error', runId: 'r4', text: JSON.stringify({ message: 'rate limit' }) },
        ],
      }),
      instance,
      roomId: 'main',
    });
    assert.equal(errored.kind, 'error');
    assert.match(errored.detail, /rate limit/);

    const unknown = computeRoomReplyStatus({
      overview: onlineOverview(),
      live: onlineLive({
        items: [
          { id: 'e:5', at: 500, type: 'environment', eventKind: 'message', source: 'local:default:private:main', state: 'processed', runId: 'r5' },
          { id: 'run:r5', at: 520, type: 'run', runId: 'r5', state: 'unknown', actionCount: 1, eventIds: ['e:5'] },
        ],
      }),
      instance,
      roomId: 'main',
    });
    assert.equal(unknown.kind, 'unknown');

    const interrupted = computeRoomReplyStatus({
      overview: onlineOverview(),
      live: onlineLive({
        items: [
          { id: 'e:6', at: 600, type: 'environment', eventKind: 'message', source: 'local:default:private:main', state: 'processed', runId: 'r6' },
          { id: 'run:r6', at: 620, type: 'run', runId: 'r6', state: 'interrupted', actionCount: 0, eventIds: ['e:6'] },
        ],
      }),
      instance,
      roomId: 'main',
    });
    assert.equal(interrupted.kind, 'interrupted');

    // 8. Resting with pending message mentions resting while staying in received.
    const restingPending = computeRoomReplyStatus({
      overview: onlineOverview({ status: { paused: false, lifeEnabled: true, wakes: [{ rest: true, status: 'pending', dueAt: 10_000 }] } }),
      live: onlineLive({
        status: { paused: false, lifeEnabled: true, pendingEvents: 1 },
        items: [{ id: 'e:7', at: 700, type: 'environment', eventKind: 'message', source: 'local:default:private:main', state: 'pending' }],
      }),
      instance,
      roomId: 'main',
      now: 1000,
    });
    assert.equal(restingPending.kind, 'received');
    assert.match(restingPending.detail, /resting/);

    // 9. Overall status reads status.lastRun when a silent run is no longer in items.
    const overallSilent = computeOverallReplyStatus({
      overview: onlineOverview(),
      live: onlineLive({
        status: { paused: false, pendingEvents: 0, lastRun: { id: 'r9', at: 900, state: 'done', outcome: 'silent', actionCount: 0 } },
        items: [],
      }),
    });
    assert.equal(overallSilent.kind, 'silent');
  });
});

test('room reply status preserves dual-room isolation and handles newly sent follow-ups', () => {
  withLang('zh', () => {
    const live = onlineLive({
      items: [
        { id: 'e:main', at: 100, type: 'environment', eventKind: 'message', source: 'local:default:private:main', state: 'processed', runId: 'r1' },
        { id: 'a:main', at: 120, type: 'action', actionKind: 'local_main__send_message', source: 'local:default:private:main', state: 'success', message: { direction: 'outgoing', parts: [{ kind: 'text', text: 'hi' }] } },
        { id: 'run:r1', at: 130, type: 'run', runId: 'r1', state: 'done', actionCount: 1, eventIds: ['e:main'] },
        { id: 'e:lounge', at: 150, type: 'environment', eventKind: 'message', source: 'local:default:private:lounge', state: 'pending' },
      ],
    });

    assert.equal(computeRoomReplyStatus({ overview: onlineOverview(), live, instance, roomId: 'main' }).kind, 'replied');
    assert.equal(computeRoomReplyStatus({ overview: onlineOverview(), live, instance, roomId: 'lounge' }).kind, 'received');
    assert.equal(computeRoomReplyStatus({ overview: onlineOverview(), live, instance, roomId: 'study' }).kind, 'idle');

    // A newer message sent to main must show received instead of reusing an earlier silent run.
    const liveSilentBefore = onlineLive({
      items: [
        { id: 'e:old', at: 100, type: 'environment', eventKind: 'message', source: 'local:default:private:main', state: 'processed', runId: 'r0' },
        { id: 'run:r0', at: 120, type: 'run', runId: 'r0', state: 'done', outcome: 'silent', actionCount: 0, eventIds: ['e:old'] },
      ],
    });
    const afterFollowUp = computeRoomReplyStatus({
      overview: onlineOverview(),
      live: liveSilentBefore,
      instance,
      roomId: 'main',
      lastSent: { at: 500, roomId: 'main', messageId: 'm-new', conversation: 'local:default:private:main' },
    });
    assert.equal(afterFollowUp.kind, 'received');

    // A reply elsewhere does not establish a decision to stay silent in this room.
    const liveSplit = onlineLive({
      items: [
        { id: 'e:m', at: 100, type: 'environment', eventKind: 'message', source: 'local:default:private:main', state: 'processed', runId: 'r2' },
        { id: 'e:l', at: 101, type: 'environment', eventKind: 'message', source: 'local:default:private:lounge', state: 'processed', runId: 'r2' },
        { id: 'a:m', at: 120, type: 'action', actionKind: 'local_main__send_message', source: 'local:default:private:main', state: 'success', message: { direction: 'outgoing', parts: [{ kind: 'text', text: '好' }] } },
        { id: 'run:r2', at: 130, type: 'run', runId: 'r2', state: 'done', actionCount: 1, eventIds: ['e:m', 'e:l'] },
      ],
    });
    assert.equal(computeRoomReplyStatus({ overview: onlineOverview(), live: liveSplit, instance, roomId: 'main' }).kind, 'replied');
    const loungeQuiet = computeRoomReplyStatus({ overview: onlineOverview(), live: liveSplit, instance, roomId: 'lounge' });
    assert.equal(loungeQuiet.kind, 'no_reply');
    assert.match(loungeQuiet.label, /本房间暂未回复/);
  });
});

test('feed-model highlights silent runs, failed runs, and local-chat send_message cleanly', () => {
  withLang('zh', () => {
    const silent = presentItem({ id: 'run:1', at: 100, type: 'run', title: '本轮思考', state: 'done', outcome: 'silent', actionCount: 0 });
    assert.equal(silent.title, '本次选择不回复');
    assert.equal(silent.level, 'minor');
    assert.equal(silent.tone, '');

    const acted = presentItem({ id: 'run:2', at: 200, type: 'run', title: '本轮思考', state: 'done', actionCount: 1, summary: '1 次行动成功' });
    assert.equal(acted.title, '一轮思考告一段落');
    assert.equal(acted.level, 'minor');

    const failed = presentItem({ id: 'run:3', at: 300, type: 'run', title: '本轮思考', state: 'failed' });
    assert.equal(failed.title, '本轮思考出现错误');
    assert.equal(failed.level, 'alert');

    const localSend = presentItem({ id: 'a:1', at: 400, type: 'action', actionKind: 'local_main__send_message', title: 'local_main__send_message', text: '{"text":"你好"}', state: 'success' }, { instanceMeta: [instance] });
    assert.equal(localSend.level, 'primary');
    assert.equal(localSend.message.direction, 'outgoing');
    assert.equal(localSend.text, '你好');
  });
});

const mainMessage = {
  id: 'e:main', at: 100, messageId: 'm1', type: 'environment', eventKind: 'message',
  source: 'local:default:private:main', state: 'processed',
};
const mainRun = {
  type: 'run', runId: 'main-run', state: 'done', outcome: 'silent', at: 110, durationMs: 90, actionCount: 0, eventIds: [mainMessage.id],
};
function mainRoom(items: unknown[], extra = {}) {
  return computeRoomReplyStatus({ overview: onlineOverview(), live: onlineLive({ items }), instance, roomId: 'main', ...extra });
}

test('reply status respects completed runs despite recoverable diagnostics and earlier errors', () => {
  const diagnostic = { type: 'system', title: 'recall_error', at: 210, state: 'error', text: 'optional reranking unavailable' };
  for (const [state, expected] of [['done', 'silent'], ['unknown', 'unknown']] as const) {
    const run = { ...mainRun, state };
    const items = [mainMessage, run, diagnostic];
    assert.equal(computeOverallReplyStatus({ live: onlineLive({ items }) }).kind, expected);
    assert.equal(mainRoom(items).kind, expected);
  }
  const error = { ...diagnostic, title: 'runtime_error', at: 170 };
  assert.equal(computeOverallReplyStatus({ live: onlineLive({ items: [mainRun, error] }) }).kind, 'silent');
  const lastRun = { id: mainRun.runId, state: 'done', at: 200, actionCount: 0 };
  const live = onlineLive({ items: [{ ...mainRun, durationMs: undefined }, error], status: { lastRun } });
  assert.equal(computeOverallReplyStatus({ live }).kind, 'silent');
  assert.equal(computeOverallReplyStatus({ live: onlineLive({ items: [error] }) }).kind, 'error');
});

test('a lastRun turn limit survives eviction and a missing outcome does not imply silence', () => {
  const lastRun = { id: mainRun.runId, state: 'done', at: 200, actionCount: 0, eventIds: [mainMessage.id], outcome: 'turn_limit' };
  const live = onlineLive({ items: [mainMessage], status: { lastRun } });
  assert.equal(computeOverallReplyStatus({ live }).kind, 'turn_limit');
  assert.equal(mainRoom([], { live }).kind, 'turn_limit');
  const legacy = { ...mainRun, outcome: undefined };
  assert.equal(mainRoom([mainMessage, legacy]).kind, 'no_reply');
  assert.notEqual(computeOverallReplyStatus({ live: onlineLive({ items: [legacy] }) }).kind, 'silent');
  assert.doesNotMatch(presentItem(legacy).title, /Chose/);
  assert.equal(mainRoom([mainMessage, { ...mainRun, state: 'unknown', outcome: 'turn_limit' }]).kind, 'unknown');
});

test('a model wait does not hide an unconfirmed outgoing message', () => {
  const unconfirmed = { type: 'action', source: mainMessage.source, actionKind: 'local_main__send_message', state: 'unknown', at: 200 };
  const health = { state: 'model_unavailable', since: 240, category: 'auth', resumesAt: null, quarantined: 0 };
  assert.equal(mainRoom([], { live: onlineLive({ items: [mainMessage, unconfirmed], status: { health } }) }).kind, 'unknown');
});

test('room status only attributes a decision or an error to the run handling that message', () => {
  const other = { ...mainRun, runId: 'other', eventIds: ['e:other'], at: 300 };
  const otherError = { type: 'system', title: 'thought_error', state: 'error', text: 'another room failed', at: 400, runId: 'other' };
  const failed = [{ ...other, state: 'error' }, otherError];
  assert.equal(mainRoom([mainMessage, mainRun, ...failed]).kind, 'silent');
  assert.equal(mainRoom([{ ...mainMessage, state: 'pending' }, ...failed]).kind, 'received');
  const observed = mainRoom([mainMessage, other]);
  assert.equal(observed.kind, 'received');
  assert.doesNotMatch(observed.detail, /waiting|queued/i);
  const errored = mainRoom([mainMessage, { ...mainRun, state: 'error', summary: 'original error' }, ...failed]);
  assert.equal(errored.detail, 'original error');
});

test('chat receipts match server message IDs regardless of browser clock skew or stale view data', () => {
  const receipt = { roomId: 'main', conversation: mainMessage.source, messageId: mainMessage.messageId };
  const reply = { type: 'action', source: mainMessage.source, actionKind: 'local_main__send_message', state: 'success', at: 210 };
  const ahead = { lastSent: { ...receipt, at: 9000 } };
  assert.equal(mainRoom([mainMessage, mainRun], ahead).kind, 'silent');
  assert.equal(mainRoom([mainMessage, reply], ahead).kind, 'replied');
  const followUp = { lastSent: { ...receipt, at: 1, messageId: 'm2' } };
  assert.equal(mainRoom([mainMessage, mainRun, reply], followUp).kind, 'received');
  const oldReply = { id: 'old', meta: 'outgoing · room:main', createdAt: new Date(90).toISOString() };
  assert.equal(mainRoom([mainMessage, mainRun], { viewItems: [oldReply] }).kind, 'silent');
  const viewMessage = { id: 'm2', meta: 'incoming · room:main', createdAt: new Date(250).toISOString() };
  assert.equal(mainRoom([mainMessage, mainRun], { ...followUp, viewItems: [viewMessage] }).kind, 'received');
  const viewReply = { ...oldReply, id: 'new', createdAt: new Date(300).toISOString() };
  assert.equal(mainRoom([], { ...followUp, viewItems: [viewReply, viewMessage] }).kind, 'replied');
});

test('only the temporarily awake room shows ordinary group messages as queued before its idle deadline', () => {
  withLang('en', () => {
    const overview = onlineOverview({ status: { lifeEnabled: true, wakes: [{ rest: true, status: 'pending', dueAt: 10_000 }] } });
    const live = onlineLive({ status: { lifeEnabled: true, temporaryRestChats: [{ conversation: 'local:default:group:main', until: 2000 }] } });
    const room = (roomId: string, now: number) => computeRoomReplyStatus({
      overview, live, instance, roomId, roomType: 'group', now,
      lastSent: { roomId, at: 900, messageId: 'follow-up', addressed: false },
    });
    assert.match(room('main', 1000).label, /queued/);
    assert.match(room('lounge', 1000).detail, /resting/);
    assert.match(room('main', 2000).detail, /resting/);
  });
});
