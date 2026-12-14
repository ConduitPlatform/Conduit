import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { EventRelay } from '../models/index.js';
import { EventRelayManager } from './EventRelayManager.js';
import { RECONCILE_INTERVAL_MS } from './constants.js';

describe('EventRelayManager background reconcile', () => {
  const warnings: string[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  const original = (EventRelay as any).getInstance;
  let dbDown = false;
  let busHandler: ((m: string) => void) | undefined;

  const manager = () =>
    new EventRelayManager(
      {
        bus: {
          subscribe: (_c: string, h: (m: string) => void) => {
            busHandler = h;
          },
          unsubscribe: () => {},
          publish: () => {},
          subscribeAck: async () => {},
        },
      } as any,
      async () => true,
      { getLocalRoomUserIds: async () => [], getLocalRoomsWithPrefix: async () => [] },
    );

  beforeEach(() => {
    warnings.length = 0;
    unhandled.length = 0;
    dbDown = false;
    mock.method(ConduitGrpcSdk.Logger, 'warn', (m: string) => warnings.push(m));
    (EventRelay as any).getInstance = () => ({
      findMany: async () => {
        if (dbDown) throw new Error('findMany UNAVAILABLE: ECONNREFUSED');
        return [];
      },
    });
    process.on('unhandledRejection', onUnhandled);
    mock.timers.enable({ apis: ['setInterval'] });
  });

  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
    process.off('unhandledRejection', onUnhandled);
    (EventRelay as any).getInstance = original;
  });

  const flush = () => new Promise<void>(resolve => setImmediate(resolve));

  it('does not reject unhandled when the periodic reconcile hits a database outage', async () => {
    const m = manager();
    await m.start();
    dbDown = true;
    mock.timers.tick(RECONCILE_INTERVAL_MS);
    await flush();
    await m.stop();
    assert.deepEqual(unhandled, []);
    assert.equal(warnings.length, 1);
  });

  it('does not reject unhandled when a refresh message hits a database outage', async () => {
    const m = manager();
    await m.start();
    dbDown = true;
    busHandler!('{}');
    await flush();
    await m.stop();
    assert.deepEqual(unhandled, []);
    assert.equal(warnings.length, 1);
  });

  it('starts even when the first read fails and recovers on the next tick', async () => {
    dbDown = true;
    const m = manager();
    await m.start();
    dbDown = false;
    mock.timers.tick(RECONCILE_INTERVAL_MS);
    await flush();
    await m.stop();
    assert.deepEqual(unhandled, []);
    assert.equal(warnings.length, 1);
  });
});
