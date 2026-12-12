import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { createServingEdgeWakeUp } from '../src/utils/servingEdge.ts';

const EVENT = 'module-connection-update:database';

function setup(initiallyServing = true) {
  const emitter = new EventEmitter();
  const wakeUp = createServingEdgeWakeUp(emitter, EVENT, initiallyServing);
  let wakes = 0;
  const unsubscribe = wakeUp.retryNow(() => wakes++);
  return { emitter, wakeUp, unsubscribe, wakes: () => wakes };
}

describe('createServingEdgeWakeUp', () => {
  it('does not wake on repeated serving events', () => {
    const { emitter, wakes } = setup(true);
    emitter.emit(EVENT, true);
    emitter.emit(EVENT, true);
    emitter.emit(EVENT, true);
    assert.equal(wakes(), 0);
  });

  it('wakes once on a not-serving to serving transition', () => {
    const { emitter, wakes } = setup(true);
    emitter.emit(EVENT, false);
    assert.equal(wakes(), 0);
    emitter.emit(EVENT, true);
    emitter.emit(EVENT, true);
    assert.equal(wakes(), 1);
  });

  it('wakes when the database starts out not serving', () => {
    const { emitter, wakes } = setup(false);
    emitter.emit(EVENT, true);
    assert.equal(wakes(), 1);
  });

  it('tracks state across waits and during attempts', () => {
    const { emitter, wakeUp, unsubscribe, wakes } = setup(true);
    unsubscribe();
    // transition while no wait is active: the next wait must wake immediately
    emitter.emit(EVENT, false);
    emitter.emit(EVENT, true);
    let woken = 0;
    wakeUp.retryNow(() => woken++);
    assert.equal(woken, 1);
    assert.equal(wakes(), 0);
    // state kept: a health tick on a serving database is not an edge
    emitter.emit(EVENT, true);
    assert.equal(woken, 1);
  });

  it('does not wake a wait that has ended', () => {
    const { emitter, unsubscribe, wakes } = setup(false);
    unsubscribe();
    emitter.emit(EVENT, true);
    assert.equal(wakes(), 0);
  });

  it('dispose removes the listener', () => {
    const { emitter, wakeUp } = setup(true);
    assert.equal(emitter.listenerCount(EVENT), 1);
    wakeUp.dispose();
    assert.equal(emitter.listenerCount(EVENT), 0);
  });
});
