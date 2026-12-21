import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Redis, RedisOptions } from 'ioredis';
import { RedisManager } from './RedisManager.js';
import { StateManager } from './StateManager.js';

// Runs against a real Redis when REDIS_URL is set, e.g. REDIS_URL=redis://localhost:6379
const redisUrl = process.env.REDIS_URL;

describe(
  'StateManager.consumeKeyIfMatches',
  { skip: !redisUrl && 'REDIS_URL not set' },
  () => {
    let client: Redis;
    let state: StateManager;
    let exitHandlers: NodeJS.ExitListener[];
    const code = '{tag}';
    const attempts = '{tag}:attempts';

    before(() => {
      const manager = {
        getClient: (options?: RedisOptions) => {
          client = new Redis(redisUrl!, options ?? {});
          return client;
        },
      } as unknown as RedisManager;
      const existing = process.listeners('exit');
      state = new StateManager(manager, `state-test-${process.pid}`);
      // the StateManager quits its client on exit; the test closes it itself
      exitHandlers = process.listeners('exit').filter(l => !existing.includes(l));
    });

    beforeEach(async () => {
      await state.clearKey(code);
      await state.clearKey(attempts);
    });

    after(async () => {
      exitHandlers.forEach(handler => process.off('exit', handler));
      await client.quit();
    });

    it('consumes a matching value once', async () => {
      await state.setKey(code, '123456', 60_000);
      const results = await Promise.all([
        state.consumeKeyIfMatches(code, attempts, '123456', 5),
        state.consumeKeyIfMatches(code, attempts, '123456', 5),
      ]);
      assert.deepEqual(results.sort(), [false, true]);
      assert.equal(await state.getKey(code), null);
    });

    it('keeps the value on a mismatch and counts the attempt with the same expiry', async () => {
      await state.setKey(code, '123456', 60_000);
      assert.equal(await state.consumeKeyIfMatches(code, attempts, '000000', 5), false);
      assert.equal(await state.getKey(code), '123456');
      assert.equal(await state.getKey(attempts), '1');
      const ttl = await client.pttl(attempts);
      assert.ok(ttl > 0 && ttl <= 60_000, `attempts ttl ${ttl}`);
      assert.equal(await state.consumeKeyIfMatches(code, attempts, '123456', 5), true);
      assert.equal(await state.getKey(attempts), null);
    });

    it('deletes the value after the last allowed mismatch', async () => {
      await state.setKey(code, '123456', 60_000);
      for (let i = 0; i < 4; i += 1) {
        assert.equal(await state.consumeKeyIfMatches(code, attempts, '000000', 5), false);
      }
      assert.equal(await state.getKey(code), '123456');
      assert.equal(await state.consumeKeyIfMatches(code, attempts, '000000', 5), false);
      assert.equal(await state.getKey(code), null);
      assert.equal(await state.getKey(attempts), null);
      assert.equal(await state.consumeKeyIfMatches(code, attempts, '123456', 5), false);
      assert.equal(
        await state.consumeKeyIfMatchesResult(code, attempts, '123456', 5),
        'missing',
      );
    });

    it('reports why a value was not consumed', async () => {
      await state.setKey(code, '123456', 60_000);
      assert.equal(
        await state.consumeKeyIfMatchesResult(code, attempts, '000000', 5),
        'mismatch',
      );
      assert.equal(
        await state.consumeKeyIfMatchesResult(code, attempts, '123456', 5),
        'ok',
      );
      assert.equal(
        await state.consumeKeyIfMatchesResult(code, attempts, '123456', 5),
        'missing',
      );
    });

    it('renews the lease so work can outlive the initial ttl', async () => {
      const ttl = 800;
      let stolenDuringHold = false;
      await state.usingLock('lease-renewal', ttl, async signal => {
        await new Promise(resolve => setTimeout(resolve, ttl + 400));
        assert.equal(signal.aborted, false);
        stolenDuringHold = (await state.tryAcquireLock('lease-renewal', ttl)) !== null;
      });
      assert.equal(stolenDuringHold, false);
      const after = await state.tryAcquireLock('lease-renewal', ttl);
      assert.ok(after);
      await after.release();
    });

    it('does nothing for a missing key', async () => {
      assert.equal(await state.consumeKeyIfMatches(code, attempts, '123456', 5), false);
      assert.equal(await state.getKey(attempts), null);
    });
  },
);

describe('StateManager.quit', () => {
  function create(client: { quit: () => Promise<unknown>; disconnect: () => void }) {
    const existing = process.listeners('exit');
    const state = new StateManager(
      { getClient: () => client } as unknown as RedisManager,
      'quit-test',
    );
    // the exit hook would quit the fake client at the end of the run
    process
      .listeners('exit')
      .filter(l => !existing.includes(l))
      .forEach(h => process.off('exit', h));
    return state;
  }

  it('quits, then drops the connection', async () => {
    const calls: string[] = [];
    const state = create({
      quit: async () => void calls.push('quit'),
      disconnect: () => void calls.push('disconnect'),
    });
    await state.quit();
    assert.deepEqual(calls, ['quit', 'disconnect']);
  });

  it('does not wait longer than the bound for a quit that never settles', async () => {
    let disconnected = false;
    const state = create({
      quit: () => new Promise(() => {}),
      disconnect: () => (disconnected = true),
    });
    const started = Date.now();
    await state.quit(50);
    assert.ok(Date.now() - started < 1000);
    assert.equal(disconnected, true);
  });

  it('survives a failing quit', async () => {
    let disconnected = false;
    const state = create({
      quit: async () => {
        throw new Error('Connection is closed.');
      },
      disconnect: () => (disconnected = true),
    });
    await state.quit();
    assert.equal(disconnected, true);
  });
});
