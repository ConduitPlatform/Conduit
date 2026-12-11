import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import jwt from 'jsonwebtoken';
import { ConfigController } from '@conduitplatform/module-tools';
import { getModulesRoute } from '../dist/admin/routes/GetModules.route.js';
import { ServiceRegistry } from '../dist/service-discovery/ServiceRegistry.js';
import { Admin } from '../dist/models/index.js';

const SECRET = 'get-modules-test-secret';
const registry = ServiceRegistry.getInstance({} as never);
const originalList = registry.getModuleDetailsList;
const originalAdmin = Admin.getInstance;

function setup(admin: Record<string, unknown> | null) {
  ConfigController.getInstance().config = { auth: { tokenSecret: SECRET } };
  registry.getModuleDetailsList = () => [
    { moduleName: 'database', url: 'database:55152', serving: true },
  ];
  (Admin as any).getInstance = () => ({ findOne: async () => admin });
}

function call(headers: Record<string, string>) {
  return getModulesRoute().executeRequest({
    params: {},
    headers,
    context: {},
  } as never);
}

afterEach(() => {
  registry.getModuleDetailsList = originalList;
  (Admin as any).getInstance = originalAdmin;
});

describe('GET /config/modules', () => {
  it('hides module urls without a credential', async () => {
    setup({ _id: 'a1' });
    const response = await call({});
    assert.equal(response.modules[0].url, '');
    assert.equal(response.modules[0].moduleName, 'database');
  });

  it('hides module urls for an invalid token', async () => {
    setup({ _id: 'a1' });
    const token = jwt.sign({ id: 'a1' }, 'another-secret');
    const response = await call({ authorization: `Bearer ${token}` });
    assert.equal(response.modules[0].url, '');
  });

  it('shows module urls for a valid admin token', async () => {
    setup({ _id: 'a1' });
    const token = jwt.sign({ id: 'a1', tv: 0 }, SECRET);
    const response = await call({ authorization: `Bearer ${token}` });
    assert.equal(response.modules[0].url, 'database:55152');
  });

  it('hides module urls for a token from before the last password change', async () => {
    setup({ _id: 'a1', tokenVersion: 2 });
    const token = jwt.sign({ id: 'a1', tv: 1 }, SECRET);
    const response = await call({ authorization: `Bearer ${token}` });
    assert.equal(response.modules[0].url, '');
  });

  it('hides module urls when the admin no longer exists', async () => {
    setup(null);
    const token = jwt.sign({ id: 'a1' }, SECRET);
    const response = await call({ authorization: `Bearer ${token}` });
    assert.equal(response.modules[0].url, '');
  });
});
