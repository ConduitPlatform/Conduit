import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import './resolveTsSources.ts';

const { buildCoreShutdownDeps, closeHttpServer, httpCloseBudgetMs } =
  await import('../src/utils/coreShutdown.ts');
const { createRearmingLoop } = await import('../src/utils/rearmingLoop.ts');
const { coreHealthStatus } = await import('../src/utils/coreHealth.ts');
const { retryUntilSuccess, RetryStoppedError } =
  await import('../src/utils/retryUntilSuccess.ts');
const { retryBounded } = await import('../src/utils/retryBounded.ts');
const { ModuleHealthTracker } = await import('../src/utils/moduleHealthTracker.ts');
const { readMonitorConfig } = await import('../src/utils/moduleHealthState.ts');
// The controller is module-tools' own, pure and tested there; core's strip-types runner
// cannot import the built package (it pulls in grpc-sdk), so the source file is loaded.
const { createShutdownController } =
  await import('../../../libraries/module-tools/src/utilities/shutdownSequence.ts');

const SERVING = 1;
const NOT_SERVING = 2;
const UNKNOWN = 0;
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

/** Virtual time: sleep(ms) resolves when a test advances the clock past it. */
function makeClock() {
  let now = 0;
  const waiters: { at: number; resolve: () => void }[] = [];
  return {
    now: () => now,
    sleep: (ms: number) =>
      new Promise<void>(resolve => waiters.push({ at: now + ms, resolve })),
    async advance(ms: number) {
      const target = now + ms;
      // fire in order, letting continuations run between timers
      for (;;) {
        await flush();
        const next = waiters.filter(w => w.at <= target).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        waiters.splice(waiters.indexOf(next), 1);
        now = Math.max(now, next.at);
        next.resolve();
      }
      now = target;
      await flush();
    },
    pending: () => waiters.length,
  };
}

function setup(
  over: Partial<Parameters<typeof buildCoreShutdownDeps>[0]> & {
    grpc?: 'stops' | 'hangs' | 'rejects';
  } = {},
) {
  const clock = makeClock();
  const events: string[] = [];
  const logs: string[] = [];
  const exits: number[] = [];
  let ready = over.isReady ? over.isReady() : true;
  const deps = buildCoreShutdownDeps({
    markShuttingDown: () => void events.push('flip'),
    isReady: () => ready,
    stopBackground: () => void events.push('stop-background'),
    tryShutdownGrpc: () => {
      events.push('grpc-try');
      if (over.grpc === 'hangs') return new Promise<void>(() => {});
      if (over.grpc === 'rejects') return Promise.reject(new Error('boom'));
      return Promise.resolve();
    },
    forceShutdownGrpc: () => void events.push('grpc-force'),
    closeHttp: async budget => void events.push(`http:${budget}`),
    quitRedis: async () => void events.push('redis'),
    drainMs: 5000,
    timeoutMs: 15000,
    isInteractive: () => false,
    sleep: clock.sleep,
    now: clock.now,
    exit: code => {
      events.push(`exit:${code}`);
      exits.push(code);
    },
    log: {
      warn: m => void logs.push(`warn:${m}`),
      error: m => void logs.push(`error:${m}`),
    },
    ...over,
  });
  const controller = createShutdownController(deps);
  return {
    controller,
    clock,
    events,
    logs,
    exits,
    setReady: (v: boolean) => (ready = v),
  };
}

describe('core shutdown sequence', () => {
  it('flips readiness, drains, stops background work, stops grpc, closes http, quits redis, exits 0', async () => {
    const s = setup();
    const done = s.controller.handleSignal('SIGTERM');
    await flush();
    assert.deepEqual(s.events, ['flip']);
    await s.clock.advance(4999);
    assert.deepEqual(s.events, ['flip'], 'still draining');
    await s.clock.advance(1);
    await done;
    assert.deepEqual(s.events, [
      'flip',
      'stop-background',
      'grpc-try',
      'http:14000',
      'redis',
      'exit:0',
    ]);
  });

  it('SIGINT skips the drain and exits 130', async () => {
    const s = setup();
    await s.controller.handleSignal('SIGINT');
    assert.deepEqual(s.events, [
      'flip',
      'stop-background',
      'grpc-try',
      'http:14000',
      'redis',
      'exit:130',
    ]);
  });

  it('skips the drain on an interactive terminal', async () => {
    const s = setup({ isInteractive: () => true });
    await s.controller.handleSignal('SIGTERM');
    assert.equal(s.events[1], 'stop-background');
    assert.equal(s.exits[0], 0);
  });

  it('skips the drain when core never became ready (signal during bootstrap)', async () => {
    const s = setup({ isReady: () => false });
    await s.controller.handleSignal('SIGTERM');
    assert.deepEqual(s.events.slice(0, 3), ['flip', 'stop-background', 'grpc-try']);
    assert.equal(s.exits[0], 0);
  });

  it('SHUTDOWN_DRAIN_MS=0 skips the drain', async () => {
    const s = setup({ drainMs: 0 });
    await s.controller.handleSignal('SIGTERM');
    assert.equal(s.events[1], 'stop-background');
  });

  it('forces the grpc server after 2/3 of the budget, then still closes http and redis', async () => {
    const s = setup({ grpc: 'hangs', drainMs: 0 });
    const done = s.controller.handleSignal('SIGTERM');
    await s.clock.advance(9999);
    assert.equal(s.events.includes('grpc-force'), false);
    await s.clock.advance(1);
    await done;
    assert.deepEqual(s.events, [
      'flip',
      'stop-background',
      'grpc-try',
      'grpc-force',
      // 5000 of the hooks budget left, minus the 1000 redis reserve
      'http:4000',
      'redis',
      'exit:0',
    ]);
    assert.ok(s.logs.some(l => l.includes('forcing shutdown')));
  });

  it('a failing graceful stop is forced, and background work was stopped before it', async () => {
    const s = setup({ grpc: 'rejects', drainMs: 0 });
    await s.controller.handleSignal('SIGTERM');
    assert.deepEqual(s.events.slice(0, 4), [
      'flip',
      'stop-background',
      'grpc-try',
      'grpc-force',
    ]);
    assert.equal(s.exits[0], 0);
  });

  it('a throwing stopBackground is logged and does not stop the sequence', async () => {
    const s = setup({
      drainMs: 0,
      stopBackground: () => {
        throw new Error('nope');
      },
    });
    await s.controller.handleSignal('SIGTERM');
    assert.ok(s.logs.some(l => l.includes('stopping background work failed: nope')));
    assert.deepEqual(s.events.slice(-3), ['http:14000', 'redis', 'exit:0']);
  });

  it('redis is quit even when closing http fails, and http failure is not an exit failure', async () => {
    const s = setup({
      drainMs: 0,
      closeHttp: async () => {
        throw new Error('close failed');
      },
    });
    await s.controller.handleSignal('SIGTERM');
    assert.deepEqual(s.events.slice(-2), ['redis', 'exit:0']);
    assert.ok(s.logs.some(l => l.includes('Closing the HTTP server failed')));
  });

  it('a second signal exits at once with 143 (SIGTERM) or 130 (SIGINT)', async () => {
    const s = setup();
    const first = s.controller.handleSignal('SIGTERM');
    await flush();
    await s.controller.handleSignal('SIGTERM');
    assert.deepEqual(s.exits, [143]);
    await s.controller.handleSignal('SIGINT');
    assert.deepEqual(s.exits, [143, 130]);
    // the first shutdown is still draining and ran no second flip
    assert.equal(s.events.filter(e => e === 'flip').length, 1);
    void first;
  });

  it('never rejects, exits once even if the markers throw', async () => {
    const s = setup({
      drainMs: 0,
      markShuttingDown: () => {
        throw new Error('x');
      },
    });
    await s.controller.handleSignal('SIGTERM');
    assert.deepEqual(s.exits, [0]);
  });
});

describe('httpCloseBudgetMs', () => {
  it('leaves the hooks what the server stop did not use, minus the redis reserve', () => {
    assert.equal(httpCloseBudgetMs(15000, 0), 14000);
    assert.equal(httpCloseBudgetMs(15000, 4000), 10000);
  });
  it('never drops below half of the hooks budget (a third of the total at least)', () => {
    // hooks budget floor is 5000: 5000 - 1000 = 4000 > 2500
    assert.equal(httpCloseBudgetMs(15000, 14000), 4000);
    assert.equal(httpCloseBudgetMs(1000, 900), 167);
  });
});

describe('closeHttpServer', () => {
  function fakeServer(finishAfter: 'immediately' | 'never') {
    const calls: string[] = [];
    let closeCb: ((err?: Error) => void) | undefined;
    return {
      calls,
      finish: () => closeCb?.(),
      server: {
        close(cb?: (err?: Error) => void) {
          calls.push('close');
          closeCb = cb;
          if (finishAfter === 'immediately') cb?.();
        },
        closeIdleConnections() {
          calls.push('idle');
        },
        closeAllConnections() {
          calls.push('all');
        },
      },
    };
  }

  it('stops accepting and closes idle connections, without destroying when it finishes', async () => {
    const clock = makeClock();
    const f = fakeServer('immediately');
    assert.equal(await closeHttpServer(f.server, 1000, clock.sleep), 'closed');
    assert.deepEqual(f.calls, ['close', 'idle']);
  });

  it('lets in-flight requests finish within the budget', async () => {
    const clock = makeClock();
    const f = fakeServer('never');
    const result = closeHttpServer(f.server, 1000, clock.sleep);
    await clock.advance(999);
    f.finish();
    assert.equal(await result, 'closed');
    assert.equal(f.calls.includes('all'), false);
  });

  it('destroys the remaining connections when the budget is over', async () => {
    const clock = makeClock();
    const f = fakeServer('never');
    const result = closeHttpServer(f.server, 1000, clock.sleep);
    await clock.advance(1000);
    assert.equal(await result, 'forced');
    assert.deepEqual(f.calls, ['close', 'idle', 'all']);
  });

  it('a server that is not running counts as closed; a throwing close does not reject', async () => {
    const clock = makeClock();
    assert.equal(
      await closeHttpServer(
        { close: cb => cb?.(new Error('ERR_SERVER_NOT_RUNNING')) },
        1000,
        clock.sleep,
      ),
      'closed',
    );
    assert.equal(
      await closeHttpServer(
        {
          close: () => {
            throw new Error('x');
          },
        },
        1000,
        clock.sleep,
      ),
      'closed',
    );
  });
});

describe('readiness during shutdown', () => {
  it('readiness goes NOT_SERVING, "" and liveness stay as they were', () => {
    const ready = { ready: true, bootstrapState: SERVING };
    const down = { ...ready, shuttingDown: true };
    assert.equal(coreHealthStatus('readiness', ready), SERVING);
    assert.equal(coreHealthStatus('readiness', down), NOT_SERVING);
    assert.equal(coreHealthStatus('', down), SERVING);
    assert.equal(coreHealthStatus('liveness', down), SERVING);
    assert.equal(coreHealthStatus('conduit.core.Config', down), SERVING);
    assert.equal(coreHealthStatus('nope', down), 3);
  });

  it('a core that was never ready answers NOT_SERVING readiness once shutting down, and "" stays UNKNOWN', () => {
    const starting = { ready: false, bootstrapState: UNKNOWN, shuttingDown: true };
    assert.equal(coreHealthStatus('readiness', starting), NOT_SERVING);
    assert.equal(coreHealthStatus('', starting), UNKNOWN);
    assert.equal(coreHealthStatus('liveness', starting), SERVING);
  });
});

describe('rearming loop', () => {
  function manualTimers() {
    const timers = new Map<number, () => void>();
    let id = 0;
    return {
      timers,
      setTimer: (fn: () => void) => {
        timers.set(++id, fn);
        return id;
      },
      clearTimer: (t: unknown) => void timers.delete(t as number),
      fireAll() {
        const fns = [...timers.values()];
        timers.clear();
        fns.forEach(fn => fn());
      },
    };
  }

  it('runs, re-arms after the run settled, never overlaps', async () => {
    const t = manualTimers();
    let runs = 0;
    let release!: () => void;
    const loop = createRearmingLoop({
      run: () => {
        runs++;
        return new Promise<void>(resolve => (release = resolve));
      },
      intervalMs: 10,
      onError: () => {},
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    loop.start();
    loop.start();
    assert.equal(t.timers.size, 1);
    t.fireAll();
    assert.equal(runs, 1);
    assert.equal(t.timers.size, 0, 'not re-armed while running');
    release();
    await flush();
    assert.equal(t.timers.size, 1);
  });

  it('stop clears the pending timer; no run, no re-arm afterwards', async () => {
    const t = manualTimers();
    let runs = 0;
    const loop = createRearmingLoop({
      run: async () => void runs++,
      intervalMs: 10,
      onError: () => {},
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    loop.start();
    loop.stop();
    assert.equal(t.timers.size, 0);
    loop.start();
    assert.equal(t.timers.size, 0, 'a stopped loop cannot be restarted');
    assert.equal(runs, 0);
  });

  it('a timer that already fired does nothing once stopped, and a run in flight does not re-arm', async () => {
    const t = manualTimers();
    let runs = 0;
    let release!: () => void;
    const loop = createRearmingLoop({
      run: () => {
        runs++;
        return new Promise<void>(resolve => (release = resolve));
      },
      intervalMs: 10,
      onError: () => {},
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    loop.start();
    const [fire] = [...t.timers.values()];
    loop.stop();
    fire(); // the callback was already queued by the runtime
    assert.equal(runs, 0);

    const loop2 = createRearmingLoop({
      run: () => {
        runs++;
        return new Promise<void>(resolve => (release = resolve));
      },
      intervalMs: 10,
      onError: () => {},
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    loop2.start();
    t.fireAll();
    assert.equal(runs, 1);
    loop2.stop();
    release();
    await flush();
    assert.equal(t.timers.size, 0);
  });

  it('a failing run is reported and the loop keeps going; a throwing reporter cannot end it', async () => {
    const t = manualTimers();
    const errors: unknown[] = [];
    const loop = createRearmingLoop({
      run: () => Promise.reject(new Error('bad')),
      intervalMs: 10,
      onError: e => {
        errors.push(e);
        throw new Error('reporter');
      },
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    loop.start();
    t.fireAll();
    await flush();
    assert.equal(errors.length, 1);
    assert.equal(t.timers.size, 1);
  });
});

describe('retries stop with shutdown', () => {
  it('retryUntilSuccess ends with RetryStoppedError instead of attempting again', async () => {
    let stopped = false;
    let attempts = 0;
    await assert.rejects(
      retryUntilSuccess(
        async () => {
          attempts++;
          stopped = true;
          throw new Error('redis down');
        },
        { isStopped: () => stopped, sleep: async () => {} },
      ),
      RetryStoppedError,
    );
    assert.equal(attempts, 1);
  });

  it('retryUntilSuccess does not start an attempt once stopped, including after a sleep', async () => {
    let stopped = false;
    let attempts = 0;
    await assert.rejects(
      retryUntilSuccess(
        async () => {
          attempts++;
          throw new Error('down');
        },
        {
          isStopped: () => stopped,
          sleep: async () => {
            stopped = true;
          },
        },
      ),
      RetryStoppedError,
    );
    assert.equal(attempts, 1);
  });

  it('retryBounded gives up with the last error once stopped', async () => {
    let stopped = false;
    let attempts = 0;
    await assert.rejects(
      retryBounded(
        async () => {
          attempts++;
          throw new Error(`fail ${attempts}`);
        },
        {
          attempts: 5,
          delayMs: 1,
          isStopped: () => stopped,
          sleep: async () => {
            stopped = true;
          },
        },
      ),
      /fail 1/,
    );
    assert.equal(attempts, 1);
  });
});

describe('no state writes after shutdown began (health tracker)', () => {
  type Mod = { address: string; serving: boolean; lastSeenAlive?: number };
  function trackerSetup() {
    const modules = new Map<string, Mod>();
    const clock = { now: 1_000_000 };
    const published: [string, boolean][] = [];
    const pruned: string[] = [];
    const checks: string[] = [];
    let outcome: 'serving' | 'no-answer' = 'serving';
    let hold: Promise<void> | undefined;
    const tracker = new ModuleHealthTracker({
      config: readMonitorConfig({}),
      modules: {
        get: n => modules.get(n),
        set: (n, m) => void modules.set(n, m),
        delete: n => void modules.delete(n),
        names: () => [...modules.keys()],
      },
      connect: () => {},
      check: async n => {
        checks.push(n);
        if (hold) await hold;
        return outcome;
      },
      withDeadline: (_w, op) => op(),
      publishServing: (n, _a, serving) => void published.push([n, serving]),
      onPrune: n => void pruned.push(n),
      onError: () => {},
      now: () => clock.now,
      sleep: async ms => {
        clock.now += ms;
      },
    });
    return {
      tracker,
      modules,
      clock,
      published,
      pruned,
      checks,
      setOutcome: (o: 'serving' | 'no-answer') => (outcome = o),
      holdChecks: () => {
        let release!: () => void;
        hold = new Promise<void>(resolve => (release = resolve));
        return release;
      },
    };
  }

  it('a stopped tracker ticks as a no-op: nothing checked, lowered, published or pruned', async () => {
    const s = trackerSetup();
    s.tracker.report('register', 'chat', 'c:1', true);
    s.published.length = 0;
    s.setOutcome('no-answer');
    s.clock.now += 365 * 24 * 3600 * 1000;
    s.tracker.stop();
    await s.tracker.tick();
    await s.tracker.tick();
    assert.deepEqual(s.checks, []);
    assert.deepEqual(s.published, []);
    assert.deepEqual(s.pruned, []);
    assert.equal(s.modules.get('chat')!.serving, true);
  });

  it('a check in flight when shutdown began is not applied', async () => {
    const s = trackerSetup();
    s.tracker.report('register', 'chat', 'c:1', true);
    s.published.length = 0;
    s.setOutcome('no-answer');
    const release = s.holdChecks();
    const tick = s.tracker.tick();
    await flush();
    assert.deepEqual(s.checks, ['chat']);
    s.tracker.stop();
    release();
    await tick;
    assert.deepEqual(s.published, [], 'the failed result is dropped');
    assert.equal(s.modules.get('chat')!.serving, true);
  });

  it('a probe that is not serving starts no confirmation after stop', async () => {
    const s = trackerSetup();
    s.tracker.report('register', 'chat', 'c:1', true);
    s.tracker.stop();
    s.checks.length = 0;
    s.tracker.report('probe', 'chat', 'c:1', false);
    await flush();
    assert.deepEqual(s.checks, []);
    assert.equal(s.modules.get('chat')!.serving, true, 'never lowered');
  });

  it('recovery checks (checkNow) are no-ops after stop', async () => {
    const s = trackerSetup();
    s.tracker.adopt('database', 'db:1');
    s.tracker.stop();
    await s.tracker.checkNow('database');
    assert.deepEqual(s.checks, []);
    assert.equal(s.modules.get('database')!.serving, false);
  });
});
