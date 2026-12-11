import { emailIfVerified } from '../utils/verifiedEmail.js';
import { LinkedInUser } from './linkedin.user.js';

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
