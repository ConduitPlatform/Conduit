import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  bindingCookieName,
  checkClientAndRedirect,
  errorRedirectUrl,
  loginRedirectUrl,
  redirectUriMatches,
  resolveScopes,
  successRedirectUrl,
  validateAuthorizeParams,
} from './authorize.logic.js';
import { s256Challenge } from './pkce.logic.js';

const client = {
  clientId: 'c1',
  realm: null,
  disabled: false,
  redirectUris: ['https://app.example/cb', 'http://127.0.0.1/cb', 'com.example.app:/cb'],
  allowedScopes: ['openid', 'profile', 'email', 'offline_access'],
};
const server = {
  allowedScopes: ['openid', 'profile', 'email', 'offline_access'],
  offlineAccess: true,
};
const challenge = s256Challenge('a'.repeat(64));
const base = {
  response_type: 'code',
  client_id: 'c1',
  redirect_uri: 'https://app.example/cb',
  scope: 'openid email',
  code_challenge: challenge,
  code_challenge_method: 'S256',
  state: 'xyz',
};

function failure(overrides: Record<string, unknown>, srv = server) {
  const result = validateAuthorizeParams({ ...base, ...overrides }, client, srv);
  assert.equal(result.ok, false);
  return result as Extract<typeof result, { ok: false }>;
}

describe('authorize: client and redirect decision (never redirect on these)', () => {
  it('accepts a registered client and exact redirect uri', () => {
    assert.deepEqual(checkClientAndRedirect(base, client, null), {
      ok: true,
      redirectUri: 'https://app.example/cb',
    });
  });

  it('refuses a missing, unknown, disabled or foreign client', () => {
    assert.equal(checkClientAndRedirect({}, client, null).ok, false);
    assert.equal(checkClientAndRedirect(base, null, null).ok, false);
    assert.equal(
      checkClientAndRedirect(base, { ...client, disabled: true }, null).ok,
      false,
    );
    assert.equal(checkClientAndRedirect(base, client, 'realm1').ok, false);
    assert.equal(
      checkClientAndRedirect(base, { ...client, realm: 'realm1' }, null).ok,
      false,
    );
    assert.equal(
      checkClientAndRedirect(base, { ...client, realm: 'realm1' }, 'realm1').ok,
      true,
    );
  });

  it('refuses a missing or unregistered redirect uri, with no prefix or case tolerance', () => {
    const check = (redirect_uri?: string) =>
      checkClientAndRedirect({ ...base, redirect_uri }, client, null).ok;
    assert.equal(check(undefined), false);
    assert.equal(check('https://app.example/cb/'), false);
    assert.equal(check('https://app.example/cb?x=1'), false);
    assert.equal(check('https://APP.example/cb2'), false);
    assert.equal(check('https://evil.example/cb'), false);
    assert.equal(check('com.example.app:/cb'), true);
  });

  it('lets a registered loopback uri use any port only', () => {
    assert.equal(
      redirectUriMatches(client.redirectUris, 'http://127.0.0.1:5555/cb'),
      true,
    );
    assert.equal(
      redirectUriMatches(client.redirectUris, 'http://127.0.0.1:5555/other'),
      false,
    );
    assert.equal(
      redirectUriMatches(client.redirectUris, 'http://localhost:5555/cb'),
      false,
    );
    assert.equal(
      redirectUriMatches(client.redirectUris, 'https://app.example:444/cb'),
      false,
    );
  });
});

describe('authorize: protocol parameters (redirected errors)', () => {
  it('accepts a valid request and normalizes it', () => {
    const result = validateAuthorizeParams(
      { ...base, nonce: 'n', prompt: 'login consent', max_age: '300' },
      client,
      server,
    );
    assert.equal(result.ok, true);
    assert.deepEqual((result as { ok: true; request: unknown }).request, {
      scope: ['openid', 'email'],
      state: 'xyz',
      nonce: 'n',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      prompt: ['login', 'consent'],
      maxAge: 300,
    });
  });

  it('rejects request and request_uri explicitly', () => {
    assert.equal(failure({ request: 'jwt' }).error, 'request_not_supported');
    assert.equal(
      failure({ request_uri: 'https://x' }).error,
      'request_uri_not_supported',
    );
  });

  it('allows only response_type code and response_mode query', () => {
    assert.equal(failure({ response_type: 'token' }).error, 'unsupported_response_type');
    assert.equal(
      failure({ response_type: undefined }).error,
      'unsupported_response_type',
    );
    assert.equal(failure({ response_mode: 'fragment' }).error, 'invalid_request');
  });

  it('requires openid and keeps scopes within client and server', () => {
    assert.equal(failure({ scope: undefined }).error, 'invalid_scope');
    assert.equal(failure({ scope: 'email' }).error, 'invalid_scope');
    assert.equal(failure({ scope: 'openid admin' }).error, 'invalid_scope');
    const narrowServer = { ...server, allowedScopes: ['openid'] };
    assert.equal(failure({ scope: 'openid email' }, narrowServer).error, 'invalid_scope');
    const narrowClient = { ...client, allowedScopes: ['openid'] };
    const result = validateAuthorizeParams(
      { ...base, scope: 'openid email' },
      narrowClient,
      server,
    );
    assert.equal(result.ok, false);
  });

  it('drops offline_access when the server has it off, rejects other unknown scopes', () => {
    const off = { ...server, offlineAccess: false };
    const result = validateAuthorizeParams(
      { ...base, scope: 'openid offline_access' },
      client,
      off,
    );
    assert.deepEqual(
      (result as { ok: true; request: { scope: string[] } }).request.scope,
      ['openid'],
    );
    assert.deepEqual(resolveScopes(['openid'], ['openid'], ['openid'], false), {
      ok: true,
      scope: ['openid'],
    });
  });

  it('makes PKCE S256 mandatory', () => {
    assert.equal(failure({ code_challenge: undefined }).error, 'invalid_request');
    assert.equal(failure({ code_challenge_method: undefined }).error, 'invalid_request');
    assert.equal(failure({ code_challenge_method: 'plain' }).error, 'invalid_request');
    assert.equal(failure({ code_challenge: 'short' }).error, 'invalid_request');
  });

  it('lets a client with requirePkce off skip PKCE, but checks a challenge it sends', () => {
    const relaxed = { ...client, requirePkce: false };
    const skipped = validateAuthorizeParams(
      {
        ...base,
        nonce: 'n1',
        code_challenge: undefined,
        code_challenge_method: undefined,
      },
      relaxed,
      server,
    );
    assert.equal(skipped.ok, true);
    const request = (skipped as Extract<typeof skipped, { ok: true }>).request;
    assert.equal(request.codeChallenge, undefined);
    assert.equal(request.codeChallengeMethod, undefined);
    for (const overrides of [
      { code_challenge: 'short' },
      { code_challenge_method: 'plain' },
      { code_challenge: undefined },
    ]) {
      const result = validateAuthorizeParams({ ...base, ...overrides }, relaxed, server);
      assert.equal(result.ok, false);
    }
    const kept = validateAuthorizeParams(base, relaxed, server);
    assert.equal(
      (kept as Extract<typeof kept, { ok: true }>).request.codeChallenge,
      challenge,
    );
  });

  it('requires a nonce when PKCE is skipped', () => {
    const noPkce = {
      ...base,
      code_challenge: undefined,
      code_challenge_method: undefined,
    };
    const result = validateAuthorizeParams(
      noPkce,
      { ...client, requirePkce: false },
      server,
    );
    assert.deepEqual(result, {
      ok: false,
      error: 'invalid_request',
      description: 'nonce is required without PKCE',
    });
    // with PKCE the nonce stays optional
    assert.equal(validateAuthorizeParams(base, client, server).ok, true);
  });

  it('never lets a public client skip PKCE', () => {
    const noPkce = {
      ...base,
      nonce: 'n1',
      code_challenge: undefined,
      code_challenge_method: undefined,
    };
    const result = validateAuthorizeParams(
      noPkce,
      { ...client, clientType: 'public', requirePkce: false },
      server,
    );
    assert.equal(result.ok, false);
    assert.equal(
      (result as Extract<typeof result, { ok: false }>).description,
      'code_challenge is required (PKCE)',
    );
  });

  it('validates prompt and max_age', () => {
    assert.equal(failure({ prompt: 'select_account' }).error, 'invalid_request');
    assert.equal(failure({ prompt: 'none login' }).error, 'invalid_request');
    assert.equal(failure({ prompt: 'none' }).error, 'login_required');
    assert.equal(failure({ max_age: '-1' }).error, 'invalid_request');
    assert.equal(failure({ max_age: '1.5' }).error, 'invalid_request');
    assert.equal(failure({ max_age: 'abc' }).error, 'invalid_request');
    const zero = validateAuthorizeParams({ ...base, max_age: '0' }, client, server);
    assert.equal((zero as { ok: true; request: { maxAge: number } }).request.maxAge, 0);
  });
});

describe('authorize: redirects', () => {
  it('builds error redirects with state and iss', () => {
    const url = new URL(
      errorRedirectUrl(
        'https://app.example/cb?a=1',
        'https://i.example/oidc',
        'access_denied',
        'no',
        's 1',
      ),
    );
    assert.equal(url.searchParams.get('a'), '1');
    assert.equal(url.searchParams.get('error'), 'access_denied');
    assert.equal(url.searchParams.get('error_description'), 'no');
    assert.equal(url.searchParams.get('state'), 's 1');
    assert.equal(url.searchParams.get('iss'), 'https://i.example/oidc');
  });

  it('builds success redirects for custom schemes and omits an absent state', () => {
    const url = successRedirectUrl(
      'com.example.app:/cb',
      'https://i.example/oidc',
      'CODE',
      undefined,
    );
    assert.ok(url.startsWith('com.example.app:/cb?'));
    const parsed = new URL(url);
    assert.equal(parsed.searchParams.get('code'), 'CODE');
    assert.equal(parsed.searchParams.has('state'), false);
    assert.equal(parsed.searchParams.get('iss'), 'https://i.example/oidc');
  });

  it('appends oauth_request to the login url without losing its query', () => {
    const url = new URL(
      loginRedirectUrl('https://login.example/signin?theme=dark', 'a b&c'),
    );
    assert.equal(url.searchParams.get('theme'), 'dark');
    assert.equal(url.searchParams.get('oauth_request'), 'a b&c');
  });

  it('names the binding cookie after the request', () => {
    assert.equal(
      bindingCookieName('abcdefghijklmnopqrstuvwxyz'),
      'cnd_oidc_abcdefghijklmnop',
    );
  });
});
