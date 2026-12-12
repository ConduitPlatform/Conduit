import { describe, expect, it } from '@jest/globals';
import { ConduitSchema, TYPE } from '@conduitplatform/grpc-sdk';
import { DatabaseAdapter } from '../DatabaseAdapter.js';
import { KeyedMutex } from '../../utils/keyedMutex.js';

const delay = () => new Promise<void>(r => setTimeout(r, 5));

/**
 * Mimics the mongoose adapter's compile bookkeeping: a name that was compiled but is not
 * yet in registeredSchemas (the snapshot is taken after the awaits) is not deleted
 * first, so compiling it again throws like mongoose.model() does.
 */
function fakeAdapter(withLock: boolean) {
  const compiled = new Set<string>();
  let concurrent = 0;
  let maxConcurrent = 0;
  const adapter = Object.create(DatabaseAdapter.prototype) as any;
  Object.assign(adapter, {
    models: { _DeclaredSchema: { findOne: async () => null } },
    registeredSchemas: new Map(),
    foreignSchemaCollections: new Set(),
    legacyDeployment: true,
    schemaLocks: new KeyedMutex(),
    grpcSdk: { bus: { publish: () => undefined } },
    getSchemaModel: () => ({ model: { findOne: async () => (await delay(), null) } }),
    getCollectionName: (s: ConduitSchema) => s.name,
    publishSchema: () => undefined,
    _createSchemaFromAdapter: async (schema: ConduitSchema) => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      try {
        if (adapter.registeredSchemas.has(schema.name)) {
          compiled.delete(schema.name);
        }
        if (compiled.has(schema.name)) {
          throw new Error(`Cannot overwrite '${schema.name}' model once compiled.`);
        }
        compiled.add(schema.name);
        adapter.models[schema.name] = { originalSchema: schema };
        await delay(); // saveSchemaToDatabase / createIndexes
        adapter.registeredSchemas.set(schema.name, schema);
        return adapter.models[schema.name];
      } finally {
        concurrent--;
      }
    },
  });
  if (!withLock) {
    // the pre-fix behaviour
    adapter.schemaLocks = { runExclusive: (_k: string, task: () => unknown) => task() };
  }
  return {
    adapter: adapter as DatabaseAdapter<never>,
    max: () => maxConcurrent,
    compiled,
  };
}

const schema = (name: string) => {
  const s = new ConduitSchema(name, { a: { type: TYPE.String } }, {});
  s.ownerModule = 'm';
  return s;
};

describe('createSchemaFromAdapter concurrency', () => {
  it('reproduces the overwrite error without serialization', async () => {
    const { adapter } = fakeAdapter(false);
    const results = await Promise.allSettled([
      adapter.createSchemaFromAdapter(schema('Client'), false, true),
      adapter.createSchemaFromAdapter(schema('Client'), false, true),
    ]);
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
  });

  it('serializes concurrent creates of the same schema name', async () => {
    const { adapter, max } = fakeAdapter(true);
    const results = await Promise.allSettled([
      adapter.createSchemaFromAdapter(schema('Client'), false, true),
      adapter.createSchemaFromAdapter(schema('Client'), false, true),
      adapter.createSchemaFromAdapter(schema('Client'), false, false, true),
    ]);
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
    expect(max()).toBe(1);
  });

  it('keeps different schema names parallel', async () => {
    const { adapter, max } = fakeAdapter(true);
    await Promise.all(
      ['A', 'B', 'C'].map(n => adapter.createSchemaFromAdapter(schema(n), false, true)),
    );
    expect(max()).toBe(3);
  });

  it('keeps working after a failed create', async () => {
    const { adapter } = fakeAdapter(true);
    const bad = schema('Client');
    (adapter as any).checkModelOwnership = async () => false;
    await expect(adapter.createSchemaFromAdapter(bad, false, true)).rejects.toBeDefined();
    (adapter as any).checkModelOwnership = async () => true;
    await expect(
      adapter.createSchemaFromAdapter(schema('Client'), false, true),
    ).resolves.toBeDefined();
  });

  it('rejects, rather than throws, when the schema is missing', async () => {
    const { adapter } = fakeAdapter(true);
    let returned: Promise<unknown> | undefined;
    expect(() => {
      returned = adapter.createSchemaFromAdapter(undefined as any);
    }).not.toThrow();
    await expect(returned).rejects.toBeDefined();
  });

  it('runs a delete of the same name after the create it raced, and not alongside', async () => {
    const { adapter, compiled } = fakeAdapter(true);
    const log: string[] = [];
    // what an adapter's deleteSchema() does: its work runs inside the schema lock
    const deleteSchema = (name: string) =>
      (adapter as any).runSchemaExclusive(name, async () => {
        log.push('delete start');
        await delay();
        delete (adapter as any).models[name];
        compiled.delete(name); // mongoose.connection.deleteModel
        (adapter as any).registeredSchemas.delete(name);
        log.push('delete end');
      });
    const create = adapter
      .createSchemaFromAdapter(schema('Client'), false, true)
      .then(() => log.push('create done'));
    const del = deleteSchema('Client');
    const other = (adapter as any).runSchemaExclusive('Other', async () => {
      log.push('other');
    });
    await Promise.all([create, del, other]);
    expect(log.indexOf('create done')).toBeLessThan(log.indexOf('delete start'));
    expect((adapter as any).models.Client).toBeUndefined();
    // a different name is not held back by it
    expect(log.indexOf('other')).toBeLessThan(log.indexOf('create done'));
    // and a create after the delete compiles again
    await expect(
      adapter.createSchemaFromAdapter(schema('Client'), false, true),
    ).resolves.toBeDefined();
  });
});
