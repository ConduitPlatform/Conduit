// Filters of the generated list routes: over REST and GraphQL of the real router, on a real
// database, also through the view of the authorization module. Runs on SQLite by default;
// XR_DB_TYPE (mongodb | postgres | mariadb | mysql) and XR_DB_URI select another.
import { jest } from '@jest/globals';
import type { Indexable } from '@conduitplatform/grpc-sdk';
import {
  type AuthorizationIndex,
  createAuthorizationIndex,
} from './support/authorizationIndex.js';
import { type ClientRouter, createClientRouter } from './support/clientRouter.js';
import { dbType } from './support/moduleDatabase.js';

const FILTERABLE = [
  ...['_id', 'title', 'status', 'views', 'price', 'published', 'at'],
  ...['author', 'ref', 'createdAt'],
];

describe(`filters of list routes (${dbType})`, () => {
  let index: AuthorizationIndex;
  let client: ClientRouter;
  const authors: string[] = [];
  const posts: any[] = [];

  /** The titles and the count that REST returns, or the error. */
  const rest = async (schema: string, query: string, user?: string) => {
    const res = await fetch(`http://127.0.0.1:${client.port}/${schema}?${query}`, {
      headers: { 'cache-control': 'no-cache', ...(user ? { 'x-user': user } : {}) },
    });
    const body: any = await res.json();
    if (!res.ok) {
      return { status: res.status, code: body.conduitCode, message: body.message };
    }
    const titles = body.documents.map((d: any) => d.title).sort();
    return { titles: titles.join(), count: body.count };
  };
  const graphql = async (query: string) => {
    const res = await fetch(`http://127.0.0.1:${client.port}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cache-control': 'no-cache' },
      body: JSON.stringify({ query }),
    });
    return (await res.json()) as any;
  };

  beforeAll(async () => {
    const { ConduitGrpcSdk, ConduitSchema } = await import('@conduitplatform/grpc-sdk');
    const logger = Object.assign(Object.create(console), { winston: { log() {} } });
    jest.spyOn(ConduitGrpcSdk, 'Logger', 'get').mockReturnValue(logger);
    const { SchemaConverter } = await import('../../utils/SchemaConverter.js');
    index = await createAuthorizationIndex();
    const { adapter } = index;

    const define = async (
      name: string,
      fields: Indexable,
      filterableFields?: string[],
      authorization = false,
    ) => {
      const schema = new ConduitSchema(
        name,
        structuredClone(fields) as any,
        SchemaConverter.getModelOptions({
          cmsSchema: true,
          cms: { crudOperations: { read: { filterableFields } } },
          authorization: { enabled: authorization },
        }),
      );
      schema.ownerModule = 'database';
      return adapter.createSchemaFromAdapter(schema, false, true);
    };
    const author = await define('Author', { name: 'String' });
    const fields = {
      title: 'String',
      status: { type: 'String', enum: ['draft', 'published', 'a,b'] },
      views: { type: 'Number', sqlType: 'INT' },
      price: 'Number',
      published: 'Boolean',
      at: 'Date',
      author: { type: 'Relation', model: 'Author' },
      ref: 'ObjectId',
      secret: { type: 'String', select: false },
    };
    const post = await define('Post', fields, FILTERABLE);
    const owned = await define('Owned', fields, FILTERABLE, true);
    await define('Closed', fields, []);
    await define('Open', fields);
    if (dbType !== 'mongodb') {
      for (const name of ['Author', 'Post', 'Owned', 'Closed', 'Open']) {
        await adapter.migrateSchema(name);
      }
    }
    for (const name of ['a', 'b']) {
      authors.push(String((await author.create({ name }))._id));
    }
    const documents = Array.from({ length: 6 }, (_, i) => ({
      title: `p${i}`,
      status: i % 2 ? 'draft' : 'published',
      views: i * 10,
      price: i + 0.1,
      published: i < 3,
      at: new Date(Date.UTC(2026, 0, i + 1, 12, 0, 0, 250)),
      author: authors[i % 2],
      ref: authors[i < 2 ? 0 : 1],
    }));
    const nothing = Object.fromEntries(Object.keys(fields).map(name => [name, null]));
    posts.push(
      ...(await post.createMany([...documents, { ...nothing, title: 'empty' }] as any)),
    );
    const mine = await owned.createMany(documents as any);
    for (const name of ['Closed', 'Open']) {
      await (adapter.models[name] as any).create({ title: name });
    }

    // the real index and the real view of the authorization module
    const { permissions, relations, resources } = index;
    await resources.createResource({
      name: 'User',
      relations: {},
      permissions: {},
    } as any);
    await resources.createResource({
      name: 'Owned',
      relations: { owner: ['User'] },
      permissions: { read: ['owner'] },
    } as any);
    const idOf = (title: string) =>
      String((mine as any[]).find(d => d.title === title)._id);
    for (const [title, user] of [
      ...[0, 1, 2, 3].map(i => [`p${i}`, 'User:ann']),
      ...[3, 4].map(i => [`p${i}`, 'User:bob']),
    ]) {
      await relations.createRelation(user, 'owner', `Owned:${idOf(title)}`);
    }
    await index.idle();
    (adapter as any).grpcSdk.authorization = {
      createResourceAccessList: ({ subject, action, resourceType }: Indexable) =>
        permissions.createAccessList(subject, action, resourceType),
    };

    const names = ['Post', 'Owned', 'Closed', 'Open'];
    client = await createClientRouter(
      adapter,
      names,
      ({ input }) => input.action === 'GET' && !input.path.includes(':id'),
    );
  });

  afterAll(async () => {
    await client?.close();
    await index?.drop();
  });

  const all = 'empty,p0,p1,p2,p3,p4,p5';
  it.each<[string, string | (() => string), string]>([
    ['no filter', '', all],
    ['text', 'title=p1', 'p1'],
    ['one of several texts', 'title_in=p1,p4,x', 'p1,p4'],
    ['the text null', 'title=null', ''],
    ['text that looks like SQL', `title=${encodeURIComponent("p1' OR '1'='1")}`, ''],
    ['text that looks like an operator', `title=${encodeURIComponent('{"$ne":1}')}`, ''],
    ['a wildcard as text', 'title=p%25', ''],
    ['an enum', 'status=draft', 'p1,p3,p5'],
    ['an integer', 'views=30', 'p3'],
    ['zero', 'views=0', 'p0'],
    ['an integer column by a fraction', 'views=30.5', ''],
    ['one of several integers', 'views_in=10&views_in=50', 'p1,p5'],
    ['one value in a list', 'views_in=10', 'p1'],
    ['a range', 'views_gt=10&views_lte=40', 'p2,p3,p4'],
    ['another range', 'views_gte=10&views_lt=40', 'p1,p2,p3'],
    ['a fraction', 'price=3.1', 'p3'],
    ['one of several fractions', 'price_in=0.1,5.1', 'p0,p5'],
    ['a range of fractions', 'price_gt=1.1&price_lte=3.1', 'p2,p3'],
    ['a range from a fraction', 'price_gte=1.1&price_lt=3.1', 'p1,p2'],
    ['an exponent', 'views=3e1', 'p3'],
    ['true', 'published=true', 'p0,p1,p2'],
    ['false', 'published=false', 'p3,p4,p5'],
    ['a time', 'at=2026-01-03T12:00:00.250Z', 'p2'],
    ['a time with an offset', 'at=2026-01-03T14:00:00.250%2B02:00', 'p2'],
    ['a day, which is its midnight', 'at=2026-01-03', ''],
    ['several times', 'at_in=2026-01-03T12:00:00.250Z,2026-01-04T12:00:00.250Z', 'p2,p3'],
    ['a range of days', 'at_gte=2026-01-02&at_lt=2026-01-04', 'p1,p2'],
    ['a range of times', 'at_gt=2026-01-02T12:00:00.250Z&at_lte=2026-01-05', 'p2,p3'],
    ['a time that the database sets', 'createdAt_gt=2020-01-01', all],
    ['a relation', () => `author=${authors[1]}`, 'p1,p3,p5'],
    ['several relations', () => `author_in=${authors}`, 'p0,p1,p2,p3,p4,p5'],
    ['an id', () => `ref=${authors[0]}`, 'p0,p1'],
    ['an id in capitals', () => `ref=${authors[0].toUpperCase()}`, 'p0,p1'],
    ['its own id', () => `_id=${posts[2]._id}`, 'p2'],
    ['several filters', 'published=true&status=published&views_gt=0', 'p2'],
    ['equal and in', 'views=10&views_in=10,20', 'p1'],
    ['equal and in without a match', 'views=30&views_in=10,20', ''],
  ])('filters by %s', async (_, query, titles) => {
    const text = typeof query === 'function' ? query() : query;
    const count = titles ? titles.split(',').length : 0;
    expect(await rest('Post', text)).toEqual({ titles, count });
  });

  it('counts what matches, not what the page holds', async () => {
    expect(await rest('Post', 'status=draft&limit=1&skip=1&sort=-views')).toEqual({
      titles: 'p3',
      count: 3,
    });
  });

  const invalid = (message: string) => ({
    status: 400,
    code: 'LIST_FILTER_INVALID',
    message,
  });
  const refused = (message: RegExp) => ({
    status: 400,
    code: 'INVALID_PARAMETERS',
    message: expect.stringMatching(message),
  });
  it.each<[string, any]>([
    ['stauts=draft', refused(/Unrecognized key.*stauts/)],
    ['secret=x', refused(/Unrecognized key.*secret/)],
    ['views[$gt]=1', refused(/Unrecognized key/)],
    ['views[gt]=1', refused(/Unrecognized key/)],
    ['views.x=1', refused(/Unrecognized key/)],
    ['published_in=true', refused(/Unrecognized key/)],
    ['title_gt=a', refused(/Unrecognized key/)],
    ['title=a&title=b', refused(/array/)],
    ['title=a,b', refused(/array/)],
    ['views_gte=', invalid("Filter 'views_gte' needs a value")],
    ['title=%20', invalid("Filter 'title' needs a value")],
    ['views_gte=12abc', invalid("Filter 'views_gte' must be a number")],
    ['published=1', invalid("Filter 'published' must be true or false")],
    ['status=other', invalid("Filter 'status' must be one of the values of the field")],
    ['author=x', invalid("Filter 'author' must be an id")],
    [
      'at=2026-01-03T14:00:00+02:00',
      invalid("Filter 'at' must be a date, like 2026-01-31 or 2026-01-31T09:30:00Z"),
    ],
    [
      'title_in=a,,b',
      invalid("Filter 'title_in' needs at least one value and no blank values"),
    ],
    [
      'title_in=',
      invalid("Filter 'title_in' needs at least one value and no blank values"),
    ],
  ])('refuses %s', async (query, error) => {
    expect(await rest('Post', query)).toEqual(error);
  });

  it('refuses every filter when the list is empty', async () => {
    expect(await rest('Closed', '')).toEqual({ titles: 'Closed', count: 1 });
    expect(await rest('Closed', 'title=x')).toEqual(refused(/Unrecognized key.*title/));
  });

  it('ignores unknown parameters without a list, as before', async () => {
    expect(await rest('Open', 'title=x&_t=1')).toEqual({ titles: 'Open', count: 1 });
  });

  it('filters over GraphQL', async () => {
    const ask = (args: string) =>
      graphql(`{ getPost(${args}) { documents { title } count } }`);
    const titles = ({ data }: any) => data?.getPost.documents.map((d: any) => d.title);
    expect(
      titles(await ask('views_gte: "30", status: "draft", sort: ["title"]')),
    ).toEqual(['p3', 'p5']);
    expect(titles(await ask('title_in: ["p1", "p2"], sort: ["title"]'))).toEqual([
      ...['p1', 'p2'],
    ]);
    // a comma is text here
    expect(await ask('status: "a,b"')).toEqual({
      data: { getPost: { documents: [], count: 0 } },
    });
    for (const [args, message] of [
      ['stauts: "draft"', /Unknown argument.*stauts/],
      ['views: "12abc"', /Filter 'views' must be a number/],
      ['title_in: []', /needs at least one value/],
      ['title: null', /title/],
    ] as const) {
      const { data, errors } = await ask(args);
      expect(data?.getPost ?? null).toBeNull();
      expect(JSON.stringify(errors)).toMatch(message);
    }
  });

  it('filters what a user may read', async () => {
    expect(await rest('Owned', '', 'ann')).toEqual({ titles: 'p0,p1,p2,p3', count: 4 });
    expect(await rest('Owned', '', 'bob')).toEqual({ titles: 'p3,p4', count: 2 });
    for (const [query, ann, bob] of [
      ['status=draft', 'p1,p3', 'p3'],
      ['title_in=p1,p4', 'p1', 'p4'],
      ['title=p5', '', ''],
      ['views_gte=20&views_lt=50', 'p2,p3', 'p3,p4'],
      ['price=3.1', 'p3', 'p3'],
      ['price_in=0.1,4.1', 'p0', 'p4'],
      ['published=false', 'p3', 'p3,p4'],
      ['at_gt=2026-01-03&at_lte=2026-01-05', 'p2,p3', 'p3'],
      [`author=${authors[0]}`, 'p0,p2', 'p4'],
      [`ref_in=${authors}`, 'p0,p1,p2,p3', 'p3,p4'],
      ['createdAt_gt=2020-01-01', 'p0,p1,p2,p3', 'p3,p4'],
    ]) {
      for (const [user, titles] of [
        ['ann', ann],
        ['bob', bob],
      ]) {
        const count = titles ? titles.split(',').length : 0;
        expect([query, user, await rest('Owned', query, user)]).toEqual([
          ...[query, user],
          { titles, count },
        ]);
      }
    }
    expect(await rest('Owned', 'status=draft&limit=1&sort=-views', 'ann')).toEqual({
      titles: 'p3',
      count: 2,
    });
  });

  it('describes the filters in the API documentation', async () => {
    const { paths } = client.router._restRouter._swagger.swaggerDoc;
    const parameters = (path: string) =>
      paths[path].get.parameters.filter((p: any) => p.in === 'query');
    const names = (path: string) => parameters(path).map((p: any) => p.name);
    expect(names('/Open')).toEqual(['skip', 'limit', 'sort', 'populate']);
    expect(names('/Closed')).toEqual(names('/Open'));
    expect(names('/Post')).toEqual(
      expect.arrayContaining(['views_gte', 'title_in', 'published', '_id']),
    );
    expect(parameters('/Post').find((p: any) => p.name === 'views_gte')).toMatchObject({
      required: false,
      schema: { type: 'string' },
      description: "Filter: gte on 'views' (Number)",
    });
  });
});
