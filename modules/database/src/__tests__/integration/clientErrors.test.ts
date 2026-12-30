// What clients are answered when a document cannot be written or deleted: over REST and
// GraphQL of the real router, on a real database, with the views of the authorization
// module. Runs on SQLite by default; XR_DB_TYPE (mongodb | postgres | mariadb | mysql)
// and XR_DB_URI select another.
import { jest } from '@jest/globals';
import type { Indexable } from '@conduitplatform/grpc-sdk';
import {
  type AuthorizationIndex,
  createAuthorizationIndex,
} from './support/authorizationIndex.js';
import { type ClientRouter, createClientRouter } from './support/clientRouter.js';
import { dbType } from './support/moduleDatabase.js';

describe(`errors of client routes (${dbType})`, () => {
  let index: AuthorizationIndex;
  let client: ClientRouter;

  const send = async (method: string, path: string, body?: Indexable, user = 'ann') => {
    const res = await fetch(`http://127.0.0.1:${client.port}/${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-cache',
        'x-user': user,
      },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const model = (name: string) => index.adapter.models[name] as any;

  beforeAll(async () => {
    const { ConduitGrpcSdk, ConduitSchema } = await import('@conduitplatform/grpc-sdk');
    const logger = Object.assign(Object.create(console), { winston: { log() {} } });
    jest.spyOn(ConduitGrpcSdk, 'Logger', 'get').mockReturnValue(logger);
    const { LocationEnum, OperationsEnum } = await import('../../enums/index.js');
    const { SchemaConverter } = await import('../../utils/SchemaConverter.js');
    index = await createAuthorizationIndex();
    const { adapter, permissions, resources } = index;
    for (const [name, authorization] of [
      ['Note', true],
      ['Page', false],
      ['Memo', false],
    ] as const) {
      const schema = new ConduitSchema(
        name,
        {
          title: 'String',
          slug: { type: 'String', unique: true, required: true },
          ...(name === 'Memo' && {
            page: { type: 'Relation', model: 'Page' },
            source: { type: 'Relation', model: 'Page', select: false },
            sources: [{ type: 'Relation', model: 'Page', select: false }],
            origins: { type: [{ type: 'Relation', model: 'Page' }], select: false },
            codes: { type: [{ type: 'String', select: false }] },
            shown: { type: ['String'], required: false },
            preset: { type: 'String', default: 'preset', select: false },
            parts: [{ name: 'String', secret: { type: 'String', select: false } }],
            memo: { type: 'Relation', model: 'Memo' },
            group: {
              name: 'String',
              note: 'String',
              secret: { type: 'String', select: false },
              deep: { name: 'String', secret: { type: 'String', select: false } },
              parts: [{ name: 'String', secret: { type: 'String', select: false } }],
            },
            vault: { type: { key: 'String' }, select: false },
          }),
        } as any,
        SchemaConverter.getModelOptions({
          cmsSchema: true,
          authorization: { enabled: authorization },
        }),
      );
      schema.ownerModule = 'database';
      await adapter.createSchemaFromAdapter(schema, false, true);
      if (dbType !== 'mongodb') await adapter.migrateSchema(name);
    }
    for (const definition of [
      { name: 'User', relations: {}, permissions: {} },
      {
        name: 'Note',
        relations: { owner: ['User'] },
        permissions: { read: ['owner'], edit: ['owner'], delete: ['owner'] },
      },
    ]) {
      await resources.createResource(definition as any);
    }
    (adapter as any).grpcSdk.authorization = {
      createResourceAccessList: ({ subject, action, resourceType }: Indexable) =>
        permissions.createAccessList(subject, action, resourceType),
    };
    const input = (name: string, location = LocationEnum.QUERY) => {
      return { name, type: 'String', location, optional: true };
    };
    const fromInput = (schemaField: string) => {
      return { schemaField, assignmentField: { type: 'Input', value: schemaField } };
    };
    const endpoint = (name: string, definition: Indexable) => ({
      ...{ name, selectedSchema: adapter.models.Memo.originalSchema },
      ...{ selectedSchemaName: 'Memo', returns: 'Memo', authentication: false },
      ...{ paginated: false, sorted: false },
      ...definition,
    });
    const endpoints = [
      endpoint('findByPreset', {
        ...{ operation: OperationsEnum.GET, inputs: [input('preset')] },
        ...{ paginated: true, sorted: true },
        query: {
          AND: [
            {
              ...{ schemaField: 'preset', operation: 0 },
              comparisonField: { type: 'Input', value: 'preset' },
            },
          ],
        },
      }),
      endpoint('allMemos', {
        ...{ operation: OperationsEnum.GET, inputs: [] },
        query: {
          AND: [
            {
              ...{ schemaField: 'slug', operation: 1 },
              comparisonField: { type: 'Custom', value: 'none' },
            },
          ],
        },
      }),
      endpoint('addMemo', {
        operation: OperationsEnum.POST,
        inputs: ['slug', 'source'].map(name => input(name, LocationEnum.BODY)),
        assignments: ['slug', 'source'].map(name => ({ ...fromInput(name), action: 0 })),
      }),
    ];
    client = await createClientRouter(
      adapter,
      ['Note', 'Page', 'Memo'],
      undefined,
      endpoints as any,
    );
  });

  afterAll(async () => {
    await client?.close();
    await index?.drop();
  });

  it('answers the deletion like the update of a document of another user', async () => {
    const { _id: id } = await model('Note').create({ slug: 'mine' });
    await index.relations.createRelation('User:ann', 'owner', `Note:${id}`);
    await index.idle();
    const update = await send('PATCH', `Note/${id}`, { title: 'x' }, 'bob');
    expect(update).toMatchObject({
      status: 404,
      body: { conduitCode: 'DOCUMENT_NOT_FOUND' },
    });
    expect(await send('DELETE', `Note/${id}`, undefined, 'bob')).toEqual(update);
    expect(await model('Note').countDocuments({ _id: id })).toBe(1);
    expect(await send('DELETE', `Note/${id}`)).toMatchObject({ status: 200 });
    expect(await model('Note').countDocuments({ _id: id })).toBe(0);
    // nor does it tell which documents exist
    expect(await send('DELETE', `Note/${id}`)).toEqual(update);
  });

  it('answers 404 for a document that does not exist', async () => {
    const { _id: id } = await model('Page').create({ slug: 'gone' });
    expect(await send('DELETE', `Page/${id}`)).toMatchObject({ status: 200 });
    expect(await send('DELETE', `Page/${id}`)).toMatchObject({
      status: 404,
      body: { conduitCode: 'DOCUMENT_NOT_FOUND' },
    });
  });

  it('answers 409 for a value that must be unique and is taken', async () => {
    await model('Page').create({ slug: 'taken' });
    expect(await send('POST', 'Page', { slug: 'taken' })).toMatchObject({
      status: 409,
      body: { name: 'CONFLICT', conduitCode: 'DOCUMENT_UNIQUE_CONFLICT' },
    });
    const query = 'mutation { postPage(params: { slug: "taken" }) { _id } }';
    expect((await send('POST', 'graphql', { query })).body.errors).toMatchObject([
      { extensions: { code: 409, conduitCode: 'DOCUMENT_UNIQUE_CONFLICT' } },
    ]);
    expect(await model('Page').countDocuments({ slug: 'taken' })).toBe(1);
  });

  it('neither returns nor populates hidden relations', async () => {
    const { _id: page } = await model('Page').create({ slug: 'open' });
    const { _id: source } = await model('Page').create({ slug: 'source' });
    const { _id: hidden } = await model('Memo').create({
      ...{ slug: 'hidden', page, source, sources: [source], origins: [source] },
      ...{ codes: ['hidden-code'], shown: ['shown-code'] },
    });
    const { _id: id } = await model('Memo').create({ slug: 'memo', memo: hidden });
    for (const path of [
      `Memo/${hidden}`,
      `Memo/${hidden}?populate=page`,
      'Memo?skip=0&limit=10',
      `Memo/${id}?populate=memo`,
      `Memo/${id}?populate=memo.page`,
    ]) {
      const { status, body } = await send('GET', path);
      expect([path, status]).toEqual([path, 200]);
      expect(JSON.stringify(body)).not.toContain(String(source));
      expect(JSON.stringify(body)).not.toContain('hidden-code');
      expect(JSON.stringify(body)).toContain('shown-code');
    }
    for (const path of [
      `Memo/${hidden}?populate=source`,
      `Memo/${hidden}?populate=sources`,
      `Memo/${hidden}?populate=origins`,
      `Memo/${id}?populate=memo.source`,
      `Memo/${id}?populate=memo&populate=memo.sources`,
      'Memo?skip=0&limit=10&populate=source',
    ]) {
      expect([path, await send('GET', path)]).toMatchObject([
        path,
        { status: 400, body: { conduitCode: 'POPULATE_INVALID' } },
      ]);
    }
    const query = `{ getMemoId(id: "${hidden}") { source { slug } } }`;
    const answer = await send('POST', 'graphql', { query });
    expect(JSON.stringify(answer.body)).not.toContain('"slug"');
    const opened = await model('Memo').findOne({ _id: hidden }, { populate: ['source'] });
    expect(opened.source.slug).toBe('source');
  });

  it('neither takes nor answers hidden values on writes', async () => {
    const { _id: source } = await model('Page').create({ slug: 'write-source' });
    const values = {
      source,
      sources: [source],
      origins: [source],
      codes: ['client-code'],
      preset: 'client-preset',
      parts: [{ name: 'a', secret: 'client-part' }],
    };
    const created = await send('POST', 'Memo', { slug: 'write', ...values });
    expect(created).toMatchObject({ status: 200, body: { slug: 'write' } });
    const { _id: id } = created.body;
    const many = await send('POST', 'Memo/many', { docs: [{ slug: 'w2', ...values }] });
    const answers = [
      created,
      many,
      await send('PATCH', `Memo/${id}`, { title: 'x', ...values }),
      await send('PUT', `Memo/${id}`, { title: 'x', slug: 'write', ...values }),
      await send('PATCH', 'Memo/many', { docs: [{ _id: id, title: 'y', ...values }] }),
    ];
    for (const { status, body } of answers) {
      expect(status).toBe(200);
      const text = JSON.stringify(body);
      for (const hidden of [
        'client-',
        'preset',
        'codes',
        'source',
        'origins',
        'secret',
      ]) {
        expect(text).not.toContain(`"${hidden}`);
      }
      expect(text).toContain('"parts"');
    }
    for (const _id of [id, many.body.docs[0]._id]) {
      const stored = await model('Memo').findOne(
        { _id },
        { select: '+source +sources +origins +codes' },
      );
      const text = JSON.stringify(stored);
      expect(text).not.toContain(String(source));
      expect(text).not.toContain('client-');
    }
  });

  /** What the database holds, hidden fields included. */
  const stored = async (id: string) => {
    if (dbType === 'mongodb') {
      const { collection } = model('Memo').model;
      return JSON.parse(JSON.stringify(await collection.findOne({ slug: id })));
    }
    const { unwrap } =
      await import('../../adapters/sequelize-adapter/utils/pathUtils.js');
    const document = (
      await model('Memo').model.findOne({ where: { slug: id } })
    ).toJSON();
    unwrap(document, model('Memo').objectPaths);
    return document;
  };
  const withSecrets = (slug: string) => ({
    ...{ slug, title: 'x', preset: 'secret-preset', codes: ['secret-code'] },
    parts: [
      { name: 'a', secret: 'secret-a' },
      { name: 'b', secret: 'secret-b' },
    ],
    group: {
      ...{ name: 'g', note: 'n', secret: 'secret-group' },
      deep: { name: 'd', secret: 'secret-deep' },
      parts: [{ name: 'p', secret: 'secret-part' }],
    },
    vault: { key: 'secret-vault' },
  });

  it('does not answer what is hidden in groups, lists and related documents', async () => {
    const { _id: inner } = await model('Memo').create(withSecrets('inner'));
    const { _id: id } = await model('Memo').create({
      ...withSecrets('outer'),
      memo: inner,
    });
    const query = `{ getMemoId(id: "${id}") { slug parts { name } group { name } memo { slug } } }`;
    const answers = {
      byId: await send('GET', `Memo/${id}`),
      populated: await send('GET', `Memo/${id}?populate=memo`),
      list: await send('GET', 'Memo?skip=0&limit=50&populate=memo'),
      endpoint: await send('GET', 'function/allMemos'),
      pages: await send(
        'GET',
        'function/findByPreset?preset=secret-preset&skip=0&limit=50',
      ),
      graphql: await send('POST', 'graphql', { query }),
      patch: await send('PATCH', `Memo/${id}?populate=memo`, { title: 'y' }),
      put: await send('PUT', `Memo/${id}?populate=memo`, { slug: 'outer', memo: inner }),
    };
    for (const [name, { status, body }] of Object.entries(answers)) {
      expect([name, status]).toEqual([name, 200]);
      const text = JSON.stringify(body);
      expect([name, text]).toEqual([name, expect.stringContaining('outer')]);
      expect([name, text]).toEqual([name, expect.not.stringMatching(/secret|vault/)]);
    }
    for (const { body } of [answers.byId, answers.populated]) {
      expect(body).toMatchObject({
        parts: [{ name: 'a' }, { name: 'b' }],
        group: { name: 'g', deep: { name: 'd' }, parts: [{ name: 'p' }] },
      });
    }
    expect(answers.populated.body.memo).toMatchObject({ slug: 'inner' });
    expect(String(answers.byId.body.memo)).toBe(String(inner));
  });

  it('keeps hidden values that a client replaces without seeing them', async () => {
    const secrets = withSecrets('keep');
    const { _id: id } = await model('Memo').create(secrets);
    const put = await send('PUT', `Memo/${id}`, { slug: 'keep', title: 'new' });
    expect(put.status).toBe(200);
    expect(await stored('keep')).toMatchObject({
      ...{ title: 'new', preset: 'secret-preset', codes: ['secret-code'] },
      group: { secret: 'secret-group', deep: { secret: 'secret-deep' } },
      vault: secrets.vault,
    });
    const emptied = await send('GET', `Memo/${id}`);
    expect([emptied.body.parts ?? [], emptied.body.group?.name ?? null]).toEqual([
      [],
      null,
    ]);

    const { _id: other } = await model('Memo').create(withSecrets('other'));
    // an item that moved keeps its value, and a new one does not get that of another
    const parts = [{ name: 'c' }, { name: 'a' }];
    const group = {
      name: 'changed',
      note: 'n',
      deep: { name: 'd' },
      parts: [{ name: 'p' }],
    };
    for (const [method, path, changes] of [
      ['PATCH', `Memo/${other}`, { parts, group }],
      ['PUT', `Memo/${other}`, { slug: 'other', title: 'x', parts, group }],
      ['PATCH', 'Memo/many', { docs: [{ _id: other, parts, group }] }],
      ['PUT', 'Memo/many', { docs: [{ _id: other, slug: 'other', parts, group }] }],
    ] as const) {
      const answer = await send(method, path, changes);
      expect([method, path, answer.status]).toEqual([method, path, 200]);
      expect(JSON.stringify(answer.body)).not.toContain('secret');
      const document = await stored('other');
      expect([method, path, document]).toMatchObject([
        ...[method, path],
        {
          ...{ preset: 'secret-preset', vault: secrets.vault },
          parts: [{ name: 'c' }, { name: 'a', secret: 'secret-a' }],
          group: {
            ...{ name: 'changed', secret: 'secret-group' },
            deep: { name: 'd', secret: 'secret-deep' },
            parts: [{ name: 'p', secret: 'secret-part' }],
          },
        },
      ]);
      expect(document.parts[0].secret).toBeUndefined();
    }
    // clients cannot send the ids that MongoDB gives to the items, the admin panel can
    const { parts: seen } = (await send('GET', `Memo/${other}`)).body;
    seen[1].name = 'renamed';
    await model('Memo').findByIdAndUpdate(other, { parts: seen }, { keepHidden: true });
    expect((await stored('other')).parts[1]).toEqual({
      ...{ ...seen[1], name: 'renamed' },
      ...(dbType === 'mongodb' && { secret: 'secret-a' }),
    });
    // the modules know the hidden fields, so nothing is kept for them
    await model('Memo').findByIdAndReplace(other, { slug: 'other' });
    expect(JSON.stringify(await stored('other'))).not.toContain('secret-');
  });

  it('lets a custom endpoint use hidden fields, and does not answer them', async () => {
    const { _id: source } = await model('Page').create({ slug: 'endpoint-source' });
    const created = await send('POST', 'function/addMemo', { slug: 'ep-rest', source });
    const params = `{ slug: "ep-graphql", source: "${source}" }`;
    const query = `mutation { postFunctionAddMemo(params: ${params}) { result { slug source { _id } } } }`;
    const mutated = await send('POST', 'graphql', { query });
    // what the endpoint is defined to look up is hidden too
    const found = await send(
      'GET',
      'function/findByPreset?preset=preset&skip=0&limit=50&sort=-createdAt',
    );
    for (const { status, body } of [created, mutated, found]) {
      expect(status).toBe(200);
      const text = JSON.stringify(body);
      expect(text).toContain('"ep-');
      expect(text).not.toContain(String(source));
      expect(text).not.toContain('"preset"');
    }
    for (const slug of ['ep-rest', 'ep-graphql']) {
      const stored = await model('Memo').findOne({ slug }, { select: '+source +preset' });
      expect([String(stored.source), stored.preset]).toEqual([String(source), 'preset']);
    }
    // the clients choose these, not the admin
    const path = 'function/findByPreset?preset=preset&skip=0&limit=5';
    for (const [option, conduitCode] of [
      ['sort=preset', 'SORT_INVALID'],
      ['populate=source', 'POPULATE_INVALID'],
    ]) {
      const answer = await send('GET', `${path}&${option}`);
      expect(answer).toMatchObject({ status: 400, body: { conduitCode } });
    }
  });

  // SQLite compares ids as texts
  const itChecksIds = dbType === 'sqlite' ? it.skip : it;
  itChecksIds('answers 400 or 404 for an id that is none', async () => {
    for (const id of ['%00', 'abc', '%27']) {
      for (const method of ['GET', 'DELETE', 'PATCH']) {
        const body = method === 'PATCH' ? { title: 'x' } : undefined;
        const answer = await send(method, `Page/${id}`, body);
        expect([400, 404]).toContain(answer.status);
        expect(answer.body.conduitCode).toMatch(/^DOCUMENT_/);
      }
    }
  });

  it('warns only about reads that authorization does not restrict', async () => {
    const { ConduitGrpcSdk } = await import('@conduitplatform/grpc-sdk');
    const warn = jest.spyOn(ConduitGrpcSdk.Logger, 'warn');
    const about = () => warn.mock.calls.filter(([m]) => /is skipped/.test(String(m)));
    const { _id: id } = await model('Note').create({ slug: 'read' });
    await index.relations.createRelation('User:ann', 'owner', `Note:${id}`);
    await index.idle();
    warn.mockClear();
    const list = await send('GET', 'Note?skip=0&limit=10');
    expect(list.body.documents).toMatchObject([{ slug: 'read' }]);
    expect(await send('GET', `Note/${id}`)).toMatchObject({ status: 200 });
    expect(about()).toEqual([]);
    await model('Note').findMany({});
    expect(about()).toHaveLength(1);
    warn.mockRestore();
  });

  // SQLite and MongoDB do not limit the length of a string
  const itLimits = dbType === 'sqlite' || dbType === 'mongodb' ? it.skip : it;
  itLimits('answers 400 for a text that is longer than its column', async () => {
    const { _id: id } = await model('Page').create({ slug: 'long' });
    const title = 'x'.repeat(256);
    const page = { title, slug: 'too-long' };
    for (const [method, path, body] of [
      ['POST', 'Page', page],
      ['POST', 'Page/many', { docs: [page] }],
      ['PATCH', `Page/${id}`, { title }],
      ['PUT', `Page/${id}`, page],
    ] as const) {
      const answer = await send(method, path, body);
      expect([method, path, answer]).toMatchObject([
        ...[method, path],
        {
          status: 400,
          body: {
            conduitCode: 'DOCUMENT_VALIDATION_FAILED',
            message: expect.stringContaining('too long'),
          },
        },
      ]);
    }
    expect(await model('Page').findOne({ _id: id })).toMatchObject({ slug: 'long' });
    expect(await model('Page').countDocuments({ slug: 'too-long' })).toBe(0);
  });
});
