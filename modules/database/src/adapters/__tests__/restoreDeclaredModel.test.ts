import { describe, expect, it } from '@jest/globals';
import { ConduitSchema, TYPE } from '@conduitplatform/grpc-sdk';
import { ModuleError } from '@conduitplatform/module-tools';
import { DatabaseAdapter } from '../DatabaseAdapter.js';
import { KeyedMutex } from '../../utils/keyedMutex.js';
import { errors } from '../../errors.js';

function fakeAdapter(failWith?: unknown) {
  const adapter = Object.create(DatabaseAdapter.prototype) as any;
  const compiled: any[] = [];
  Object.assign(adapter, {
    models: { _DeclaredSchema: { findOne: async () => null } },
    registeredSchemas: new Map(),
    foreignSchemaCollections: new Set(),
    legacyDeployment: true,
    schemaLocks: new KeyedMutex(),
    grpcSdk: { bus: { publish: () => undefined } },
    getSchemaModel: () => ({ model: { findOne: async () => null } }),
    getCollectionName: (s: ConduitSchema) => s.name,
    publishSchema: () => undefined,
    _createSchemaFromAdapter: async (schema: any, saveToDb: boolean, sync: boolean) => {
      compiled.push({ fields: schema.fields, saveToDb, sync });
      adapter.models[schema.name] = { originalSchema: schema };
      if (failWith && compiled.length === 1) throw failWith;
      return adapter.models[schema.name];
    },
  });
  return { adapter: adapter as DatabaseAdapter<never>, compiled };
}

const loser = () => {
  const s = new ConduitSchema('T', { l: { type: TYPE.String } }, {});
  s.ownerModule = 'database';
  return s;
};

describe('a registration that loses a create race to another owner', () => {
  it('puts the winner back in memory (no DDL, nothing stored) and still fails', async () => {
    const winnerFields = { w: { type: TYPE.String } };
    const error = Object.assign(new ModuleError(errors.SCHEMA_NOT_OWNED), {
      declaredRow: { fields: winnerFields, ownerModule: 'authentication' },
    });
    const { adapter, compiled } = fakeAdapter(error);
    await expect(adapter.createSchemaFromAdapter(loser(), false, true)).rejects.toBe(
      error,
    );
    expect(compiled).toHaveLength(2);
    expect(compiled[1]).toEqual({ fields: winnerFields, saveToDb: false, sync: true });
    expect((adapter as any).models.T.originalSchema.ownerModule).toBe('authentication');
    expect((adapter as any).registeredSchemas.get('T').fields).toEqual(winnerFields);
  });

  it('leaves other failures alone', async () => {
    const { adapter, compiled } = fakeAdapter(new Error('boom'));
    await expect(adapter.createSchemaFromAdapter(loser(), false, true)).rejects.toThrow(
      'boom',
    );
    expect(compiled).toHaveLength(1);
  });
});
