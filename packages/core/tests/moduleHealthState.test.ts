import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import './resolveTsSources.ts';

const {
  applyCheckResult,
  checkDeadlineMs,
  confirmNotServing,
  decideReport,
  readMonitorConfig,
  recheckDelayMs,
  shouldPrune,
} = await import('../src/utils/moduleHealthState.ts');

describe('readMonitorConfig', () => {
  it('has the documented defaults', () => {
    assert.deepEqual(readMonitorConfig({}), {
      intervalMs: 5000,
      failureThreshold: 3,
      recheckInitMs: 500,
      recheckRetries: 10,
      recheckMaxMs: 60000,
      pruneAfterMs: 86400000,
      stateSyncIntervalMs: 30000,
      disableRemoval: false,
    });
  });

  it('reads the environment', () => {
    const config = readMonitorConfig({
      SERVICE_MONITOR_INTERVAL_MS: '1000',
      SERVICE_MONITOR_FAILURE_THRESHOLD: '5',
      SERVICE_RECONN_INIT_MS: '100',
      SERVICE_RECONN_RETRIES: '2',
      SERVICE_RECHECK_MAX_MS: '9000',
      SERVICE_PRUNE_AFTER_MS: '0',
      SERVICE_STATE_SYNC_INTERVAL_MS: '0',
      DEBUG__DISABLE_SERVICE_REMOVAL: 'true',
    });
    assert.deepEqual(config, {
      intervalMs: 1000,
      failureThreshold: 5,
      recheckInitMs: 100,
      recheckRetries: 2,
      recheckMaxMs: 9000,
      pruneAfterMs: 0,
      stateSyncIntervalMs: 0,
      disableRemoval: true,
    });
  });

  it('falls back on garbage and out of range values', () => {
    const config = readMonitorConfig({
      SERVICE_MONITOR_INTERVAL_MS: 'abc',
      SERVICE_MONITOR_FAILURE_THRESHOLD: '0',
      SERVICE_RECHECK_MAX_MS: '-5',
      SERVICE_PRUNE_AFTER_MS: '-1',
    });
    assert.equal(config.intervalMs, 5000);
    assert.equal(config.failureThreshold, 3);
    assert.equal(config.recheckMaxMs, 60000);
    assert.equal(config.pruneAfterMs, 86400000);
  });
});

describe('checkDeadlineMs', () => {
  it('is the interval minus 500ms, at most 3s, at least 250ms', () => {
    assert.equal(checkDeadlineMs(5000), 3000);
    assert.equal(checkDeadlineMs(2000), 1500);
    assert.equal(checkDeadlineMs(100), 250);
  });
});

describe('applyCheckResult', () => {
  it('raises on one SERVING result and resets failures', () => {
    assert.deepEqual(applyCheckResult({ serving: false, failures: 7 }, true, 3), {
      next: { serving: true, failures: 0 },
      transition: 'up',
    });
  });

  it('stays up without a transition while serving', () => {
    assert.deepEqual(applyCheckResult({ serving: true, failures: 2 }, true, 3), {
      next: { serving: true, failures: 0 },
      transition: null,
    });
  });

  it('keeps a serving module up below the threshold', () => {
    let state = { serving: true, failures: 0 };
    for (let i = 1; i < 3; i++) {
      const out = applyCheckResult(state, false, 3);
      assert.equal(out.next.serving, true);
      assert.equal(out.transition, null);
      assert.equal(out.next.failures, i);
      state = out.next;
    }
  });

  it('lowers on the K-th consecutive failure only', () => {
    const out = applyCheckResult({ serving: true, failures: 2 }, false, 3);
    assert.deepEqual(out, { next: { serving: false, failures: 3 }, transition: 'down' });
  });

  it('does not lower on failed results that never reach the threshold in a row', () => {
    // runs of up to 2 failures between SERVING results, in a seeded random order
    let seed = 12345;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    let state = { serving: true, failures: 0 };
    const transitions: unknown[] = [];
    for (let i = 0; i < 2000; i++) {
      const failedRun = Math.floor(random() * 3);
      for (let f = 0; f < failedRun; f++) {
        const failed = applyCheckResult(state, false, 3);
        transitions.push(failed.transition);
        state = failed.next;
      }
      const out = applyCheckResult(state, true, 3);
      transitions.push(out.transition);
      state = out.next;
    }
    assert.deepEqual(
      transitions.filter(t => t !== null),
      [],
    );
    assert.equal(state.serving, true);
  });

  it('a not serving module stays down and reports no transition', () => {
    assert.deepEqual(applyCheckResult({ serving: false, failures: 3 }, false, 3), {
      next: { serving: false, failures: 4 },
      transition: null,
    });
  });

  it('threshold 1 lowers at once', () => {
    assert.equal(
      applyCheckResult({ serving: true, failures: 0 }, false, 1).transition,
      'down',
    );
  });
});

describe('decideReport', () => {
  it('SERVING always raises', () => {
    for (const prev of [undefined, true, false]) {
      assert.equal(decideReport(prev, true), 'raise');
    }
  });

  it('non-SERVING for a serving module needs a confirmation', () => {
    assert.equal(decideReport(true, false), 'confirm');
  });

  it('non-SERVING for a new or not serving module is just recorded', () => {
    assert.equal(decideReport(undefined, false), 'record-not-serving');
    assert.equal(decideReport(false, false), 'record-not-serving');
  });
});

type Outcome = 'serving' | 'not-serving' | 'no-answer';

describe('confirmNotServing', () => {
  const run = (results: (Outcome | Error)[], attempts = 3) => {
    const calls: string[] = [];
    let i = 0;
    return confirmNotServing({
      attempts,
      delayMs: 250,
      check: async () => {
        calls.push('check');
        const r = results[i++];
        if (r instanceof Error) throw r;
        return r;
      },
      sleep: async ms => {
        calls.push(`sleep ${ms}`);
      },
    }).then(result => ({ result, calls }));
  };

  it('stops at the first SERVING', async () => {
    const { result, calls } = await run(['not-serving', 'serving', 'not-serving']);
    assert.deepEqual(result, { allDown: false, answered: true });
    assert.deepEqual(calls, ['check', 'sleep 250', 'check']);
  });

  it('is allDown only when all K checks are non-serving, failures included', async () => {
    const { result, calls } = await run([
      'no-answer',
      new Error('deadline'),
      'no-answer',
    ]);
    assert.deepEqual(result, { allDown: true, answered: false });
    assert.deepEqual(calls, ['check', 'sleep 250', 'check', 'sleep 250', 'check']);
  });

  it('reports a module that answered NOT_SERVING as alive', async () => {
    const { result } = await run(['no-answer', 'not-serving', new Error('deadline')]);
    assert.deepEqual(result, { allDown: true, answered: true });
  });

  it('does not sleep before the first check', async () => {
    const { calls } = await run(['serving']);
    assert.deepEqual(calls, ['check']);
  });
});

describe('recheckDelayMs', () => {
  const config = {
    failureThreshold: 3,
    recheckInitMs: 500,
    recheckRetries: 10,
    recheckMaxMs: 60000,
  };

  it('is 0 (every tick) below the threshold', () => {
    for (const failures of [0, 1, 2]) assert.equal(recheckDelayMs(failures, config), 0);
  });

  it('doubles from the initial delay once down', () => {
    assert.deepEqual(
      [3, 4, 5, 6].map(f => recheckDelayMs(f, config)),
      [500, 1000, 2000, 4000],
    );
  });

  it('settles at the maximum, indefinitely', () => {
    assert.equal(recheckDelayMs(13, config), 60000);
    assert.equal(recheckDelayMs(10_000_000, config), 60000);
  });

  it('stops doubling after the configured number of retries', () => {
    const capped = { ...config, recheckRetries: 2, recheckMaxMs: 60000 };
    assert.equal(recheckDelayMs(5, capped), 2000);
    assert.equal(recheckDelayMs(500, capped), 2000);
  });
});

describe('shouldPrune', () => {
  const base = {
    serving: false,
    lastSeenAlive: 1000,
    now: 1000 + 100,
    pruneAfterMs: 100,
  };

  it('prunes a module that gave no sign of life for the whole period', () => {
    assert.equal(shouldPrune(base), true);
    assert.equal(shouldPrune({ ...base, now: 1099 }), false);
  });

  it('never prunes a serving module', () => {
    assert.equal(shouldPrune({ ...base, serving: true, now: 10 ** 9 }), false);
  });

  it('0 disables pruning', () => {
    assert.equal(shouldPrune({ ...base, pruneAfterMs: 0, now: 10 ** 12 }), false);
  });
});
