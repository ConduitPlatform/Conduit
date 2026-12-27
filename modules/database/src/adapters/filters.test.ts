// The same filters return the same documents on every database. Runs on SQLite by
// default; XR_DB_TYPE (mongodb | postgres | mariadb | mysql) and XR_DB_URI select another.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { ConduitModel, Indexable } from '@conduitplatform/grpc-sdk';

const dbType = process.env.XR_DB_TYPE ?? 'sqlite';
const dbUri = process.env.XR_DB_URI ?? 'sqlite::memory:';

type AnyAdapter = import('./DatabaseAdapter.js').DatabaseAdapter<any>;

describe(`filters (${dbType})`, () => {
  const tag = `Fl${Date.now().toString(36)}`;
  const label = `${tag}Label`;
  let adapter: AnyAdapter;
  let docs: any;
  let lists: any;
  let owned: any;
  let x: string;
  let y: string;

  async function makeAdapter(): Promise<AnyAdapter> {
    if (dbType === 'mongodb') {
      const { MongooseAdapter } = await import('./mongoose-adapter/index.js');
      return new MongooseAdapter(dbUri);
    }
    if (dbType === 'postgres') {
      const { PostgresAdapter } = await import(
        './sequelize-adapter/postgres-adapter/index.js'
      );
      return new PostgresAdapter(dbUri);
    }
    const { SQLAdapter } = await import('./sequelize-adapter/sql-adapter/index.js');
    return new SQLAdapter(dbUri);
  }

  // Stands in for the authorization module: a subject may access the rows it owns.
  async function createResourceAccessList(request: {
    subject: string;
    action: string;
    resourceType: string;
  }) {
    const { subject, action, resourceType } = request;
    const model = adapter.models[resourceType] as any;
    const owner = subject.split(':')[1];
    const quote = dbType === 'postgres' ? '"' : '`';
    const table = `${quote}${model.originalSchema.collectionName}${quote}`;
    await adapter.createView(
      resourceType,
      model.transformViewName(resourceType, subject, action),
      [],
      dbType === 'mongodb'
        ? { mongoQuery: JSON.stringify([{ $match: { owner } }]) }
        : { sqlQuery: `SELECT * FROM ${table} WHERE owner = '${owner}'` },
    );
  }

  before(async () => {
    const { ConduitGrpcSdk, ConduitSchema, TYPE } = await import(
      '@conduitplatform/grpc-sdk'
    );
    const systemModels = await import('../models/index.js');
    const log = () => {};
    Object.defineProperty(ConduitGrpcSdk, 'Logger', {
      value: { log, info: log, warn: log, error: log },
    });
    adapter = await makeAdapter();
    await adapter.init({
      bus: { publish: () => {}, subscribe: () => {} },
      state: { tryAcquireLock: async () => ({}), releaseLock: async () => {} },
      isAvailable: () => true,
      authorization: { createResourceAccessList, defineResource: async () => {} },
      onceModuleUp: () => {},
    } as any);
    for (const m of [
      systemModels.DeclaredSchema,
      systemModels.MigratedSchemas,
      systemModels.Views,
    ]) {
      await adapter.registerSystemSchema(m, false);
    }

    const define = async (name: string, fields: ConduitModel, authorization = false) => {
      const schema = new ConduitSchema(name, fields, {
        timestamps: true,
        conduit: { authorization: { enabled: authorization } },
      });
      schema.ownerModule = 'filters';
      await adapter.createSchemaFromAdapter(schema, false, true);
      return adapter.models[name];
    };
    const labels = await define(label, { text: TYPE.String });
    docs = await define(`${tag}Doc`, {
      key: TYPE.String,
      name: TYPE.String,
      count: TYPE.Number,
      tags: [TYPE.String],
      numbers: [TYPE.Number],
      tree: { type: [TYPE.String] },
      meta: TYPE.JSON,
      friend: { type: TYPE.Relation, model: label },
      members: [{ type: TYPE.Relation, model: label }],
      address: { city: TYPE.String, codes: [TYPE.String] },
    });
    lists = await define(`${tag}List`, {
      key: TYPE.String,
      tags: [TYPE.String],
      numbers: [TYPE.Number],
      tree: { type: [TYPE.String] },
      counts: { type: [TYPE.Number] },
      flags: { type: [TYPE.Boolean] },
      nested: { codes: { type: [TYPE.String] } },
    });
    owned = await define(
      `${tag}Owned`,
      {
        name: TYPE.String,
        owner: TYPE.String,
        flag: TYPE.String,
        tree: { type: [TYPE.String] },
      },
      true,
    );
    // the generated names are not quoted and can read as a number on MySQL and MariaDB
    owned.transformViewName = (...names: string[]) => names.join('_').replace(':', '_');
    x = String((await labels.create({ text: 'x' }))._id);
    y = String((await labels.create({ text: 'y' }))._id);
  });

  after(async () => {
    await (adapter as any)?.mongoose?.disconnect?.().catch(() => undefined);
    await (adapter as any)?.sequelize?.close?.().catch(() => undefined);
  });

  const names = (found: any[], field: string) =>
    found
      .map(d => d[field])
      .sort()
      .join('');
  const remaining = async (model: any, field: string) =>
    names(await model.findMany({}), field);

  // create() does not wait for the rows of a join table on SQL
  async function setMembers(id: string, members: string[]) {
    if (dbType === 'mongodb') return docs.findByIdAndUpdate(id, { members });
    await (await docs.model.findByPk(id)).setMembers(members);
  }

  async function reseed() {
    await docs.deleteMany({});
    const first = await docs.create({
      key: '1',
      name: 'A',
      count: 1,
      tags: ['r', 's'],
      numbers: [1],
      tree: ['r'],
      meta: { a: 'p', b: '1' },
      friend: x,
      address: { city: 'P', codes: ['1'] },
    });
    const second = await docs.create({
      key: '2',
      name: 'B',
      count: 2,
      tags: ['s'],
      numbers: [2],
      tree: ['s'],
      meta: { a: 'q', b: '1' },
      friend: y,
      address: { city: 'Q', codes: ['2'] },
    });
    await docs.create({
      key: '3',
      name: 'C',
      count: 3,
      tags: [],
      numbers: [],
      tree: [],
      meta: { a: [], b: '2' },
      friend: x,
      address: { city: 'Q', codes: [] },
    });
    await setMembers(first._id, [x, y]);
    await setMembers(second._id, [y]);
  }

  describe('reads', () => {
    before(reseed);

    async function expectKeys(filter: Indexable, keys: string) {
      const found = await docs.findMany(structuredClone(filter));
      assert.equal(names(found, 'key'), keys);
      assert.equal(await docs.countDocuments(structuredClone(filter)), keys.length);
      const one = await docs.findOne(structuredClone(filter));
      assert.ok(keys.includes(one?.key ?? ''));
      assert.equal(!one, keys === '');
    }

    function expectAll(title: string, cases: [Indexable, string][]) {
      describe(title, () => {
        for (const [filter, keys] of cases) {
          it(JSON.stringify(filter), () => expectKeys(filter, keys));
        }
      });
    }

    for (const field of [
      '_id',
      'name',
      'count',
      'tags',
      'numbers',
      'tree',
      'meta',
      'meta.a',
      'friend',
      'members',
      'address.city',
      'address.codes',
      'createdAt',
    ]) {
      expectAll(`empty lists on ${field}`, [
        [{ [field]: { $in: [] } }, ''],
        [{ [field]: { $in: [] }, key: '2' }, ''],
        [{ $and: [{ [field]: { $in: [] } }] }, ''],
        [{ $and: [{ key: '2' }, { [field]: { $in: [] } }] }, ''],
        [{ $or: [{ [field]: { $in: [] } }] }, ''],
        [{ $or: [{ [field]: { $in: [] } }, { key: '3' }] }, '3'],
        [{ [field]: { $nin: [] } }, '123'],
        [{ [field]: { $nin: [] }, key: '2' }, '2'],
        [{ $and: [{ [field]: { $nin: [] } }] }, '123'],
        [{ $or: [{ [field]: { $nin: [] } }, { key: '1' }] }, '123'],
        [{ [field]: { $not: { $in: [] } } }, '123'],
        [{ [field]: { $not: { $in: [] } }, key: '2' }, '2'],
        [{ [field]: { $not: { $nin: [] } } }, ''],
      ]);
    }

    expectAll('combined conditions', [
      [{ name: { $nin: ['A'] } }, '23'],
      [{ name: { $nin: ['A'] }, key: '1' }, ''],
      [{ name: { $nin: ['A'] }, key: '2' }, '2'],
      [{ key: '2', name: { $nin: ['A'] } }, '2'],
      [{ name: { $nin: ['A'] }, count: { $nin: [2] } }, '3'],
      [{ name: { $nin: ['A'] }, tags: { $nin: ['s'] } }, '3'],
      [{ name: { $nin: ['A'] }, $and: [{ key: '2' }] }, '2'],
      [{ $and: [{ key: '2' }], name: { $nin: ['A'] } }, '2'],
      [{ name: { $nin: ['A'] }, $or: [{ key: '1' }, { key: '3' }] }, '3'],
      [{ $or: [{ name: { $nin: ['A'] }, key: '1' }, { key: '3' }] }, '3'],
      [{ name: { $nin: ['A'], $ne: 'B' } }, '3'],
      [{ name: { $ne: 'B', $nin: ['A'] } }, '3'],
      [{ name: { $in: ['A', 'B'], $nin: ['A'] } }, '2'],
      [{ count: { $gte: 1, $nin: [1], $lt: 3 } }, '2'],
      [{ tags: { $in: ['s'], $nin: ['r'] } }, '2'],
      [{ tags: { $in: ['s'], $not: { $in: ['r'] } } }, '2'],
      [{ numbers: { $nin: [1] }, key: '2' }, '2'],
      [{ 'address.city': { $nin: ['P'] }, 'meta.a': { $nin: ['q'] } }, '3'],
      [{ name: { $not: { $in: ['A'] } } }, '23'],
      [{ name: { $not: { $nin: ['A'] } } }, '1'],
      [{ name: { $not: { $in: ['A'], $gt: '0' } }, key: '2' }, '2'],
    ]);

    it('excludes related ids', async () => {
      await expectKeys({ friend: { $nin: [x] }, key: '2' }, '2');
      await expectKeys({ friend: { $nin: [x] }, key: '1' }, '');
    });

    expectAll('comparison with an empty array', [
      ...['tags', 'numbers', 'tree', 'members', 'address.codes'].flatMap(
        field =>
          [
            [{ [field]: [] }, '3'],
            [{ [field]: { $eq: [] } }, '3'],
            [{ [field]: { $ne: [] } }, '12'],
            [{ [field]: [], key: '1' }, ''],
            [{ $or: [{ [field]: [] }, { key: '1' }] }, '13'],
          ] as [Indexable, string][],
      ),
      [{ 'meta.a': { $eq: [] } }, '3'],
      [{ 'meta.a': { $ne: [] } }, '12'],
      [{ name: [] }, ''],
      [{ meta: [] }, ''],
      [{ key: '1', $or: [{ tree: [] }, { tree: { $exists: false } }] }, ''],
      [{ key: '3', $or: [{ tree: [] }, { tree: { $exists: false } }] }, '3'],
    ]);

    expectAll('several paths of a JSON field', [
      [{ 'meta.a': 'q', 'meta.b': '1' }, '2'],
      [{ 'meta.b': '1', 'meta.a': 'q' }, '2'],
      [{ 'meta.a': 'p', 'meta.b': '2' }, ''],
      [{ 'meta.a': { $ne: 'p' }, 'meta.b': { $in: ['1'] } }, '2'],
      [{ $or: [{ 'meta.a': 'p', 'meta.b': '2' }, { key: '3' }] }, '3'],
    ]);

    expectAll('operators next to $exists', [
      [{ name: { $ne: 'A', $exists: true } }, '23'],
      [{ name: { $exists: true, $ne: 'A' } }, '23'],
      [{ name: { $eq: 'A', $exists: true } }, '1'],
      [{ name: { $eq: 'A', $exists: false } }, ''],
      [{ name: { $exists: false, $ne: 'A' } }, ''],
      [{ tags: { $ne: 'r', $exists: true } }, '23'],
    ]);

    expectAll('conditions that match everything', [
      [{}, '123'],
      [{ $and: [] }, '123'],
    ]);
  });

  describe('list items', () => {
    const texts = [
      ...['team:1', 'team:10', 'Team:1', 'xteam:1', 'team:1 ', '1', 'true', 'null'],
      ...[
        '100%',
        '100x',
        'a_b',
        'axb',
        'a\\b',
        'a\\\\b',
        '"',
        'a"b',
        "it's",
        '$1',
        '(a|b)',
      ],
      ...['é', 'e', 'É', '日本', '😀', '\n', '\u0001', '["a"]', ':x', '?'],
    ];
    // items that could be mistaken for one another in the text of a list
    const mixed = [
      ['a,', ',b'],
      ['a, ', ', b'],
      ['x', 'y'],
      ['x,y'],
      ['a"x', 'x"'],
      ['team:10', 'team:1'],
      [],
    ];
    const rows = [...texts.map(text => [text]), ...mixed].map((items, i) => ({
      key: `k${i}`,
      tags: items,
      tree: items,
      nested: { codes: items },
      numbers: [i % 3, 10 + i],
      counts: [i % 3, 10 + i],
      flags: i % 2 ? [true, false] : [false],
    }));
    const searched = [...texts, ...mixed.flat(), ',', ', ', 'team', 'b"', '","', 'none'];

    async function fill() {
      await lists.deleteMany({});
      for (const row of rows) await lists.create(structuredClone(row));
    }
    const keys = (found: any[]) => found.map(d => d.key).sort();
    const holding = (
      field: 'tags' | 'tree' | 'numbers' | 'counts' | 'flags',
      item: any,
    ) => rows.filter(row => (row[field] as any[]).includes(item));

    describe('reads', () => {
      before(fill);

      async function expectItem(path: string, item: unknown, holders: any[]) {
        const others = rows.filter(row => !holders.includes(row));
        const cases: [Indexable, any[]][] = [
          [{ [path]: item }, holders],
          [{ [path]: { $eq: item } }, holders],
          [{ [path]: { $in: [item] } }, holders],
          [{ [path]: { $ne: item } }, others],
          [{ [path]: { $nin: [item] } }, others],
        ];
        for (const [filter, expected] of cases) {
          const found = await lists.findMany(structuredClone(filter));
          assert.deepEqual([filter, keys(found)], [filter, keys(expected)]);
        }
      }

      for (const item of searched) {
        it(`matches whole items only: ${JSON.stringify(item)}`, async () => {
          await expectItem('tags', item, holding('tags', item));
          await expectItem('tree', item, holding('tree', item));
          await expectItem('nested.codes', item, holding('tree', item));
        });
      }

      for (const item of [0, 1, 10, 11, 100]) {
        it(`matches numbers: ${item}`, async () => {
          await expectItem('numbers', item, holding('numbers', item));
          await expectItem('counts', item, holding('counts', item));
        });
      }

      for (const item of [true, false]) {
        it(`matches booleans: ${item}`, () =>
          expectItem('flags', item, holding('flags', item)));
      }

      it('matches any of several items', async () => {
        const filter = { tree: { $in: ['team:1', 'x'] }, key: { $exists: true } };
        const expected = [...holding('tree', 'team:1'), ...holding('tree', 'x')];
        assert.deepEqual(keys(await lists.findMany(filter)), keys(expected));
      });

      it('matches any of a large number of items', async () => {
        const others = Array.from({ length: 200 }, (_, i) => `none-${randomUUID()}-${i}`);
        for (const items of [
          ['team:1', ...others, 'x'],
          [...others, 'team:1', 'x', ...others],
        ]) {
          for (const field of ['tags', 'tree'] as const) {
            const holders = [...holding(field, 'team:1'), ...holding(field, 'x')];
            const rest = rows.filter(row => !holders.includes(row));
            const found = await lists.findMany({ [field]: { $in: items } });
            assert.deepEqual(keys(found), keys(holders));
            for (const filter of [{ $nin: items }, { $not: { $in: items } }]) {
              const excluded = await lists.findMany({
                [field]: filter,
                key: { $ne: rest[0].key },
              });
              assert.deepEqual(keys(excluded), keys(rest.slice(1)));
            }
          }
        }
      });

      it('finds the item of a very large list, or fails', async () => {
        const tree = Array.from({ length: 20000 }, (_, i) => `i${i}`);
        const items = ['i19999', ...Array.from({ length: 1500 }, (_, i) => `n${i}`)];
        await lists.create({ ...rows[0], key: 'large', tree });
        try {
          const search = (filter: Indexable) =>
            lists.findMany({ tree: filter }).then(keys, () => undefined);
          assert.deepEqual((await search({ $in: items })) ?? ['large'], ['large']);
          assert.ok(!((await search({ $nin: items })) ?? []).includes('large'));
        } finally {
          await lists.deleteMany({ key: 'large' });
        }
      });
    });

    for (const item of ['team:1', '100%', 'a_b', ',', 'x', '"']) {
      it(`deletes only the rows that hold ${JSON.stringify(item)}`, async () => {
        await fill();
        const holders = holding('tree', item);
        const { deletedCount } = await lists.deleteMany({ tree: item });
        assert.equal(deletedCount, holders.length);
        const others = rows.filter(row => !holders.includes(row));
        assert.deepEqual(keys(await lists.findMany({})), keys(others));
      });
    }
  });

  describe('deletes', () => {
    beforeEach(reseed);

    const cases: [Indexable, string][] = [
      [{ name: { $in: [] } }, '123'],
      [{ tags: { $in: [] } }, '123'],
      [{ tags: [] }, '12'],
      [{ name: { $nin: ['A'] }, key: '1' }, '123'],
      [{ name: { $nin: [] }, key: '1' }, '23'],
      // the clean-up of the authorization module's object indexes
      [{ name: 'C', $or: [{ tree: [] }, { tree: { $exists: false } }] }, '12'],
      [{ name: 'A', $or: [{ tree: [] }, { tree: { $exists: false } }] }, '123'],
    ];
    for (const [filter, keys] of cases) {
      it(JSON.stringify(filter), async () => {
        await docs.deleteMany(structuredClone(filter));
        assert.equal(await remaining(docs, 'key'), keys);
      });
    }
  });

  describe('authorized operations', () => {
    const me = { userId: 'me' };

    beforeEach(async () => {
      await owned.deleteMany({});
      await owned.create({ name: 'A', owner: 'me', flag: '0', tree: ['t'] });
      await owned.create({ name: 'B', owner: 'me', flag: '0', tree: [] });
      await owned.create({ name: 'C', owner: 'other', flag: '0', tree: ['u'] });
    });

    const flagged = async () => names(await owned.findMany({ flag: 'hit' }), 'name');

    const filters: [Indexable, string][] = [
      [{ name: 'A' }, 'A'],
      [{ $and: [{ name: 'A' }] }, 'A'],
      [{ $or: [{ name: 'B' }, { name: 'C' }] }, 'B'],
      [{ name: { $in: ['B', 'C'] } }, 'B'],
      [{ name: { $nin: ['A'] }, flag: '0' }, 'B'],
      [{ tree: [] }, 'B'],
      [{ tree: 't' }, 'A'],
      [{ tree: { $in: ['t', 'u'] } }, 'A'],
      [{ name: { $in: [] } }, ''],
      [{ name: 'C' }, ''],
      [{}, 'AB'],
    ];

    for (const [filter, expected] of filters) {
      const title = JSON.stringify(filter);

      it(`updateMany ${title}`, async () => {
        await owned.updateMany(structuredClone(filter), { flag: 'hit' }, me);
        assert.equal(await flagged(), expected);
        assert.equal(await remaining(owned, 'name'), 'ABC');
      });

      it(`deleteMany ${title}`, async () => {
        const { deletedCount } = await owned.deleteMany(structuredClone(filter), me);
        assert.equal(deletedCount, expected.length);
        const kept = ['A', 'B', 'C'].filter(name => !expected.includes(name)).join('');
        assert.equal(await remaining(owned, 'name'), kept);
      });

      it(`findMany, findOne and countDocuments ${title}`, async () => {
        const found = await owned.findMany(structuredClone(filter), me);
        assert.equal(names(found, 'name'), expected);
        const count = await owned.countDocuments(structuredClone(filter), me);
        assert.equal(count, expected.length);
        const one = await owned.findOne(structuredClone(filter), me);
        assert.ok(expected.includes(one?.name ?? ''));
        assert.equal(!one, expected === '');
      });
    }

    const single: Indexable[] = [
      { $and: [{ name: 'B' }] },
      { name: { $in: ['B', 'C'] } },
      { name: { $nin: ['A'] } },
    ];
    for (const filter of single) {
      it(`single-document writes ${JSON.stringify(filter)}`, async () => {
        await owned.updateOne(structuredClone(filter), { flag: 'hit' }, me);
        assert.equal(await flagged(), 'B');
        const replacement = { name: 'B', owner: 'me', flag: 'replaced', tree: [] };
        await owned.replaceOne(structuredClone(filter), replacement, me);
        assert.equal(names(await owned.findMany({ flag: 'replaced' }), 'name'), 'B');
        await owned.deleteOne(structuredClone(filter), me);
        assert.equal(await remaining(owned, 'name'), 'AC');
      });
    }

    it('ends the transaction of every write', async () => {
      const [own, other] = await Promise.all(
        ['A', 'C'].map(async name => String((await owned.findOne({ name }))._id)),
      );
      // more often than the pool has connections
      for (let i = 0; i < 6; i++) {
        await assert.rejects(owned.findByIdAndUpdate(other, { flag: 'hit' }, me));
        await owned.findByIdAndUpdate(own, {});
        await owned.findByIdAndUpdate(own, { $push: { tree: `${i}` } });
      }
      const row = await owned.findOne({ name: 'A' });
      assert.deepEqual(row.tree, ['t', '0', '1', '2', '3', '4', '5']);
    });

    for (const item of ['$1', '$name', "it's $"]) {
      it(`updates only the row that holds ${JSON.stringify(item)}`, async () => {
        await owned.create({ name: 'D', owner: 'me', flag: '0', tree: ['x', item] });
        await owned.updateOne({ tree: item }, { flag: 'hit' });
        assert.equal(await flagged(), 'D');
      });
    }

    it('refuses single-document writes to rows of another user', async () => {
      const filter = () => ({ $and: [{ name: 'C' }] });
      const update = { flag: 'hit' };
      const id = String((await owned.findOne(filter()))._id);
      await assert.rejects(owned.findByIdAndUpdate(id, update, me));
      await assert.rejects(owned.updateOne(filter(), update, me));
      await assert.rejects(owned.replaceOne(filter(), update, me));
      await owned.deleteOne(filter(), me);
      assert.equal(await flagged(), '');
      assert.equal(await remaining(owned, 'name'), 'ABC');
    });
  });

  // The controllers of the authorization module: removing a relation removes the access
  // it gave, and nothing else.
  describe('authorization index', () => {
    let relations: any;
    let permissions: any;
    let resources: any;
    let models: any[];
    let index: any;
    // relations whose index jobs a test runs itself
    let waiting: Indexable[] | undefined;

    before(async () => {
      const { ConduitSchema } = await import('@conduitplatform/grpc-sdk');
      const authorization = await import('../../../authorization/src/models/index.js');
      const controllers = await import('../../../authorization/src/controllers/index.js');
      const { processPossibleConnections } = await import(
        '../../../authorization/src/jobs/possibleConnections.js'
      );

      // The database client of the module, without the gRPC transport,
      // which returns JSON.
      const call =
        (method: string) =>
        (name: string, ...args: any[]) =>
          adapter.models[name][method](...structuredClone(args)).then((result: unknown) =>
            JSON.parse(JSON.stringify(result ?? null)),
          );
      const database: Indexable = {
        findMany: (
          name: string,
          query: Indexable,
          select?: string,
          skip?: number,
          limit?: number,
          sort?: Indexable,
        ) => call('findMany')(name, query, { select, skip, limit, sort }),
      };
      for (const method of [
        ...['findOne', 'countDocuments', 'create', 'createMany'],
        ...['findByIdAndUpdate', 'updateMany', 'deleteOne', 'deleteMany'],
      ]) {
        database[method] = call(method);
      }
      const grpcSdk: any = {
        database,
        // no decision is cached, so every check reads the index
        state: { getKey: async () => null, setKey: async () => {} },
      };

      const databaseType = adapter.getDatabaseType();
      authorization.addObjectIndexKeyIndex(databaseType);
      authorization.addObjectIndexSubjectIndex(databaseType);
      authorization.addRelationshipIndexes(databaseType);
      authorization.ObjectIndex.fitIndexes(databaseType);
      models = [
        authorization.ActorIndex,
        authorization.ObjectIndex,
        authorization.Permission,
        authorization.Relationship,
        authorization.ResourceDefinition,
      ].map(model => model.getInstance(database as any));
      for (const { name, fields, modelOptions } of models) {
        const schema = new ConduitSchema(name, fields, structuredClone(modelOptions));
        schema.ownerModule = 'authorization';
        await adapter.createSchemaFromAdapter(schema, false, true);
      }

      // The queue runs its jobs in place.
      index = controllers.IndexController.getInstance(grpcSdk);
      const checkIndex = (data: Indexable) => () => index.checkIndex(data);
      (controllers.QueueController as any)._instance = {
        prepareCheck: async (data: Indexable) => ({
          run: checkIndex(data),
          cancel: async () => {},
        }),
        hasWaitingCheck: async () => false,
        addRelationIndexJob: async (jobs: Indexable[]) => {
          if (waiting) return void waiting.push(...jobs);
          for (const { subject, relation, object } of jobs) {
            await index.constructRelationIndex(subject, relation, object);
          }
        },
        addPossibleConnectionJob: (
          object: string,
          subject: string,
          relation: string,
          relatedPermissions: Indexable,
          achievedPermissions: string[],
        ) =>
          processPossibleConnections({
            object,
            subject,
            relation,
            relatedPermissions,
            achievedPermissions,
          }),
      };
      relations = controllers.RelationsController.getInstance(grpcSdk);
      permissions = controllers.PermissionsController.getInstance(grpcSdk);
      resources = controllers.ResourceController.getInstance(grpcSdk);
    });

    beforeEach(async () => {
      waiting = undefined;
      for (const { name } of models) await adapter.models[name].deleteMany({});
      const definitions: [string, Indexable, Indexable][] = [
        ['User', {}, {}],
        ['Org', { member: ['User'] }, { read: ['member'] }],
        [
          'Team',
          { member: ['User'], parent: ['Org'] },
          { read: ['member', 'parent->read'] },
        ],
        ['Doc', { owner: ['User', 'Team'] }, { read: ['owner', 'owner->read'] }],
      ];
      for (const [name, relations, permissions] of definitions) {
        await adapter.models.ResourceDefinition.create({
          name,
          relations,
          permissions,
          version: 0,
        });
      }
    });

    const relate = async (...tuples: [string, string, string][]) => {
      for (const tuple of tuples) await relations.createRelation(...tuple);
    };
    const readable = async (user: string, ...docs: string[]) => {
      const found: string[] = [];
      for (const doc of docs) {
        if (await permissions.can(user, 'read', doc)) found.push(doc);
      }
      return found;
    };

    it('removes inherited access with the relation', async () => {
      await relate(['User:u', 'member', 'Team:1'], ['Team:1', 'owner', 'Doc:1']);
      assert.deepEqual(await readable('User:u', 'Doc:1'), ['Doc:1']);

      await relations.deleteRelation('Team:1', 'owner', 'Doc:1');
      assert.deepEqual(await readable('User:u', 'Doc:1', 'Team:1'), ['Team:1']);

      await relate(['Team:1', 'owner', 'Doc:1']);
      assert.deepEqual(await readable('User:u', 'Doc:1'), ['Doc:1']);
    });

    it('keeps access that another relation gives', async () => {
      await relate(
        ['User:u', 'member', 'Team:1'],
        ['User:u', 'member', 'Team:2'],
        ['User:v', 'owner', 'Doc:1'],
        ['Team:1', 'owner', 'Doc:1'],
        ['Team:2', 'owner', 'Doc:1'],
      );

      await relations.deleteRelation('Team:1', 'owner', 'Doc:1');
      assert.deepEqual(await readable('User:u', 'Doc:1'), ['Doc:1']);
      assert.deepEqual(await readable('User:v', 'Doc:1'), ['Doc:1']);

      await relations.deleteRelation('Team:2', 'owner', 'Doc:1');
      assert.deepEqual(await readable('User:u', 'Doc:1'), []);
      assert.deepEqual(await readable('User:v', 'Doc:1'), ['Doc:1']);
    });

    it('keeps the access of resources with a similar id', async () => {
      await relate(
        ['User:u', 'member', 'Team:1'],
        ['User:u', 'member', 'Team:10'],
        ['User:u', 'member', 'Team:_'],
        ['Team:_', 'owner', 'Doc:1'],
        ['Team:1', 'owner', 'Doc:2'],
        ['Team:1', 'owner', 'Doc:22'],
        ['Team:10', 'owner', 'Doc:3'],
        ['Team:_', 'owner', 'Doc:2'],
        ['Team:_', 'owner', 'Doc:4'],
      );

      await relations.deleteRelation('Team:_', 'owner', 'Doc:2');
      await relations.deleteRelation('Team:_', 'owner', 'Doc:4');
      const docs = ['Doc:1', 'Doc:2', 'Doc:22', 'Doc:3', 'Doc:4'];
      assert.deepEqual(await readable('User:u', ...docs), docs.slice(0, 4));

      await relations.deleteRelation('Team:1', 'owner', 'Doc:2');
      assert.deepEqual(await readable('User:u', ...docs), ['Doc:1', 'Doc:22', 'Doc:3']);
    });

    it('removes access inherited over several relations', async () => {
      await relate(
        ['User:u', 'member', 'Org:1'],
        ['User:v', 'member', 'Team:1'],
        ['Org:1', 'parent', 'Team:1'],
        ['Org:1', 'parent', 'Team:2'],
        ['Team:1', 'owner', 'Doc:1'],
        ['Team:2', 'owner', 'Doc:2'],
      );
      assert.deepEqual(await readable('User:u', 'Doc:1', 'Doc:2'), ['Doc:1', 'Doc:2']);

      await relations.deleteRelation('Org:1', 'parent', 'Team:1');
      assert.deepEqual(await readable('User:u', 'Doc:1', 'Doc:2'), ['Doc:2']);
      assert.deepEqual(await readable('User:v', 'Doc:1', 'Doc:2'), ['Doc:1']);
    });

    it('removes access with every relation of a resource', async () => {
      await relate(
        ['User:u', 'member', 'Team:1'],
        ['User:v', 'owner', 'Doc:1'],
        ['Team:1', 'owner', 'Doc:1'],
        ['Team:1', 'owner', 'Doc:2'],
      );
      await relations.deleteAllRelations({ resource: 'Doc:1' });
      assert.deepEqual(await readable('User:u', 'Doc:1', 'Doc:2'), ['Doc:2']);
      assert.deepEqual(await readable('User:v', 'Doc:1'), []);
    });

    it('removes access inherited through a deleted resource type', async () => {
      for (const name of ['Team1', 'MyTeam', 'Te.m']) {
        await adapter.models.ResourceDefinition.create({
          name,
          relations: { member: ['User'] },
          permissions: { read: ['member'] },
          version: 0,
        });
      }
      for (const name of ['Folder', 'File']) {
        await adapter.models.ResourceDefinition.create({
          name,
          relations: { owner: ['User', 'Team', 'Team1', 'MyTeam', 'Te.m', 'Folder'] },
          permissions: { read: ['owner', 'owner->read'] },
          version: 0,
        });
      }
      const types = ['Team', 'Team1', 'MyTeam', 'Te.m'];
      for (const type of types) {
        await relate(
          ['User:u', 'member', `${type}:1`],
          [`${type}:1`, 'owner', `Folder:${type}`],
          [`Folder:${type}`, 'owner', `File:${type}`],
        );
      }
      await relate(
        ['User:v', 'owner', 'Folder:Team'],
        ['User:u', 'member', 'Org:1'],
        ['Org:1', 'parent', 'Team:1'],
      );
      const files = types.map(type => `File:${type}`);
      assert.deepEqual(await readable('User:u', ...files), files);

      await resources.deleteResource('Te.m');
      assert.deepEqual(await readable('User:u', ...files), files.slice(0, 3));
      await resources.deleteResource('Team');
      assert.deepEqual(await readable('User:u', ...files), files.slice(1, 3));
      assert.deepEqual(await readable('User:v', ...files), ['File:Team']);
    });

    it('removes access that a changed resource type no longer passes on', async () => {
      const change = async (type: string, read: string[], version: number) => {
        const { relations } = await adapter.models.ResourceDefinition.findOne({
          name: type,
        });
        const definition = { name: type, relations, permissions: { read }, version };
        await resources.updateResourceDefinition({ name: type }, definition);
      };
      await relate(
        ['User:u', 'member', 'Org:1'],
        ['User:v', 'member', 'Team:1'],
        ['Org:1', 'parent', 'Team:1'],
        ['Team:1', 'owner', 'Doc:1'],
      );
      await change('Team', ['member', '*'], 1);
      assert.deepEqual(await readable('User:stranger', 'Doc:1'), ['Doc:1']);
      await change('Team', ['member'], 2);
      assert.deepEqual(await readable('User:stranger', 'Doc:1'), []);
      assert.deepEqual(await readable('User:u', 'Doc:1'), []);
      assert.deepEqual(await readable('User:v', 'Doc:1'), ['Doc:1']);
      await change('Team', ['member', 'parent->read'], 3);
      assert.deepEqual(await readable('User:u', 'Doc:1'), ['Doc:1']);
    });

    if (dbType === 'mongodb') {
      it('reads what decides about access from the primary', () => {
        for (const { name } of models.filter(model => model.name !== 'Permission')) {
          assert.equal(adapter.models[name].model.schema.options.read, 'primary', name);
        }
      });
    }

    it('gives no access when a relation is revoked before it is indexed', async () => {
      await relate(['User:u', 'member', 'Team:1']);
      const jobs: Indexable[] = (waiting = []);
      await relations.createRelations('Team:1', 'owner', ['Doc:1', 'Doc:2']);
      if (dbType !== 'mongodb') {
        // nothing keeps SQL databases from storing it twice
        await relations.deleteRelation('Team:1', 'owner', 'Doc:2');
        const twice = ['Doc:2', 'Doc:2'];
        await relations.createRelations('Team:1', 'owner', twice);
      }
      await relations.deleteRelation('Team:1', 'owner', 'Doc:2');
      waiting = undefined;
      for (const { subject, relation, object } of jobs) {
        await index.constructRelationIndex(subject, relation, object);
      }
      assert.deepEqual(await readable('User:u', 'Doc:1', 'Doc:2'), ['Doc:1']);
      assert.equal(await adapter.models.Relationship.countDocuments({}), 2);
    });

    const indexesOf = async (name: string) => {
      const indexes: any[] =
        dbType === 'mongodb'
          ? await adapter.models[name].model.collection.indexes()
          : await (adapter as any).sequelize
              .getQueryInterface()
              .showIndex(adapter.models[name].originalSchema.collectionName);
      return indexes.map(index =>
        dbType === 'mongodb'
          ? Object.keys(index.key)
          : index.fields.map((field: Indexable) => field.attribute),
      );
    };

    it('has indexes for what every index job looks up', async () => {
      const relationship = (await indexesOf('Relationship')).map(String);
      assert.ok(
        relationship.includes('computedTuple') && relationship.includes('resource'),
      );
      assert.ok((await indexesOf('ObjectIndex')).map(String).includes('subject'));
    });

    it('has an index for the children of a resource', async () => {
      const fields = await indexesOf('ObjectIndex');
      const children = ['entityType', 'entityId', 'entityPermission'];
      const withId = !['mysql', 'mariadb'].includes(dbType);
      const expected = String(withId ? [...children, '_id'] : children);
      assert.ok(fields.map(String).includes(expected), JSON.stringify(fields));
    });
  });
});
