// What the admin API does to the extensions of a schema, on a real database. Runs on SQLite
// by default; XR_DB_TYPE (mongodb | postgres | mariadb | mysql) and XR_DB_URI select another.
import type { Indexable } from '@conduitplatform/grpc-sdk';
import {
  type AnyAdapter,
  createModuleDatabase,
  dbType,
  type ModuleDatabase,
} from './support/moduleDatabase.js';

describe(`extensions of a schema (${dbType})`, () => {
  let storage: ModuleDatabase;
  let adapter: AnyAdapter;
  let admin: import('../../admin/schema.admin.js').SchemaAdmin;
  const call = (params: Indexable) => ({ request: { params } }) as any;
  const stored = async (name: string): Promise<any> =>
    (adapter.models._DeclaredSchema as any).findOne({ name });

  beforeAll(async () => {
    const { SchemaAdmin } = await import('../../admin/schema.admin.js');
    const { SchemaController } =
      await import('../../controllers/cms/schema.controller.js');
    storage = await createModuleDatabase();
    adapter = await storage.connect();
    const grpcSdk = { isAvailable: () => true } as any;
    const controller = new SchemaController(grpcSdk, adapter);
    admin = new SchemaAdmin(grpcSdk, adapter, controller, {} as any);
  });
  afterAll(() => storage?.drop());

  it.each<[string, string, (id: unknown, name: string) => Promise<unknown>]>([
    [
      'its options are changed',
      'Patched',
      id =>
        admin.patchSchema(call({ id, conduitOptions: { realtime: { enabled: false } } })),
    ],
    [
      'its fields are changed',
      'Put',
      id => admin.putSchema(call({ id, fields: { title: 'String', more: 'Number' } })),
    ],
    [
      'it is imported again',
      'Imported',
      async (_, name) => {
        const { schemas } = JSON.parse(JSON.stringify(await admin.exportSchemas()));
        const schema = schemas.find((s: any) => s.name === name);
        return admin.importSchemas(call({ schemas: [schema] }));
      },
    ],
  ])('are kept when %s', async (_, name, change) => {
    await admin.createSchema(call({ name, fields: { title: 'String' } }));
    const id = (await stored(name))._id;
    await admin.setSchemaExtension(call({ schemaId: id, fields: { extra: 'String' } }));
    const model = () => adapter.models[name] as any;
    await model().create({ title: 'x', extra: 'y' });

    await change(id, name);

    const { extensions, compiledFields } = await stored(name);
    expect(extensions.map((e: any) => e.fields)).toEqual([{ extra: 'String' }]);
    expect(compiledFields).toHaveProperty('extra');
    expect(await model().findOne({})).toMatchObject({ title: 'x', extra: 'y' });
  });

  it('refuses fields that an extension defines in another way', async () => {
    const name = 'Refused';
    await admin.createSchema(call({ name, fields: { title: 'String' } }));
    const id = (await stored(name))._id;
    await admin.setSchemaExtension(call({ schemaId: id, fields: { extra: 'String' } }));
    await (adapter.models[name] as any).create({ title: 'x', extra: 'y' });
    const before = await stored(name);

    const fields = { title: 'String', extra: 'Number' };
    const refused = {
      conduitCode: 'EXTENSION_FIELD_DUPLICATE',
      message: expect.stringMatching(/'extra' of 'Refused'/),
    };
    // turning authorization on would delete the documents
    const conduitOptions = { authorization: { enabled: true } };
    await expect(
      admin.putSchema(call({ id, fields, conduitOptions })),
    ).rejects.toMatchObject(refused);
    const { modelOptions, collectionName } = before;
    const other = { name: 'Other', collectionName: 'other', modelOptions, fields };
    await expect(
      admin.importSchemas(
        call({ schemas: [other, { name, collectionName, modelOptions, fields }] }),
      ),
    ).rejects.toMatchObject(refused);

    expect(await stored(name)).toEqual(before);
    expect(await stored('Other')).toBeFalsy();
    expect(await (adapter.models[name] as any).countDocuments({})).toBe(1);

    // a client can send back all fields that it got
    await admin.putSchema(call({ id, fields: before.compiledFields }));
    expect((await stored(name)).compiledFields).toHaveProperty('extra', 'String');
  });
});
