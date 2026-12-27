import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import AdminModule from './index.js';
import { AdminProxyRoute } from './models/index.js';

const URL = 'mod:1';
const route = (path: string) => ({
  options: { path, action: 'GET', middlewares: [] },
  returns: { name: 'Items', fields: '{}' },
  grpcFunction: 'getItems',
});
const pathsOf = (routes: any[]) => routes.map(({ options }) => options.path);

/** An admin module without core, database and Redis. State writes run when a test says so. */
function createAdmin(state: any) {
  const noop = () => {};
  (ConduitGrpcSdk as any)._Logger = { log: noop, error: noop, http: noop };
  (AdminProxyRoute as any)._instance = { findMany: async () => [] };
  const writes: (() => Promise<void>)[] = [];
  const admin = Object.assign(Object.create(AdminModule.prototype), {
    commons: { getConfigManager: () => ({ isModuleUp: async () => true }) },
    _grpcRoutes: {},
    _sdkRoutes: [],
    _registeredRoutes: new Map(),
    _router: { registerConduitRoute: noop, cleanupRoutes: noop },
    grpcSdk: {
      bus: { publish: noop, subscribe: noop },
      state: {
        getState: async () => JSON.stringify(state),
        modifyState: async (change: any) =>
          void writes.push(async () => void (await change(state))),
      },
    },
  });
  const register = (...paths: string[]) =>
    admin.registerAdminRoute(
      {
        request: { routes: paths.map(route), routerUrl: URL },
        metadata: { get: () => ['mod'] },
      },
      noop,
    );
  return { admin, register, writes };
}

describe('the routes of a module', () => {
  it('are stored as registered last, whichever write runs last', async () => {
    const state: any = {};
    const { register, writes } = createAdmin(state);
    await register('/items');
    await register('/items', '/more');
    for (const write of writes.reverse()) await write();
    assert.equal(state.routes.length, 1);
    assert.deepEqual(pathsOf(state.routes[0].routes), ['/mod/items', '/mod/more']);
  });

  it('are not replaced by older ones from the state when core starts', async () => {
    const old = { url: URL, moduleName: 'mod', routes: [route('/old')] };
    const { admin, register } = createAdmin({ routes: [old] });
    await register('/items');
    await admin.highAvailability();
    assert.deepEqual(pathsOf(admin._grpcRoutes[URL]), ['/mod/items']);
  });
});
