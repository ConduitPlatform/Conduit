import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getConfigImportRoute } from '../dist/admin/routes/ConfigImport.route.js';
import { getStateImportRoute } from '../dist/admin/routes/StateImport.route.js';

const superAdmin = { context: { admin: { isSuperAdmin: true } } };

function setup(stored: Record<string, object>) {
  const persisted: Record<string, object> = {};
  const sentToModules: Record<string, string> = {};
  const adminSet: object[] = [];
  const configManager = {
    get: async (name: string) => stored[name],
    set: async (name: string, config: object) => {
      persisted[name] = config;
    },
    adminModule: {
      setConfig: async (config: object) => {
        adminSet.push(config);
        return { ...config, normalized: true };
      },
    },
  };
  const grpcSdk = {
    state: { getState: async () => undefined },
    getModuleClient: (name: string) =>
      name === 'authentication'
        ? {
            setConfig: async ({ newConfig }: { newConfig: string }) => {
              sentToModules[name] = newConfig;
              return {
                updatedConfig: JSON.stringify({
                  ...JSON.parse(newConfig),
                  applied: true,
                }),
              };
            },
          }
        : undefined,
  };
  return {
    admin: { grpcSdk, configManager } as never,
    persisted,
    sentToModules,
    adminSet,
  };
}

const storedConfigs = {
  authentication: { google: { clientSecret: 'stored-secret', clientId: 'id' } },
  admin: { auth: { tokenSecret: 'stored-token-secret', tokenExpirationTime: 1 } },
};

describe('config import', () => {
  it('restores redacted values before sending and persists the module result', async () => {
    const { admin, persisted, sentToModules } = setup(storedConfigs);
    const route = getConfigImportRoute(admin);
    const response = await route.executeRequest({
      ...superAdmin,
      params: {
        config: {
          modules: {
            authentication: {
              google: { clientSecret: '[REDACTED]', clientId: 'new-id' },
            },
          },
        },
      },
    } as never);
    assert.deepEqual(response.results.authentication, { success: true });
    const sent = JSON.parse(sentToModules.authentication);
    assert.equal(sent.google.clientSecret, 'stored-secret');
    assert.equal(sent.google.clientId, 'new-id');
    assert.equal((persisted.authentication as any).applied, true);
    assert.equal((persisted.authentication as any).google.clientSecret, 'stored-secret');
  });

  it('restores the admin config and persists what the admin module returns', async () => {
    const { admin, persisted, adminSet } = setup(storedConfigs);
    const route = getConfigImportRoute(admin);
    await route.executeRequest({
      ...superAdmin,
      params: {
        config: {
          modules: {
            admin: { auth: { tokenSecret: '[REDACTED]', tokenExpirationTime: 5 } },
          },
        },
      },
    } as never);
    assert.equal((adminSet[0] as any).auth.tokenSecret, 'stored-token-secret');
    assert.equal((persisted.admin as any).normalized, true);
  });

  it('rejects the import when a placeholder has no stored value', async () => {
    const { admin, persisted, sentToModules } = setup({
      authentication: { google: { clientSecret: '', clientId: 'id' } },
    });
    const route = getConfigImportRoute(admin);
    await assert.rejects(
      route.executeRequest({
        ...superAdmin,
        params: {
          config: {
            modules: {
              authentication: { google: { clientSecret: '[REDACTED]', clientId: 'id' } },
            },
          },
        },
      } as never),
      /redacted placeholder values \(modules: authentication\)/,
    );
    assert.deepEqual(persisted, {});
    assert.deepEqual(sentToModules, {});
  });
});

describe('state import', () => {
  it('restores redacted config values before sending and persisting', async () => {
    const { admin, persisted, sentToModules } = setup(storedConfigs);
    const route = getStateImportRoute(admin);
    const response = await route.executeRequest({
      ...superAdmin,
      params: {
        configs: {
          modules: {
            authentication: { google: { clientSecret: '[REDACTED]', clientId: 'id' } },
          },
        },
      },
    } as never);
    assert.deepEqual(response.configResults.authentication, { success: true });
    assert.equal(
      JSON.parse(sentToModules.authentication).google.clientSecret,
      'stored-secret',
    );
    assert.equal((persisted.authentication as any).applied, true);
  });

  it('rejects the import when a placeholder cannot be restored', async () => {
    const { admin, persisted, sentToModules } = setup({});
    const route = getStateImportRoute(admin);
    await assert.rejects(
      route.executeRequest({
        ...superAdmin,
        params: {
          configs: {
            modules: { authentication: { google: { clientSecret: '[REDACTED]' } } },
          },
        },
      } as never),
      /redacted placeholder values/,
    );
    assert.deepEqual(persisted, {});
    assert.deepEqual(sentToModules, {});
  });
});

describe('state import of the core config', () => {
  it('skips it and imports the rest', async () => {
    const { admin, persisted } = setup(storedConfigs);
    const route = getStateImportRoute(admin);
    const response = await route.executeRequest({
      ...superAdmin,
      params: {
        configs: {
          modules: {
            // a placeholder that the skipped core config cannot restore
            core: { env: 'production', secret: '[REDACTED]' },
            authentication: { google: { clientId: 'id' } },
          },
        },
      },
    } as never);
    assert.deepEqual(response.configResults.core, {
      success: false,
      error: 'Core config import not supported via this route',
    });
    assert.deepEqual(response.configResults.authentication, { success: true });
    assert.equal('core' in persisted, false);
  });
});
