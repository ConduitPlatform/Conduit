import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateReauthentication } from './requests.logic.js';

const base = { prompt: [] as string[], requestedAt: 100_000, now: 400_000 };

describe('evaluateReauthentication', () => {
  it('passes without max_age and prompt, and within max_age', () => {
    assert.equal(evaluateReauthentication({ ...base, authTime: 10 }), null);
    assert.equal(evaluateReauthentication({ ...base, authTime: 50, maxAge: 400 }), null);
  });

  it('rejects a session older than max_age', () => {
    assert.equal(
      evaluateReauthentication({ ...base, authTime: 10, maxAge: 60 })?.error,
      'login_required',
    );
  });

  it('accepts a login made for this request even when max_age is shorter than the delay', () => {
    // logged in within the request's second, completed five minutes later
    assert.equal(evaluateReauthentication({ ...base, authTime: 100, maxAge: 60 }), null);
    assert.equal(evaluateReauthentication({ ...base, authTime: 99.5, maxAge: 1 }), null);
  });

  it('keeps the prompt=login rule', () => {
    assert.equal(
      evaluateReauthentication({ ...base, authTime: 50, prompt: ['login'] })?.error,
      'login_required',
    );
    assert.equal(
      evaluateReauthentication({ ...base, authTime: 100, prompt: ['login'] }),
      null,
    );
  });
});
