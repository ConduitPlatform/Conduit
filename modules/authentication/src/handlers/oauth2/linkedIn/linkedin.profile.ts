import { emailIfVerified } from '../utils/verifiedEmail.js';
import { LinkedInUser } from './linkedin.user.js';

export const LINKEDIN_USERINFO_URL = 'https://api.linkedin.com/v2/userinfo';
export const LINKEDIN_DEFAULT_SCOPES = ['openid', 'profile', 'email'];

/**
 * Maps a userinfo response to the provider payload. `sub` is the provider id and the email
 * is used only when LinkedIn reports it as verified.
 *
 * The userinfo response carries no identifier from the previous v2/me profile, so accounts
 * linked before the OpenID Connect sign-in are not migrated by id. They are linked again
 * through the verified email when account linking is enabled.
 */
export function mapLinkedInProfile(profile: LinkedInUser | undefined) {
  if (!profile || typeof profile.sub !== 'string' || profile.sub === '') {
    return undefined;
  }
  return {
    id: profile.sub,
    email: emailIfVerified(profile.email, profile.email_verified),
    data: { ...profile },
  };
}
