import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  allowedIdTokenAlgs,
  DiscoveryError,
  discoveryUrlFor,
  isDiscoveryFresh,
  normalizeIssuerInput,
  parseDiscoveryDocument,
  pickTokenAuthMethod,
  realmSlugFromIssuer,
  toDiscoverResult,
} from './discovery.logic.js';

const ISSUER = 'https://b.example/hook/authentication/oidc/acme';
const strict = { allowPrivateHosts: false };

function doc(overrides: Record<string, unknown> = {}) {
  return {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/authorize`,
    token_endpoint: `${ISSUER}/token`,
    userinfo_endpoint: `${ISSUER}/userinfo`,
    jwks_uri: `${ISSUER}/jwks`,
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['openid', 'email'],
    token_endpoint_auth_methods_supported: ['client_secret_basic'],
    id_token_signing_alg_values_supported: ['RS256'],
    authorization_response_iss_parameter_supported: true,
    ...overrides,
  };
}

describe('normalizeIssuerInput', () => {
  it('trims and keeps a trailing slash, which discovery urls drop', () => {
    assert.equal(normalizeIssuerInput(` ${ISSUER}/ `), `${ISSUER}/`);
    assert.equal(normalizeIssuerInput(ISSUER), ISSUER);
    assert.equal(discoveryUrlFor(ISSUER), `${ISSUER}/.well-known/openid-configuration`);
    assert.equal(
      discoveryUrlFor(`${ISSUER}/`),
      `${ISSUER}/.well-known/openid-configuration`,
    );
  });
});

describe('parseDiscoveryDocument', () => {
  it('accepts a matching document', () => {
    const parsed = parseDiscoveryDocument(doc(), ISSUER, strict);
    assert.equal(parsed.token_endpoint, `${ISSUER}/token`);
    assert.equal(parsed.authorization_response_iss_parameter_supported, true);
  });

  it('keeps the issuer as reported when only a trailing slash differs', () => {
    assert.equal(
      parseDiscoveryDocument(doc({ issuer: `${ISSUER}/` }), ISSUER, strict).issuer,
      `${ISSUER}/`,
    );
    assert.equal(
      parseDiscoveryDocument(doc({ issuer: ISSUER }), `${ISSUER}/`, strict).issuer,
      ISSUER,
    );
    assert.equal(
      parseDiscoveryDocument(doc({ issuer: `${ISSUER}/` }), `${ISSUER}/`, strict).issuer,
      `${ISSUER}/`,
    );
  });

  it('requires the issuer to match', () => {
    for (const issuer of [
      `${ISSUER}//`,
      'https://evil.example',
      `${ISSUER}x`,
      undefined,
      5,
    ]) {
      assert.throws(
        () => parseDiscoveryDocument(doc({ issuer }), ISSUER, strict),
        DiscoveryError,
      );
    }
  });

  it('requires the endpoints', () => {
    for (const key of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
      assert.throws(() =>
        parseDiscoveryDocument(doc({ [key]: undefined }), ISSUER, strict),
      );
    }
  });

  it('rejects endpoints that are not https (or are credentialed)', () => {
    assert.throws(() =>
      parseDiscoveryDocument(
        doc({ token_endpoint: 'http://b.example/token' }),
        ISSUER,
        strict,
      ),
    );
    assert.throws(() =>
      parseDiscoveryDocument(
        doc({ jwks_uri: 'https://u:p@b.example/jwks' }),
        ISSUER,
        strict,
      ),
    );
    assert.doesNotThrow(() =>
      parseDiscoveryDocument(doc({ token_endpoint: 'http://b.example/token' }), ISSUER, {
        allowPrivateHosts: true,
      }),
    );
  });

  it('rejects providers that cannot do code with S256', () => {
    assert.throws(() =>
      parseDiscoveryDocument(
        doc({ response_types_supported: ['token'] }),
        ISSUER,
        strict,
      ),
    );
    assert.throws(() =>
      parseDiscoveryDocument(
        doc({ code_challenge_methods_supported: ['plain'] }),
        ISSUER,
        strict,
      ),
    );
  });

  it('rejects non-objects', () => {
    for (const value of [null, [], 'x', 1]) {
      assert.throws(() => parseDiscoveryDocument(value, ISSUER, strict), DiscoveryError);
    }
  });
});

describe('realmSlugFromIssuer', () => {
  it('reads the slug of a realm issuer', () => {
    assert.equal(realmSlugFromIssuer(ISSUER), 'acme');
    assert.equal(realmSlugFromIssuer(`${ISSUER}/`), 'acme');
    assert.equal(
      realmSlugFromIssuer('https://h.example/prefix/hook/authentication/oidc/team-1'),
      'team-1',
    );
  });

  it('is null for the global issuer and foreign issuers', () => {
    assert.equal(realmSlugFromIssuer('https://b.example/hook/authentication/oidc'), null);
    assert.equal(realmSlugFromIssuer('https://accounts.google.com'), null);
    assert.equal(realmSlugFromIssuer('nonsense'), null);
  });
});

describe('toDiscoverResult', () => {
  it('maps to the admin contract', () => {
    const result = toDiscoverResult(parseDiscoveryDocument(doc(), ISSUER, strict));
    assert.deepEqual(result, {
      issuer: ISSUER,
      realm: 'acme',
      authorizationEndpoint: `${ISSUER}/authorize`,
      tokenEndpoint: `${ISSUER}/token`,
      userinfoEndpoint: `${ISSUER}/userinfo`,
      jwksUri: `${ISSUER}/jwks`,
      scopesSupported: ['openid', 'email'],
    });
  });

  it('omits what the provider does not advertise', () => {
    const result = toDiscoverResult(
      parseDiscoveryDocument(
        doc({ userinfo_endpoint: undefined, scopes_supported: undefined }),
        ISSUER,
        strict,
      ),
    );
    assert.equal('userinfoEndpoint' in result, false);
    assert.equal('scopesSupported' in result, false);
  });
});

describe('isDiscoveryFresh', () => {
  const now = Date.parse('2026-01-01T12:00:00Z');
  it('is fresh for one hour', () => {
    assert.equal(isDiscoveryFresh(new Date(now - 59 * 60_000), now), true);
    assert.equal(isDiscoveryFresh(new Date(now - 61 * 60_000), now), false);
    assert.equal(isDiscoveryFresh(null, now), false);
    assert.equal(isDiscoveryFresh(new Date(now + 60_000), now), false);
  });
});

describe('pickTokenAuthMethod / allowedIdTokenAlgs', () => {
  it('prefers basic', () => {
    assert.equal(pickTokenAuthMethod(undefined), 'client_secret_basic');
    assert.equal(
      pickTokenAuthMethod(['client_secret_post', 'client_secret_basic']),
      'client_secret_basic',
    );
    assert.equal(pickTokenAuthMethod(['client_secret_post']), 'client_secret_post');
    assert.throws(() => pickTokenAuthMethod(['private_key_jwt']));
  });

  it('never allows symmetric or none algorithms', () => {
    assert.deepEqual(allowedIdTokenAlgs(undefined), ['RS256']);
    assert.deepEqual(allowedIdTokenAlgs(['HS256', 'none']), ['RS256']);
    assert.deepEqual(allowedIdTokenAlgs(['RS256', 'ES256', 'HS256']), ['RS256', 'ES256']);
  });
});
