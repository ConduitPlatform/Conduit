import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SingleFlight, StreamRestartPolicy } from './singleFlight.js';

describe('SingleFlight', () => {
  it('refuses a second start until released', () => {
    const f = new SingleFlight();
    assert.equal(f.acquire(), true);
    assert.equal(f.active, true);
    assert.equal(f.acquire(), false);
    assert.equal(f.acquire(), false);
    f.release();
    assert.equal(f.active, false);
    assert.equal(f.acquire(), true);
  });

  it('release without acquire is harmless', () => {
    const f = new SingleFlight();
    f.release();
    assert.equal(f.acquire(), true);
  });
});

describe('StreamRestartPolicy', () => {
  it('backs off while streams end right after opening', () => {
    const p = new StreamRestartPolicy(250, 5000, 10_000);
    assert.deepEqual(
      [0, 5, 100, 9_999, 0, 0].map(lived => p.delayAfterEnd(lived)),
      [250, 500, 1000, 2000, 4000, 5000],
    );
  });

  it('starts over after a stream that stayed up', () => {
    const p = new StreamRestartPolicy(250, 5000, 10_000);
    p.delayAfterEnd(0);
    p.delayAfterEnd(0);
    assert.equal(p.delayAfterEnd(10_000), 250);
    assert.equal(p.delayAfterEnd(0), 500);
  });

  it('restarts a stream that ended normally just like one that failed', () => {
    // the policy only sees how long the stream lived, not why it ended
    const p = new StreamRestartPolicy();
    assert.ok(p.delayAfterEnd(60_000) > 0);
  });
});
