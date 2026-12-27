import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { compare, hash } from 'bcrypt';
import { ConfigController } from '@conduitplatform/module-tools';
import { Admin } from '../models/index.js';
import { changePasswordRoute } from './ChangePassword.route.js';

/** The change password route of admin 'a1', on a database that only finds an id. */
async function createRoute() {
  ConfigController.getInstance().config = { auth: { hashRounds: 4 } };
  const stored = { _id: 'a1', password: await hash('old-password', 4) };
  const updates: { id: unknown; password: string }[] = [];
  (Admin as any)._instance = {
    findOne: async ({ _id }: any) => {
      if (typeof _id !== 'string') throw new Error('invalid input syntax for type uuid');
      return _id === stored._id ? stored : null;
    },
    findByIdAndUpdate: async (id: unknown, { password }: any) =>
      void updates.push({ id, password }),
  };
  const change = (oldPassword: string) =>
    changePasswordRoute().executeRequest({
      params: { oldPassword, newPassword: 'new-password' },
      context: { admin: { _id: 'a1', username: 'admin', isSuperAdmin: false } },
    } as any);
  return { change, updates };
}

describe('an admin who changes their own password', () => {
  afterEach(() => delete (Admin as any)._instance);

  it('is found by id and gets the new password', async () => {
    const { change, updates } = await createRoute();
    assert.deepEqual(await change('old-password'), { message: 'OK' });
    assert.equal(updates.length, 1);
    assert.equal(updates[0].id, 'a1');
    assert.ok(await compare('new-password', updates[0].password));
  });

  it('needs the old password', async () => {
    const { change, updates } = await createRoute();
    await assert.rejects(change('wrong-password'), /Incorrect Password/);
    assert.equal(updates.length, 0);
  });
});
