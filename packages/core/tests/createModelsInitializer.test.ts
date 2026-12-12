import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createModelsInitializer } from '../src/utils/createModelsInitializer.ts';

function setup(registerFailures: unknown[] = [], syncFailures: unknown[] = []) {
  const calls: string[] = [];
  let registers = 0;
  let syncs = 0;
  const initialize = createModelsInitializer({
    register: async () => {
      calls.push('register');
      if (registers < registerFailures.length) throw registerFailures[registers++];
      registers++;
    },
    sync: async () => {
      calls.push('sync');
      if (syncs < syncFailures.length) throw syncFailures[syncs++];
      syncs++;
    },
    onFirstAttempt: () => calls.push('started'),
  });
  return { initialize, calls };
}

describe('createModelsInitializer', () => {
  it('announces the first attempt, registers, then syncs', async () => {
    const { initialize, calls } = setup();
    await initialize();
    assert.deepEqual(calls, ['started', 'register', 'sync']);
  });

  it('does not register again once registration succeeded', async () => {
    const { initialize, calls } = setup([], [new Error('sync')]);
    await assert.rejects(initialize(), /sync/);
    await initialize();
    assert.deepEqual(calls, ['started', 'register', 'sync', 'sync']);
  });

  it('retries registration until it succeeds, announcing only the first attempt', async () => {
    const { initialize, calls } = setup([new Error('a'), new Error('b')]);
    await assert.rejects(initialize(), /a/);
    await assert.rejects(initialize(), /b/);
    await initialize();
    assert.deepEqual(calls, ['started', 'register', 'register', 'register', 'sync']);
  });
});
