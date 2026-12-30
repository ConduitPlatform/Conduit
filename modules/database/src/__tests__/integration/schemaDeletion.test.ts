// Deleting schemas that have views. Runs on SQLite by default; XR_DB_TYPE
// (mongodb | postgres | mariadb | mysql) and XR_DB_URI select another.
import type { Indexable } from '@conduitplatform/grpc-sdk';
import {
  type AnyAdapter,
  createModuleDatabase,
  dbType,
  type ModuleDatabase,
} from './support/moduleDatabase.js';

describe(`schema deletion (${dbType})`, () => {
  let storage: ModuleDatabase;
  let adapter: AnyAdapter;

  beforeAll(async () => {
    storage = await createModuleDatabase();
    adapter = await storage.connect();
  });

  afterAll(() => storage?.drop());

  async function defineWithView(name: string) {
    const { ConduitSchema } = await import('@conduitplatform/grpc-sdk');
    const fields = { name: 'String' } as Indexable;
    const schema = new ConduitSchema(name, fields, { timestamps: true, conduit: {} });
    schema.ownerModule = 'deletion';
    const model = await adapter.createSchemaFromAdapter(schema);
    const quote = dbType === 'postgres' ? '"' : '`';
    const table = `${quote}${model.originalSchema.collectionName}${quote}`;
    await adapter.createView(name, `view_${name}`, [], {
      mongoQuery: [{ $match: { name: 'a' } }],
      sqlQuery: `SELECT * FROM ${table} WHERE name = 'a'`,
    });
  }
  const storedViews = () => adapter.models.Views.countDocuments({});

  it.each([true, false])('deletes the views of a schema (data: %s)', async data => {
    await defineWithView(`Doc${data}`);
    expect(await storedViews()).toBe(1);
    await adapter.deleteSchema(`Doc${data}`, data, 'deletion');
    expect(await storedViews()).toBe(0);
    expect(adapter.views).toEqual({});
  });

  it('starts with a stored view of a schema that is gone', async () => {
    await adapter.models.Views.create({
      name: 'view_Gone',
      originalSchema: 'Gone',
      joinedSchemas: ['Gone'],
      query: { mongoQuery: [], sqlQuery: 'SELECT 1' },
    });
    await adapter.recoverViewsFromDatabase();
    expect(await storedViews()).toBe(0);
  });
});
