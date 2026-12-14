import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Backoff, LogThrottle } from './backoff.js';

describe('Backoff', () => {
  it('doubles from the initial delay up to the cap', () => {
    const b = new Backoff(250, 2000);
    assert.deepEqual(
      [b.next(), b.next(), b.next(), b.next(), b.next(), b.next()],
      [250, 500, 1000, 2000, 2000, 2000],
    );
  });

  it('starts over after reset', () => {
    const b = new Backoff(250, 2000);
    b.next();
    b.next();
    b.reset();
    assert.equal(b.next(), 250);
  });
});

describe('LogThrottle', () => {
  it('lets one message through per interval', () => {
    let now = 1_000;
    const t = new LogThrottle(10_000, () => now);
    assert.equal(t.shouldLog(), true);
    now += 9_999;
    assert.equal(t.shouldLog(), false);
    now += 1;
    assert.equal(t.shouldLog(), true);
    assert.equal(t.shouldLog(), false);
  });
});
