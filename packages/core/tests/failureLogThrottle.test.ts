import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createFailureLogThrottle } from '../src/utils/failureLogThrottle.ts';

describe('createFailureLogThrottle', () => {
  it('logs the first failure, then at most once per interval', () => {
    const t = createFailureLogThrottle(1000);
    assert.equal(t.onFailure('db', 0), true);
    assert.equal(t.onFailure('db', 1), false);
    assert.equal(t.onFailure('db', 999), false);
    assert.equal(t.onFailure('db', 1000), true);
    assert.equal(t.onFailure('db', 1500), false);
  });

  it('tracks modules independently', () => {
    const t = createFailureLogThrottle(1000);
    assert.equal(t.onFailure('a', 0), true);
    assert.equal(t.onFailure('b', 10), true);
    assert.equal(t.onFailure('a', 20), false);
  });

  it('a recovery is reported once and starts a new outage', () => {
    const t = createFailureLogThrottle(1000);
    assert.equal(t.onSuccess('db'), false); // never failed
    t.onFailure('db', 0);
    assert.equal(t.onSuccess('db'), true);
    assert.equal(t.onSuccess('db'), false);
    assert.equal(t.onFailure('db', 5), true); // new outage logs at once
  });

  it('defaults to 10 minutes', () => {
    const t = createFailureLogThrottle();
    assert.equal(t.onFailure('db', 0), true);
    assert.equal(t.onFailure('db', 599_999), false);
    assert.equal(t.onFailure('db', 600_000), true);
  });
});
