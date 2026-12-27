import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ConfigStorage } from './index.js';
import { Config } from '../models/index.js';

const log = () => {};
Object.defineProperty(ConduitGrpcSdk, 'Logger', { value: { log, error: log } });
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

// one database for all tests: the model keeps the first one
const rows: Record<string, any> = {};
let failing = false;
let pending: Promise<void> | undefined;
const database = {
  findOne: async (_: string, { name }: any) => {
    if (failing) throw new Error('unavailable');
    return rows[name] ?? null;
  },
  findMany: async () => Object.values(rows),
  create: async (_: string, doc: any) => (rows[doc.name] = { _id: doc.name, ...doc }),
  findByIdAndUpdate: async (_: string, id: string, doc: any) => {
    await pending;
    return Object.assign(rows[id], doc);
  },
} as any;
Config.getInstance(database);

function configStorage() {
  const keys = new Map<string, string>();
  const grpcSdk = {
    bus: { subscribe: () => undefined, publish: () => undefined },
    state: {
      getKey: async (key: string) => keys.get(key) ?? null,
      setKey: async (key: string, value: string) => void keys.set(key, value),
    },
    isAvailable: () => true,
    database,
  };
  return new ConfigStorage({} as any, grpcSdk as any, {} as any);
}

describe('writing saved configs to the database', () => {
  it('keeps a config that is saved while others are written', async () => {
    const storage = configStorage();
    await storage.setConfig('router', '{"a":1}');
    await storage.setConfig('storage', '{"active":false}');
    // passed the wait for a reconcile just before one starts
    const saved = storage.setConfig('storage', '{"active":true}');
    await Promise.resolve();
    storage.reconcile();
    await saved;
    await settle();
    if (storage.toBeReconciled.length > 0) storage.reconcile();
    await settle();
    assert.deepEqual(rows.storage.config, { active: true });
  });

  it('writes what could not be written the next time', async () => {
    const storage = configStorage();
    await storage.setConfig('router', '{"a":1}');
    failing = true;
    storage.reconcile();
    await settle();
    assert.deepEqual(storage.toBeReconciled, ['router']);
    failing = false;
    storage.reconcile();
    await settle();
    assert.deepEqual(rows.router.config, { a: 1 });
  });

  it('does not start again before everything is written', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const storage = configStorage();
    storage.reconcileMonitor();
    let written = () => {};
    pending = new Promise(resolve => (written = resolve));
    await storage.setConfig('router', '{"a":2}');
    t.mock.timers.tick(1800);
    await settle();
    storage.toBeReconciled.push('router');
    t.mock.timers.tick(1800);
    assert.deepEqual(storage.toBeReconciled, ['router']);
    pending = undefined;
    written();
    await settle();
    t.mock.timers.tick(1800);
    assert.deepEqual(storage.toBeReconciled, []);
    await settle();
  });
});
