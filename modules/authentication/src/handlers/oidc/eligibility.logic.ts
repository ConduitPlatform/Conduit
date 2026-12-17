import { authErrors } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';

export type EligibilityUser = {
  active: boolean;
  isAnonymous?: boolean;
  homeRealm?: unknown;
  hasTwoFA: boolean;
  isVerified: boolean;
};

export type EligibilityInput = {
  /** realm team id of the issuer, null for the global one */
  issuerRealm: string | null;
  allowGuests: boolean;
  user: EligibilityUser;
  hasGuestMembership: boolean;
  /** policies of the issuer realm (null for the global issuer) */
  policies: { requireTwoFa: boolean; requireVerifiedEmail: boolean } | null;
  /** the session behind the request passed its second factor (always true on refresh) */
  twoFaPassed: boolean;
};

export type EligibilityFailure =
  | 'blocked'
  | 'anonymous'
  | 'has_home_realm'
  | 'not_member'
  | 'guests_not_allowed'
  | 'two_fa_required'
  | 'two_fa_not_passed'
  | 'email_unverified';

export type Eligibility =
  | { ok: true; membership: 'home' | 'guest' | null }
  | { ok: false; reason: EligibilityFailure };

/**
 * Who may hold OAuth tokens of an issuer. Global issuer: only users without a home realm.
 * Realm issuer: home members, and guests only when the realm allows them. Realm policies
 * (2FA, verified email) apply on top.
 */
export function evaluateEligibility(input: EligibilityInput): Eligibility {
  const { issuerRealm, user } = input;
  if (!user.active) return { ok: false, reason: 'blocked' };
  if (user.isAnonymous) return { ok: false, reason: 'anonymous' };
  const home = user.homeRealm ? String(user.homeRealm) : null;
  let membership: 'home' | 'guest' | null = null;
  if (issuerRealm === null) {
    if (home) return { ok: false, reason: 'has_home_realm' };
  } else if (home === issuerRealm) {
    membership = 'home';
  } else if (input.hasGuestMembership) {
    if (!input.allowGuests) return { ok: false, reason: 'guests_not_allowed' };
    membership = 'guest';
  } else {
    return { ok: false, reason: 'not_member' };
  }
  if (input.policies?.requireTwoFa) {
    if (!user.hasTwoFA) return { ok: false, reason: 'two_fa_required' };
    if (!input.twoFaPassed) return { ok: false, reason: 'two_fa_not_passed' };
  }
  if (input.policies?.requireVerifiedEmail && !user.isVerified) {
    return { ok: false, reason: 'email_unverified' };
  }
  return { ok: true, membership };
}

/** The Conduit error of a failed eligibility check, for the authenticated `complete` route. */
export function eligibilityError(reason: EligibilityFailure) {
  switch (reason) {
    case 'blocked':
      return authErrors.USER_BLOCKED;
    case 'two_fa_required':
      return errors.TWO_FA_REQUIRED_FOR_REALM;
    case 'two_fa_not_passed':
      return authErrors.TWO_FA_REQUIRED;
    case 'guests_not_allowed':
      return errors.GUESTS_NOT_ALLOWED;
    default:
      return errors.REALM_ACCESS_DENIED;
  }
}
