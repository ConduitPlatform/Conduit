import assert from 'node:assert/strict';
import { it } from 'node:test';
import Authentication from '../Authentication.js';
import * as models from '../models/index.js';
import { createFakeDatabase } from '../utils/fakeDatabase.testutil.js';

it('changes the columns before it changes the rows', async () => {
  const { table, database } = createFakeDatabase();
  for (const model of Object.values(models)) model.getInstance(database as any);
  table('RefreshToken').push({ _id: 'r1', token: 'legacy', createdAt: new Date() });

  // On SQL, a column that used to be required refuses null until the schema is migrated
  let clearedWhenMigrated: boolean | undefined;
  Object.assign(database, {
    deleteSchema: async () => undefined,
    migrate: async (name: string) => {
      if (name === 'RefreshToken') {
        clearedWhenMigrated = table('RefreshToken')[0].token === null;
      }
    },
  });
  const module = Object.assign(Object.create(Authentication.prototype), {
    _grpcSdk: {
      database,
      config: { get: async () => ({}) },
      oncePeerUp: () => () => undefined,
    },
    awaitPeersFromManifest: async () => undefined,
    registerSchemas: async () => undefined,
    subscribeToRealmUpdates: () => undefined,
  });
  await module.onServerStart();

  assert.equal(clearedWhenMigrated, false);
  assert.equal(table('RefreshToken')[0].token, null);
});
