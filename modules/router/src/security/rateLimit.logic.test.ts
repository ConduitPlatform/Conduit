import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { incrementRateLimit, RATE_LIMIT_INCR_SCRIPT } from './rateLimit.logic.js';

describe('incrementRateLimit', () => {
  it('sends one atomic eval with the key and window', async () => {
    const calls: unknown[][] = [];
    const client = {
      eval: async (...args: any[]) => {
        calls.push(args);
        return 3;
      },
    };
    assert.equal(await incrementRateLimit(client, 'limiter:1.2.3.4', 60), 3);
    assert.deepEqual(calls, [[RATE_LIMIT_INCR_SCRIPT, 1, 'limiter:1.2.3.4', 60]]);
  });

  it('returns null for unusable replies', async () => {
    for (const reply of [null, undefined, 0, 'x']) {
      assert.equal(await incrementRateLimit({ eval: async () => reply }, 'k', 1), null);
    }
  });

  it('propagates a failing eval to the caller', async () => {
    await assert.rejects(
      incrementRateLimit({ eval: () => Promise.reject(new Error('down')) }, 'k', 1),
      /down/,
    );
  });

  it('the script expires new keys and keys without a TTL', () => {
    assert.match(RATE_LIMIT_INCR_SCRIPT, /INCR/);
    assert.match(RATE_LIMIT_INCR_SCRIPT, /count == 1/);
    assert.match(RATE_LIMIT_INCR_SCRIPT, /TTL.*< 0/);
  });
});
