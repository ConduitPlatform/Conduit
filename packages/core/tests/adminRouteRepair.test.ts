import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { upsertGenerated } from '../src/admin/middlewarePatch.ts';
import {
  addMissingAdminRoutes,
  adminRoutesFromState,
  adminRoutesToRepair,
  isAdminRouteStored,
  sameAdminRoutes,
  upsertAdminRoute,
  type PersistedAdminRoutes,
} from '../src/admin/adminRouteRecovery.ts';

type Route = { options: { action: string; path: string } };
const entry = (
  url: string,
  moduleName: string,
  paths: string[],
): PersistedAdminRoutes<Route> => ({
  url,
  moduleName,
  routes: paths.map(path => ({ options: { action: 'GET', path } })),
});
const registered =
  (...names: string[]) =>
  (name: string) =>
    names.includes(name);

describe('adminRoutesToRepair', () => {
  const auth = entry('auth:5000', 'authentication', ['/auth/users']);
  const storage = entry('storage:5000', 'storage', ['/storage/files']);

  it('returns the in-memory entries Redis has lost, for registered modules', () => {
    assert.deepEqual(
      adminRoutesToRepair(
        undefined,
        [auth, storage],
        registered('authentication', 'storage'),
      ),
      [auth, storage],
    );
    const state = upsertAdminRoute(undefined, auth);
    assert.deepEqual(
      adminRoutesToRepair(
        state,
        [auth, storage],
        registered('authentication', 'storage'),
      ),
      [storage],
    );
  });

  it('skips modules that are no longer registered and entries without a module', () => {
    const anonymous = { url: 'x:1', routes: [] } as PersistedAdminRoutes<Route>;
    assert.deepEqual(
      adminRoutesToRepair(undefined, [auth, storage, anonymous], registered('storage')),
      [storage],
    );
  });

  it('never touches a module or url that Redis has an entry for, even a different one', () => {
    const moved = entry('auth-new:5000', 'authentication', ['/auth/other']);
    const state = upsertAdminRoute(undefined, moved);
    // same module, other url
    assert.deepEqual(
      adminRoutesToRepair(state, [auth], registered('authentication')),
      [],
    );
    // same url, other module name
    const other = entry('auth-new:5000', 'someone', ['/x']);
    assert.deepEqual(adminRoutesToRepair(state, [other], registered('someone')), []);
  });
});

describe('addMissingAdminRoutes', () => {
  const auth = entry('auth:5000', 'authentication', ['/auth/users']);
  const storage = entry('storage:5000', 'storage', ['/storage/files']);

  it('adds what is missing and keeps everything else', () => {
    const state = upsertAdminRoute({ modules: [1] }, storage);
    const result = addMissingAdminRoutes(state, [auth, storage]);
    assert.deepEqual(result.added, [auth]);
    assert.deepEqual(
      adminRoutesFromState(result.state).map(e => e.moduleName),
      ['storage', 'authentication'],
    );
    assert.deepEqual((result.state as { modules: number[] }).modules, [1]);
  });

  it('re-checks against the state read under the lock: a newer entry is never overwritten', () => {
    // the plan was made while Redis was empty; before the lock was taken the module
    // registered again with newer routes (and another module moved)
    const planned = adminRoutesToRepair(
      undefined,
      [auth, storage],
      registered('authentication', 'storage'),
    );
    assert.equal(planned.length, 2);
    let fresh = upsertAdminRoute(
      undefined,
      entry('auth:5000', 'authentication', ['/auth/users', '/auth/teams']),
    );
    fresh = upsertAdminRoute(fresh, entry('storage-2:5000', 'storage', ['/storage/new']));
    const result = addMissingAdminRoutes(fresh, planned);
    assert.deepEqual(result.added, []);
    assert.deepEqual(adminRoutesFromState(result.state), adminRoutesFromState(fresh));
  });

  it("numbers what it adds with the state's own rule", () => {
    const result = addMissingAdminRoutes(null, [auth], (stored, next) => {
      assert.deepEqual(stored, []);
      return upsertGenerated(stored, next, sameAdminRoutes).generation;
    });
    assert.equal(adminRoutesFromState(result.state)[0].generation, 1);
    assert.equal(result.added[0].generation, 1);
  });

  it('handles an empty or missing state', () => {
    assert.deepEqual(addMissingAdminRoutes(null, [auth]).added, [auth]);
    assert.deepEqual(addMissingAdminRoutes({}, []).added, []);
  });
});

describe('identical route replays', () => {
  it('compares gRPC-shaped and JSON-shaped routes as the same data', () => {
    const grpc = [{ options: { action: 'GET', path: '/a', description: undefined } }];
    const json = [{ options: { action: 'GET', path: '/a' } }];
    assert.equal(sameAdminRoutes(grpc, json), true);
    assert.equal(
      sameAdminRoutes(grpc, [{ options: { action: 'POST', path: '/a' } }]),
      false,
    );
  });

  it('knows when state.routes already holds the entry', () => {
    const e = entry('auth:5000', 'authentication', ['/auth/users']);
    const state = upsertAdminRoute(undefined, e);
    assert.equal(isAdminRouteStored(state, e), true);
    assert.equal(
      isAdminRouteStored(state, entry('auth:5000', 'authentication', ['/other'])),
      false,
    );
    assert.equal(isAdminRouteStored(undefined, e), false);
  });
});
