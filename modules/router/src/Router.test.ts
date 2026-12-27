import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import bcrypt from 'bcrypt';
import { ConduitGrpcSdk, ConduitRouteActions } from '@conduitplatform/grpc-sdk';
import { ConduitRoutingController } from '@conduitplatform/hermes';
import { ConfigController } from '@conduitplatform/module-tools';
import { AppMiddleware, AppMiddlewareChain, Client } from './models/index.js';
import SecurityModule from './security/index.js';

process.env.CONDUIT_SERVER = '127.0.0.1:1';
process.env.GRPC_KEY ||= 'x'.repeat(64);
const { default: ConduitDefaultRouter } = await import('./Router.js');

/** Stands in for Redis: the streams adapter only needs its calls to stay pending. */
function fakeRedis(): any {
  return Object.assign(new EventEmitter(), {
    status: 'ready',
    options: {},
    duplicate: fakeRedis,
    subscribe: async () => {},
    publish: async () => 0,
    xadd: async () => '0-1',
    xread: () => new Promise(() => {}),
    quit: async () => {},
    disconnect: () => {},
  });
}

/** A router module without core, database and Redis, but with its real routing. */
function createRouter() {
  const router: any = new ConduitDefaultRouter();
  const cache = new Map<string, string>();
  const grpcSdk = {
    redisManager: {
      prefix: 'test:',
      getClient: fakeRedis,
      getUnprefixedClient: fakeRedis,
    },
    database: {},
    bus: { subscribe: () => {}, publish: () => {} },
    waitForExistence: () => new Promise(() => {}),
    state: {
      getKey: async (key: string) => cache.get(key) ?? null,
      setKey: async (key: string, value: string) => void cache.set(key, value),
    },
  } as unknown as ConduitGrpcSdk;
  router._grpcSdk = grpcSdk;
  router._internalRouter = new ConduitRoutingController(0, 0, '', grpcSdk);
  router._security = new SecurityModule(grpcSdk, router);
  router.eventRelayManager = { start: async () => {}, stop: async () => {} };
  router.highAvailability = async () => {};
  router.registerEventsNamespace = () => {};
  router.updateHealth = () => {};
  return router;
}

async function handshake(server: Server, headers: Record<string, string>) {
  if (!server.listening) await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const req = request({
    port,
    path: '/realtime/?EIO=4&transport=polling',
    headers,
    agent: false,
    timeout: 2000,
  });
  req.end();
  const [res] = await once(req, 'response');
  res.resume();
  return res.statusCode;
}

describe('sockets switched off and on', () => {
  const configure = (sockets: boolean) => {
    ConfigController.getInstance().config = {
      transports: { rest: true, graphql: false, sockets },
      security: { clientValidation: true },
      cors: { enabled: false },
      sockets: {},
    };
  };
  const socketServer = (router: any): Server =>
    router._internalRouter._socketRouter.httpServer;
  const native = { clientid: 'native', clientsecret: 's3cret' };
  let clientInstance: unknown;

  before(() => {
    (ConduitGrpcSdk.Logger as any).winston = { log: () => {} };
    clientInstance = (Client as any)._instance;
    (Client as any)._instance = {
      findOne: async ({ clientId }: { clientId: string }) =>
        clientId === 'native'
          ? { platform: 'ANDROID', clientSecret: bcrypt.hashSync('s3cret', 4) }
          : null,
    };
  });
  after(() => {
    (Client as any)._instance = clientInstance;
  });

  for (const [name, steps] of [
    ['on from the start', [true]],
    ['off at the start', [false, true]],
    ['off and on again', [true, false, true]],
    ['off and on twice', [true, false, true, false, true]],
  ] as [string, boolean[]][]) {
    it(`accepts a valid client's first connection, and nobody else: ${name}`, async () => {
      const router = createRouter();
      for (const sockets of steps) {
        configure(sockets);
        await router.onConfig();
      }
      try {
        const server = socketServer(router);
        assert.equal(await handshake(server, {}), 400);
        assert.equal(await handshake(server, { ...native, clientsecret: 'no' }), 400);
        assert.equal(await handshake(server, { ...native, clientid: 'other' }), 400);
        assert.equal(await handshake(server, native), 200);
        assert.equal(await handshake(server, { ...native, clientsecret: 'no' }), 400);
        assert.equal(await handshake(server, native), 200);
      } finally {
        router._internalRouter.stopSockets();
        router._internalRouter.stopRest();
        router._internalRouter.server.close();
      }
    });
  }

  it('validates clients from the moment sockets listen', async () => {
    const router = createRouter();
    let started = () => {};
    router.eventRelayManager.start = () => new Promise<void>(r => (started = r));
    configure(true);
    const configured = router.onConfig();
    try {
      assert.equal(await handshake(socketServer(router), {}), 400);
    } finally {
      started();
      await configured;
      router._internalRouter.stopSockets();
      router._internalRouter.stopRest();
      router._internalRouter.server.close();
    }
  });
});

describe('client routes of a module with several instances', () => {
  const A = '127.0.0.1:1';
  const B = '127.0.0.1:2';
  const routes = () => [
    {
      options: { path: '/mod/items', action: ConduitRouteActions.GET, middlewares: [] },
      returns: { name: 'Items', fields: {} },
      grpcFunction: 'getItems',
    },
    { options: { path: '/mod/' }, grpcFunction: 'auth' },
  ];

  function setup() {
    const router = createRouter();
    router._internalRouter.server.close();
    router._storedMiddleware = new Map();
    router._storedChains = new Map();
    const served: string[] = [];
    router._internalRouter.registerRoutes = (_: unknown, url: string) => served.push(url);
    router.cleanupRoutes = () => {};
    return { router, served };
  }

  it('go to the instance that registered last, also when it had registered before', () => {
    const { router, served } = setup();
    router.internalRegisterRoute(routes(), A, 'mod');
    router.internalRegisterRoute(routes(), B, 'mod');
    router.internalRegisterRoute(routes(), A, 'mod');
    assert.deepEqual(served, [A, B, A]);
    router.internalRegisterRoute(routes(), A, 'mod');
    assert.deepEqual(served, [A, B, A], 'a repetition changes nothing');
  });

  it('go to the listed instance on a replica that missed the registration', () => {
    const { router, served } = setup();
    router.internalRegisterRoute(routes(), A, undefined, true);
    router.internalRegisterRoute(routes(), B, undefined, true);
    router.dropRoutesOfLeftUrls(new Set([A]));
    assert.deepEqual(served, [A, B, A]);
    router.dropRoutesOfLeftUrls(new Set([A]));
    assert.deepEqual(served, [A, B, A]);
  });

  it('are not taken from another module with the same route', () => {
    const { router, served } = setup();
    const shared = () => {
      const [route] = routes();
      return [{ ...route, options: { ...route.options, path: '/hook/x' } }];
    };
    router.internalRegisterRoute(shared(), A, 'communications');
    router._urlModules.set(B, 'other');
    router.internalRegisterRoute(shared(), B, 'communications');
    router._urlModules.set(B, 'other');
    router.internalRegisterRoute(shared(), A, 'communications');
    assert.deepEqual(served, [A, B]);
  });
});

it('names the module in the path of a route once', () => {
  const router = createRouter();
  const controller = router._internalRouter;
  controller.server.close();
  router._storedMiddleware = new Map();
  router._storedChains = new Map();
  const [A, B] = ['127.0.0.1:1', '127.0.0.1:2'];
  const routes = () =>
    ['/hooks/x', '/hook/modern'].map(path => ({
      options: { path, action: ConduitRouteActions.POST, middlewares: [] },
      returns: { name: 'Items', fields: {} },
      grpcFunction: 'hook',
    }));
  for (const url of [A, B, A]) router.internalRegisterRoute(routes(), url, 'mod');
  assert.deepEqual(
    [...controller._conduitRoutesByKey.keys()],
    ['POST-/hook/mods/x', 'POST-/hook/mod/modern'],
  );
});

describe('a middleware an admin added to a client route', () => {
  const A = '127.0.0.1:1';
  // as modules send them: without the module's name
  const routes = () => [
    {
      options: { path: '/items', action: ConduitRouteActions.GET, middlewares: [] },
      returns: { name: 'Items', fields: '{}' },
      grpcFunction: 'getItems',
    },
    { options: { path: '/' }, grpcFunction: 'auth' },
  ];

  for (const transport of ['rest', 'graphql', 'none']) {
    it(`stays when the module registers again, with transport: ${transport}`, () => {
      const router = createRouter();
      const controller = router._internalRouter;
      controller.server.close();
      if (transport === 'rest') controller.initRest();
      if (transport === 'graphql') controller.initGraphQL();
      router._storedMiddleware = new Map([
        ['GET /mod/items', [{ middleware: 'auth', position: 0 }]],
      ]);
      router._storedChains = new Map();
      const served = () =>
        controller._conduitRoutesByKey.get('GET-/mod/items').input.middlewares;
      try {
        // the middleware comes with this registration
        const first = router.internalRegisterRoute(routes(), A, 'mod');
        assert.equal(first.needsApply, false);
        assert.deepEqual(served(), ['auth']);
        const [route, ...others] = routes();
        const changed = {
          ...route,
          returns: { name: 'Items', fields: '{"a":"String"}' },
        };
        const plan = router.internalRegisterRoute([changed, ...others], A, 'mod');
        assert.equal(plan.needsApply, false);
        assert.deepEqual(served(), ['auth']);
        assert.deepEqual(router._registry.chainOf(A, 'GET /mod/items'), []);
      } finally {
        controller.stopRest();
        controller.stopGraphQL();
      }
    });
  }
});

describe('stored middlewares of client routes', () => {
  const [A, B, AUTH] = ['127.0.0.1:1', '127.0.0.1:2', '127.0.0.1:3'];
  const models = [AppMiddleware, AppMiddlewareChain] as any[];
  let instances: unknown[];
  let rows: Record<string, unknown>[];

  const items = () => ({
    options: { path: '/items', action: ConduitRouteActions.GET, middlewares: [] },
    returns: { name: 'Items', fields: '{}' },
    grpcFunction: 'getItems',
  });
  const auth = () => ({ options: { path: '/' }, grpcFunction: 'auth' });
  const stored = (owner: string) => ({
    _id: '1',
    path: '/mod/items',
    action: 'GET',
    middleware: 'auth',
    position: 0,
    owner,
  });

  function setup() {
    const router = createRouter();
    const controller = router._internalRouter;
    router._grpcSdk.database.withOptionalTransaction = (run: any) => run(undefined);
    router._grpcSdk.config = { getModuleUrlByName: async () => ({ url: 'router:1' }) };
    router._grpcSdk.state.modifyState = async (change: any) => void (await change({}));
    const served = () =>
      controller._conduitRoutesByKey.get('GET-/mod/items').input.middlewares;
    return { router, controller, served };
  }

  before(() => {
    instances = models.map(model => model._instance);
    models[0]._instance = {
      findMany: async () => rows.map(row => ({ ...row })),
      deleteOne: async ({ _id }: { _id: string }) => {
        rows = rows.filter(row => row._id !== _id);
      },
    };
    models[1]._instance = { findMany: async () => [] };
  });
  after(() => models.forEach((model, i) => (model._instance = instances[i])));

  it('close the route until their module has registered them', async () => {
    const { router, controller } = setup();
    controller.initRest();
    try {
      rows = [
        stored('router:1'),
        { ...stored('router:1'), _id: '2', middleware: 'gate', position: 1 },
      ];
      await router.refreshStoredMiddleware();
      const status = async () => {
        controller._restRouter._refreshRouter();
        const { server } = controller;
        if (!server.listening) await once(server, 'listening');
        const { port } = server.address() as AddressInfo;
        return (await fetch(`http://127.0.0.1:${port}/mod/items`)).status;
      };
      router.internalRegisterRoute([items()], A, 'mod');
      assert.equal(await status(), 500);
      router.internalRegisterRoute([auth()], AUTH, 'authentication');
      assert.equal(await status(), 503, 'the middleware is asked: nothing listens there');
    } finally {
      controller.stopRest();
      controller.server.close();
    }
  });

  it('can be removed by an admin, not by a module, when their module is gone', async () => {
    const { router, controller, served } = setup();
    controller.server.close();
    rows = [stored('router:0')];
    await router.refreshStoredMiddleware();
    router.internalRegisterRoute([items()], A, 'mod');
    await assert.rejects(
      router._patchRouteMiddlewares('/mod/items', 'GET', [], A),
      /not allowed/,
    );
    assert.deepEqual(served(), ['auth']);
    await router._patchRouteMiddlewares('/mod/items', 'GET', []);
    assert.deepEqual(served(), []);
    assert.deepEqual(rows, []);
  });

  it('are added to and removed from the routes of every instance', async () => {
    const { router, controller, served } = setup();
    controller.server.close();
    rows = [];
    await router.refreshStoredMiddleware();
    router.internalRegisterRoute([auth()], AUTH, 'authentication');
    for (const url of [A, B]) router.internalRegisterRoute([items()], url, 'mod');
    const held = () => [A, B].map(url => router._grpcRoutes[url][0].options.middlewares);

    rows = [stored('router:1')]; // by another replica
    await router.refreshStoredMiddleware();
    assert.deepEqual([served(), ...held()], [['auth'], ['auth'], ['auth']]);
    await router._patchRouteMiddlewares('/mod/items', 'GET', []);
    assert.deepEqual([served(), ...held()], [[], [], []]);

    rows = [stored('router:1')];
    await router.refreshStoredMiddleware();
    router.dropRoutesOfLeftUrls(new Set([A])); // B is gone: A answers again
    assert.deepEqual(served(), ['auth']);
  });

  it('are applied to routes registered before they could be read', async () => {
    const { router, controller, served } = setup();
    controller.server.close();
    router.internalRegisterRoute([items()], A, 'mod');
    assert.deepEqual(served(), []);
    rows = [stored('router:1')];
    await router.refreshStoredMiddleware();
    assert.deepEqual(served(), ['auth']);
  });

  for (const [name, inState, wanted] of [
    ['lacks one', [], ['auth']],
    ['still has a removed one', ['auth'], []],
  ] as [string, string[], string[]][]) {
    it(`win over a state on a router start that ${name}`, async () => {
      const { router, controller, served } = setup();
      controller.server.close();
      rows = [];
      await router.refreshStoredMiddleware();
      const route = items();
      const options = { ...route.options, path: '/mod/items', middlewares: inState };
      const declared = { 'GET /mod/items': [] };
      router._grpcSdk.state.getState = async () => {
        if (wanted.length > 0) rows = [stored('router:1')];
        return JSON.stringify({
          routes: [{ url: A, routes: [{ ...route, options }], declared }],
        });
      };
      await router.recoverFromState();
      assert.deepEqual(served(), wanted);
    });
  }
});

it('keeps the newest routes of a module when an older state write runs last', async () => {
  const router = createRouter();
  router._internalRouter.server.close();
  router.scheduleMiddlewareApply = () => {};
  const writes: ((state: any) => Promise<any>)[] = [];
  router._grpcSdk.state.modifyState = async (change: any) => void writes.push(change);
  const register = (...paths: string[]) =>
    router.registerGrpcRoute(
      {
        request: {
          routes: paths.map(path => ({
            options: { path, action: ConduitRouteActions.GET, middlewares: [] },
            returns: { name: 'Items', fields: '{}' },
            grpcFunction: 'getItems',
          })),
          routerUrl: '127.0.0.1:1',
        },
        metadata: { get: () => ['mod'] },
      },
      () => {},
    );
  await register('/items');
  await register('/items', '/more');
  // the lock of the state does not keep the order
  let state: any = {};
  for (const write of writes.reverse()) state = await write(state);
  assert.deepEqual(
    state.routes[0].routes.map((r: any) => r.options.path),
    ['/mod/items', '/mod/more'],
  );
});

it('keeps the routes a module registered before the router read the state on its start', async () => {
  const router = createRouter();
  router._internalRouter.server.close();
  router.scheduleMiddlewareApply = () => {};
  router.refreshStoredMiddleware = async () => {};
  const url = '127.0.0.1:1';
  const route = (path: string) => ({
    options: { path, action: ConduitRouteActions.GET, middlewares: [] },
    returns: { name: 'Items', fields: '{}' },
    grpcFunction: 'getItems',
  });
  const old = {
    url,
    routes: [route('/mod/old')],
    declared: { 'GET /mod/old': [] },
    generation: 4,
  };
  router._grpcSdk.state.getState = async () => JSON.stringify({ routes: [old] });
  // the lock is taken for too long
  router._grpcSdk.state.modifyState = () => Promise.reject(new Error());
  await router.registerGrpcRoute(
    {
      request: { routes: [route('/items')], routerUrl: url },
      metadata: { get: () => ['mod'] },
    },
    () => {},
  );
  await router.recoverFromState();
  assert.deepEqual(
    router._grpcRoutes[url].map((r: any) => r.options.path),
    ['/mod/items'],
  );
});
