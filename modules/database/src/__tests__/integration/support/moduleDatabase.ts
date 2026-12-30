// Runs the models and handlers of another module on a real database adapter, through the
// database client the module uses and without the gRPC transport.
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConduitSchema, Indexable } from '@conduitplatform/grpc-sdk';

export const dbType = process.env.XR_DB_TYPE ?? 'sqlite';
const dbUri = process.env.XR_DB_URI;

export type AnyAdapter =
  import('../../../adapters/DatabaseAdapter.js').DatabaseAdapter<any>;

export interface ModuleDatabase {
  /** Another call stands for another database replica. */
  connect(): Promise<AnyAdapter>;
  /** Disconnects every adapter and drops the database. */
  drop(): Promise<void>;
}

/** Registers what a module defines, as a start of that module does. */
export async function startModule(
  adapter: AnyAdapter,
  ownerModule: string,
  models: ConduitSchema[],
) {
  await Promise.all(
    models.map(model =>
      adapter.createSchemaFromAdapter(copySchema(model, ownerModule), false, true),
    ),
  );
  if (dbType === 'mongodb') return;
  for (const { name } of models) await adapter.migrateSchema(name);
}

let ConduitSchemaClass: typeof ConduitSchema;

// adapters change the schemas they register
function copySchema(schema: ConduitSchema, ownerModule = schema.ownerModule) {
  const copy = new ConduitSchemaClass(
    schema.name,
    structuredClone(schema.fields),
    structuredClone(schema.modelOptions),
    schema.collectionName,
  );
  copy.ownerModule = ownerModule;
  return copy;
}

async function newAdapter(uri: string): Promise<AnyAdapter> {
  if (dbType === 'mongodb') {
    const { MongooseAdapter } =
      await import('../../../adapters/mongoose-adapter/index.js');
    return new MongooseAdapter(uri);
  }
  if (dbType === 'postgres') {
    const { PostgresAdapter } =
      await import('../../../adapters/sequelize-adapter/postgres-adapter/index.js');
    return new PostgresAdapter(uri);
  }
  const { SQLAdapter } =
    await import('../../../adapters/sequelize-adapter/sql-adapter/index.js');
  return new SQLAdapter(uri);
}

/** A database of its own: modules use fixed table names, and test files run in parallel. */
export async function createModuleDatabase(): Promise<ModuleDatabase> {
  ({ ConduitSchema: ConduitSchemaClass } = await import('@conduitplatform/grpc-sdk'));
  const name = `module_${randomUUID().slice(0, 8)}`;
  const adapters: AnyAdapter[] = [];
  let uri = dbUri ?? '';
  let directory: string | undefined;
  let onServer: ((sql: string) => Promise<unknown>) | undefined;
  if (dbType !== 'sqlite') {
    const url = new URL(uri);
    url.pathname = `/${name}`;
    uri = url.toString();
  } else if (!uri) {
    // Not in memory: there every call shares one connection, and the rollback of one
    // undoes what others wrote meanwhile. No other database does that.
    directory = await mkdtemp(join(tmpdir(), 'conduit-module-'));
    uri = `sqlite:${join(directory, 'test.sqlite')}`;
  }
  if (dbType !== 'sqlite' && dbType !== 'mongodb') {
    const { Sequelize } = await import('sequelize');
    onServer = async sql => {
      const server = new Sequelize(dbUri!, { logging: false });
      await server.query(sql).finally(() => server.close());
    };
    await onServer(`CREATE DATABASE ${name}`);
  }
  return {
    async connect() {
      const systemModels = await import('../../../models/index.js');
      const adapter = await newAdapter(uri);
      await adapter.init({
        bus: { publish: () => {}, subscribe: () => {} },
        state: { tryAcquireLock: async () => ({}), releaseLock: async () => {} },
        isAvailable: () => true,
      } as any);
      for (const model of [
        systemModels.DeclaredSchema,
        systemModels.MigratedSchemas,
        systemModels.Views,
      ]) {
        await adapter.registerSystemSchema(copySchema(model));
      }
      adapters.push(adapter);
      return adapter;
    },
    async drop() {
      if (dbType === 'mongodb') {
        await (adapters[0] as any)?.mongoose.connection.dropDatabase();
      }
      for (const adapter of adapters as any[]) {
        await adapter.mongoose?.disconnect();
        await adapter.sequelize?.close();
      }
      await onServer?.(`DROP DATABASE ${name}`);
      if (directory) await rm(directory, { recursive: true, force: true });
    },
  };
}

/** The database client of the SDK, answered by the adapter instead of the gRPC server. */
export async function databaseClient(adapter: AnyAdapter) {
  const { DatabaseProvider } = await import('@conduitplatform/grpc-sdk');
  const model = (request: Indexable) => adapter.models[request.schemaName] as any;
  const byQuery =
    (method: string) =>
    ({ schemaName, query, ...options }: Indexable) =>
      model({ schemaName })[method](query, options);
  const calls: Record<string, (request: Indexable) => Promise<unknown>> = {
    updateOne: r => model(r).updateOne(r.filterQuery, r.query, { populate: r.populate }),
    updateMany: r =>
      model(r).updateMany(r.filterQuery, r.query, { populate: r.populate }),
    findByIdAndUpdate: r =>
      model(r).findByIdAndUpdate(r.id, r.query, { populate: r.populate }),
  };
  for (const method of [
    ...['findOne', 'findMany', 'countDocuments'],
    ...['create', 'createMany', 'deleteOne', 'deleteMany'],
  ]) {
    calls[method] = byQuery(method);
  }
  const client = Object.fromEntries(
    Object.entries(calls).map(([method, call]) => [
      method,
      async (request: Indexable) => ({
        result: JSON.stringify((await call(request)) ?? null),
      }),
    ]),
  );
  Object.assign(client, {
    getDatabaseType: async () => ({ result: adapter.getDatabaseType() }),
    getSchema: async ({ schemaName }: Indexable) => {
      const schema = adapter.getSchema(schemaName) as any;
      const { name, collectionName, compiledFields, modelOptions } = schema;
      return {
        ...{ name, collectionName },
        fields: JSON.stringify(compiledFields),
        modelOptions: JSON.stringify(modelOptions),
      };
    },
    createView: ({ schemaName, ...view }: Indexable) =>
      adapter.createViewFromAdapter({ modelName: schemaName, ...view } as any),
  });
  const database = Object.create(DatabaseProvider.prototype, {
    client: { value: client },
  }) as InstanceType<typeof DatabaseProvider>;
  // the work runs without a transaction, as on a database that has none
  database.withOptionalTransaction = work => work(database);
  return database;
}
