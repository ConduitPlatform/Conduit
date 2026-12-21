import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OAuthProtocolError } from './oauthError.logic.js';
import {
  atHash,
  buildAccessTokenClaims,
  buildIdTokenClaims,
  buildTokenResponse,
  buildUserClaims,
  classifyRefreshToken,
  narrowScopes,
  randomSecret,
  refreshScopePolicy,
  REFRESH_GRACE_MS,
  sha256Hex,
} from './tokens.logic.js';

const user = { email: 'a@example.com', isVerified: true, username: 'ann' };

describe('token claims', () => {
  it('builds the access token claims', () => {
    const claims = buildAccessTokenClaims({
      clientId: 'c1',
      scope: ['openid', 'email'],
      grantId: 'g1',
    });
    assert.equal(claims.client_id, 'c1');
    assert.equal(claims.scope, 'openid email');
    assert.equal(claims.gid, 'g1');
    assert.ok(claims.jti.length >= 16);
  });

  it('releases email, profile and membership claims by scope', () => {
    assert.deepEqual(buildUserClaims(user, ['openid'], null), {});
    assert.deepEqual(buildUserClaims(user, ['openid', 'email'], 'home'), {
      email: 'a@example.com',
      email_verified: true,
      membership: 'home',
    });
    assert.deepEqual(buildUserClaims(user, ['openid', 'profile'], 'guest'), {
      preferred_username: 'ann',
      membership: 'guest',
    });
    assert.deepEqual(buildUserClaims({ isVerified: false }, ['email'], null), {});
    assert.equal(
      buildUserClaims({ email: 'x@y.z', isVerified: false }, ['email'], null)
        .email_verified,
      false,
    );
  });

  it('builds the id token claims with nonce, auth_time, amr, azp and at_hash', () => {
    const claims = buildIdTokenClaims({
      clientId: 'c1',
      scope: ['openid', 'email'],
      user,
      membership: null,
      authTime: 1700000000,
      amr: ['pwd', 'mfa'],
      nonce: 'n1',
      accessToken: 'AT',
    });
    assert.equal(claims.auth_time, 1700000000);
    assert.deepEqual(claims.amr, ['pwd', 'mfa']);
    assert.equal(claims.azp, 'c1');
    assert.equal(claims.nonce, 'n1');
    assert.equal(claims.at_hash, atHash('AT'));
    assert.equal(claims.email, 'a@example.com');
  });

  it('omits nonce and amr when absent', () => {
    const claims = buildIdTokenClaims({
      clientId: 'c1',
      scope: ['openid'],
      user,
      membership: null,
      authTime: 1,
      amr: [],
    });
    assert.equal('nonce' in claims, false);
    assert.equal('amr' in claims, false);
  });

  it('computes at_hash as the left half of the SHA-256 (OIDC Core A.3)', () => {
    assert.equal(
      atHash('jHkWEdUXMU1BwAsC4vtUsZwnNvTIxEl0z9K3vx5KF0Y'),
      '77QmUPtjPfzWtF2AnpK9RQ',
    );
  });

  it('builds the token response', () => {
    assert.deepEqual(
      buildTokenResponse({ accessToken: 'a', expiresIn: 600, scope: ['openid'] }),
      { access_token: 'a', token_type: 'Bearer', expires_in: 600, scope: 'openid' },
    );
    const full = buildTokenResponse({
      accessToken: 'a',
      expiresIn: 600,
      scope: ['openid', 'offline_access'],
      idToken: 'i',
      refreshToken: 'r',
    });
    assert.equal(full.id_token, 'i');
    assert.equal(full.refresh_token, 'r');
  });

  it('generates distinct high entropy secrets and stable hashes', () => {
    assert.notEqual(randomSecret(), randomSecret());
    assert.equal(randomSecret().length, 43);
    assert.equal(sha256Hex('a'), sha256Hex('a'));
    assert.match(sha256Hex('a'), /^[0-9a-f]{64}$/);
  });
});

describe('refresh scope narrowing', () => {
  const granted = ['openid', 'email', 'offline_access'];

  it('keeps the grant scope without a scope parameter', () => {
    assert.deepEqual(narrowScopes(granted, undefined), granted);
    assert.deepEqual(narrowScopes(granted, ''), granted);
  });

  it('narrows but never widens', () => {
    assert.deepEqual(narrowScopes(granted, 'openid'), ['openid']);
    assert.throws(
      () => narrowScopes(granted, 'openid profile'),
      (e: unknown) => e instanceof OAuthProtocolError && e.error === 'invalid_scope',
    );
  });
});

describe('refresh token classification', () => {
  const NOW = 1_800_000_000_000;
  const grant = {
    absoluteExpiresAt: new Date(NOW + 86_400_000),
    refreshTokenHash: 'current',
    previousRefreshTokenHash: 'previous',
    rotatedAt: new Date(NOW - 5_000),
  };

  it('recognizes the live token', () => {
    assert.equal(classifyRefreshToken(grant, 'current', NOW), 'current');
  });

  it('accepts the previous token inside the grace window only', () => {
    assert.equal(classifyRefreshToken(grant, 'previous', NOW), 'grace');
    assert.equal(
      classifyRefreshToken(
        { ...grant, rotatedAt: new Date(NOW - REFRESH_GRACE_MS - 1) },
        'previous',
        NOW,
      ),
      'reuse',
    );
  });

  it('treats unknown, revoked and expired tokens as dead', () => {
    assert.equal(classifyRefreshToken(grant, 'other', NOW), 'dead');
    assert.equal(
      classifyRefreshToken({ ...grant, revokedAt: new Date(NOW) }, 'current', NOW),
      'dead',
    );
    assert.equal(
      classifyRefreshToken(
        { ...grant, absoluteExpiresAt: new Date(NOW) },
        'current',
        NOW,
      ),
      'dead',
    );
    assert.equal(
      classifyRefreshToken({ ...grant, revokedAt: new Date(NOW) }, 'previous', NOW),
      'dead',
    );
  });

  it('never matches an empty hash', () => {
    assert.equal(
      classifyRefreshToken(
        { ...grant, refreshTokenHash: null, previousRefreshTokenHash: null },
        '',
        NOW,
      ),
      'dead',
    );
  });
});

describe('refreshScopePolicy', () => {
  const base = {
    grantScopes: ['openid', 'email', 'offline_access'],
    clientAllowed: ['openid', 'email', 'offline_access'],
    serverAllowed: ['openid', 'email', 'offline_access'],
    offlineAccess: true,
  };

  it('keeps what both sides still allow', () => {
    assert.deepEqual(
      refreshScopePolicy({ ...base, serverAllowed: ['openid', 'offline_access'] }),
      { ok: true, scopes: ['openid', 'offline_access'] },
    );
  });

  it('fails when offline access is no longer allowed anywhere', () => {
    assert.deepEqual(refreshScopePolicy({ ...base, offlineAccess: false }), {
      ok: false,
    });
    assert.deepEqual(refreshScopePolicy({ ...base, clientAllowed: ['openid'] }), {
      ok: false,
    });
    assert.deepEqual(refreshScopePolicy({ ...base, serverAllowed: ['openid'] }), {
      ok: false,
    });
  });
});

describe('buildIdTokenClaims amr', () => {
  it('emits RFC 8176 values', () => {
    const claims = buildIdTokenClaims({
      clientId: 'c',
      scope: ['openid'],
      user: {},
      membership: null,
      authTime: 1,
      amr: ['pwd', 'bio'],
    });
    assert.deepEqual(claims.amr, ['pwd', 'user']);
  });
});
