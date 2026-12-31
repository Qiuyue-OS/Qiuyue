import { legacyV04 } from './legacy-v04/store.js';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fauxAssistantMessage as answer, type Message } from '@earendil-works/pi-ai';
import { eventRef, Store, type StoreNotice } from '../src/store.js';
import { containsSensitiveHeaderPattern, redactActionText, redactHeaderFragments } from '../src/store/conversations.js';
import { runtimeActions } from '../src/runtime-context.js';
import { runCli } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { Credentials, createRedactionSecretSource } from '../src/credentials.js';
import { callControl, handleControl, serveControl, type ControlRequest } from '../src/control.js';
import { LifeReader } from '../src/webui/reader.js';
import { WebUi } from '../src/webui/server.js';
import { deferCleanup } from './cleanup.js';
import { event, fixture, toPublishedInboundEvent } from './helpers.js';

const verified = { status: 'success', reasonCode: 'confirmed_remote_effect', evidence: 'Remote log R-429', operator: 'cli' };
const rejected = { status: 'failed', reasonCode: 'rejected_by_remote_before_effect', evidence: 'Rejection ticket R-547', operator: 'webui' };
const chat = 'chat:self:group:general';

const nestedNode = 'Upstream HTTP error: ' + JSON.stringify({
  message: JSON.stringify({ rawHeaders: ['Cookie', 'sid=private-nested', 'X-Trace', 'OK-logline'] }), id: 25,
});
const nestedFetch = 'Fetch: ' + JSON.stringify(JSON.stringify([['Authorization', 'custom private-fetch'], ['X-Trace', 'OK-logline']]));
const clippedHeaders = [
  nestedNode, nestedNode.slice(0, nestedNode.indexOf('private-nested') + 'private-nested'.length + 1),
  nestedFetch, nestedFetch.slice(0, nestedFetch.indexOf('private-fetch') + 'private-fetch'.length),
  JSON.stringify({ headers: [{ value: 'private-reverse', comment: 'x'.repeat(400), name: 'Cookie' }] }).slice(0, 400),
];

function unknown(store: Store, key: string, sources: string[] = [], triggers: string[] = [], result: unknown = { message: 'Connection lost' }) {
  const { action } = store.beginAction(key, 'send', { text: key }, sources, triggers, null, chat);
  store.finishAction(action.id, 'unknown', result);
  return action;
}

test('unknown list is stable, paginated and filterable, and inspection redacts nested credentials and shows triggers', () => {
  const store = new Store(':memory:');
  try {
    const source = event(store);
    const first = unknown(store, 'first');
    const second = unknown(store, 'second');
    const { action } = store.beginAction('secret-key', 'update', {
      headers: { Authorization: 'Bearer private-credential' }, config: '{"password":"private-pass"}', payload: 'safe',
    }, [source.id], [source.id]);
    store.finishAction(action.id, 'unknown', { message: 'Bearer private-header', token: 'private-token', nested: [{ apiKey: 'private-api-key' }] });
    store.beginAction('pending', 'send', { text: 'next' }, []);
    const page = store.listUnknownActions({ limit: 1, offset: 1 });
    assert.equal(page.total, 3);
    assert.deepEqual(page.items.map(item => item.id), [second.id]);
    assert.deepEqual(store.listUnknownActions({ kind: 'send', conversation: chat }).items.map(item => item.id), [second.id, first.id]);
    assert.deepEqual(store.listUnknownActions({ offset: 3 }).items, []);
    assert.throws(() => store.listUnknownActions({ limit: 0 }), /limit/i);
    assert.throws(() => store.listUnknownActions({ offset: -1 }), /offset/i);
    assert.equal(store.inspectActionRedacted('missing'), undefined);
    const detail = store.inspectActionRedacted(action.id)!;
    assert.deepEqual(detail.triggerEventIds, [source.id]);
    assert.deepEqual(detail.resolutions, []);
    assert.match(JSON.stringify(detail), /safe/);
    assert.doesNotMatch(JSON.stringify([store.listUnknownActions(), detail]), /private-|secret-key/);
    store.resolveUnknownAction({ actionId: action.id, ...verified });
    assert.doesNotMatch(JSON.stringify(store.actionById(action.id)?.result), /private-/);
  } finally { store.close(); }
});

test('unknown actions and resolution audits redact whole credential headers while preserving other lines', () => {
  const store = new Store(':memory:');
  try {
    const text = [
      'Request Cookie: session=private-a; csrftoken=private-b; extra=private-c',
      'Set-Cookie: sid=private-d; Path=/; other=private-e',
      'AUTHORIZATION: Bearer private-f, signature=private-g',
      'Proxy-Authorization: Digest username="private-h", response="private-i"',
      'Cookie: "[redacted]"; csrf=private-still-present',
      'token=private-j verified ticket 42',
    ].join('\r\n');
    const { id } = unknown(store, 'headers', [], [], { message: text });
    const inspect = () => handleControl(store, { args: ['actions', 'show', id] });
    const list = handleControl(store, { args: ['actions', 'unknown'] });
    assert.doesNotMatch(JSON.stringify([list, inspect()]), /private-/);
    assert.match(JSON.stringify(list), /verified ticket 42/);
    store.resolveUnknownAction({ actionId: id, ...verified, evidence: text });
    const audit = store.db.prepare('SELECT evidence FROM action_resolutions WHERE action_id=?').get(id)!;
    assert.doesNotMatch(JSON.stringify([audit, store.actionById(id)?.result, inspect()]), /private-/);
    assert.match(String(audit.evidence), /token=\[redacted\] verified ticket 42/);
    // Older audits may have been written before full header redaction.
    store.db.prepare('UPDATE action_resolutions SET evidence=? WHERE action_id=?').run(text, id);
    assert.doesNotMatch(JSON.stringify(inspect()), /private-/);
  } finally { store.close(); }
});

test('escaped logs keep their quoting and harmless fields, and only unfinished unnamed header entries are withheld', () => {
  const clean = redactActionText(nestedNode, []);
  const envelope = JSON.parse(clean.slice(clean.indexOf('{')));
  assert.equal(envelope.id, 25);
  assert.deepEqual(JSON.parse(envelope.message).rawHeaders, ['Cookie', '[redacted]', 'X-Trace', 'OK-logline']);
  assert.deepEqual(JSON.parse(JSON.parse(redactActionText(nestedFetch, []).slice(7))), [
    ['Authorization', '[redacted]'], ['X-Trace', 'OK-logline'],
  ]);
  const single = "Log: '{\\'rawHeaders\\':[\\'Cookie\\',\\'private-single\\',\\'X-Trace\\',\\'OK\\']}'";
  assert.match(redactActionText(single, []), /^Log: '.*\[redacted\].*OK.*'$/);
  for (const text of [...clippedHeaders, single, nestedNode.replaceAll('\\"', '\\u0022'),
    'HTTP: {"headers":[{"value":"private-prefix","name":"Co',
    'HTTP: {"headers":[{"value":"private-prefix","name":" Cookie "}]}',
    'Log: ' + JSON.stringify({ detail: JSON.stringify({ message: JSON.stringify({ rawHeaders: ['Cookie', 'private-triple'] }) }) }),
  ]) {
    assert.ok(containsSensitiveHeaderPattern(text));
    assert.doesNotMatch(redactActionText(text, []), /private-/);
    assert.doesNotMatch(redactHeaderFragments(text), /private-/);
  }
  for (const key of ['headers', 'rawHeaders', 'requestHeaders', 'responseHeaders', 'X-Headers', 'request_headers']) {
    const prefix = '{"' + key + '":[{"name":"X-Trace","value":"OK"},{"value":"visible"},{"val":"private-cut"';
    assert.equal(redactActionText(prefix, []), prefix.replace('private-cut', '[redacted]'));
    assert.equal(redactActionText(prefix + ',"key":"X-Trace","comment":"cut', []), prefix + ',"key":"X-Trace","comment":"cut');
  }
  const harmless = 'Log: ' + JSON.stringify({ message: JSON.stringify({ headers: [{ name: 'X-Trace', value: 'OK' }] }) });
  for (const text of [
    'I found a cookie and a token in the drawer.', 'Header: {"headers":[{"value":"OK"}]}',
    'Other: {"items":[{"value":"OK","comment":"cut', 'Other: {"headers":[],"other":{"value":"OK"',
    harmless, JSON.stringify({ a: { b: { c: { d: { e: { f: harmless } } } } } }),
    'Log: ' + JSON.stringify({ message: JSON.stringify({ headers: [{ key: 'X-Trace', val: 'OK' }] }) }),
  ]) {
    assert.equal(containsSensitiveHeaderPattern(text), false);
    assert.equal(redactActionText(text, []), text);
  }
});

test('old unknown receipts redact paired and serialized headers before list previews, inspection and resolution', () => {
  const store = new Store(':memory:');
  try {
    const pairs = [['Cookie', 'a=private-a; b=private-b'], ['Authorization', 'Digest username="private-u", response="private-r"'], ['Host', 'example.org']];
    const headers = {
      fetch: pairs, rawHeaders: pairs.flat(), har: pairs.map(([name, value]) => ({ name, value })),
      variants: [{ key: 'Set-Cookie', val: 'private-extra' }, { key: 'Proxy-Authorization', value: 'private-proxy' }],
      mixedCase: [{ NAME: 'Cookie', VALUE: 'sid=private-case' }],
      tuple: ['X-Auth-Token', { nested: 'private-nested' }],
      challenge: ['WWW-Authenticate', 'private-challenge', 'Accept', 'text/plain'],
      auth: 'Digest username="private-name", response="private-response"\nTicket 88',
      duplicate: '{"headers":[["Cookie","private-overwritten"]],"headers":[]}',
      untouched: '{ "url": "https:\\/\\/example.org:443", "text": "a\\\":b" }',
      labels: ['public', 'another token', 'still visible'],
    };
    const message = JSON.stringify(headers);
    const { id } = unknown(store, 'old headers', [], [], { headers, message });
    for (let i = 0; i < 11; i++) {
      const next = store.beginAction('new-' + i, 'other', { i }, []).action;
      store.finishAction(next.id, 'success', { ok: true });
    }
    assert.ok(!store.actions(10).some(item => item.id === id));
    const list = handleControl(store, { args: ['actions', 'unknown'] });
    const show = () => handleControl(store, { args: ['actions', 'show', id] });
    assert.ok(!JSON.stringify([list, show()]).includes('private-'), 'header values reached action inspection');
    const result = store.inspectActionRedacted(id)!.action.result as { headers: typeof headers; message: string };
    assert.deepEqual(JSON.parse(result.message), result.headers);
    assert.deepEqual(result.headers.rawHeaders, ['Cookie', '[redacted]', 'Authorization', '[redacted]', 'Host', 'example.org']);
    assert.deepEqual(result.headers.tuple, ['X-Auth-Token', '[redacted]']);
    assert.equal(result.headers.duplicate, '{"headers":[]}');
    assert.equal(result.headers.untouched, headers.untouched);
    assert.deepEqual(result.headers.labels, headers.labels);
    assert.match(result.headers.auth, /Ticket 88/);
    const evidence = JSON.stringify([headers.fetch, headers.rawHeaders, headers.har, headers.duplicate]);
    store.resolveUnknownAction({ actionId: id, ...verified, evidence });
    const audit = store.db.prepare('SELECT evidence FROM action_resolutions WHERE action_id=?').get(id)!;
    assert.ok(!JSON.stringify([audit, store.actionById(id)?.result, show()]).includes('private-'), 'header values persisted after resolution');
  } finally { store.close(); }
});

test('independent messages can prompt identical replies without replaying earlier attempts', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const store = new Store(':memory:');
  try {
    const first = event(store, 'Good night');
    const send = (key: string, triggers: string[]) => store.beginAction(key, 'chat__send', { text: 'Good night' },
      [], triggers, null, first.source!.conversation, true);
    const original = send('original', [first.id]).action;
    t.mock.timers.tick(60_000);
    const followUp = event(store, 'Did you send it?');
    t.mock.timers.tick(86_400_000);
    const other = event(store, 'Elsewhere', 200);
    const next = event(store, 'Another evening');
    assert.equal(send('in-flight', [next.id]).fresh, false);
    store.finishAction(original.id, 'unknown', { message: 'Lost reply' });
    for (const triggers of [[], [first.id], [followUp.id], [other.id], [first.id, next.id]]) {
      assert.equal(send('replay', triggers).action.id, original.id);
    }
    assert.equal(send('original', [next.id]).fresh, false);
    assert.equal(send('new-reply', [next.id]).fresh, true);
    assert.equal(store.actionById(original.id)?.status, 'unknown');
    const write = store.beginAction('post', 'remote__post', {}, [], [first.id]).action;
    store.finishAction(write.id, 'unknown', {});
    assert.equal(store.beginAction('post-again', 'remote__post', {}, [], [next.id]).fresh, false);
  } finally { store.close(); }
});

test('verified outcomes preserve receipts and identity, change deduplication only as confirmed, and survive trace pruning and restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'action-audit-'));
  const path = join(dir, 'life.sqlite');
  let store = new Store(path);
  try {
    const source = event(store);
    const receipt = { message: 'Incomplete', details: { protocol: 'replied', toolError: true, text: 'partial progress', raw: '{  "ref": 42 }\n' } };
    const applied = unknown(store, 'apply', [source.id], [source.id], receipt);
    const refused = unknown(store, 'refuse', [source.id], [source.id]);
    assert.equal(store.beginAction('different', 'send', refused.args, []).fresh, false);
    store.setSetting('paused', true);
    const settings = store.settings(), pending = store.pending(), wakes = store.wakes();
    const notices: StoreNotice[] = [];
    store.subscribe(notice => notices.push(notice));
    const done = store.resolveUnknownAction({ actionId: applied.id, ...verified });
    store.resolveUnknownAction({ actionId: refused.id, ...rejected });
    assert.equal(store.listUnknownActions().total, 0);
    assert.deepEqual(store.settings(), settings);
    assert.equal(store.pending(), pending);
    assert.deepEqual(store.wakes(), wakes);
    assert.deepEqual(notices.map(n => n.kind === 'trace' ? n.name : n.kind), ['action_resolved', 'action', 'action_resolved', 'action']);
    assert.doesNotMatch(JSON.stringify([notices, store.logs()]), /R-429|R-547/);
    const settled = store.actionById(applied.id)!;
    assert.deepEqual(settled, { ...applied, status: 'success', result: { originalResult: receipt, resolution: done.resolution } });
    assert.deepEqual(store.beginAction('same-trigger', 'send', applied.args, [], [source.id]), { action: settled, fresh: false });
    assert.equal(store.beginAction('different', 'send', refused.args, [], [source.id]).fresh, true);
    store.finishAction(applied.id, 'failed', { message: 'Late callback' });
    assert.deepEqual(store.actionById(applied.id), settled);
    store.retain(1, Date.now() + 2 * 86_400_000);
    assert.deepEqual(store.logs(), []);
    store.close(); store = new Store(path);
    const detail = store.inspectActionRedacted(applied.id)!;
    assert.deepEqual(detail.triggerEventIds, [source.id]);
    assert.deepEqual(detail.resolutions, [{ ...done.resolution, actionId: applied.id, beforeStatus: 'unknown', evidence: verified.evidence }]);
    assert.equal(store.inspectActionRedacted(refused.id)?.resolutions[0]?.afterStatus, 'failed');
    assert.deepEqual(store.actionById(applied.id), settled);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('resolution rejects ambiguous and incompatible reasons, invalid evidence and operators, and every non-unknown status', () => {
  const store = new Store(':memory:');
  try {
    const action = unknown(store, 'open');
    const resolve = (overrides: Partial<typeof verified>) => store.resolveUnknownAction({ actionId: action.id, ...verified, ...overrides });
    for (const reasonCode of ['timeout', 'not_found', 'retryable', 'partial_effect', rejected.reasonCode, 'toString']) assert.throws(() => resolve({ reasonCode }), /reason/i);
    assert.throws(() => resolve({ evidence: '🌙'.repeat(1001) }), /evidence/i);
    for (const operator of ['', ' ', 'a'.repeat(65)]) assert.throws(() => resolve({ operator }), /operator/i);
    for (const status of ['pending', 'unknown', 'toString']) assert.throws(() => resolve({ status }), /status/i);
    assert.throws(() => resolve({ status: 'failed' }), /reason/i);
    assert.equal(store.actionById(action.id)?.status, 'unknown');
    assert.deepEqual(store.inspectActionRedacted(action.id)?.resolutions, []);
    const pending = store.beginAction('pending', 'send', { text: 'pending' }, []).action;
    const failed = unknown(store, 'failed');
    store.resolveUnknownAction({ actionId: failed.id, ...rejected, reasonCode: 'confirmed_no_remote_effect' });
    resolve({ reasonCode: 'duplicate_already_applied', evidence: '🌙'.repeat(1000) });
    for (const actionId of [pending.id, action.id, failed.id, 'missing']) {
      assert.throws(() => store.resolveUnknownAction({ actionId, ...verified }), /only unknown/i);
    }
    assert.deepEqual(store.actionById(pending.id), pending);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM action_resolutions').get()!.n, 2);
  } finally { store.close(); }
});

test('a failed audit or trace insert rolls back the outcome, audit and all notifications', () => {
  const store = new Store(':memory:');
  try {
    const { id } = unknown(store, 'blocked');
    const before = store.actionById(id);
    const notices: StoreNotice[] = [];
    store.subscribe(notice => notices.push(notice));
    for (const table of ['action_resolutions', 'trace']) {
      store.db.exec(`CREATE TRIGGER prohibit BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'cannot record'); END`);
      assert.throws(() => store.resolveUnknownAction({ actionId: id, ...verified }), /cannot record/);
      store.db.exec('DROP TRIGGER prohibit');
      assert.deepEqual(store.actionById(id), before);
      assert.deepEqual(store.inspectActionRedacted(id)?.resolutions, []);
      assert.deepEqual(notices, []);
    }
  } finally { store.close(); }
});

test('forget clears evidence for sources, triggers, and references in private notes, preserving audit metadata and pre-existing redaction', () => {
  const store = new Store(':memory:');
  try {
    const source = event(store, 'private marker');
    const memory = store.writeMemory({ kind: 'note', title: 'source', content: source.text, importance: 4, sources: [source.id] }, false);
    const cited = unknown(store, 'cited', [memory.id]);
    const trigger = unknown(store, 'trigger', [], [source.id]);
    const already = unknown(store, 'already', [source.id]);
    const pending = store.beginAction('pending', 'send', { text: source.text }, [source.id]).action;
    const separate = unknown(store, 'separate');
    const reference = unknown(store, 'reference');
    const short = unknown(store, 'short');
    const quoted = unknown(store, 'quoted');
    for (const action of [cited, trigger, separate]) store.resolveUnknownAction({ actionId: action.id, ...verified });
    store.resolveUnknownAction({ actionId: reference.id, ...verified, evidence: 'See ' + memory.id });
    store.resolveUnknownAction({ actionId: short.id, ...verified, evidence: 'See ' + eventRef(source.id) });
    store.resolveUnknownAction({ actionId: quoted.id, ...verified, evidence: 'Log excerpt “' + source.text + '”' });
    const before = store.inspectActionRedacted(cited.id)!.resolutions[0];
    legacyV04(store).forget(memory.id);
    store.recover();
    for (const action of [already, pending]) store.resolveUnknownAction({ actionId: action.id, ...rejected });
    for (const action of [cited, trigger, already, pending]) assert.deepEqual(store.actionById(action.id)?.result, { redacted: true });
    for (const action of [cited, trigger, already, pending, reference, short, quoted]) {
      assert.equal(store.inspectActionRedacted(action.id)?.resolutions[0]?.evidence, '[redacted]');
    }
    assert.deepEqual(store.inspectActionRedacted(cited.id)?.resolutions, [{ ...before, evidence: '[redacted]' }]);
    assert.equal(store.inspectActionRedacted(separate.id)?.resolutions[0]?.evidence, verified.evidence);
  } finally { store.close(); }
});

test('forget redacts independent quotations of a memory title, content and description without changing audit metadata', () => {
  const store = new Store(':memory:');
  try {
    const source = event(store, 'A different source');
    const memory = store.writeMemory({
      kind: 'experience', title: 'Private rehearsal schedule', content: 'A separate account of the event',
      description: 'Violin lessons with Lin', importance: 5, sources: [source.id],
    }, false);
    const show = (id: string) => handleControl(store, { args: ['actions', 'show', id] }) as NonNullable<ReturnType<Store['inspectActionRedacted']>>;
    const audit = (id: string) => store.db.prepare('SELECT * FROM action_resolutions WHERE action_id=?').get(id)!;
    const actions = [memory.title, memory.content, memory.description].map((quote, i) => {
      const { id } = unknown(store, 'unrelated-' + i);
      const evidence = 'Operator verified ' + quote + ' in the log';
      store.resolveUnknownAction({ actionId: id, ...verified, evidence });
      const before = show(id);
      assert.equal(before.resolutions[0]?.evidence, evidence);
      return { id, before, row: audit(id) };
    });
    legacyV04(store).forget(memory.id);
    for (const { id, before, row } of actions) {
      assert.deepEqual(show(id), { ...before, resolutions: [{ ...before.resolutions[0], evidence: '[redacted]' }] });
      assert.deepEqual({ ...audit(id) }, { ...row, evidence: '[redacted]' });
    }
  } finally { store.close(); }
});

test('a short forgotten title must be quoted or match the whole evidence', () => {
  const store = new Store(':memory:');
  try {
    const memory = store.writeMemory({ kind: 'note', title: 'log', content: 'A private note', importance: 4, sources: [event(store).id] }, false);
    const ids = ['log', 'Ticket “log”', 'Remote log R-429'].map(evidence => {
      const { id } = unknown(store, evidence);
      store.resolveUnknownAction({ actionId: id, ...verified, evidence });
      return id;
    });
    legacyV04(store).forget(memory.id);
    assert.deepEqual(ids.map(id => store.inspectActionRedacted(id)!.resolutions[0]?.evidence),
      ['[redacted]', '[redacted]', 'Remote log R-429']);
  } finally { store.close(); }
});

test('forget still finds sent messages and quotes inside a resolved original receipt', () => {
  const store = new Store(':memory:');
  try {
    const source = store.receive(toPublishedInboundEvent({
      key: crypto.randomUUID(), kind: 'message', text: 'private text', conversation: { type: 'group', id: 'general' },
      messageId: '42', payload: {},
    }, { platform: 'chat', accountId: 'self' }, 'sample'))!;
    const sent = unknown(store, 'sent', [], [], { message_id: 42, text: source.text });
    const quote = unknown(store, 'quote', [], [], { message_id: 55, reply_to_message: { message_id: 42, text: source.text } });
    const imitation = unknown(store, 'imitation', [], [], { message_id: 42, text: source.text, originalResult: {}, resolution: {} });
    for (const action of [sent, quote]) store.resolveUnknownAction({ actionId: action.id, ...verified });
    legacyV04(store).forget(source.id);
    assert.deepEqual(store.actionById(sent.id)?.result, { redacted: true });
    assert.deepEqual(store.actionById(imitation.id)?.result, { redacted: true });
    assert.deepEqual((store.actionById(quote.id)?.result as any).originalResult, { message_id: 55 });
    for (const action of [sent, quote]) assert.equal(store.inspectActionRedacted(action.id)?.resolutions[0]?.evidence, '[redacted]');
  } finally { store.close(); }
});

test('only audited successful sends can supply a nested message ID and its original sources', () => {
  const store = new Store(':memory:');
  const account = { platform: 'chat', accountId: 'self' };
  try {
    const source = event(store);
    const sent = unknown(store, 'sent', [source.id], [], { message_id: 45 });
    const rejectedSend = unknown(store, 'rejected', [source.id], [], { message_id: 47 });
    const { action } = store.beginAction('imitation', 'send', { text: 'other' }, [], [], null, chat);
    store.finishAction(action.id, 'success', { originalResult: { message_id: 46 }, resolution: {} });
    assert.equal(store.sentMessage(45, account), false);
    store.resolveUnknownAction({ actionId: sent.id, ...verified });
    store.resolveUnknownAction({ actionId: rejectedSend.id, ...rejected });
    assert.equal(store.sentMessage('45', account), true);
    assert.equal(store.sentMessage(45, { ...account, accountId: 'other' }), false);
    assert.deepEqual(store.sentMessageSources('45', account, chat), [source.id]);
    assert.deepEqual(store.sentMessageSources(45, account, 'chat:self:group:other'), []);
    assert.equal(store.sentMessage(46, account), false);
    assert.equal(store.sentMessage(47, account), false);
    legacyV04(store).forget(source.id);
    assert.equal(store.sentMessage(45, account), false);
  } finally { store.close(); }
});

test('forget follows legacy getUpdates arrays inside resolved receipts and respects the Telegram account', () => {
  const store = new Store(':memory:');
  try {
    const account = { platform: 'telegram', accountId: '900' };
    store.bindPlatformAccount('tg_main', account);
    store.bindPlatformAccount('tg_other', { ...account, accountId: '901' });
    const source = store.receive(toPublishedInboundEvent({
      key: crypto.randomUUID(), kind: 'message', text: 'legacy marker', conversation: { type: 'group', id: '15' },
      messageId: '42', payload: {},
    }, account, 'tg_main'))!;
    const receipt = [{ update_id: 7, message: { chat: { type: 'group', id: 15 }, message_id: 42, text: source.text } }];
    const [main, other] = ['tg_main', 'tg_other'].map(instance => {
      const { action } = store.beginAction(instance, instance + '__getUpdates', {}, []);
      store.finishAction(action.id, 'unknown', receipt);
      store.resolveUnknownAction({ actionId: action.id, ...verified });
      return action.id;
    });
    const pinned = [{ update_id: 8, message: { chat: { type: 'group', id: 15 }, message_id: 43, pinned_message: receipt[0]!.message } }];
    const bare = store.beginAction('bare', 'tg_main__getUpdates', { offset: 8 }, []).action;
    store.finishAction(bare.id, 'success', pinned);
    const resolved = store.beginAction('resolved', 'tg_main__getUpdates', { offset: 9 }, []).action;
    store.finishAction(resolved.id, 'unknown', pinned);
    store.resolveUnknownAction({ actionId: resolved.id, ...verified });
    const imitation = store.beginAction('unverified', 'tg_main__getUpdates', { offset: 10 }, []).action;
    store.finishAction(imitation.id, 'success', { originalResult: receipt });
    legacyV04(store).forget(source.id);
    assert.deepEqual(store.actionById(main!)?.result, { redacted: true });
    assert.equal(store.inspectActionRedacted(main!)?.resolutions[0]?.evidence, '[redacted]');
    for (const { id } of [resolved, bare]) assert.deepEqual(store.actionById(id)?.result, { redacted: true });
    assert.deepEqual(store.actionById(imitation.id)?.result, { originalResult: receipt });
    assert.deepEqual((store.actionById(other!)?.result as any).originalResult, receipt);
    assert.equal(store.inspectActionRedacted(other!)?.resolutions[0]?.evidence, verified.evidence);
  } finally { store.close(); }
});

test('old unknowns stay in the ledger and tool-supplied resolutions are never trusted', () => {
  const store = new Store(':memory:');
  try {
    for (let n = 0; n < 13; n++) unknown(store, 'older-' + n, [], [], { text: 'x'.repeat(10000) });
    for (let n = 0; n < 10; n++) {
      const { action } = store.beginAction('new-' + n, 'send', { n }, []);
      store.finishAction(action.id, 'success', { originalResult: null, resolution: { reasonCode: 'confirmed_remote_effect' } });
    }
    const snapshot = runtimeActions(store);
    assert.equal(snapshot.length, 10);
    assert.ok(snapshot.every(item => item.status === 'success'));
    assert.equal(store.listUnknownActions().total, 13);
    assert.ok(!snapshot.some(item => 'resolvedByOperator' in item));
    assert.ok(JSON.stringify(snapshot).length < 10000);
  } finally { store.close(); }
});

test('after restart the next runtime_data delta refreshes shown unknowns beyond ten newer actions without private evidence', async () => {
  const f = fixture();
  const updates = (messages: Message[]) => messages.flatMap(message =>
    message.role === 'user' && typeof message.content === 'string' && message.content.startsWith('<runtime_data>')
      ? [JSON.parse(message.content.slice('<runtime_data>'.length, message.content.lastIndexOf('</runtime_data>')))] : []);
  try {
    const older = unknown(f.store, 'old');
    const another = unknown(f.store, 'another');
    event(f.store, 'Before verification');
    f.faux.setResponses([context => {
      const snapshot = updates(context.messages).at(-1);
      assert.equal(snapshot.format, 'snapshot');
      assert.equal(snapshot.actualActions.length, 2);
      assert.equal(snapshot.actualActions.find((a: any) => a.id === older.id).status, 'unknown');
      return answer('Wait for verification');
    }]);
    await f.brain.run(f.store.claim(10)!);
    for (let n = 0; n < 12; n++) {
      const { action } = f.store.beginAction('new-' + n, 'send', { n }, []);
      f.store.finishAction(action.id, 'success', { ok: true });
    }
    f.restart();
    f.store.resolveUnknownAction({ actionId: older.id, ...verified, operator: 'private-name' });
    f.store.resolveUnknownAction({ actionId: another.id, ...rejected });
    assert.equal(f.store.pending(), 0);
    event(f.store, 'After verification');
    f.faux.setResponses([context => {
      const delta = updates(context.messages).at(-1);
      assert.equal(delta.format, 'delta');
      assert.equal(delta.actualActions.upsert.filter((a: any) => a.resolvedByOperator).length, 2);
      for (const [action, decision] of [[older, verified], [another, rejected]] as const) {
        assert.deepEqual(delta.actualActions.upsert.find((a: any) => a.id === action.id), {
          id: action.id, kind: action.kind, createdAt: action.createdAt, status: decision.status,
          resolvedByOperator: true, reasonCode: decision.reasonCode,
        });
      }
      assert.doesNotMatch(JSON.stringify(context.messages), /R-429|R-547|private-name/);
      return answer('Noted');
    }]);
    await f.brain.run(f.store.claim(10)!);
    event(f.store, 'No new outcomes');
    f.faux.setResponses([context => {
      assert.equal(updates(context.messages).filter(update => update.actualActions).length, 2);
      return answer('No change');
    }]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(f.sent, []);
  } finally { f.store.close(); }
});

function managementFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'action-control-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, raw.personaFile), 'Test persona');
  writeFileSync(configPath, JSON.stringify(raw));
  const config = loadConfig(configPath);
  const secret = 'private-credential-value';
  writeFileSync(config.credentialsFile, JSON.stringify({ version: 1, credentials: { TEST_ACTION_SECRET: secret }, changes: [] }));
  return { config, configPath, secret };
}

test('CLI actions remove prefixed and truncated header values from receipts and resolution evidence', async t => {
  const { config, configPath } = managementFixture(t);
  const store = new Store(config.database);
  const tail = 'x'.repeat(10000);
  const escapedTail = '\\"'.repeat(5000);
  const fragments = [
    'Upstream HTTP error: [["Cookie","sid=private-fetch; other=private-second"],["Host","example.org"]]',
    'Response: {"rawHeaders":["Date","today","Set-Cookie","sid=private-node, path=/' + tail,
    String.raw`[["Proxy-Authorization","Digest username=\"private-user\", response=\"private-response` + escapedTail,
    '{"headers":[{"name":"Cookie","value":"sid=private-har; csrf=private-csrf' + tail,
    "Upstream: {'val':'private-reverse','key':'X-Access-Token'",
    'Payload: {"private_key":"private-key with spaces' + tail,
    'HAR: {"name":"Cookie","comment":"Keep this","value":"sid=private-comment"}',
    'HAR: {"value":"sid=private-reversed","comment":"Keep this","name":"Cookie',
    'HAR: {"name":"Cookie","comment":{"tag":"Visible"},"value":"sid=private-meta"}',
    'Failure: {"Cookie": sid=private-one, csrf=private-two}',
    'Fetch: [["Cookie","sid=private-line\nFetch: [["Set-Cookie","sid=private-line-two',
    'Raw: {"rawHeaders":["Cook\\u0069e","sid=private-encoded"]}',
    'Failure: {"sessionKey":"private-backslash\\',
    ...clippedHeaders,
  ];
  const actions = fragments.map((fragment, i) => unknown(store, 'fragment-' + i, [], [], {
    message: 'Ticket 88 ' + fragment,
  }));
  store.close();
  const cli = async (...args: string[]) => {
    let output = '';
    await runCli(['--config', configPath, 'actions', ...args], { log: text => { output = text; } });
    assert.ok(!output.includes('private-'), `${args[0]} exposed a header value`);
    return JSON.parse(output);
  };
  const page = await cli('unknown');
  assert.equal(page.items.length, actions.length);
  for (const item of page.items) assert.match(item.resultSummary, /Ticket 88 .*\[redacted\]/);
  for (const [i, { id }] of actions.entries()) {
    const detail = await cli('show', id);
    if (!i) assert.match(detail.action.result.message, /example\.org/);
    if (fragments[i]!.includes('Keep this')) assert.match(detail.action.result.message, /"comment":"Keep this"/);
    const evidence = 'A cookie and a token were on the table. ' + fragments[i]!.slice(0, 900);
    await cli('resolve', id, '--status', 'success', '--reason', verified.reasonCode, '--evidence', evidence);
    assert.match((await cli('show', id)).resolutions[0].evidence, /A cookie and a token were on the table\. .*\[redacted\]/);
  }
  const reopened = new Store(config.database);
  try {
    const rows = reopened.db.prepare('SELECT evidence, result FROM action_resolutions JOIN actions ON actions.id=action_id').all();
    assert.equal(rows.length, actions.length);
    assert.ok(!JSON.stringify(rows).includes('private-'), 'stored receipt or audit retained a header value');
  } finally { reopened.close(); }
});

test('the offline CLI lists, inspects and resolves under the lease, and restricts action flags and reasons', async t => {
  const { config, configPath, secret } = managementFixture(t);
  const store = new Store(config.database);
  const first = unknown(store, 'first', [], [], { message: 'No receipt ' + secret });
  unknown(store, 'next');
  store.setSetting('paused', true);
  store.close();
  const cli = async (...args: string[]) => {
    let output = '';
    await runCli(['--config', configPath, ...args], { log: text => { output = text; } });
    return output;
  };
  const help = await cli('help');
  for (const name of ['actions unknown', 'actions show', 'actions resolve']) assert.ok(help.includes(name));
  const resolveHelp = await cli('actions', 'resolve', '--help');
  for (const name of [verified.reasonCode, rejected.reasonCode]) assert.ok(resolveHelp.includes(name));
  for (const flag of ['--status', '--reason', '--evidence', '--limit', '--offset']) {
    await assert.rejects(cli('status', flag, 'input'), /only available for actions/);
  }
  await assert.rejects(cli('actions', 'show', first.id, '--evidence', 'input'), /only available for actions resolve/);
  await assert.rejects(cli('actions', 'unknown', '--limit', '1.5'), /integer/);
  await assert.rejects(cli('actions', 'resolve', first.id, '--status', 'failed', '--reason', 'timeout', '--evidence', 'unverified'), /reason code/i);
  const page = JSON.parse(await cli('actions', 'unknown', '--limit', '1', '--offset', '1'));
  assert.equal(page.total, 2);
  assert.deepEqual(page.items.map((item: any) => item.id), [first.id]);
  const next = JSON.parse(await cli('actions', 'unknown')).items[0].id;
  const decision = JSON.parse(await cli('actions', 'resolve', next, '--status', 'failed'));
  assert.equal(decision.resolution.reasonCode, 'confirmed_no_remote_effect');
  assert.equal(JSON.parse(await cli('actions', 'show', next)).resolutions[0].evidence, '');
  assert.doesNotMatch(JSON.stringify(page), /private-credential-value/);
  assert.doesNotMatch(await cli('actions', 'show', first.id), /private-credential-value/);
  const result = JSON.parse(await cli('actions', 'resolve', first.id, '--status', 'success', '--reason', verified.reasonCode, '--evidence', verified.evidence));
  assert.equal(result.status, 'success');
  const detail = JSON.parse(await cli('actions', 'show', first.id));
  assert.equal(detail.resolutions[0].operator, 'cli');
  assert.equal(detail.resolutions[0].evidence, verified.evidence);
  assert.doesNotMatch(JSON.stringify(detail), /private-credential-value/);
  const reopened = new Store(config.database);
  try {
    assert.equal(reopened.settings().paused, true);
    assert.equal(reopened.setting('daemon', null), null);
    assert.doesNotMatch(JSON.stringify(reopened.actionById(first.id)), /private-credential-value/);
  } finally { reopened.close(); }
});

for (const online of [false, true]) test(`the ${online ? 'online' : 'offline'} CLI hides both credential sources in receipts and stored audit evidence`, async t => {
  const { config, configPath, secret } = managementFixture(t);
  const previous = process.env;
  const active = 'private-active-credential';
  process.env = { ...previous, TEST_ACTION_SECRET: active };
  deferCleanup(t, () => { process.env = previous; });
  const store = new Store(config.database);
  deferCleanup(t, () => store.close());
  const message = `Ticket 88 ${secret} ${active}`;
  const { id } = unknown(store, 'overridden', [], [], { message });
  if (online) {
    const server = await serveControl(config.socket, request => handleControl(store, request, undefined, undefined, { config, configPath }));
    deferCleanup(t, async () => {
      server.closeClients();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
  }
  const cli = async (...args: string[]) => {
    let output = '';
    await runCli(['--config', configPath, 'actions', ...args], { log: text => { output = text; } });
    assert.ok(!output.includes(secret) && !output.includes(active), `${args[0]} exposed a credential`);
    return JSON.parse(output);
  };
  const safe = 'Ticket 88 [redacted] [redacted]';
  assert.equal((await cli('unknown')).items[0].resultSummary, safe);
  assert.equal((await cli('show', id)).action.result.message, safe);
  assert.equal((await cli('resolve', id, '--status', 'success', '--reason', verified.reasonCode, '--evidence', message)).status, 'success');
  assert.equal((await cli('show', id)).resolutions[0].evidence, safe);
  assert.equal(store.db.prepare('SELECT evidence FROM action_resolutions WHERE action_id=?').get(id)!.evidence, safe);
  assert.ok(!JSON.stringify(store.actionById(id)?.result).includes('private-'));
});

test('offline pause still works and withholds receipts when the credential file cannot be parsed', async t => {
  const { config, configPath, secret } = managementFixture(t);
  const store = new Store(config.database);
  const { id } = unknown(store, secret, [], [], { message: secret });
  store.close();
  writeFileSync(config.credentialsFile, '{');
  for (const command of ['pause', 'status']) {
    let output = '';
    await runCli(['--config', configPath, command], { log: text => { output = text; } });
    assert.ok(!output.includes(secret));
    const status = JSON.parse(output);
    assert.equal(status.paused, true);
    assert.equal(status.actions[0].id, id);
    assert.equal(status.actions[0].status, 'unknown');
  }
});

test('online CLI resolves using startup, hot-loaded and current credentials even after another replacement', async t => {
  const { config, configPath, secret } = managementFixture(t);
  const initial = new Credentials({ file: config.credentialsFile });
  const live = createRedactionSecretSource(() => config, initial.paths, initial);
  const store = new Store(config.database);
  deferCleanup(t, () => store.close());
  const server = await serveControl(config.socket, request => handleControl(store, request, undefined, undefined, {
    config, configPath, redactionSecrets: live,
  }));
  deferCleanup(t, async () => {
    server.closeClients();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  initial.set('TEST_ACTION_SECRET', 'private-loaded', initial.revision);
  const loaded = new Credentials(initial.paths);
  live(loaded);
  loaded.set('TEST_ACTION_SECRET', 'private-current', loaded.revision);
  const evidence = `Ticket 51 ${secret} private-loaded private-current`;
  const { id } = unknown(store, 'rotated', [], [], { message: evidence });
  const cli = async (...args: string[]) => {
    let output = '';
    await runCli(['--config', configPath, 'actions', ...args], { log: text => { output = text; } });
    assert.ok(!output.includes('private-'), `${args[0]} exposed an old or rotated credential`);
    return JSON.parse(output);
  };
  const safe = 'Ticket 51 [redacted] [redacted] [redacted]';
  assert.equal((await cli('unknown')).items[0].resultSummary, safe);
  assert.equal((await cli('show', id)).action.result.message, safe);
  assert.equal((await cli('resolve', id, '--status', 'success', '--reason', verified.reasonCode, '--evidence', evidence)).status, 'success');
  assert.equal((await cli('show', id)).resolutions[0].evidence, safe);
  assert.equal(store.db.prepare('SELECT evidence FROM action_resolutions WHERE action_id=?').get(id)!.evidence, safe);
  assert.ok(!JSON.stringify(store.actionById(id)?.result).includes('private-'));
});

test('the management socket preserves large multibyte receipts across stream chunks', async t => {
  const { config } = managementFixture(t);
  const store = new Store(config.database);
  const socket = await serveControl(config.socket, request => handleControl(store, request));
  try {
    const text = '核实🌙'.repeat(35000);
    const { id } = unknown(store, 'large', [], [], { text });
    const inspected = await callControl(config.socket, { args: ['actions', 'show', id] }) as any;
    assert.ok(inspected.action.result.text === text, 'the entire receipt must round-trip unchanged');
  } finally {
    socket.closeClients();
    await new Promise<void>(resolve => socket.close(() => resolve()));
    store.close();
  }
});

test('legacy read-only inspection works before a writer adds the audit table', t => {
  const { config } = managementFixture(t);
  const store = new Store(config.database);
  try {
    const action = unknown(store, 'legacy');
    store.db.exec('DROP TABLE action_resolutions');
    const reader = new LifeReader(config.database);
    assert.equal(reader.listUnknownActions().total, 1);
    assert.deepEqual(reader.actionDetail(action.id)?.resolutions, []);
    assert.equal(store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='action_resolutions'").get(), undefined);
  } finally { store.close(); }
});

async function webFixture(t: TestContext) {
  const { config, configPath, secret } = managementFixture(t);
  const store = new Store(config.database);
  deferCleanup(t, () => store.close());
  const token = 'private-test-webui-bearer';
  const web = new WebUi(configPath, token, WebUi.paths(configPath));
  deferCleanup(t, () => web.closeAsync());
  const server = await web.listen('127.0.0.1', 0);
  deferCleanup(t, async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const request = async (path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const commands: ControlRequest[] = [];
  const start = async () => {
    const daemon = await serveControl(config.socket, req => {
      if (req.args[0] === 'actions') commands.push(req);
      return handleControl(store, req, undefined, undefined, { config, configPath });
    });
    deferCleanup(t, async () => {
      daemon.closeClients();
      await new Promise<void>(resolve => daemon.close(() => resolve()));
    });
  };
  return { store, request, commands, start, secret, url, token };
}

test('WebUI cleans escaped and clipped old receipts and pasted evidence for an unrelated clean receipt', async t => {
  const { store, request, start } = await webFixture(t);
  const receipts = clippedHeaders.map((message, i) => unknown(store, 'legacy-' + i, [], [], { message }));
  const check = async () => {
    const page = await request('/api/actions/unknown');
    assert.equal(page.body.total, receipts.length);
    assert.doesNotMatch(JSON.stringify(page), /private-/);
    for (const { id } of receipts) {
      const detail = await request('/api/actions/' + encodeURIComponent(id));
      assert.equal(detail.body.action.status, 'unknown');
      assert.match(detail.body.action.result.message, /\[redacted\]/);
      assert.doesNotMatch(JSON.stringify(detail), /private-/);
    }
  };
  await check();
  await start();
  await check();
  for (const [index, fragment] of clippedHeaders.entries()) {
    const action = unknown(store, 'clean-' + index);
    const evidence = 'We found a cookie and a token. ' + fragment;
    const saved = await request('/api/actions/' + encodeURIComponent(action.id) + '/resolve', { ...verified, evidence });
    assert.equal(saved.status, 200);
    const row = store.db.prepare('SELECT evidence FROM action_resolutions WHERE action_id=?').get(action.id)!;
    assert.match(String(row.evidence), /We found a cookie and a token\..*\[redacted\]/);
    assert.doesNotMatch(JSON.stringify(row), /private-/);
  }
});

test('a verified result needs only its status and retains the original receipt', async t => {
  const { store, request, start } = await webFixture(t);
  const action = unknown(store, 'status-only');
  await start();
  const path = '/api/actions/' + encodeURIComponent(action.id);
  assert.equal((await request(path + '/resolve', { status: 'success' })).status, 200);
  const detail = (await request(path)).body;
  assert.equal(detail.action.result.originalResult.message, 'Connection lost');
  assert.equal(detail.resolutions[0].reasonCode, 'confirmed_remote_effect');
  assert.equal(detail.resolutions[0].evidence, '');
});

test('WebUI reads only, rejects offline writes, and forwards verified resolution exactly once through the daemon while paused', async t => {
  const { store, request, commands, start, secret } = await webFixture(t);
  const action = unknown(store, 'web', [], [], { message: 'Lost ' + secret, cookie: 'private-cookie' });
  store.setSetting('paused', true);
  const path = '/api/actions/' + encodeURIComponent(action.id);
  const list = await request('/api/actions/unknown?limit=1&offset=0');
  assert.equal(list.status, 200);
  assert.equal(list.body.total, 1);
  assert.equal(list.body.items[0].id, action.id);
  const before = await request(path);
  assert.equal(before.status, 200);
  assert.equal(before.body.action.status, 'unknown');
  assert.doesNotMatch(JSON.stringify([before, list, await request('/api/health')]), /private-credential-value|private-cookie/);
  assert.equal((await request('/api/actions/missing')).status, 404);
  assert.equal((await request('/api/actions/unknown?limit=-1')).status, 400);
  const offline = await request(path + '/resolve', rejected);
  assert.equal(offline.status, 409);
  assert.match(offline.body.error, /CLI/);
  assert.equal(store.actionById(action.id)?.status, 'unknown');
  assert.deepEqual(store.inspectActionRedacted(action.id)?.resolutions, []);
  await start();
  assert.equal((await request(path + '/resolve', { ...rejected, reasonCode: 'not_found' })).status, 400);
  assert.equal((await request(path + '/resolve', { ...rejected, evidence: {} })).status, 400);
  assert.equal(commands.length, 0);
  const response = await request(path + '/resolve', { ...rejected, operator: 'spoofed' });
  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'failed');
  const after = await request(path);
  assert.equal(after.body.resolutions[0].operator, 'webui');
  assert.equal(after.body.resolutions[0].evidence, rejected.evidence);
  assert.equal((await request('/api/actions/unknown')).body.total, 0);
  assert.deepEqual(commands, [
    { args: ['actions', 'resolve', action.id, '--status', 'failed', '--reason', rejected.reasonCode, '--evidence', rejected.evidence], operator: 'webui' },
    { args: ['actions', 'show', action.id] },
    { args: ['actions', 'unknown', '--limit', '20', '--offset', '0'] },
  ]);
  assert.equal(store.settings().paused, true);
  assert.equal(store.pending(), 0);
  assert.equal((await request(path + '/resolve', verified)).status, 409);
  assert.equal(store.inspectActionRedacted(action.id)?.resolutions.length, 1);
});
