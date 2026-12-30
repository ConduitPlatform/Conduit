// Turning authorization on for a schema through the admin API, which deletes its documents.
// Runs on SQLite by default; XR_DB_TYPE (mongodb | postgres | mariadb | mysql) and
// XR_DB_URI select another.
import { jest } from '@jest/globals';
import type { Indexable } from '@conduitplatform/grpc-sdk';
import {
  type AnyAdapter,
  createModuleDatabase,
  dbType,
  type ModuleDatabase,
} from './support/moduleDatabase.js';

describe(`turning authorization on (${dbType})`, () => {
  let storage: ModuleDatabase;
  let adapter: AnyAdapter;
  let admin: import('../../admin/schema.admin.js').SchemaAdmin;
  let available = true;
  const authorization = { enabled: true };
  const fields = () => ({ title: 'String', views: 'Number' }) as Indexable;

  const call = (params: Indexable) => ({ request: { params } }) as any;
  const stored = (name: string): Promise<any> =>
    (adapter.models._DeclaredSchema as any).findOne({ name });
  const createWithDocuments = async (name: string) => {
    await admin.createSchema(call({ name, fields: fields() }));
    await adapter.models[name].createMany([{ title: 'a' }, { title: 'b' }]);
    return (await stored(name))._id;
  };

  beforeAll(async () => {
    const { SchemaAdmin } = await import('../../admin/schema.admin.js');
    const { SchemaController } =
      await import('../../controllers/cms/schema.controller.js');
    storage = await createModuleDatabase();
    adapter = await storage.connect();
    adapter.defineAuthorizationResource = async () => {};
    const grpcSdk = { isAvailable: () => available } as any;
    const controller = new SchemaController(grpcSdk, adapter);
    admin = new SchemaAdmin(grpcSdk, adapter, controller, {} as any);
  });
  afterEach(() => (available = true));
  afterAll(() => storage?.drop());

  it('deletes the documents, also when the fields change with it', async () => {
    const patched = await createWithDocuments('Patched');
    await admin.patchSchema(call({ id: patched, conduitOptions: { authorization } }));
    expect(await adapter.models.Patched.countDocuments({})).toBe(0);
    const id = await createWithDocuments('Put');
    // on SQL such a column can only be added to an empty table, on SQLite not at all
    const note = { type: 'String', unique: true, required: true };
    const changed = { title: 'String', note: dbType === 'sqlite' ? 'String' : note };
    await admin.putSchema(
      call({ id, fields: changed, conduitOptions: { authorization } }),
    );
    expect(await adapter.models.Put.countDocuments({})).toBe(0);
    const { modelOptions } = await stored('Put');
    expect(modelOptions.conduit.authorization.enabled).toBe(true);
    await adapter.models.Put.create({ title: 'c', note: 'd' });
    // only when it is turned on
    await admin.patchSchema(call({ id, conduitOptions: { authorization } }));
    expect(await adapter.models.Put.countDocuments({})).toBe(1);
  });

  const vector = { type: 'Vector', dimensions: -1 };
  it.each<[string, Indexable]>([
    ['Option', { conduitOptions: { authorization, readPreference: 'x' } }],
    [
      'Permission',
      { conduitOptions: { authorization, permissions: { canModify: 'x' } } },
    ],
    ['Fields', { fields: { a: 'Nope' }, conduitOptions: { authorization } }],
    ['Vector', { fields: { a: vector }, conduitOptions: { authorization } }],
    ['Unavailable', { conduitOptions: { authorization } }],
    ['Owner', { conduitOptions: { authorization } }],
  ])('keeps them when it refuses the change (%s)', async (name, change) => {
    const id = await createWithDocuments(name);
    available = name !== 'Unavailable';
    const owned = jest.spyOn(adapter, 'checkModelOwnership');
    if (name === 'Owner') owned.mockResolvedValue(false);
    const request = change.fields ? admin.putSchema : admin.patchSchema;
    await expect(request.call(admin, call({ id, ...change }))).rejects.toMatchObject({
      conduitCode: expect.any(String),
    });
    owned.mockRestore();
    expect(await adapter.models[name].countDocuments({})).toBe(2);
    const { modelOptions } = await stored(name);
    expect(modelOptions.conduit.authorization.enabled).toBe(false);
  });

  // MongoDB does not need the related schema and accepts these
  (dbType === 'mongodb' ? describe.skip : describe)('an unknown related schema', () => {
    const relation = (model: string) => ({ type: 'Relation', model });
    // a request that waits for the schema would hold its lock and delete much later
    const refused = async (name: string, related: string, request: Promise<unknown>) => {
      const wait = new Promise(resolve => setTimeout(resolve, 5000, 'waits').unref());
      const outcome = Promise.race([request, wait]);
      await expect(outcome).rejects.toMatchObject({
        conduitCode: 'SCHEMA_FIELDS_INVALID',
        message: expect.stringContaining(`'${related}'`),
      });
      await admin.createSchema(call({ name: related, fields: fields() }));
      await new Promise(resolve => setTimeout(resolve, 1000));
      expect(await adapter.models[name].countDocuments({})).toBe(2);
      const { modelOptions } = await stored(name);
      expect(modelOptions.conduit.authorization.enabled).toBe(false);
    };

    it.each<[string, Indexable]>([
      ['Single', { r: relation('LaterSingle') }],
      ['List', { r: [relation('LaterList')] }],
      ['Nested', { a: { b: relation('LaterNested') } }],
    ])('is refused in the fields (%s)', async (name, change) => {
      const id = await createWithDocuments(name);
      const conduitOptions = { authorization };
      const put = call({ id, fields: { ...fields(), ...change }, conduitOptions });
      await refused(name, `Later${name}`, admin.putSchema(put));
    });

    it('is refused when it was deleted since', async () => {
      await admin.createSchema(call({ name: 'Deleted', fields: fields() }));
      const withRelation = { ...fields(), r: relation('Deleted') };
      await admin.createSchema(call({ name: 'Left', fields: withRelation }));
      await adapter.models.Left.createMany([{ title: 'a' }, { title: 'b' }]);
      await adapter.deleteSchema('Deleted', true, 'database');
      const patch = call({
        id: (await stored('Left'))._id,
        conduitOptions: { authorization },
      });
      await refused('Left', 'Deleted', admin.patchSchema(patch));
    });

    it('is refused in an extension and an import', async () => {
      // turning authorization on would wait behind them
      const schemaId = await createWithDocuments('Extended');
      const extension = { schemaId, fields: { r: relation('LaterExtension') } };
      const extend = admin.setSchemaExtension(call(extension));
      await refused('Extended', 'LaterExtension', extend);
      await createWithDocuments('Imported');
      const { modelOptions } = await stored('Imported');
      const changed = { ...fields(), r: relation('LaterImport') };
      const schemas = [{ name: 'Imported', fields: changed, modelOptions }];
      const imported = admin.importSchemas(call({ schemas }));
      await refused('Imported', 'LaterImport', imported);
    });

    it('does not refuse known ones, the schema itself and those of an extension', async () => {
      const id = await createWithDocuments('Linked');
      await admin.createSchema(call({ name: 'Known', fields: fields() }));
      const extension = { other: relation('Known') };
      await adapter.setSchemaExtension('Linked', 'database', extension);
      const linked = {
        ...fields(),
        self: relation('Linked'),
        known: [relation('Known')],
      };
      await admin.putSchema(
        call({ id, fields: linked, conduitOptions: { authorization } }),
      );
      expect(await adapter.models.Linked.countDocuments({})).toBe(0);
    });
  });
});
