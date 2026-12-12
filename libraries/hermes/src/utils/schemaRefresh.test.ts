import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createRiseDetector,
  parseRefreshIntervalMs,
  SchemaRefresher,
  startPeriodicTrigger,
} from './schemaRefresh.js';

describe('createRiseDetector', () => {
  it('fires only on false -> true, not on repeats or the first state', () => {
    const rose = createRiseDetector();
    assert.equal(rose(true), false); // first state: covered by the initial load
    assert.equal(rose(true), false); // level-triggered repeat
    assert.equal(rose(false), false);
    assert.equal(rose(false), false);
    assert.equal(rose(true), true);
    assert.equal(rose(true), false);
    assert.equal(rose(false), false);
    assert.equal(rose(true), true);
  });
});

function manual() {
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let id = 0;
  const setTimer = (fn: () => void, ms: number) => {
    const n = id++;
    timers.set(n, { fn, ms });
    return () => timers.delete(n);
  };
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const fire = async () => {
    for (const [n, t] of [...timers]) {
      timers.delete(n);
      t.fn();
    }
    await flush();
  };
  return { timers, setTimer, flush, fire };
}

describe('SchemaRefresher', () => {
  it('debounces a burst of triggers into one refresh', async () => {
    const m = manual();
    let runs = 0;
    const r = new SchemaRefresher({
      refresh: async () => void runs++,
      onError: () => assert.fail('no error'),
      debounceMs: 1000,
      retryDelaysMs: [],
      setTimer: m.setTimer,
    });
    r.trigger();
    r.trigger();
    r.trigger();
    assert.equal(m.timers.size, 1);
    await m.fire();
    assert.equal(runs, 1);
    assert.equal(m.timers.size, 0);
  });

  it('retries a failed refresh, then gives up without rejecting', async () => {
    const m = manual();
    let runs = 0;
    const errors: [number, boolean][] = [];
    const r = new SchemaRefresher({
      refresh: async () => {
        runs++;
        throw new Error('down');
      },
      onError: (_e, attempt, final) => errors.push([attempt, final]),
      debounceMs: 10,
      retryDelaysMs: [100, 200],
      setTimer: m.setTimer,
    });
    r.trigger();
    await m.fire(); // run 1 fails, waits 100
    await m.fire(); // run 2 fails, waits 200
    await m.fire(); // run 3 fails, final
    assert.equal(runs, 3);
    assert.deepEqual(errors, [
      [1, false],
      [2, false],
      [3, true],
    ]);
    assert.equal(m.timers.size, 0);
  });

  it('succeeds on a retry', async () => {
    const m = manual();
    let runs = 0;
    const r = new SchemaRefresher({
      refresh: async () => {
        if (++runs < 2) throw new Error('down');
      },
      onError: () => {},
      debounceMs: 10,
      retryDelaysMs: [100, 200],
      setTimer: m.setTimer,
    });
    r.trigger();
    await m.fire();
    await m.fire();
    assert.equal(runs, 2);
    assert.equal(m.timers.size, 0);
  });

  it('a trigger during a run causes one more run afterwards', async () => {
    const m = manual();
    let runs = 0;
    let release!: () => void;
    const r = new SchemaRefresher({
      refresh: () => {
        runs++;
        return new Promise<void>(resolve => (release = resolve));
      },
      onError: () => {},
      debounceMs: 10,
      retryDelaysMs: [],
      setTimer: m.setTimer,
    });
    r.trigger();
    await m.fire();
    assert.equal(runs, 1);
    r.trigger();
    r.trigger();
    assert.equal(m.timers.size, 0); // not while running
    release();
    await m.flush();
    assert.equal(m.timers.size, 1);
    await m.fire();
    assert.equal(runs, 2);
    release();
    await m.flush();
    assert.equal(m.timers.size, 0);
  });

  it('dispose cancels a pending refresh', async () => {
    const m = manual();
    const r = new SchemaRefresher({
      refresh: async () => assert.fail('disposed'),
      onError: () => {},
      debounceMs: 10,
      retryDelaysMs: [],
      setTimer: m.setTimer,
    });
    r.trigger();
    r.dispose();
    r.trigger();
    assert.equal(m.timers.size, 0);
  });
});

describe('parseRefreshIntervalMs', () => {
  it('defaults to 10 minutes when unset, empty or not a number', () => {
    assert.equal(parseRefreshIntervalMs(undefined), 600_000);
    assert.equal(parseRefreshIntervalMs(''), 600_000);
    assert.equal(parseRefreshIntervalMs('abc'), 600_000);
  });
  it('uses a positive value and treats 0 or negative as disabled', () => {
    assert.equal(parseRefreshIntervalMs('30000'), 30_000);
    assert.equal(parseRefreshIntervalMs('0'), 0);
    assert.equal(parseRefreshIntervalMs('-5'), 0);
  });
});

describe('startPeriodicTrigger', () => {
  const fakeTimers = () => {
    const calls: { fn: () => void; ms: number; unref: boolean; cleared: boolean }[] = [];
    return {
      calls,
      set: (fn: () => void, ms: number) => {
        const entry = { fn, ms, unref: false, cleared: false };
        calls.push(entry);
        return Object.assign(entry, {
          unref: () => {
            entry.unref = true;
          },
        }) as any;
      },
      clear: (timer: { cleared: boolean }) => {
        timer.cleared = true;
      },
    };
  };

  it('ticks at the interval with an unref-ed timer, and stops', () => {
    const t = fakeTimers();
    let ticks = 0;
    const stop = startPeriodicTrigger(5000, () => ticks++, t.set, t.clear);
    assert.equal(t.calls.length, 1);
    assert.equal(t.calls[0].ms, 5000);
    assert.equal(t.calls[0].unref, true);
    t.calls[0].fn();
    assert.equal(ticks, 1);
    stop();
    assert.equal(t.calls[0].cleared, true);
  });

  it('starts nothing when disabled', () => {
    const t = fakeTimers();
    const stop = startPeriodicTrigger(0, () => {}, t.set, t.clear);
    assert.equal(t.calls.length, 0);
    stop();
  });
});
