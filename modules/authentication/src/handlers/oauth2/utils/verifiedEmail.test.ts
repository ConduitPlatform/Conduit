import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  emailIfVerified,
  isAppleEmailVerified,
  isMicrosoftEmailTrusted,
  isSpecificMicrosoftTenant,
  pickVerifiedEmail,
} from './verifiedEmail.js';

describe('pickVerifiedEmail', () => {
  it('returns the primary verified address', () => {
    assert.equal(
      pickVerifiedEmail([
        { email: 'other@x.io', verified: true, primary: false },
        { email: 'main@x.io', verified: true, primary: true },
      ]),
      'main@x.io',
    );
  });

  it('ignores an unverified primary address', () => {
    assert.equal(
      pickVerifiedEmail([{ email: 'main@x.io', verified: false, primary: true }]),
      undefined,
    );
  });

  it('ignores a verified address that is not primary', () => {
    assert.equal(
      pickVerifiedEmail([{ email: 'other@x.io', verified: true, primary: false }]),
      undefined,
    );
  });

  it('requires the flags to be strictly true', () => {
    assert.equal(
      pickVerifiedEmail([{ email: 'a@x.io', verified: 'true', primary: 1 }]),
      undefined,
    );
  });

  it('handles missing or malformed lists', () => {
    assert.equal(pickVerifiedEmail(undefined), undefined);
    assert.equal(pickVerifiedEmail(null), undefined);
    assert.equal(pickVerifiedEmail([]), undefined);
    assert.equal(
      pickVerifiedEmail([{ email: '', verified: true, primary: true }]),
      undefined,
    );
  });
});

describe('emailIfVerified', () => {
  it('returns the address only for a true flag', () => {
    assert.equal(emailIfVerified('a@x.io', true), 'a@x.io');
    assert.equal(emailIfVerified('a@x.io', false), undefined);
    assert.equal(emailIfVerified('a@x.io', undefined), undefined);
    assert.equal(emailIfVerified('a@x.io', 'true'), undefined);
    assert.equal(emailIfVerified(undefined, true), undefined);
    assert.equal(emailIfVerified('  ', true), undefined);
  });
});

describe('isAppleEmailVerified', () => {
  it('accepts a boolean or the string true', () => {
    assert.equal(isAppleEmailVerified(true), true);
    assert.equal(isAppleEmailVerified('true'), true);
    assert.equal(isAppleEmailVerified('false'), false);
    assert.equal(isAppleEmailVerified(false), false);
    assert.equal(isAppleEmailVerified(undefined), false);
  });
});

describe('Microsoft email trust', () => {
  it('treats the multi-tenant values as not specific', () => {
    for (const value of ['', 'common', 'Organizations', 'consumers', undefined, null]) {
      assert.equal(isSpecificMicrosoftTenant(value), false);
    }
  });

  it('treats a tenant id as specific', () => {
    assert.equal(isSpecificMicrosoftTenant('72f988bf-86f1-41af-91ab-2d7cd011db47'), true);
    assert.equal(isSpecificMicrosoftTenant('contoso.onmicrosoft.com'), true);
  });

  it('trusts mail for a specific tenant or with the opt-in', () => {
    assert.equal(isMicrosoftEmailTrusted({ tenantId: '', trustEmail: false }), false);
    assert.equal(isMicrosoftEmailTrusted({ tenantId: 'common' }), false);
    assert.equal(isMicrosoftEmailTrusted({ tenantId: 'common', trustEmail: true }), true);
    assert.equal(isMicrosoftEmailTrusted({ tenantId: 'contoso.onmicrosoft.com' }), true);
  });
});
