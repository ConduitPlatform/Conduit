import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getConduitCode,
  GrpcError,
  ParsedRouterRequest,
} from '@conduitplatform/grpc-sdk';
import { OAuthConnectionsAdmin } from './oauthConnections.js';
import { CONNECTION_UPDATE_EVENT } from '../constants/index.js';
import {
  ExternalIdentity,
  OAuthConnection,
  RealmSettings,
  User,
} from '../models/index.js';
import { OidcClient } from '../handlers/connections/oidcClient.js';
import { createFakeDatabase, Doc } from '../utils/fakeDatabase.testutil.js';

const { table, tables, database } = createFakeDatabase();
OAuthConnection.getInstance(database);
ExternalIdentity.getInstance(database);
RealmSettings.getInstance(database);
User.getInstance(database);

const published: Array<{ event: string; message: string }> = [];
let changes = 0;
const grpcSdk = {
  config: { get: async () => ({ hostUrl: 'https://a.example/' }) },
  bus: {
    publish: (event: string, message: string) => published.push({ event, message }),
  },
} as never;

const ISSUER = 'https://b.example/hook/authentication/oidc/acme';
const discoveryBody = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: `${ISSUER}/jwks`,
  response_types_supported: ['code'],
};
const oidc = new OidcClient(
  async url => ({
    status: url.startsWith(`${ISSUER}/.well-known`) ? 200 : 404,
    headers: {},
    body: JSON.stringify(discoveryBody),
  }),
  () => false,
);
const admin = new OAuthConnectionsAdmin(
  grpcSdk,
  () => (changes += 1),
  oidc,
  () => false,
);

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

const body = {
  slug: 'partner',
  displayName: 'Partner',
  issuerUrl: ISSUER,
  clientId: 'cid',
  clientSecret: 'shh',
};

beforeEach(() => {
  for (const key of Object.keys(tables)) tables[key] = [];
  published.length = 0;
  changes = 0;
});

describe('OAuth connections admin', () => {
  it('creates a connection, returns the DTO without the secret and publishes the change', async () => {
    const dto = (await admin.create(call(body))) as Doc;
    assert.equal(dto.slug, 'partner');
    assert.equal(dto.hasClientSecret, true);
    assert.equal(dto.linkedUsers, 0);
    assert.equal(
      dto.callbackUrl,
      'https://a.example/hook/authentication/conduit/partner',
    );
    assert.equal(JSON.stringify(dto).includes('shh'), false);
    assert.equal(table('OAuthConnection')[0].connectionType, 'conduit');
    assert.deepEqual(
      published.map(entry => entry.event),
      [CONNECTION_UPDATE_EVENT],
    );
    assert.equal(changes, 1);
  });

  it('refuses a taken slug', async () => {
    await admin.create(call(body));
    assert.equal(await codeOf(admin.create(call(body))), 'OAUTH_CONNECTION_SLUG_TAKEN');
  });

  it('lists connections with the count and the linked users', async () => {
    const created = (await admin.create(call(body))) as Doc;
    table('ExternalIdentity').push(
      { _id: 'i1', connection: created._id, sub: 'a', user: 'u1', issuer: ISSUER },
      { _id: 'i2', connection: created._id, sub: 'b', user: 'u2', issuer: ISSUER },
    );
    const res = (await admin.list(call({}))) as Doc;
    assert.equal(res.count, 1);
    assert.equal(res.connections[0].linkedUsers, 2);
    assert.equal(JSON.stringify(res).includes('shh'), false);
  });

  it('updates fields, keeps the secret and never changes the slug', async () => {
    const created = (await admin.create(call(body))) as Doc;
    const updated = (await admin.update(
      call({ id: created._id, displayName: 'Renamed', trustEmail: true }),
    )) as Doc;
    assert.equal(updated.displayName, 'Renamed');
    assert.equal(updated.trustEmail, true);
    assert.equal(table('OAuthConnection')[0].clientSecret, 'shh');
    assert.equal(
      await codeOf(admin.update(call({ id: created._id, slug: 'other' }))),
      'OAUTH_CONNECTION_INVALID',
    );
    await admin.update(call({ id: created._id, clientSecret: 'rotated' }));
    assert.equal(table('OAuthConnection')[0].clientSecret, 'rotated');
  });

  it('refuses an issuer change once users are linked', async () => {
    const created = (await admin.create(call(body))) as Doc;
    const patch = { id: created._id, issuerUrl: 'https://c.example' };
    const changed = (await admin.update(call(patch))) as Doc;
    assert.equal(changed.issuerUrl, 'https://c.example');
    table('ExternalIdentity').push({
      _id: 'i1',
      connection: created._id,
      sub: 'a',
      user: 'u1',
    });
    assert.equal(
      await codeOf(admin.update(call({ id: created._id, issuerUrl: ISSUER }))),
      'OAUTH_CONNECTION_HAS_LINKED_USERS',
    );
  });

  it('answers not found for an unknown id', async () => {
    assert.equal(
      await codeOf(admin.update(call({ id: 'nope' }))),
      'OAUTH_CONNECTION_NOT_FOUND',
    );
    assert.equal(
      await codeOf(admin.remove(call({ id: 'nope' }))),
      'OAUTH_CONNECTION_NOT_FOUND',
    );
  });

  it('deletes the connection, its identities and its realm opt-ins', async () => {
    const created = (await admin.create(call(body))) as Doc;
    const other = (await admin.create(call({ ...body, slug: 'second' }))) as Doc;
    table('ExternalIdentity').push(
      { _id: 'i1', connection: created._id, sub: 'a', user: 'u1' },
      { _id: 'i2', connection: other._id, sub: 'b', user: 'u1' },
    );
    table('RealmSettings').push({
      _id: 'r1',
      team: 't1',
      strategies: {
        local: { enabled: true },
        connections: [{ connection: created._id }, { connection: other._id }],
      },
    });
    published.length = 0;
    await admin.remove(call({ id: created._id }));
    assert.equal(table('OAuthConnection').length, 1);
    assert.deepEqual(
      table('ExternalIdentity').map(row => row._id),
      ['i2'],
    );
    assert.deepEqual(table('RealmSettings')[0].strategies.connections, [
      { connection: other._id },
    ]);
    assert.equal(table('RealmSettings')[0].strategies.local.enabled, true);
    assert.ok(published.some(entry => entry.event === CONNECTION_UPDATE_EVENT));
  });

  it('discovers an issuer and reports its realm', async () => {
    const result = (await admin.discover(call({ issuerUrl: `${ISSUER}/` }))) as Doc;
    assert.equal(result.issuer, ISSUER);
    assert.equal(result.realm, 'acme');
    assert.equal(result.tokenEndpoint, `${ISSUER}/token`);
    assert.equal(result.jwksUri, `${ISSUER}/jwks`);
  });

  it('reports discovery failures and refuses blocked urls', async () => {
    assert.equal(
      await codeOf(admin.discover(call({ issuerUrl: 'https://unknown.example' }))),
      'OAUTH_DISCOVERY_FAILED',
    );
    assert.equal(
      await codeOf(admin.discover(call({ issuerUrl: 'http://b.example' }))),
      'OAUTH_CONNECTION_INVALID',
    );
  });
});

describe('external identities admin', () => {
  beforeEach(() => {
    table('User').push({ _id: 'u1' });
    table('OAuthConnection').push({ _id: 'c1', slug: 'partner', displayName: 'Partner' });
  });

  it('lists the identities of a user with their connection', async () => {
    table('ExternalIdentity').push(
      {
        _id: 'i1',
        connection: 'c1',
        sub: 'abc',
        user: 'u1',
        email: 'a@b.co',
        linkedAt: 'now',
      },
      { _id: 'i2', connection: 'c1', sub: 'zzz', user: 'u2', linkedAt: 'now' },
    );
    const res = (await admin.listIdentities(call({ id: 'u1' }))) as Doc;
    assert.deepEqual(res.identities, [
      {
        _id: 'i1',
        connection: { _id: 'c1', slug: 'partner', displayName: 'Partner' },
        sub: 'abc',
        email: 'a@b.co',
        linkedAt: 'now',
      },
    ]);
  });

  it('unlinks only an identity of that user', async () => {
    table('ExternalIdentity').push(
      { _id: 'i1', connection: 'c1', sub: 'abc', user: 'u1' },
      { _id: 'i2', connection: 'c1', sub: 'zzz', user: 'u2' },
    );
    assert.equal(
      await codeOf(admin.removeIdentity(call({ id: 'u1', identityId: 'i2' }))),
      'EXTERNAL_IDENTITY_NOT_FOUND',
    );
    await admin.removeIdentity(call({ id: 'u1', identityId: 'i1' }));
    assert.deepEqual(
      table('ExternalIdentity').map(row => row._id),
      ['i2'],
    );
  });

  it('answers not found for an unknown user', async () => {
    assert.equal(
      await codeOf(admin.listIdentities(call({ id: 'ghost' }))),
      'USER_NOT_FOUND',
    );
  });
});
