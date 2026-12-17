import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getConduitCode, GrpcError } from '@conduitplatform/grpc-sdk';
import { OAuthGrant } from '../models/index.js';
import { createFakeDatabase } from '../utils/fakeDatabase.testutil.js';
import { OIDC_SIGNING_KEYS_LOCK } from '../utils/oidcSigningReconciler.js';
import { OidcIssuerAdmin } from './oidcIssuer.js';

const { table, tables, database } = createFakeDatabase();
OAuthGrant.getInstance(database);

async function codeOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (e) {
    return e instanceof GrpcError ? getConduitCode(e) : undefined;
  }
  return undefined;
}

function setup(
  oauthServer: Record<string, unknown>,
  hostUrl = 'https://api.example.com',
) {
  const config: any = { oauthServer };
  const calls = { persist: 0, sync: 0, publish: [] as string[], locks: [] as string[] };
  const admin = new OidcIssuerAdmin({
    getConfig: () => config,
    readPersisted: async () => ({ ...config }),
    persist: async next => {
      calls.persist += 1;
      config.oauthServer = next.oauthServer;
    },
    syncConfig: () => void (calls.sync += 1),
    publish: json => void calls.publish.push(json),
    withLock: async (resource, _ttl, fn) => {
      calls.locks.push(resource);
      return fn();
    },
    getHostUrl: async () => hostUrl,
  });
  return { admin, config, calls };
}

beforeEach(() => {
  for (const key of Object.keys(tables)) tables[key] = [];
  table('OAuthGrant').push(
    { _id: 'g1', realm: null, revokedAt: null },
    { _id: 'g2', realm: 'r1', revokedAt: null },
  );
});

describe('OidcIssuerAdmin.resetIssuer', () => {
  it('recomputes the issuer, publishes it and revokes only global grants', async () => {
    const t = setup({
      enabled: true,
      issuer: 'http://localhost:3000/hook/authentication/oidc',
      signing: { kid: 'k' },
    });
    const res: any = await t.admin.resetIssuer();
    assert.equal(res.issuer, 'https://api.example.com/hook/authentication/oidc');
    assert.equal(res.revokedGrants, 1);
    assert.deepEqual(t.calls.locks, [OIDC_SIGNING_KEYS_LOCK]);
    assert.equal(t.config.oauthServer.issuer, res.issuer);
    assert.deepEqual(t.config.oauthServer.signing, { kid: 'k' });
    assert.equal(JSON.parse(t.calls.publish[0]).oauthServer.issuer, res.issuer);
    assert.deepEqual(
      table('OAuthGrant').map(g => g.revokedAt !== null),
      [true, false],
    );
  });

  it('refuses when the server was never enabled', async () => {
    const t = setup({ enabled: false, issuer: '' });
    assert.equal(await codeOf(t.admin.resetIssuer()), 'OAUTH_SERVER_NOT_ENABLED');
    assert.equal(t.calls.persist, 0);
  });

  it('refuses a missing hostUrl', async () => {
    const t = setup({ enabled: true, issuer: 'x' }, '');
    assert.equal(await codeOf(t.admin.resetIssuer()), 'OAUTH_ISSUER_HOST_INVALID');
    assert.equal(table('OAuthGrant')[0].revokedAt, null);
  });
});
