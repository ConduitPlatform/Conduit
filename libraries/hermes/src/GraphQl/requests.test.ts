import { after, before, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteOptions,
  ConduitRouteReturnDefinition,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import { ConduitRoute } from '../classes/index.js';
import { RestController } from '../Rest/index.js';
import { GraphQLController } from './GraphQL.js';

const relation = (model: string) => ({ type: TYPE.Relation, model });
const schema = (name: string, fields: object) => ({ name, fields, fieldHash: name });
const hiddenKey = { key: { type: TYPE.String, select: false } };
const listeners: Record<string, (message: string) => void> = {};
const sdk = {
  waitForExistence: async () => {},
  watchPeer: () => {},
  bus: {
    subscribe: (name: string, listener: () => void) => (listeners[name] = listener),
  },
  database: {
    getSchemas: async () => [
      schema('User', { _id: TYPE.ObjectId, name: TYPE.String, team: relation('Team') }),
      schema('Team', {
        _id: TYPE.ObjectId,
        lead: relation('User'),
        old: relation('Old'),
      }),
      schema('Note', {
        text: TYPE.String,
        meta: { by: relation('User') },
        secrets: { type: [{ type: TYPE.String, select: false }] },
        hidden: { key: { type: TYPE.String, select: false } },
        // groups without fields, which GraphQL cannot express
        empty: {},
        emptyType: { type: {}, required: true },
        emptyDeep: { inner: { more: {} } },
        emptyList: [{}],
        emptyItems: { type: [{}], required: true, description: 'none' },
        hiddenRequired: { type: hiddenKey, required: true },
        hiddenDescribed: { type: hiddenKey, description: 'keys' },
        hiddenList: { type: [hiddenKey], required: true },
        hiddenItems: [{ type: hiddenKey, required: true }],
        hiddenDeep: { type: { inner: { type: hiddenKey, required: true } } },
        partly: { type: { ...hiddenKey, name: TYPE.String }, required: true },
      }),
      schema('Vault', hiddenKey),
    ],
  },
} as unknown as ConduitGrpcSdk;

const until = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 200 && !(await check()); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(await check());
};

describe('GraphQL and OpenAPI of a running router', () => {
  const warn = mock.fn<(message: string) => void>();
  const calls: any[] = [];
  let graphql: GraphQLController;
  let rest: RestController;
  let server: Server;

  const register = (
    path: string,
    returns: object | string,
    options: Partial<ConduitRouteOptions> = {},
    answer: object = {},
  ) => {
    const action = options.action ?? ConduitRouteActions.GET;
    const route = new ConduitRoute(
      { path, ...options, action } as ConduitRouteOptions,
      new ConduitRouteReturnDefinition(
        action + path.slice(1).split('/')[0],
        returns as any,
      ),
      async request => {
        calls.push(request);
        return { result: JSON.stringify(answer) } as any;
      },
    );
    graphql.registerConduitRoute(route);
    rest.registerConduitRoute(route);
  };
  const query = async (text: string, variables?: object) => {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: text, variables }),
    });
    return res.status === 404 ? undefined : ((await res.json()) as any);
  };
  const fieldsOf = async (type: string) => {
    const answer = await query(`{ __type(name: "${type}") { fields { name } } }`);
    return answer?.data.__type?.fields.map((field: { name: string }) => field.name);
  };
  const schemas = () => rest.getSwaggerDoc()!.components as any;

  before(async () => {
    mock.getter(
      ConduitGrpcSdk,
      'Logger',
      () => ({ warn, error: () => {}, log: () => {} }) as any,
    );
    graphql = new GraphQLController(sdk);
    rest = new RestController(sdk);
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => graphql.handleRequest(req, res, next));
    server = createServer(app).listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
  });
  after(() => {
    server.close();
    graphql.shutDown();
    rest.shutDown();
  });

  it('serves everything that does not need an unknown type', async () => {
    register('/users', { users: ['User'], count: TYPE.Number });
    register('/note', { note: 'Note', nothing: {} });
    register('/vault', { vault: relation('Vault'), open: TYPE.Boolean });
    register('/login', { token: TYPE.String }, { action: ConduitRouteActions.POST });
    register('/typo', { x: 'Strng' });
    register('/nested', { list: [{ deep: { x: 'Nope' } }] });
    register('/whole', 'Later');
    register('/typo', { x: TYPE.String }, {
      action: ConduitRouteActions.POST,
      bodyParams: { y: 'Strng', user: 'User' },
    } as object);
    register('/input', { x: TYPE.String }, {
      action: ConduitRouteActions.POST,
      bodyParams: { user: 'User' },
    } as object);
    graphql.refreshGQLServer();
    rest['_refreshRouter']();
    await until(async () => !!(await query('{ __typename }')));

    assert.deepEqual(await fieldsOf('Query'), ['getUsers', 'getNote', 'getVault']);
    assert.deepEqual(await fieldsOf('Mutation'), ['postLogin']);
    // imported through a relation, without the relation to a model that is gone
    assert.deepEqual(await fieldsOf('Team'), ['_id', 'lead']);
    assert.deepEqual(await fieldsOf('Note'), ['text', 'meta', 'partly']);
    assert.deepEqual(await fieldsOf('NotePartly'), ['name']);
    assert.deepEqual(await fieldsOf('GETnote'), ['note']);
    assert.deepEqual(await fieldsOf('GETvault'), ['open']);
    const message = warn.mock.calls.find(({ arguments: [text] }) =>
      text.startsWith('Not available in GraphQL'),
    )!.arguments[0];
    for (const text of ['getTypo (unknown type Strng)', 'getNested (unknown type Nope']) {
      assert.ok(message.includes(text), message);
    }
    for (const type of ['User', 'Team', 'Note']) {
      assert.ok(schemas().schemas[type].properties);
    }
    assert.match(schemas().schemas.Strng.description, /does not exist/);
  });

  it('adds what needs a type once that exists', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const later = {
      name: 'Later',
      compiledFields: { a: TYPE.String, soon: relation('Soon') },
    };
    listeners['database:create:schema'](JSON.stringify({ ...later, fieldHash: '1' }));
    mock.timers.tick(3000);
    mock.timers.reset();
    await until(async () => (await fieldsOf('Query')).includes('getWhole'));
    assert.deepEqual(await fieldsOf('GETwhole'), ['a']);
    assert.ok(schemas().schemas.Later.properties);
    assert.match(schemas().schemas.Soon.description, /does not exist/);
  });

  it('forgets the types of routes that are gone', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const users = [{ action: ConduitRouteActions.GET, path: '/users' }];
    graphql.cleanupRoutes(users);
    rest.cleanupRoutes(users);
    const warned = warn.mock.callCount();
    mock.timers.tick(3000);
    mock.timers.tick(3000);
    mock.timers.reset();
    await until(async () => (await fieldsOf('Query')).length === 1);
    assert.equal(schemas().schemas.Strng, undefined);
    assert.ok(schemas().schemas.User.properties);
    const later = warn.mock.calls.slice(warned).map(call => call.arguments[0]);
    assert.ok(!later.join().includes('Strng'), later.join());
  });

  it('passes the fields of the body of a mutation next to its other parameters', async () => {
    register('/ping', { ok: TYPE.Boolean });
    register(
      '/rooms/:id',
      { ok: TYPE.Boolean },
      {
        action: ConduitRouteActions.POST,
        urlParams: { id: { type: TYPE.String, required: true } },
        queryParams: { scope: { type: TYPE.String, required: false } },
        bodyParams: {
          name: { type: TYPE.String, required: true },
          users: { type: [TYPE.String], required: true },
          options: { limit: TYPE.Number },
        },
      },
      { ok: true },
    );
    graphql.refreshGQLServer();
    await until(async () => (await fieldsOf('Mutation'))?.includes('postRoomsId'));
    calls.length = 0;
    const answer = await query(
      `mutation ($body: postRoomsIdRequest) {
        postRoomsId(id: "r1", scope: "Team:1", params: $body) { ok }
      }`,
      { body: { name: 'a', users: ['u1', 'u2'], options: { limit: 3 } } },
    );
    assert.deepEqual(answer, { data: { postRoomsId: { ok: true } } });
    const body = { name: 'a', users: ['u1', 'u2'], options: { limit: 3 } };
    const { params, bodyParams, urlParams, queryParams } = calls[0];
    assert.deepEqual(params, { ...body, id: 'r1', scope: 'Team:1' });
    assert.deepEqual(bodyParams, body);
    assert.deepEqual([urlParams, queryParams], [{ id: 'r1' }, { scope: 'Team:1' }]);
  });
});
