// A new version of a module with new required fields. Runs on SQLite by default;
// XR_DB_TYPE (mongodb | postgres | mariadb | mysql) and XR_DB_URI select another.
import {
  type AnyAdapter,
  createModuleDatabase,
  dbType,
  type ModuleDatabase,
  startModule,
} from './support/moduleDatabase.js';

describe(`new required fields (${dbType})`, () => {
  let storage: ModuleDatabase;
  let db: AnyAdapter;
  const required = (type: string) => ({ type, required: true });

  beforeAll(async () => {
    storage = await createModuleDatabase();
    db = await storage.connect();
  });
  afterAll(() => storage?.drop());

  it('do not keep a module with stored documents from starting', async () => {
    const { ConduitSchema, TYPE } = await import('@conduitplatform/grpc-sdk');
    const start = async (fields: object) => {
      const schema = new ConduitSchema('Session', {
        _id: TYPE.ObjectId,
        user: required('String'),
        ...fields,
      } as any);
      await startModule(db, 'authentication', [schema]);
      return db.models.Session as any;
    };
    let sessions = await start({});
    const { _id } = await sessions.create({ user: 'a' });

    sessions = await start({ hash: required('String'), issuedAt: required('Date') });

    const [old] = await sessions.findMany({ hash: null });
    expect(String(old._id)).toBe(String(_id));
    expect(old.issuedAt ?? null).toBeNull();
    await expect(sessions.create({ user: 'b' })).rejects.toThrow();
    const values = { hash: 'h', issuedAt: new Date(1000) };
    await sessions.findByIdAndUpdate(_id, values);
    expect(await sessions.findOne({ hash: 'h' })).toMatchObject({ user: 'a', ...values });
  });

  it('can be added to a schema with documents through the admin API', async () => {
    const { SchemaAdmin } = await import('../../admin/schema.admin.js');
    const { SchemaController } =
      await import('../../controllers/cms/schema.controller.js');
    const grpcSdk = { isAvailable: () => true } as any;
    const controller = new SchemaController(grpcSdk, db);
    const admin = new SchemaAdmin(grpcSdk, db, controller, {} as any);
    const call = (params: object) => ({ request: { params } }) as any;
    const cities = () => db.models.City as any;
    await admin.createSchema(call({ name: 'City', fields: { name: 'String' } }));
    await cities().createMany([{ name: 'a' }, {}]);
    const { _id: id } = await (db.models._DeclaredSchema as any).findOne({
      name: 'City',
    });

    // one that is new, and one that exists and has no value everywhere
    const fields = { name: required('String'), country: required('String') };
    await admin.putSchema(call({ id, fields }));
    await admin.patchSchema(call({ id, conduitOptions: { cms: { enabled: true } } }));

    expect(await cities().countDocuments({ country: null })).toBe(2);
    await expect(cities().create({ name: 'b' })).rejects.toThrow();
    await cities().create({ name: 'b', country: 'x' });

    if (dbType === 'mongodb') return;
    // once all documents have a value, the column is as strict as the field
    await cities().updateMany({}, { name: 'c', country: 'y' });
    await db.syncSchema('City');
    const { sequelize } = db as any;
    const columns = await sequelize
      .getQueryInterface()
      .describeTable(cities().model.getTableName());
    expect([columns.name.allowNull, columns.country.allowNull]).toEqual([false, false]);
  });
});
