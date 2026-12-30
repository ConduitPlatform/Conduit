import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import { FileResource } from './authz/index.js';
import Storage from './Storage.js';

const EVENT = 'module-connection-update:authorization';

describe('definition of the file resource', () => {
  let emitter: EventEmitter;
  let authorization: {
    active: boolean;
    defineResource: (r: unknown) => Promise<unknown>;
  };
  let defined: unknown[];
  let attempts: number;
  let failures: number;

  const settle = () => new Promise(resolve => setImmediate(resolve));
  const seconds = async (count: number) => {
    for (let i = 0; i < count; i++) {
      mock.timers.tick(1000);
      await settle();
    }
  };

  beforeEach(async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const log = () => {};
    Object.defineProperty(ConduitGrpcSdk, 'Logger', {
      configurable: true,
      value: { log, info: log, warn: log, error: log },
    });
    emitter = new EventEmitter();
    [defined, attempts, failures] = [[], 0, 0];
    authorization = {
      active: false,
      defineResource: async resource => {
        attempts++;
        if (failures-- > 0) throw new Error('Name resolution failed');
        defined.push(resource);
      },
    };
    const sdk = Object.assign(Object.create(ConduitGrpcSdk.prototype), {
      _modules: { authorization },
      _config: { getModuleWatcher: () => emitter },
      monitorModule: async () => {},
    });
    ConfigController.getInstance().config = {
      ...{ active: true, provider: 'none', authorization: { enabled: true } },
    };
    const storage = Object.assign(Object.create(Storage.prototype), { _grpcSdk: sdk });
    // the rest of the configuration plays no part here
    await storage.onConfig().catch(() => {});
  });
  afterEach(() => mock.timers.reset());

  const up = async () => {
    authorization.active = true;
    emitter.emit(EVENT, true);
    await settle();
  };

  it('is repeated until it succeeds', async () => {
    failures = 2;
    await up();
    assert.equal(attempts, 1);
    // after 1 s and 2 s, and not again once it succeeded
    for (const expected of [2, 2, 3, 3, 3]) {
      await seconds(1);
      assert.equal(attempts, expected);
    }
    await seconds(60);
    assert.equal(attempts, 3);
    assert.deepEqual(defined, [FileResource]);
  });

  it('waits for a module that is listed before it serves', async () => {
    emitter.emit(EVENT, false);
    await settle();
    assert.equal(attempts, 0);
    await up();
    assert.deepEqual(defined, [FileResource]);
  });
});
