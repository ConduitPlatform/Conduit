// Export of one environment and import into an empty one. Runs on SQLite by default;
// XR_DB_TYPE (mongodb | postgres | mariadb | mysql) and XR_DB_URI select another.
import type { ConduitSchema, Indexable } from '@conduitplatform/grpc-sdk';
import { omit, sortBy } from 'lodash-es';
import {
  type AnyAdapter,
  createModuleDatabase,
  dbType,
  type ModuleDatabase,
  startModule,
} from './support/moduleDatabase.js';

const isMongo = dbType === 'mongodb';
const itOnSql = isMongo ? it.skip : it;
// on MongoDB, finalizing pluralizes the name of the collection
const legacyName = 'legacy_news';
const imported = `imp_${legacyName}`;

type Environment = {
  storage: ModuleDatabase;
  adapter: AnyAdapter;
  admin: import('../../admin/schema.admin.js').SchemaAdmin;
  endpoints: import('../../admin/customEndpoints/customEndpoints.admin.js').CustomEndpointsAdmin;
};

describe(`schema export and import (${dbType})`, () => {
  let source: Environment;
  let target: Environment;
  let exported: Indexable;
  const environments: Environment[] = [];

  const call = (params: Indexable) => ({ request: { params } }) as any;
  const json = (value: unknown) => JSON.parse(JSON.stringify(value));
  const declared = (env: Environment, name: string): Promise<any> =>
    (env.adapter.models._DeclaredSchema as any).findOne({ name });
  const find = async (env: Environment, name: string, query: Indexable = {}) =>
    json(await (env.adapter.models[name] as any).findMany(query));

  /** A table that something else than Conduit made. */
  async function addLegacyTable({ adapter }: Environment) {
    const { mongoose, sequelize } = adapter as any;
    if (isMongo) {
      await mongoose.connection.db
        .collection(legacyName)
        .insertOne({ name: 'old', age: 41, price: 1.5 });
    } else {
      const uuid = dbType === 'postgres' ? 'UUID' : 'CHAR(36)';
      await sequelize.query(
        `CREATE TABLE ${legacyName} (_id ${uuid} PRIMARY KEY, name VARCHAR(100), age INTEGER,
         price NUMERIC(10,2), ${['createdAt', 'updatedAt']
           .map(c => `${sequelize.getQueryInterface().quoteIdentifier(c)} TIMESTAMP NULL`)
           .join(', ')})`,
      );
      await sequelize.query(
        `INSERT INTO ${legacyName} (_id, name, age, price)
         VALUES ('00000000-0000-4000-8000-000000000001', 'old', 41, 1.5)`,
      );
    }
    await adapter.retrieveForeignSchemas();
  }

  async function environment(): Promise<Environment> {
    const { SchemaAdmin } = await import('../../admin/schema.admin.js');
    const { CustomEndpointsAdmin } =
      await import('../../admin/customEndpoints/customEndpoints.admin.js');
    const { SchemaController } =
      await import('../../controllers/cms/schema.controller.js');
    const models = await import('../../models/index.js');
    const { ConduitSchema } = await import('@conduitplatform/grpc-sdk');
    const storage = await createModuleDatabase();
    const adapter = await storage.connect();
    for (const model of [models.CustomEndpoints, models.PendingSchemas]) {
      await adapter.registerSystemSchema(
        new ConduitSchema(
          model.name,
          structuredClone(model.fields),
          structuredClone(model.modelOptions),
        ) as ConduitSchema,
      );
    }
    // a module that runs in both environments
    const account = new ConduitSchema(
      'Account',
      { email: 'String' },
      {
        conduit: {
          cms: { enabled: false },
          permissions: { extendable: true },
        },
      },
    );
    await startModule(adapter, 'authentication', [account]);
    const grpcSdk = { isAvailable: () => true } as any;
    const endpoints = { refreshEndpoints: () => {} } as any;
    const env = {
      storage,
      adapter,
      admin: new SchemaAdmin(
        grpcSdk,
        adapter,
        new SchemaController(grpcSdk, adapter),
        endpoints,
      ),
      endpoints: new CustomEndpointsAdmin(grpcSdk, adapter, endpoints),
    };
    environments.push(env);
    return env;
  }

  /** What an export says, without what differs between environments. */
  async function contents({ admin, endpoints }: Environment) {
    const { schemas, extensions } = json(await admin.exportSchemas());
    const { endpoints: custom } = json(await endpoints.exportCustomEndpoints());
    return {
      schemas: sortBy(
        schemas.map((s: Indexable) => omit(s, '_id')),
        'name',
      ),
      extensions: sortBy(
        extensions.map((e: Indexable) => [e.schemaName, e.extension.fields]),
        '0',
      ),
      endpoints: sortBy(custom, 'name'),
    };
  }

  const importInto = async (env: Environment, data: Indexable) => {
    const result = (await env.admin.importSchemas(call(json(data)))) as string;
    if (data.endpoints) {
      await env.endpoints.importCustomEndpoints(
        call({ endpoints: json(data.endpoints) }),
      );
    }
    return result;
  };

  beforeAll(async () => {
    source = await environment();
    const { admin } = source;
    const create = (name: string, fields: Indexable) =>
      admin.createSchema(call({ name, fields })) as Promise<any>;
    const extend = async (name: string, fields: Indexable) => {
      const { _id } = await declared(source, name);
      await admin.setSchemaExtension(call({ schemaId: _id.toString(), fields }));
    };
    const country = await create('Country', { name: 'String' });
    await create('City', {
      name: 'String',
      country: { type: 'Relation', model: 'Country' },
    });
    await create('Closed', { name: 'String' });
    await create('Plain', { name: 'String' });
    await extend('City', { zone: 'String' });
    await extend('Country', { code: 'String' });
    await extend('Closed', { note: 'String' });
    await extend('Account', { nickname: 'String' });
    await admin.toggleSchema(call({ id: country._id.toString() }));
    // the extension stays after the schema stops to accept them
    const closed = await declared(source, 'Closed');
    await admin.patchSchema(
      call({
        id: closed._id.toString(),
        conduitOptions: { permissions: { extendable: false } },
      }),
    );

    await addLegacyTable(source);
    await admin.introspectDatabase();
    const { schemas: pending } = (await admin.getPendingSchemas(call({}))) as any;
    await admin.finalizeSchemas(
      call({ schemas: json(pending.filter((s: Indexable) => s.name === legacyName)) }),
    );

    await source.endpoints.importCustomEndpoints(
      call({
        endpoints: [
          {
            name: 'cityByZone',
            operation: 0,
            selectedSchemaName: 'City',
            returns: 'City',
            authentication: true,
            inputs: [{ name: 'zone', type: 'String', location: 1 }],
            query: {
              AND: [
                {
                  schemaField: 'zone',
                  operation: 0,
                  comparisonField: { type: 'Input', value: 'zone' },
                },
              ],
            },
          },
        ],
      }),
    );
    const { schemas, extensions } = json(await admin.exportSchemas());
    const { endpoints } = json(await source.endpoints.exportCustomEndpoints());
    exported = { schemas, extensions, endpoints };
  });

  afterAll(async () => {
    for (const { storage } of environments) await storage.drop();
  });

  it('exports what the database module owns, with CMS on or off', () => {
    expect(exported.schemas.map((s: Indexable) => s.name).sort()).toEqual([
      'City',
      'Closed',
      'Country',
      'Plain',
      imported,
    ]);
    expect(exported.extensions.map((e: Indexable) => e.schemaName).sort()).toEqual([
      'Account',
      'City',
      'Closed',
      'Country',
    ]);
  });

  it('imports into an empty environment with the same result', async () => {
    target = await environment();
    await addLegacyTable(target);
    const result = await importInto(target, exported);
    expect(result).toBe('Schemas imported successfully');
    expect(await contents(target)).toEqual(await contents(source));
    expect((await declared(target, 'Country')).modelOptions.conduit.cms.enabled).toBe(
      false,
    );

    const country: any = await target.adapter.models.Country.create({
      name: 'Greece',
      code: 'GR',
    } as any);
    await target.adapter.models.City.create({
      name: 'Athens',
      zone: 'a',
      country: country._id.toString(),
    } as any);
    expect(await find(target, 'City', { zone: 'a' })).toEqual([
      expect.objectContaining({ name: 'Athens', zone: 'a' }),
    ]);
    await target.adapter.models.Closed.create({ note: 'kept' } as any);
    expect(await find(target, 'Closed', { note: 'kept' })).toHaveLength(1);

    const endpoint = json(
      await (target.adapter.models.CustomEndpoints as any).findOne({
        name: 'cityByZone',
      }),
    );
    expect(endpoint.selectedSchema.toString()).toBe(
      (await declared(target, 'City'))._id.toString(),
    );
  });

  it('reads the table of an introspected schema, and keeps other names', async () => {
    for (const env of [source, target]) {
      expect((await declared(env, imported)).collectionName).toBe(legacyName);
      expect((await declared(env, 'City')).collectionName).toMatch(/^cnd_(City|cities)$/);
      expect(await find(env, imported)).toEqual([
        expect.objectContaining({ name: 'old' }),
      ]);
      if (isMongo) continue;
      const tables = (env.adapter as any).sequelize.getQueryInterface();
      expect(await tables.tableExists(`cnd_${legacyName}`)).toBe(false);
    }
  });

  it('accepts the export again, and a field of an introspected schema back', async () => {
    await importInto(target, exported);
    const legacy = exported.schemas.find((s: Indexable) => s.name === imported);
    const without = { ...legacy, fields: omit(legacy.fields, ['age', 'price']) };
    const result = await importInto(target, { schemas: [without] });
    expect(result).toContain("no longer has the fields 'age', 'price'");
    expect(result).not.toContain('PUT /database/schemas');
    expect(await importInto(target, { schemas: [legacy] })).toBe(
      'Schemas imported successfully',
    );
    await expect(
      importInto(target, {
        schemas: [{ ...legacy, fields: { ...legacy.fields, age: 'String' } }],
      }),
    ).rejects.toThrow("The type of field 'age' cannot be changed");
  });

  itOnSql('does not change the table of an introspected schema', async () => {
    const legacy = exported.schemas.find((s: Indexable) => s.name === imported);
    const result = await importInto(target, {
      schemas: [{ ...legacy, fields: { ...legacy.fields, extra: 'String' } }],
    });
    expect(result).toContain(`has no columns 'extra'`);
    const tables = (target.adapter as any).sequelize.getQueryInterface();
    expect(Object.keys(await tables.describeTable(legacyName))).not.toContain('extra');
  });

  it('warns when the table of an introspected schema does not exist', async () => {
    const env = await environment();
    const result = await importInto(env, exported);
    expect(result).toContain(`'${legacyName}' of '${imported}' does not exist`);
    expect((await declared(env, imported)).collectionName).toBe(legacyName);
    expect(await env.adapter.tableExists(legacyName)).toBe(false);
    expect(await env.adapter.tableExists(`cnd_${legacyName}`)).toBe(false);
  });

  itOnSql('refuses a list relation to a table that does not exist', async () => {
    const env = await environment();
    const legacy = exported.schemas.find((s: Indexable) => s.name === imported);
    const linking = {
      name: 'Linking',
      fields: { refs: [{ type: 'Relation', model: imported }] },
      modelOptions: { conduit: { cms: { enabled: true }, permissions: {} } },
      collectionName: 'cnd_Linking',
    };
    await expect(importInto(env, { schemas: [linking, legacy] })).rejects.toThrow(
      `Field 'refs' needs the table '${legacyName}'`,
    );
    expect(await declared(env, imported)).toBeFalsy();
  });

  it('accepts an older export', async () => {
    const env = await environment();
    // only schemas with CMS on, and extensions with the id of their schema
    const names = ['Plain', 'Closed'];
    await importInto(env, {
      schemas: exported.schemas.filter((s: Indexable) => names.includes(s.name)),
      extensions: [{ _id: 'other', schemaName: 'Plain', extension: { fields: {} } }],
    });
    expect((await declared(env, 'Plain')).collectionName).toBe(
      (await declared(source, 'Plain')).collectionName,
    );
  });
});
