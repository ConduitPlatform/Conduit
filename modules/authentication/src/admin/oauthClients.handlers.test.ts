import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getConduitCode,
  GrpcError,
  ParsedRouterRequest,
} from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import { OAuthClientsAdmin } from './oauthClients.js';
import { verifyClientSecret } from './oauthClients.logic.js';
import { OAuthClient, OAuthConsent, OAuthGrant, Team } from '../models/index.js';
import { createFakeDatabase, Doc } from '../utils/fakeDatabase.testutil.js';

const { table, tables, database } = createFakeDatabase();
OAuthClient.getInstance(database);
OAuthGrant.getInstance(database);
OAuthConsent.getInstance(database);
Team.getInstance(database);

const admin = new OAuthClientsAdmin();
const REALM = 'a'.repeat(24);

function call(params: Doc = {}) {
  return { request: { params } } as unknown as ParsedRouterRequest;
}

async function codeOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (e) {
    return e instanceof GrpcError ? getConduitCode(e) : undefined;
  }
  return undefined;
}

const newClient = {
  name: 'App',
  type: 'confidential',
  redirectUris: ['https://app.example/cb'],
};

beforeEach(() => {
  for (const key of Object.keys(tables)) tables[key] = [];
  table('Team').push({ _id: REALM, realm: { enabled: true, slug: 'acme' } });
  table('Team').push({ _id: 'plain', realm: { enabled: false } });
  ConfigController.getInstance().config = {
    teams: { enabled: true, realms: { enabled: true } },
  };
});

describe('OAuth client admin', () => {
  it('creates a confidential client, stores only the hash and returns the secret once', async () => {
    const res = (await admin.create(call(newClient))) as Doc;
    assert.equal(res.client.type, 'confidential');
    assert.equal(res.client.realm, null);
    assert.equal(res.client.clientSecretHash, undefined);
    const stored = table('OAuthClient')[0];
    assert.notEqual(stored.clientSecretHash, res.clientSecret);
    assert.ok(verifyClientSecret(res.clientSecret, stored.clientSecretHash));
    assert.equal(stored.clientType, 'confidential');
  });

  it('creates a public client without a secret', async () => {
    const res = (await admin.create(
      call({ ...newClient, type: 'public', redirectUris: ['com.example.app:/cb'] }),
    )) as Doc;
    assert.equal(res.clientSecret, undefined);
    assert.equal(res.client.tokenEndpointAuthMethod, 'none');
    assert.equal(table('OAuthClient')[0].clientSecretHash, undefined);
  });

  it('rejects invalid input', async () => {
    assert.equal(
      await codeOf(
        admin.create(call({ ...newClient, redirectUris: ['http://a.example'] })),
      ),
      'OAUTH_CLIENT_INVALID',
    );
  });

  it('scopes clients to the global issuer or one realm', async () => {
    await admin.create(call(newClient));
    await admin.create(call({ ...newClient, teamId: REALM }));
    const global = (await admin.list(call())) as Doc;
    assert.equal(global.count, 1);
    assert.equal(global.clients[0].realm, null);
    const realm = (await admin.list(call({ teamId: REALM }))) as Doc;
    assert.equal(realm.count, 1);
    assert.equal(realm.clients[0].realm, REALM);

    const globalId = global.clients[0]._id;
    const realmId = realm.clients[0]._id;
    for (const [teamId, id] of [
      [REALM, globalId],
      [undefined, realmId],
    ]) {
      assert.equal(
        await codeOf(admin.update(call({ teamId, id, name: 'x' }))),
        'OAUTH_CLIENT_NOT_FOUND',
      );
      assert.equal(
        await codeOf(admin.remove(call({ teamId, id }))),
        'OAUTH_CLIENT_NOT_FOUND',
      );
      assert.equal(
        await codeOf(admin.rotateSecret(call({ teamId, id }))),
        'OAUTH_CLIENT_NOT_FOUND',
      );
    }
  });

  it('refuses unknown realms and disabled realms', async () => {
    assert.equal(await codeOf(admin.list(call({ teamId: 'plain' }))), 'REALM_NOT_FOUND');
    assert.equal(await codeOf(admin.list(call({ teamId: 'nope' }))), 'REALM_NOT_FOUND');
    ConfigController.getInstance().config = {
      teams: { enabled: true, realms: { enabled: false } },
    };
    assert.equal(await codeOf(admin.list(call({ teamId: REALM }))), 'REALMS_DISABLED');
  });

  it('updates fields and refuses a type change', async () => {
    const { client } = (await admin.create(call(newClient))) as Doc;
    const updated = (await admin.update(
      call({ id: client._id, name: 'Renamed', disabled: true }),
    )) as Doc;
    assert.equal(updated.name, 'Renamed');
    assert.equal(updated.disabled, true);
    assert.equal(
      await codeOf(admin.update(call({ id: client._id, type: 'public' }))),
      'OAUTH_CLIENT_INVALID',
    );
  });

  it('rotates the secret of confidential clients only', async () => {
    const { client, clientSecret } = (await admin.create(call(newClient))) as Doc;
    const rotated = (await admin.rotateSecret(call({ id: client._id }))) as Doc;
    assert.notEqual(rotated.clientSecret, clientSecret);
    const hash = table('OAuthClient')[0].clientSecretHash;
    assert.ok(verifyClientSecret(rotated.clientSecret, hash));
    assert.equal(verifyClientSecret(clientSecret, hash), false);

    const pub = (await admin.create(call({ ...newClient, type: 'public' }))) as Doc;
    assert.equal(
      await codeOf(admin.rotateSecret(call({ id: pub.client._id }))),
      'OAUTH_CLIENT_NOT_CONFIDENTIAL',
    );
  });

  it('deletes a client', async () => {
    const { client } = (await admin.create(call(newClient))) as Doc;
    const res = (await admin.remove(call({ id: client._id }))) as Doc;
    assert.ok(res.message);
    assert.equal(table('OAuthClient').length, 0);
  });

  it('paginates with a capped limit', async () => {
    for (let i = 0; i < 3; i++) await admin.create(call(newClient));
    const page = (await admin.list(call({ skip: 1, limit: 1 }))) as Doc;
    assert.equal(page.clients.length, 1);
    assert.equal(page.count, 3);
  });
});
