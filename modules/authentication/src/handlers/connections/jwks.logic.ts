import type { JSONWebKeySet } from 'jose';

/** At most one JWKS refetch per issuer in this window, however many unknown kids arrive. */
export const JWKS_REFETCH_INTERVAL_MS = 30_000;

/** A cached key set is refetched after this long even when it still has the token's kid. */
export const JWKS_MAX_AGE_MS = 60 * 60 * 1000;

export class JwksError extends Error {}

export function parseJwks(raw: unknown): JSONWebKeySet {
  if (
    raw === null ||
    typeof raw !== 'object' ||
    !Array.isArray((raw as { keys?: unknown }).keys) ||
    !(raw as { keys: unknown[] }).keys.every(
      key => key !== null && typeof key === 'object' && !Array.isArray(key),
    )
  ) {
    throw new JwksError('the JWKS document has no key list');
  }
  return { keys: (raw as JSONWebKeySet).keys };
}

export function jwksHasKid(jwks: JSONWebKeySet, kid: string | undefined): boolean {
  if (kid === undefined) return jwks.keys.length > 0;
  return jwks.keys.some(key => key.kid === kid);
}

/** Whether a cached key set may be refetched now because it lacks the token's key. */
export function mayRefetchJwks(
  lastFetchedAt: number | undefined,
  now: number = Date.now(),
): boolean {
  return lastFetchedAt === undefined || now - lastFetchedAt >= JWKS_REFETCH_INTERVAL_MS;
}

/**
 * Whether a cached key set must be refetched for a token: it is past its max age, lacks
 * the token's kid, or the token names no kid (a rotated key could then only show as a
 * failed signature, so such tokens see a key set at most one refetch interval old). Any
 * refetch is rate limited by the last attempt, successful or not.
 */
export function jwksNeedsRefetch(
  entry: { jwks: JSONWebKeySet; fetchedAt: number; attemptedAt: number } | undefined,
  kid: string | undefined,
  now: number = Date.now(),
): boolean {
  if (!entry) return true;
  if (!mayRefetchJwks(entry.attemptedAt, now)) return false;
  return (
    now - entry.fetchedAt >= JWKS_MAX_AGE_MS ||
    kid === undefined ||
    !jwksHasKid(entry.jwks, kid)
  );
}
