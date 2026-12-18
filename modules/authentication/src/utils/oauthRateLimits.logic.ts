import type { RateLimitOptions } from '@conduitplatform/grpc-sdk';
import {
  OAUTH_CALLBACK,
  OAUTH_INIT,
  OIDC_AUTHORIZE,
  OIDC_REQUEST,
  OIDC_RESUME,
  OIDC_REVOKE,
  OIDC_TOKEN,
  OIDC_USERINFO,
} from '../constants/routeRateLimits.js';

export const OAUTH_RATE_LIMIT_KEYS = [
  'authorize',
  'resume',
  'token',
  'userinfo',
  'revoke',
  'request',
  'connectionInit',
  'connectionCallback',
] as const;
export type OAuthRateLimitKey = (typeof OAUTH_RATE_LIMIT_KEYS)[number];
export type OAuthRateLimits = Record<OAuthRateLimitKey, RateLimitOptions>;

export const RATE_LIMIT_MAX_REQUESTS_MAX = 100_000;
export const RATE_LIMIT_RESET_INTERVAL_MAX = 86_400;

const DEFAULTS: Record<OAuthRateLimitKey, RateLimitOptions> = {
  authorize: OIDC_AUTHORIZE,
  resume: OIDC_RESUME,
  token: OIDC_TOKEN,
  userinfo: OIDC_USERINFO,
  revoke: OIDC_REVOKE,
  request: OIDC_REQUEST,
  connectionInit: OAUTH_INIT,
  connectionCallback: OAUTH_CALLBACK,
};

export function defaultOAuthRateLimits(): OAuthRateLimits {
  const out = {} as OAuthRateLimits;
  for (const key of OAUTH_RATE_LIMIT_KEYS) out[key] = { ...DEFAULTS[key] };
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validInt(value: unknown, max: number): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max
  );
}

/** Stored or configured limits with every entry present; invalid fields take the default. */
export function oauthRateLimitsOf(stored: unknown): OAuthRateLimits {
  const limits = defaultOAuthRateLimits();
  if (!isRecord(stored)) return limits;
  for (const key of OAUTH_RATE_LIMIT_KEYS) {
    const entry = stored[key];
    if (!isRecord(entry)) continue;
    if (validInt(entry.maxRequests, RATE_LIMIT_MAX_REQUESTS_MAX)) {
      limits[key].maxRequests = entry.maxRequests;
    }
    if (validInt(entry.resetInterval, RATE_LIMIT_RESET_INTERVAL_MAX)) {
      limits[key].resetInterval = entry.resetInterval;
    }
  }
  return limits;
}

/** Validates a (partial) admin write of oauthServer.rateLimits. Returns an error or null. */
export function oauthRateLimitsError(value: unknown): string | null {
  if (!isRecord(value)) return 'oauthServer.rateLimits must be an object';
  for (const [key, entry] of Object.entries(value)) {
    if (!(OAUTH_RATE_LIMIT_KEYS as readonly string[]).includes(key)) {
      return `oauthServer.rateLimits.${key} is not a known limit (${OAUTH_RATE_LIMIT_KEYS.join(', ')})`;
    }
    if (!isRecord(entry)) return `oauthServer.rateLimits.${key} must be an object`;
    for (const field of Object.keys(entry)) {
      if (field !== 'maxRequests' && field !== 'resetInterval') {
        return `oauthServer.rateLimits.${key}.${field} is not a known field`;
      }
    }
    if (
      entry.maxRequests !== undefined &&
      !validInt(entry.maxRequests, RATE_LIMIT_MAX_REQUESTS_MAX)
    ) {
      return `oauthServer.rateLimits.${key}.maxRequests must be an integer between 1 and ${RATE_LIMIT_MAX_REQUESTS_MAX}`;
    }
    if (
      entry.resetInterval !== undefined &&
      !validInt(entry.resetInterval, RATE_LIMIT_RESET_INTERVAL_MAX)
    ) {
      return `oauthServer.rateLimits.${key}.resetInterval must be an integer between 1 and ${RATE_LIMIT_RESET_INTERVAL_MAX} (seconds)`;
    }
  }
  return null;
}

/** Only the known, present fields of a validated rateLimits write. */
export function pickOAuthRateLimitsPatch(
  value: Record<string, unknown>,
): Partial<Record<OAuthRateLimitKey, Partial<RateLimitOptions>>> {
  const patch: Partial<Record<OAuthRateLimitKey, Partial<RateLimitOptions>>> = {};
  for (const key of OAUTH_RATE_LIMIT_KEYS) {
    const entry = value[key];
    if (!isRecord(entry)) continue;
    const picked: Partial<RateLimitOptions> = {};
    if (entry.maxRequests !== undefined) picked.maxRequests = entry.maxRequests as number;
    if (entry.resetInterval !== undefined) {
      picked.resetInterval = entry.resetInterval as number;
    }
    patch[key] = picked;
  }
  return patch;
}
