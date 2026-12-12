import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Admin, ConduitGrpcSdk, ConduitRouteActions } from '@conduitplatform/grpc-sdk';
import { RoutingManager } from '../../dist/index.esm.js';

// Core (or the router) being away while a module registers its routes used to end the
// process: the registration is fire-and-forget in every module (the admin routes are
// registered from a constructor) and its rejection was never handled.

const logs: string[] = [];
const logger = {
  log: () => {},
  info: (m: string) => logs.push(`info:${m}`),
  warn: (m: string) => logs.push(`warn:${m}`),
  error: (m: unknown) => logs.push(`error:${(m as Error)?.message ?? m}`),
  verbose: () => {},
  http: () => {},
  debug: () => {},
} as any;
const sdk = new ConduitGrpcSdk('localhost:1', 'tester', false, logger);

const unavailable = () =>
  Object.assign(new Error('UNAVAILABLE: ECONNREFUSED'), { code: 14 });
const tick = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function manager(kind: 'admin' | 'client', routerName: string, failures: number) {
  const router: any = kind === 'admin' ? Object.create(Admin.prototype) : {};
  const calls: any[][] = [];
  let remaining = failures;
  router.register = async (paths: any[]) => {
    calls.push(paths);
    if (remaining > 0) {
      remaining--;
      throw unavailable();
    }
    return {};
  };
  const m = new RoutingManager(router, {} as any);
  m.route(
    { path: `/${routerName}`, action: ConduitRouteActions.GET, name: routerName } as any,
    { name: 'R', fields: 'String' } as any,
    async () => 'ok',
  );
  return { m, calls, fail: (n: number) => (remaining = n) };
}

describe('route registration while the receiver is down', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(() => {
    RoutingManager.resetRegistrations();
    RoutingManager.grpcSdk = sdk;
    (RoutingManager as any).ClientController = { setRoutes: () => {} };
    (RoutingManager as any).AdminController = { setRoutes: () => {} };
    logs.length = 0;
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });
  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    RoutingManager.resetRegistrations();
  });

  it('does not reject, retries, succeeds later, and logs one outage and one recovery', async () => {
    const { m, calls } = manager('admin', 'GetFiles', 1);
    // what every module does: not awaited
    const first = m.registerRoutes();
    assert.equal(await first, false); // the first attempt failed, retries are on their way
    await tick(700); // 500ms backoff
    assert.equal(calls.length, 2);
    assert.deepEqual(
      logs.map(l => l.split(':')[0]),
      ['warn', 'info'],
    );
    assert.match(logs[0], /Failed to register admin routes with core/);
    assert.match(logs[1], /Registered admin routes with core after 1 failed/);
    await tick(20);
    assert.deepEqual(unhandled, []);
  });

  it('succeeds at once, silently, when the receiver is up', async () => {
    const { m, calls } = manager('client', 'GetFiles', 0);
    assert.equal(await m.registerRoutes(), true);
    assert.equal(calls.length, 1);
    assert.deepEqual(logs, []);
  });

  it('stops retrying when shutdown begins', async () => {
    const { m, calls } = manager('admin', 'GetFiles', 1_000_000);
    await m.registerRoutes();
    RoutingManager.beginShutdown();
    await tick(700);
    assert.equal(calls.length, 1); // the retry noticed the shutdown instead of trying again
    assert.deepEqual(unhandled, []);
  });

  it('a newer registration of the same manager takes over from the older retries', async () => {
    const { m, calls, fail } = manager('admin', 'GetFiles', 1_000_000);
    await m.registerRoutes();
    fail(0);
    assert.equal(await m.registerRoutes(), true);
    await tick(700);
    assert.equal(calls.length, 2); // the old loop did not register again
  });

  it('a retry of an older manager never puts its routes over a newer manager that registered', async () => {
    // modules build a new manager on every config update; the receiver keeps what it got last
    let stored: string[] = [];
    let down = true;
    const build = (names: string[]) => {
      const router: any = Object.create(Admin.prototype);
      router.register = async (paths: any[]) => {
        if (down) throw unavailable();
        stored = paths.map(p => p.options.path);
        return {};
      };
      const m = new RoutingManager(router, {} as any);
      for (const n of names) {
        m.route(
          { path: `/${n}`, action: ConduitRouteActions.GET, name: n } as any,
          { name: 'R', fields: 'String' } as any,
          async () => 'ok',
        );
      }
      return m;
    };
    const older = build(['a', 'teams']);
    assert.equal(await older.registerRoutes(), false);
    await tick(700); // its first retry (500ms) failed, the next one is due at 1.5s
    down = false;
    const newer = build(['a']); // config update: teams switched off
    assert.equal(await newer.registerRoutes(), true);
    assert.deepEqual(stored, ['/a']);
    await tick(1000); // the older manager's retry is due now
    assert.deepEqual(stored, ['/a']);
  });

  it('a manager with other routes keeps retrying when another one registered', async () => {
    const files = manager('admin', 'GetFiles', 1);
    const other = manager('admin', 'GetOther', 0);
    assert.equal(await files.m.registerRoutes(), false);
    assert.equal(await other.m.registerRoutes(), true);
    await tick(700);
    assert.equal(files.calls.length, 2);
  });

  it('replays what each live manager registered last, once, and skips stale managers', async () => {
    const stale = manager('admin', 'GetFiles', 0);
    const rebuilt = manager('admin', 'GetFiles', 0); // a config update built a new manager
    const client = manager('client', 'Upload', 0);
    await stale.m.registerRoutes();
    await rebuilt.m.registerRoutes();
    await client.m.registerRoutes();
    await RoutingManager.replayAll('admin');
    assert.equal(stale.calls.length, 1);
    assert.equal(rebuilt.calls.length, 2);
    assert.equal(client.calls.length, 1); // the router is not told about a core event
    assert.equal(RoutingManager.hasRegistered('client'), true);
    await RoutingManager.replayAll('client');
    assert.equal(client.calls.length, 2);
    assert.equal(rebuilt.calls.length, 2);
    await RoutingManager.replayAll();
    assert.equal(rebuilt.calls.length, 3);
    assert.equal(client.calls.length, 3);
  });

  it('a replay that meets a receiver that is still down retries in the background', async () => {
    const { m, calls, fail } = manager('admin', 'GetFiles', 0);
    await m.registerRoutes();
    fail(1);
    await RoutingManager.replayAll();
    assert.equal(calls.length, 2);
    await tick(700);
    assert.equal(calls.length, 3);
    assert.deepEqual(unhandled, []);
  });

  it('does not replay during shutdown', async () => {
    const { m, calls } = manager('admin', 'GetFiles', 0);
    await m.registerRoutes();
    RoutingManager.beginShutdown();
    await RoutingManager.replayAll();
    assert.equal(calls.length, 1);
  });
});
