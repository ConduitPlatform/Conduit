// What differs between the SQL databases, on a real one. Runs on SQLite by default;
// XR_DB_TYPE (postgres | mariadb | mysql) and XR_DB_URI select another.
import type { ConduitModel, Indexable } from '@conduitplatform/grpc-sdk';
import {
  type AnyAdapter,
  createModuleDatabase,
  dbType,
  type ModuleDatabase,
} from './support/moduleDatabase.js';

const describeSql = dbType === 'mongodb' ? describe.skip : describe;
// SQLite in memory has one connection, which runs one transaction at a time
const itConcurrently = dbType === 'sqlite' ? it.skip : it;

describeSql(`SQL databases (${dbType})`, () => {
  let storage: ModuleDatabase;
  let adapter: AnyAdapter;
  let define: (name: string, fields: ConduitModel) => Promise<any>;

  beforeAll(async () => {
    storage = await createModuleDatabase();
    adapter = await storage.connect();
    const { ConduitSchema } = await import('@conduitplatform/grpc-sdk');
    define = async (name, fields) => {
      const schema = new ConduitSchema(name, fields, { timestamps: true, conduit: {} });
      schema.ownerModule = 'engines';
      return adapter.createSchemaFromAdapter(schema, false, true);
    };
  });

  afterAll(() => storage?.drop());

  it('finds and describes the tables that no schema declares', async () => {
    const { ConduitSchema } = await import('@conduitplatform/grpc-sdk');
    const { PendingSchemas } = await import('../../models/index.js');
    await adapter.registerSystemSchema(PendingSchemas);
    for (const [name, fields] of Object.entries<any>({
      Tag: { name: 'String' },
      Article: { tags: [{ type: 'Relation', model: 'Tag' }] },
    })) {
      const schema = new ConduitSchema(name, fields, { timestamps: true, conduit: {} });
      schema.ownerModule = 'engines';
      await adapter.createSchemaFromAdapter(schema);
    }
    await (adapter as any).sequelize.query(
      `CREATE TABLE legacy_orders (id INT PRIMARY KEY, note VARCHAR(50), paid BOOLEAN,
         price DECIMAL(10, 2), sent TIMESTAMP NULL)`,
    );
    await adapter.retrieveForeignSchemas();
    expect([...adapter.foreignSchemaCollections]).toEqual(['legacy_orders']);
    const [schema, ...others] = await adapter.introspectDatabase();
    expect(others).toEqual([]);
    expect(schema.name).toBe('legacy_orders');
    expect(schema.fields).toMatchObject({
      id: { type: 'Number' },
      note: { type: 'String' },
      paid: { type: 'Boolean' },
      price: { type: 'Number' },
      sent: { type: 'Date' },
    });
  });

  it('tells which columns of a schema exist', async () => {
    const model = await define('Columns', { name: 'String' } as Indexable);
    expect(await model.columnExistence(['name'])).toBe(true);
    expect(await model.columnExistence(['name', 'other'])).toBe(false);
  });

  it('returns the rows of a raw query', async () => {
    const query = 'SELECT 1 AS one';
    const result = (await adapter.execRawQuery('Columns', { query })) as any[];
    expect(result[0]).toEqual([{ one: 1 }]);
    const options = { type: 'SELECT' };
    expect(await adapter.execRawQuery('Columns', { query, options })).toEqual([
      { one: 1 },
    ]);
  });

  it('runs queries that do not say what they return', async () => {
    const { sequelize } = adapter as any;
    const [rows] = await sequelize.query('SELECT 1 AS one UNION SELECT 2');
    expect(rows).toEqual([{ one: 1 }, { one: 2 }]);
    expect(Object.keys(rows)).toEqual(['0', '1']);
    await sequelize.query('CREATE TABLE untyped (id INT)');
    await sequelize.query('INSERT INTO untyped VALUES (1), (2)');
    await sequelize.query('UPDATE untyped SET id = 3 WHERE id = 1');
    const [updated] = await sequelize.query('SELECT id FROM untyped ORDER BY id');
    expect(updated).toEqual([{ id: 2 }, { id: 3 }]);
    await sequelize.query('DROP TABLE untyped');
  });

  it('reads lists as they were written', async () => {
    const model = await define('Lists', {
      name: 'String',
      texts: ['String'],
      numbers: ['Number'],
      flags: ['Boolean'],
    } as Indexable);
    const lists = { texts: ['a', 'b'], numbers: [1, 2.5], flags: [true, false] };
    const empty = { texts: [], numbers: [], flags: [] };
    const { _id } = await model.create({ name: 'full', ...lists });
    await model.createMany([{ name: 'empty', ...empty }, { name: 'none' }]);
    expect(await model.findOne({ name: 'full' })).toMatchObject(lists);
    expect(await model.findOne({ name: 'empty' })).toMatchObject(empty);
    expect((await model.findOne({ name: 'none' })).texts ?? null).toBeNull();
    expect(await model.findMany({})).toHaveLength(3);
    await model.updateOne({ _id }, { $push: { texts: 'c' } });
    await model.updateOne({ name: 'none' }, { $push: { texts: 'c' } });
    expect((await model.findOne({ _id })).texts).toEqual(['a', 'b', 'c']);
    expect((await model.findOne({ name: 'none' })).texts).toEqual(['c']);
  });

  it('reads lists as they were written, whatever their items hold', async () => {
    const model = await define('TextLists', { texts: ['String'] } as Indexable);
    const lists = [
      ['a;b', 'c'],
      ['a', 'b;'],
      [';', '', 'x\u001by', '\u001b0', '%'],
      [''],
      Array.from({ length: 30 }, (_, i) => `${i}`.padStart(60, '0')),
    ];
    for (const texts of lists) {
      const { _id } = await model.create({ texts });
      expect((await model.findOne({ _id })).texts).toEqual(texts);
    }
    const having = (texts: unknown) => model.countDocuments({ texts });
    expect(await having('a;b')).toBe(1);
    expect(await having({ $in: ['a', 'c'] })).toBe(2);
    expect(await having('b')).toBe(0);
    expect(await having('')).toBe(2);
    expect(await having({ $eq: [] })).toBe(0);
  });

  it('widens the lists of older versions', async () => {
    if (dbType !== 'mysql' && dbType !== 'mariadb') return;
    const model = await define('OldLists', { texts: ['String'] } as Indexable);
    const { sequelize } = adapter as any;
    await sequelize.query('ALTER TABLE cnd_OldLists MODIFY texts VARCHAR(255) NULL');
    const { _id } = await model.create({ texts: ['a', 'b'] });
    await adapter.migrateSchema('OldLists');
    const texts = ['a', 'b', 'c'.repeat(300)];
    await model.updateOne({ _id }, { $push: { texts: texts[2] } });
    expect((await model.findOne({ _id })).texts).toEqual(texts);
  });

  it('keeps the milliseconds of dates', async () => {
    const model = await define('Dates', { at: 'Date' } as Indexable);
    const at = '2026-01-02T00:00:00.700Z';
    const created = await model.create({ at });
    const { createdAt, ...read } = await model.findOne({ _id: created._id });
    expect(new Date(read.at).toISOString()).toBe(at);
    expect(new Date(createdAt)).toEqual(new Date(created.createdAt));
    expect(await model.countDocuments({ at })).toBe(1);
  });

  // MySQL rounds what does not fit: a date would come back later than it was written
  it('writes and finds the dates of older versions as they did', async () => {
    if (dbType !== 'mysql' && dbType !== 'mariadb') return;
    const { ConduitSchema } = await import('@conduitplatform/grpc-sdk');
    await define('OldDates', { at: 'Date' } as Indexable);
    const { sequelize } = adapter as any;
    for (const column of ['at', 'createdAt', 'updatedAt']) {
      await sequelize.query(`ALTER TABLE cnd_OldDates MODIFY ${column} DATETIME`);
    }
    const upgraded = await storage.connect();
    const fields = { at: 'Date', added: 'Date' } as Indexable;
    const schema = new ConduitSchema('OldDates', fields, {
      timestamps: true,
      conduit: {},
    });
    schema.ownerModule = 'engines';
    const model: any = await upgraded.createSchemaFromAdapter(schema, false, true);
    await upgraded.migrateSchema('OldDates');
    const at = '2026-01-02T00:00:00.700Z';
    const { _id } = await model.create({ at, added: at });
    const read = await model.findOne({ _id });
    expect(new Date(read.at).toISOString()).toBe('2026-01-02T00:00:00.000Z');
    expect(new Date(read.added).toISOString()).toBe(at);
    expect(new Date(read.createdAt).getTime()).toBeLessThanOrEqual(Date.now());
    expect(await model.countDocuments({ added: at })).toBe(1);
    // MariaDB has always been given the milliseconds, which it cuts when it stores them
    expect(await model.countDocuments({ at })).toBe(dbType === 'mysql' ? 1 : 0);
  });

  it('keeps such lists of a schema with a long name, also after a restart', async () => {
    const name = 'ProjectMilestoneDependency';
    const list = [{ type: 'Relation', model: name }];
    const fields = { name: 'String', dependenciesBefore: list, dependenciesAfter: list };
    let model = await define(name, fields as any);
    const [a, b] = await model.createMany([{ name: 'a' }, { name: 'b' }]);
    const lists = { dependenciesBefore: [a._id], dependenciesAfter: [b._id] };
    const { _id } = await model.create({ name: 'c', ...lists });
    model = await define(name, fields as any);
    await adapter.migrateSchema(name);
    expect(await model.findOne({ _id })).toMatchObject(lists);
    await adapter.retrieveForeignSchemas();
    expect(
      [...adapter.foreignSchemaCollections].filter(table => table.includes(name)),
    ).toEqual([]);
  });

  it('keeps a list of related documents of the same schema', async () => {
    const peers = [{ type: 'Relation', model: 'Peer' }];
    const model = await define('Peer', { name: 'String', peers } as any);
    const [a, b] = await model.createMany([{ name: 'a' }, { name: 'b' }]);
    const c = await model.create({ name: 'c', peers: [a._id, b._id] });
    const idsOf = async (query: Indexable) =>
      (await model.findOne(query)).peers.map(String).sort();
    expect(await idsOf({ name: 'c' })).toEqual([a._id, b._id].sort());
    expect(await idsOf({ name: 'a' })).toEqual([]);
    await model.updateOne({ name: 'a' }, { $push: { peers: c._id } });
    expect(await idsOf({ peers: c._id })).toEqual([c._id]);
    expect(await model.countDocuments({ peers: a._id })).toBe(1);
    expect(await model.countDocuments({ peers: [] })).toBe(1);
    const populated = await model.findOne({ name: 'a' }, { populate: ['peers'] });
    expect(populated.peers.map((peer: any) => peer.name)).toEqual(['c']);
    await adapter.migrateSchema('Peer');
    // registered again, as on another start
    const again = await define('Peer', { name: 'String', peers, note: 'String' } as any);
    expect((await again.findOne({ name: 'a' })).peers).toEqual([c._id]);
    await adapter.retrieveForeignSchemas();
    expect(
      [...adapter.foreignSchemaCollections].filter(name => name.includes('Peer_')),
    ).toEqual([]);
  });

  it('keeps a change of one of two lists that share a table', async () => {
    const guest = await define('Guest', { name: 'String' } as Indexable);
    const list = [{ type: 'Relation', model: 'Guest' }];
    const model = await define('Party', { hosts: list, invited: list } as any);
    const guests = await guest.createMany([{ name: 'a' }, { name: 'b' }, { name: 'c' }]);
    const [a, b, c] = guests.map((created: any) => created._id);
    const { _id } = await model.create({ hosts: [a] });
    const read = await model.findOne({ _id });
    // what a client sends back that changes one field of what it has read
    const updated = await model.findByIdAndUpdate(_id, { ...read, hosts: [b, c] });
    expect(updated.hosts.sort()).toEqual([b, c].sort());
    await model.findByIdAndUpdate(_id, { ...updated, hosts: [] });
    expect((await model.findOne({ _id })).hosts).toEqual([]);
  });

  it('returns nothing when the document of an update is gone', async () => {
    const list = [{ type: 'Relation', model: 'Guest' }];
    const model = await define('Trip', { name: 'String', guests: list } as any);
    const { _id } = await model.create({ name: 'x' });
    await model.deleteOne({ _id });
    expect(await model.findByIdAndUpdate(_id, { name: 'y', guests: [] })).toBeNull();
    expect(await model.findByIdAndUpdate(_id, { $push: { guests: _id } })).toBeNull();
  });

  it('returns an updated document as a read does', async () => {
    const [writer, book] = await Promise.all([
      define('Writer', { name: 'String' } as Indexable),
      define('Book', {
        title: 'String',
        note: { type: 'String', select: false },
        info: { pages: 'Number' },
        author: { type: 'Relation', model: 'Writer' },
        readers: [{ type: 'Relation', model: 'Writer' }],
      } as any),
    ]);
    const [a, b] = await writer.createMany([{ name: 'a' }, { name: 'b' }]);
    const { _id } = await book.create({ title: 'x', note: 'secret', author: a._id });
    const change = { title: 'y', info: { pages: 3 }, readers: [b._id] };
    const updated = await book.findByIdAndUpdate(_id, structuredClone(change));
    expect(updated).toEqual(await book.findOne({ _id }));
    expect(updated).toMatchObject({ ...change, author: a._id });
    expect(updated).not.toHaveProperty('note');
    const options = { populate: ['author', 'readers'] };
    const populated = await book.updateOne({ _id }, { $set: { title: 'z' } }, options);
    expect(populated.author.name).toBe('a');
    expect(populated.readers.map((reader: any) => reader.name)).toEqual(['b']);
    expect(await book.findOne({ _id }, { select: '+note' })).toMatchObject({
      title: 'z',
      note: 'secret',
      readers: [b._id],
    });
  });

  it('populates the relations of a related document', async () => {
    const tag = await define('Label', { name: 'String' } as Indexable);
    const team = await define('Crew', { name: 'String' } as Indexable);
    const label = { type: 'Relation', model: 'Label' };
    const crew = { type: 'Relation', model: 'Crew' };
    const person = await define('Person', {
      name: 'String',
      label,
      labels: [label],
      crew,
    } as any);
    const story = await define('Story', {
      title: 'String',
      person: { type: 'Relation', model: 'Person' },
      personName: 'String',
      people: [{ type: 'Relation', model: 'Person' }],
      info: { person: { type: 'Relation', model: 'Person' } },
    } as any);
    const [{ _id: labelId }, { _id: crewId }] = [
      await tag.create({ name: 'l' }),
      await team.create({ name: 'c' }),
    ];
    const { _id: personId } = await person.create({
      ...{ name: 'p', label: labelId, labels: [labelId], crew: crewId },
    });
    const { _id } = await story.create({
      ...{ title: 'x', person: personId, personName: 'p', people: [personId] },
      info: { person: personId },
    });
    const read = async (populate: string[], select?: string) => {
      const [one, [listed]] = [
        await story.findOne({ _id }, { populate, select }),
        await story.findMany({ _id }, { populate, select }),
      ];
      expect(listed).toEqual(one);
      return one;
    };
    const { title } = await read([]);
    expect(title).toBe('x');
    const alone = await read(['person.label']);
    expect(alone.person).toMatchObject({ name: 'p', label: { name: 'l' } });
    expect(alone).toMatchObject({ people: [personId], info: { person: personId } });
    expect(await read(['person', 'person.label'])).toEqual(alone);
    expect((await read(['person.labels'])).person.labels).toMatchObject([{ name: 'l' }]);
    expect((await read(['people.label'])).people).toMatchObject([
      { name: 'p', label: { name: 'l' } },
    ]);
    expect((await read(['info.person.label'])).info.person).toMatchObject({
      name: 'p',
      label: { name: 'l' },
    });
    const both = await read(['person.label', 'person.crew']);
    expect(both.person).toMatchObject({ label: { name: 'l' }, crew: { name: 'c' } });
    expect(await read(['person.label'], 'title person')).toEqual({
      ...{ title: 'x', person: alone.person },
    });
    expect(await read(['person'], 'title person personName')).toMatchObject({
      ...{ title: 'x', personName: 'p', person: { name: 'p' } },
    });
  });

  it('returns hidden lists only when they are asked for', async () => {
    await define('Reviewer', { name: 'String' } as Indexable);
    const person = await define('Editor', { name: 'String' } as Indexable);
    const paper = await define('Paper', {
      title: 'String',
      notes: [{ type: 'String', select: false }],
      reviewers: [{ type: 'Relation', model: 'Reviewer', select: false }],
      codes: { type: [{ type: 'String', select: false }] },
      editors: { type: [{ type: 'Relation', model: 'Editor', select: false }] },
      type: { type: 'String' },
    } as any);
    const cites = [{ type: 'Relation', model: 'Paper' }];
    const survey = await define('Survey', { cites } as any);
    const reviewer = await adapter.models.Reviewer.create({ name: 'a' });
    const editor = await person.create({ name: 'b' });
    const hidden = {
      notes: ['secret'],
      reviewers: [reviewer._id],
      codes: ['code'],
      editors: [editor._id],
    };
    const { _id } = await paper.create({ title: 'x', type: 'study', ...hidden });
    const { _id: citing } = await survey.create({ cites: [_id] });
    const updated = await paper.updateOne({ _id }, { $set: { title: 'y' } });
    const populated = await survey.findOne({ _id: citing }, { populate: ['cites'] });
    for (const read of [
      updated,
      await paper.findOne({ _id }),
      (await paper.findMany({}))[0],
      populated.cites[0],
    ]) {
      expect(read).toMatchObject({ title: 'y', type: 'study' });
      for (const field of Object.keys(hidden)) expect(read).not.toHaveProperty(field);
    }
    const select = '+notes +reviewers +codes +editors';
    const asked = await paper.findOne({ _id }, { select });
    expect(asked).toMatchObject({ title: 'y', ...hidden });
  });

  it('returns hidden relations only when they are asked for', async () => {
    const person = await define('Person', { name: 'String' } as Indexable);
    const boss = { type: 'Relation', model: 'Person', select: false };
    const memo = await define('Memo', {
      title: 'String',
      author: { type: 'Relation', model: 'Person' },
      boss,
      meta: { boss },
    } as any);
    const folder = await define('Folder', {
      memo: { type: 'Relation', model: 'Memo' },
    } as any);
    const { _id: a } = await person.create({ name: 'a' });
    const { _id: b } = await person.create({ name: 'b' });
    const doc = { title: 'x', author: a, boss: b, meta: { boss: b } };
    const { _id } = await memo.create(doc);
    const { _id: parent } = await folder.create({ memo: _id });
    const populated = await folder.findOne({ _id: parent }, { populate: ['memo'] });
    const deeper = { populate: ['memo.author'] };
    for (const read of [
      await memo.findOne({ _id }),
      (await memo.findMany({ boss: b }))[0],
      await memo.findOne({ _id }, { select: '+title' }),
      await memo.findOne({ _id }, { select: '-author' }),
      await memo.findOne({ _id }, { populate: ['author'] }),
      await memo.updateOne({ _id }, { $set: { title: 'x' } }),
      populated.memo,
      (await folder.findOne({ _id: parent }, deeper)).memo,
    ]) {
      expect(read.title).toBe('x');
      expect(JSON.stringify(read)).not.toContain(b);
      expect(Object.keys(read).filter(key => /boss/i.test(key))).toEqual([]);
    }
    const asked = await memo.findOne({ _id }, { select: '+boss' });
    expect(asked).toMatchObject({ title: 'x', boss: b });
    expect(await memo.findOne({ _id }, { select: 'boss' })).toMatchObject({ boss: b });
    const nested = await memo.findOne({ _id }, { select: 'meta.boss' });
    expect(nested.meta.boss).toBe(b);
    const opened = await memo.findOne({ _id }, { populate: ['boss'] });
    expect(opened.boss.name).toBe('b');
    await memo.updateOne({ _id }, { $set: { title: 'y' } });
    expect((await memo.findOne({ _id }, { select: '+boss' })).boss).toBe(b);
  });

  it('creates every table once when related schemas start together', async () => {
    const { Model } = await import('sequelize');
    const sync = Model.sync;
    const running = new Set<string>();
    const overlaps: string[] = [];
    // not awaited by the adapter, a failure would end the process
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    (Model as any).sync = async function (this: any, options: any) {
      if (running.has(this.tableName)) overlaps.push(this.tableName);
      running.add(this.tableName);
      await new Promise(resolve => setTimeout(resolve, 20));
      return sync.call(this, options).finally(() => running.delete(this.tableName));
    };
    try {
      const items = [{ type: 'Relation', model: 'Item' }];
      await Promise.all([
        define('Basket', { items } as any),
        define('Wishlist', { items } as any),
        define('Item', { name: { type: 'String', index: { type: 1 } } } as any),
      ]);
      await new Promise(resolve => setTimeout(resolve, 200));
    } finally {
      (Model as any).sync = sync;
      process.off('unhandledRejection', onUnhandled);
    }
    expect(overlaps).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  itConcurrently('keeps every one of several updates of a document at once', async () => {
    const model = await define('Counter', { n: 'Number' } as Indexable);
    const { _id } = await model.create({ n: 0 });
    const updates = Array.from({ length: 5 }, () => [
      model.findByIdAndUpdate(_id, { $inc: { n: 1 } }),
      model.updateMany({ n: { $gte: 0 } }, { $inc: { n: 1 } }),
    ]);
    await Promise.all(updates.flat());
    expect((await model.findOne({ _id })).n).toBe(10);
  });

  itConcurrently('stores one schema for several starts at once', async () => {
    const replicas = [adapter, await storage.connect(), await storage.connect()];
    const { ConduitSchema } = await import('@conduitplatform/grpc-sdk');
    for (let round = 0; round < 5; round++) {
      await Promise.all(
        replicas.map(replica => {
          const fields = { name: 'String', [`field${round}`]: 'String' };
          const schema = new ConduitSchema('Shared', fields as any, {
            timestamps: true,
            conduit: {},
          });
          schema.ownerModule = 'engines';
          return replica.createSchemaFromAdapter(schema);
        }),
      );
    }
    const rows = await adapter.models._DeclaredSchema.findMany({ name: 'Shared' });
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0].fields)).toContain('field4');
  });
});
