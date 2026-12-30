// The size limit of one response, on a real database. Runs on SQLite by default;
// XR_DB_TYPE (mongodb | postgres | mariadb | mysql) and XR_DB_URI select another.
import type { Indexable } from '@conduitplatform/grpc-sdk';
import {
  type AnyAdapter,
  createModuleDatabase,
  dbType,
  type ModuleDatabase,
} from './support/moduleDatabase.js';

const MIB = 1024 * 1024;
const tooLarge = { conduitCode: 'RESPONSE_TOO_LARGE' };

describe(`size of a response (${dbType})`, () => {
  let storage: ModuleDatabase;
  let adapter: AnyAdapter;
  let module: any;
  let setLimit: (maxResponseBytes?: number) => void;
  let Collector: typeof import('../../adapters/utils/responseSize.js').ResponseCollector;

  /** Calls a gRPC method of the module. */
  const rpc = (method: string, request: Indexable, transaction?: unknown) =>
    new Promise<any>((resolve, reject) => {
      const call = { request, metadata: { get: () => ['reads'] }, transaction };
      module[method](call, (error: Error | null, response: any) =>
        error ? reject(error) : resolve(response.result),
      );
    });
  const refused = {
    code: 11,
    message: expect.stringMatching(/1 MiB limit.*RESPONSE_TOO_LARGE/),
  };
  const read = (schemaName: string, request: Indexable = {}) =>
    rpc('findMany', { schemaName, query: '{}', ...request });

  beforeAll(async () => {
    const { ConduitSchema } = await import('@conduitplatform/grpc-sdk');
    const { ConfigController } = await import('@conduitplatform/module-tools');
    const { default: DatabaseModule } = await import('../../Database.js');
    ({ ResponseCollector: Collector } =
      await import('../../adapters/utils/responseSize.js'));
    setLimit = maxResponseBytes => {
      ConfigController.getInstance().config = { reads: { maxResponseBytes } } as any;
    };
    setLimit(MIB);
    storage = await createModuleDatabase();
    adapter = await storage.connect();
    module = Object.assign(Object.create(DatabaseModule.prototype), {
      _activeAdapter: adapter,
      grpcSdk: {},
    });
    Object.defineProperty(module, 'name', { value: 'database' });

    const define = async (name: string, fields: Indexable, authorization = false) => {
      const schema = new ConduitSchema(name, fields as any, {
        timestamps: true,
        conduit: { authorization: { enabled: authorization } },
      });
      schema.ownerModule = 'reads';
      return adapter.createSchemaFromAdapter(schema, false, true);
    };
    const relation = (model: string) => ({ type: 'Relation', model });
    const tag = await define('Tag', { name: 'String' });
    const author = await define('Author', { name: 'String', tag: relation('Tag') });
    const post = await define('Post', {
      position: 'Number',
      title: 'String',
      secret: { type: 'String', select: false },
      meta: 'JSON',
      author: relation('Author'),
      tags: [relation('Tag')],
    });
    const big = await define('Big', { position: 'Number', text: { type: 'JSON' } });
    await define('Owner', { bigs: [relation('Big')] });
    const owned = await define('Owned', { name: 'String', owner: 'String' }, true);

    const ids = async (model: any, documents: Indexable[]) =>
      (await model.createMany(documents)).map((d: any) => String(d._id));
    const tags = await ids(
      tag,
      Array.from({ length: 5 }, (_, i) => ({ name: `t${i}` })),
    );
    const authors = await ids(
      author,
      tags.map((t, i) => ({ name: `a${i}`, tag: t })),
    );
    // more than a batch of 1000 and several of 100
    await post.createMany(
      Array.from({ length: 1050 }, (_, i) => ({
        position: i,
        title: i % 3 ? `título ${i}` : null,
        secret: 's',
        meta: { i, list: [i] },
        ...(i % 7 ? { author: authors[i % 5] } : {}),
        tags: i % 4 ? [tags[i % 5], tags[(i + 1) % 5]] : [],
      })),
    );
    // about 200 KB each
    await big.createMany(
      Array.from({ length: 8 }, (_, i) => ({
        position: i,
        text: { value: 'é'.repeat(100_000) },
      })),
    );
    await owned.createMany(
      Array.from({ length: 1010 }, (_, i) => ({
        name: `n${i}`,
        owner: i % 2 ? 'x' : 'y',
      })),
    );
    // stands in for the authorization module: a subject may read the rows it owns
    const quote = dbType === 'postgres' ? '"' : '`';
    Object.assign((adapter as any).grpcSdk, {
      authorization: {
        createResourceAccessList: ({ subject, action, resourceType }: Indexable) => {
          const model = adapter.models[resourceType] as any;
          const owner = subject.split(':')[1];
          const table = `${quote}${model.originalSchema.collectionName}${quote}`;
          return adapter.createView(
            resourceType,
            model.transformViewName(resourceType, subject, action),
            [],
            dbType === 'mongodb'
              ? { mongoQuery: [{ $match: { owner } }] }
              : { sqlQuery: `SELECT * FROM ${table} WHERE owner = '${owner}'` },
          );
        },
      },
    });
  });

  afterAll(() => storage?.drop());
  beforeEach(() => setLimit(MIB));

  // The limit makes MongoDB read in batches. What a read returns must not depend on it.
  it.each<[string, string, Indexable]>([
    ['everything', 'Post', {}],
    ['a selection', 'Post', { select: 'title meta' }],
    ['a hidden field', 'Post', { select: '+secret' }],
    ['a filter', 'Post', { query: '{"position":{"$gte":20},"title":{"$ne":null}}' }],
    ['a page', 'Post', { skip: 13, limit: 40 }],
    ['a page without a sort order in batches', 'Post', { skip: 5, limit: 1040 }],
    ['related documents', 'Post', { populate: ['author', 'tags'], skip: 0, limit: 1001 }],
    ['nested related documents', 'Post', { populate: ['author', 'author.tag'] }],
    ['nothing', 'Post', { query: '{"position":-1}' }],
    ['what a user may read', 'Owned', { userId: 'x' }],
    ['a page of what a user may read', 'Owned', { userId: 'y', skip: 3, limit: 7 }],
    ['nothing for a user', 'Owned', { userId: 'z' }],
  ])('leaves %s as it is', async (_, schemaName, request) => {
    if (dbType === 'sqlite' && request.userId) return; // it cannot create views
    const { skip, limit, select, populate, query, userId } = request;
    const byPosition = schemaName === 'Post' ? { position: -1 } : { name: 1 };
    const sort =
      'skip' in request && !populate && schemaName === 'Post' ? {} : byPosition;
    const options = { skip, limit, select, populate, userId };
    const unlimited = JSON.stringify(
      await adapter.models[schemaName].findMany(query ?? '{}', {
        ...options,
        ...(Object.keys(sort).length ? { sort } : {}),
      } as any),
    );
    for (const maxBytes of [0, undefined, MIB]) {
      setLimit(maxBytes);
      expect(await read(schemaName, { ...request, sort })).toBe(unlimited);
    }
    const source = { operation: 'findMany', schema: schemaName } as const;
    const kept = await adapter.models[schemaName].findMany(query ?? '{}', {
      ...options,
      ...(Object.keys(sort).length ? { sort } : {}),
      response: new Collector(source, 'documents'),
    } as any);
    expect(JSON.stringify(kept)).toBe(unlimited);
  });

  it('refuses the same filters', async () => {
    const query = JSON.stringify({ _id: 'no id' });
    const errors = [];
    for (const maxBytes of [0, MIB]) {
      setLimit(maxBytes);
      errors.push(
        await read('Post', { query }).then(
          result => result,
          ({ code, message }) => ({ code, message }),
        ),
      );
    }
    expect(errors[1]).toEqual(errors[0]);
  });

  it('refuses a result that is too large, whatever its limit', async () => {
    await expect(read('Big')).rejects.toMatchObject(refused);
    await expect(read('Big', { limit: 8 })).rejects.toMatchObject(refused);
    await expect(read('Big', { limit: 5000 })).rejects.toMatchObject(refused);
    expect(JSON.parse(await read('Big', { limit: 5 }))).toHaveLength(5);
    expect(JSON.parse(await read('Big', { select: 'position' }))).toHaveLength(8);
    setLimit(undefined);
    expect(JSON.parse(await read('Big'))).toHaveLength(8);
    setLimit(0);
    expect(JSON.parse(await read('Big'))).toHaveLength(8);
  });

  it('refuses one document with too many related ones', async () => {
    const all = JSON.parse(await read('Big', { select: '_id' }));
    const bigs = all.map((d: any) => d._id);
    const { _id } = await adapter.models.Owner.create({ bigs });
    const request = { schemaName: 'Owner', query: JSON.stringify({ _id }) };
    const populate = ['bigs'];
    await expect(rpc('findOne', { ...request, populate })).rejects.toMatchObject(refused);
    expect(JSON.parse(await rpc('findOne', request)).bigs).toHaveLength(8);
    expect(await rpc('findOne', { ...request, query: '{"_id":null}' })).toBe('null');
    await adapter.models.Owner.deleteMany({});
  });

  it('refuses the result of a vector search', async () => {
    const found = Array.from({ length: 2 }, () => ({ document: 'x'.repeat(MIB / 2) }));
    const vectorSearch = async ({ limit }: Indexable) => found.slice(0, limit);
    const searching = Object.assign(Object.create(module), {
      _activeAdapter: { getSchemaModel: () => ({ model: {} }), vectorSearch },
    });
    const search = (limit: number) =>
      new Promise((resolve, reject) => {
        const request = { schemaName: 'Big', field: 'v', vector: [1], limit };
        const metadata = { get: () => ['reads'] };
        searching.vectorSearch({ request, metadata }, (error: unknown, response: any) =>
          error ? reject(error) : resolve(JSON.parse(response.result)),
        );
      });
    await expect(search(2)).rejects.toMatchObject(refused);
    expect(await search(1)).toEqual(found.slice(0, 1));
  });

  it('refuses it on the routes that list documents', async () => {
    const { CmsHandlers } = await import('../../handlers/cms/crud.handler.js');
    const { CustomEndpointHandler } =
      await import('../../handlers/CustomEndpoints/customEndpoint.handler.js');
    const { DocumentsAdmin } = await import('../../admin/documents.admin.js');
    const call = (params: Indexable) =>
      ({ request: { params, queryParams: {}, context: {} } }) as any;
    const cms = new CmsHandlers({} as any, adapter);
    const admin = new DocumentsAdmin({} as any, adapter);
    const custom = new CustomEndpointHandler(adapter);
    for (const paginated of [true, false]) {
      CustomEndpointHandler.addNewCustomOperationControl({
        name: `big${paginated}`,
        operation: 0,
        inputs: [],
        query: { AND: [] },
        selectedSchemaName: 'Big',
        paginated,
      } as any);
    }
    const lists: ((limit: number) => Promise<any>)[] = [
      limit => cms.getDocuments(call({ limit }), 'Big'),
      limit => admin.getDocuments(call({ limit, schemaName: 'Big' })),
      limit => custom.entryPoint(call({ skip: 0, limit }), 'bigtrue') as Promise<any>,
    ];
    for (const list of lists) {
      await expect(list(8)).rejects.toMatchObject(tooLarge);
      expect((await list(5)).documents).toHaveLength(5);
    }
    await expect(custom.entryPoint(call({}), 'bigfalse')).rejects.toMatchObject(tooLarge);
  });

  it('undoes a transaction whose read is refused', async () => {
    const transaction = await adapter.beginTransaction();
    await adapter.models.Tag.create({ name: 'undone' }, { transaction });
    const request = { schemaName: 'Big', query: '{}' };
    await expect(rpc('findMany', request, transaction)).rejects.toMatchObject(refused);
    expect(transaction.failure).toMatchObject(tooLarge);
    await adapter.rollbackTransaction(transaction);
    expect(await adapter.models.Tag.countDocuments({ name: 'undone' })).toBe(0);
  });

  it('never fails a write because of its result', async () => {
    const query = JSON.stringify(
      Array.from({ length: 6 }, () => ({ position: 100, text: 'x'.repeat(200_000) })),
    );
    const request = { schemaName: 'Big', query, suppressEvent: true };
    const canCreate = adapter.models.Big.originalSchema.modelOptions.conduit!;
    canCreate.permissions = { canCreate: true } as any;
    expect(JSON.parse(await rpc('createMany', request))).toHaveLength(6);
    await adapter.models.Big.deleteMany({ position: 100 });
  });

  const onMongo = dbType === 'mongodb' ? it : it.skip;
  const onSql = dbType === 'mongodb' ? it.skip : it;

  onMongo('stops an aggregate, and closes the cursors of what it stops', async () => {
    const aggregate = (pipeline: Indexable[], options = {}) =>
      rpc('rawQuery', {
        schemaName: 'Big',
        query: {
          mongoQuery: {
            aggregate: JSON.stringify(pipeline),
            options: JSON.stringify(options),
          },
        },
      });
    const options = { batchSize: 1 };
    await expect(aggregate([{ $match: {} }], options)).rejects.toMatchObject(refused);
    const found = JSON.parse(await aggregate([{ $limit: 5 }], options));
    expect(found).toHaveLength(5);
    expect(await aggregate([{ $match: { position: -1 } }])).toBe('[]');
    // it returns nothing, however much it writes
    expect(await aggregate([{ $out: 'copied' }])).toBe('[]');
    await expect(aggregate([{ $nothing: 1 }])).rejects.toMatchObject({ code: 13 });
    const { connection } = (adapter as any).mongoose;
    expect(await connection.collection('copied').countDocuments()).toBe(8);
    await connection.collection('copied').drop();

    const { model } = adapter.models.Big as any;
    const { insertedIds } = await model.collection.insertMany(
      Array.from({ length: 2400 }, () => ({ position: 200, text: 'x'.repeat(1000) })),
    );
    await expect(read('Big')).rejects.toMatchObject(refused);
    const left = await connection
      .getClient()
      .db('admin')
      .aggregate([
        { $currentOp: { idleCursors: true, allUsers: true } },
        { $match: { type: 'idleCursor', ns: new RegExp(`^${connection.name}\\.`) } },
      ])
      .toArray();
    expect(left).toEqual([]);
    await model.collection.deleteMany({ _id: { $in: Object.values(insertedIds) } });
  });

  onMongo('answers a raw find with its documents', async () => {
    const find = (filter: Indexable, options: Indexable) => {
      const mongoQuery = {
        find: JSON.stringify(filter),
        options: JSON.stringify(options),
      };
      return rpc('rawQuery', { schemaName: 'Big', query: { mongoQuery } });
    };
    const projection = { _id: 0, position: 1 };
    const found = await find(
      { position: { $gte: 6 } },
      { projection, sort: { position: 1 } },
    );
    expect(JSON.parse(found)).toEqual([{ position: 6 }, { position: 7 }]);
    await expect(find({}, { batchSize: 1 })).rejects.toMatchObject(refused);
  });

  onSql('only logs a large raw query, which can be a write', async () => {
    const table = adapter.models.Big.originalSchema.collectionName;
    const quote = dbType === 'postgres' ? '"' : '`';
    const result = await rpc('rawQuery', {
      schemaName: 'Big',
      query: { sqlQuery: { query: `SELECT * FROM ${quote}${table}${quote}` } },
    });
    expect(result.length).toBeGreaterThan(MIB / 2);
    expect(JSON.parse(result)[0]).toHaveLength(8);
  });
});
