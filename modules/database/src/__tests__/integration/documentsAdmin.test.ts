// Changing documents through the admin API, on a real database. Runs on SQLite by default;
// XR_DB_TYPE (mongodb | postgres | mariadb | mysql) and XR_DB_URI select another.
import { jest } from '@jest/globals';
import type { ConduitModel, Indexable } from '@conduitplatform/grpc-sdk';
import {
  type AnyAdapter,
  createModuleDatabase,
  dbType,
  type ModuleDatabase,
} from './support/moduleDatabase.js';

describe(`documents of the admin API (${dbType})`, () => {
  let storage: ModuleDatabase;
  let adapter: AnyAdapter;
  let admin: any;
  let folder: any;
  let users: string[];

  const call = (params: Indexable) =>
    ({ request: { params: { schemaName: 'Folder', ...params } } }) as any;
  const sorted = (ids: unknown[]) => ids.map(String).sort();

  beforeAll(async () => {
    storage = await createModuleDatabase();
    adapter = await storage.connect();
    const { ConduitSchema } = await import('@conduitplatform/grpc-sdk');
    const { DocumentsAdmin } = await import('../../admin/documents.admin.js');
    admin = new DocumentsAdmin({} as any, adapter);
    const define = async (name: string, fields: ConduitModel) => {
      const schema = new ConduitSchema(name, fields, { timestamps: true, conduit: {} });
      schema.ownerModule = 'admin';
      return adapter.createSchemaFromAdapter(schema, false, true);
    };
    const member = await define('Member', { name: 'String' } as Indexable);
    folder = await define('Folder', {
      title: 'String',
      slug: { type: 'String', unique: true, required: true },
      editors: [{ type: 'Relation', model: 'Member' }],
      viewers: [{ type: 'Relation', model: 'Member' }],
    } as any);
    const names = ['a', 'b', 'c'].map(name => ({ name }));
    users = (await member.createMany(names)).map((user: any) => String(user._id)).sort();
  });

  afterAll(() => storage?.drop());

  it('writes the changed fields only', async () => {
    const [a, b, c] = users;
    const { _id: id } = await folder.create({ slug: 'one', editors: [a] });
    const changedDocument = { editors: [b, c] };
    const updated = await admin.updateDocument(call({ id, changedDocument }));
    expect(sorted(updated.editors)).toEqual([b, c]);
    const changedDocuments = [{ _id: id, editors: [a] }];
    const { docs } = await admin.updateDocuments(call({ changedDocuments }));
    expect(sorted(docs[0].editors)).toEqual([a]);
    expect(sorted((await folder.findOne({ _id: id })).editors)).toEqual([a]);
    expect(docs[0].slug).toBe('one');
  });

  it('answers a value that is taken with a conflict', async () => {
    const conflict = { conduitCode: 'DOCUMENT_UNIQUE_CONFLICT' };
    const { _id: id } = await folder.create({ slug: 'taken' });
    const { _id: other } = await folder.create({ slug: 'other' });
    const slug = 'taken';
    for (const request of [
      () => admin.createDocument(call({ inputDocument: { slug } })),
      () => admin.createDocuments(call({ inputDocuments: [{ slug }] })),
      () => admin.updateDocument(call({ id: other, changedDocument: { slug } })),
      () => admin.updateDocuments(call({ changedDocuments: [{ _id: other, slug }] })),
    ]) {
      await expect(request()).rejects.toMatchObject(conflict);
    }
    expect((await folder.findOne({ _id: id })).slug).toBe(slug);
  });

  it('answers that a document is gone when it is deleted meanwhile', async () => {
    const { _id: id } = await folder.create({ slug: 'gone' });
    const findOne = jest.spyOn(folder, 'findOne').mockImplementationOnce(async () => {
      await folder.deleteOne({ _id: id });
      return { _id: id };
    });
    const changedDocument = { editors: [users[0]] };
    try {
      await expect(
        admin.updateDocument(call({ id, changedDocument })),
      ).rejects.toMatchObject({ conduitCode: 'DOCUMENT_NOT_FOUND' });
    } finally {
      findOne.mockRestore();
    }
  });
});
