import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CoreInstanceTokens } from './coreInstanceTokens.js';

describe('CoreInstanceTokens', () => {
  it('does not ask for a replay for the core of the first registration', () => {
    const t = new CoreInstanceTokens();
    t.record('a');
    assert.equal(t.replayNeeded('a'), false);
  });

  it('asks for a replay for an unseen core, once', () => {
    const t = new CoreInstanceTokens();
    t.record('a');
    assert.equal(t.replayNeeded('b'), true);
    assert.equal(t.replayNeeded('b'), false);
    assert.equal(t.replayNeeded('a'), false);
  });

  it('always asks for a replay when the core sends no id', () => {
    const t = new CoreInstanceTokens();
    t.record('');
    assert.equal(t.replayNeeded(''), true);
    assert.equal(t.replayNeeded(undefined), true);
    assert.equal(t.replayNeeded(''), true);
  });

  it('an older core (no id) is not replayed to after a quiet recycle, a new one always', () => {
    const t = new CoreInstanceTokens();
    assert.equal(t.replayNeeded('', true), false);
    assert.equal(t.replayNeeded(undefined, true), false);
    assert.equal(t.replayNeeded('', false), true);
    // with an id the quiet recycle is irrelevant: the id decides alone
    t.record('a');
    assert.equal(t.replayNeeded('b', true), true);
    assert.equal(t.replayNeeded('a', true), false);
  });

  it('is bounded: the oldest ids are forgotten', () => {
    const t = new CoreInstanceTokens(3);
    for (const id of ['a', 'b', 'c', 'd']) t.record(id);
    assert.equal(t.replayNeeded('a'), true); // evicted; re-adding evicts b
    assert.equal(t.replayNeeded('d'), false);
    assert.equal(t.replayNeeded('b'), true);
  });

  it('a seen id counts as recently used', () => {
    const t = new CoreInstanceTokens(2);
    t.record('a');
    t.record('b');
    assert.equal(t.replayNeeded('a'), false); // a is now newest
    t.record('c'); // evicts b
    assert.equal(t.replayNeeded('a'), false);
    assert.equal(t.replayNeeded('b'), true);
  });
});
