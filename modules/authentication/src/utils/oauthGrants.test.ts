import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OAuthConsent, OAuthGrant } from '../models/index.js';
import { createFakeDatabase } from './fakeDatabase.testutil.js';
import {
  deleteClientOAuthData,
  deleteUserOAuthData,
  revokeClientGrants,
  revokeGlobalGrants,
  revokeRealmGrants,
  revokeUserGlobalGrants,
  revokeUserGrants,
  revokeUserRealmGrants,
} from './oauthGrants.js';

const { table, tables, database } = createFakeDatabase();
OAuthGrant.getInstance(database);
OAuthConsent.getInstance(database);

const grant = (id: string, user: string, client: string, realm: string | null) =>
  table('OAuthGrant').push({ _id: id, user, client, realm, revokedAt: null });
const revoked = () =>
  table('OAuthGrant')
    .filter(g => g.revokedAt)
    .map(g => g._id)
    .sort();

beforeEach(() => {
  for (const key of Object.keys(tables)) tables[key] = [];
  grant('g1', 'u1', 'c1', null);
  grant('g2', 'u1', 'c2', 'r1');
  grant('g3', 'u2', 'c1', 'r1');
  grant('g4', 'u2', 'c2', null);
  table('OAuthConsent').push(
    { user: 'u1', client: 'c1', scopes: ['openid'] },
    { user: 'u2', client: 'c1', scopes: ['openid'] },
  );
});

describe('OAuth revocation cascades', () => {
  it('revokes every grant of a user (blocked, deleted, password changed)', async () => {
    assert.equal(await revokeUserGrants('u1'), 2);
    assert.deepEqual(revoked(), ['g1', 'g2']);
    assert.equal(table('OAuthConsent').length, 2);
  });

  it('revokes several users at once and ignores an empty list', async () => {
    assert.equal(await revokeUserGrants(['u1', 'u2']), 4);
    assert.equal(await revokeUserGrants([]), 0);
  });

  it('keeps the revocation time of an already revoked grant', async () => {
    const before = new Date('2020-01-01');
    table('OAuthGrant')[0].revokedAt = before;
    assert.equal(await revokeUserGrants('u1'), 1);
    assert.equal(table('OAuthGrant')[0].revokedAt, before);
  });

  it('deletes consents with the user data', async () => {
    await deleteUserOAuthData('u1');
    assert.deepEqual(revoked(), ['g1', 'g2']);
    assert.deepEqual(
      table('OAuthConsent').map(c => c.user),
      ['u2'],
    );
  });

  it('revokes the grants of a disabled client and deletes the data of a removed one', async () => {
    assert.equal(await revokeClientGrants('c1'), 2);
    assert.deepEqual(revoked(), ['g1', 'g3']);
    tables.OAuthGrant.forEach(g => (g.revokedAt = null));
    assert.equal(await deleteClientOAuthData('c1'), 2);
    assert.equal(table('OAuthConsent').length, 0);
  });

  it('revokes the grants of a realm whose server was disabled or that was demoted', async () => {
    assert.equal(await revokeRealmGrants('r1'), 2);
    assert.deepEqual(revoked(), ['g2', 'g3']);
  });

  it('revokes only the grants of a user in a realm it left', async () => {
    assert.equal(await revokeUserRealmGrants('u1', 'r1'), 1);
    assert.deepEqual(revoked(), ['g2']);
  });

  it('revokes the global grants of a user that moved into a home realm (N2)', async () => {
    assert.equal(await revokeUserGlobalGrants(['u1']), 1);
    assert.deepEqual(revoked(), ['g1']);
    assert.equal(await revokeUserGlobalGrants([]), 0);
  });

  it('revokes the global grants when the global server is disabled', async () => {
    assert.equal(await revokeGlobalGrants(), 2);
    assert.deepEqual(revoked(), ['g1', 'g4']);
  });
});
