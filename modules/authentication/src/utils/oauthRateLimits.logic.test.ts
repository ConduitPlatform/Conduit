import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultOAuthRateLimits,
  oauthRateLimitsOf,
  parseOAuthRateLimitsPatch,
} from './oauthRateLimits.logic.js';
import { prepareOAuthServerConfigUpdate } from './oauthServer.logic.js';

describe('oauth rate limits', () => {
  it('defaults match the current route limits', () => {
    const d = defaultOAuthRateLimits();
    assert.deepEqual(d.authorize, { maxRequests: 120, resetInterval: 900 });
    assert.deepEqual(d.resume, { maxRequests: 120, resetInterval: 900 });
    assert.deepEqual(d.token, { maxRequests: 200, resetInterval: 900 });
    assert.deepEqual(d.userinfo, { maxRequests: 600, resetInterval: 900 });
    assert.deepEqual(d.revoke, { maxRequests: 100, resetInterval: 900 });
    assert.deepEqual(d.request, { maxRequests: 60, resetInterval: 900 });
    assert.deepEqual(d.connectionInit, { maxRequests: 35, resetInterval: 900 });
    assert.deepEqual(d.connectionCallback, { maxRequests: 50, resetInterval: 3600 });
  });

  it('defaults are fresh copies', () => {
    defaultOAuthRateLimits().token.maxRequests = 1;
    assert.equal(defaultOAuthRateLimits().token.maxRequests, 200);
  });

  it('parses stored values and falls back per field', () => {
    const l = oauthRateLimitsOf({
      token: { maxRequests: 5, resetInterval: 'x' },
      revoke: { maxRequests: -1, resetInterval: 60 },
      userinfo: 7,
    });
    assert.deepEqual(l.token, { maxRequests: 5, resetInterval: 900 });
    assert.deepEqual(l.revoke, { maxRequests: 100, resetInterval: 60 });
    assert.deepEqual(l.userinfo, { maxRequests: 600, resetInterval: 900 });
    assert.deepEqual(oauthRateLimitsOf(undefined), defaultOAuthRateLimits());
  });

  it('validates writes', () => {
    const oauthRateLimitsError = (v: unknown) => parseOAuthRateLimitsPatch(v).error;
    assert.equal(oauthRateLimitsError({ token: { maxRequests: 10 } }), null);
    assert.equal(oauthRateLimitsError({}), null);
    assert.match(oauthRateLimitsError([]) ?? '', /object/);
    assert.match(oauthRateLimitsError({ nope: {} }) ?? '', /not a known limit/);
    assert.match(oauthRateLimitsError({ token: 5 }) ?? '', /must be an object/);
    assert.match(oauthRateLimitsError({ token: { x: 1 } }) ?? '', /not a known field/);
    assert.match(oauthRateLimitsError({ token: { maxRequests: 0 } }) ?? '', /between 1/);
    assert.match(oauthRateLimitsError({ token: { maxRequests: 1.5 } }) ?? '', /integer/);
    assert.match(
      oauthRateLimitsError({ token: { maxRequests: 100_001 } }) ?? '',
      /100000/,
    );
    assert.match(
      oauthRateLimitsError({ token: { resetInterval: 86_401 } }) ?? '',
      /86400/,
    );
    assert.match(
      oauthRateLimitsError({ token: { resetInterval: '5' } }) ?? '',
      /integer/,
    );
  });

  it('picks the present fields of a valid write', () => {
    assert.deepEqual(
      parseOAuthRateLimitsPatch({ token: { maxRequests: 3 }, revoke: {} }).patch,
      { token: { maxRequests: 3 }, revoke: {} },
    );
  });

  it('is passed through the global config update and validated', () => {
    const ok = prepareOAuthServerConfigUpdate(
      {},
      { oauthServer: { rateLimits: { token: { maxRequests: 9 } }, issuer: 'x' } },
      undefined,
    );
    assert.equal(ok.error, null);
    assert.deepEqual(ok.incoming?.oauthServer, {
      rateLimits: { token: { maxRequests: 9 } },
    });
    const bad = prepareOAuthServerConfigUpdate(
      {},
      { oauthServer: { rateLimits: { token: { maxRequests: 0 } } } },
      undefined,
    );
    assert.match(bad.error ?? '', /maxRequests/);
  });
});
