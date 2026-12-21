import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
import {
  buildDiscoveryDocument,
  buildJwks,
  cacheableJson,
  OIDC_CACHE_CONTROL,
  publishedPublicKeys,
} from './discovery.logic.js';
import { ensureOidcSigning, rotateOidc } from '../../utils/oidcSigningKeys.logic.js';
import { emptySigning } from '../../utils/signingKeys.logic.js';

const issuer = 'https://api.example.com/hook/authentication/oidc/acme';

describe('discovery document', () => {
  const doc = buildDiscoveryDocument({
    issuer,
    allowedScopes: ['openid', 'email', 'offline_access'],
    offlineAccess: true,
  });

  it('advertises the endpoints under the issuer', () => {
    assert.equal(doc.issuer, issuer);
    assert.equal(doc.authorization_endpoint, `${issuer}/authorize`);
    assert.equal(doc.token_endpoint, `${issuer}/token`);
    assert.equal(doc.userinfo_endpoint, `${issuer}/userinfo`);
    assert.equal(doc.revocation_endpoint, `${issuer}/revoke`);
    assert.equal(doc.jwks_uri, `${issuer}/jwks`);
  });

  it('advertises only what is supported', () => {
    assert.deepEqual(doc.response_types_supported, ['code']);
    assert.deepEqual(doc.response_modes_supported, ['query']);
    assert.deepEqual(doc.grant_types_supported, ['authorization_code', 'refresh_token']);
    assert.deepEqual(doc.subject_types_supported, ['public']);
    assert.deepEqual(doc.id_token_signing_alg_values_supported, ['RS256']);
    assert.deepEqual(doc.code_challenge_methods_supported, ['S256']);
    assert.deepEqual(doc.token_endpoint_auth_methods_supported, [
      'client_secret_basic',
      'client_secret_post',
      'none',
    ]);
    assert.deepEqual(
      doc.revocation_endpoint_auth_methods_supported,
      doc.token_endpoint_auth_methods_supported,
    );
    assert.equal(doc.authorization_response_iss_parameter_supported, true);
    assert.equal(doc.request_parameter_supported, false);
    assert.equal(doc.request_uri_parameter_supported, false);
    assert.equal(doc.claims_parameter_supported, false);
    assert.deepEqual(doc.scopes_supported, ['openid', 'email', 'offline_access']);
    for (const claim of [
      'sub',
      'auth_time',
      'amr',
      'azp',
      'membership',
      'email_verified',
    ]) {
      assert.ok(doc.claims_supported.includes(claim), claim);
    }
  });

  it('drops refresh tokens and offline_access when offline access is off', () => {
    const off = buildDiscoveryDocument({
      issuer,
      allowedScopes: ['openid', 'offline_access'],
      offlineAccess: false,
    });
    assert.deepEqual(off.grant_types_supported, ['authorization_code']);
    assert.deepEqual(off.scopes_supported, ['openid']);
  });

  it('serializes flat JSON with no result wrapper', () => {
    const json = JSON.parse(JSON.stringify(doc));
    assert.equal(json.issuer, issuer);
    assert.equal('result' in json, false);
  });
});

describe('jwks', () => {
  it('publishes the current key as an RS256 signature JWK', async () => {
    const signing = ensureOidcSigning(emptySigning());
    const { keys } = await buildJwks(signing, 0);
    assert.equal(keys.length, 1);
    const [jwk] = keys as any[];
    assert.equal(jwk.kty, 'RSA');
    assert.equal(jwk.kid, signing.kid);
    assert.equal(jwk.alg, 'RS256');
    assert.equal(jwk.use, 'sig');
    assert.ok(jwk.n && jwk.e);
    assert.equal('d' in jwk, false);
    const roundTrip = createPublicKey({ key: jwk, format: 'jwk' });
    assert.equal(roundTrip.asymmetricKeyType, 'rsa');
  });

  it('adds the previous key only inside the overlap window', async () => {
    const first = ensureOidcSigning(emptySigning());
    const rotated = rotateOidc(first, 1_000);
    const inside = await buildJwks(rotated, 1_000 + 4_199_999);
    assert.deepEqual(
      inside.keys.map(k => k.kid),
      [rotated.kid, first.kid],
    );
    const after = await buildJwks(rotated, 1_000 + 4_200_000);
    assert.deepEqual(
      after.keys.map(k => k.kid),
      [rotated.kid],
    );
  });

  it('is empty without a keyset', () => {
    assert.deepEqual(publishedPublicKeys(emptySigning(), 0), []);
    assert.deepEqual(publishedPublicKeys(null, 0), []);
  });
});

describe('cacheableJson', () => {
  it('leaves caching to the client through a header instead of the router response cache', () => {
    const response = cacheableJson({ keys: [] });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['Cache-Control'], OIDC_CACHE_CONTROL);
    assert.deepEqual(JSON.parse(response.result), { keys: [] });
  });
});
