import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { BlockList, connect } from 'node:net';
import test, { type TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { deferCleanup } from '../helpers/cleanup.js';

test('CLI startup respects an explicit address timeout, even the Node default, from argv or NODE_OPTIONS', () => {
  const flag = '--network-family-autoselection-attempt-timeout';
  for (const [args, options, expected] of [
    [[], '', 1500],
    [[flag + '=250'], '', 250],
    [[], '--no-warnings ' + flag + '=250', 250],
    [[flag, '2100'], '', 2100],
    [[], `"${flag}=725"`, 725],
  ] as const) {
    const child = spawnSync(process.execPath, [...args, '--import', 'tsx', '--input-type=module', '-e', `
      import './src/cli.ts';
      import { getDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
      console.log(getDefaultAutoSelectFamilyAttemptTimeout());
    `], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: options } });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(Number(child.stdout), expected);
  }
});

// On Linux a backlog of one holds two established connections. Stop the
// listener accepting them so that the kernel drops further SYNs on loopback.
async function fullQueues(t: TestContext) {
  // Node's test runner adds an explicit =250 to the test child's execArgv.
  // Exercise the same startup as a CLI launched without that operator flag.
  t.mock.property(process, 'execArgv', []);
  t.mock.property(process, 'env', { ...process.env, NODE_OPTIONS: '' });
  await import('../../src/cli.js');

  const gate = new Int32Array(new SharedArrayBuffer(4));
  const release = () => { Atomics.store(gate, 0, 1); Atomics.notify(gate, 0); };
  const listener = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { createServer } = require('node:net');
    const listen = (host, port = 0) => new Promise(resolve => {
      const server = createServer(socket => socket.end());
      server.listen({ host, port, backlog: 1 }, () => resolve(server.address().port));
    });
    (async () => {
      const port = await listen('127.0.0.1');
      await listen('127.0.0.2', port);
      parentPort.postMessage(port);
      Atomics.wait(workerData, 0, 0, 8000);
    })();
  `, { eval: true, execArgv: [], workerData: gate });
  deferCleanup(t, async () => { release(); await listener.terminate(); });
  const [port] = await once(listener, 'message');
  const hosts = ['127.0.0.1', '127.0.0.2'];
  const fillers = hosts.flatMap(host => [connect({ host, port }), connect({ host, port })]);
  deferCleanup(t, () => { for (const socket of fillers) socket.destroy(); });
  await Promise.all(fillers.map(socket => once(socket, 'connect')));

  // Force both IPv6 attempts to fail immediately regardless of IPv6 routes.
  const blockList = new BlockList();
  blockList.addSubnet('2001:db8::', 32, 'ipv6');
  const addresses = hosts.flatMap((address, index) => [
    { address, family: 4 }, { address: '2001:db8::' + (index + 1), family: 6 },
  ]);
  const started = performance.now();
  const socket = connect({ host: 'slow.invalid', port, autoSelectFamily: true, blockList, lookup: (_, __, done) => done(null, addresses) });
  deferCleanup(t, () => { socket.destroy(); });
  return { socket, release, elapsed: () => performance.now() - started };
}

test('a dropped IPv4 SYN can be retransmitted before falling through two unavailable IPv6 addresses', {
  skip: process.platform !== 'linux', timeout: 8000,
}, async t => {
  const { socket, release, elapsed } = await fullQueues(t);
  const timer = setTimeout(release, 400);
  deferCleanup(t, () => clearTimeout(timer));
  await once(socket, 'connect');
  const ms = elapsed();
  t.diagnostic(`connected in ${Math.round(ms)} ms`);
  assert.equal(socket.remoteAddress, '127.0.0.1');
  assert.ok(ms >= 800, 'the initial SYN should have been dropped');
});

test('two silent IPv4 addresses interleaved with unavailable IPv6 addresses still fail within five seconds', {
  skip: process.platform !== 'linux', timeout: 8000,
}, async t => {
  const { socket, elapsed } = await fullQueues(t);
  const [error] = await once(socket, 'error');
  assert.deepEqual(error.errors.map((e: NodeJS.ErrnoException) => e.code), ['ETIMEDOUT', 'ERR_IP_BLOCKED', 'ETIMEDOUT', 'ERR_IP_BLOCKED']);
  const ms = elapsed();
  t.diagnostic(`failed in ${Math.round(ms)} ms`);
  assert.ok(ms >= 2800 && ms < 5000, `two timed attempts took ${ms} ms`);
});
