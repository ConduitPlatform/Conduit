import { describe, expect, it } from '@jest/globals';
import { ConduitSchema, TYPE } from '@conduitplatform/grpc-sdk';
import { DatabaseAdapter } from '../DatabaseAdapter.js';

const duplicateKey = () =>
  Object.assign(new Error('E11000 duplicate key error'), { code: 11000 });

type Row = { _id: string; ownerModule?: string; modelOptions?: unknown };

/** A `_DeclaredSchema` model whose reads, creates and updates can be scripted. */
function fakeAdapter(declared: {
  findOne: () => Promise<Row | null>;
  create?: (doc: any) => Promise<unknown>;
  findByIdAndUpdate?: (id: string, doc: any) => Promise<unknown>;
}) {
  const calls = { findOne: 0, create: 0, update: 0 };
  const adapter = Object.create(DatabaseAdapter.prototype) as any;
  const ensured: Array<[string, boolean]> = [];
  adapter.registeredSchemas = new Map();
  adapter.ensureSchemaStorage = async (name: string, withIndexes: boolean) => {
    ensured.push([name, withIndexes]);
  };
  adapter.models = {
    _DeclaredSchema: {
      findOne: async () => {
        calls.findOne++;
        return declared.findOne();
      },
      create: async (doc: any) => {
        calls.create++;
        return declared.create!(doc);
      },
      findByIdAndUpdate: async (id: string, doc: any) => {
        calls.update++;
        return declared.findByIdAndUpdate!(id, doc);
      },
    },
  };
  return { adapter: adapter as DatabaseAdapter<never>, calls, ensured };
}

const schema = () => {
  const s = new ConduitSchema('Client', { a: { type: TYPE.String } }, {});
  s.ownerModule = 'm';
  return s;
};
const save = (adapter: DatabaseAdapter<never>, s: ConduitSchema) =>
  (adapter as any).saveSchemaToDatabase(s);

describe('saveSchemaToDatabase against concurrent replicas', () => {
  it('creates a new schema', async () => {
    const { adapter, calls } = fakeAdapter({
      findOne: async () => null,
      create: async () => ({}),
    });
    await save(adapter, schema());
    expect(calls).toEqual({ findOne: 1, create: 1, update: 0 });
  });

  it('a unique violation because a peer created the row first becomes an update', async () => {
    let created = false;
    const updates: any[] = [];
    const { adapter, calls } = fakeAdapter({
      findOne: async () => (created ? { _id: 'r1', ownerModule: 'm' } : null),
      create: async () => {
        created = true; // the peer's row appears, ours fails
        throw duplicateKey();
      },
      findByIdAndUpdate: async (id, doc) => (updates.push([id, doc.name]), { _id: id }),
    });
    await save(adapter, schema());
    // read, failed create, check that the row exists, read again, update
    expect(calls).toEqual({ findOne: 3, create: 1, update: 1 });
    expect(updates).toEqual([['r1', 'Client']]);
  });

  it('updates again after a peer changed the row at the same time', async () => {
    let conflicts = 1;
    const { adapter, calls } = fakeAdapter({
      findOne: async () => ({ _id: 'r1', ownerModule: 'm' }),
      findByIdAndUpdate: async id => {
        if (conflicts-- > 0) {
          throw Object.assign(new Error('Record has changed since last read'), {
            original: { code: 'ER_CHECKREAD', errno: 1020 },
          });
        }
        return { _id: id };
      },
    });
    await save(adapter, schema());
    expect(calls).toEqual({ findOne: 2, create: 0, update: 2 });
  });

  it('a unique violation with no row under this name (another schema owns the collection) stays an error', async () => {
    const error = duplicateKey();
    const { adapter, calls } = fakeAdapter({
      findOne: async () => null,
      create: async () => {
        throw error;
      },
    });
    await expect(save(adapter, schema())).rejects.toBe(error);
    expect(calls.create).toBe(1);
  });

  it('other create failures are not swallowed', async () => {
    const { adapter, calls } = fakeAdapter({
      findOne: async () => null,
      create: async () => {
        throw new Error('connection lost');
      },
    });
    await expect(save(adapter, schema())).rejects.toThrow('connection lost');
    expect(calls.findOne).toBe(1);
  });

  it('a row deleted by a peer between the read and the update is stored again', async () => {
    let reads = 0;
    const { adapter, calls } = fakeAdapter({
      findOne: async () => (++reads === 1 ? { _id: 'r1', ownerModule: 'm' } : null),
      findByIdAndUpdate: async () => null, // nothing matched: the row is gone
      create: async () => ({}),
    });
    await save(adapter, schema());
    expect(calls).toEqual({ findOne: 2, create: 1, update: 1 });
  });

  it('an update that throws because the row vanished is treated the same', async () => {
    let reads = 0;
    const { adapter, calls } = fakeAdapter({
      findOne: async () => (++reads === 1 ? { _id: 'r1', ownerModule: 'm' } : null),
      findByIdAndUpdate: async () => {
        throw new Error('document not found');
      },
      create: async () => ({}),
    });
    await save(adapter, schema());
    expect(calls.create).toBe(1);
  });

  it('an update that fails while the row still exists is an error', async () => {
    const { adapter, calls } = fakeAdapter({
      findOne: async () => ({ _id: 'r1', ownerModule: 'm' }),
      findByIdAndUpdate: async () => {
        throw new Error('write failed');
      },
    });
    await expect(save(adapter, schema())).rejects.toThrow('write failed');
    expect(calls.update).toBe(1);
  });

  it('gives up after a bounded number of lost races', async () => {
    const { adapter, calls } = fakeAdapter({
      findOne: async () => ({ _id: 'r1', ownerModule: 'm' }),
      findByIdAndUpdate: async () => null,
    });
    await expect(save(adapter, schema())).rejects.toThrow(/SCHEMA_OPERATION_FAILED/);
    expect(calls.update).toBe(3);
  });

  it('a lost create race against another module does not take the schema over', async () => {
    // the ownership check ran before any row existed
    let created = false;
    const updates: any[] = [];
    const { adapter } = fakeAdapter({
      findOne: async () =>
        created ? { _id: 'r1', ownerModule: 'authentication', parentSchema: 'P' } : null,
      create: async () => {
        created = true;
        throw duplicateKey();
      },
      findByIdAndUpdate: async (id, doc) => (updates.push(doc), { _id: id }),
    });
    const s = schema();
    s.ownerModule = 'database';
    await expect(save(adapter, s)).rejects.toThrow(/Not authorized to modify schema/);
    expect(updates).toEqual([]); // the peer's row is untouched
  });

  it('a lost create race against another owner without parent is rejected too', async () => {
    let created = false;
    const updates: any[] = [];
    const { adapter } = fakeAdapter({
      findOne: async () => (created ? { _id: 'r1', ownerModule: 'chat' } : null),
      create: async () => {
        created = true;
        throw duplicateKey();
      },
      findByIdAndUpdate: async (id, doc) => (updates.push(doc), { _id: id }),
    });
    await expect(save(adapter, schema())).rejects.toThrow(
      /Not authorized to modify schema/,
    );
    expect(updates).toEqual([]);
  });

  it('a lost create race against the same owner (two replicas of a module) succeeds', async () => {
    let created = false;
    const updates: any[] = [];
    const { adapter } = fakeAdapter({
      findOne: async () => (created ? { _id: 'r1', ownerModule: 'm' } : null),
      create: async () => {
        created = true;
        throw duplicateKey();
      },
      findByIdAndUpdate: async (id, doc) => (updates.push(doc), { _id: id }),
    });
    await save(adapter, schema());
    expect(updates).toHaveLength(1);
  });

  it('re-makes the storage before it stores a row a peer deleted during the update', async () => {
    let reads = 0;
    const order: string[] = [];
    const { adapter, ensured } = fakeAdapter({
      findOne: async () => (++reads === 1 ? { _id: 'r1', ownerModule: 'm' } : null),
      findByIdAndUpdate: async () => null,
      create: async () => (order.push('create'), {}),
    });
    const ensure = (adapter as any).ensureSchemaStorage;
    (adapter as any).ensureSchemaStorage = async (n: string, w: boolean) => {
      order.push('ensure');
      return ensure(n, w);
    };
    await save(adapter, schema());
    expect(order).toEqual(['ensure', 'create']);
    expect(ensured).toEqual([['Client', false]]);
    // the next publication tells the peers
    expect((adapter as any).resurrected.has('Client')).toBe(true);
  });

  it('re-makes the storage when a schema known here has no row (deleted before our read)', async () => {
    const { adapter, ensured } = fakeAdapter({
      findOne: async () => null,
      create: async () => ({}),
    });
    (adapter as any).registeredSchemas.set('Client', {});
    await save(adapter, schema());
    expect(ensured).toEqual([['Client', false]]);
  });

  it('does not touch the storage for an ordinary first registration or update', async () => {
    const first = fakeAdapter({ findOne: async () => null, create: async () => ({}) });
    await save(first.adapter, schema());
    const update = fakeAdapter({
      findOne: async () => ({ _id: 'r1', ownerModule: 'm' }),
      findByIdAndUpdate: async () => ({}),
    });
    await save(update.adapter, schema());
    expect(first.ensured).toEqual([]);
    expect(update.ensured).toEqual([]);
  });

  it('never stores the _DeclaredSchema itself', async () => {
    const { adapter, calls } = fakeAdapter({ findOne: async () => null });
    const s = new ConduitSchema('_DeclaredSchema', {}, {});
    await save(adapter, s);
    expect(calls).toEqual({ findOne: 0, create: 0, update: 0 });
  });
});
