import assert from 'node:assert/strict';
import { after, it } from 'node:test';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import AdminModule from './AdminModule.js';
import { RouteRegistry } from './middlewarePatch.js';
import { AdminMiddleware, AdminMiddlewareChain } from '../models/index.js';

for (const known of [true, false]) {
  const when = known ? 'registers again' : 'registers before the one of the middleware';
  it(`keeps a middleware an admin added to an admin route when its module ${when}`, () => {
    (ConduitGrpcSdk.Logger as any).http = () => {};
    // as modules send it: without the module's name
    const route: any = {
      options: { path: '/items', action: 'GET', middlewares: [] },
      returns: { name: 'Items', fields: '{}' },
      grpcFunction: 'getItems',
    };
    const registered: { input: { path: string; middlewares: string[] } }[] = [];
    const admin = Object.assign(Object.create(AdminModule.prototype) as any, {
      _storedMiddleware: new Map([
        ['GET /mod/items', [{ middleware: 'auth', position: 0 }]],
      ]),
      _storedChains: new Map(),
      _unregisteredWarned: new Set(),
      _grpcRoutes: {},
      _moduleUrls: new Map(),
      _registry: { register: () => 1 },
      _router: {
        hasMiddleware: () => known,
        registerConduitRoute: (route: any) => registered.push(route),
      },
      grpcSdk: {},
      cleanupRoutes: () => {},
    });
    admin.internalRegisterRoute([route], '127.0.0.1:1', 'mod');
    assert.deepEqual(
      registered.map(({ input }) => [input.path, input.middlewares]),
      [['/mod/items', ['auth']]],
    );
  });
}

const instances = [AdminMiddleware, AdminMiddlewareChain].map((m: any) => m._instance);
after(() => {
  [(AdminMiddleware as any)._instance, (AdminMiddlewareChain as any)._instance] =
    instances;
});

for (const [name, inState, wanted] of [
  ['lacks a middleware an admin added', [], ['auth']],
  ['still has a middleware an admin removed', ['auth'], []],
] as [string, string[], string[]][]) {
  it(`corrects a shared state on the start of core that ${name}`, async () => {
    (ConduitGrpcSdk.Logger as any).http = () => {};
    (AdminMiddleware as any)._instance = {
      findMany: async () =>
        wanted.map((middleware, position) => ({
          path: '/mod/items',
          action: 'GET',
          middleware,
          position,
        })),
    };
    (AdminMiddlewareChain as any)._instance = { findMany: async () => [] };
    const served = new Map<string, string[]>();
    const entry = {
      url: '127.0.0.1:1',
      moduleName: 'mod',
      routes: [
        {
          options: { path: '/mod/items', action: 'GET', middlewares: inState },
          returns: { name: 'Items', fields: '{}' },
          grpcFunction: 'getItems',
        },
      ],
      declared: { 'GET /mod/items': [] },
    };
    const admin = Object.assign(Object.create(AdminModule.prototype) as any, {
      _storedMiddleware: new Map(),
      _storedChains: new Map(),
      _grpcRoutes: {},
      _moduleUrls: new Map(),
      _registry: new RouteRegistry(),
      _patchesInFlight: 0,
      _patchEpoch: 0,
      databaseHandled: true,
      refreshStoredMiddleware: () => admin.readStoredMiddleware(),
      _router: {
        registerConduitRoute: ({ input }: any) =>
          served.set(input.path, input.middlewares),
        patchRouteMiddlewares: (patch: any) => served.set(patch.path, patch.middlewares),
      },
      grpcSdk: { state: { getState: async () => JSON.stringify({ routes: [entry] }) } },
      cleanupRoutes: () => {},
      markUnapplied: () => {},
      scheduleMiddlewareApply: () => {},
    });
    await admin.recoverRoutesFromState();
    assert.deepEqual(served.get('/mod/items'), wanted);
  });
}

it('keeps the newest routes of a module when an older state write runs last', async () => {
  (ConduitGrpcSdk.Logger as any).http = () => {};
  const route = (path: string) => ({
    options: { path, action: 'GET', middlewares: [] },
    returns: { name: 'Items', fields: '{}' },
    grpcFunction: 'getItems',
  });
  const writes: ((state: any) => Promise<any>)[] = [];
  const admin = Object.assign(Object.create(AdminModule.prototype) as any, {
    _storedMiddleware: new Map(),
    _storedChains: new Map(),
    _grpcRoutes: {},
    _moduleUrls: new Map(),
    _registry: new RouteRegistry(),
    _router: { hasMiddleware: () => true, registerConduitRoute: () => {} },
    grpcSdk: {
      state: { modifyState: async (change: any) => void writes.push(change) },
      bus: { publish: () => {} },
    },
    cleanupRoutes: () => {},
  });
  const register = (...paths: string[]) =>
    admin.registerAdminRoute(
      {
        request: { routes: paths.map(route), routerUrl: '127.0.0.1:1' },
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

it('keeps the routes a module registered before core read the state on its start', async () => {
  (ConduitGrpcSdk.Logger as any).http = () => {};
  const route = (path: string) => ({
    options: { path, action: 'GET', middlewares: [] },
    returns: { name: 'Items', fields: '{}' },
    grpcFunction: 'getItems',
  });
  const url = '127.0.0.1:1';
  const old = {
    url,
    moduleName: 'mod',
    routes: [route('/mod/old')],
    declared: { 'GET /mod/old': [] },
    generation: 4,
  };
  const admin = Object.assign(Object.create(AdminModule.prototype) as any, {
    _storedMiddleware: new Map(),
    _storedChains: new Map(),
    _grpcRoutes: {},
    _moduleUrls: new Map(),
    _registry: new RouteRegistry(),
    _router: { hasMiddleware: () => true, registerConduitRoute: () => {} },
    grpcSdk: {
      state: {
        getState: async () => JSON.stringify({ routes: [old] }),
        // the lock is taken for too long
        modifyState: () => Promise.reject(new Error()),
      },
    },
    cleanupRoutes: () => {},
    markUnapplied: () => {},
    refreshStoredMiddlewareCopy: async () => {},
  });
  await admin.registerAdminRoute(
    {
      request: { routes: [route('/items')], routerUrl: url },
      metadata: { get: () => ['mod'] },
    },
    () => {},
  );
  await admin.recoverRoutesFromState();
  assert.deepEqual(
    admin._grpcRoutes[url].map((r: any) => r.options.path),
    ['/mod/items'],
  );
});
