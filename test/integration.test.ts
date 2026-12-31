import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, eventRef } from '../src/store.js';
import { callControl, handleControl, serveControl } from '../src/control.js';
import { publicAddress, publicFetch } from '../src/web.js';
import { compactionSplit, estimatedContextTokens, messageTokens } from '../src/context.js';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { event, fixture } from './helpers.js';

test('management socket changes memory state, keeps evidence and rejects obsolete deletion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-control-')); const store = new Store(':memory:');
  const path = join(dir, 'control.sock');
  const server = await serveControl(path, request => handleControl(store, request));
  try {
    if (process.platform !== 'win32') {
      assert.equal(statSync(path).mode & 0o777, 0o600);
    }
    await callControl(path, { args: ['pause'] }); assert.equal(store.settings().paused, true);
    const source = event(store, 'A past experience');
    const saved = store.writeMemory({ kind: 'experience', title: 'A day', content: source.text, importance: 5, sources: [source.id] }, false);
    const generation = store.settings().generation;
    for (const yes of [false, true]) {
      await assert.rejects(callControl(path, { args: ['memory', 'forget', source.id], yes }), /removed|已移除/);
    }
    assert.equal(store.settings().generation, generation);
    await callControl(path, { args: ['memory', 'retire', saved.id] });
    assert.equal(store.memory(saved.id)?.active, false);
    assert.ok(store.event(source.id));
    await callControl(path, { args: ['memory', 'restore', saved.id] });
    assert.equal(store.memory(saved.id)?.active, true);
    await callControl(path, { args: ['life', 'on'] }); assert.equal(store.settings().lifeEnabled, true);
    await callControl(path, { args: ['resume'] }); assert.equal(store.settings().paused, false);
    // A second daemon, of another database, must not take a socket that is still answered; a stale file is replaced.
    await assert.rejects(serveControl(path, () => ({})), /already serving this management socket/);
    await callControl(path, { args: ['pause'] }); assert.equal(store.settings().paused, true);
    const stale = join(dir, 'stale.sock'); writeFileSync(stale, '');
    const next = await serveControl(stale, () => ({ replaced: true }));
    try { assert.deepEqual(await callControl(stale, { args: ['status'] }), { replaced: true }); } finally { await new Promise<void>(resolve => next.close(() => resolve())); }
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('compaction splitting retains complete tool exchanges and identifies the old prefix', () => {
  const old: AgentMessage = { role: 'user', content: 'old'.repeat(2000), timestamp: 1 };
  const assistant = fauxAssistantMessage(fauxToolCall('read_event', { id: 'e:1' }, { id: 't:1' }));
  const result: AgentMessage = { role: 'toolResult', toolCallId: 't:1', toolName: 'read_event', content: [{ type: 'text', text: 'Result' }], isError: false, timestamp: 2 };
  const recent: AgentMessage = { role: 'user', content: 'New observation ', timestamp: 3 };
  const system: AgentMessage = { role: 'system', content: 'Fixed instructions', timestamp: 0 };
  const { removed, kept: trimmed } = compactionSplit([system, old, assistant, result, recent], messageTokens(assistant) + messageTokens(result), 1000, 100);
  assert.ok(removed.includes(old));
  assert.ok(!trimmed.includes(old)); assert.ok(trimmed.includes(assistant)); assert.ok(trimmed.includes(result)); assert.ok(trimmed.includes(recent));
  assert.throws(() => compactionSplit([system, old], 10, 10, 1), /exceed the context budget/);
});

test('large observations can be consumed without losing their source IDs or overflowing the default budget', async () => {
  const f = fixture();
  try {
    const sources = Array.from({ length: 20 }, (_, index) => event(f.store, `Event ${index}: ` + 'long message'.repeat(4000)));
    f.faux.setResponses([context => {
      const serialized = JSON.stringify(context);
      // Each event keeps its ref, and its text is cut short with where to read the rest.
      for (const source of sources) assert.ok(serialized.includes(`${eventRef(source.id)} `) && serialized.includes(`chars; read_event ${eventRef(source.id)}]`));
      assert.ok(estimatedContextTokens(context.messages) < f.cfg.limits.contextTokens - f.cfg.limits.outputReserveTokens - f.cfg.limits.contextSafetyTokens);
      return fauxAssistantMessage('Observe first; read the original source later if needed');
    }]);
    await f.brain.run(f.store.claim(20)!); assert.equal(f.store.processedCount(), 20);
  } finally { f.store.close(); }
});

test('public readers refuse local/private/reserved addresses and non-HTTP protocols', async () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', '::ffff:127.0.0.1', 'fd00::1', '2002:7f00:1::']) assert.equal(publicAddress(address), false, address);
  assert.equal(publicAddress('8.8.8.8'), true); assert.equal(publicAddress('2606:4700:4700::1111'), true);
  // Only two /24 blocks of 192.0.0.0/16 are reserved; the rest is ordinary public space.
  for (const address of ['192.0.0.8', '192.0.2.1', '192.88.99.1']) assert.equal(publicAddress(address), false, address);
  for (const address of ['192.0.78.24', '192.0.66.2']) assert.equal(publicAddress(address), true, address);
  for (const url of ['http://127.0.0.1/', 'http://[::1]/', 'file:///etc/passwd', 'https://user:secret@example.com/']) await assert.rejects(publicFetch(url, { maxBytes: 100, timeoutMs: 1000 }));
});

test('a profile-bound control request never dispatches to another database or an unidentified endpoint', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'control-owner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'control.sock');
  const profile = { configPath: join(dir, 'config.json'), database: join(dir, 'life.sqlite') };
  const received: string[] = [];
  for (const owner of [undefined, { configPath: profile.configPath }, { ...profile, database: join(dir, 'other.sqlite') }, profile]) {
    const server = await serveControl(path, req => {
      if (req.args[0] === 'status') return owner;
      received.push(req.args[0]!);
      return 'matched';
    });
    try {
      const result = callControl(path, { args: ['pause'] }, profile);
      if (owner === profile) assert.equal(await result, 'matched');
      else await assert.rejects(result, /configuration/i);
    } finally {
      server.closeClients();
      await new Promise<void>(done => server.close(() => done()));
    }
  }
  assert.deepEqual(received, ['pause']);
});
