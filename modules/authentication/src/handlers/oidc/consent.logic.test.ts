import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isConsentRequired, mergeScopes, resolveConsent } from './consent.logic.js';

const base = {
  firstParty: false,
  prompt: [],
  requestedScopes: ['openid', 'email'],
  consentedScopes: null,
};

describe('consent decision', () => {
  it('always asks in always mode', () => {
    assert.equal(
      isConsentRequired({
        ...base,
        mode: 'always',
        consentedScopes: ['openid', 'email'],
      }),
      true,
    );
    assert.equal(isConsentRequired({ ...base, mode: 'always', firstParty: true }), true);
  });

  it('asks once in once mode and again for wider scopes', () => {
    assert.equal(isConsentRequired({ ...base, mode: 'once' }), true);
    assert.equal(
      isConsentRequired({ ...base, mode: 'once', consentedScopes: ['openid', 'email'] }),
      false,
    );
    assert.equal(
      isConsentRequired({ ...base, mode: 'once', consentedScopes: ['openid'] }),
      true,
    );
  });

  it('skips first-party clients in skipFirstParty mode only', () => {
    assert.equal(
      isConsentRequired({ ...base, mode: 'skipFirstParty', firstParty: true }),
      false,
    );
    assert.equal(isConsentRequired({ ...base, mode: 'skipFirstParty' }), true);
    assert.equal(
      isConsentRequired({
        ...base,
        mode: 'once',
        firstParty: true,
        consentedScopes: null,
      }),
      true,
    );
  });

  it('prompt=consent always asks', () => {
    assert.equal(
      isConsentRequired({
        ...base,
        mode: 'skipFirstParty',
        firstParty: true,
        prompt: ['consent'],
      }),
      true,
    );
  });

  it('resolves the decision of the login app', () => {
    assert.deepEqual(resolveConsent(true, 'granted'), { kind: 'granted' });
    assert.deepEqual(resolveConsent(true, undefined), { kind: 'missing' });
    assert.deepEqual(resolveConsent(true, 'maybe'), { kind: 'missing' });
    assert.deepEqual(resolveConsent(true, 'denied'), { kind: 'denied' });
    assert.deepEqual(resolveConsent(false, undefined), { kind: 'skipped' });
    assert.deepEqual(resolveConsent(false, 'granted'), { kind: 'granted' });
    assert.deepEqual(resolveConsent(false, 'denied'), { kind: 'denied' });
  });

  it('merges consented scopes without duplicates', () => {
    assert.deepEqual(mergeScopes(['openid'], ['openid', 'email']), ['openid', 'email']);
    assert.deepEqual(mergeScopes(null, ['openid']), ['openid']);
  });
});
