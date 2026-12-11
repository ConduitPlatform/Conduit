import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Expiry for a new API token: 90 days when omitted, at most 365 days. */
export function resolveApiTokenExpiry(expiresInDays?: number) {
  const days = expiresInDays ?? 90;
  if (!Number.isFinite(days) || days <= 0 || days > 365) {
    throw new ModuleError(errors.API_TOKEN_EXPIRY_TOO_LONG);
  }
  return new Date(Date.now() + days * DAY_MS);
}
