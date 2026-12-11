interface EmailCandidate {
  email?: unknown;
  verified?: unknown;
  primary?: unknown;
}

function usable(email: unknown): email is string {
  return typeof email === 'string' && email.trim() !== '';
}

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

export function emailIfVerified(email: unknown, verified: unknown): string | undefined {
  return verified === true && usable(email) ? email.trim() : undefined;
}

// Apple reports `email_verified` as a boolean or the string "true"
export function isAppleEmailVerified(value: unknown): boolean {
  return value === true || value === 'true';
}

const MULTI_TENANT_IDS = new Set(['', 'common', 'organizations', 'consumers']);

export function isSpecificMicrosoftTenant(tenantId: unknown): boolean {
  if (typeof tenantId !== 'string') return false;
  return !MULTI_TENANT_IDS.has(tenantId.trim().toLowerCase());
}

export function isMicrosoftEmailTrusted(config: {
  tenantId?: unknown;
  trustEmail?: unknown;
}): boolean {
  return config.trustEmail === true || isSpecificMicrosoftTenant(config.tenantId);
}
