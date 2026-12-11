import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { migrateLegacySlackId, SlackUserStore } from './slack.identity.js';

function makeStore(users: Array<Record<string, any>>) {
  const updates: Array<{
    query: Record<string, unknown>;
    update: Record<string, unknown>;
  }> = [];
  const store: SlackUserStore = {
    async findMany(query) {
      return users.filter(u => u.slack?.id === query['slack.id']);
    },
    async updateMany(query, update) {
      updates.push({ query, update });
    },
  };
  return { store, updates };
}

describe('migrateLegacySlackId', () => {
  it('moves the account with the legacy id to the user id', async () => {
    const { store, updates } = makeStore([
      { _id: 'u1', slack: { id: 'hash1', data: { team: 'T1' } } },
    ]);
    await migrateLegacySlackId(store, { userId: 'U1', legacyId: 'hash1', teamId: 'T1' });
    assert.deepEqual(updates, [{ query: { _id: 'u1' }, update: { 'slack.id': 'U1' } }]);
  });

  it('does nothing when an account already holds the user id', async () => {
    const { store, updates } = makeStore([
      { _id: 'u1', slack: { id: 'U1' } },
      { _id: 'u2', slack: { id: 'hash1' } },
    ]);
    await migrateLegacySlackId(store, { userId: 'U1', legacyId: 'hash1' });
    assert.equal(updates.length, 0);
  });

  it('does nothing when no account holds the legacy id', async () => {
    const { store, updates } = makeStore([{ _id: 'u1', slack: { id: 'other' } }]);
    await migrateLegacySlackId(store, { userId: 'U1', legacyId: 'hash1' });
    assert.equal(updates.length, 0);
  });

  it('does not guess between several accounts sharing the legacy id', async () => {
    const { store, updates } = makeStore([
      { _id: 'u1', slack: { id: 'hash1' } },
      { _id: 'u2', slack: { id: 'hash1' } },
    ]);
    await migrateLegacySlackId(store, { userId: 'U1', legacyId: 'hash1' });
    assert.equal(updates.length, 0);
  });

  it('skips an account stored for a different workspace', async () => {
    const { store, updates } = makeStore([
      { _id: 'u1', slack: { id: 'hash1', data: { team: 'T2' } } },
    ]);
    await migrateLegacySlackId(store, { userId: 'U1', legacyId: 'hash1', teamId: 'T1' });
    assert.equal(updates.length, 0);
  });
});
