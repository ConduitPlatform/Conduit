// The same filters return the same documents on every database. Runs on SQLite by
// default; XR_DB_TYPE (mongodb | postgres | mariadb | mysql) and XR_DB_URI select another.
import { randomUUID } from 'node:crypto';
import type { ConduitModel, Indexable } from '@conduitplatform/grpc-sdk';

const dbType = process.env.XR_DB_TYPE ?? 'sqlite';
const dbUri = process.env.XR_DB_URI ?? 'sqlite::memory:';

type AnyAdapter = import('../../adapters/DatabaseAdapter.js').DatabaseAdapter<any>;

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
      const { MongooseAdapter } =
        await import('../../adapters/mongoose-adapter/index.js');
      return new MongooseAdapter(dbUri);
    }
    if (dbType === 'postgres') {
      const { PostgresAdapter } =
        await import('../../adapters/sequelize-adapter/postgres-adapter/index.js');
      return new PostgresAdapter(dbUri);
    }
    const { SQLAdapter } =
      await import('../../adapters/sequelize-adapter/sql-adapter/index.js');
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
        ? { mongoQuery: [{ $match: { owner } }] }
        : { sqlQuery: `SELECT * FROM ${table} WHERE owner = '${owner}'` },
    );
  }

  beforeAll(async () => {
    const { ConduitSchema, TYPE } = await import('@conduitplatform/grpc-sdk');
    const systemModels = await import('../../models/index.js');
    adapter = await makeAdapter();
    await adapter.init({
      bus: { publish: () => {}, subscribe: () => {} },
      state: { tryAcquireLock: async () => ({}), releaseLock: async () => {} },
      isAvailable: () => true,
      authorization: { createResourceAccessList },
    } as any);
    for (const m of [
      systemModels.DeclaredSchema,
      systemModels.MigratedSchemas,
      systemModels.Views,
    ]) {
      await adapter.registerSystemSchema(m);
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
        members: [{ type: TYPE.Relation, model: label }],
      },
      true,
    );
    // a generated name can start like a number, which has to be quoted
    const { transformViewName } = owned;
    owned.transformViewName = (...names: string[]) =>
      `1e5${transformViewName.apply(owned, names).slice(3)}`;
    x = String((await labels.create({ text: 'x' }))._id);
    y = String((await labels.create({ text: 'y' }))._id);
  });

  afterAll(async () => {
    await (adapter as any)?.mongoose?.disconnect?.().catch(() => undefined);
    await (adapter as any)?.sequelize?.close?.().catch(() => undefined);
  });

  const remaining = async (model: any, field: string) =>
    (await model.findMany({}))
      .map((d: any) => d[field])
      .sort()
      .join('');

  async function reseed() {
    await docs.deleteMany({});
    await docs.create({
      key: '1',
      name: 'A',
      count: 1,
      tags: ['r', 's'],
      numbers: [1],
      tree: ['r'],
      meta: { a: 'p', b: '1' },
      friend: x,
      members: [x, y],
      address: { city: 'P', codes: ['1'] },
    });
    await docs.create({
      key: '2',
      name: 'B',
      count: 2,
      tags: ['s'],
      numbers: [2],
      tree: ['s'],
      meta: { a: 'q', b: '1' },
      friend: y,
      members: [y],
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
      members: [],
      address: { city: 'Q', codes: [] },
    });
  }

  describe('reads', () => {
    beforeAll(reseed);

    async function expectKeys(filter: Indexable, keys: string) {
      const found = await docs.findMany(structuredClone(filter));
      expect(
        found
          .map((d: any) => d.key)
          .sort()
          .join(''),
      ).toBe(keys);
      expect(await docs.countDocuments(structuredClone(filter))).toBe(keys.length);
      const one = await docs.findOne(structuredClone(filter));
      expect(keys.includes(one?.key ?? '')).toBe(true);
      expect(!one).toBe(keys === '');
    }

    describe.each([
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
    ])('empty lists on %s', field => {
      it.each<[Indexable, string]>([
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
      ])('%j', expectKeys);
    });

    it.each<[Indexable, string]>([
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
    ])('combines %j', expectKeys);

    it('excludes related ids', async () => {
      await expectKeys({ friend: { $nin: [x] }, key: '2' }, '2');
      await expectKeys({ friend: { $nin: [x] }, key: '1' }, '');
    });

    it.each<[Indexable, string]>([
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
    ])('compares with an empty array: %j', expectKeys);

    it.each<[Indexable, string]>([
      [{ 'meta.a': 'q', 'meta.b': '1' }, '2'],
      [{ 'meta.b': '1', 'meta.a': 'q' }, '2'],
      [{ 'meta.a': 'p', 'meta.b': '2' }, ''],
      [{ 'meta.a': { $ne: 'p' }, 'meta.b': { $in: ['1'] } }, '2'],
      [{ $or: [{ 'meta.a': 'p', 'meta.b': '2' }, { key: '3' }] }, '3'],
    ])('keeps every path of a JSON field: %j', expectKeys);

    it.each<[Indexable, string]>([
      [{ name: { $ne: 'A', $exists: true } }, '23'],
      [{ name: { $exists: true, $ne: 'A' } }, '23'],
      [{ name: { $eq: 'A', $exists: true } }, '1'],
      [{ name: { $eq: 'A', $exists: false } }, ''],
      [{ name: { $exists: false, $ne: 'A' } }, ''],
      [{ tags: { $ne: 'r', $exists: true } }, '23'],
    ])('keeps the operators next to $exists: %j', expectKeys);

    it.each<Indexable>([{}, { $and: [] }])('keeps %j matching everything', filter =>
      expectKeys(filter, '123'),
    );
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
      beforeAll(fill);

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
          expect([filter, keys(await lists.findMany(structuredClone(filter)))]).toEqual([
            filter,
            keys(expected),
          ]);
        }
      }

      it.each(searched)('matches whole items only: %j', async item => {
        await expectItem('tags', item, holding('tags', item));
        await expectItem('tree', item, holding('tree', item));
        await expectItem('nested.codes', item, holding('tree', item));
      });

      it.each([0, 1, 10, 11, 100])('matches numbers: %j', async item => {
        await expectItem('numbers', item, holding('numbers', item));
        await expectItem('counts', item, holding('counts', item));
      });

      it.each([true, false])('matches booleans: %j', item =>
        expectItem('flags', item, holding('flags', item)),
      );

      it('matches any of several items', async () => {
        const filter = { tree: { $in: ['team:1', 'x'] }, key: { $exists: true } };
        const expected = [...holding('tree', 'team:1'), ...holding('tree', 'x')];
        expect(keys(await lists.findMany(filter))).toEqual(keys(expected));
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
            expect(keys(found)).toEqual(keys(holders));
            for (const filter of [{ $nin: items }, { $not: { $in: items } }]) {
              const excluded = await lists.findMany({
                [field]: filter,
                key: { $ne: rest[0].key },
              });
              expect(keys(excluded)).toEqual(keys(rest.slice(1)));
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
          expect((await search({ $in: items })) ?? ['large']).toEqual(['large']);
          expect((await search({ $nin: items })) ?? []).not.toContain('large');
        } finally {
          await lists.deleteMany({ key: 'large' });
        }
      });
    });

    it.each(['team:1', '100%', 'a_b', ',', 'x', '"'])(
      'deletes only the rows that hold %j',
      async item => {
        await fill();
        const holders = holding('tree', item);
        const { deletedCount } = await lists.deleteMany({ tree: item });
        expect(deletedCount).toBe(holders.length);
        expect(keys(await lists.findMany({}))).toEqual(
          keys(rows.filter(row => !holders.includes(row))),
        );
      },
    );
  });

  describe('deletes', () => {
    beforeEach(reseed);

    it.each<[Indexable, string]>([
      [{ name: { $in: [] } }, '123'],
      [{ tags: { $in: [] } }, '123'],
      [{ tags: [] }, '12'],
      [{ name: { $nin: ['A'] }, key: '1' }, '123'],
      [{ name: { $nin: [] }, key: '1' }, '23'],
      // the clean-up of the authorization module's object indexes
      [{ name: 'C', $or: [{ tree: [] }, { tree: { $exists: false } }] }, '12'],
      [{ name: 'A', $or: [{ tree: [] }, { tree: { $exists: false } }] }, '123'],
    ])('%j', async (filter, keys) => {
      await docs.deleteMany(structuredClone(filter));
      expect(await remaining(docs, 'key')).toBe(keys);
    });
  });

  describe('authorized operations', () => {
    const me = { userId: 'me' };

    beforeEach(async () => {
      await owned.deleteMany({});
      await owned.create({
        name: 'A',
        owner: 'me',
        flag: '0',
        tree: ['t'],
        members: [x],
      });
      await owned.create({ name: 'B', owner: 'me', flag: '0', tree: [] });
      await owned.create({ name: 'C', owner: 'other', flag: '0', tree: ['u'] });
    });

    const flagged = async () =>
      (await owned.findMany({ flag: 'hit' }))
        .map((d: any) => d.name)
        .sort()
        .join('');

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

    it.each(filters)('updateMany %j', async (filter, names) => {
      await owned.updateMany(structuredClone(filter), { flag: 'hit' }, me);
      expect(await flagged()).toBe(names);
      expect(await remaining(owned, 'name')).toBe('ABC');
    });

    it.each(filters)('deleteMany %j', async (filter, names) => {
      const { deletedCount } = await owned.deleteMany(structuredClone(filter), me);
      expect(deletedCount).toBe(names.length);
      const kept = ['A', 'B', 'C'].filter(name => !names.includes(name)).join('');
      expect(await remaining(owned, 'name')).toBe(kept);
    });

    it.each(filters)('findMany, findOne and countDocuments %j', async (filter, names) => {
      const found = await owned.findMany(structuredClone(filter), me);
      expect(found.map((d: any) => d.name).sort()).toEqual([...names]);
      expect(await owned.countDocuments(structuredClone(filter), me)).toBe(names.length);
      const one = await owned.findOne(structuredClone(filter), me);
      expect(names.includes(one?.name ?? '')).toBe(true);
      expect(!one).toBe(names === '');
    });

    it.each<[Indexable, string]>([
      [{ $and: [{ name: 'B' }] }, 'B'],
      [{ name: { $in: ['B', 'C'] } }, 'B'],
      [{ name: { $nin: ['A'] } }, 'B'],
    ])('single-document writes %j', async (filter, name) => {
      const updated = await owned.updateOne(structuredClone(filter), { flag: 'hit' }, me);
      expect(updated.name).toBe(name);
      expect(await flagged()).toBe(name);
      const replaced = await owned.replaceOne(
        structuredClone(filter),
        { name, owner: 'me', flag: 'replaced', tree: [] },
        me,
      );
      expect(replaced).toMatchObject({ name, flag: 'replaced' });
      const deleted = await owned.deleteOne(structuredClone(filter), me);
      expect(deleted).toMatchObject({ deletedCount: 1 });
      expect(await remaining(owned, 'name')).toBe('AC');
    });

    it.each(['$1', '$name', "it's $"])(
      'updates only the row that holds %j',
      async item => {
        await owned.create({ name: 'D', owner: 'me', flag: '0', tree: ['x', item] });
        const updated = await owned.updateOne({ tree: item }, { flag: 'hit' });
        expect(updated.name).toBe('D');
        expect(await flagged()).toBe('D');
      },
    );

    it('reads array relations', async () => {
      const found = await owned.findMany({}, { ...me, sort: { name: 1 } });
      expect(found.map((d: any) => d.members.map(String))).toEqual([[x], []]);
      const one = await owned.findOne({ members: x }, { ...me, populate: ['members'] });
      expect(one.name).toBe('A');
      expect(one.members.map((d: any) => d.text)).toEqual(['x']);
      expect(await owned.countDocuments({ members: { $ne: x } }, me)).toBe(1);
      expect(await owned.countDocuments({ members: y }, me)).toBe(0);
    });

    it('drops a view and creates it again', async () => {
      await owned.findMany({}, me);
      const view = owned.transformViewName(`${tag}Owned`, 'User:me', 'read');
      expect(adapter.views[view]).toBeDefined();
      await adapter.deleteView(view);
      expect(adapter.views[view]).toBeUndefined();
      expect(await owned.findMany({}, me)).toHaveLength(2);
    });

    it('refuses single-document writes to rows of another user', async () => {
      const other = await owned.findOne({ name: 'C' });
      const id = String(other._id);
      const update = { flag: 'hit' };
      await expect(owned.findByIdAndUpdate(id, update, me)).rejects.toThrow();
      await expect(
        owned.updateOne({ $and: [{ name: 'C' }] }, update, me),
      ).rejects.toThrow();
      await expect(
        owned.replaceOne({ $and: [{ name: 'C' }] }, update, me),
      ).rejects.toThrow();
      const deleted = await owned.deleteOne({ $and: [{ name: 'C' }] }, me);
      expect(deleted.deletedCount).toBe(0);
      expect(await flagged()).toBe('');
      expect(await remaining(owned, 'name')).toBe('ABC');
    });

    it('returns only the candidate ids the user may access', async () => {
      const all = await owned.findMany({});
      const ids = all.map((d: any) => String(d._id));
      const allowed = all
        .filter((d: any) => d.owner === 'me')
        .map((d: any) => String(d._id));
      const found = await owned.lookupAuthorizedCandidateIds('read', ids, 'me');
      expect(found.sort()).toEqual(allowed.sort());
      expect(await owned.lookupAuthorizedCandidateIds('read', [ids[0]], 'none')).toEqual(
        [],
      );
    });
  });

  // The controllers of the authorization module: removing a relation removes the access
  // it gave, and nothing else.
  describe('authorization index', () => {
    let relations: any;
    let permissions: any;
    let resources: any;
    let models: any[];

    beforeAll(async () => {
      const { ConduitSchema } = await import('@conduitplatform/grpc-sdk');
      const authorization = await import('../../../../authorization/src/models/index.js');
      const controllers =
        await import('../../../../authorization/src/controllers/index.js');
      const { createProcessPossibleConnectionsProcessor } =
        await import('../../../../authorization/src/jobs/processPossibleConnections.js');

      // The database client of the module, without the gRPC transport,
      // which returns JSON.
      const call =
        (method: string) =>
        (name: string, ...args: any[]) =>
          adapter.models[name][method](...structuredClone(args)).then((result: unknown) =>
            JSON.parse(JSON.stringify(result ?? null)),
          );
      const database: Indexable = {
        withOptionalTransaction: (work: (db?: unknown) => unknown) => work(undefined),
      };
      for (const method of [
        ...['findOne', 'findMany', 'countDocuments', 'create', 'createMany'],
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
      const process = createProcessPossibleConnectionsProcessor();
      (controllers.QueueController as any)._instance = {
        addFallbackJobs: async () => ({ run: async () => {}, cancel: async () => {} }),
        addPossibleConnectionJob: (
          object: string,
          subject: string,
          relation: string,
          relatedPermissions: Indexable,
          achievedPermissions: string[],
        ) =>
          process({
            data: { object, subject, relation, relatedPermissions, achievedPermissions },
          } as any),
      };
      controllers.IndexController.getInstance(grpcSdk);
      relations = controllers.RelationsController.getInstance(grpcSdk);
      permissions = controllers.PermissionsController.getInstance(grpcSdk);
      resources = controllers.ResourceController.getInstance(grpcSdk);
    });

    beforeEach(async () => {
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
      expect(await readable('User:u', 'Doc:1')).toEqual(['Doc:1']);

      await relations.deleteRelation('Team:1', 'owner', 'Doc:1');
      expect(await readable('User:u', 'Doc:1', 'Team:1')).toEqual(['Team:1']);

      await relate(['Team:1', 'owner', 'Doc:1']);
      expect(await readable('User:u', 'Doc:1')).toEqual(['Doc:1']);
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
      expect(await readable('User:u', 'Doc:1')).toEqual(['Doc:1']);
      expect(await readable('User:v', 'Doc:1')).toEqual(['Doc:1']);

      await relations.deleteRelation('Team:2', 'owner', 'Doc:1');
      expect(await readable('User:u', 'Doc:1')).toEqual([]);
      expect(await readable('User:v', 'Doc:1')).toEqual(['Doc:1']);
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
      expect(await readable('User:u', ...docs)).toEqual(docs.slice(0, 4));

      await relations.deleteRelation('Team:1', 'owner', 'Doc:2');
      expect(await readable('User:u', ...docs)).toEqual(['Doc:1', 'Doc:22', 'Doc:3']);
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
      expect(await readable('User:u', 'Doc:1', 'Doc:2')).toEqual(['Doc:1', 'Doc:2']);

      await relations.deleteRelation('Org:1', 'parent', 'Team:1');
      expect(await readable('User:u', 'Doc:1', 'Doc:2')).toEqual(['Doc:2']);
      expect(await readable('User:v', 'Doc:1', 'Doc:2')).toEqual(['Doc:1']);
    });

    it('removes access with every relation of a resource', async () => {
      await relate(
        ['User:u', 'member', 'Team:1'],
        ['User:v', 'owner', 'Doc:1'],
        ['Team:1', 'owner', 'Doc:1'],
        ['Team:1', 'owner', 'Doc:2'],
      );
      await relations.deleteAllRelations({ resource: 'Doc:1' });
      expect(await readable('User:u', 'Doc:1', 'Doc:2')).toEqual(['Doc:2']);
      expect(await readable('User:v', 'Doc:1')).toEqual([]);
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
      expect(await readable('User:u', ...files)).toEqual(files);

      await resources.deleteResource('Te.m');
      expect(await readable('User:u', ...files)).toEqual(files.slice(0, 3));
      await resources.deleteResource('Team');
      expect(await readable('User:u', ...files)).toEqual(files.slice(1, 3));
      expect(await readable('User:v', ...files)).toEqual(['File:Team']);
    });

    it('has an index for the children of a resource', async () => {
      const indexes: any[] =
        dbType === 'mongodb'
          ? await adapter.models.ObjectIndex.model.collection.indexes()
          : await adapter.sequelize
              .getQueryInterface()
              .showIndex(adapter.models.ObjectIndex.originalSchema.collectionName);
      const fields = indexes.map(index =>
        dbType === 'mongodb'
          ? Object.keys(index.key)
          : index.fields.map((field: Indexable) => field.attribute),
      );
      const children = ['entityType', 'entityId', 'entityPermission'];
      const withId = !['mysql', 'mariadb'].includes(dbType);
      expect(fields).toContainEqual(withId ? [...children, '_id'] : children);
    });
  });
});
