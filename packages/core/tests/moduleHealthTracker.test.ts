import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import './resolveTsSources.ts';

const { ModuleHealthTracker } = await import('../src/utils/moduleHealthTracker.ts');
const { readMonitorConfig } = await import('../src/utils/moduleHealthState.ts');

type Mod = { address: string; serving: boolean; lastSeenAlive?: number };
type Outcome = 'serving' | 'not-serving' | 'no-answer';
/** true = SERVING, false = answers NOT_SERVING, 'none' = no answer, 'throw' = rejects */
type Result = boolean | 'none' | 'throw';

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function outcomeOf(result: Result): Outcome {
  if (result === 'throw') throw new Error('deadline exceeded');
  if (result === 'none') return 'no-answer';
  return result ? 'serving' : 'not-serving';
}

function setup(
  env: Record<string, string> = {},
  withDeadline?: <T>(what: string, op: () => Promise<T>, ms: number) => Promise<T>,
) {
  const modules = new Map<string, Mod>();
  const clock = { now: 1_000_000 };
  const checks: string[] = [];
  const published: [string, boolean, string | null][] = [];
  const pruned: string[] = [];
  const connected: string[] = [];
  const errors: string[] = [];
  // per module: the outcome of the next check (a function so tests can hang or throw)
  const behaviour = new Map<string, () => Promise<Outcome>>();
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
      return (behaviour.get(n) ?? (async () => 'serving' as Outcome))();
    },
    // no real timers: by default a check is not bounded
    withDeadline: withDeadline ?? ((_what, op) => op()),
    publishServing: (n, _a, serving, transition) =>
      void published.push([n, serving, transition]),
    onPrune: n => void pruned.push(n),
    onError: m => void errors.push(m),
    now: () => clock.now,
    sleep: async ms => {
      clock.now += ms;
    },
  });
  const answer = (name: string, ...results: Result[]) => {
    let i = 0;
    behaviour.set(name, async () =>
      outcomeOf(results[Math.min(i++, results.length - 1)]),
    );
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
    s.behaviour.set('frozen', () => new Promise<Outcome>(() => {}));
    s.answer('chat', true);
    void s.tracker.tick();
    await flush();
    assert.equal(s.checks[0], 'frozen@f:1');
    assert.equal(s.checks[1], 'chat@c:1');
    assert.equal(s.modules.get('chat')!.serving, true);
    assert.equal(s.published.filter(p => p[0] === 'chat').length, 2); // register + result
  });

  it('a check that ignores its deadline cannot stall the tick', async () => {
    const guarded: number[] = [];
    const expire: (() => void)[] = [];
    const s = setup({}, (what, op, ms) => {
      guarded.push(ms);
      return new Promise((resolve, reject) => {
        expire.push(() => reject(new Error(`${what} timed out`)));
        op().then(resolve, reject);
      });
    });
    s.tracker.report('register', 'frozen', 'f:1', true);
    s.behaviour.set('frozen', () => new Promise<Outcome>(() => {}));
    let done = false;
    const tick = s.tracker.tick().then(() => (done = true));
    await flush();
    assert.equal(done, false, 'waiting for the frozen check');
    // the tick check is bounded by its deadline plus a margin
    assert.deepEqual(guarded, [3000 + 250]);
    // every check of the burst is bounded as well, and all of them time out
    for (let round = 0; round < 4; round++) {
      expire.splice(0).forEach(fn => fn());
      await flush();
    }
    await tick;
    assert.equal(done, true);
    assert.deepEqual(guarded, [3250, 1250, 1250, 1250]);
    assert.equal(s.checks.length, 4);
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
    s.answer('chat', 'none');
    await s.tracker.tick();
    await s.tracker.tick();
    assert.equal(s.modules.get('chat')!.serving, true);
    await s.tracker.tick();
    assert.equal(s.modules.get('chat')!.serving, false);
    s.answer('chat', true);
    s.clock.now += 10_000;
    await s.tracker.tick();
    assert.equal(s.modules.get('chat')!.serving, true);
    assert.deepEqual(
      s.published.filter(p => p[2]).map(p => p[2]),
      ['up', 'down', 'up'],
    );
  });

  it('a non-SERVING tick result is confirmed by a burst of K quick checks first', async () => {
    const s = setup();
    s.tracker.report('register', 'db', 'db:1', true);
    s.answer('db', false, false, true); // tick check, burst 1, burst 2 serves
    await s.tracker.tick();
    assert.equal(s.checks.length, 3, 'stops at the first SERVING');
    assert.equal(s.modules.get('db')!.serving, true);
    // not a failure at all: two more failed ticks do not lower it
    s.answer('db', 'none');
    await s.tracker.tick();
    await s.tracker.tick();
    assert.equal(s.modules.get('db')!.serving, true);
  });

  it('a down module is rechecked with a single check, no burst', async () => {
    const s = setup();
    s.tracker.report('register', 'chat', 'c:1', false);
    s.answer('chat', 'none');
    await s.tracker.tick();
    assert.equal(s.checks.length, 1);
  });

  it('keeps a down module registered and rechecks it with backoff, forever', async () => {
    const s = setup({ SERVICE_RECHECK_MAX_MS: '8000', SERVICE_RECONN_INIT_MS: '1000' });
    s.tracker.report('register', 'chat', 'c:1', true);
    s.answer('chat', 'none');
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

  it('a module that answers NOT_SERVING is rechecked on every tick, not backed off', async () => {
    const s = setup({ SERVICE_RECONN_INIT_MS: '60000' });
    s.tracker.report('register', 'chat', 'c:1', true);
    s.answer('chat', false); // e.g. deactivated by its config
    const ticks = 30;
    for (let i = 0; i < ticks; i++) {
      await s.tracker.tick();
      s.clock.now += 5000;
    }
    assert.equal(s.modules.get('chat')!.serving, false, 'reported as not serving');
    // 3 ticks with a burst each, then one check per tick
    assert.equal(s.checks.length, 3 * 4 + (ticks - 3));
    // turns SERVING on the very next tick
    s.answer('chat', true);
    await s.tracker.tick();
    assert.equal(s.modules.get('chat')!.serving, true);
  });

  it('re-registration resets the failure count and the backoff', async () => {
    const s = setup();
    s.tracker.report('register', 'chat', 'c:1', true);
    s.answer('chat', 'none');
    for (let i = 0; i < 3; i++) await s.tracker.tick();
    assert.equal(s.modules.get('chat')!.serving, false);
    s.tracker.report('register', 'chat', 'c:1', false);
    const before = s.checks.length;
    await s.tracker.tick();
    assert.equal(s.checks.length, before + 1, 'checked on the very next tick');
  });

  it('discards a result for an address the module has left meanwhile', async () => {
    const s = setup();
    s.tracker.report('register', 'chat', 'old:1', true);
    let finish!: (v: Outcome) => void;
    s.behaviour.set('chat', () => new Promise<Outcome>(r => (finish = r)));
    const tick = s.tracker.tick();
    await flush();
    s.tracker.report('register', 'chat', 'new:1', true);
    finish('no-answer');
    await tick;
    assert.equal(s.modules.get('chat')!.address, 'new:1');
    assert.equal(s.modules.get('chat')!.serving, true);
    // not counted as a failure either
    s.answer('chat', 'none');
    await s.tracker.tick();
    await s.tracker.tick();
    assert.equal(s.modules.get('chat')!.serving, true);
    assert.ok(s.checks.slice(-6).every(c => c === 'chat@new:1'));
  });

  it('DEBUG__DISABLE_SERVICE_REMOVAL: ticks run and raise, but never lower', async () => {
    const s = setup({ DEBUG__DISABLE_SERVICE_REMOVAL: 'true' });
    s.tracker.adopt('db', 'db:1');
    s.answer('db', true);
    await s.tracker.tick();
    assert.equal(s.modules.get('db')!.serving, true, 'an adopted module turns serving');
    s.answer('db', 'none');
    for (let i = 0; i < 10; i++) await s.tracker.tick();
    assert.equal(s.modules.get('db')!.serving, true);
    assert.ok(!s.published.some(p => p[2] === 'down'));
  });
});

/** Small seeded PRNG (mulberry32) so the random tests are reproducible. */
function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('ModuleHealthTracker with one non-serving replica behind a round-robin address', () => {
  function run(seed: number, ticks: number) {
    const random = seeded(seed);
    const replicas: Outcome[] = ['serving', 'not-serving'];
    // the client's round-robin position is shared with all other traffic: a random
    // number (0-2) of unrelated picks happens between any two checks
    let position = 0;
    const s = setup();
    s.tracker.report('register', 'database', 'db:5000', true);
    s.behaviour.set('database', async () => {
      position += Math.floor(random() * 3);
      return replicas[position++ % 2];
    });
    return (async () => {
      for (let i = 0; i < ticks; i++) {
        await s.tracker.tick();
        s.clock.now += 5000;
      }
      return s;
    })();
  }

  it('never flaps the module (2000 ticks, seeded)', async () => {
    const s = await run(20240601, 2000);
    assert.deepEqual(
      s.published.filter(p => p[2] === 'down'),
      [],
    );
    assert.ok(
      s.published.every(p => p[1] === true),
      'never published as not serving',
    );
    assert.equal(s.modules.get('database')!.serving, true);
  });

  it('does not flap for other seeds either', async () => {
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const s = await run(seed, 2000);
      assert.equal(s.published.filter(p => p[2] === 'down').length, 0, `seed ${seed}`);
    }
  });

  it('still lowers a module whose only replica is dead, within 3 ticks', async () => {
    const s = setup();
    s.tracker.report('register', 'database', 'db:5000', true);
    s.answer('database', 'none');
    let ticks = 0;
    while (s.modules.get('database')!.serving) {
      await s.tracker.tick();
      s.clock.now += 5000;
      ticks++;
    }
    assert.equal(ticks, 3);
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

  it('a failed confirmation counts as one failure; the following ticks lower the module', async () => {
    const s = setup();
    s.tracker.report('probe', 'db', 'db:1', true);
    s.answer('db', false);
    const started = s.clock.now;
    s.tracker.report('probe', 'db', 'db:1', false);
    await flush();
    assert.equal(s.checks.length, 3);
    assert.equal(s.clock.now - started, 500, 'checks are 250ms apart');
    assert.equal(s.modules.get('db')!.serving, true, 'one failed burst does not lower');
    assert.ok(!s.published.some(p => p[2] === 'down'));
    await s.tracker.tick();
    assert.equal(s.modules.get('db')!.serving, true);
    await s.tracker.tick();
    assert.equal(s.modules.get('db')!.serving, false);
    assert.deepEqual(s.published.at(-1), ['db', false, 'down']);
  });

  it('confirmation is single-flight', async () => {
    const s = setup();
    s.tracker.report('probe', 'db', 'db:1', true);
    s.answer('db', false);
    s.tracker.report('probe', 'db', 'db:1', false);
    s.tracker.report('probe', 'db', 'db:1', false);
    await flush();
    assert.ok(s.checks.length <= 6, 'at most the burst in flight and one repeat');
    assert.ok(!s.published.some(p => p[2] === 'down'));
  });

  it('a SERVING registration during a confirmation wins', async () => {
    const s = setup();
    s.tracker.report('register', 'db', 'db:1', true);
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    s.behaviour.set('db', async () => {
      await gate;
      return 'not-serving';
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
      return 'not-serving';
    });
    s.tracker.report('probe', 'db', 'db:1', false);
    await flush();
    s.tracker.report('register', 'db', 'db:1', false); // makes the first one stale
    release();
    await flush();
    await flush();
    assert.ok(s.checks.length > 1, 'a new confirmation ran after the stale one');
    await s.tracker.tick();
    await s.tracker.tick();
    await s.tracker.tick();
    assert.equal(s.modules.get('db')!.serving, false);
  });

  it('a probe never moves a known module; a registration does', async () => {
    const s = setup();
    s.tracker.report('register', 'db', 'db:1', true);
    s.answer('db', false);
    s.tracker.report('probe', 'db', 'elsewhere:1', false);
    await flush();
    assert.equal(s.modules.get('db')!.address, 'db:1');
    assert.ok(s.checks.every(c => c === 'db@db:1'));
    s.tracker.report('probe', 'db', 'elsewhere:1', true);
    assert.equal(s.modules.get('db')!.address, 'db:1');
    assert.deepEqual(s.connected, ['db@db:1', 'db@db:1', 'db@db:1']);
    s.tracker.report('register', 'db', 'db-new:1', false);
    assert.equal(s.modules.get('db')!.address, 'db-new:1');
    assert.equal(s.connected.at(-1), 'db@db-new:1');
  });

  it('a probe for an unknown module creates the entry at the reported address', () => {
    const s = setup();
    s.tracker.report('probe', 'db', 'db:1', true);
    assert.equal(s.modules.get('db')!.address, 'db:1');
  });

  it('confirms against the current address', async () => {
    const s = setup();
    s.tracker.report('register', 'db', 'db:1', true);
    s.answer('db', false);
    s.tracker.report('register', 'db', 'db-new:1', false);
    await flush();
    assert.ok(s.checks.every(c => c === 'db@db-new:1'));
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

  it('a module that answers NOT_SERVING is never pruned, however long it stays inactive', async () => {
    const s = setup();
    s.tracker.report('register', 'chat', 'c:1', false); // registers, then gets deactivated
    s.answer('chat', false);
    for (let t = 0; t < (3 * day) / 5000; t++) {
      await s.tracker.tick();
      s.clock.now += 5000;
    }
    assert.deepEqual(s.pruned, []);
    assert.ok(s.modules.has('chat'));
    assert.equal(s.modules.get('chat')!.serving, false);
    assert.ok(s.clock.now - s.modules.get('chat')!.lastSeenAlive! <= 5000);
  });

  it('prunes a module that gave no answer for the whole period, with its tracking', async () => {
    const s = setup();
    const registeredAt = s.clock.now;
    s.tracker.report('register', 'old', 'o:1', true);
    s.answer('old', 'none');
    for (let i = 0; i < 3; i++) await s.tracker.tick();
    s.clock.now = registeredAt + day - 1;
    await s.tracker.tick();
    assert.ok(s.modules.has('old'));
    s.clock.now = registeredAt + day;
    await s.tracker.tick();
    assert.ok(!s.modules.has('old'));
    assert.deepEqual(s.pruned, ['old']);
  });

  it('a report or registration counts as a sign of life', async () => {
    const s = setup();
    s.tracker.report('register', 'old', 'o:1', false);
    s.answer('old', 'none');
    s.clock.now += day - 1000;
    s.tracker.report('probe', 'old', 'o:1', false);
    s.clock.now += day - 1000;
    await s.tracker.tick();
    assert.ok(s.modules.has('old'));
  });

  it('counts from registration, so nothing is pruned right after a core start', async () => {
    const s = setup();
    s.clock.now = 5_000_000_000; // a late clock must not matter
    s.tracker.report('register', 'chat', 'c:1', false);
    await s.tracker.tick();
    assert.ok(s.modules.has('chat'));
    assert.deepEqual(s.pruned, []);
  });

  it('a module that answers again resets its age', async () => {
    const s = setup();
    s.tracker.report('register', 'chat', 'c:1', false);
    s.answer('chat', 'none');
    s.clock.now += day - 1000;
    await s.tracker.tick();
    s.answer('chat', false); // alive, not serving
    s.clock.now += 10_000_000; // past any backoff
    await s.tracker.tick();
    s.clock.now += day - 1000;
    s.answer('chat', 'none');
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

  it('DEBUG__DISABLE_SERVICE_REMOVAL never prunes', async () => {
    const s = setup({ DEBUG__DISABLE_SERVICE_REMOVAL: 'true' });
    s.tracker.report('register', 'chat', 'c:1', false);
    s.answer('chat', 'none');
    s.clock.now += 1000 * day;
    await s.tracker.tick();
    assert.ok(s.modules.has('chat'));
  });

  it('starts counting for an entry without lastSeenAlive instead of pruning it', async () => {
    const s = setup();
    s.modules.set('bus', { address: 'b:1', serving: false });
    s.clock.now += 1000 * day;
    s.answer('bus', 'none');
    await s.tracker.tick();
    assert.ok(s.modules.has('bus'));
    assert.equal(s.modules.get('bus')!.lastSeenAlive, s.clock.now);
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
    s.tracker.forgetRecentReports(s.tracker.recentReportsSnapshot());
    assert.equal(s.tracker.adopt('db', 'other:1'), false);
    assert.equal(s.modules.get('db')!.address, 'db:1');
    assert.equal(s.tracker.adopt('new', 'n:1'), true);
    assert.equal(s.tracker.recentReportsSnapshot().size, 0);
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
    let finish!: (v: Outcome) => void;
    s.behaviour.set('db', () => new Promise<Outcome>(r => (finish = r)));
    const pending = s.tracker.checkNow('db');
    await flush();
    s.tracker.report('register', 'db', 'new:1', true);
    finish('no-answer');
    await pending;
    assert.equal(s.modules.get('db')!.address, 'new:1');
    assert.equal(s.modules.get('db')!.serving, true);
  });

  it('recent reports are a snapshot that is only forgotten on request', () => {
    const s = setup();
    s.tracker.report('register', 'a', 'a:1', true);
    s.tracker.report('register', 'b', 'b:1', false);
    const snapshot = s.tracker.recentReportsSnapshot();
    assert.deepEqual([...snapshot.keys()].sort(), ['a', 'b']);
    // looking does not consume
    assert.equal(s.tracker.recentReportsSnapshot().size, 2);
    // reported again while the sync was running: that one is not forgotten
    s.tracker.report('register', 'b', 'b:1', false);
    s.tracker.forgetRecentReports(snapshot);
    assert.deepEqual([...s.tracker.recentReportsSnapshot().keys()], ['b']);
    s.tracker.forgetRecentReports(s.tracker.recentReportsSnapshot());
    assert.equal(s.tracker.recentReportsSnapshot().size, 0);
  });

  it('a probe is not a recent report (it cannot move the address)', () => {
    const s = setup();
    s.tracker.report('probe', 'p', 'p:1', true);
    s.tracker.report('probe', 'q', 'q:1', false);
    assert.equal(s.tracker.recentReportsSnapshot().size, 0);
    s.tracker.report('register', 'p', 'p:1', true);
    assert.deepEqual([...s.tracker.recentReportsSnapshot().keys()], ['p']);
  });

  it('a non-serving registration keeps the failures of a failing module, a serving one resets them', async () => {
    const s = setup();
    s.tracker.report('register', 'db', 'db:1', true);
    s.answer('db', 'none');
    await s.tracker.tick(); // failure 1 of 3, still serving
    await s.tracker.tick(); // failure 2
    s.tracker.report('register', 'db', 'db:1', false); // confirmation burst: all fail = failure 3
    await flush();
    await flush();
    assert.equal(s.modules.get('db')!.serving, false, 'failures were not reset');
    // a SERVING registration resets
    s.tracker.report('register', 'db', 'db:1', true);
    s.answer('db', 'none');
    await s.tracker.tick();
    await s.tracker.tick();
    assert.equal(s.modules.get('db')!.serving, true, 'two failures after a raise');
  });

  it('a non-serving registration for a not-serving module is checked on the next tick, despite backoff', async () => {
    const s = setup();
    s.tracker.report('register', 'db', 'db:1', true);
    s.answer('db', 'none');
    for (let i = 0; i < 3; i++) {
      s.clock.now += 3_600_000;
      await s.tracker.tick();
    }
    assert.equal(s.modules.get('db')!.serving, false);
    const before = s.checks.length;
    s.clock.now += 1; // still inside the backoff of the failed recheck
    await s.tracker.tick();
    assert.equal(s.checks.length, before, 'backed off');
    s.answer('db', true);
    s.tracker.report('register', 'db', 'db:2', false);
    await s.tracker.tick();
    assert.ok(s.checks.length > before, 'checked promptly after the registration');
    assert.equal(s.modules.get('db')!.serving, true);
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
