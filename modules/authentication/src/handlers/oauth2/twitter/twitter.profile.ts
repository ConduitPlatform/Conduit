import { TwitterUser } from './twitter.user.js';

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
