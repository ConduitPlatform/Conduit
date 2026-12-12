import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import './resolveTsSources.ts';

const { ModuleHealthTracker } = await import('../src/utils/moduleHealthTracker.ts');
const { readMonitorConfig } = await import('../src/utils/moduleHealthState.ts');

type Mod = { address: string; serving: boolean; lastSeenServing?: number };

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function setup(env: Record<string, string> = {}) {
  const modules = new Map<string, Mod>();
  const clock = { now: 1_000_000 };
  const checks: string[] = [];
  const published: [string, boolean, string | null][] = [];
  const pruned: string[] = [];
  const connected: string[] = [];
  const errors: string[] = [];
  // per module: the result of the next check (a function so tests can hang or throw)
  const behaviour = new Map<string, () => Promise<boolean>>();
  const tracker = new ModuleHealthTracker({
    config: readMonitorConfig(env),
    modules: {
      get: n => modules.get(n),
      set: (n, m) => void modules.set(n, m),
      delete: n => void modules.delete(n),
      names: () => [...modules.keys()],
    },
    connect: (n, a) => void connected.push(`${n}@${a}`),
    check: (n, a) => {
      checks.push(`${n}@${a}`);
      return (behaviour.get(n) ?? (async () => true))();
    },
    publishServing: (n, _a, serving, transition) =>
      void published.push([n, serving, transition]),
    onPrune: n => void pruned.push(n),
    onError: m => void errors.push(m),
    now: () => clock.now,
    sleep: async ms => {
      clock.now += ms;
    },
  });
  const answer = (name: string, ...results: (boolean | 'throw')[]) => {
    let i = 0;
    behaviour.set(name, async () => {
      const r = results[Math.min(i++, results.length - 1)];
      if (r === 'throw') throw new Error('deadline exceeded');
      return r;
    });
  };
  return {
    tracker,
    modules,
    clock,
    checks,
    published,
    pruned,
    connected,
    errors,
    answer,
    behaviour,
  };
}

describe('ModuleHealthTracker ticks', () => {
  it('checks modules in parallel: a frozen module does not hold up the others', async () => {
    const s = setup();
    s.tracker.report('register', 'frozen', 'f:1', true);
    s.tracker.report('register', 'chat', 'c:1', true);
    s.behaviour.set('frozen', () => new Promise<boolean>(() => {}));
    s.answer('chat', false);
    void s.tracker.tick();
    await flush();
    assert.deepEqual(s.checks, ['frozen@f:1', 'chat@c:1']);
    // chat's result was applied although frozen never answered
    assert.equal(s.modules.get('chat')!.serving, true);
    assert.equal(s.published.filter(p => p[0] === 'chat').length, 2); // register + result
  });

  it('a check that rejects counts as a failure', async () => {
    const s = setup();
    s.tracker.report('register', 'chat', 'c:1', true);
    s.answer('chat', 'throw');
    for (let i = 0; i < 3; i++) await s.tracker.tick();
    assert.equal(s.modules.get('chat')!.serving, false);
  });

  it('lowers only after 3 failed ticks and raises on one SERVING', async () => {
    const s = setup();
    s.tracker.report('register', 'chat', 'c:1', true);
    s.answer('chat', false, false, false, true);
    await s.tracker.tick();
    await s.tracker.tick();
    assert.equal(s.modules.get('chat')!.serving, true);
    await s.tracker.tick();
    assert.equal(s.modules.get('chat')!.serving, false);
    s.clock.now += 10_000;
    await s.tracker.tick();
    assert.equal(s.modules.get('chat')!.serving, true);
    assert.deepEqual(
      s.published.filter(p => p[2]).map(p => p[2]),
      ['up', 'down', 'up'],
    );
  });

  it('keeps a down module registered and rechecks it with backoff, forever', async () => {
    const s = setup({ SERVICE_RECHECK_MAX_MS: '8000', SERVICE_RECONN_INIT_MS: '1000' });
    s.tracker.report('register', 'chat', 'c:1', true);
    s.answer('chat', false);
    const tickEvery = 1000;
    const checksAt: number[] = [];
    for (let i = 0; i < 100; i++) {
      const before = s.checks.length;
      await s.tracker.tick();
      if (s.checks.length > before) checksAt.push(i);
      s.clock.now += tickEvery;
    }
    assert.ok(s.modules.has('chat'), 'not removed');
    assert.equal(s.modules.get('chat')!.serving, false);
    // ticks 0,1,2 count the failures, then 1s, 2s, 4s, 8s, 8s, ... between checks
    // (the check that takes the module down is followed by the first 1s delay)
    assert.deepEqual(checksAt.slice(0, 8), [0, 1, 2, 3, 5, 9, 17, 25]);
    assert.ok(checksAt.length < 20, 'a dead module is not checked on every tick');
    assert.ok(checksAt[checksAt.length - 1] >= 90, 'still being rechecked at the end');
  });

  it('re-registration resets the failure count and the backoff', async () => {
    const s = setup();
    s.tracker.report('register', 'chat', 'c:1', true);
    s.answer('chat', false);
    for (let i = 0; i < 3; i++) await s.tracker.tick();
    assert.equal(s.modules.get('chat')!.serving, false);
    s.tracker.report('register', 'chat', 'c:1', false);
    s.answer('chat', false);
    const before = s.checks.length;
    await s.tracker.tick();
    assert.equal(s.checks.length, before + 1, 'checked on the very next tick');
  });

  it('discards a result for an address the module has left meanwhile', async () => {
    const s = setup();
    s.tracker.report('register', 'chat', 'old:1', true);
    let finish!: (v: boolean) => void;
    s.behaviour.set('chat', () => new Promise<boolean>(r => (finish = r)));
    const tick = s.tracker.tick();
    await flush();
    s.tracker.report('register', 'chat', 'new:1', true);
    finish(false);
    await tick;
    assert.equal(s.modules.get('chat')!.address, 'new:1');
    assert.equal(s.modules.get('chat')!.serving, true);
    // not counted as a failure either
    s.answer('chat', false);
    await s.tracker.tick();
    await s.tracker.tick();
    assert.equal(s.modules.get('chat')!.serving, true);
    assert.deepEqual(s.checks.slice(-2), ['chat@new:1', 'chat@new:1']);
  });
});

describe('ModuleHealthTracker reports', () => {
  it('SERVING raises a new or down module at once, without checking', () => {
    const s = setup();
    s.tracker.report('register', 'chat', 'c:1', true);
    assert.equal(s.modules.get('chat')!.serving, true);
    assert.deepEqual(s.published, [['chat', true, 'up']]);
    assert.deepEqual(s.checks, []);
    assert.deepEqual(s.connected, ['chat@c:1']);
  });

  it('non-SERVING for a new module is recorded as not serving, no confirmation', async () => {
    const s = setup();
    s.tracker.report('register', 'chat', 'c:1', false);
    await flush();
    assert.equal(s.modules.get('chat')!.serving, false);
    assert.deepEqual(s.checks, []);
    assert.deepEqual(s.published, [['chat', false, null]]);
  });

  it('a starting replica (UNKNOWN) does not lower a serving module', async () => {
    const s = setup();
    s.tracker.report('register', 'db', 'db:1', true);
    s.answer('db', false, true);
    s.tracker.report('register', 'db', 'db:1', false);
    assert.equal(s.modules.get('db')!.serving, true, 'not lowered synchronously');
    await flush();
    assert.equal(s.modules.get('db')!.serving, true);
    assert.equal(s.checks.length, 2, 'stops at the first SERVING');
    assert.ok(!s.published.some(p => p[2] === 'down'));
  });

  it('lowers a module whose confirmation checks all fail, within K quick checks', async () => {
    const s = setup();
    s.tracker.report('probe', 'db', 'db:1', true);
    s.answer('db', false, 'throw', false);
    const started = s.clock.now;
    s.tracker.report('probe', 'db', 'db:1', false);
    await flush();
    assert.equal(s.checks.length, 3);
    assert.equal(s.modules.get('db')!.serving, false);
    assert.deepEqual(s.published.at(-1), ['db', false, 'down']);
    assert.equal(s.clock.now - started, 500, 'checks are 250ms apart');
  });

  it('confirmation is single-flight', async () => {
    const s = setup();
    s.tracker.report('probe', 'db', 'db:1', true);
    s.answer('db', false);
    s.tracker.report('probe', 'db', 'db:1', false);
    s.tracker.report('probe', 'db', 'db:1', false);
    s.tracker.report('probe', 'db', 'db:1', false);
    await flush();
    assert.equal(s.published.filter(p => p[2] === 'down').length, 1);
    assert.equal(s.checks.length, 3);
  });

  it('a SERVING registration during a confirmation wins', async () => {
    const s = setup();
    s.tracker.report('register', 'db', 'db:1', true);
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    s.behaviour.set('db', async () => {
      await gate;
      return false;
    });
    s.tracker.report('probe', 'db', 'db:1', false);
    await flush();
    s.tracker.report('register', 'db', 'db:1', true);
    release();
    await flush();
    await flush();
    assert.equal(s.modules.get('db')!.serving, true);
    assert.ok(!s.published.some(p => p[2] === 'down'));
  });

  it('a non-serving registration arriving mid-confirmation is still confirmed', async () => {
    const s = setup();
    s.tracker.report('register', 'db', 'db:1', true);
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let first = true;
    s.behaviour.set('db', async () => {
      if (first) {
        first = false;
        await gate;
      }
      return false;
    });
    s.tracker.report('probe', 'db', 'db:1', false);
    await flush();
    s.tracker.report('register', 'db', 'db:1', false); // makes the first one stale
    release();
    await flush();
    await flush();
    assert.equal(s.modules.get('db')!.serving, false);
  });

  it('confirms against the current address, not the reported one', async () => {
    const s = setup();
    s.tracker.report('register', 'db', 'db:1', true);
    s.answer('db', false);
    s.tracker.report('probe', 'db', 'db-new:1', false);
    await flush();
    assert.ok(s.checks.every(c => c === 'db@db-new:1'));
    assert.equal(s.modules.get('db')!.address, 'db-new:1');
  });

  it('DEBUG__DISABLE_SERVICE_REMOVAL: a non-serving report never lowers a serving module', async () => {
    const s = setup({ DEBUG__DISABLE_SERVICE_REMOVAL: 'true' });
    s.tracker.report('register', 'db', 'db:1', true);
    s.tracker.report('probe', 'db', 'db:1', false);
    await flush();
    assert.deepEqual(s.checks, []);
    assert.equal(s.modules.get('db')!.serving, true);
  });
});

describe('ModuleHealthTracker pruning', () => {
  const day = 86_400_000;

  it('prunes a module not seen serving for the whole period, with its tracking', async () => {
    const s = setup();
    s.tracker.report('register', 'old', 'o:1', true);
    s.answer('old', false);
    for (let i = 0; i < 3; i++) await s.tracker.tick();
    s.clock.now += day - 1;
    await s.tracker.tick();
    assert.ok(s.modules.has('old'));
    s.clock.now += 10_000;
    await s.tracker.tick();
    assert.ok(!s.modules.has('old'));
    assert.deepEqual(s.pruned, ['old']);
  });

  it('counts from registration, so nothing is pruned right after a core start', async () => {
    const s = setup();
    s.clock.now = 5_000_000_000; // a late clock must not matter
    s.tracker.report('register', 'chat', 'c:1', false);
    await s.tracker.tick();
    assert.ok(s.modules.has('chat'));
    assert.deepEqual(s.pruned, []);
  });

  it('a module that recovers resets its age', async () => {
    const s = setup();
    s.tracker.report('register', 'chat', 'c:1', false);
    s.answer('chat', false);
    s.clock.now += day - 1000;
    await s.tracker.tick();
    s.answer('chat', true);
    s.clock.now += 10_000_000; // past any backoff
    await s.tracker.tick();
    assert.equal(s.modules.get('chat')!.serving, true);
    s.clock.now += day - 1000;
    s.answer('chat', false);
    await s.tracker.tick();
    assert.ok(s.modules.has('chat'));
  });

  it('SERVICE_PRUNE_AFTER_MS=0 never prunes', async () => {
    const s = setup({ SERVICE_PRUNE_AFTER_MS: '0' });
    s.tracker.report('register', 'chat', 'c:1', false);
    s.clock.now += 1000 * day;
    await s.tracker.tick();
    assert.ok(s.modules.has('chat'));
  });

  it('starts counting for an entry without lastSeenServing instead of pruning it', async () => {
    const s = setup();
    s.modules.set('bus', { address: 'b:1', serving: false });
    s.clock.now += 1000 * day;
    await s.tracker.tick();
    assert.ok(s.modules.has('bus'));
    assert.equal(s.modules.get('bus')!.lastSeenServing, s.clock.now);
  });
});

describe('ModuleHealthTracker second-hand knowledge', () => {
  it('adopts an unknown module as not serving and lets a check decide', async () => {
    const s = setup();
    assert.equal(s.tracker.adopt('db', 'db:1'), true);
    assert.equal(s.modules.get('db')!.serving, false);
    assert.deepEqual(s.connected, ['db@db:1']);
    assert.deepEqual(s.checks, []);
    await s.tracker.tick();
    assert.deepEqual(s.checks, ['db@db:1']);
    assert.equal(s.modules.get('db')!.serving, true);
    assert.deepEqual(s.published.at(-1), ['db', true, 'up']);
  });

  it('adopt never touches a known module and does not count as a report', () => {
    const s = setup();
    s.tracker.report('register', 'db', 'db:1', true);
    s.tracker.takeRecentReports();
    assert.equal(s.tracker.adopt('db', 'other:1'), false);
    assert.equal(s.modules.get('db')!.address, 'db:1');
    assert.equal(s.tracker.adopt('new', 'n:1'), true);
    assert.equal(s.tracker.takeRecentReports().size, 0);
  });

  it('an unreachable adopted module costs one failed check and stays not serving', async () => {
    const s = setup({ SERVICE_PRUNE_AFTER_MS: '0' });
    s.tracker.adopt('gone', 'g:1');
    s.answer('gone', 'throw');
    await s.tracker.checkNow('gone');
    assert.equal(s.modules.get('gone')!.serving, false);
    assert.ok(s.modules.has('gone'));
  });

  it('a registration during the recovery check wins over the stale result', async () => {
    const s = setup();
    s.tracker.adopt('db', 'old:1');
    let finish!: (v: boolean) => void;
    s.behaviour.set('db', () => new Promise<boolean>(r => (finish = r)));
    const pending = s.tracker.checkNow('db');
    await flush();
    s.tracker.report('register', 'db', 'new:1', true);
    finish(false);
    await pending;
    assert.equal(s.modules.get('db')!.address, 'new:1');
    assert.equal(s.modules.get('db')!.serving, true);
  });

  it('takeRecentReports returns registrations and probes once', () => {
    const s = setup();
    s.tracker.report('register', 'a', 'a:1', true);
    s.tracker.report('probe', 'b', 'b:1', false);
    assert.deepEqual([...s.tracker.takeRecentReports()].sort(), ['a', 'b']);
    assert.equal(s.tracker.takeRecentReports().size, 0);
  });

  it('moveTo follows a new address and checks it next tick, keeping the entry', async () => {
    const s = setup();
    s.tracker.report('register', 'db', 'old:1', true);
    s.tracker.moveTo('db', 'new:1');
    assert.equal(s.modules.get('db')!.address, 'new:1');
    assert.equal(s.connected.at(-1), 'db@new:1');
    await s.tracker.tick();
    assert.equal(s.checks.at(-1), 'db@new:1');
    s.tracker.moveTo('missing', 'x:1');
    assert.ok(!s.modules.has('missing'));
  });
});
