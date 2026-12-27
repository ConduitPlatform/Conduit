// null inside a JSON value. Runs on the database that XR_DB_TYPE (mongodb | postgres |
// mariadb | mysql) and XR_DB_URI select, SQLite in memory by default.
import {
  createModuleDatabase,
  dbType,
  type ModuleDatabase,
  startModule,
} from './support/moduleDatabase.js';

describe(`null in the arrays of a JSON field (${dbType})`, () => {
  let storage: ModuleDatabase;

  beforeAll(async () => {
    storage = await createModuleDatabase();
  });
  afterAll(() => storage?.drop());

  it('does not keep a schema with nested fields from being read', async () => {
    const { ConduitSchema, TYPE } = await import('@conduitplatform/grpc-sdk');
    const db = await storage.connect();
    await startModule(db, 'core', [
      new ConduitSchema('Place', {
        _id: TYPE.ObjectId,
        address: { city: { type: TYPE.String } },
        extra: TYPE.JSON,
      } as any),
    ]);
    const places = db.models.Place as any;
    const place = { address: { city: 'Athens' }, extra: { list: [1, null, 'x'] } };

    const { _id } = await places.create(structuredClone(place));

    expect(await places.findOne({ _id })).toMatchObject(place);
  });
});
