import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { retryUntilSuccess } from '../src/utils/retryUntilSuccess.ts';

describe('retryUntilSuccess', () => {
  it('returns the first successful result without waiting', async () => {
    const waits: number[] = [];
    const result = await retryUntilSuccess(async () => 'ok', {
      sleep: async ms => {
        waits.push(ms);
      },
    });
    assert.equal(result, 'ok');
    assert.deepEqual(waits, []);
  });

  it('retries after failures, such as an address that does not resolve yet', async () => {
    let calls = 0;
    const retries: [number, string, number][] = [];
    const result = await retryUntilSuccess(
      async () => {
        calls++;
        if (calls < 3) throw new Error('UNAVAILABLE: Name resolution failed');
        return 'models ready';
      },
      {
        sleep: async () => {},
        onRetry: (attempt, err, delayMs) =>
          retries.push([attempt, (err as Error).message, delayMs]),
      },
    );
    assert.equal(result, 'models ready');
    assert.equal(calls, 3);
    assert.deepEqual(retries, [
      [1, 'UNAVAILABLE: Name resolution failed', 1000],
      [2, 'UNAVAILABLE: Name resolution failed', 2000],
    ]);
  });

  it('doubles the delay up to the cap', async () => {
    let calls = 0;
    const waits: number[] = [];
    await retryUntilSuccess(
      async () => {
        if (++calls < 6) throw new Error('down');
      },
      {
        initialDelayMs: 100,
        maxDelayMs: 500,
        sleep: async ms => {
          waits.push(ms);
        },
      },
    );
    assert.deepEqual(waits, [100, 200, 400, 500, 500]);
  });
});
