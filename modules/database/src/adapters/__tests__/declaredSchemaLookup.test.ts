import { describe, expect, it, jest } from '@jest/globals';
import { ConduitSchema, TYPE } from '@conduitplatform/grpc-sdk';
import { DatabaseAdapter } from '../DatabaseAdapter.js';
import { KeyedMutex } from '../../utils/keyedMutex.js';

function fakeAdapter(findOne: () => Promise<unknown>, maxConnTimeoutMs = 20) {
  const adapter = Object.create(DatabaseAdapter.prototype) as any;
  const created: any[] = [];
  Object.assign(adapter, {
    models: { _DeclaredSchema: { findOne } },
    maxConnTimeoutMs,
    schemaLocks: new KeyedMutex(),
    createSchemaLocked: async (s: any) => (created.push(s), s),
    ensureSchemaStorage: jest.fn(async () => undefined),
  });
  return { adapter: adapter as DatabaseAdapter<never>, created, any: adapter };
}

const message = (extra: Record<string, unknown> = {}) => {
  const s = new ConduitSchema('T', { a: { type: TYPE.String } }, {});
  s.ownerModule = 'm';
  return Object.assign(s, extra);
};

describe('isSchemaDeclared', () => {
  it('answers unknown instead of throwing when the read fails', async () => {
    const { adapter } = fakeAdapter(async () => {
      throw new Error('connection lost');
    });
    await expect(adapter.isSchemaDeclared('T')).resolves.toBeUndefined();
  });

  it('answers unknown when the read takes longer than the connection timeout', async () => {
    const { adapter } = fakeAdapter(() => new Promise(() => undefined), 10);
    await expect(adapter.isSchemaDeclared('T')).resolves.toBeUndefined();
  });

  it('answers whether the row exists otherwise', async () => {
    expect(
      await fakeAdapter(async () => ({ _id: 1 })).adapter.isSchemaDeclared('T'),
    ).toBe(true);
    expect(await fakeAdapter(async () => null).adapter.isSchemaDeclared('T')).toBe(false);
  });
});

describe('applyPeerSchema', () => {
  it('still applies a create when the declared-schema read fails', async () => {
    const { adapter, created } = fakeAdapter(async () => {
      throw new Error('connection lost');
    });
    await adapter.applyPeerSchema(message());
    expect(created).toHaveLength(1);
  });

  it('ignores a create whose row is gone', async () => {
    const { adapter, created } = fakeAdapter(async () => null);
    await expect(adapter.applyPeerSchema(message())).resolves.toBeUndefined();
    expect(created).toHaveLength(0);
  });

  it('compiles the stored definition when it is newer than the message', async () => {
    const stored = { a: { type: TYPE.String }, b: { type: TYPE.String } };
    const { adapter, created } = fakeAdapter(async () => ({
      fields: stored,
      compiledFields: stored,
    }));
    await adapter.applyPeerSchema(message());
    expect(created[0].fields).toEqual(stored);
  });

  it('makes sure the storage exists only when the peer says it re-created the row', async () => {
    const plain = fakeAdapter(async () => ({ fields: { a: { type: TYPE.String } } }));
    await plain.adapter.applyPeerSchema(message());
    expect(plain.any.ensureSchemaStorage).not.toHaveBeenCalled();

    const flagged = fakeAdapter(async () => ({ fields: { a: { type: TYPE.String } } }));
    await flagged.adapter.applyPeerSchema(message({ resync: true }));
    expect(flagged.any.ensureSchemaStorage).toHaveBeenCalledWith('T', true);
    expect(flagged.created[0].resync).toBeUndefined();
  });
});
