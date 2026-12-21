import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isOidcPublicPath, OIDC_CORS_HEADERS } from './oidcCors.logic.js';

describe('isOidcPublicPath', () => {
  it('matches the global and realm public endpoints', () => {
    for (const endpoint of ['jwks', 'token', 'userinfo', 'revoke']) {
      assert.ok(isOidcPublicPath(`/hook/authentication/oidc/${endpoint}`), endpoint);
      assert.ok(isOidcPublicPath(`/hook/authentication/oidc/acme/${endpoint}`), endpoint);
    }
    assert.ok(
      isOidcPublicPath('/hook/authentication/oidc/.well-known/openid-configuration'),
    );
    assert.ok(
      isOidcPublicPath('/hook/authentication/oidc/acme/.well-known/openid-configuration'),
    );
  });

  it('leaves authorize, resume and everything else on the configured CORS', () => {
    for (const path of [
      '/hook/authentication/oidc/authorize',
      '/hook/authentication/oidc/acme/authorize',
      '/hook/authentication/oidc/acme/resume',
      '/hook/authentication/oidc/acme/token/extra',
      '/hook/authentication/oidc/a/b/token',
      '/hook/authentication/oidc/token/',
      '/hook/authentication/oidc',
      '/hook/authentication/local',
      '/hook/oidc/token',
      '/hook/other/oidc/token',
      '/hook/other/oidc/acme/jwks',
      '/authentication/oidc/token',
      '/admin/hook/authentication/oidc/token',
      '/hook/authentication/oidcx/token',
      '/hook//oidc/token',
    ]) {
      assert.equal(isOidcPublicPath(path), false, path);
    }
  });

  it('allows no credentials', () => {
    assert.equal(
      Object.keys(OIDC_CORS_HEADERS).some(h => /credentials/i.test(h)),
      false,
    );
  });
});
