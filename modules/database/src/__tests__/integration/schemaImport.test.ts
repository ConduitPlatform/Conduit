// Import of schemas and custom endpoints into a running database. Runs on SQLite by default;
// XR_DB_TYPE (mongodb | postgres | mariadb | mysql) and XR_DB_URI select another.
import { jest } from '@jest/globals';
import type { ConduitSchema, Indexable } from '@conduitplatform/grpc-sdk';
import {
  type AnyAdapter,
  createModuleDatabase,
  dbType,
  type ModuleDatabase,
} from './support/moduleDatabase.js';

// MongoDB does not wait for related schemas and has no columns
const itOnSql = dbType === 'mongodb' ? it.skip : it;

describe(`schema import (${dbType})`, () => {
  let emptyImportReport: typeof import('../../admin/schema.admin.js').emptyImportReport;
  let storage: ModuleDatabase;
  let adapter: AnyAdapter;
  let admin: import('../../admin/schema.admin.js').SchemaAdmin;
  let endpointAdmin: import('../../admin/customEndpoints/customEndpoints.admin.js').CustomEndpointsAdmin;
  let database: any;
  const listeners: Record<string, ((message: string) => void)[]> = {};
  const bus = {
    publish: (channel: string, message: string) =>
      listeners[channel]?.forEach(listener => listener(message)),
    subscribe: (channel: string, listener: (message: string) => void) =>
      (listeners[channel] ??= []).push(listener),
  };
  // the routers of two replicas
  const routes: Indexable[][] = [[], []];

  const call = (params: Indexable) => ({ request: { params } }) as any;
  const options = (cms: Indexable = {}) => ({
    timestamps: true,
    conduit: {
      cms: { enabled: true, ...cms },
      permissions: {
        extendable: true,
        canCreate: true,
        canModify: 'Everything',
        canDelete: true,
      },
    },
  });
  const schema = (name: string, fields: Indexable, modelOptions = options()) => ({
    name,
    fields,
    modelOptions: structuredClone(modelOptions),
    collectionName: `cnd_${name}`,
  });
  const relation = (model: string) => ({ type: 'Relation', model });
  const importSchemas = (schemas: Indexable[], extensions?: Indexable[]) =>
    admin.importSchemas(call({ schemas, extensions })) as Promise<any>;
  const declared = (name: string): Promise<any> =>
    (adapter.models._DeclaredSchema as any).findOne({ name });
  const columns = async (name: string) =>
    Object.keys(
      await (adapter as any).sequelize
        .getQueryInterface()
        .describeTable(adapter.models[name].originalSchema.collectionName),
    );
  const rows = async (name: string): Promise<any[]> => {
    const sequelize = (adapter as any).sequelize;
    const table = sequelize
      .getQueryInterface()
      .quoteIdentifier(adapter.models[name].originalSchema.collectionName);
    return (await sequelize.query(`SELECT * FROM ${table}`))[0];
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 300));

  beforeAll(async () => {
    const schemaAdmin = await import('../../admin/schema.admin.js');
    const { SchemaAdmin } = schemaAdmin;
    emptyImportReport = schemaAdmin.emptyImportReport;
    const { CustomEndpointsAdmin } =
      await import('../../admin/customEndpoints/customEndpoints.admin.js');
    const { SchemaController } =
      await import('../../controllers/cms/schema.controller.js');
    const { CustomEndpoints } = await import('../../models/index.js');
    const { ConduitSchema } = await import('@conduitplatform/grpc-sdk');
    storage = await createModuleDatabase();
    adapter = await storage.connect();
    await adapter.registerSystemSchema(
      new ConduitSchema(
        CustomEndpoints.name,
        structuredClone(CustomEndpoints.fields),
        structuredClone(CustomEndpoints.modelOptions),
      ) as ConduitSchema,
    );
    const grpcSdk = { isAvailable: () => true, bus } as any;
    const controllers = routes.map(replica => {
      const controller = new SchemaController(grpcSdk, adapter);
      controller.setRouter({
        addRoutes: (added: Indexable[]) => replica.splice(0, replica.length, ...added),
        requestRefresh: () => {},
      } as any);
      return controller;
    });
    const endpoints = { refreshEndpoints: () => {} } as any;
    admin = new SchemaAdmin(grpcSdk, adapter, controllers[0], endpoints);
    endpointAdmin = new CustomEndpointsAdmin(grpcSdk, adapter, endpoints);
    database = {
      grpcSdk,
      _activeAdapter: adapter,
      schemaController: controllers[0],
      customEndpointController: endpoints,
    };
  });
  afterAll(() => storage?.drop());

  it('creates new schemas after those that they have a relation to', async () => {
    await importSchemas([
      schema('Book', { author: relation('Writer'), title: 'String' }),
      schema('Writer', { country: relation('Country') }),
      schema('Country', { name: 'String' }),
    ]);
    expect(Object.keys(adapter.models)).toEqual(
      expect.arrayContaining(['Book', 'Writer', 'Country']),
    );
  });

  it('keeps a schema that has a relation to itself working', async () => {
    const fields = () => ({
      parent: relation('Node'),
      children: [relation('Node')],
      name: 'String',
    });
    await importSchemas([schema('Node', fields())]);
    await importSchemas([schema('Node', fields())]);
    await admin.createSchema(
      call({ name: 'Tree', fields: { parent: relation('Tree') } }),
    );
    expect(await declared('Tree')).toBeTruthy();
  });

  itOnSql('refuses a relation to a schema that does not exist', async () => {
    await expect(
      importSchemas([
        schema('Fine', { name: 'String' }),
        schema('Broken', { other: relation('Nowhere') }),
      ]),
    ).rejects.toThrow("Schema 'Broken' has a relation to 'Nowhere'");
    await expect(
      admin.createSchema(call({ name: 'Lonely', fields: { a: [relation('Nowhere')] } })),
    ).rejects.toThrow("has a relation to 'Nowhere', which does not exist");
    await expect(
      importSchemas(
        [],
        [{ schemaName: 'Country', extension: { fields: { x: relation('Nowhere') } } }],
      ),
    ).rejects.toThrow("has a relation to 'Nowhere'");
    for (const name of ['Fine', 'Broken', 'Lonely']) {
      expect(await declared(name)).toBeFalsy();
    }
  });

  itOnSql('refuses new schemas that refer to each other', async () => {
    await expect(
      importSchemas([
        schema('Egg', { from: relation('Hen') }),
        schema('Hen', { from: relation('Egg') }),
      ]),
    ).rejects.toThrow("refer to each other: 'Egg' -> 'Hen' -> 'Egg'");
    expect(await declared('Egg')).toBeFalsy();
  });

  it('registers the routes of a schema that is switched on, on every replica', async () => {
    await importSchemas([schema('Toggled', { name: 'String' })]);
    const { _id } = await declared('Toggled');
    const served = async () => {
      await settle();
      return routes.map(replica =>
        replica.some(({ input }) => input.path === '/Toggled'),
      );
    };
    await admin.toggleSchema(call({ id: _id.toString() }));
    expect(await served()).toEqual([false, false]);
    await admin.toggleSchema(call({ id: _id.toString() }));
    expect(await served()).toEqual([true, true]);
    await admin.toggleSchemas(call({ ids: [_id.toString()], enabled: false }));
    expect(await served()).toEqual([false, false]);
    await admin.toggleSchemas(call({ ids: [_id.toString()], enabled: true }));
    expect(await served()).toEqual([true, true]);
    const { modelOptions } = await declared('Toggled');
    expect(modelOptions.conduit.permissions.canDelete).toBe(true);
  });

  it('keeps the data of the fields that the import does not have', async () => {
    const fields = {
      title: 'String',
      body: { type: 'String', required: true },
      meta: { views: 'Number', note: 'String' },
    };
    await importSchemas([schema('Post', fields)]);
    await adapter.models.Post.create({
      title: 'first',
      body: 'kept',
      meta: { views: 3, note: 'also kept' },
    } as any);

    const result = await importSchemas([
      schema('Post', {
        title: { type: 'String' },
        meta: { views: { type: 'Number' } },
        extra: 'Boolean',
      }),
    ]);
    expect(result).toContain("'Post' no longer has the fields 'body', 'meta.note'");
    // the removed field was required: documents can still be added, except on SQLite
    if (dbType === 'sqlite') expect(result).toContain("without 'body' are refused");
    else await adapter.models.Post.create({ title: 'second' } as any);
    if (dbType === 'mongodb') return;
    expect(await columns('Post')).toEqual(
      expect.arrayContaining(['body', 'meta_note', 'extra']),
    );
    expect(await rows('Post')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ body: 'kept', meta_note: 'also kept' }),
      ]),
    );
  });

  it.each([
    ['shorthand', 'Number'],
    ['object', { type: 'Number' }],
    ['list', ['String']],
    ['SQL type', { type: 'String', sqlType: 'CHAR' }],
  ])('refuses a type change in the %s form', async (_, title) => {
    await expect(
      importSchemas([schema('Unrelated', { name: 'String' }), schema('Post', { title })]),
    ).rejects.toThrow("The type of field 'title' cannot be changed");
    expect(await declared('Unrelated')).toBeFalsy();
  });

  itOnSql('refuses another type for a field whose column was kept', async () => {
    await expect(
      importSchemas([schema('Post', { title: 'String', body: 'Number' })]),
    ).rejects.toThrow("The type of field 'body' cannot be changed");
    await importSchemas([schema('Post', { title: 'String', body: 'String' })]);
    const kept = await rows('Post');
    expect(kept.map(row => row.body)).toContain('kept');
  });

  itOnSql('drops the column of a field that is removed by an edit', async () => {
    const { _id } = await declared('Post');
    await admin.putSchema(call({ id: _id.toString(), fields: { title: 'String' } }));
    expect(await columns('Post')).not.toContain('body');
  });

  it('keeps the data and the types of the fields of an extension', async () => {
    const extension = (fields: Indexable) => [
      { schemaName: 'Country', extension: { fields } },
    ];
    await importSchemas([], extension({ code: 'String', area: 'Number' }));
    await expect(
      importSchemas([], extension({ code: 'Number', area: 'Number' })),
    ).rejects.toThrow("The type of field 'code' cannot be changed");
    const result = await importSchemas([], extension({ code: 'String' }));
    expect(result).toContain("'Country' no longer has the fields 'area'");
    if (dbType !== 'mongodb') expect(await columns('Country')).toContain('area');
  });

  it('keeps the kept columns when only the options are edited', async () => {
    await importSchemas([schema('Patched', { a: 'String', b: 'String' })]);
    await adapter.models.Patched.create({ a: 'x', b: 'keep' } as any);
    await importSchemas([schema('Patched', { a: 'String' })]);
    const { _id } = await declared('Patched');
    await admin.patchSchema(
      call({
        id: _id.toString(),
        conduitOptions: { cms: { crudOperations: { read: { authenticated: true } } } },
      }),
    );
    if (dbType === 'mongodb') return;
    expect(await rows('Patched')).toEqual([expect.objectContaining({ b: 'keep' })]);
  });

  itOnSql.each([
    [
      'nested',
      { meta: { n: 'Number', v: 'String' } },
      { meta: { n: 'Number' } },
      { meta: { n: 'Number', v: 'Date' } },
    ],
    ['object', { size: { w: 'String' } }, {}, { size: { w: 'Number' } }],
    ['relation column', { r: relation('Country') }, {}, { rId: 'Number' }],
    ['list', { l: ['String'] }, {}, { l: ['Number'] }],
  ])(
    'refuses to take over a kept %s column of another type',
    async (label, first, without, next) => {
      const name = `Kept_${label.replace(' ', '_')}`;
      await importSchemas([schema(name, { id2: 'String', ...first })]);
      await importSchemas([schema(name, { id2: 'String', ...without })]);
      // only PostgreSQL has typed lists
      if (label === 'list' && dbType !== 'postgres') return;
      await expect(
        importSchemas([schema(name, { id2: 'String', ...next })]),
      ).rejects.toThrow('cannot be changed');
      // as it was, the column can be used again
      await importSchemas([schema(name, { id2: 'String', ...first })]);
    },
  );

  itOnSql('takes back a field that is declared as it was', async () => {
    const fields = { a: 'String', n: 'Number' };
    await importSchemas([schema('Retyped', fields)]);
    // a column of another type than Conduit would make
    const sequelize = (adapter as any).sequelize;
    const table = sequelize.getQueryInterface().quoteIdentifier('cnd_Retyped');
    await sequelize.query(`ALTER TABLE ${table} DROP COLUMN n`);
    await sequelize.query(`ALTER TABLE ${table} ADD COLUMN n INTEGER`);
    await importSchemas([schema('Retyped', { a: 'String' })]);
    await expect(
      importSchemas([schema('Retyped', { ...fields, n: 'Boolean' })]),
    ).rejects.toThrow('cannot be changed');
    await importSchemas([schema('Retyped', fields)]);
  });

  itOnSql('checks the columns of a table that a deleted schema left', async () => {
    const fields = () => ({ v: 'String', flag: 'Boolean', tags: ['String'] });
    await importSchemas([schema('Gone', fields())]);
    const { _id } = await declared('Gone');
    await admin.deleteSchema(call({ id: _id.toString(), deleteData: false }));
    await expect(
      importSchemas([schema('Gone', { ...fields(), v: 'Number' })]),
    ).rejects.toThrow("The type of 'v' cannot be changed");
    expect(await declared('Gone')).toBeFalsy();
    await importSchemas([schema('Gone', fields())]);
  });

  it('refuses another related schema for a relation', async () => {
    const fields = (model: string) => ({
      one: relation(model),
      many: [relation(model)],
      nested: { one: relation(model) },
    });
    await importSchemas([schema('Linking', fields('Country'))]);
    for (const [field, value] of Object.entries(fields('Writer'))) {
      await expect(
        importSchemas([schema('Linking', { ...fields('Country'), [field]: value })]),
      ).rejects.toThrow('cannot be changed');
    }
    // a field that was left out is only followed where its column is kept
    if (dbType === 'mongodb') return;
    await importSchemas([schema('Linking', {})]);
    await expect(
      importSchemas([schema('Linking', { one: relation('Writer') })]),
    ).rejects.toThrow("The related schema of field 'one' cannot be changed");
  });

  it('does not report changes of a schema that was not imported', async () => {
    await importSchemas([schema('Kept1', { a: 'String', b: 'String' })]);
    await importSchemas([schema('Kept2', { a: 'String' })]);
    const report = emptyImportReport();
    await expect(
      admin.applyImport(
        [schema('Kept1', { a: 'String' }), schema('Kept2', { a: 'Number' })] as any,
        [],
        report,
      ),
    ).rejects.toThrow('cannot be changed');
    expect(report.schemas).toEqual({ created: 0, updated: 0, warnings: [] });
  });

  it('accepts edits of types in shorthand, which an import refuses', async () => {
    await importSchemas([schema('Edited', { n: 'Number' })]);
    await adapter.models.Edited.create({ n: 5 } as any);
    await adapter.setSchemaExtension('Edited', 'chat', { x: 'Number' });
    await adapter.setSchemaExtension('Edited', 'chat', { x: 'String' });
    const { _id } = await declared('Edited');
    await admin.putSchema(call({ id: _id.toString(), fields: { n: 'String' } }));
    expect(JSON.stringify((await declared('Edited')).fields.n)).toContain('String');
    if (dbType !== 'postgres') return;
    expect(await rows('Edited')).toEqual([expect.objectContaining({ n: '5' })]);
  });

  it('reports the options of existing schemas that are not changed', async () => {
    await importSchemas([schema('Opts', { name: 'String' })]);
    const changed = options({ crudOperations: { read: { authenticated: true } } });
    changed.conduit.permissions.canDelete = false;
    const result = await importSchemas([schema('Opts', { name: 'String' }, changed)]);
    expect(result).toContain("'Opts' (conduit.cms.crudOperations.read.authenticated");
    expect(result).toContain('conduit.permissions.canDelete');
    const { modelOptions } = await declared('Opts');
    expect(modelOptions.conduit.permissions.canDelete).toBe(true);
    expect(await importSchemas([schema('Opts', { name: 'String' })])).not.toContain(
      'Warning',
    );
  });

  it.each(['noSync', 'imported'])(
    'refuses a new schema with %s and no collection name',
    async flag => {
      const flagged = options() as Indexable;
      flagged.conduit[flag] = true;
      const { collectionName: _, ...unnamed } = schema(
        'Unnamed',
        { a: 'String' },
        flagged as any,
      );
      await expect(
        importSchemas([schema('Named', { a: 'String' }), unnamed]),
      ).rejects.toThrow("Cannot import 'Unnamed'. A new introspected schema needs");
      expect(await declared('Named')).toBeFalsy();
      expect(await declared('Unnamed')).toBeFalsy();
    },
  );

  it("treats a schema with only 'imported' as one that Conduit writes", async () => {
    const flagged = options() as Indexable;
    flagged.conduit.imported = true;
    const flag = (fields: Indexable) => ({
      ...schema('FlagOnly', fields, flagged as any),
      collectionName: 'flagonly',
    });
    expect(await importSchemas([flag({ a: 'String', n: 'Number' })])).toBe(
      'Schemas imported successfully',
    );
    expect((await declared('FlagOnly')).collectionName).toBe('flagonly');
    // MongoDB creates a collection with its first document
    if (dbType === 'mongodb') return;
    expect(await adapter.tableExists('flagonly')).toBe(true);
    // a list relation can refer to its table
    await importSchemas([schema('ToFlagOnly', { refs: [relation('FlagOnly')] })]);
    await importSchemas([flag({ a: 'String' })]);
    await expect(importSchemas([flag({ a: 'String', n: 'Boolean' })])).rejects.toThrow(
      'cannot be changed',
    );
  });

  it('refuses on MongoDB the fields that SQL introspection makes', async () => {
    const introspected = options() as Indexable;
    introspected.conduit.noSync = true;
    const legacy = {
      ...schema(
        'FromSql',
        { label: { type: 'String', required: true, allowNull: false } },
        introspected as any,
      ),
      collectionName: 'from_sql',
    };
    const imported = importSchemas([schema('Before', { a: 'String' }), legacy]);
    if (dbType !== 'mongodb') {
      await imported;
      return;
    }
    await expect(imported).rejects.toThrow("Cannot import 'FromSql'. Field 'label'");
    expect(await declared('Before')).toBeFalsy();
  });

  it('requires authentication for imported endpoints of authorized schemas', async () => {
    const authorized = options() as Indexable;
    // not served: it has no CRUD settings
    authorized.conduit.cms.enabled = false;
    authorized.conduit.authorization = { enabled: true };
    const { ConduitSchema } = await import('@conduitplatform/grpc-sdk');
    const secret = new ConduitSchema('Secret', { name: 'String' }, authorized);
    secret.ownerModule = 'database';
    await adapter.createSchemaFromAdapter(secret);
    await expect(
      endpointAdmin.importCustomEndpoints(
        call({
          endpoints: [
            {
              name: 'open',
              operation: 0,
              selectedSchemaName: 'Secret',
              authentication: false,
              inputs: [],
              query: { AND: [] },
            },
          ],
        }),
      ),
    ).rejects.toThrow(/authentication/i);
  });

  it('returns the counts and warnings of a resource import', async () => {
    const refresh = jest.spyOn(database.customEndpointController, 'refreshEndpoints');
    const { default: DatabaseModule } = await import('../../Database.js');
    const importResources = (data: Indexable) =>
      (DatabaseModule.prototype as any).importResources.call(database, data);
    const endpoint = (name: string, selectedSchemaName: string) => ({
      name,
      operation: 0,
      selectedSchemaName,
      returns: selectedSchemaName,
      authentication: true,
      inputs: [],
      query: { AND: [] },
    });
    await importSchemas([schema('Counted', { a: 'String', b: 'String' })]);
    const result = await importResources({
      schemas: [
        schema('Counted', { a: 'String' }),
        schema('CountedToo', { a: 'String' }),
      ],
      customEndpoints: [endpoint('counted', 'Counted'), endpoint('broken', 'Missing')],
    });
    expect(result.schemas).toMatchObject({ created: 1, updated: 1, failed: 0 });
    expect(result.schemas.warnings).toEqual([expect.stringContaining("'b'")]);
    expect(result.customEndpoints).toMatchObject({ created: 1, updated: 0, failed: 1 });

    refresh.mockClear();
    await importResources({
      customEndpoints: [endpoint('counted', 'Counted'), endpoint('again', 'Counted')],
    });
    expect(refresh).toHaveBeenCalledTimes(1);

    const failed = await importResources({
      schemas: [schema('Counted', { a: 'Number' })],
      customEndpoints: [endpoint('counted', 'Counted')],
    });
    expect(failed.schemas).toMatchObject({ created: 0, updated: 0, failed: 1 });
    expect(failed.customEndpoints).toMatchObject({ created: 0, updated: 1 });
  });
});
