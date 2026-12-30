import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ConduitRoutingController } from '@conduitplatform/hermes';
import { ConfigController, merge } from '@conduitplatform/module-tools';
import { AppMiddleware, RouterProxyRoute } from './models/index.js';
import SecurityModule from './security/index.js';

process.env.CONDUIT_SERVER = '127.0.0.1:1';
process.env.GRPC_KEY ||= 'x'.repeat(64);
const { default: ConduitDefaultRouter } = await import('./Router.js');

const [A, B, AUTH] = ['127.0.0.1:1', '127.0.0.1:2', '127.0.0.1:3'];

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

/** A route or a middleware as modules send them: without the module's name. */
const items = (fields = '{}') => ({
  options: { path: '/items', action: 'GET', middlewares: [] },
  returns: { name: 'Items', fields },
  grpcFunction: 'getItems',
});
const auth = () => ({ options: { path: '/' }, grpcFunction: 'auth' });

let rows: any[];
let state: any;
let router: any;

/** A router without core, database and Redis, but with its real routing. */
function createRouter() {
  const created: any = new ConduitDefaultRouter();
  const grpcSdk = {
    redisManager: { getClient: fakeRedis },
    database: { active: true },
    bus: { subscribe: () => {}, publish: () => {} },
    waitForExistence: () => new Promise(() => {}),
    config: {
      getModuleUrlByName: async (name: string) => ({
        url: name === 'authentication' ? AUTH : 'router:1',
      }),
    },
    state: {
      getState: async () => JSON.stringify(state),
      modifyState: async (change: any) => {
        state = JSON.parse(JSON.stringify(await change(state)));
      },
    },
  } as unknown as ConduitGrpcSdk;
  created._grpcSdk = grpcSdk;
  created._internalRouter = new ConduitRoutingController(0, 0, '', grpcSdk);
  created._security = new SecurityModule(grpcSdk, created);
  created.updateHealth = () => {};
  created.scheduleMiddlewareApply = () => {};
  return created;
}

function register(routes: unknown[], url: string, name: string) {
  const metadata = { get: () => [name] };
  router.registerGrpcRoute({ request: { routes, routerUrl: url }, metadata }, () => {});
}
const patch = (middlewares: string[], caller?: string) =>
  router._patchRouteMiddlewares('/mod/items', 'GET', middlewares, caller);
const served = () =>
  router._internalRouter._restRouter._registeredRoutes.get('GET-/mod/items').input
    .middlewares;

const models = [AppMiddleware, RouterProxyRoute] as any[];
let instances: unknown[];

before(() => {
  const noop = () => {};
  (ConduitGrpcSdk as any)._Logger = {
    log: noop,
    info: noop,
    warn: noop,
    error: noop,
    winston: { log: noop },
  };
  instances = models.map(model => model._instance);
  const matching = (query: any) =>
    rows.filter(row => Object.keys(query).every(key => row[key] === query[key]));
  models[0]._instance = {
    findMany: async (query: any) => matching(query).map(row => ({ ...row })),
    create: async (row: any) => void rows.push({ _id: String(rows.length), ...row }),
    deleteOne: async (query: any) => {
      const deleted = matching(query);
      rows = rows.filter(row => !deleted.includes(row));
    },
    findByIdAndUpdate: async (_id: string, change: any) =>
      void Object.assign(matching({ _id })[0], change),
  };
  models[1]._instance = { findMany: async () => [] };
});
after(() => models.forEach((model, i) => (model._instance = instances[i])));

beforeEach(() => {
  rows = [];
  state = {};
  ConfigController.getInstance().config = {
    transports: { rest: true, graphql: false, sockets: false, proxy: false },
    security: { clientValidation: true },
    cors: { enabled: false },
  };
  router = createRouter();
});
afterEach(() => {
  router._internalRouter.stopRest();
  router._internalRouter.stopSockets();
  router._internalRouter.server.close();
});

describe('a middleware an admin added to a client route', () => {
  beforeEach(async () => {
    router._internalRouter.initRest();
    register([auth()], AUTH, 'authentication');
    register([items()], A, 'mod');
    await patch(['auth']);
    assert.deepEqual(served(), ['auth']);
  });

  for (const [name, fields, url] of [
    ['', '{}', A],
    [' with changed routes', '{"a":"String"}', A],
    [' at another address', '{}', B],
  ]) {
    it(`stays when the module registers again${name}`, async () => {
      await router.applyStoredMiddleware();
      register([items(fields)], url, 'mod');
      assert.deepEqual(served(), ['auth']);
      await router.applyStoredMiddleware();
      assert.deepEqual(served(), ['auth']);
    });
  }

  it('is added once when another replica stored it', async () => {
    rows = [];
    await router.applyStoredMiddleware();
    register([items()], A, 'mod');
    assert.deepEqual(served(), []);
    rows = [
      { _id: '1', path: '/mod/items', action: 'GET', middleware: 'auth', position: 1 },
    ];
    for (let i = 0; i < 2; i++) {
      await router.applyStoredMiddleware();
      register([items()], A, 'mod');
      assert.deepEqual(served(), ['auth']);
      assert.equal(rows.length, 1);
    }
  });

  it('stays when the router configuration changes, and on a restart', async () => {
    await router.applyStoredMiddleware();
    register([items()], A, 'mod');
    await router.onConfig();
    assert.deepEqual(served(), ['auth']);
    router._internalRouter.stopRest();
    router._internalRouter.server.close();
    router = createRouter();
    await router.onConfig();
    assert.deepEqual(served(), ['auth']);
  });

  it('can be removed by an admin and its own module, but by no other', async () => {
    const [stored] = rows;
    for (const caller of [A, 'router:1']) {
      await assert.rejects(patch([], caller), /Removal of auth not allowed/);
    }
    assert.deepEqual(served(), ['auth']);
    await patch([]);
    assert.deepEqual([served(), rows], [[], []]);
    await patch(['auth']);
    await patch([], AUTH);
    assert.deepEqual([served(), rows], [[], []]);
    // one that a module added itself
    rows = [{ ...stored, owner: A }];
    await router.applyStoredMiddleware();
    register([items()], A, 'mod');
    assert.deepEqual(served(), ['auth']);
    await assert.rejects(patch([]), /Removal of auth not allowed/);
    assert.deepEqual(served(), ['auth']);
  });

  it('cannot be removed by a module without an address', async () => {
    router.grpcSdk.config.getModuleUrlByName = async () => ({ url: '' });
    const request = { path: '/mod/items', action: 'GET', middlewares: [] };
    const answers: any[] = [];
    await router.patchRouteMiddlewares(
      { request, metadata: { get: () => ['mod'] } },
      (error: any) => answers.push(error?.message),
    );
    assert.deepEqual(answers, ['Something went wrong']);
    assert.deepEqual(served(), ['auth']);
  });

  it('stays away once it was removed', async () => {
    register([items()], A, 'mod');
    register([items()], B, 'mod');
    register([items()], A, 'mod');
    await new Promise(resolve => setImmediate(resolve));
    await patch([]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(rows, []);
    await router.onConfig();
    assert.deepEqual(served(), []);
    register([items()], A, 'mod');
    assert.deepEqual(served(), []);
  });
});

describe('a route with a stored middleware that is not registered', () => {
  const stored = (...names: string[]) =>
    names.map((middleware, position) => ({
      _id: middleware,
      path: '/mod/items',
      action: 'GET',
      middleware,
      position,
    }));

  /** The answer to a request, and the rejections that would stop the process. */
  async function request() {
    router._internalRouter._restRouter._refreshRouter();
    const server: Server = router._internalRouter.server;
    if (!server.listening) await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const unhandled: unknown[] = [];
    const track = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', track);
    try {
      const [res] = await once(
        get({ port, path: '/mod/items', agent: false }),
        'response',
      );
      res.resume();
      await new Promise(resolve => setImmediate(resolve));
      return { status: res.statusCode, unhandled };
    } finally {
      process.off('unhandledRejection', track);
    }
  }

  beforeEach(() => router._internalRouter.initRest());

  it('answers 500, also when several are missing', async () => {
    rows = stored('auth', 'gate');
    await router.readStoredMiddleware();
    register([items()], A, 'mod');
    assert.deepEqual(served(), ['auth', 'gate']);
    assert.deepEqual(await request(), { status: 500, unhandled: [] });
  });

  it('answers what a middleware before it rejects with', async () => {
    rows = stored('auth', 'gate');
    await router.readStoredMiddleware();
    register([auth()], AUTH, 'authentication');
    router._internalRouter._restRouter._middlewares.auth.executeRequest = async () => {
      throw Object.assign(new Error('Unauthorized'), { code: 16 });
    };
    register([items()], A, 'mod');
    assert.deepEqual(await request(), { status: 401, unhandled: [] });
  });

  it('works again once an admin removed the middleware, which a module cannot', async () => {
    rows = stored('gate', 'auth');
    await router.readStoredMiddleware();
    register([auth()], AUTH, 'authentication');
    register([items()], A, 'mod');
    await assert.rejects(patch(['auth'], AUTH), /Removal of gate not allowed/);
    await assert.rejects(patch([]), /Removal of auth not allowed/);
    assert.deepEqual(served(), ['gate', 'auth']);
    await patch(['auth']);
    assert.deepEqual(served(), ['auth']);
    assert.deepEqual(
      rows.map(row => row.middleware),
      ['auth'],
    );
    register([items()], A, 'mod');
    assert.deepEqual(served(), ['auth']);
  });
});

it('stores the routes a module registered last, whichever state write runs last', async () => {
  const writes: (() => Promise<void>)[] = [];
  const { modifyState } = router._grpcSdk.state;
  router._grpcSdk.state.modifyState = async (change: any) =>
    void writes.push(() => modifyState(change));
  const more = { ...items(), options: { ...items().options, path: '/more' } };
  register([items()], A, 'mod');
  register([items(), more], A, 'mod');
  for (const write of writes.reverse()) await write();
  assert.deepEqual(
    state.routes.map((entry: any) => entry.routes.map((r: any) => r.options.path)),
    [['/mod/items', '/mod/more']],
  );
});

describe('sockets', () => {
  for (const steps of [[true], [false, true], [true, false, true]]) {
    it(`refuse connections without a client: ${steps}`, async () => {
      for (const sockets of steps) {
        ConfigController.getInstance().config.transports.sockets = sockets;
        await router.onConfig();
      }
      const server: Server = router._internalRouter._socketRouter.httpServer;
      if (!server.listening) await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      const path = '/realtime/?EIO=4&transport=polling';
      const [res] = await once(get({ port, path, agent: false }), 'response');
      res.resume();
      assert.equal(res.statusCode, 400);
    });
  }

  it('refuse them from the moment they listen', async () => {
    ConfigController.getInstance().config.transports.sockets = true;
    let started = () => {};
    const recovered = new Promise<void>(resolve => (started = resolve));
    router.highAvailability = () => recovered;
    const configured = router.onConfig();
    const server: Server = router._internalRouter._socketRouter.httpServer;
    if (!server.listening) await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const path = '/realtime/?EIO=4&transport=polling';
    const [res] = await once(get({ port, path, agent: false }), 'response');
    res.resume();
    assert.equal(res.statusCode, 400);
    started();
    await configured;
  });
});

it('keeps the stored settings when an admin changes others after a restart', async () => {
  const stored = { rateLimit: { maxRequests: 1000 } };
  router.initialize('127.0.0.1:1', '1');
  const defaults = router.config.getProperties();
  router.onRegister = router.onConfig = async () => {};
  let synchronize = async (_: string) => {};
  Object.assign(router._grpcSdk.bus, {
    subscribe: (_: string, callback: typeof synchronize) => (synchronize = callback),
  });
  router._grpcSdk.config.configure = async (config: any) => merge(config, stored);
  const change = async (config: object) => {
    let answer: any;
    const newConfig = JSON.stringify(config);
    await router.setConfig({ request: { newConfig } }, (_: any, reply: any) => {
      answer = JSON.parse(reply.updatedConfig);
    });
    return answer;
  };
  await router.handleConfigSyncUpdate();
  await router.postRegisterLifecycle();
  const changed = await change({ security: { clientValidation: true } });
  assert.equal(changed.rateLimit.maxRequests, 1000);
  assert.equal(changed.security.clientValidation, true);
  assert.equal(changed.rateLimit.resetInterval, defaults.rateLimit.resetInterval);
  // a change that another replica received
  await synchronize(JSON.stringify(merge(changed, { rateLimit: { maxRequests: 7 } })));
  const last = await change({ cors: { enabled: false } });
  assert.equal(last.rateLimit.maxRequests, 7);
  assert.equal(last.security.clientValidation, true);
});
