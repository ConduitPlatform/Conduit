import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createReplayScheduler } from './replayScheduler.ts';

function harness(overrides: { failures?: number; jitter?: () => number } = {}) {
  let clock = 0;
  const sleeps: number[] = [];
  const starts: number[] = [];
  const log: string[] = [];
  let failures = overrides.failures ?? 0;
  let stop = false;
  const scheduler = createReplayScheduler({
    run: async () => {
      starts.push(clock);
      if (failures > 0) {
        failures--;
        throw new Error('core down');
      }
    },
    sleep: async ms => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    shouldStop: () => stop,
    quietMs: 1000,
    minIntervalMs: 5000,
    retryDelayMs: n => 100 * 2 ** n,
    jitterMs: overrides.jitter,
    onError: err => log.push(`error:${(err as Error).message}`),
    onRecovered: n => log.push(`recovered:${n}`),
  });
  return {
    scheduler,
    starts,
    sleeps,
    log,
    stop: () => {
      stop = true;
    },
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('createReplayScheduler', () => {
  it('collapses a burst of triggers into one pass after the quiet window', async () => {
    const h = harness();
    h.scheduler.trigger();
    h.scheduler.trigger();
    h.scheduler.trigger();
    await h.scheduler.idle();
    assert.deepEqual(h.starts, [1000]);
  });

  it('a flapping link never starts two passes closer than the minimum interval', async () => {
    const h = harness();
    h.scheduler.trigger();
    await h.scheduler.idle();
    h.advance(10); // flaps again right away
    h.scheduler.trigger();
    await h.scheduler.idle();
    h.scheduler.trigger();
    await h.scheduler.idle();
    assert.equal(h.starts.length, 3);
    assert.ok(h.starts[1] - h.starts[0] >= 5000);
    assert.ok(h.starts[2] - h.starts[1] >= 5000);
  });

  it('retries a failing pass with backoff, logging the outage once and its end once', async () => {
    const h = harness({ failures: 3 });
    h.scheduler.trigger();
    await h.scheduler.idle();
    assert.equal(h.starts.length, 4);
    assert.deepEqual(h.log, ['error:core down', 'recovered:3']);
    assert.deepEqual(h.sleeps.slice(1), [100, 200, 400]);
  });

  it('a trigger while a pass is running asks for one more pass', async () => {
    let clock = 0;
    const starts: number[] = [];
    const scheduler: ReturnType<typeof createReplayScheduler> = createReplayScheduler({
      run: async () => {
        starts.push(clock);
        if (starts.length === 1) scheduler.trigger(); // core re-registered us mid-replay
      },
      sleep: async ms => {
        clock += ms;
      },
      now: () => clock,
      shouldStop: () => false,
      quietMs: 1000,
      minIntervalMs: 5000,
      retryDelayMs: () => 1,
    });
    scheduler.trigger();
    await scheduler.idle();
    assert.deepEqual(starts, [1000, 6000]);
  });

  it('does nothing after shutdown began or cancel()', async () => {
    const stopped = harness();
    stopped.stop();
    stopped.scheduler.trigger();
    await stopped.scheduler.idle();
    assert.equal(stopped.starts.length, 0);

    const cancelled = harness();
    cancelled.scheduler.trigger();
    cancelled.scheduler.cancel();
    await cancelled.scheduler.idle();
    assert.equal(cancelled.starts.length, 0);
    cancelled.scheduler.trigger();
    await cancelled.scheduler.idle();
    assert.equal(cancelled.starts.length, 0);
  });

  it('stops retrying a failing pass once shutdown began', async () => {
    let runs = 0;
    let stop = false;
    let sleeps = 0;
    const scheduler = createReplayScheduler({
      run: async () => {
        runs++;
        throw new Error('core down');
      },
      sleep: async () => {
        if (++sleeps === 4) stop = true; // the quiet window, then three backoffs
      },
      now: () => 0,
      shouldStop: () => stop,
      quietMs: 1,
      minIntervalMs: 1,
      retryDelayMs: () => 1,
    });
    scheduler.trigger();
    await scheduler.idle();
    assert.equal(runs, 3);
  });
});

describe('createReplayScheduler jitter', () => {
  it('adds the jitter to the wait before each pass', async () => {
    const h = harness({ jitter: () => 700 });
    h.scheduler.trigger();
    await h.scheduler.idle();
    assert.deepEqual(h.sleeps, [1700]);
    assert.deepEqual(h.starts, [1700]);
  });

  it('draws a new value for every pass', async () => {
    const draws = [100, 1900];
    const h = harness({ jitter: () => draws.shift() ?? 0 });
    h.scheduler.trigger();
    await h.scheduler.idle();
    h.scheduler.trigger();
    await h.scheduler.idle();
    assert.equal(h.sleeps[0], 1100);
    assert.ok(h.sleeps[1] >= 1900);
  });
});
