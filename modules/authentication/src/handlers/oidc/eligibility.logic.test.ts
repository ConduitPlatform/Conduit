import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { errors } from '../../errors.js';
import { evaluateEligibility, eligibilityError } from './eligibility.logic.js';

const user = { active: true, hasTwoFA: false, isVerified: true };
const base = {
  issuerRealm: null as string | null,
  allowGuests: false,
  user,
  hasGuestMembership: false,
  policies: null,
  twoFaPassed: true,
};

describe('OAuth eligibility', () => {
  it('lets a global user (no home realm) use the global issuer', () => {
    assert.deepEqual(evaluateEligibility(base), { ok: true, membership: null });
  });

  it('refuses a user with a home realm at the global issuer (N1)', () => {
    assert.deepEqual(
      evaluateEligibility({ ...base, user: { ...user, homeRealm: 'r1' } }),
      {
        ok: false,
        reason: 'has_home_realm',
      },
    );
  });

  it('lets home members into their realm issuer and refuses outsiders', () => {
    const realm = { ...base, issuerRealm: 'r1' };
    assert.deepEqual(
      evaluateEligibility({ ...realm, user: { ...user, homeRealm: 'r1' } }),
      {
        ok: true,
        membership: 'home',
      },
    );
    assert.deepEqual(evaluateEligibility(realm), { ok: false, reason: 'not_member' });
    assert.deepEqual(
      evaluateEligibility({ ...realm, user: { ...user, homeRealm: 'r2' } }),
      {
        ok: false,
        reason: 'not_member',
      },
    );
  });

  it('admits guests only when the realm allows them', () => {
    const guest = {
      ...base,
      issuerRealm: 'r1',
      hasGuestMembership: true,
      user: { ...user, homeRealm: 'r2' },
    };
    assert.deepEqual(evaluateEligibility(guest), {
      ok: false,
      reason: 'guests_not_allowed',
    });
    assert.deepEqual(evaluateEligibility({ ...guest, allowGuests: true }), {
      ok: true,
      membership: 'guest',
    });
  });

  it('refuses blocked and anonymous users', () => {
    assert.deepEqual(evaluateEligibility({ ...base, user: { ...user, active: false } }), {
      ok: false,
      reason: 'blocked',
    });
    assert.deepEqual(
      evaluateEligibility({ ...base, user: { ...user, isAnonymous: true } }),
      {
        ok: false,
        reason: 'anonymous',
      },
    );
  });

  it('applies the realm 2FA and verified email policies', () => {
    const realm = {
      ...base,
      issuerRealm: 'r1',
      user: { ...user, homeRealm: 'r1' },
      policies: { requireTwoFa: true, requireVerifiedEmail: true },
    };
    assert.deepEqual(evaluateEligibility(realm), {
      ok: false,
      reason: 'two_fa_required',
    });
    const withTwoFa = { ...realm, user: { ...realm.user, hasTwoFA: true } };
    assert.deepEqual(evaluateEligibility({ ...withTwoFa, twoFaPassed: false }), {
      ok: false,
      reason: 'two_fa_not_passed',
    });
    assert.deepEqual(evaluateEligibility(withTwoFa), { ok: true, membership: 'home' });
    assert.deepEqual(
      evaluateEligibility({
        ...withTwoFa,
        user: { ...withTwoFa.user, isVerified: false },
      }),
      { ok: false, reason: 'email_unverified' },
    );
  });

  it('maps failures to Conduit errors', () => {
    assert.equal(eligibilityError('two_fa_required'), errors.TWO_FA_REQUIRED_FOR_REALM);
    assert.equal(eligibilityError('guests_not_allowed'), errors.GUESTS_NOT_ALLOWED);
    assert.equal(eligibilityError('not_member'), errors.REALM_ACCESS_DENIED);
    assert.equal(eligibilityError('has_home_realm'), errors.REALM_ACCESS_DENIED);
    assert.equal(eligibilityError('blocked').conduitCode, 'USER_BLOCKED');
  });
});
