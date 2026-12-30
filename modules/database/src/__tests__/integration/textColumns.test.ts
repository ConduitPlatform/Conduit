// Texts of any length in the models of several modules. Runs on SQLite by default;
// XR_DB_TYPE (mongodb | postgres | mariadb | mysql) and XR_DB_URI select another.
import type { ConduitSchema, Indexable } from '@conduitplatform/grpc-sdk';
import {
  type AnyAdapter,
  createModuleDatabase,
  databaseClient,
  dbType,
  type ModuleDatabase,
  startModule,
} from './support/moduleDatabase.js';

// SQLite and MongoDB do not limit the length of a string
const itMigrates = dbType === 'sqlite' || dbType === 'mongodb' ? it.skip : it;

describe(`text columns (${dbType})`, () => {
  let storage: ModuleDatabase;
  let earlier: ModuleDatabase;
  let adapter: AnyAdapter;
  let schemas: ConduitSchema[];

  const user = 'b'.repeat(24);
  const url = 'https://example.com/'.padEnd(3000, 'x');
  const file = { name: 'f', folder: '/', container: 'c', size: 1 };
  const documents: [string, Indexable, Indexable][] = [
    ['File', file, { url, uri: url, sourceUrl: url }],
    ['_StorageFolder', { name: 'f/', container: 'c' }, { url }],
    ['Functions', { name: 'f', functionType: 'event' }, { functionCode: url }],
    ['SmsRecord', { recipient: '1', provider: 'p' }, { message: url }],
    ['Notification', { user, title: 't' }, { body: url }],
    ['NotificationToken', { userId: user, platform: 'WEB' }, { token: url }],
  ];

  beforeAll(async () => {
    const all: Indexable = {
      ...(await import('../../../../storage/src/models/index.js')),
      ...(await import('../../../../functions/src/models/index.js')),
      ...(await import('../../../../communications/src/models/index.js')),
    };
    storage = await createModuleDatabase();
    adapter = await storage.connect();
    const database = await databaseClient(adapter);
    // without the relation to a user, which is not what this is about
    schemas = documents.map(([name]) => {
      const { fields, modelOptions } = all[name].getInstance(database);
      const copy: Indexable = { ...fields };
      for (const relation of ['user', 'userId'])
        if (copy[relation]) copy[relation] = 'String';
      return { name, fields: copy, modelOptions, collectionName: '' } as ConduitSchema;
    });
    await startModule(adapter, 'storage', schemas);
  });
  afterAll(async () => {
    await storage?.drop();
    await earlier?.drop();
  });

  it.each(documents)('%s keeps them whole', async (name, required, texts) => {
    const { _id } = await adapter.models[name].create({ ...required, ...texts });
    expect(await adapter.models[name].findOne({ _id })).toMatchObject(texts);
  });

  itMigrates('are widened in an existing database, which keeps its data', async () => {
    earlier = await createModuleDatabase();
    const old = await earlier.connect();
    const before = schemas.map(schema => ({
      ...schema,
      fields: JSON.parse(JSON.stringify(schema.fields), (key, value) =>
        key === 'sqlType' ? undefined : value,
      ),
    })) as ConduitSchema[];
    await startModule(old, 'storage', before);
    const stored: string[] = [];
    for (const [name, required, texts] of documents) {
      const short = Object.fromEntries(Object.keys(texts).map(key => [key, 'short']));
      stored.push((await old.models[name].create({ ...required, ...short }))._id);
      await expect(old.models[name].create({ ...required, ...texts })).rejects.toThrow();
    }
    const upgraded = await earlier.connect();
    await startModule(upgraded, 'storage', schemas);
    for (const [i, [name, required, texts]] of documents.entries()) {
      const kept: Indexable = await upgraded.models[name].findOne({ _id: stored[i] });
      for (const key of Object.keys(texts)) expect(kept[key]).toBe('short');
      await upgraded.models[name].create({ ...required, ...texts });
    }
  });
});
