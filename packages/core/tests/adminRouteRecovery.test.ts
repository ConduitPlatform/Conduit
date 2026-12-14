import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  adminRouteFromBusMessage,
  adminRoutesFromState,
  adminRoutesToAdd,
  isAdminRouteStored,
  upsertAdminRoute,
  type PersistedAdminRoutes,
} from '../src/admin/adminRouteRecovery.ts';

type Route = { options: { action: string; path: string } };

const authenticationUrl = 'conduit-authentication-headless:5000';
const storageUrl = 'conduit-storage-headless:5000';

function entry(
  url: string,
  moduleName: string,
  paths: string[],
): PersistedAdminRoutes<Route> {
  return {
    url,
    moduleName,
    routes: paths.map(path => ({ options: { action: 'GET', path } })),
  };
}

describe('admin routes after a core restart', () => {
  it('restores routes for modules that stay running and do not re-register', () => {
    // The previous core stored routes when each module called registerAdminRoute.
    let state = upsertAdminRoute(
      undefined,
      entry(authenticationUrl, 'authentication', ['/authentication/users']),
    );
    state = upsertAdminRoute(state, entry(storageUrl, 'storage', ['/storage/files']));
    // Index 0 is the first url. A later update of that url must replace it.
    state = upsertAdminRoute(
      state,
      entry(authenticationUrl, 'authentication', [
        '/authentication/users',
        '/authentication/teams',
      ]),
    );
    assert.equal((state.routes as unknown[]).length, 2);

    // Core exited. Authentication and storage were already running, so they do
    // not call registerAdminRoute again. The new process only has Redis state.
    const restored = adminRoutesFromState<Route>(state);
    const byModule = new Map(restored.map(item => [item.moduleName, item]));
    assert.deepEqual([...byModule.keys()].sort(), ['authentication', 'storage']);
    assert.deepEqual(
      byModule.get('authentication')?.routes.map(route => route.options.path),
      ['/authentication/users', '/authentication/teams'],
    );
    assert.equal(byModule.get('storage')?.url, storageUrl);
    assert.equal(
      byModule
        .get('authentication')
        ?.routes.some(route => route.options.path === '/authentication/users'),
      true,
    );
  });

  it('keeps the latest copy when the same module url was persisted twice', () => {
    const restored = adminRoutesFromState<Route>({
      routes: [
        entry(authenticationUrl, 'authentication', ['/authentication/old']),
        entry(authenticationUrl, 'authentication', ['/authentication/users']),
      ],
    });
    assert.equal(restored.length, 1);
    assert.equal(restored[0].routes[0].options.path, '/authentication/users');
  });

  it('drops the old url when a module moves to a new one', () => {
    const oldUrl = 'conduit-authentication-old:5000';
    let state = upsertAdminRoute(
      undefined,
      entry(oldUrl, 'authentication', ['/authentication/users', '/authentication/gone']),
    );
    state = upsertAdminRoute(state, entry(storageUrl, 'storage', ['/storage/files']));
    state = upsertAdminRoute(
      state,
      entry(authenticationUrl, 'authentication', ['/authentication/users']),
    );
    const persisted = state.routes as PersistedAdminRoutes<Route>[];
    assert.equal(persisted.length, 2);
    assert.equal(
      persisted.some(item => item.url === oldUrl),
      false,
    );
    const restored = adminRoutesFromState<Route>(state);
    const auth = restored.filter(item => item.moduleName === 'authentication');
    assert.equal(auth.length, 1);
    assert.equal(auth[0].url, authenticationUrl);
  });

  it('keeps url-keyed behavior for entries without a moduleName', () => {
    let state = upsertAdminRoute(undefined, {
      url: 'a:1',
      routes: [],
    } as PersistedAdminRoutes<Route>);
    state = upsertAdminRoute(state, { url: 'b:1', routes: [] });
    assert.equal((state.routes as unknown[]).length, 2);
  });

  it('restores only the last url when state already holds two for a module', () => {
    const restored = adminRoutesFromState<Route>({
      routes: [
        entry('conduit-authentication-old:5000', 'authentication', [
          '/authentication/gone',
        ]),
        entry(storageUrl, 'storage', ['/storage/files']),
        entry(authenticationUrl, 'authentication', ['/authentication/users']),
      ],
    });
    assert.equal(restored.length, 2);
    const auth = restored.filter(item => item.moduleName === 'authentication');
    assert.equal(auth.length, 1);
    assert.equal(auth[0].url, authenticationUrl);
    assert.equal(auth[0].routes[0].options.path, '/authentication/users');
  });

  it('reads the payload published on the admin channel', () => {
    const published = JSON.stringify(
      entry(authenticationUrl, 'authentication', ['/authentication/users']),
    );
    const parsed = adminRouteFromBusMessage<Route>(published);
    assert.equal(parsed.ok, true);
    if (!parsed.ok || !parsed.entry) {
      assert.fail('expected a route entry');
    }
    assert.equal(parsed.entry.moduleName, 'authentication');
    assert.equal(parsed.entry.url, authenticationUrl);
    assert.equal(parsed.entry.routes[0].options.path, '/authentication/users');
  });

  it('drops a non-JSON admin bus message', () => {
    const parsed = adminRouteFromBusMessage('reconciling');
    assert.equal(parsed.ok, false);
    if (parsed.ok) return;
    assert.match(parsed.error, /reconciling/);
  });
});

describe('admin route sync from state only adds', () => {
  const state = (...entries: PersistedAdminRoutes<Route>[]) => ({ routes: entries });
  const memory = (urls: string[], modules: string[]) => ({
    hasUrl: (url: string) => urls.includes(url),
    hasModule: (name: string) => modules.includes(name),
  });

  it('adds an entry this core knows nothing about', () => {
    const added = adminRoutesToAdd<Route>(
      state(entry(storageUrl, 'storage', ['/storage/files'])),
      memory([authenticationUrl], ['authentication']),
    );
    assert.deepEqual(
      added.map(e => e.url),
      [storageUrl],
    );
  });

  it('never touches a url that has routes in memory, even if Redis differs', () => {
    assert.deepEqual(
      adminRoutesToAdd<Route>(
        state(entry(storageUrl, 'storage', ['/storage/new'])),
        memory([storageUrl], ['storage']),
      ),
      [],
    );
  });

  it('never moves a module that already has a url here', () => {
    // Redis names another url for storage (e.g. a stale or lost write)
    assert.deepEqual(
      adminRoutesToAdd<Route>(
        state(entry('conduit-storage-old:5000', 'storage', ['/storage/files'])),
        memory([storageUrl], ['storage']),
      ),
      [],
    );
  });

  it('a module with a url here but no routes for it is still not touched', () => {
    assert.deepEqual(
      adminRoutesToAdd<Route>(
        state(entry(storageUrl, 'storage', ['/storage/files'])),
        memory([], ['storage']),
      ),
      [],
    );
  });

  it('entries without a module name are judged by url alone', () => {
    const anonymous = { url: 'x:1', routes: [] } as PersistedAdminRoutes<Route>;
    assert.equal(adminRoutesToAdd<Route>(state(anonymous), memory([], ['x'])).length, 1);
    assert.equal(
      adminRoutesToAdd<Route>(state(anonymous), memory(['x:1'], [])).length,
      0,
    );
  });

  it('empty or missing state adds nothing', () => {
    assert.deepEqual(adminRoutesToAdd(undefined, memory([], [])), []);
    assert.deepEqual(adminRoutesToAdd({}, memory([], [])), []);
    assert.deepEqual(adminRoutesToAdd({ routes: [] }, memory([], [])), []);
  });
});

describe('declared chains in admin route entries', () => {
  const declared = { 'GET /a': ['authMiddleware', 'x'] };
  const base = (): PersistedAdminRoutes<Route> =>
    entry(authenticationUrl, 'authentication', ['/a']);

  it('are stored with the routes and read back; damaged ones read as absent', () => {
    const state = upsertAdminRoute(null, { ...base(), declared });
    assert.deepEqual(adminRoutesFromState(state)[0].declared, declared);
    const damaged = { routes: [{ ...base(), declared: { 'GET /a': [1] } }] };
    assert.deepEqual(adminRoutesFromState(damaged)[0].declared, {});
    const legacy = { routes: [base()] };
    assert.equal(adminRoutesFromState(legacy)[0].declared, undefined);
    const garbage = { routes: [{ ...base(), declared: 'x' }] };
    assert.equal(adminRoutesFromState(garbage)[0].declared, undefined);
  });

  it('reach a core through the bus message', () => {
    const parsed = adminRouteFromBusMessage(JSON.stringify({ ...base(), declared }));
    assert.ok(parsed.ok && parsed.entry?.declared);
    assert.deepEqual(parsed.ok && parsed.entry?.declared, declared);
  });

  it('a different declared chain is a difference; a replay and a legacy caller are not', () => {
    const state = upsertAdminRoute(null, { ...base(), declared });
    assert.equal(isAdminRouteStored(state, { ...base(), declared }), true);
    assert.equal(isAdminRouteStored(state, base()), true);
    assert.equal(
      isAdminRouteStored(state, { ...base(), declared: { 'GET /a': ['x'] } }),
      false,
    );
    const legacy = upsertAdminRoute(null, base());
    assert.equal(isAdminRouteStored(legacy, { ...base(), declared }), false);
  });
});

describe('generations in admin route entries', () => {
  const base = (): PersistedAdminRoutes<Route> =>
    entry(authenticationUrl, 'authentication', ['/a']);

  it('are stored and read back; anything but a positive integer reads as absent', () => {
    const state = upsertAdminRoute(null, { ...base(), generation: 3 });
    assert.equal(adminRoutesFromState(state)[0].generation, 3);
    for (const bad of ['now', 0, -1, 1.5]) {
      const garbage = { routes: [{ ...base(), generation: bad }] };
      assert.equal(adminRoutesFromState(garbage)[0].generation, undefined);
    }
  });

  it('a stamp of the wall-clock version is ignored', () => {
    const old = { routes: [{ ...base(), registeredAt: 5e12 }] };
    assert.equal(adminRoutesFromState(old)[0].generation, undefined);
    assert.equal('registeredAt' in adminRoutesFromState(old)[0], false);
  });

  it('are no change by themselves', () => {
    const state = upsertAdminRoute(null, { ...base(), generation: 1 });
    assert.equal(isAdminRouteStored(state, { ...base(), generation: 2 }), true);
  });
});
