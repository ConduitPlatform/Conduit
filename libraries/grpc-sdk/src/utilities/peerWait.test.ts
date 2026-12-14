import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type PeerCheckResult,
  type PeerWaitDeps,
  waitForServingPeer,
} from './peerWait.js';

/** a manual clock: timers fire only when the test says so */
function harness(opts: { flag?: boolean; results?: (PeerCheckResult | Error)[] } = {}) {
  let flag = opts.flag ?? true;
  const listeners = new Set<() => void>();
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextId = 0;
  const results = opts.results ?? [];
  const log = { checks: 0, delays: [] as number[], signals: [] as AbortSignal[] };
  let delay = 500;
  const deps: PeerWaitDeps = {
    flagUp: () => flag,
    onFlagChange: l => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    check: async signal => {
      log.checks++;
      log.signals.push(signal);
      const r = results.shift() ?? 'not-serving';
      if (r instanceof Error) throw r;
      return r;
    },
    nextDelayMs: () => {
      const d = delay;
      delay = Math.min(delay * 2, 2000);
      log.delays.push(d);
      return d;
    },
    resetDelay: () => {
      delay = 500;
    },
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return () => timers.delete(id);
    },
  };
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const fireTimers = async () => {
    for (const [id, t] of [...timers]) {
      timers.delete(id);
      t.fn();
    }
    await flush();
  };
  return {
    deps,
    log,
    listeners,
    timers,
    flush,
    fireTimers,
    setFlag(v: boolean) {
      flag = v;
      for (const l of [...listeners]) l();
    },
  };
}

function track(p: Promise<boolean>) {
  const state = { done: false };
  p.then(() => (state.done = true));
  return state;
}

describe('waitForServingPeer', () => {
  it('resolves only after the flag is up AND the peer answers SERVING', async () => {
    const h = harness({ flag: false, results: ['serving'] });
    const w = waitForServingPeer(h.deps);
    const s = track(w.promise);
    await h.flush();
    assert.equal(h.log.checks, 0); // no direct check while core says down
    assert.equal(s.done, false);
    h.setFlag(true);
    await h.flush();
    assert.equal(h.log.checks, 1);
    assert.equal(s.done, true);
    assert.equal(h.listeners.size, 0);
    assert.equal(h.timers.size, 0);
  });

  it('does not resolve on the flag alone while the peer says NOT_SERVING or is unreachable', async () => {
    const h = harness({
      results: ['not-serving', 'unreachable', new Error('boom'), 'serving'],
    });
    const w = waitForServingPeer(h.deps);
    const s = track(w.promise);
    await h.flush();
    for (let i = 0; i < 3; i++) {
      assert.equal(s.done, false);
      await h.fireTimers();
    }
    assert.equal(h.log.checks, 4);
    assert.equal(s.done, true);
    assert.deepEqual(h.log.delays, [500, 1000, 2000]); // backs off, capped
  });

  it('counts UNIMPLEMENTED as serving', async () => {
    const h = harness({ results: ['unimplemented'] });
    const s = track(waitForServingPeer(h.deps).promise);
    await h.flush();
    assert.equal(s.done, true);
  });

  it('does not resolve if core took the flag back while the peer was asked', async () => {
    const h = harness({ results: ['serving'] });
    h.deps.check = async () => {
      h.setFlag(false);
      return 'serving';
    };
    const s = track(waitForServingPeer(h.deps).promise);
    await h.flush();
    assert.equal(s.done, false);
    h.deps.check = async () => 'serving';
    h.setFlag(true); // flapping back up wakes the wait right away
    await h.flush();
    assert.equal(s.done, true);
  });

  it('a flag change wakes the wait early with a fresh delay', async () => {
    const h = harness({ results: ['not-serving', 'not-serving', 'serving'] });
    const s = track(waitForServingPeer(h.deps).promise);
    await h.flush();
    await h.fireTimers(); // delay 500 -> next 1000
    assert.equal(h.log.checks, 2);
    h.setFlag(true); // an event: no timer needed
    await h.flush();
    assert.equal(h.log.checks, 3);
    assert.equal(s.done, true);
    assert.deepEqual(h.log.delays, [500, 1000]); // no further wait was needed
  });

  it('cancel stops the timer, the listener and the in-flight check, and never settles', async () => {
    const h = harness({ results: ['not-serving'] });
    const w = waitForServingPeer(h.deps);
    const s = track(w.promise);
    await h.flush();
    assert.equal(h.timers.size, 1);
    assert.equal(h.listeners.size, 1);
    w.cancel();
    w.cancel(); // idempotent
    await h.flush();
    assert.equal(h.timers.size, 0);
    assert.equal(h.listeners.size, 0);
    assert.equal(h.log.signals[0].aborted, true);
    h.setFlag(true);
    await h.flush();
    assert.equal(h.log.checks, 1);
    assert.equal(s.done, false);
  });

  it('cancel during a check aborts it and does not resolve', async () => {
    const h = harness();
    let release!: (r: PeerCheckResult) => void;
    h.deps.check = signal =>
      new Promise<PeerCheckResult>((resolve, reject) => {
        release = resolve;
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const w = waitForServingPeer(h.deps);
    const s = track(w.promise);
    await h.flush();
    w.cancel();
    await h.flush();
    assert.equal(s.done, false);
    assert.equal(h.timers.size, 0);
    assert.equal(h.listeners.size, 0);
    release('serving');
  });
});
