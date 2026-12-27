import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { afterEach, describe, it } from 'node:test';
import { ConduitGrpcSdk } from './index.js';
import { Backoff } from './utilities/backoff.js';

const quiet = {
  log: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  verbose: () => {},
  http: () => {},
} as any;

const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));

const sdks: ConduitGrpcSdk[] = [];
const names = ['storage', 'communications', 'email', 'sms', 'pushNotifications', 'chat'];

function create(self = 'me') {
  const sdk = new ConduitGrpcSdk('localhost:1', self, false, quiet);
  const emitter = new EventEmitter();
  const listed: any[] = [];
  (sdk as any)._config = {
    getModuleWatcher: () => emitter,
    moduleList: async () => listed,
  };
  // peers in these tests have no server: their own health answer is injected
  const peer = { result: 'serving' as string, asked: 0 };
  (sdk as any).checkPeerDirectly = async () => {
    peer.asked++;
    return peer.result;
  };
  sdks.push(sdk);
  return { sdk, emitter, listed, peer };
}

afterEach(() => {
  for (const sdk of sdks.splice(0)) {
    for (const n of names.concat('me')) sdk.getModule(n)?.closeConnection();
  }
});

const entry = (moduleName: string, serving: boolean) => ({
  moduleName,
  url: `localhost:${moduleName.length + 1}`,
  serving,
});

function record(emitter: EventEmitter, name: string) {
  const events: boolean[] = [];
  emitter.on(`module-connection-update:${name}`, (s: boolean) => events.push(s));
  return events;
}

describe('isAvailable', () => {
  it('follows the serving flag core reported, and a closed channel', () => {
    const { sdk } = create();
    sdk.createModuleClient('storage', 'localhost:2');
    assert.equal(sdk.isAvailable('storage'), true); // no flag: channel state
    sdk.updateModuleHealth('storage', false);
    assert.equal(sdk.isAvailable('storage'), false);
    sdk.updateModuleHealth('storage', true);
    assert.equal(sdk.isAvailable('storage'), true);
    sdk.getModule('storage')!.closeConnection();
    assert.equal(sdk.isAvailable('storage'), false);
  });

  it('updateModuleHealth records and emits', () => {
    const { sdk, emitter } = create();
    const events = record(emitter, 'storage');
    sdk.updateModuleHealth('storage', true);
    sdk.updateModuleHealth('storage', true);
    assert.deepEqual(events, [true, true]);
  });
});

describe('initializeModules', () => {
  it('creates no client to the module itself and records what is not serving', async () => {
    const { sdk, listed } = create('storage');
    listed.push(entry('storage', true), entry('chat', false));
    await sdk.initializeModules();
    assert.equal(sdk.getModule('storage'), undefined);
    assert.equal(sdk.isAvailable('storage'), false);
    assert.ok(sdk.getModule('chat'));
    assert.equal(sdk.isAvailable('chat'), false);
  });

  it('does not report a module available that core lists as serving', async () => {
    const { sdk, listed } = create();
    listed.push(entry('chat', true));
    await sdk.initializeModules();
    assert.equal(sdk.isAvailable('chat'), true);
  });
});

describe('module list handler', () => {
  const update = (sdk: ConduitGrpcSdk, emitter: EventEmitter, list: any[]) =>
    (sdk as any).onModuleList(list, emitter);

  it('keeps the client of a module that is not serving or absent, and says so once', () => {
    const { sdk, emitter } = create();
    const events = record(emitter, 'chat');
    update(sdk, emitter, [entry('chat', true)]);
    const client = sdk.getModule('chat')!;
    assert.equal(sdk.isAvailable('chat'), true);

    update(sdk, emitter, [entry('chat', false)]);
    update(sdk, emitter, []);
    update(sdk, emitter, []);
    assert.equal(sdk.getModule('chat'), client);
    assert.equal(client.closed, false);
    assert.equal(sdk.isAvailable('chat'), false);

    update(sdk, emitter, [entry('chat', true)]);
    assert.equal(sdk.getModule('chat'), client);
    assert.equal(sdk.isAvailable('chat'), true);
    assert.deepEqual(events, [true, false, true]);
  });

  it('moves a client to a new address, and only then', () => {
    const { sdk, emitter } = create();
    update(sdk, emitter, [entry('chat', true)]);
    const client = sdk.getModule('chat')!;
    const channel = (client as any).channel;
    update(sdk, emitter, [entry('chat', true)]);
    assert.equal((client as any).channel, channel);
    update(sdk, emitter, [{ ...entry('chat', true), url: 'localhost:9' }]);
    assert.notEqual((client as any).channel, channel);
    assert.equal(client.serviceUrl, 'localhost:9');
    assert.equal(client.closed, false);
  });

  it('ignores the module itself', () => {
    const { sdk, emitter } = create('chat');
    update(sdk, emitter, [entry('chat', true)]);
    assert.equal(sdk.getModule('chat'), undefined);
  });

  it('the communications module itself keeps no clients to its own legacy names', () => {
    const { sdk, emitter } = create('communications');
    update(sdk, emitter, [entry('communications', true), entry('chat', true)]);
    assert.equal(sdk.getModule('communications'), undefined);
    for (const n of ['email', 'sms', 'pushNotifications']) {
      assert.equal(sdk.getModule(n), undefined);
    }
    assert.ok(sdk.getModule('chat'));
  });

  it('does not close the legacy communications clients, and dedups their events', () => {
    const { sdk, emitter } = create();
    const email = record(emitter, 'email');
    update(sdk, emitter, [entry('communications', true)]);
    const legacy = sdk.getModule('email')!;
    assert.ok(legacy);
    assert.equal(sdk.isAvailable('email'), true);
    update(sdk, emitter, [entry('communications', true)]);
    update(sdk, emitter, [entry('communications', false)]);
    update(sdk, emitter, []);
    assert.equal(sdk.getModule('email'), legacy);
    assert.equal(legacy.closed, false);
    assert.equal(sdk.isAvailable('email'), false);
    assert.deepEqual(email, [true, false]);
  });
});

describe('peer waiting', () => {
  it('onceModuleUp fires once, also when the module is already up', async () => {
    const { sdk, emitter } = create();
    sdk.updateModuleHealth('chat', true);
    sdk.createModuleClient('chat', 'localhost:2');
    let calls = 0;
    sdk.onceModuleUp('chat', () => calls++);
    sdk.updateModuleHealth('chat', true);
    await tick();
    assert.equal(calls, 1);

    sdk.updateModuleHealth('chat', false);
    let later = 0;
    sdk.onceModuleUp('chat', () => later++);
    sdk.updateModuleHealth('chat', false); // a down event does not use it up
    await tick();
    assert.equal(later, 0);
    sdk.updateModuleHealth('chat', true);
    sdk.updateModuleHealth('chat', true);
    await tick();
    assert.equal(later, 1);
    assert.equal(emitter.listenerCount('module-connection-update:chat'), 0);
  });

  it('onceModuleUp can be cancelled', async () => {
    const { sdk, emitter } = create();
    const cancel = sdk.onceModuleUp('chat', () => assert.fail('cancelled'));
    cancel();
    sdk.updateModuleHealth('chat', true);
    await tick();
    assert.equal(emitter.listenerCount('module-connection-update:chat'), 0);
  });

  it('awaitPeer waits for the peer itself, not only core flag', async () => {
    const { sdk, emitter, peer } = create();
    sdk.createModuleClient('chat', 'localhost:2');
    sdk.updateModuleHealth('chat', true);
    peer.result = 'unreachable'; // core still lists it, it is restarting
    let done = false;
    const wait = sdk.awaitPeer('chat').then(() => (done = true));
    await tick(30);
    assert.equal(done, false);
    assert.ok(peer.asked >= 1);
    peer.result = 'serving';
    sdk.updateModuleHealth('chat', true); // a repeated report re-checks right away
    await wait;
    assert.equal(emitter.listenerCount('module-connection-update:chat'), 0);
  });

  it('awaitPeer with a timeout rejects while the peer does not answer, leaving nothing behind', async () => {
    const { sdk, emitter, peer } = create();
    sdk.createModuleClient('chat', 'localhost:2');
    sdk.updateModuleHealth('chat', true);
    peer.result = 'not-serving';
    await assert.rejects(sdk.awaitPeer('chat', { timeoutMs: 30 }), /timed out/);
    assert.equal(emitter.listenerCount('module-connection-update:chat'), 0);
    const asked = peer.asked;
    await tick(30);
    assert.equal(peer.asked, asked); // the cancelled wait stopped asking
  });

  it('awaitPeer resolves on the serving event', async () => {
    const { sdk } = create();
    sdk.createModuleClient('chat', 'localhost:2');
    sdk.updateModuleHealth('chat', false);
    const wait = sdk.awaitPeer('chat');
    sdk.updateModuleHealth('chat', false);
    sdk.updateModuleHealth('chat', true);
    await wait;
  });

  it("watchPeer starts from core's report and leaves no listener once disposed", async () => {
    const { sdk, emitter } = create();
    sdk.createModuleClient('chat', 'localhost:2');
    sdk.updateModuleHealth('chat', false);
    const seen: boolean[] = [];
    const dispose = sdk.watchPeer('chat', s => seen.push(s));
    await tick();
    assert.deepEqual(seen, [false]);
    sdk.updateModuleHealth('chat', true);
    assert.deepEqual(seen, [false, true]);
    dispose();
    assert.equal(emitter.listenerCount('module-connection-update:chat'), 0);

    // disposed before the initial state was read
    const early = sdk.watchPeer('chat', () => assert.fail('disposed'));
    early();
    await tick();
    assert.equal(emitter.listenerCount('module-connection-update:chat'), 0);
  });

  it('oncePeerUp reports a failing callback instead of leaving it unhandled', async () => {
    const { sdk } = create();
    sdk.createModuleClient('chat', 'localhost:2');
    sdk.updateModuleHealth('chat', true);
    const errors: unknown[] = [];
    const logger = ConduitGrpcSdk.Logger as any;
    const original = logger.error;
    logger.error = (e: unknown) => errors.push(e);
    try {
      sdk.oncePeerUp('chat', async () => {
        throw new Error('boom');
      });
      await tick(20);
    } finally {
      logger.error = original;
    }
    assert.equal(errors.length, 1);
  });

  it('oncePeerUp repeats a failing callback until it succeeds if asked to', async t => {
    const { sdk } = create();
    sdk.createModuleClient('chat', 'localhost:2');
    sdk.updateModuleHealth('chat', true);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    const calls = { failing: 0, disposed: 0 };
    sdk.oncePeerUp(
      'chat',
      async () => {
        if (++calls.failing < 3) throw new Error('not resolvable yet');
      },
      { retry: true },
    );
    const dispose = sdk.oncePeerUp(
      'chat',
      async () => {
        calls.disposed++;
        throw new Error('not resolvable yet');
      },
      { retry: true },
    );
    await settle();
    assert.deepEqual(calls, { failing: 1, disposed: 1 });
    dispose();
    // after 1 s and 2 s, and not again once it succeeded
    for (const expected of [2, 2, 3, 3, 3]) {
      t.mock.timers.tick(1_000);
      await settle();
      assert.deepEqual(calls, { failing: expected, disposed: 1 });
    }
    t.mock.timers.tick(120_000);
    await settle();
    assert.deepEqual(calls, { failing: 3, disposed: 1 });
  });
});

function createLogging() {
  const lines: string[] = [];
  const rec = (level: string) => (m: unknown) => {
    lines.push(`${level}: ${(m as Error)?.message ?? m}`);
  };
  const logger = {
    log: rec('log'),
    info: rec('info'),
    warn: rec('warn'),
    error: rec('error'),
    verbose: rec('verbose'),
    http: rec('http'),
  } as any;
  const sdk = new ConduitGrpcSdk('localhost:1', 'me', false, logger);
  const core = { opened: 0, checks: [] as (() => Promise<number>)[], calls: 0 };
  (sdk as any)._core = {
    openConnection: () => core.opened++,
    check: () => {
      core.calls++;
      return (core.checks.shift() ?? (async () => 1))();
    },
  };
  (sdk as any).newCoreBackoff = () => new Backoff(1, 2);
  return { sdk, core, lines };
}

describe('connectToCore', () => {
  it('logs the wait and the connection when it is not a recycle', async () => {
    const { sdk, lines } = createLogging();
    await sdk.connectToCore();
    assert.deepEqual(lines, [
      'log: Waiting for Core...',
      'log: Core connection established',
    ]);
  });

  it('says nothing when core answers promptly after a recycle', async () => {
    const { sdk, lines } = createLogging();
    await sdk.connectToCore({ quiet: true, onSlow: () => assert.fail('prompt') });
    assert.deepEqual(lines, []);
  });

  it('reports what it held back when the first attempt fails', async () => {
    const { sdk, core, lines } = createLogging();
    core.checks.push(async () => {
      throw new Error('down');
    });
    let slow = 0;
    await sdk.connectToCore({ quiet: true, onSlow: () => slow++ });
    assert.equal(slow, 1);
    assert.deepEqual(lines, [
      'log: Waiting for Core...',
      'log: Core connection established',
    ]);
  });

  it('reports when core does not answer within the quiet period', async () => {
    const { sdk, core, lines } = createLogging();
    (sdk as any).quietReconnectMs = 5;
    core.checks.push(() => new Promise(resolve => setTimeout(() => resolve(1), 30)));
    let slow = 0;
    await sdk.connectToCore({ quiet: true, onSlow: () => slow++ });
    assert.equal(slow, 1);
    assert.deepEqual(lines, [
      'log: Waiting for Core...',
      'log: Core connection established',
    ]);
  });
});

describe('onReRegistered', () => {
  it('calls the listener on each re-registration until removed, never after shutdown began', () => {
    const { sdk, emitter } = create();
    let calls = 0;
    const infos: boolean[] = [];
    const off = sdk.onReRegistered(info => {
      calls++;
      infos.push(info.replayNeeded);
    });
    emitter.emit('module-re-registered', { replayNeeded: false });
    emitter.emit('module-re-registered', { replayNeeded: true });
    assert.equal(calls, 2);
    assert.deepEqual(infos, [false, true]);
    off();
    emitter.emit('module-re-registered');
    assert.equal(calls, 2);
    sdk.onReRegistered(() => calls++);
    (sdk as any)._config.beginShutdown = () => {};
    sdk.beginShutdown();
    assert.equal(sdk.shuttingDown, true);
    emitter.emit('module-re-registered');
    assert.equal(calls, 2);
  });

  it('logs a throwing listener instead of breaking the emitter', () => {
    const { sdk, emitter } = create();
    let later = 0;
    sdk.onReRegistered(() => {
      throw new Error('listener bug');
    });
    sdk.onReRegistered(() => later++);
    emitter.emit('module-re-registered');
    assert.equal(later, 1);
  });
});

describe('beginShutdown', () => {
  it('is idempotent and passes on to the config once', () => {
    const { sdk } = createLogging();
    let calls = 0;
    (sdk as any)._config = { beginShutdown: () => calls++ };
    sdk.beginShutdown();
    sdk.beginShutdown();
    assert.equal(calls, 1);
  });

  it('does not reconnect to core, re-register or reopen the stream afterwards', async () => {
    const { sdk, core, lines } = createLogging();
    const calls = { reRegister: 0, watch: 0 };
    (sdk as any)._config = {
      beginShutdown: () => {},
      openConnection: () => {},
      reRegister: async () => calls.reRegister++,
      watchModules: async () => calls.watch++,
    };
    (sdk as any)._initialized = true;
    sdk.beginShutdown();
    (sdk as any).recoverCoreConnection();
    (sdk as any)._initialize();
    await tick(10);
    assert.equal(core.calls, 0);
    assert.deepEqual(calls, { reRegister: 0, watch: 0 });
    assert.deepEqual(lines, []);
  });

  it('lets a wait for core that is already running end quietly', async () => {
    const { sdk, core, lines } = createLogging();
    core.checks.push(
      async () => 0,
      async () => 0,
    );
    let done = false;
    const wait = sdk.connectToCore().then(() => (done = true));
    await tick(2);
    sdk.beginShutdown();
    await wait;
    assert.equal(done, true);
    assert.equal(lines.includes('log: Core connection established'), false);
  });
});
