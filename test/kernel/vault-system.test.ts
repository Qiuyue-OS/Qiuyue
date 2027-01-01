import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Module } from 'node:module';
import { test, type TestContext } from 'node:test';
import { loadSystemKey, storeSystemKey } from '../../src/vault-system.js';

const key = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 17) & 255));
const id = randomUUID();

// Intercept both bindings before selecting a platform. Never access the operator's keyring.
function native(t: TestContext, platform: NodeJS.Platform, bindings: object) {
  const require = Module.prototype.require;
  t.mock.method(Module.prototype, 'require', function (this: NodeJS.Module, name: string) {
    if (name === '@napi-rs/keyring' || name === '@primno/dpapi') return bindings;
    return require.call(this, name);
  });
  t.mock.property(process, 'platform', platform);
}

for (const platform of ['linux', 'darwin'] as const) {
  test(`${platform} stores a binary key per vault, verifies it and refuses replacement`, t => {
    const secrets = new Map<string, Buffer>();
    class Entry {
      constructor(service: string, readonly account: string, options: unknown) {
        assert.match(service, /Qiuyue/);
        if (platform === 'linux') assert.deepEqual(options, { linux: { store: 'secret-service' } });
      }
      getSecret() {
        const secret = secrets.get(this.account);
        return secret ? Array.from(secret) : null;
      }
      setSecret(value: Buffer) { secrets.set(this.account, Buffer.from(value)); }
    }
    native(t, platform, { Entry });
    assert.equal(storeSystemKey(id, key), '');
    assert.deepEqual(secrets.get(id), key);
    assert.throws(() => storeSystemKey(id, Buffer.alloc(32)), /system vault key/);
    assert.deepEqual(loadSystemKey(id, ''), key);
    assert.throws(() => loadSystemKey(id, 'unexpected'), /system vault key/);
    assert.throws(() => loadSystemKey(randomUUID(), ''), /system vault key/);
    assert.equal(secrets.size, 1);
    secrets.set(id, Buffer.alloc(31));
    assert.throws(() => loadSystemKey(id, ''), /system vault key/);
  });
}

test('Windows DPAPI uses CurrentUser and binds the protected blob to its vault ID', t => {
  const blob = Buffer.alloc(128, 42);
  native(t, 'win32', {
    Dpapi: {
      protectData(value: Buffer, entropy: Buffer, scope: string) {
        assert.deepEqual(value, key);
        assert.equal(entropy.toString(), id);
        assert.equal(scope, 'CurrentUser');
        return blob;
      },
      unprotectData(value: Buffer, entropy: Buffer, scope: string) {
        assert.deepEqual(value, blob);
        assert.equal(entropy.toString(), id);
        assert.equal(scope, 'CurrentUser');
        return Buffer.from(key);
      },
    },
  });
  const wrapped = storeSystemKey(id, key);
  assert.equal(wrapped, blob.toString('base64'));
  assert.deepEqual(loadSystemKey(id, wrapped), key);
  assert.throws(() => loadSystemKey(randomUUID(), wrapped), /system vault key/);
  assert.throws(() => loadSystemKey(id, wrapped + '!'), /system vault key/);
  assert.throws(() => loadSystemKey(id, ''), /system vault key/);
});

test('rejects an unverifiable write and omits native error details', t => {
  let writes = 0;
  class Entry {
    getSecret() {
      if (writes > 1) throw new Error('diagnostic contains a secret');
      return writes ? Buffer.alloc(32) : null;
    }
    setSecret() { writes++; }
  }
  native(t, 'linux', { Entry });
  assert.throws(() => storeSystemKey(id, Buffer.alloc(31)), /length/);
  assert.throws(() => storeSystemKey('invalid', key), /ID/);
  assert.equal(writes, 0);
  assert.throws(() => storeSystemKey(id, key), /system vault key/);
  assert.equal(writes, 1);
  writes++;
  assert.throws(() => loadSystemKey(id, ''), (error: Error) => {
    assert.match(error.message, /Secret Service/);
    assert.doesNotMatch(error.message, /diagnostic/);
    assert.equal(error.cause, undefined);
    return true;
  });
});
