import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { hash } from 'bcrypt';
import jwt from 'jsonwebtoken';
import { ConfigController } from '@conduitplatform/module-tools';
import { changePasswordRoute } from '../dist/admin/routes/ChangePassword.route.js';
import { Admin } from '../dist/models/index.js';

const SECRET = 'change-password-test-secret';
const originalAdmin = Admin.getInstance;

let updates: { id: string; update: Record<string, unknown> }[] = [];
let counters: Map<string, number>;

function setup(tokenVersion?: number) {
  counters = new Map();
  updates = [];
  ConfigController.getInstance().config = {
    auth: { tokenSecret: SECRET, tokenExpirationTime: 3600, hashRounds: 4 },
  };
  const stored = hash('old-password-1', 4).then(password => ({
    _id: 'a1',
    username: 'admin',
    password,
    tokenVersion,
  }));
  (Admin as any).getInstance = () => ({
    findOne: async () => stored,
    findByIdAndUpdate: async (id: string, update: Record<string, unknown>) => {
      updates.push({ id, update });
    },
  });
  const client = {
    eval: async (_script: string, _n: number, key: string) => {
      counters.set(key, (counters.get(key) ?? 0) + 1);
      return counters.get(key);
    },
    del: async (key: string) => counters.delete(key),
  };
  return changePasswordRoute({ redisManager: { getClient: () => client } } as never);
}

function call(
  route: ReturnType<typeof changePasswordRoute>,
  oldPassword: string,
  extra: Record<string, unknown> = {},
) {
  return route.executeRequest({
    params: { oldPassword, newPassword: 'new-password-2' },
    context: { admin: { _id: 'a1', username: 'admin' } },
    clientIp: '203.0.113.7',
    ...extra,
  } as never);
}

afterEach(() => {
  (Admin as any).getInstance = originalAdmin;
});

describe('change password', () => {
  it('increments the token version and returns a token for it', async () => {
    const route = setup(2);
    const response = await call(route, 'old-password-1');
    assert.equal(response.message, 'OK');
    assert.equal(updates[0].update.tokenVersion, 3);
    assert.equal(updates[0].update.passwordChangeRequired, false);
    const decoded = jwt.verify(response.token, SECRET) as Record<string, unknown>;
    assert.equal(decoded.id, 'a1');
    assert.equal(decoded.tv, 3);
  });

  it('treats a missing token version as 0', async () => {
    const route = setup(undefined);
    const response = await call(route, 'old-password-1');
    assert.equal(updates[0].update.tokenVersion, 1);
    assert.equal((jwt.decode(response.token) as Record<string, unknown>).tv, 1);
  });

  it('is not available to API tokens', async () => {
    const route = setup();
    await assert.rejects(
      call(route, 'old-password-1', {
        context: { admin: { _id: 'a1', username: 'admin' }, adminAuthMethod: 'apiToken' },
      }),
    );
    assert.equal(updates.length, 0);
  });

  it('throttles failed old-password checks per username and address', async () => {
    const route = setup();
    for (let i = 0; i < 5; i++) {
      await assert.rejects(call(route, 'wrong-password'), /Incorrect Password/);
    }
    await assert.rejects(call(route, 'old-password-1'), /Too many failed attempts/);
    assert.equal(updates.length, 0);
    const other = await call(route, 'old-password-1', { clientIp: '198.51.100.9' });
    assert.equal(other.message, 'OK');
  });

  it('clears the failure counter after a successful change', async () => {
    const route = setup();
    await assert.rejects(call(route, 'wrong-password'));
    assert.equal(counters.size, 1);
    await call(route, 'old-password-1');
    assert.equal(counters.size, 0);
  });
});
