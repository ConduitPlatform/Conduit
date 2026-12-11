/**
 * Email addresses of OAuth identities are used to match an existing account, so a provider
 * payload carries one only when the provider attests it. The helpers here decide that for
 * the providers that expose a verification flag; the raw value stays in the payload `data`.
 */

export interface EmailCandidate {
  email?: unknown;
  verified?: unknown;
  primary?: unknown;
}

function usable(email: unknown): email is string {
  return typeof email === 'string' && email.trim() !== '';
}

/**
 * The primary, verified address of a provider's email list, or undefined. Anything that is
 * not strictly `true` for `verified` or `primary` is rejected.
 */
export function pickVerifiedEmail(
  candidates: readonly EmailCandidate[] | null | undefined,
): string | undefined {
  if (!Array.isArray(candidates)) return undefined;
  const match = candidates.find(
    candidate =>
      candidate !== null &&
      typeof candidate === 'object' &&
      candidate.verified === true &&
      candidate.primary === true &&
      usable(candidate.email),
  );
  return match ? (match.email as string).trim() : undefined;
}

/** The address when the provider flag says it is verified, else undefined. */
export function emailIfVerified(email: unknown, verified: unknown): string | undefined {
  return verified === true && usable(email) ? email.trim() : undefined;
}

/** Apple reports `email_verified` as a boolean or as the string "true". */
export function isAppleEmailVerified(value: unknown): boolean {
  return value === true || value === 'true';
}

const MULTI_TENANT_IDS = new Set(['', 'common', 'organizations', 'consumers']);

/** Whether the configured Microsoft tenant is one specific tenant. */
export function isSpecificMicrosoftTenant(tenantId: unknown): boolean {
  if (typeof tenantId !== 'string') return false;
  return !MULTI_TENANT_IDS.has(tenantId.trim().toLowerCase());
}

/**
 * Whether the `mail` of a Microsoft Graph profile may be used to match accounts: the app is
 * restricted to one tenant, or the operator opted in with `microsoft.trustEmail`.
 */
export function isMicrosoftEmailTrusted(config: {
  tenantId?: unknown;
  trustEmail?: unknown;
}): boolean {
  return config.trustEmail === true || isSpecificMicrosoftTenant(config.tenantId);
}
