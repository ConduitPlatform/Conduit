import assert from 'node:assert/strict';
import { after, describe, it, mock } from 'node:test';
import { Redis } from 'ioredis';
import winston from 'winston';
import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import { ConduitRoutingController } from './index.js';
import { ConduitRoute, TypeRegistry } from './classes/index.js';
import { ConduitMiddleware } from './interfaces/Middleware.js';
import { RouteT } from './interfaces/index.js';
import { ConduitSocket } from './interfaces/Socket.js';
import { setServedPaths } from './utils/GrpcConverter.js';

const fakeLogger = Object.assign(Object.create(console), {
  winston: winston.createLogger({ silent: true }),
});
mock.getter(ConduitGrpcSdk, 'Logger', () => fakeLogger);
const redis = new Redis({ lazyConnect: true, enableOfflineQueue: false });
redis.on('error', () => {});
const grpcSdk = {
  redisManager: { getClient: () => redis, getUnprefixedClient: () => redis, prefix: '' },
  bus: { subscribe: () => {} },
  waitForExistence: () => new Promise<void>(() => {}),
} as unknown as ConduitGrpcSdk;

/** The same route as registered by the instance of a module at `address`. */
function routeAt(address: string, middlewares: string[] = []) {
  return new ConduitRoute(
    { path: '/mod/items', action: ConduitRouteActions.GET, middlewares },
    new ConduitRouteReturnDefinition('Items', { address: TYPE.String }),
    async () => ({ result: JSON.stringify({ address }) }),
  );
}

/** Answer of the GraphQL query, or the status when GraphQL does not answer. */
async function query(controller: ConduitRoutingController, text: string) {
  const { server } = controller;
  if (!server.listening) await new Promise(r => server.once('listening', r));
  const { port } = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${port}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: text }),
  });
  return res.ok ? ((await res.json()) as any).data : res.status;
}

async function until(check: () => unknown) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 10));
}

describe('ConduitRoutingController with several instances of a module', () => {
  const controller = new ConduitRoutingController(0, 0, '', grpcSdk);
  const c = controller as any;
  controller.initRest();
  controller.initGraphQL();
  controller.initMCP();
  const transports = [c._restRouter, c._graphQLRouter, c._mcpRouter];
  const served = () => transports.map(t => t._registeredRoutes.get('GET-/mod/items'));
  const addresses = () =>
    Promise.all(
      served().map(async r => JSON.parse((await r.executeRequest({})).result).address),
    );

  after(() => {
    controller.stopRest();
    controller.stopGraphQL();
    controller.stopMCP();
    controller.server.close();
  });

  it('sends requests to the address of the last registration of an identical route', async () => {
    controller.registerConduitRoute(routeAt('a'));
    controller.registerConduitRoute(routeAt('b'));
    assert.deepEqual(await addresses(), ['b', 'b', 'b']);
    assert.equal(c.anyTransportRouteChanged(routeAt('a')), false);
  });

  it('applies a later middleware patch on every transport', async () => {
    controller.stopMCP();
    controller.registerConduitRoute(routeAt('c'));
    controller.initMCP();
    transports[2] = c._mcpRouter;
    controller.patchRouteMiddlewares({
      path: '/mod/items',
      action: ConduitRouteActions.GET,
      middlewares: ['auth'],
    });
    assert.deepEqual(
      served().map(r => r.input.middlewares),
      [['auth'], ['auth'], ['auth']],
    );
  });

  it('sends socket events to the address of the last registration', async () => {
    const socketAt = (address: string) =>
      new ConduitSocket(
        { path: '/mod/' },
        new Map([['any', { name: 'any', handler: async () => ({ address }) as any }]]),
      );
    controller.registerConduitSocket(socketAt('a'));
    const registered = c._conduitSocketsByPath.get('/mod/');
    controller.registerConduitSocket(socketAt('b'));
    assert.equal(c._conduitSocketsByPath.get('/mod/'), registered);
    assert.deepEqual(await registered.executeRequest({ event: 'x' }), { address: 'b' });
  });
});

describe('middleware patches while no HTTP transport is enabled', () => {
  const patched = { path: '/mod/items', action: ConduitRouteActions.GET };

  function setup() {
    const controller = new ConduitRoutingController(0, 0, '', grpcSdk);
    controller.server.close();
    controller.registerRouteMiddleware(
      new ConduitMiddleware({ path: '/' }, 'auth', async () => {
        throw new Error('denied');
      }),
      'owner',
    );
    controller.registerConduitRoute(routeAt('a'));
    return { controller, c: controller as any };
  }

  it('are served by every transport from its start', async () => {
    const { controller, c } = setup();
    controller.patchRouteMiddlewares({ ...patched, middlewares: ['auth'] });
    controller.initRest();
    controller.initGraphQL();
    controller.initMCP();
    for (const router of [c._restRouter, c._graphQLRouter, c._mcpRouter]) {
      const { input } = router._registeredRoutes.get('GET-/mod/items');
      await assert.rejects(router.preHandle(input, { context: {} }), /denied/);
    }
    controller.stopRest();
    controller.stopGraphQL();
    controller.stopMCP();
  });

  it('are checked like those of a running transport', () => {
    const { controller } = setup();
    const check = () => {
      assert.equal(controller.hasMiddleware('auth'), true);
      assert.equal(controller.hasMiddleware('other'), false);
      assert.deepEqual(controller.filterMiddlewaresPatch([], ['auth'], 'x'), [
        ['auth'],
        [],
      ]);
      assert.deepEqual(controller.filterMiddlewaresPatch(['auth'], [], 'owner'), [
        [],
        ['auth'],
      ]);
      assert.throws(
        () => controller.filterMiddlewaresPatch(['auth'], [], 'x'),
        /not allowed/,
      );
      assert.throws(
        () => controller.filterMiddlewaresPatch([], ['other'], 'x'),
        /not registered/,
      );
    };
    check();
    controller.initRest();
    check();
    controller.stopRest();
    check();
  });
});

it('checks the middlewares of the last registration before routers are refreshed', async () => {
  const controller = new ConduitRoutingController(0, 0, '', grpcSdk);
  controller.server.close();
  controller.initRest();
  controller.initGraphQL();
  controller.initMCP();
  const c = controller as any;
  const checked: string[] = [];
  for (const name of ['auth', 'declared']) {
    controller.registerRouteMiddleware(
      new ConduitMiddleware({ path: '/' }, name, async () => {
        checked.push(name);
        return {} as any;
      }),
      'owner',
    );
  }
  const { path, action } = routeAt('a').input;
  const changed = new ConduitRoute(
    { path, action, middlewares: ['declared'] },
    new ConduitRouteReturnDefinition('Items', { other: TYPE.String }),
    async () => ({}),
  );
  try {
    for (const router of [c._restRouter, c._graphQLRouter, c._mcpRouter]) {
      checked.length = 0;
      controller.registerConduitRoute(routeAt('a'));
      const inUse = router._registeredRoutes.get('GET-/mod/items');
      controller.registerConduitRoute(changed);
      await router.preHandle(inUse.input, { context: {} });
      controller.patchRouteMiddlewares({ path, action, middlewares: ['auth'] });
      await router.preHandle(inUse.input, { context: {} });
      assert.deepEqual(checked, ['declared', 'auth']);
      changed.input.middlewares = ['declared'];
    }
  } finally {
    controller.stopRest();
    controller.stopGraphQL();
    controller.stopMCP();
  }
});

describe('GraphQL enabled at runtime', () => {
  const controller = new ConduitRoutingController(0, 0, '', grpcSdk);
  after(() => {
    controller.stopRest();
    controller.stopGraphQL();
    controller.server.close();
  });

  it('serves the routes and middlewares registered before', async t => {
    controller.initRest();
    controller.registerRouteMiddleware(
      new ConduitMiddleware({ path: '/' }, 'mw', async () => ({ result: '{}' }) as any),
      'a',
    );
    controller.registerConduitRoute(routeAt('a', ['mw']));
    // a module's config: convict formats, which are no Conduit types
    controller.registerConduitRoute(
      new ConduitRoute(
        { path: '/config/mod', action: ConduitRouteActions.GET },
        new ConduitRouteReturnDefinition('GetModConfig', {
          config: {
            fields: { type: 'Array', default: ['role'] },
            hosts: { type: 'Object', default: {} },
          },
        } as any),
        async () => ({ result: { config: { fields: ['role', 1], hosts: { a: 'b' } } } }),
      ),
    );
    t.mock.timers.enable({ apis: ['setTimeout'] });
    controller.initGraphQL();
    t.mock.timers.tick(3000); // router refresh
    t.mock.timers.tick(0); // first GraphQL server
    t.mock.timers.reset();
    await until(() => (controller as any)._graphQLRouter._apollo);
    assert.deepEqual(await query(controller, '{ getModItems { address } }'), {
      getModItems: { address: 'a' },
    });
    assert.deepEqual(
      await query(controller, '{ getConfigMod { config { fields hosts } } }'),
      {
        getConfigMod: { config: { fields: ['role', 1], hosts: { a: 'b' } } },
      },
    );
  });

  it('is served once a schema that was not loaded yet is there', async t => {
    controller.stopGraphQL();
    controller.registerConduitRoute(
      new ConduitRoute(
        { path: '/mod/owner', action: ConduitRouteActions.GET },
        new ConduitRouteReturnDefinition('Owner', { owner: 'LateSchema' }),
        async () => ({ result: { owner: { name: 'x' } } }),
      ),
    );
    t.mock.timers.enable({ apis: ['setTimeout'] });
    controller.initGraphQL();
    t.mock.timers.tick(3000);
    t.mock.timers.tick(0);
    // the first load of the schemas tells nobody
    (TypeRegistry.getInstance() as any).schemaTypes.set('LateSchema', {
      fields: { name: TYPE.String },
      hash: '1',
    });
    t.mock.timers.tick(3000);
    t.mock.timers.reset();
    await until(() => (controller as any)._graphQLRouter._apollo);
    assert.deepEqual(await query(controller, '{ getModOwner { owner { name } } }'), {
      getModOwner: { owner: { name: 'x' } },
    });
  });

  it('documents config lists and objects in Swagger', () => {
    const c = controller as any;
    c._restRouter._refreshRouter();
    const { schemas } = c._restRouter.getSwaggerDoc().components;
    const { config } = schemas.GetModConfig.properties;
    assert.deepEqual(config.properties.fields, { type: 'array', items: {} });
    assert.equal(config.properties.hosts.type, 'object');
  });
});

it('serves the routes of a module under its name', () => {
  for (const [path, served] of [
    ['items', '/mod/items'],
    ['/mod', '/mod/mod'],
    ['/mod/items', '/mod/items'],
    ['/hook/x', '/hook/mod/x'],
    ['/hook/mod/x', '/hook/mod/x'],
    ['/hook/modern', '/hook/mod/modern'],
    ['/hook', '/hook/mod'],
    ['/hooks/x', '/hook/mods/x'],
  ]) {
    const route = { options: { path } } as unknown as RouteT;
    setServedPaths([route], 'mod');
    assert.equal(route.options.path, served);
  }
  for (const name of [undefined, 'communications']) {
    const route = { options: { path: 'x' } } as unknown as RouteT;
    setServedPaths([route], name);
    assert.equal(route.options.path, '/x');
  }
  const socket = { options: { path: '/hook' }, events: '{}' } as unknown as RouteT;
  setServedPaths([socket], 'mod');
  assert.equal(socket.options.path, '/mod/hook');
});
