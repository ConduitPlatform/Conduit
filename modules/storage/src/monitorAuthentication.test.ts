import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';

const EVENT = 'module-connection-update:authentication';
const [SERVING, UNKNOWN] = [1, 0];

// `Storage` registers most of its routes only while authentication serves.
describe('monitorModule', () => {
  let emitter: EventEmitter;
  let authentication: { active: boolean; status: number; healthClient: object };
  let sdk: ConduitGrpcSdk;
  let seen: boolean[];
  const callback = (serving: boolean) => void seen.push(serving);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const seconds = async (count: number) => {
    for (let i = 0; i < count; i++) {
      mock.timers.tick(1000);
      await settle();
    }
  };

  beforeEach(() => {
    mock.timers.enable({ apis: ['setInterval'] });
    seen = [];
    emitter = new EventEmitter();
    const healthClient = {
      check: mock.fn(async () => ({ status: authentication.status })),
    };
    // core lists it, as it does not know yet that it was replaced
    authentication = { active: true, status: UNKNOWN, healthClient };
    sdk = Object.assign(Object.create(ConduitGrpcSdk.prototype), {
      _modules: { authentication },
      _config: { getModuleWatcher: () => emitter },
    });
  });
  afterEach(() => mock.timers.reset());

  const checks = () => (authentication.healthClient as any).check.mock.callCount();

  it('reports a listed module once it has started, also without an update', async () => {
    sdk.monitorModule('authentication', callback, false);
    await settle();
    await seconds(3);
    assert.deepEqual(seen, [false]);
    authentication.status = SERVING;
    await seconds(3);
    assert.deepEqual(seen, [false, true]);
    const count = checks();
    await seconds(3);
    assert.equal(checks(), count);
    assert.equal(emitter.listenerCount(EVENT), 1);
  });

  it('reports it once if an update comes', async () => {
    sdk.monitorModule('authentication', callback, false);
    await settle();
    emitter.emit(EVENT, false);
    authentication.status = SERVING;
    emitter.emit(EVENT, true);
    await seconds(3);
    assert.deepEqual(seen, [false, false, true]);
  });

  it('asks no more after its connection was closed', async () => {
    sdk.monitorModule('authentication', callback, false);
    await settle();
    authentication.active = false;
    authentication.status = SERVING;
    await seconds(3);
    assert.deepEqual(seen, [false]);
    assert.equal(checks(), 2);
    authentication.active = true;
    emitter.emit(EVENT, true);
    assert.deepEqual(seen, [false, true]);
  });

  it('asks no more after unmonitorModule', async () => {
    sdk.monitorModule('authentication', callback, false);
    await settle();
    sdk.unmonitorModule('authentication');
    authentication.status = SERVING;
    await seconds(3);
    assert.deepEqual(seen, [false]);
    assert.equal(checks(), 2);
  });
});
