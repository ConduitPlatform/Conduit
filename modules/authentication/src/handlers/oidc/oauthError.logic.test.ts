import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  bearerChallenge,
  errorBody,
  jsonResponse,
  OAuthProtocolError,
  protocolErrorResponse,
} from './oauthError.logic.js';
import { extractBearerToken } from './userinfo.logic.js';
import { evaluateReauthentication } from './requests.logic.js';

describe('OAuth error responses', () => {
  it('uses the RFC 6749 statuses', () => {
    assert.equal(new OAuthProtocolError('invalid_request').status, 400);
    assert.equal(new OAuthProtocolError('invalid_client').status, 401);
    assert.equal(new OAuthProtocolError('invalid_grant').status, 400);
    assert.equal(new OAuthProtocolError('unsupported_grant_type').status, 400);
    assert.equal(new OAuthProtocolError('invalid_token').status, 401);
  });

  it('answers with a flat json body and no-store headers', () => {
    const res = protocolErrorResponse(
      new OAuthProtocolError('invalid_grant', 'expired code'),
    );
    assert.equal(res.statusCode, 400);
    assert.deepEqual(JSON.parse(res.result), {
      error: 'invalid_grant',
      error_description: 'expired code',
    });
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(res.headers.Pragma, 'no-cache');
  });

  it('carries the challenge header of invalid_client', () => {
    const res = protocolErrorResponse(
      new OAuthProtocolError('invalid_client', undefined, {
        headers: { 'WWW-Authenticate': 'Basic realm="oauth"' },
      }),
    );
    assert.equal(res.statusCode, 401);
    assert.equal(res.headers['WWW-Authenticate'], 'Basic realm="oauth"');
  });

  it('builds bodies and bearer challenges', () => {
    assert.deepEqual(errorBody('invalid_request'), { error: 'invalid_request' });
    assert.equal(bearerChallenge(), 'Bearer');
    assert.equal(bearerChallenge('invalid_token'), 'Bearer error="invalid_token"');
    assert.equal(
      bearerChallenge('invalid_token', 'bad "token"'),
      'Bearer error="invalid_token", error_description="bad  token "',
    );
    assert.equal(jsonResponse(200, { a: 1 }).statusCode, 200);
  });
});

describe('userinfo bearer extraction', () => {
  it('reads the header or the body field', () => {
    assert.equal(extractBearerToken('Bearer abc', undefined), 'abc');
    assert.equal(extractBearerToken('bearer abc', undefined), 'abc');
    assert.equal(extractBearerToken(undefined, 'xyz'), 'xyz');
    assert.equal(extractBearerToken(undefined, undefined), null);
    assert.equal(extractBearerToken('Basic abc', undefined), null);
  });

  it('refuses two methods at once', () => {
    assert.throws(
      () => extractBearerToken('Bearer a', 'b'),
      (e: unknown) => e instanceof OAuthProtocolError && e.error === 'invalid_request',
    );
  });
});

describe('re-authentication rules', () => {
  const NOW = 1_800_000_000_000;
  const input = {
    authTime: NOW / 1000 - 60,
    prompt: [] as string[],
    requestedAt: NOW - 30_000,
    now: NOW,
  };

  it('passes without max_age and prompt', () => {
    assert.equal(evaluateReauthentication(input), null);
  });

  it('enforces max_age against auth_time', () => {
    assert.equal(evaluateReauthentication({ ...input, maxAge: 120 }), null);
    assert.equal(
      evaluateReauthentication({ ...input, maxAge: 30 })?.error,
      'login_required',
    );
    assert.equal(
      evaluateReauthentication({ ...input, maxAge: 0 })?.error,
      'login_required',
    );
  });

  it('requires a login after the request for prompt=login', () => {
    const prompt = ['login'];
    assert.equal(evaluateReauthentication({ ...input, prompt })?.error, 'login_required');
    assert.equal(
      evaluateReauthentication({ ...input, prompt, authTime: NOW / 1000 - 10 }),
      null,
    );
  });
});
