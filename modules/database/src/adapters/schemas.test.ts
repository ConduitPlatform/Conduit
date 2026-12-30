// What changes of a schema and its field options do to the documents. Runs on SQLite by
// default; XR_DB_TYPE (mongodb | postgres | mariadb | mysql) and XR_DB_URI select another.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ConduitModel } from '@conduitplatform/grpc-sdk';

const dbType = process.env.XR_DB_TYPE ?? 'sqlite';
const dbUri = process.env.XR_DB_URI ?? 'sqlite::memory:';

type AnyAdapter = import('./DatabaseAdapter.js').DatabaseAdapter<any>;

describe(`schemas (${dbType})`, () => {
  const tag = `Sc${Date.now().toString(36)}`;
  let adapter: AnyAdapter;
  let admin: import('../admin/schema.admin.js').SchemaAdmin;
  let define: (name: string, fields: ConduitModel, options?: object) => Promise<any>;
  let types: typeof import('@conduitplatform/grpc-sdk').TYPE;
  let authorizationAvailable = true;
  let defineResource = async (_: { name: string }) => {};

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

  before(async () => {
    const { ConduitGrpcSdk, ConduitSchema, TYPE } = await import(
      '@conduitplatform/grpc-sdk'
    );
    const systemModels = await import('../models/index.js');
    const { SchemaAdmin } = await import('../admin/schema.admin.js');
    const { SchemaController } = await import('../controllers/cms/schema.controller.js');
    types = TYPE;
    const log = () => {};
    Object.defineProperty(ConduitGrpcSdk, 'Logger', {
      value: { log, info: log, warn: log, error: log },
    });
    const grpcSdk = {
      bus: { publish: () => {}, subscribe: () => {} },
      state: { tryAcquireLock: async () => ({}), releaseLock: async () => {} },
      isAvailable: () => authorizationAvailable,
      authorization: { defineResource: (r: { name: string }) => defineResource(r) },
      waitForExistence: async () => true,
      onceModuleUp: ConduitGrpcSdk.prototype.onceModuleUp,
    } as any;
    adapter = await makeAdapter();
    await adapter.init(grpcSdk);
    for (const m of [
      systemModels.DeclaredSchema,
      systemModels.MigratedSchemas,
      systemModels.Views,
    ]) {
      await adapter.registerSystemSchema(m, false);
    }
    const controller = new SchemaController(grpcSdk, adapter);
    admin = new SchemaAdmin(grpcSdk, adapter, controller, {} as any);
    define = async (name, fields, options = {}) => {
      const schema = new ConduitSchema(`${tag}${name}`, fields, {
        timestamps: true,
        conduit: {
          cms: { enabled: true, crudOperations: {} },
          permissions: {
            extendable: true,
            canCreate: true,
            canModify: 'Everything',
            canDelete: true,
          },
          ...options,
        },
      } as any);
      schema.ownerModule = 'database';
      await adapter.createSchemaFromAdapter(schema, false, true);
      return adapter.models[schema.name];
    };
  });

  after(async () => {
    await (adapter as any)?.mongoose?.disconnect?.().catch(() => undefined);
    await (adapter as any)?.sequelize?.close?.().catch(() => undefined);
  });

  async function patch(name: string, params: object) {
    const { _id } = await adapter.models._DeclaredSchema.findOne({
      name: `${tag}${name}`,
    });
    return admin.patchSchema({
      request: { params: { id: String(_id), ...params } },
    } as any);
  }
  const model = (name: string) => adapter.models[`${tag}${name}`];

  it('reads JSON values with null in an array', async () => {
    const places = await define('Place', {
      address: { city: { type: types.String } },
      extra: types.JSON,
    });
    const place = { address: { city: 'Athens' }, extra: { list: [1, null, 'x'] } };
    const { _id } = await places.create(structuredClone(place));
    const { address, extra } = await places.findOne({ _id });
    assert.deepEqual({ address, extra }, place);
  });

  it('does not return hidden fields', async () => {
    const secrets = await define('Secret', {
      name: types.String,
      text: { type: types.String, select: false },
      list: [{ type: types.String, select: false }],
      codes: { type: [types.String], select: false },
      keys: { type: [{ key: types.String }], select: false },
    } as any);
    const codes = ['c'];
    const keys = [{ key: 'k' }];
    const { _id } = await secrets.create({
      ...{ name: 'n', text: 't', list: ['l'], codes, keys },
    });
    const found = await secrets.findOne({ _id });
    for (const field of ['text', 'list', 'codes', 'keys']) {
      assert.ok(!(field in found), `${field}: ${JSON.stringify(found)}`);
    }
    const all = await secrets.findOne({ _id }, { select: 'list text codes' });
    assert.deepEqual([all.list, all.text, all.codes], [['l'], 't', codes]);
  });

  it('returns hidden fields that are asked for', async () => {
    const users = await define('User', {
      name: types.String,
      password: { type: types.String, select: false },
    });
    const { _id } = await users.create({ name: 'a', password: 'secret' });
    for (const select of [undefined, '+password', 'name password']) {
      const { name, password } = await users.findOne({ _id }, { select });
      assert.deepEqual([name, password], ['a', select && 'secret']);
      const [listed] = await users.findMany({ _id }, { select });
      assert.deepEqual([listed.name, listed.password], ['a', select && 'secret']);
    }
  });

  it('hides lists on MongoDB in both notations', async () => {
    const { ConduitSchema } = await import('@conduitplatform/grpc-sdk');
    const { schemaConverter } = await import('./mongoose-adapter/SchemaConverter.js');
    const fields: any = {
      hidden: { type: [types.String], select: false },
      items: [{ type: types.String, select: false }],
      shown: { type: [types.String], required: true },
    };
    assert.deepEqual(schemaConverter(new ConduitSchema('Lists', fields)).fields, {
      hidden: { type: [types.String], select: false },
      items: [{ type: types.String, select: false }],
      shown: [types.String],
    });
  });

  it('changes a document without sending its lists', async () => {
    const items = await define('Item', {
      name: types.String,
      tags: [types.String],
      codes: { type: [types.String] },
    } as any);
    const { _id } = await items.create({ name: 'a', tags: ['x', 'y'], codes: ['z'] });
    const { _id: bare } = await items.create({ name: 'b', tags: [] });
    for (const id of [_id, bare]) await items.findByIdAndUpdate(id, { name: 'c' });
    const { name, tags, codes } = await items.findOne({ _id });
    assert.deepEqual(
      { name, tags, codes },
      { name: 'c', tags: ['x', 'y'], codes: ['z'] },
    );
    assert.deepEqual((await items.findOne({ _id: bare })).tags, []);
    const { _id: without } = await items.create({ name: 'd' });
    await items.findByIdAndUpdate(without, { $push: { tags: 'first' } });
    assert.deepEqual((await items.findOne({ _id: without })).tags, ['first']);
  });

  it('does not answer hidden fields to clients', async () => {
    const { CmsHandlers } = await import('../handlers/cms/crud.handler.js');
    const { CustomEndpointHandler } = await import(
      '../handlers/CustomEndpoints/customEndpoint.handler.js'
    );
    const text = types.String;
    const hidden = { type: text, select: false };
    const owners = await define('Owner', {
      name: text,
      card: { no: hidden, bank: text },
    } as any);
    const accounts = await define('Account', {
      name: text,
      top: hidden,
      group: { open: text, secret: hidden, deep: { secret: hidden, open: text } },
      closed: { type: { open: text }, select: false },
      list: [{ open: text, secret: hidden }],
      owner: { type: 'Relation', model: `${tag}Owner` },
    } as any);
    const { _id: owner } = await owners.create({ card: { no: 'x1', bank: 'b' } });
    const { _id } = await accounts.create({
      name: 'a',
      top: 'x2',
      group: { open: 'g', secret: 'x3', deep: { secret: 'x4', open: 'd' } },
      closed: { open: 'x5' },
      list: [{ open: 'l', secret: 'x6' }],
      owner,
    });
    const id = String(_id);
    const handlers = new CmsHandlers({} as any, adapter as any);
    const request = (params: any = {}) =>
      ({
        request: {
          path: `/database/${tag}Account`,
          params: { id, ...params },
          queryParams: params,
          urlParams: { id },
          bodyParams: params.body,
          context: {},
        },
      }) as any;
    const seen: any = {
      byId: await handlers.getDocumentById(request()),
      populated: await handlers.getDocumentById(request({ populate: ['owner'] })),
      list: await handlers.getDocuments(request()),
      patched: await handlers.patchDocument(request({ body: { name: 'b' } })),
      patchedMany: await handlers.patchManyDocuments(
        request({ docs: [{ _id: id, name: 'c' }] }),
      ),
    };
    const endpoints = new CustomEndpointHandler(adapter as any);
    for (const paginated of [false, true]) {
      CustomEndpointHandler.addNewCustomOperationControl({
        name: 'accounts',
        operation: 0,
        selectedSchemaName: `${tag}Account`,
        inputs: [],
        paginated,
        query: {
          AND: [
            {
              schemaField: 'name',
              operation: 0,
              comparisonField: { type: 'Custom', value: 'c' },
            },
          ],
        },
      } as any);
      const call = request({ populate: ['owner'], skip: 0, limit: 5 });
      call.request.path = '/database/function/accounts';
      seen[`endpoint, paginated: ${paginated}`] = await endpoints.entryPoint(call);
    }
    seen.replaced = await handlers.updateDocument(request({ body: { name: 'c' } }));
    for (const [name, answer] of Object.entries(seen)) {
      const body = JSON.stringify(answer);
      assert.doesNotMatch(body, /"x\d"|"secret"|"closed"/, name);
      assert.match(body, /"name":/, name);
    }
    assert.match(JSON.stringify(seen.populated), /"card":{"bank":"b"}/);
    const { group, list } = seen.byId;
    assert.deepEqual(
      { open: group.open, deep: group.deep },
      { open: 'g', deep: { open: 'd' } },
    );
    assert.equal(list[0].open, 'l');
  });

  it('replaces and deletes views whose names look like numbers', async t => {
    if (dbType === 'mongodb') return t.skip('needs an aggregation');
    const pages = await define('Page', { title: types.String });
    await pages.create({ title: 'a' });
    const schema = `${tag}Page`;
    // what a SHA-256 can begin with
    for (const viewName of ['54e3abc', '1e5', 'abc'].map(name => `${name}${tag}`)) {
      for (const where of ["title = 'a'", "title = 'b'"]) {
        const sqlQuery = `SELECT * FROM ${pages.originalSchema.collectionName} WHERE ${where}`;
        const quoted = sqlQuery.replace(/FROM (\S+)/, (_, table) =>
          dbType === 'postgres' ? `FROM "${table}"` : `FROM ${table}`,
        );
        await adapter.createView(schema, viewName, [schema], { sqlQuery: quoted });
        const count = await adapter.views[viewName].countDocuments({});
        assert.equal(count, where.includes("'a'") ? 1 : 0);
      }
      await adapter.deleteView(viewName);
      const count = await adapter.models.Views.countDocuments({ name: viewName });
      assert.equal(count, 0);
    }
  });

  it('creates a view that is asked for several times at once', async t => {
    if (dbType === 'sqlite') return t.skip('has one connection, so one transaction');
    const notes = await define('Memo', { title: types.String });
    await notes.create({ title: 'a' });
    const { name, collectionName } = notes.originalSchema;
    const query = {
      mongoQuery: JSON.stringify([{ $match: { title: 'a' } }]),
      sqlQuery: `SELECT * FROM ${dbType === 'postgres' ? `"${collectionName}"` : collectionName}`,
    };
    const viewName = `${tag}view`;
    const create = () => adapter.createView(name, viewName, [name], query);
    await Promise.all([create(), create(), create()]);
    assert.equal(await adapter.views[viewName].countDocuments({}), 1);
    assert.equal(await adapter.models.Views.countDocuments({ name: viewName }), 1);
  });

  it('starts again and again, with all system schemas at the same time', async () => {
    const systemModels = await import('../models/index.js');
    for (let start = 0; start < 8; start++) {
      const names = Object.values(systemModels).map(({ name }) => name);
      await Promise.all(
        Object.values(systemModels).map(async model => {
          await adapter.registerSystemSchema(model, false);
          if (dbType !== 'mongodb') await adapter.syncSchema(model.name);
        }),
      );
      await adapter.retrieveForeignSchemas();
      const stored = await adapter.models._DeclaredSchema.findMany({
        name: { $in: names },
      });
      assert.equal(stored.length, names.length - 1);
      const mine = names.filter(name => {
        const { collectionName } = adapter.models[name].originalSchema;
        return adapter.foreignSchemaCollections.has(collectionName);
      });
      assert.deepEqual(mine, []);
    }
    if (dbType !== 'mysql' && dbType !== 'mariadb') return;
    // each start used to add some for the same column, and 64 is the limit
    const { sequelize } = adapter as any;
    const indexes = await sequelize.getQueryInterface().showIndex('cnd_DeclaredSchema');
    assert.ok(indexes.length <= 6, `${indexes.length} indexes`);
  });

  describe('turning authorization on', () => {
    const conduitOptions = { authorization: { enabled: true } };
    before(async () => {
      await define('Note', { title: types.String });
      await model('Note').create({ title: 'a' });
    });

    it('keeps the documents when authorization is not available', async () => {
      authorizationAvailable = false;
      await assert.rejects(patch('Note', { conduitOptions }));
      authorizationAvailable = true;
      assert.equal(await model('Note').countDocuments({}), 1);
    });

    it('keeps the documents when the fields are refused', async () => {
      const title = { type: types.Number };
      await assert.rejects(patch('Note', { conduitOptions, fields: { title } }));
      assert.equal(await model('Note').countDocuments({}), 1);
    });

    it('deletes the documents when it is accepted', async () => {
      await patch('Note', { conduitOptions });
      assert.equal(await model('Note').countDocuments({}), 0);
    });

    it('defines the resource again when authorization could not be reached', async () => {
      const attempts: string[] = [];
      const defined = new Promise<void>(resolve => {
        defineResource = async ({ name }) => {
          if (attempts.push(name) === 1) throw new Error('Name resolution failed');
          resolve();
        };
      });
      await patch('Note', { conduitOptions });
      await defined;
      assert.deepEqual(attempts, [`${tag}Note`, `${tag}Note`]);
    });
  });

  it('keeps the extensions of a schema that an admin changes', async () => {
    const name = `${tag}Extended`;
    await define('Extended', { title: types.String });
    await adapter.setSchemaExtension(name, 'chat', {
      extra: { type: types.String },
    } as any);
    await patch('Extended', {
      fields: { title: { type: types.String }, more: { type: types.String } },
    });
    const { extensions, compiledFields } = await adapter.models._DeclaredSchema.findOne({
      name,
    });
    assert.equal(extensions.length, 1);
    for (const field of ['title', 'more', 'extra']) assert.ok(field in compiledFields);
  });
});
