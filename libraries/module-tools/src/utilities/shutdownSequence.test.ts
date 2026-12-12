import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createShutdownController,
  serverStopBudgetMs,
  type ShutdownDeps,
} from './shutdownSequence.ts';

function setup(overrides: Partial<ShutdownDeps> = {}) {
  const events: string[] = [];
  const pendingSleeps: { ms: number; resolve: () => void }[] = [];
  let clock = 0;
  const deps: ShutdownDeps = {
    beginShutdown: () => events.push('begin'),
    drainMs: () => 5000,
    isInteractive: () => false,
    timeoutMs: 15000,
    // sleeps resolve only when the test says so
    sleep: ms =>
      new Promise<void>(resolve => {
        events.push(`sleep:${ms}`);
        pendingSleeps.push({ ms, resolve });
      }),
    now: () => clock,
    hooks: () => [],
    tryShutdownServer: async () => {
      events.push('try');
    },
    forceShutdownServer: () => events.push('force'),
    exit: code => events.push(`exit:${code}`),
    log: {
      warn: m => events.push(`warn:${m}`),
      error: m => events.push(`error:${m}`),
    },
    ...overrides,
  };
  const releaseSleep = (ms: number) =>
    pendingSleeps.filter(s => s.ms === ms).forEach(s => s.resolve());
  const advance = (ms: number) => {
    clock += ms;
  };
  return {
    deps,
    events,
    releaseSleep,
    advance,
    controller: createShutdownController(deps),
  };
}

const tick = () => new Promise(r => setImmediate(r));
const withoutSleeps = (events: string[]) => events.filter(e => !e.startsWith('sleep'));

describe('shutdown controller', () => {
  it('marks, drains while serving, stops the server, then runs hooks and exits 0', async () => {
    const hooks = [
      async () => {
        events.push('hook');
      },
    ];
    const { controller, events, releaseSleep } = setup({ hooks: () => hooks });
    const done = controller.handleSignal('SIGTERM');
    await tick();
    // draining: the server has not been touched
    assert.deepEqual(events, ['begin', 'sleep:5000']);
    releaseSleep(5000);
    await done;
    assert.deepEqual(withoutSleeps(events), ['begin', 'try', 'hook', 'exit:0']);
  });

  it('never tells core: there is no health push dependency at all', async () => {
    const { deps } = setup();
    assert.ok(!('pushHealth' in deps));
  });

  it('skips the drain on SIGINT and exits 130', async () => {
    const { controller, events } = setup();
    await controller.handleSignal('SIGINT');
    assert.deepEqual(withoutSleeps(events), ['begin', 'try', 'exit:130']);
    assert.ok(!events.includes('sleep:5000'));
    assert.ok(!events.includes('sleep:5000'));
  });

  it('skips the drain on an interactive terminal, even for SIGTERM, and exits 0', async () => {
    const { controller, events } = setup({ isInteractive: () => true });
    await controller.handleSignal('SIGTERM');
    assert.deepEqual(withoutSleeps(events), ['begin', 'try', 'exit:0']);
    assert.ok(!events.includes('sleep:5000'));
  });

  it('skips the drain when the delay is 0', async () => {
    const { controller, events } = setup({ drainMs: () => 0 });
    await controller.handleSignal('SIGTERM');
    assert.deepEqual(withoutSleeps(events), ['begin', 'try', 'exit:0']);
    assert.ok(!events.includes('sleep:5000'));
  });

  it('a second signal exits immediately and does not rerun anything', async () => {
    const { controller, events, releaseSleep } = setup();
    const first = controller.handleSignal('SIGTERM');
    await tick();
    await controller.handleSignal('SIGINT');
    assert.equal(events.at(-1), 'exit:130');
    await controller.handleSignal('SIGTERM');
    assert.equal(events.at(-1), 'exit:143');
    releaseSleep(5000);
    await first;
    assert.equal(events.filter(e => e === 'begin').length, 1);
    assert.equal(events.filter(e => e === 'try').length, 1);
  });

  it('hooks start strictly after the server stop settled', async () => {
    let finishStop!: () => void;
    const { controller, events } = setup({
      drainMs: () => 0,
      hooks: () => [
        async () => {
          events.push('hook');
        },
      ],
      tryShutdownServer: () =>
        new Promise<void>(resolve => {
          events.push('try');
          finishStop = () => {
            events.push('stopped');
            resolve();
          };
        }),
    });
    const done = controller.handleSignal('SIGTERM');
    await tick();
    await tick();
    assert.deepEqual(withoutSleeps(events), ['begin', 'try']);
    finishStop();
    await done;
    assert.deepEqual(withoutSleeps(events), [
      'begin',
      'try',
      'stopped',
      'hook',
      'exit:0',
    ]);
  });

  it('gives the server stop two thirds of the budget and forces it afterwards', async () => {
    assert.equal(serverStopBudgetMs(15000), 10000);
    const { controller, events, releaseSleep } = setup({
      drainMs: () => 0,
      hooks: () => [
        async () => {
          events.push('hook');
        },
      ],
      tryShutdownServer: () => new Promise<void>(() => {}),
    });
    const done = controller.handleSignal('SIGTERM');
    await tick();
    assert.ok(events.includes('sleep:10000'));
    releaseSleep(10000);
    await done;
    assert.ok(
      events.some(e => e.startsWith('warn:gRPC server did not stop within 10000ms')),
    );
    // forced first, hooks only after
    assert.deepEqual(
      events.filter(e => e === 'force' || e === 'hook' || e.startsWith('exit')),
      ['force', 'hook', 'exit:0'],
    );
  });

  it('hooks get the remaining budget but never less than a third', async () => {
    // the server stop took 4s: 11s left for hooks
    const a = setup({
      drainMs: () => 0,
      tryShutdownServer: async () => {},
      hooks: () => [() => new Promise<void>(() => {})],
    });
    const origTry = a.deps.tryShutdownServer;
    a.deps.tryShutdownServer = async () => {
      a.advance(4000);
      await origTry();
    };
    const doneA = a.controller.handleSignal('SIGTERM');
    await tick();
    await tick();
    assert.ok(a.events.includes('sleep:11000'), a.events.join('|'));
    a.releaseSleep(11000);
    await doneA;

    // a (clock-wise) overrun stop still leaves a third for the hooks
    const b = setup({
      drainMs: () => 0,
      hooks: () => [() => new Promise<void>(() => {})],
    });
    b.deps.tryShutdownServer = async () => {
      b.advance(14000);
    };
    const doneB = b.controller.handleSignal('SIGTERM');
    await tick();
    await tick();
    assert.ok(b.events.includes('sleep:5000'), b.events.join('|'));
    b.releaseSleep(5000);
    await doneB;
  });

  it('forces shutdown when the graceful stop fails', async () => {
    const { controller, events } = setup({
      drainMs: () => 0,
      tryShutdownServer: () => Promise.reject(new Error('not running')),
    });
    await controller.handleSignal('SIGTERM');
    assert.ok(events.includes('force'));
    assert.equal(events.at(-1), 'exit:0');
  });

  it('does not force a server that stopped gracefully', async () => {
    const { controller, events } = setup({ drainMs: () => 0 });
    await controller.handleSignal('SIGTERM');
    assert.ok(!events.includes('force'));
  });

  it('runs every hook once, survives a throwing one and still exits', async () => {
    const ran: string[] = [];
    const hooks = [
      () => {
        ran.push('a');
        throw new Error('boom');
      },
      async () => {
        ran.push('b');
      },
      async () => {
        ran.push('c');
        throw new Error('async boom');
      },
    ];
    const { controller, events } = setup({ drainMs: () => 0, hooks: () => hooks });
    await controller.handleSignal('SIGTERM');
    await controller.handleSignal('SIGTERM'); // second signal: no rerun
    assert.deepEqual(ran.sort(), ['a', 'b', 'c']);
    assert.equal(
      events.filter(e => e.startsWith('error:Shutdown hook failed')).length,
      2,
    );
    assert.ok(events.includes('try'));
    assert.deepEqual(
      events.filter(e => e.startsWith('exit')),
      ['exit:0', 'exit:143'],
    );
  });

  it('abandons an overrunning hook with a warning and still exits', async () => {
    const { controller, events, releaseSleep } = setup({
      drainMs: () => 0,
      hooks: () => [() => new Promise<void>(() => {})],
    });
    const done = controller.handleSignal('SIGTERM');
    await tick();
    await tick();
    releaseSleep(15000);
    await done;
    assert.ok(events.some(e => e.startsWith('warn:Shutdown hooks did not finish')));
    assert.equal(events.at(-1), 'exit:0');
  });

  it('exits 130 after SIGINT even when the stop failed or a hook overran', async () => {
    const { controller, events, releaseSleep } = setup({
      tryShutdownServer: () => Promise.reject(new Error('x')),
      hooks: () => [() => new Promise<void>(() => {})],
    });
    const done = controller.handleSignal('SIGINT');
    await tick();
    await tick();
    releaseSleep(15000);
    await done;
    assert.equal(events.at(-1), 'exit:130');
  });

  it('still exits when marking, stopping or hooks throw synchronously', async () => {
    const { controller, events } = setup({
      drainMs: () => 0,
      beginShutdown: () => {
        throw new Error('a');
      },
      tryShutdownServer: () => {
        throw new Error('c');
      },
      forceShutdownServer: () => {
        throw new Error('d');
      },
      hooks: () => {
        throw new Error('e');
      },
    });
    await controller.handleSignal('SIGTERM');
    assert.equal(events.at(-1), 'exit:0');
  });
});
