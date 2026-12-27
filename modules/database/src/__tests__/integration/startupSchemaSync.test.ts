// A schema that another replica stores while this one starts. Runs on the database that
// XR_DB_TYPE (mongodb | postgres | mariadb | mysql) and XR_DB_URI select: SQLite in memory
// has no replicas.
import type { ConduitSchema } from '@conduitplatform/grpc-sdk';
import {
  type AnyAdapter,
  createModuleDatabase,
  dbType,
  type ModuleDatabase,
  startModule,
} from './support/moduleDatabase.js';

const describeReplicas = dbType === 'sqlite' ? describe.skip : describe;

describeReplicas(`schemas stored during a start (${dbType})`, () => {
  let storage: ModuleDatabase;
  let peer: AnyAdapter;
  let schema: (name: string, fields: object) => ConduitSchema;

  beforeAll(async () => {
    const { ConduitSchema, TYPE } = await import('@conduitplatform/grpc-sdk');
    schema = (name, fields) =>
      new ConduitSchema(
        name,
        { _id: TYPE.ObjectId, ...fields, createdAt: TYPE.Date, updatedAt: TYPE.Date },
        { timestamps: true },
      );
    storage = await createModuleDatabase();
    peer = await storage.connect();
  });
  afterAll(() => storage?.drop());

  it('are known once the instance follows its peers', async () => {
    await startModule(peer, 'core', [
      schema('Account', { password: 'String' }),
      schema('Unchanged', { title: 'String' }),
      schema('Deleted', { title: 'String' }),
    ]);
    const starting = await storage.connect();
    await starting.recoverSchemasFromDatabase();
    // the newer version of a module registers through the peer, which announces it to
    // subscribers only
    await startModule(peer, 'core', [
      schema('Account', { password: 'String', changeRequired: 'Boolean' }),
      schema('Added', { title: 'String' }),
    ]);
    await peer.deleteSchema('Deleted', false, 'core');
    const unchanged = starting.models.Unchanged;

    await starting.applyMissedSchemas();

    const accounts = starting.models.Account as any;
    const { _id } = await accounts.create({ password: 'a', changeRequired: true });
    await accounts.findByIdAndUpdate(_id, { password: 'b', changeRequired: false });
    expect(await (peer.models.Account as any).findOne({ _id })).toMatchObject({
      password: 'b',
      changeRequired: false,
    });
    expect(starting.models.Added).toBeDefined();
    expect(starting.models.Deleted).toBeUndefined();
    expect(starting.models.Unchanged).toBe(unchanged);
  });
});
