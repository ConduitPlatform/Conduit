// The same request over REST and GraphQL must reach middlewares and handlers alike.
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import {
  ConduitError,
  ConduitGrpcSdk,
  ConduitModel,
  ConduitRouteActions,
  ConduitRouteOptions,
  ConduitRouteReturnDefinition,
  Indexable,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import { ConduitRoute, TypeRegistry } from '../classes/index.js';
import { RestController } from '../Rest/index.js';
import { GraphQLController } from './GraphQL.js';

const id = '65f000000000000000000001';
const date = '2026-01-02T03:04:05.000Z';
// a value for each type; a new type has to be added here
const values: Record<TYPE, unknown[]> = {
  [TYPE.String]: ['a, "b" & ü', ''],
  [TYPE.Number]: [5, -2.5, 0],
  [TYPE.Boolean]: [true, false],
  [TYPE.Date]: [date],
  [TYPE.ObjectId]: [id],
  [TYPE.JSON]: [{ a: [1, { b: null }], c: 'x' }, [1, { a: true }], {}, []],
  [TYPE.Relation]: [id],
  [TYPE.Vector]: [[0.5, 1]],
};
// JSON lists and vectors do not fit into a query string
const inQuery = [TYPE.String, TYPE.Number, TYPE.Boolean, TYPE.Date, TYPE.ObjectId];
const field = (type: TYPE, required = false) => ({
  type,
  required,
  ...(type === TYPE.Relation ? { model: 'User' } : {}),
});

const asLiteral = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(asLiteral)}]`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.entries(value).map(([key, item]) => `${key}: ${asLiteral(item)}`)}}`;
};

const cached = new Map<string, string>();
const sdk = {
  waitForExistence: () => new Promise(() => {}),
  bus: { subscribe: () => {} },
  state: {
    getKey: async (key: string) => cached.get(key) ?? null,
    setKey: async (key: string, value: string) => cached.set(key, value),
  },
} as unknown as ConduitGrpcSdk;

interface Input {
  url?: Indexable;
  query?: Indexable;
  body?: Indexable;
}

describe('requests over REST and GraphQL', () => {
  const warn = mock.fn<(message: string) => void>();
  let graphql: GraphQLController;
  let rest: RestController;
  let server: Server;
  let origin: string;
  let seen: Indexable[] = [];
  let answer: Indexable = {};
  let loggedIn = true;

  const register = (
    path: string,
    options: Partial<ConduitRouteOptions>,
    returns = {},
  ) => {
    const action = options.action ?? ConduitRouteActions.POST;
    const route = new ConduitRoute(
      { path, ...options, action } as ConduitRouteOptions,
      new ConduitRouteReturnDefinition(
        action + path.slice(1).split('/')[0].replace('-', '_'),
        Object.keys(returns).length ? returns : { ok: TYPE.Boolean },
      ),
      async request => {
        record('handler', request);
        return {
          result: JSON.stringify(answer[path] ?? { ok: true }),
          setCookies: answer.cookies ?? [],
        };
      },
    );
    graphql.registerConduitRoute(route);
    rest.registerConduitRoute(route);
  };
  const record = (by: string, request: Indexable) => {
    const { params, bodyParams, queryParams, urlParams, context } = request;
    seen.push(
      JSON.parse(
        JSON.stringify({ by, params, bodyParams, queryParams, urlParams, context }),
      ),
    );
  };
  const post = (query: string, variables?: Indexable, headers = {}) =>
    fetch(`${origin}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ query, variables }),
    });
  const run = async (query: string, variables?: Indexable) =>
    (await (await post(query, variables)).json()) as any;
  const serve = async () => {
    const count = Object.keys(graphql.resolvers.Mutation ?? {}).length;
    graphql.refreshGQLServer();
    for (let i = 0; i < 200; i++) {
      const res = await post('{ __schema { mutationType { fields { name } } } }');
      if (res.status === 200) {
        const { data } = (await res.json()) as any;
        if ((data.__schema.mutationType?.fields.length ?? 0) === count) return;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('the schema is not served');
  };

  /** What middlewares and the handler get, or what the client is answered. */
  const overRest = async (path: string, method: string, input: Input) => {
    seen = [];
    let target = path;
    for (const [key, value] of Object.entries(input.url ?? {})) {
      target = target.replace(`:${key}`, encodeURIComponent(String(value)));
    }
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(input.query ?? {})) {
      for (const item of [value].flat()) search.append(key, String(item));
    }
    const res = await fetch(`${origin}${target}?${search}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(input.body ?? {}),
    });
    if (res.status === 200) return { seen };
    const { status, message, conduitCode } = (await res.json()) as any;
    return { seen, status, message, conduitCode };
  };
  const overGraphQl = async (operation: string, input: Input, literal: boolean) => {
    seen = [];
    const args: Indexable = { ...input.url, ...input.query };
    if (input.body) args.params = input.body;
    const kind = graphql.resolvers.Query?.[operation] ? 'query' : 'mutation';
    const names = Object.keys(args);
    let text = `${kind} { ${operation} { ok } }`;
    if (literal && names.length > 0) {
      text = `${kind} { ${operation}(${names.map(n => `${n}: ${asLiteral(args[n])}`)}) { ok } }`;
    } else if (names.length > 0) {
      const signature = new RegExp(` ${operation}\\((.*?)\\):`).exec(
        graphql.typeDefs,
      )![1];
      const types = Object.fromEntries(signature.split(',').map(arg => arg.split(':')));
      const variables = names.map(name => `$${name}: ${types[name]}`);
      text = `${kind} (${variables}) { ${operation}(${names.map(n => `${n}: $${n}`)}) { ok } }`;
    }
    const { errors } = await run(text, literal ? undefined : args);
    if (!errors) return { seen };
    const { message, extensions } = errors[0];
    const { code, conduitCode } = extensions;
    return { seen, status: Number(code), message, conduitCode };
  };
  const compare = async (
    path: string,
    operation: string,
    input: Input,
    method = 'POST',
  ) => {
    const expected = await overRest(path, method, input);
    for (const literal of [false, true]) {
      const label = `${operation} ${literal ? 'literals' : 'variables'} ${asLiteral(input)}`;
      assert.deepEqual(await overGraphQl(operation, input, literal), expected, label);
    }
    return expected;
  };

  before(async () => {
    mock.getter(
      ConduitGrpcSdk,
      'Logger',
      () => ({ warn, error: () => {}, log: () => {} }) as any,
    );
    graphql = new GraphQLController(sdk);
    rest = new RestController(sdk);
    for (const router of [graphql, rest]) {
      router.registerLocalMiddleware('guard', async request => {
        record('guard', request);
        if (!loggedIn) throw new ConduitError('UNAUTHORIZED', 401, 'no login');
        return { user: { _id: 'u' } };
      });
    }
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).conduit = { clientId: 'c' };
      next();
    });
    app.use('/graphql', (req, res, next) => graphql.handleRequest(req, res, next));
    app.use((req, res, next) => rest.handleRequest(req, res, next));
    server = createServer(app).listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.close();
    server.closeAllConnections();
    graphql.shutDown();
    rest.shutDown();
  });
  beforeEach(() => {
    loggedIn = true;
    answer = {};
  });

  describe('arguments of every type', () => {
    const types = Object.values(TYPE);
    const scope = { type: TYPE.String as const, required: false };
    before(async () => {
      TypeRegistry.getInstance().setType('User', { _id: TYPE.String } as any, '1');
      for (const type of types) {
        const url = inQuery.includes(type) ? type : TYPE.String;
        // a relation has no short form, as it needs its model
        const bare = type === TYPE.Relation ? field(type) : type;
        const group = { one: field(type), list: [field(type)], bare };
        register(`/body${type}/:key`, {
          middlewares: ['guard'],
          urlParams: { key: { type: url as TYPE.String, required: true } },
          queryParams: { scope },
          bodyParams: {
            required: field(type, true),
            optional: field(type),
            bare,
            list: { type: [bare], required: false },
            bareList: [bare],
            group,
            groups: { type: [group], required: false },
            deep: { inner: { items: [group] } },
          } as unknown as ConduitModel,
        });
      }
      for (const type of inQuery as TYPE.String[]) {
        register(`/query${type}/:key`, {
          action: ConduitRouteActions.GET,
          middlewares: ['guard'],
          urlParams: { key: { type, required: true } },
          queryParams: {
            required: { type, required: true },
            optional: { type, required: false },
            bare: type,
            list: { type: [type], required: false },
            bareList: [type],
          },
        });
      }
      await serve();
    });

    for (const type of types) {
      it(`${type} in the body, the URL and the query`, async () => {
        const path = `/body${type}/:key`;
        const operation = `postBody${type}Key`;
        for (const value of values[type]) {
          const key = inQuery.includes(type) && value !== '' ? value : 'k';
          const group = { one: value, list: [value, value], bare: value };
          const input = {
            url: { key },
            query: { scope: 'Team:1' },
            body: {
              required: value,
              optional: value,
              bare: value,
              list: [value],
              bareList: [value, value],
              group,
              groups: [group, { one: value }],
              deep: { inner: { items: [group] } },
            },
          };
          const result = await compare(path, operation, input);
          assert.deepEqual(
            result.seen.map(({ by }) => by),
            ['guard', 'handler'],
          );
          for (const { bodyParams, params } of result.seen) {
            assert.deepEqual(bodyParams, input.body);
            assert.deepEqual(params, { ...input.body, scope: 'Team:1', key });
          }
          await compare(path, operation, { url: { key }, body: { required: value } });
          await compare(path, operation, {
            url: { key },
            body: { required: value, list: [], groups: [], group: {} },
          });
          // null is refused, unless the parameter allows it
          const refused = await compare(path, operation, {
            url: { key },
            body: { required: value, optional: null },
          });
          assert.equal(refused.conduitCode, 'INVALID_PARAMETERS');
        }
      });
    }

    for (const type of inQuery) {
      it(`${type} in the query and the URL of a GET route`, async () => {
        const path = `/query${type}/:key`;
        const operation = `getQuery${type}Key`;
        // commas separate the items of a list in a query string
        for (const value of values[type].map(v => (type === TYPE.String ? 'a b' : v))) {
          const url = { key: value };
          const query = {
            required: value,
            optional: value,
            bare: value,
            list: [value, value],
            bareList: [value],
          };
          const { seen: requests } = await compare(
            path,
            operation,
            { url, query },
            'GET',
          );
          assert.deepEqual(requests[1].params, { ...query, ...url });
          const least = { url, query: { required: value } };
          await compare(path, operation, least, 'GET');
          // A null is not left out silently: it could be a filter that a client relies on.
          for (const literal of [false, true]) {
            const nulls = { url, query: { ...least.query, optional: null } };
            const result = await overGraphQl(operation, nulls, literal);
            if (type === TYPE.Number) {
              // numbers of a query are converted, as `skip: null` always was
              assert.equal(result.seen[1].params.optional, 0);
              continue;
            }
            assert.equal(result.conduitCode, 'INVALID_PARAMETERS');
            assert.deepEqual(result.seen, []);
          }
        }
      });
    }
  });

  describe('errors', () => {
    before(async () => {
      register('/strict/:key', {
        middlewares: ['guard'],
        urlParams: {
          key: { type: TYPE.String, required: true, validate: { maxLength: 3 } },
        },
        queryParams: { size: { type: TYPE.Number, required: false } },
        bodyParams: {
          mail: { type: TYPE.String, required: true, validate: { format: 'email' } },
          at: TYPE.Date,
          many: { type: [TYPE.Number], required: false, validate: { maxItems: 1 } },
          maybe: { type: TYPE.String, required: true, nullable: true },
        } as ConduitModel,
        strictParams: true,
      });
      await serve();
    });
    const url = { key: 'k' };
    const body = { mail: 'a@example.com', maybe: 'x' };

    it('are the same for refused values, and come before the login', async () => {
      loggedIn = false;
      for (const input of [
        { url: { key: 'long' }, body },
        { url, query: { size: 'abc' }, body },
        { url, body: { ...body, mail: 'nobody' } },
        { url, body: { ...body, at: 'tomorrow' } },
        { url, body: { ...body, many: [1, 2] } },
      ]) {
        const result = await compare('/strict/:key', 'postStrictKey', input);
        assert.equal(result.conduitCode, 'INVALID_PARAMETERS');
        assert.deepEqual(result.seen, []);
      }
    });

    it('are the same when a middleware refuses, and the handler is not reached', async () => {
      loggedIn = false;
      const result = await compare('/strict/:key', 'postStrictKey', { url, body });
      assert.equal(result.status, 401);
      assert.deepEqual(
        result.seen.map(({ by }) => by),
        ['guard'],
      );
    });

    it('do not occur for a null that a parameter allows', async () => {
      const input = { url, body: { ...body, maybe: null } };
      const result = await compare('/strict/:key', 'postStrictKey', input);
      assert.equal(result.seen[1].params.maybe, null);
    });
  });

  describe('operations of one document', () => {
    before(async () => {
      const options = {
        action: ConduitRouteActions.GET,
        cacheControl: 'public, max-age=9',
      };
      register('/apples', options, { items: [{ name: TYPE.String }] });
      register('/pears', options, { items: [{ name: TYPE.String }] });
      register('/list', options, { result: [{ name: TYPE.String }] });
      register('/mine', { action: ConduitRouteActions.GET, middlewares: ['guard'] });
      register('/open', { action: ConduitRouteActions.GET });
      register('/a-b', { action: ConduitRouteActions.GET });
      register('/ab', {
        action: ConduitRouteActions.GET,
        queryParams: { q: TYPE.String },
      });
      await serve();
    });

    it('do not get the cached answers of each other, or of REST', async () => {
      seen = [];
      answer['/apples'] = { items: [{ name: 'apple' }] };
      answer['/pears'] = { items: [{ name: 'pear' }] };
      answer['/list'] = [{ name: 'x' }];
      const text =
        '{ getApples { items { name } } getPears { items { name } } getList { result { name } } }';
      for (let i = 0; i < 2; i++) {
        assert.deepEqual((await run(text)).data, {
          getApples: { items: [{ name: 'apple' }] },
          getPears: { items: [{ name: 'pear' }] },
          getList: { result: [{ name: 'x' }] },
        });
        assert.deepEqual(await (await fetch(`${origin}/list`)).json(), [{ name: 'x' }]);
      }
      // three over GraphQL and one over REST, then all from the cache
      assert.equal(seen.length, 4);
    });

    it('do not share what middlewares add', async () => {
      seen = [];
      await run('{ getMine { ok } getOpen { ok } }');
      const [mine, open] = [{ clientId: 'c', user: { _id: 'u' } }, { clientId: 'c' }];
      const contexts = seen.filter(({ by }) => by === 'handler').map(r => r.context);
      assert.equal(contexts.length, 2);
      assert.ok(contexts.some(context => 'user' in context));
      assert.ok(contexts.some(context => !('user' in context)));
      assert.deepEqual(
        contexts.sort((a, b) => Object.keys(b).length - Object.keys(a).length),
        [mine, open],
      );
    });

    it('set the cookies of queries too', async () => {
      answer.cookies = [{ name: 'state', value: 's', options: { path: '', domain: '' } }];
      const res = await post('{ getOpen { ok } }');
      assert.match(res.headers.get('set-cookie') ?? '', /^state=s/);
    });

    it('stay available when the names of two routes are the same', async () => {
      assert.deepEqual((await run('{ getAb { ok } }')).data, { getAb: { ok: true } });
      const messages = warn.mock.calls.map(({ arguments: [text] }) => text).join('\n');
      assert.match(messages, /GET \/ab is not available in GraphQL: .*getAb/);
    });
  });

  describe('relations', () => {
    const relation = (model: string) => ({ type: TYPE.Relation, model });
    const doc = {
      _id: TYPE.String,
      author: relation('Author'),
      authors: { type: [relation('Author')] },
      meta: { note: TYPE.String, owner: relation('Author') },
      parts: [{ tag: relation('Tag') }],
    };
    const selection =
      '_id who: author { _id best { title } } authors { _id } meta { owner { best { title } } } parts { tag { title } }';
    const paths = [
      'author',
      'author.best',
      'authors',
      'meta.owner',
      'meta.owner.best',
      'parts.tag',
    ];
    before(async () => {
      const registry = TypeRegistry.getInstance();
      const tag = { _id: TYPE.String, title: TYPE.String, docs: [relation('Doc')] };
      const author = { _id: TYPE.String, best: relation('Tag') };
      registry.setType('Tag', tag as unknown as ConduitModel, '1');
      registry.setType('Author', author as unknown as ConduitModel, '1');
      registry.setType('Doc', doc as unknown as ConduitModel, '1');
      const action = ConduitRouteActions.GET;
      const queryParams = { populate: [TYPE.String] } as any;
      register('/doc', { action, queryParams }, doc);
      register(
        '/docs',
        { action, queryParams },
        { documents: ['Doc'], count: TYPE.Number },
      );
      register('/plain', { action, strictParams: true, queryParams: {} }, doc);
      await serve();
    });

    it('are populated as selected, at every depth', async () => {
      for (const text of [
        `{ getDoc { ${selection} } }`,
        `{ getDocs { list: documents { ...d } count } } fragment d on Doc { ${selection} }`,
      ]) {
        seen = [];
        const { errors } = await run(text);
        assert.equal(errors, undefined);
        assert.deepEqual(seen[0].queryParams, { populate: paths });
        assert.deepEqual(seen[0].params, { populate: paths });
      }
      seen = [];
      await run('{ getDocs { documents { _id meta { note } } count } }');
      assert.deepEqual(seen[0].params, {});
    });

    it('answer the ids of what is not populated', async () => {
      const stored = { _id: '1', author: 'a', authors: ['b', 'c'] };
      answer['/plain'] = stored;
      const { data } = await run('{ getPlain { _id author { _id } authors { _id } } }');
      assert.deepEqual(data, {
        getPlain: {
          _id: '1',
          author: { _id: 'a' },
          authors: [{ _id: 'b' }, { _id: 'c' }],
        },
      });
    });
  });
});
