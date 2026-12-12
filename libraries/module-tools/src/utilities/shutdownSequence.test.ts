import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createShutdownController, type ShutdownDeps } from './shutdownSequence.ts';

function setup(overrides: Partial<ShutdownDeps> = {}) {
  const events: string[] = [];
  const pendingSleeps: { ms: number; resolve: () => void }[] = [];
  const deps: ShutdownDeps = {
    beginShutdown: () => events.push('begin'),
    pushHealth: () => events.push('push'),
    drainMs: () => 5000,
    timeoutMs: 15000,
    // sleeps resolve only when the test says so
    sleep: ms =>
      new Promise<void>(resolve => {
        events.push(`sleep:${ms}`);
        pendingSleeps.push({ ms, resolve });
      }),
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
  return { deps, events, releaseSleep, controller: createShutdownController(deps) };
}

const tick = () => new Promise(r => setImmediate(r));

describe('shutdown controller', () => {
  it('marks, pushes health, drains, stops the server then exits 0', async () => {
    const { controller, events, releaseSleep } = setup();
    const done = controller.handleSignal('SIGTERM');
    await tick();
    assert.deepEqual(events, ['begin', 'push', 'sleep:5000']);
    releaseSleep(5000);
    await done;
    assert.deepEqual(
      events.filter(e => !e.startsWith('sleep')),
      ['begin', 'push', 'try', 'exit:0'],
    );
  });

  it('skips the drain when the delay is 0', async () => {
    const { controller, events } = setup({ drainMs: () => 0 });
    await controller.handleSignal('SIGINT');
    assert.deepEqual(
      events.filter(e => !e.startsWith('sleep')),
      ['begin', 'push', 'try', 'exit:0'],
    );
    assert.ok(!events.includes('sleep:5000'));
  });

  it('a second signal exits immediately and does not rerun anything', async () => {
    const { controller, events, releaseSleep } = setup();
    const first = controller.handleSignal('SIGTERM');
    await tick();
    await controller.handleSignal('SIGINT');
    assert.equal(events.at(-1), 'exit:130');
    assert.equal(events.filter(e => e === 'begin').length, 1);
    releaseSleep(5000);
    await first;
    assert.equal(events.filter(e => e === 'begin').length, 1);
    assert.equal(events.filter(e => e === 'try').length, 1);
  });

  it('falls back to forceShutdown when the graceful stop times out', async () => {
    const { controller, events, releaseSleep } = setup({
      drainMs: () => 0,
      tryShutdownServer: () => new Promise<void>(() => {}),
    });
    const done = controller.handleSignal('SIGTERM');
    await tick();
    releaseSleep(15000);
    await done;
    assert.ok(events.some(e => e.startsWith('warn:gRPC server did not stop')));
    assert.deepEqual(
      events.filter(e => e === 'force' || e.startsWith('exit')),
      ['force', 'exit:0'],
    );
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

  it('runs every hook once, survives a throwing one and still stops and exits', async () => {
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

  it('does not wait forever for a hanging hook', async () => {
    const { controller, events, releaseSleep } = setup({
      drainMs: () => 0,
      hooks: () => [() => new Promise<void>(() => {})],
    });
    const done = controller.handleSignal('SIGTERM');
    await tick();
    releaseSleep(15000);
    await done;
    assert.ok(events.some(e => e.startsWith('warn:Shutdown hooks timed out')));
    assert.equal(events.at(-1), 'exit:0');
  });

  it('still exits when marking, pushing or stopping throws synchronously', async () => {
    const { controller, events } = setup({
      drainMs: () => 0,
      beginShutdown: () => {
        throw new Error('a');
      },
      pushHealth: () => {
        throw new Error('b');
      },
      tryShutdownServer: () => {
        throw new Error('c');
      },
      forceShutdownServer: () => {
        throw new Error('d');
      },
    });
    await controller.handleSignal('SIGTERM');
    assert.equal(events.at(-1), 'exit:0');
  });
});
