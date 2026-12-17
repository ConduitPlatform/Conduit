import type { JSONWebKeySet } from 'jose';

/** At most one JWKS refetch per issuer in this window, however many unknown kids arrive. */
export const JWKS_REFETCH_INTERVAL_MS = 30_000;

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
