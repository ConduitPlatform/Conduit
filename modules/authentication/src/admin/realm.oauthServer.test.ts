import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ConduitGrpcSdk,
  getConduitCode,
  GrpcError,
  ParsedRouterRequest,
} from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import { OAuthGrant, RealmMembership, RealmSettings, Team } from '../models/index.js';
import { createFakeDatabase, Doc } from '../utils/fakeDatabase.testutil.js';
import { RealmsAdmin } from './realm.js';

const { table, tables, database } = createFakeDatabase();
[Team, RealmSettings, RealmMembership, OAuthGrant].forEach(model =>
  model.getInstance(database),
);

const grpcSdk = { database } as unknown as ConduitGrpcSdk;
const call = (params: Doc) => ({ request: { params } }) as unknown as ParsedRouterRequest;
async function codeOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (e) {
    return e instanceof GrpcError ? getConduitCode(e) : undefined;
  }
  return undefined;
}

let ensured: Array<{ enabledInStore: boolean }> = [];
let hostUrl = 'https://api.example.com';

function admin() {
  return new RealmsAdmin(grpcSdk, undefined, {
    ensureOidcSigningKeys: async () => {
      // what the reconciler's keysRequired() sees
      ensured.push({
        enabledInStore:
          table('RealmSettings').filter(r => r.oauthServer?.enabled === true).length > 0,
      });
    },
    getHostUrl: async () => hostUrl,
  });
}

beforeEach(() => {
  for (const key of Object.keys(tables)) tables[key] = [];
  ensured = [];
  hostUrl = 'https://api.example.com';
  ConfigController.getInstance().config = {
    teams: { enabled: true, realms: { enabled: true } },
  };
  table('Team').push({ _id: 't1', name: 'Acme', realm: { enabled: true, slug: 'acme' } });
  table('RealmSettings').push({
    _id: 's1',
    team: 't1',
    active: true,
    oauthServer: {
      enabled: false,
      issuer: '',
      loginUrl: '',
      consentMode: 'once',
      allowedScopes: ['openid'],
      accessTokenLifetime: 600,
      refreshTokenLifetime: 2_592_000,
      offlineAccess: true,
      allowGuests: false,
    },
  });
});

describe('RealmsAdmin.updateRealm oauthServer', () => {
  it('ensures the OIDC keys only after the enabling row is written', async () => {
    await admin().updateRealm(
      call({
        teamId: 't1',
        oauthServer: { enabled: true, loginUrl: 'https://login.example.com' },
      }),
    );
    assert.deepEqual(ensured, [{ enabledInStore: true }]);
    assert.equal(
      table('RealmSettings')[0].oauthServer.issuer,
      'https://api.example.com/hook/authentication/oidc/acme',
    );
  });

  it('does not ensure keys when the server stays off', async () => {
    await admin().updateRealm(call({ teamId: 't1', active: true }));
    assert.deepEqual(ensured, []);
  });
});

describe('RealmsAdmin.resetOAuthIssuer', () => {
  const frozen = () => {
    table('RealmSettings')[0].oauthServer = {
      ...table('RealmSettings')[0].oauthServer,
      enabled: true,
      issuer: 'http://localhost:3000/hook/authentication/oidc/acme',
      loginUrl: 'https://login.example.com',
    };
    table('OAuthGrant').push(
      { _id: 'g1', realm: 't1', revokedAt: null },
      { _id: 'g2', realm: 't2', revokedAt: null },
      { _id: 'g3', realm: null, revokedAt: null },
    );
  };

  it('recomputes the issuer, revokes the realm grants and keeps the settings', async () => {
    frozen();
    const res: any = await admin().resetOAuthIssuer(call({ teamId: 't1' }));
    assert.equal(res.issuer, 'https://api.example.com/hook/authentication/oidc/acme');
    assert.equal(
      res.previousIssuer,
      'http://localhost:3000/hook/authentication/oidc/acme',
    );
    assert.equal(res.revokedGrants, 1);
    const stored = table('RealmSettings')[0].oauthServer;
    assert.equal(stored.issuer, res.issuer);
    assert.equal(stored.enabled, true);
    assert.equal(stored.loginUrl, 'https://login.example.com');
    const revoked = table('OAuthGrant').map(g => g.revokedAt !== null);
    assert.deepEqual(revoked, [true, false, false]);
  });

  it('refuses a realm that never enabled the server', async () => {
    assert.equal(
      await codeOf(admin().resetOAuthIssuer(call({ teamId: 't1' }))),
      'OAUTH_SERVER_NOT_ENABLED',
    );
  });

  it('refuses a production loopback hostUrl and a reserved slug', async () => {
    frozen();
    const previous = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      hostUrl = 'http://localhost:3000';
      assert.equal(
        await codeOf(admin().resetOAuthIssuer(call({ teamId: 't1' }))),
        'OAUTH_ISSUER_HOST_INVALID',
      );
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
    table('Team')[0].realm.slug = 'token';
    assert.equal(
      await codeOf(admin().resetOAuthIssuer(call({ teamId: 't1' }))),
      'REALM_SLUG_INVALID',
    );
    assert.equal(table('OAuthGrant')[0].revokedAt, null);
  });
});
