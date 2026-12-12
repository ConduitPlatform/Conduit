import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { afterEach, describe, it } from 'node:test';
import { ConduitGrpcSdk } from './index.js';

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
  sdks.push(sdk);
  return { sdk, emitter, listed };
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
  it('needs a client', () => {
    const { sdk } = create();
    assert.equal(sdk.isAvailable('storage'), false);
  });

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
  it('onceModuleUp fires once, also when the module is already up', () => {
    const { sdk, emitter } = create();
    sdk.updateModuleHealth('chat', true);
    sdk.createModuleClient('chat', 'localhost:2');
    let calls = 0;
    sdk.onceModuleUp('chat', () => calls++);
    sdk.updateModuleHealth('chat', true);
    assert.equal(calls, 1);

    sdk.updateModuleHealth('chat', false);
    let later = 0;
    sdk.onceModuleUp('chat', () => later++);
    sdk.updateModuleHealth('chat', false); // a down event does not use it up
    assert.equal(later, 0);
    sdk.updateModuleHealth('chat', true);
    sdk.updateModuleHealth('chat', true);
    assert.equal(later, 1);
    assert.equal(emitter.listenerCount('module-connection-update:chat'), 0);
  });

  it('onceModuleUp can be cancelled', () => {
    const { sdk, emitter } = create();
    const cancel = sdk.onceModuleUp('chat', () => assert.fail('cancelled'));
    cancel();
    sdk.updateModuleHealth('chat', true);
    assert.equal(emitter.listenerCount('module-connection-update:chat'), 0);
  });

  it('awaitPeer with a timeout leaves no listener behind', async () => {
    const { sdk, emitter } = create();
    await assert.rejects(sdk.awaitPeer('chat', { timeoutMs: 10 }), /timed out/);
    assert.equal(emitter.listenerCount('module-connection-update:chat'), 0);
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
});
