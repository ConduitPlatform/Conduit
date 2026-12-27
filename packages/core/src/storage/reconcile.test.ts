import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigStorage } from './index.js';
import { Config } from '../models/index.js';

const settle = () => new Promise(resolve => setTimeout(resolve, 20));

// one database for all tests: the model keeps the first one
const rows: Record<string, any> = {};
let failing = false;
Config.getInstance({
  findOne: async (_: string, { name }: any) => {
    if (failing) throw new Error('unavailable');
    return rows[name] ?? null;
  },
  create: async (_: string, doc: any) => (rows[doc.name] = { _id: doc.name, ...doc }),
  findByIdAndUpdate: async (_: string, id: string, doc: any) =>
    Object.assign(rows[id], doc),
} as any);

function configStorage() {
  const keys = new Map<string, string>();
  const grpcSdk = {
    bus: { subscribe: () => undefined, publish: () => undefined },
    state: {
      getKey: async (key: string) => keys.get(key) ?? null,
      setKey: async (key: string, value: string) => void keys.set(key, value),
    },
    isAvailable: () => true,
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
    storage.stop();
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
    storage.stop();
  });
});
