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

/** The single source of the defaults; the config schema is built from it. */
export const OAUTH_RATE_LIMIT_DEFAULTS = {
  authorize: OIDC_AUTHORIZE,
  resume: OIDC_RESUME,
  token: OIDC_TOKEN,
  userinfo: OIDC_USERINFO,
  revoke: OIDC_REVOKE,
  request: OIDC_REQUEST,
  connectionInit: OAUTH_INIT,
  connectionCallback: OAUTH_CALLBACK,
};
export type OAuthRateLimitKey = keyof typeof OAUTH_RATE_LIMIT_DEFAULTS;
export type OAuthRateLimits = Record<OAuthRateLimitKey, RateLimitOptions>;
export type OAuthRateLimitsPatch = Partial<
  Record<OAuthRateLimitKey, Partial<RateLimitOptions>>
>;

const KEYS = Object.keys(OAUTH_RATE_LIMIT_DEFAULTS) as OAuthRateLimitKey[];
const KEY_SET = new Set<string>(KEYS);

export const RATE_LIMIT_MAX_REQUESTS_MAX = 100_000;
export const RATE_LIMIT_RESET_INTERVAL_MAX = 86_400;

export function defaultOAuthRateLimits(): OAuthRateLimits {
  const out = {} as OAuthRateLimits;
  for (const key of KEYS) out[key] = { ...OAUTH_RATE_LIMIT_DEFAULTS[key] };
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
  for (const key of KEYS) {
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

/**
 * Validates a (partial) admin write of oauthServer.rateLimits and picks its fields:
 * an error, or the patch holding only the known, present fields.
 */
export function parseOAuthRateLimitsPatch(
  value: unknown,
): { error: string; patch?: undefined } | { error: null; patch: OAuthRateLimitsPatch } {
  if (!isRecord(value)) return { error: 'oauthServer.rateLimits must be an object' };
  const patch: OAuthRateLimitsPatch = {};
  for (const [key, entry] of Object.entries(value)) {
    const where = `oauthServer.rateLimits.${key}`;
    if (!KEY_SET.has(key)) {
      return { error: `${where} is not a known limit (${KEYS.join(', ')})` };
    }
    if (!isRecord(entry)) return { error: `${where} must be an object` };
    const picked: Partial<RateLimitOptions> = {};
    for (const [field, max] of [
      ['maxRequests', RATE_LIMIT_MAX_REQUESTS_MAX],
      ['resetInterval', RATE_LIMIT_RESET_INTERVAL_MAX],
    ] as const) {
      const v = entry[field];
      if (v !== undefined && !validInt(v, max)) {
        const unit = field === 'resetInterval' ? ' (seconds)' : '';
        return {
          error: `${where}.${field} must be an integer between 1 and ${max}${unit}`,
        };
      }
      if (v !== undefined) picked[field] = v as number;
    }
    for (const field of Object.keys(entry)) {
      if (field !== 'maxRequests' && field !== 'resetInterval') {
        return { error: `${where}.${field} is not a known field` };
      }
    }
    patch[key as OAuthRateLimitKey] = picked;
  }
  return { error: null, patch };
}
