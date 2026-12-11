import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStateCookie,
  codeChallengeFor,
  createStateNonce,
  generateCodeVerifier,
  hashStateNonce,
  isBrowserRequest,
  OAUTH_STATE_COOKIE,
  resolveStateBindingMode,
  shouldBindState,
  stateCookiePath,
  verifyStateNonce,
} from './oauthStateBinding.js';

const noCookies = {
  accessTokens: { setCookie: false },
  refreshTokens: { setCookie: false },
};
const accessCookie = {
  accessTokens: { setCookie: true },
  refreshTokens: { setCookie: false },
};
const refreshCookie = {
  accessTokens: { setCookie: false },
  refreshTokens: { setCookie: true },
};

describe('resolveStateBindingMode', () => {
  it('defaults to auto', () => {
    assert.equal(resolveStateBindingMode({}), 'auto');
    assert.equal(resolveStateBindingMode({ oAuth: { stateBinding: 'bogus' } }), 'auto');
  });

  it('reads required and off', () => {
    assert.equal(
      resolveStateBindingMode({ oAuth: { stateBinding: 'required' } }),
      'required',
    );
    assert.equal(resolveStateBindingMode({ oAuth: { stateBinding: 'off' } }), 'off');
  });
});

describe('shouldBindState', () => {
  it('auto binds when a token cookie is enabled', () => {
    assert.equal(shouldBindState(accessCookie, { browser: true }), true);
    assert.equal(shouldBindState(refreshCookie), true);
  });

  it('auto does not bind without cookie transport', () => {
    assert.equal(shouldBindState(noCookies, { browser: true }), false);
    assert.equal(shouldBindState({}), false);
  });

  it('auto does not bind a request that does not come from a browser', () => {
    assert.equal(shouldBindState(accessCookie, { browser: false }), false);
  });

  it('auto does not force binding for an anonymous-user upgrade without cookies', () => {
    assert.equal(shouldBindState(noCookies, { browser: true }), false);
  });

  it('required always binds', () => {
    const config = { ...noCookies, oAuth: { stateBinding: 'required' } };
    assert.equal(shouldBindState(config, { browser: false }), true);
    assert.equal(shouldBindState(config), true);
  });

  it('off never binds', () => {
    const config = { ...accessCookie, oAuth: { stateBinding: 'off' } };
    assert.equal(shouldBindState(config, { browser: true }), false);
  });
});

describe('isBrowserRequest', () => {
  it('recognises fetch metadata, origin and html navigations', () => {
    assert.equal(isBrowserRequest({ 'sec-fetch-mode': 'cors' }), true);
    assert.equal(isBrowserRequest({ origin: 'https://app.example.com' }), true);
    assert.equal(isBrowserRequest({ accept: 'text/html,application/xhtml+xml' }), true);
  });

  it('treats other clients as non-browser', () => {
    assert.equal(isBrowserRequest(undefined), false);
    assert.equal(isBrowserRequest({}), false);
    assert.equal(isBrowserRequest({ accept: 'application/json' }), false);
  });
});

describe('stateCookiePath', () => {
  it('joins the host URL path with the callback prefix', () => {
    assert.equal(stateCookiePath('https://api.example.com'), '/hook/authentication');
    assert.equal(
      stateCookiePath('https://example.com/conduit/'),
      '/conduit/hook/authentication',
    );
  });

  it('falls back to the bare prefix', () => {
    assert.equal(stateCookiePath(undefined), '/hook/authentication');
    assert.equal(stateCookiePath('not a url'), '/hook/authentication');
  });

  it('is used by the cookie builder', () => {
    const cookie = buildStateCookie('n', false, '/conduit/hook/authentication');
    assert.equal(cookie.options.path, '/conduit/hook/authentication');
  });
});

describe('state nonce', () => {
  it('verifies the nonce against its stored hash', () => {
    const { nonce, hash } = createStateNonce();
    assert.equal(hash, hashStateNonce(nonce));
    assert.equal(verifyStateNonce(hash, nonce), true);
  });

  it('rejects a different, missing or malformed nonce', () => {
    const first = createStateNonce();
    const second = createStateNonce();
    assert.notEqual(first.nonce, second.nonce);
    assert.equal(verifyStateNonce(first.hash, second.nonce), false);
    assert.equal(verifyStateNonce(first.hash, undefined), false);
    assert.equal(verifyStateNonce(first.hash, ''), false);
    assert.equal(verifyStateNonce(undefined, first.nonce), false);
    assert.equal(verifyStateNonce(first.nonce, first.nonce), false);
  });
});

describe('buildStateCookie', () => {
  it('is HttpOnly, Secure, Lax and scoped to the callback path', () => {
    const cookie = buildStateCookie('abc');
    assert.equal(cookie.name, OAUTH_STATE_COOKIE);
    assert.equal(cookie.value, 'abc');
    assert.deepEqual(cookie.options, {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      maxAge: 600000,
      path: '/hook/authentication',
    });
  });

  it('uses SameSite=None for a cross-site callback', () => {
    const cookie = buildStateCookie('abc', true);
    assert.equal(cookie.options.sameSite, 'none');
    assert.equal(cookie.options.secure, true);
  });
});

describe('PKCE helpers', () => {
  it('generates a distinct url-safe verifier per call', () => {
    const a = generateCodeVerifier();
    const b = generateCodeVerifier();
    assert.notEqual(a, b);
    assert.match(a, /^[A-Za-z0-9_-]{43}$/);
  });

  it('derives the S256 challenge', () => {
    // RFC 7636 appendix B
    assert.equal(
      codeChallengeFor('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });
});
