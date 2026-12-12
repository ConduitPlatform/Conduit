import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { waitWithPeriodicWarning } from './periodicWarning.ts';

function fakeTimers() {
  let tick: (() => void) | undefined;
  let cleared = 0;
  return {
    timers: {
      setInterval: (fn: () => void) => {
        tick = fn;
        return 'h';
      },
      clearInterval: () => {
        cleared++;
        tick = undefined;
      },
    },
    fire: () => tick?.(),
    get cleared() {
      return cleared;
    },
    get active() {
      return tick !== undefined;
    },
  };
}

describe('waitWithPeriodicWarning', () => {
  it('warns every interval while waiting, then returns the result and stops', async () => {
    const t = fakeTimers();
    const warnings: number[] = [];
    let release!: (v: string) => void;
    const p = waitWithPeriodicWarning(
      () => new Promise<string>(r => (release = r)),
      30000,
      e => warnings.push(e),
      t.timers,
    );
    t.fire();
    t.fire();
    release('ok');
    assert.equal(await p, 'ok');
    assert.deepEqual(warnings, [30000, 60000]);
    assert.equal(t.cleared, 1);
    assert.equal(t.active, false);
  });

  it('clears the timer when the wait fails', async () => {
    const t = fakeTimers();
    await assert.rejects(
      waitWithPeriodicWarning(
        () => Promise.reject(new Error('x')),
        1,
        () => {},
        t.timers,
      ),
      /x/,
    );
    assert.equal(t.cleared, 1);
  });
});
