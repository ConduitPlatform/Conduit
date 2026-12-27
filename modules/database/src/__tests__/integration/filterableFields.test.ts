// The filterable fields of a schema, from the admin API to the list route, on a real
// database. Runs on SQLite by default; XR_DB_TYPE (mongodb | postgres | mariadb | mysql)
// and XR_DB_URI select another.
import type { Indexable } from '@conduitplatform/grpc-sdk';
import {
  type AnyAdapter,
  createModuleDatabase,
  dbType,
  type ModuleDatabase,
} from './support/moduleDatabase.js';

describe(`filterable fields of a schema (${dbType})`, () => {
  let storage: ModuleDatabase;
  let adapter: AnyAdapter;
  let admin: import('../../admin/schema.admin.js').SchemaAdmin;
  let routes: Indexable[] = [];
  const fields = () => ({ title: 'String', views: 'Number' }) as Indexable;

  const call = (params: Indexable) => ({ request: { params } }) as any;
  const read = (filterableFields: unknown) => ({
    cms: { crudOperations: { read: { filterableFields } } },
  });
  const stored = async (name: string): Promise<any> =>
    (adapter.models._DeclaredSchema as any).findOne({ name });
  const listOf = async (name: string) =>
    (await stored(name)).modelOptions.conduit.cms.crudOperations.read;
  const create = async (name: string, conduitOptions?: Indexable) => {
    await admin.createSchema(call({ name, fields: fields(), conduitOptions }));
    return (await stored(name))._id;
  };
  const patch = (id: unknown, conduitOptions: Indexable) =>
    admin.patchSchema(call({ id, conduitOptions }));
  const put = (id: unknown, newFields: Indexable, conduitOptions?: Indexable) =>
    admin.putSchema(call({ id, fields: newFields, conduitOptions }));
  /** The list route, as registered after the last change. */
  const route = async (name: string) => {
    await new Promise(resolve => setTimeout(resolve, 150));
    return routes.find(
      ({ input }) => input.path === `/${name}` && input.action === 'GET',
    )!;
  };
  const list = async (name: string, queryParams: Indexable) =>
    (await route(name)).handler({
      request: { params: queryParams, queryParams, context: {} },
    });
  const off = { enabled: true, authenticated: false };
  const invalid = (message: RegExp) => ({
    conduitCode: 'SCHEMA_OPTIONS_INVALID',
    message: expect.stringMatching(message),
  });

  beforeAll(async () => {
    const { SchemaAdmin } = await import('../../admin/schema.admin.js');
    const { SchemaController } =
      await import('../../controllers/cms/schema.controller.js');
    storage = await createModuleDatabase();
    adapter = await storage.connect();
    const grpcSdk = { isAvailable: () => true } as any;
    const controller = new SchemaController(grpcSdk, adapter);
    controller.setRouter({
      addRoutes: (added: Indexable[]) => (routes = added),
      requestRefresh: () => {},
    } as any);
    admin = new SchemaAdmin(grpcSdk, adapter, controller, {} as any);
  });
  afterAll(() => storage?.drop());

  it('passes the router, which only lets declared options through', async () => {
    const { validateParams } =
      await import('../../../../../libraries/hermes/dist/Rest/util.js');
    const { ConduitOptions } = await import('../../interfaces/index.js');
    const pass = (options: Indexable) => validateParams(options, ConduitOptions as any);
    for (const filterableFields of [['title'], [], null]) {
      expect(pass(read(filterableFields))).toEqual(read(filterableFields));
    }
    expect(() => pass(read('title'))).toThrow();
    const onCreate = { cms: { crudOperations: { create: { filterableFields: [] } } } };
    expect(pass(onCreate)).toEqual({ cms: { crudOperations: { create: {} } } });
  });

  it('leaves the options and the route as they were without a list', async () => {
    await create('Plain');
    expect(await listOf('Plain')).toEqual(off);
    const { input } = await route('Plain');
    expect(Object.keys(input.queryParams)).toEqual(['skip', 'limit', 'sort', 'populate']);
    expect(input).not.toHaveProperty('strictParams');
    expect(input.errors.map((e: any) => e.conduitCode)).not.toContain(
      'LIST_FILTER_INVALID',
    );
    expect(await list('Plain', { title: 'x' })).toMatchObject({ count: 0 });
  });

  it('keeps the list of a request that does not send it', async () => {
    const id = await create('Kept', read(['title']));
    expect((await listOf('Kept')).filterableFields).toEqual(['title']);
    await patch(id, { cms: { crudOperations: { read: { authenticated: false } } } });
    await patch(id, { realtime: { enabled: false } });
    await put(id, { ...fields(), more: 'String' });
    expect((await listOf('Kept')).filterableFields).toEqual(['title']);
    const { input } = await route('Kept');
    expect(input.strictParams).toBe(true);
    expect(Object.keys(input.queryParams)).toEqual(
      expect.arrayContaining(['title', 'title_in']),
    );
    expect(input.errors.map((e: any) => e.conduitCode)).toContain('LIST_FILTER_INVALID');
    expect(await list('Kept', { title: 'x' })).toMatchObject({ count: 0 });
  });

  it('refuses all filters with an empty list, and is off with null', async () => {
    const id = await create('Emptied', read(['title']));
    await patch(id, read([]));
    expect((await listOf('Emptied')).filterableFields).toEqual([]);
    expect((await route('Emptied')).input.strictParams).toBe(true);
    await expect(list('Emptied', { title: 'x' })).rejects.toMatchObject({
      code: 3,
      conduitCode: 'LIST_FILTER_INVALID',
    });
    await patch(id, read(null));
    expect(await listOf('Emptied')).toEqual(off);
    expect((await route('Emptied')).input).not.toHaveProperty('strictParams');
    expect(await list('Emptied', { title: 'x' })).toMatchObject({ count: 0 });
  });

  it('refuses a list with a bad name and changes nothing', async () => {
    await expect(create('Bad', read(['nope']))).rejects.toMatchObject(invalid(/'nope'/));
    expect(await stored('Bad')).toBeFalsy();
    const id = await create('Good', read(['title']));
    await (adapter.models.Good as any).create({ title: 'x' });
    await expect(patch(id, read(['title', 'nope']))).rejects.toMatchObject(
      invalid(/'nope'/),
    );
    // that would delete the documents
    const authorization = { enabled: true };
    await expect(patch(id, { ...read(['nope']), authorization })).rejects.toMatchObject(
      invalid(/'nope'/),
    );
    await expect(put(id, { other: 'String' }, read(['title']))).rejects.toMatchObject(
      invalid(/'title'/),
    );
    await expect(
      patch(id, { cms: { crudOperations: { create: { filterableFields: ['title'] } } } }),
    ).resolves.toBeDefined(); // the router drops it, see ConduitOptions
    expect((await listOf('Good')).filterableFields).toEqual(['title']);
    expect(await (adapter.models.Good as any).countDocuments({})).toBe(1);
  });

  it('drops the names of removed fields, and stays on', async () => {
    const id = await create('Shrunk', read(['title', 'views']));
    await put(id, { title: 'String' });
    expect((await listOf('Shrunk')).filterableFields).toEqual(['title']);
    await put(id, { other: 'String' });
    expect((await listOf('Shrunk')).filterableFields).toEqual([]);
    await expect(list('Shrunk', { title: 'x' })).rejects.toMatchObject({
      conduitCode: 'LIST_FILTER_INVALID',
    });
  });

  it('filters by the fields of an extension until it is removed', async () => {
    const id = await create('Extended');
    await admin.setSchemaExtension(call({ schemaId: id, fields: { extra: 'String' } }));
    await patch(id, read(['extra']));
    expect((await listOf('Extended')).filterableFields).toEqual(['extra']);
    expect(await list('Extended', { extra: 'x' })).toMatchObject({ count: 0 });
    await admin.setSchemaExtension(call({ schemaId: id, fields: {} }));
    await expect(list('Extended', { extra: 'x' })).rejects.toMatchObject({
      conduitCode: 'LIST_FILTER_INVALID',
    });
  });

  it('exports the list, imports it for new schemas and warns about others', async () => {
    const exported = async (name: string) => {
      const { schemas } = (await admin.exportSchemas()) as any;
      return JSON.parse(JSON.stringify(schemas.find((s: any) => s.name === name)));
    };
    const id = await create('Exported', read(['title', 'views']));
    const schema = await exported('Exported');
    const importing = (...schemas: Indexable[]) => admin.importSchemas(call({ schemas }));

    const copy = { ...schema, name: 'Imported', collectionName: 'imported' };
    expect(await importing(copy)).toBe('Schemas imported successfully');
    expect((await listOf('Imported')).filterableFields).toEqual(['title', 'views']);

    await patch(id, read(['views', 'title']));
    expect(await importing(schema)).toBe('Schemas imported successfully');
    for (const other of [['title'], [], null]) {
      await patch(id, read(other));
      expect(await importing(schema)).toMatch(
        /Warning: The import has other filterable fields for 'Exported'/,
      );
      expect((await listOf('Exported')).filterableFields ?? null).toEqual(other);
    }
    await patch(id, read([]));
    const plain = await exported('Plain');
    expect(await importing({ ...schema, modelOptions: plain.modelOptions })).toMatch(
      /Warning.*'Exported'/,
    );

    // options are only needed for new schemas
    const { modelOptions: _, ...bare } = schema;
    expect(await importing(bare)).toBe('Schemas imported successfully');
    expect((await listOf('Exported')).filterableFields).toEqual([]);
    const unknown = { ...bare, name: 'Unknown', collectionName: 'unknown' };
    await expect(importing(bare, unknown)).rejects.toMatchObject(invalid(/'Unknown'/));
    expect(await stored('Unknown')).toBeFalsy();

    const bad = structuredClone(copy);
    bad.fields = Object.fromEntries([...Array(21)].map((_, i) => [`f${i}`, 'String']));
    bad.modelOptions.conduit.cms.crudOperations.read.filterableFields = Object.keys(
      bad.fields,
    );
    const first = { ...copy, name: 'First', collectionName: 'first' };
    const second = { ...bad, name: 'Second', collectionName: 'second' };
    await expect(importing(first, second)).rejects.toMatchObject(invalid(/at most 20/));
    expect(await stored('First')).toBeFalsy();
  });

  it('imports an export whose list has the field of an extension', async () => {
    const id = await create('Source');
    await admin.setSchemaExtension(call({ schemaId: id, fields: { extra: 'String' } }));
    await patch(id, read(['title', 'extra']));
    const { schemas } = JSON.parse(JSON.stringify(await admin.exportSchemas()));
    const source = schemas.find((s: any) => s.name === 'Source');
    const copy = { ...source, name: 'Target', collectionName: 'target' };
    expect(await admin.importSchemas(call({ schemas: [copy] }))).toMatch(
      /Warning: The filterable fields leave out 'extra' of 'Target'/,
    );
    expect((await listOf('Target')).filterableFields).toEqual(['title']);
    await expect(list('Target', { extra: 'x' })).rejects.toMatchObject({
      conduitCode: 'LIST_FILTER_INVALID',
    });
  });
});
