import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import './resolveTsSources.ts';

const { createFirstSyncState, decideFirstSyncCopy, shouldAdoptDatabaseConfig } =
  await import('../src/utils/firstSyncState.ts');

describe('createFirstSyncState', () => {
  it('marks provisional until the first sync really completed', () => {
    const state = createFirstSyncState();
    state.markProvisional('chat');
    assert.deepEqual([...state.snapshot()], ['chat']);
    state.completeFirstSync();
    state.markProvisional('sms');
    assert.deepEqual([...state.snapshot()], ['chat']);
  });

  it('is not affected by anything but completeFirstSync (a passed deadline)', () => {
    // the deadline only releases waiters; it does not touch this state
    const state = createFirstSyncState();
    state.markProvisional('chat');
    assert.equal(state.firstSyncDone, false);
    state.markProvisional('sms');
    assert.equal(state.snapshot().size, 2);
  });

  it('settles only the names the sync used', () => {
    const state = createFirstSyncState();
    state.markProvisional('a');
    const used = state.snapshot();
    state.markProvisional('b');
    state.settle(used);
    assert.deepEqual([...state.snapshot()], ['b']);
  });

  it('keeps writes seeded after the first sync unverified until reconcile dealt with them', () => {
    const state = createFirstSyncState();
    state.completeFirstSync();
    state.markProvisional('chat');
    assert.equal(state.isUnverified('chat'), true);
    assert.equal(state.snapshot().size, 0);
    state.clearUnverified('chat');
    assert.equal(state.isUnverified('chat'), false);
  });

  it('an explicit write clears both marks, so no database copy is adopted over it', () => {
    const state = createFirstSyncState();
    state.markProvisional('a');
    state.markExplicit('a');
    assert.equal(state.snapshot().size, 0);
    state.completeFirstSync();
    state.markProvisional('b');
    state.markExplicit('b');
    assert.equal(state.isUnverified('b'), false);
  });

  it('gates repair on the first sync only when a database is registered', () => {
    const state = createFirstSyncState();
    assert.equal(state.repairAllowed(false), true);
    assert.equal(state.repairAllowed(true), false);
    state.completeFirstSync();
    assert.equal(state.repairAllowed(true), true);
  });

  it('allows a memory-only repair once the wait for the first sync timed out', () => {
    const state = createFirstSyncState();
    assert.equal(state.repairAllowed(true, false), false);
    assert.equal(state.repairAllowed(true, true), true);
    assert.equal(state.firstSyncDone, false);
  });

  it('marks a config restored from memory before the sync provisional, not one from the database', () => {
    const state = createFirstSyncState();
    state.repairedWithoutSync('chat', 'memory');
    state.repairedWithoutSync('sms', 'database');
    assert.deepEqual([...state.snapshot()], ['chat']);
    // the database wins it when the sync finally runs
    assert.equal(
      decideFirstSyncCopy({
        dbVersion: 1,
        redisConfig: { a: 1 },
        redisVersion: 9,
        provisional: state.snapshot().has('chat'),
      }),
      'database',
    );
    state.completeFirstSync();
    state.repairedWithoutSync('storage', 'memory');
    assert.deepEqual([...state.snapshot()], ['chat']);
  });
});

describe('decideFirstSyncCopy', () => {
  const base = {
    dbVersion: 2,
    redisConfig: { a: 1 },
    redisVersion: 5,
    provisional: false,
  };
  it('database wins when Redis has nothing, or ties/leads by version', () => {
    assert.equal(decideFirstSyncCopy({ ...base, redisConfig: null }), 'database');
    assert.equal(decideFirstSyncCopy({ ...base, dbVersion: 5 }), 'database');
    assert.equal(decideFirstSyncCopy(base), 'redis');
  });
  it('a provisional config loses to the database whatever the version', () => {
    assert.equal(decideFirstSyncCopy({ ...base, provisional: true }), 'database');
  });
});

describe('shouldAdoptDatabaseConfig', () => {
  const base = {
    decision: 'database' as const,
    provisional: true,
    previousConfig: { auth: { tokenSecret: 'random' } },
    databaseConfig: { auth: { tokenSecret: 'stored' } },
  };
  it('adopts a replaced provisional config', () => {
    assert.equal(shouldAdoptDatabaseConfig(base), true);
    assert.equal(shouldAdoptDatabaseConfig({ ...base, previousConfig: null }), true);
  });
  it('does not when the value did not change, was not provisional, or lost', () => {
    assert.equal(
      shouldAdoptDatabaseConfig({
        ...base,
        previousConfig: { auth: { tokenSecret: 'stored' } },
      }),
      false,
    );
    assert.equal(shouldAdoptDatabaseConfig({ ...base, provisional: false }), false);
    assert.equal(shouldAdoptDatabaseConfig({ ...base, decision: 'redis' }), false);
  });
});
