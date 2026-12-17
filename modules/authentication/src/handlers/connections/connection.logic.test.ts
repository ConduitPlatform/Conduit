import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAuthorizeUrl,
  connectionCallbackUrl,
  connectionSlugError,
  decideUserResolution,
  effectiveAccountLinking,
  issuerParamValid,
  normalizeScopes,
  UserResolutionInput,
} from './connection.logic.js';

describe('connectionSlugError', () => {
  it('accepts realm-style slugs', () => {
    for (const slug of ['partner-sso', 'b2', 'conduit-b']) {
      assert.equal(connectionSlugError(slug), null, slug);
    }
  });

  it('rejects malformed slugs', () => {
    for (const slug of [
      '',
      'A',
      'a',
      '-ab',
      'a_b',
      'a b',
      'x'.repeat(64),
      5,
      undefined,
    ]) {
      assert.notEqual(connectionSlugError(slug), null, String(slug));
    }
  });

  it('rejects built-in providers and reserved words', () => {
    for (const slug of [
      'google',
      'github',
      'microsoft',
      'linkedin',
      'twitter',
      'local',
      'conduit',
      'jwks',
      'token',
      'global',
      'native',
    ]) {
      assert.match(connectionSlugError(slug)!, /reserved/, slug);
    }
  });
});

describe('normalizeScopes', () => {
  it('keeps order, dedupes and adds openid', () => {
    assert.deepEqual(normalizeScopes(['email', 'email', 'profile']), [
      'openid',
      'email',
      'profile',
    ]);
    assert.deepEqual(normalizeScopes(['openid', 'email']), ['openid', 'email']);
  });

  it('rejects non-lists and invalid tokens', () => {
    for (const bad of [undefined, 'openid', [], ['a b'], [''], [1], ['a"b']]) {
      assert.equal(typeof normalizeScopes(bad), 'string', JSON.stringify(bad));
    }
  });
});

describe('URLs', () => {
  it('builds the callback url from the canonical host url', () => {
    assert.equal(
      connectionCallbackUrl('https://a.example//', 'partner'),
      'https://a.example/hook/authentication/conduit/partner',
    );
  });

  it('builds an authorize url with PKCE S256 and nonce', () => {
    const url = new URL(
      buildAuthorizeUrl({
        authorizationEndpoint:
          'https://b.example/hook/authentication/oidc/acme/authorize',
        clientId: 'cid',
        redirectUri: 'https://a.example/hook/authentication/conduit/p',
        scopes: ['openid', 'email'],
        state: 's',
        nonce: 'n',
        codeChallenge: 'c',
      }),
    );
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.searchParams.get('scope'), 'openid email');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('nonce'), 'n');
    assert.equal(
      url.searchParams.get('redirect_uri'),
      'https://a.example/hook/authentication/conduit/p',
    );
  });
});

describe('issuerParamValid (RFC 9207)', () => {
  const issuer = 'https://b.example/hook/authentication/oidc/acme';
  it('accepts a matching iss', () => {
    assert.equal(issuerParamValid(issuer, issuer, {}), true);
  });
  it('rejects a different iss, even when not advertised', () => {
    assert.equal(issuerParamValid('https://evil.example', issuer, {}), false);
    assert.equal(issuerParamValid(`${issuer}/`, issuer, {}), false);
  });
  it('requires iss only when the provider advertises it', () => {
    assert.equal(issuerParamValid(undefined, issuer, {}), true);
    assert.equal(
      issuerParamValid(undefined, issuer, {
        authorization_response_iss_parameter_supported: true,
      }),
      false,
    );
  });
});

describe('effectiveAccountLinking', () => {
  it('lets the realm override the connection', () => {
    assert.equal(
      effectiveAccountLinking({ accountLinking: false }, { accountLinking: true }),
      true,
    );
    assert.equal(
      effectiveAccountLinking({ accountLinking: true }, { accountLinking: false }),
      false,
    );
    assert.equal(effectiveAccountLinking({ accountLinking: true }, {}), true);
    assert.equal(effectiveAccountLinking({ accountLinking: false }, null), false);
    assert.equal(
      effectiveAccountLinking({ accountLinking: true }, { accountLinking: null }),
      true,
    );
  });
});

describe('decideUserResolution', () => {
  const base: UserResolutionInput = {
    identityExists: false,
    email: 'a@b.co',
    emailVerified: true,
    trustEmail: true,
    accountLinking: true,
    emailHolder: { active: true, isVerified: true },
  };
  const decide = (overrides: Partial<UserResolutionInput>) =>
    decideUserResolution({ ...base, ...overrides });

  it('uses a linked identity first, whatever the email says', () => {
    assert.deepEqual(decide({ identityExists: true, emailHolder: null }), {
      action: 'identity',
    });
    assert.deepEqual(decide({ identityExists: true, trustEmail: false }), {
      action: 'identity',
    });
  });

  it('links a verified local account when everything is trusted', () => {
    assert.deepEqual(decide({}), { action: 'link' });
  });

  it('refuses to link unless connection trust, linking and remote verification all hold', () => {
    for (const overrides of [
      { trustEmail: false },
      { accountLinking: false },
      { emailVerified: false },
    ]) {
      assert.deepEqual(decide(overrides), {
        action: 'reject',
        error: 'OAUTH_ACCOUNT_LINKING_DISABLED',
      });
    }
  });

  it('refuses to link an unverified or blocked local account', () => {
    assert.deepEqual(decide({ emailHolder: { active: true, isVerified: false } }), {
      action: 'reject',
      error: 'OAUTH_LINK_UNVERIFIED_ACCOUNT',
    });
    assert.deepEqual(decide({ emailHolder: { active: false, isVerified: true } }), {
      action: 'reject',
      error: 'USER_BLOCKED',
    });
  });

  it('registers a trusted, verified email as a verified user holding it', () => {
    assert.deepEqual(decide({ emailHolder: null }), {
      action: 'register',
      isVerified: true,
      storeEmail: true,
    });
  });

  it('never stores or verifies an email the remote did not verify', () => {
    assert.deepEqual(decide({ emailHolder: null, emailVerified: false }), {
      action: 'register',
      isVerified: false,
      storeEmail: false,
    });
  });

  it('never stores or verifies the email of an untrusted connection', () => {
    assert.deepEqual(decide({ emailHolder: null, trustEmail: false }), {
      action: 'register',
      isVerified: false,
      storeEmail: false,
    });
  });

  it('registers without an email, never verified', () => {
    assert.deepEqual(decide({ email: undefined, emailHolder: null }), {
      action: 'register',
      isVerified: false,
      storeEmail: false,
    });
  });
});
