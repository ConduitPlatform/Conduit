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

describe('retryUntilSuccess hooks and limits', () => {
  const failTimes = (n: number) => {
    let calls = 0;
    return async () => {
      if (++calls <= n) throw new Error('down');
      return calls;
    };
  };

  it('keeps retrying when onRetry throws', async () => {
    const result = await retryUntilSuccess(failTimes(2), {
      sleep: async () => {},
      onRetry: () => {
        throw new Error('logger broke');
      },
    });
    assert.equal(result, 3);
  });

  it('retries non-Error rejections and reports them as thrown', async () => {
    let calls = 0;
    const seen: unknown[] = [];
    await retryUntilSuccess(
      async () => {
        if (++calls < 2) throw 'plain string';
      },
      { sleep: async () => {}, onRetry: (_a, err) => seen.push(err) },
    );
    assert.deepEqual(seen, ['plain string']);
  });

  it('passes the capped delay and elapsed time to onRetry', async () => {
    let clock = 1000;
    const reports: [number, number][] = [];
    await retryUntilSuccess(failTimes(4), {
      initialDelayMs: 100,
      maxDelayMs: 300,
      now: () => clock,
      sleep: async ms => {
        clock += ms;
      },
      onRetry: (_a, _e, delayMs, elapsedMs) => reports.push([delayMs, elapsedMs]),
    });
    assert.deepEqual(reports, [
      [100, 0],
      [200, 100],
      [300, 300],
      [300, 600],
    ]);
  });

  it('ends a wait early on retryNow and removes the listener', async () => {
    const listeners = new Set<() => void>();
    const waits: number[] = [];
    let slept = 0;
    let calls = 0;
    const result = await retryUntilSuccess(
      async () => {
        if (++calls < 3) throw new Error('down');
        return 'ok';
      },
      {
        sleep: ms => {
          waits.push(ms);
          slept++;
          // First wait never ends on its own; the second ends normally.
          return slept === 1 ? new Promise<void>(() => {}) : Promise.resolve();
        },
        retryNow: retry => {
          listeners.add(retry);
          if (slept === 0) queueMicrotask(retry);
          return () => listeners.delete(retry);
        },
      },
    );
    assert.equal(result, 'ok');
    assert.equal(waits.length, 2);
    assert.equal(listeners.size, 0);
  });

  it('clamps silly delay options', async () => {
    const run = async (options: { initialDelayMs?: number; maxDelayMs?: number }) => {
      const waits: number[] = [];
      await retryUntilSuccess(failTimes(3), {
        ...options,
        sleep: async ms => {
          waits.push(ms);
        },
      });
      return waits;
    };
    assert.deepEqual(await run({ initialDelayMs: 0, maxDelayMs: 4 }), [1, 2, 4]);
    assert.deepEqual(await run({ initialDelayMs: -5, maxDelayMs: 2 }), [1, 2, 2]);
    assert.deepEqual(await run({ initialDelayMs: 10, maxDelayMs: 1 }), [10, 10, 10]);
    assert.deepEqual(await run({ initialDelayMs: 2 ** 31, maxDelayMs: 2 ** 40 }), [
      2 ** 31 - 1,
      2 ** 31 - 1,
      2 ** 31 - 1,
    ]);
  });

  it('falls back to the defaults for non-finite delay options', async () => {
    const waits: number[] = [];
    await retryUntilSuccess(failTimes(3), {
      initialDelayMs: NaN,
      maxDelayMs: Infinity,
      sleep: async ms => {
        waits.push(ms);
      },
    });
    assert.deepEqual(waits, [1000, 2000, 4000]);
    const capped: number[] = [];
    await retryUntilSuccess(failTimes(6), {
      initialDelayMs: Infinity,
      maxDelayMs: NaN,
      sleep: async ms => {
        capped.push(ms);
      },
    });
    assert.deepEqual(capped, [1000, 2000, 4000, 8000, 16000, 30000]);
  });

  it('keeps retrying when subscribing to retryNow throws', async () => {
    const waits: number[] = [];
    const result = await retryUntilSuccess(failTimes(2), {
      retryNow: () => {
        throw new Error('subscribe failed');
      },
      // Resolves a tick later, so that a rejected wake-up promise would win the race.
      sleep: ms => {
        waits.push(ms);
        return new Promise<void>(resolve => setImmediate(resolve));
      },
    });
    assert.equal(result, 3);
    assert.deepEqual(waits, [1000, 2000]);
  });
});
