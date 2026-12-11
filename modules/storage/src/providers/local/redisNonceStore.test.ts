import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RedisNoncePort, RedisUploadNonceStore } from './redisNonceStore.js';

function fakeRedis() {
  const keys = new Map<string, number>();
  const calls: string[][] = [];
  const client: RedisNoncePort = {
    async set(key, value, mode, ttl, nx) {
      calls.push([key, value, mode, String(ttl), nx]);
      if (keys.has(key)) return null;
      keys.set(key, ttl);
      return 'OK';
    },
    async del(key) {
      keys.delete(key);
      return 1;
    },
  };
  return { client, calls, keys };
}

describe('RedisUploadNonceStore', () => {
  it('accepts a nonce once', async () => {
    const { client, calls } = fakeRedis();
    const store = new RedisUploadNonceStore(client);
    assert.equal(await store.consume('abc', 5000), true);
    assert.equal(await store.consume('abc', 5000), false);
    assert.deepEqual(calls[0], ['storage:uploadNonce:abc', '1', 'PX', '5000', 'NX']);
  });

  it('makes a released nonce usable again', async () => {
    const { client } = fakeRedis();
    const store = new RedisUploadNonceStore(client);
    await store.consume('abc', 5000);
    await store.release('abc');
    assert.equal(await store.consume('abc', 5000), true);
  });

  it('keeps a positive lifetime for an expired url', async () => {
    const { client, calls } = fakeRedis();
    const store = new RedisUploadNonceStore(client);
    await store.consume('abc', 0);
    assert.equal(calls[0][3], '1');
  });
});
