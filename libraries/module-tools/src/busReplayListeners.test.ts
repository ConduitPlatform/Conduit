import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ManagedModule } from '../dist/index.esm.js';

process.env.CONDUIT_SERVER = '127.0.0.1:1';
process.env.GRPC_KEY = process.env.GRPC_KEY || 'x'.repeat(64);

/** A module started up to (not including) registration, with core and the bus stubbed. */
async function startModule(name: string) {
  class M extends (ManagedModule as any) {
    constructor() {
      super(name);
    }
    async onServerStart() {}
  }
  const m: any = new M();
  const sdk = m.grpcSdk;
  const subscribed: string[] = [];
  const unsubscribed: string[] = [];
  const fakeBus = {
    subscribe: (channel: string) => subscribed.push(channel),
    unsubscribe: (id: string) => unsubscribed.push(id),
    publish() {},
  };
  sdk._config = {
    getModuleWatcher: () => new EventEmitter(),
    registerModule: async () => {},
  };
  sdk.initialize = async () => {};
  // the bus exists only once initializeEventBus ran, as in a real start
  sdk.initializeEventBus = async () => {
    sdk._eventBus = fakeBus;
    return fakeBus;
  };
  m.initialize = () => {};
  m.createGrpcServer = async () => {};
  m.startGrpcServer = async () => {};
  m.handleConfigSyncUpdate = async () => {};
  m.registerMetrics = async () => {};
  m.initializeMetrics = async () => {};
  // stop before registration: the module under test is wired, not activated
  let stop = false;
  Object.defineProperty(m, 'shuttingDown', { get: () => stop });
  m.preRegister = async () => {
    stop = true;
  };
  await m.start();
  return { m, subscribed, unsubscribed };
}

describe('bus replay listeners', () => {
  it('a module is subscribed to core and router requests once its bus exists', async () => {
    const { subscribed } = await startModule('storage');
    assert.deepEqual(subscribed.sort(), ['core:replay-requested', 'router:started']);
  });

  it('the router module listens to core only', async () => {
    const { subscribed } = await startModule('router');
    assert.deepEqual(subscribed, ['core:replay-requested']);
  });

  it('installs once, and not for a module that is shutting down', async () => {
    const { m, subscribed } = await startModule('storage');
    m.installBusReplayListeners();
    assert.equal(subscribed.length, 2);
    // a module that began shutting down subscribes to nothing
    const down = await startModule('chat');
    down.subscribed.length = 0;
    down.m._busListenersInstalled = false;
    down.m.installBusReplayListeners();
    assert.equal(down.subscribed.length, 0);
  });
});
