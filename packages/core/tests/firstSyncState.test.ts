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

  it('gates repair on the first sync only when a database is registered', () => {
    const state = createFirstSyncState();
    assert.equal(state.repairAllowed(false), true);
    assert.equal(state.repairAllowed(true), false);
    state.completeFirstSync();
    assert.equal(state.repairAllowed(true), true);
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
