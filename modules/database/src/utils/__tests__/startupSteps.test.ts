import { describe, expect, it, jest } from '@jest/globals';
import {
  runStartupSteps,
  type RunStartupStepsOptions,
  type RunWithLock,
} from '../startupSteps.js';

class Contention extends Error {}

function harness(overrides: Partial<RunStartupStepsOptions> = {}) {
  const events: string[] = [];
  let clock = 0;
  const logger = {
    log: jest.fn((m: string) => events.push(`log:${m}`)),
    warn: jest.fn((m: string) => events.push(`warn:${m}`)),
  };
  const steps = ['a', 'b', 'c'].map(name => ({
    name,
    run: async () => {
      events.push(`step:${name}`);
    },
  }));
  const options: RunStartupStepsOptions = {
    steps,
    isContention: e => e instanceof Contention,
    // resolves after pending microtasks (so a settled attempt always wins the race
    // against its timeout) and advances the injected clock by the requested time
    sleep: ms =>
      new Promise<void>(resolve => {
        setImmediate(() => {
          clock += ms;
          resolve();
        });
      }),
    now: () => clock,
    logger,
    waitBudgetMs: 5000,
    attemptTimeoutMs: 1000,
    retryDelayMs: 100,
    ...overrides,
  };
  return { options, events, logger, advance: (ms: number) => (clock += ms) };
}

describe('runStartupSteps', () => {
  it('acquires, runs the steps in order and releases', async () => {
    const h = harness();
    h.options.runWithLock = async fn => {
      h.events.push('acquire');
      try {
        await fn(new AbortController().signal);
      } finally {
        h.events.push('release');
      }
    };
    await runStartupSteps(h.options);
    expect(h.events).toEqual(['acquire', 'step:a', 'step:b', 'step:c', 'release']);
  });

  it('retries while the lock is held and does not run steps meanwhile', async () => {
    const h = harness();
    let calls = 0;
    h.options.runWithLock = async fn => {
      calls++;
      if (calls < 3) throw new Contention('held');
      await fn(new AbortController().signal);
    };
    await runStartupSteps(h.options);
    expect(calls).toBe(3);
    expect(h.events.filter(e => e.startsWith('step:'))).toEqual([
      'step:a',
      'step:b',
      'step:c',
    ]);
    expect(h.logger.log).toHaveBeenCalledTimes(2);
    expect(h.logger.warn).not.toHaveBeenCalled();
  });

  it('releases the lock and propagates the error when a step fails', async () => {
    const h = harness();
    const boom = new Error('boom');
    h.options.steps[1].run = async () => {
      throw boom;
    };
    let released = false;
    let calls = 0;
    h.options.runWithLock = async fn => {
      calls++;
      try {
        await fn(new AbortController().signal);
      } finally {
        released = true;
      }
    };
    await expect(runStartupSteps(h.options)).rejects.toBe(boom);
    expect(released).toBe(true);
    // a failing step is not retried and not re-run unlocked
    expect(calls).toBe(1);
    expect(h.events).toEqual(['step:a']);
  });

  it('falls back to running unlocked after the wait budget, logging each failed attempt', async () => {
    const h = harness();
    let calls = 0;
    h.options.runWithLock = async () => {
      calls++;
      throw new Error('redis down');
    };
    await runStartupSteps(h.options);
    expect(calls).toBeGreaterThan(1);
    expect(h.logger.warn.mock.calls.length).toBe(calls + 1);
    expect(h.events.filter(e => e.startsWith('step:'))).toEqual([
      'step:a',
      'step:b',
      'step:c',
    ]);
  });

  it('falls back to running unlocked on persistent contention', async () => {
    const h = harness();
    h.options.runWithLock = async () => {
      throw new Contention('held');
    };
    await runStartupSteps(h.options);
    expect(h.events.filter(e => e.startsWith('step:'))).toHaveLength(3);
    expect(h.events.some(e => e.includes('without it'))).toBe(true);
  });

  it.each([
    ['an attempt', 2500],
    ['the pause between attempts', 1050],
  ])('does not overshoot the wait budget through %s', async (_what, budget) => {
    const h = harness({ waitBudgetMs: budget });
    let startedAt = -1;
    h.options.steps[0].run = async () => {
      startedAt = h.options.now();
    };
    h.options.runWithLock = () => new Promise<void>(() => {}); // never answers
    await runStartupSteps(h.options);
    expect(startedAt).toBe(budget);
  });

  it('abandons an acquisition that hangs and never runs steps if it later wins', async () => {
    const h = harness({ waitBudgetMs: 1500 });
    const lateRuns: Array<() => Promise<void>> = [];
    let released = 0;
    h.options.runWithLock = (fn: Parameters<RunWithLock>[0]) =>
      new Promise<void>(() => {
        // never settles; simulate the lock being granted after the attempt was abandoned
        lateRuns.push(async () => {
          await fn(new AbortController().signal);
          released++;
        });
      });
    await runStartupSteps(h.options);
    const before = h.events.filter(e => e.startsWith('step:')).length;
    expect(before).toBe(3); // the unlocked fallback
    for (const late of lateRuns) await late();
    expect(h.events.filter(e => e.startsWith('step:')).length).toBe(3);
    expect(released).toBe(lateRuns.length);
  });

  it('does not fail startup when only the release fails after the steps completed', async () => {
    const h = harness();
    h.options.runWithLock = async fn => {
      await fn(new AbortController().signal);
      throw new Error('unable to fully release the lock');
    };
    await expect(runStartupSteps(h.options)).resolves.toBeUndefined();
    expect(h.events.filter(e => e.startsWith('step:'))).toHaveLength(3);
    expect(h.logger.warn).toHaveBeenCalledTimes(1);
  });

  it('keeps going and warns when the lease is lost during a step', async () => {
    const h = harness();
    const controller = new AbortController();
    h.options.steps[0].run = async () => {
      h.events.push('step:a');
      controller.abort();
    };
    h.options.runWithLock = async fn => fn(controller.signal);
    await runStartupSteps(h.options);
    expect(h.events.filter(e => e.startsWith('step:'))).toHaveLength(3);
    expect(h.logger.warn).toHaveBeenCalled();
  });

  it('runs the steps (with a warning) when no lock backend exists', async () => {
    const h = harness();
    await runStartupSteps(h.options);
    expect(h.events.filter(e => e.startsWith('step:'))).toHaveLength(3);
    expect(h.logger.warn).toHaveBeenCalledTimes(1);
  });

  it('does not depend on any replica or peer information', async () => {
    const h = harness();
    h.options.runWithLock = async fn => fn(new AbortController().signal);
    await runStartupSteps(h.options);
    await runStartupSteps(h.options);
    expect(h.events.filter(e => e.startsWith('step:'))).toHaveLength(6);
  });

  describe('progress lines (info)', () => {
    function withInfo() {
      const h = harness();
      const info: string[] = [];
      (h.options.logger as { info?: (m: string) => void }).info = m => info.push(m);
      return { h, info };
    }

    it('reports the lock and the duration of every step', async () => {
      const { h, info } = withInfo();
      h.options.steps[1].run = async () => {
        h.advance(250);
      };
      h.options.runWithLock = async fn => {
        await fn(new AbortController().signal);
      };
      await runStartupSteps(h.options);
      expect(info).toEqual([
        'Startup lock acquired',
        'Startup step "a" done in 0ms',
        'Startup step "b" done in 250ms',
        'Startup step "c" done in 0ms',
      ]);
    });

    it('says how long it waited for a lock that was held', async () => {
      const { h, info } = withInfo();
      let calls = 0;
      h.options.runWithLock = async fn => {
        if (++calls < 3) throw new Contention('held');
        await fn(new AbortController().signal);
      };
      await runStartupSteps(h.options);
      expect(info[0]).toMatch(/^Startup lock acquired after waiting \d+ms$/);
      expect(info).toHaveLength(4);
    });

    it('reports the steps of a run without a lock too, and a missing info() is fine', async () => {
      const { h, info } = withInfo();
      h.options.runWithLock = undefined;
      await runStartupSteps(h.options);
      expect(info).toHaveLength(3);
      expect(h.logger.warn).toHaveBeenCalledTimes(1);

      const plain = harness();
      plain.options.runWithLock = undefined;
      await expect(runStartupSteps(plain.options)).resolves.toBeUndefined();
    });
  });
});
