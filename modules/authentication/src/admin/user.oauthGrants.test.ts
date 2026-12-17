import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getConduitCode,
  GrpcError,
  ParsedRouterRequest,
} from '@conduitplatform/grpc-sdk';
import { OAuthClient, OAuthGrant, User } from '../models/index.js';
import { createFakeDatabase, Doc } from '../utils/fakeDatabase.testutil.js';
import { UserAdmin } from './user.js';

const { table, tables, database } = createFakeDatabase();
[OAuthClient, OAuthGrant, User].forEach(model => model.getInstance(database));
const admin = new UserAdmin({} as never);

const call = (params: Doc) => ({ request: { params } }) as unknown as ParsedRouterRequest;
async function codeOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (e) {
    return e instanceof GrpcError ? getConduitCode(e) : undefined;
  }
  return undefined;
}

const future = () => new Date(Date.now() + 60_000);

beforeEach(() => {
  for (const key of Object.keys(tables)) tables[key] = [];
  table('User').push({ _id: 'u1' }, { _id: 'u2' });
  table('OAuthClient').push({ _id: 'c1', clientId: 'public-c1', name: 'App' });
  table('OAuthGrant').push(
    {
      _id: 'g1',
      user: 'u1',
      client: 'c1',
      realm: null,
      scopes: ['openid'],
      absoluteExpiresAt: future(),
      revokedAt: null,
    },
    {
      _id: 'g2',
      user: 'u1',
      client: 'c1',
      realm: 'r1',
      scopes: ['openid'],
      absoluteExpiresAt: new Date(Date.now() - 1),
      revokedAt: null,
    },
    {
      _id: 'g3',
      user: 'u1',
      client: 'c1',
      realm: null,
      scopes: ['openid'],
      absoluteExpiresAt: future(),
      revokedAt: new Date(),
    },
    {
      _id: 'g4',
      user: 'u2',
      client: 'c1',
      realm: null,
      scopes: ['openid'],
      absoluteExpiresAt: future(),
      revokedAt: null,
    },
  );
});

describe('admin OAuth grants of a user', () => {
  it('lists the live grants with their client', async () => {
    const res = (await admin.getUserOAuthGrants(call({ id: 'u1' }))) as Doc;
    assert.equal(res.grants.length, 1);
    const [grant] = res.grants;
    assert.equal(grant._id, 'g1');
    assert.deepEqual(grant.client, { _id: 'c1', name: 'App', clientId: 'public-c1' });
    assert.equal(grant.realm, null);
    assert.deepEqual(grant.scopes, ['openid']);
  });

  it('refuses an unknown user', async () => {
    assert.equal(
      await codeOf(admin.getUserOAuthGrants(call({ id: 'nope' }))),
      'USER_NOT_FOUND',
    );
  });

  it('revokes one grant of the user', async () => {
    const res = (await admin.revokeUserOAuthGrant(
      call({ id: 'u1', grantId: 'g1' }),
    )) as Doc;
    assert.ok(res.message);
    assert.ok(table('OAuthGrant')[0].revokedAt);
    assert.equal(table('OAuthGrant')[3].revokedAt, null);
    const list = (await admin.getUserOAuthGrants(call({ id: 'u1' }))) as Doc;
    assert.equal(list.grants.length, 0);
  });

  it('does not revoke a grant of another user or an already revoked one', async () => {
    assert.equal(
      await codeOf(admin.revokeUserOAuthGrant(call({ id: 'u1', grantId: 'g4' }))),
      'OAUTH_GRANT_NOT_FOUND',
    );
    assert.equal(
      await codeOf(admin.revokeUserOAuthGrant(call({ id: 'u1', grantId: 'g3' }))),
      'OAUTH_GRANT_NOT_FOUND',
    );
  });
});
