import { it } from 'node:test';
import assert from 'node:assert/strict';
import ConfigManager from './index.js';
import { ConfigStorage } from './config-storage/index.js';
import { Config } from './models/index.js';

it('configures a package while the config schema is not registered yet', async () => {
  // As after a restart: core knows the database, but it does not answer yet.
  const state: Record<string, string> = {
    'moduleConfigs.admin': JSON.stringify({ port: 3030 }),
    'moduleConfigs.admin:version': '4',
  };
  const grpcSdk = {
    isAvailable: () => true,
    database: {
      findOne: async () => {
        throw new Error('UNAVAILABLE');
      },
    },
    state: {
      getKey: async (key: string) => state[key] ?? null,
      setKey: async (key: string, value: string) => (state[key] = value),
      modifyState: async () => {},
    },
  };
  const storage = Object.assign(Object.create(ConfigStorage.prototype), {
    ...{ grpcSdk, toBeReconciled: [] },
  });
  const manager: ConfigManager = Object.assign(Object.create(ConfigManager.prototype), {
    grpcSdk,
    sdk: { getAdmin: () => ({ registerRoute: () => {} }) },
    _configStorage: storage,
  });
  const forget = () => ((Config as any)._instance = undefined);
  forget();
  const config = await manager.configurePackage('admin', { port: 1, new: true }, {});
  assert.deepEqual(config, { port: 3030, new: true });
  forget();
  await storage.setConfig('admin', JSON.stringify(config));
  assert.equal(state['moduleConfigs.admin:version'], '6');
});
