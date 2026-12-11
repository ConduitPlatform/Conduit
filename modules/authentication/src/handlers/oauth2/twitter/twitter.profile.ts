import { TwitterUser } from './twitter.user.js';

/** Query appended to the users/me request so the confirmed email is part of the response. */
export const TWITTER_PROFILE_FIELDS = 'user.fields=confirmed_email';

/** The profile object of the `data` member in a users/me response. */
export function mapTwitterProfile(profile: (TwitterUser & { id: string }) | undefined) {
  if (!profile || typeof profile.id !== 'string' || profile.id === '') {
    return undefined;
  }
  const confirmed = profile.confirmed_email;
  const email =
    typeof confirmed === 'string' && confirmed.trim() !== ''
      ? confirmed.trim()
      : undefined;
  return { id: profile.id, email, data: { ...profile } };
}
