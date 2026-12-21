/*
 * When and how the user of a session authenticated, for OpenID Connect (`auth_time`,
 * `amr`). Recorded at login on the refresh token row (`authTime`, `amr`) and carried by
 * the access token claims `atm` (seconds) and `amr`, so it survives renewals, sudo and
 * realm switches. Pure helpers, no database access.
 */

export type AuthMethod = 'pwd' | 'oauth' | 'link' | 'sms' | 'wallet' | 'bio';
export type SecondFactor = 'otp' | 'sms';

export type SessionAuth = {
  /** seconds since epoch of the login */
  authTime: number;
  /** authentication methods, RFC 8176 style (`pwd`, `otp`, `mfa`...) */
  amr: string[];
};

const MAX_AMR = 8;

export function epochSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function normalizeAmr(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry === 'string' && entry !== '') seen.add(entry);
  }
  return Array.from(seen).slice(0, MAX_AMR);
}

export function initialSessionAuth(
  method: AuthMethod | undefined,
  nowSeconds: number,
): SessionAuth {
  return { authTime: nowSeconds, amr: method ? [method] : [] };
}

/**
 * The login completed a second factor: the methods gain the factor and `mfa`, the time of
 * the first factor stays (`nowSeconds` when it is unknown).
 */
export function completeSecondFactor(
  prior: SessionAuth | null | undefined,
  factor: SecondFactor,
  nowSeconds: number,
): SessionAuth {
  return {
    authTime: prior?.authTime ?? nowSeconds,
    amr: normalizeAmr([...(prior?.amr ?? []), factor, 'mfa']),
  };
}

const RFC8176_AMR: Record<string, string> = {
  pwd: 'pwd',
  otp: 'otp',
  mfa: 'mfa',
  sms: 'sms',
  bio: 'user',
  wallet: 'swk',
  // RFC 8176 has no value for a mailed link or a federated login: private values
  link: 'link',
  oauth: 'fed',
};

/**
 * The `amr` of an OIDC id_token: Conduit's internal method names mapped to RFC 8176
 * values, unknown ones dropped (`link` and `fed` are private values without a registered
 * equivalent).
 */
export function toRfc8176Amr(amr: readonly string[] | null | undefined): string[] {
  const out = new Set<string>();
  for (const entry of amr ?? []) {
    const mapped = RFC8176_AMR[entry];
    if (mapped) out.add(mapped);
  }
  return Array.from(out);
}

function isSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Reads the `atm` and `amr` claims of an access token; null when it carries no time. */
export function authFromClaims(
  claims: { atm?: unknown; amr?: unknown } | null | undefined,
): SessionAuth | null {
  if (!isSeconds(claims?.atm)) return null;
  return { authTime: Math.floor(claims!.atm as number), amr: normalizeAmr(claims!.amr) };
}

/** The auth of a refresh token row; rows from before it was recorded use `issuedAt`. */
export function authFromRefreshRow(
  row:
    | { authTime?: Date | string | number | null; amr?: unknown; issuedAt?: unknown }
    | null
    | undefined,
): SessionAuth | null {
  const time = row?.authTime ?? row?.issuedAt;
  if (time === undefined || time === null) return null;
  const ms = new Date(time as Date).getTime();
  if (!Number.isFinite(ms)) return null;
  return { authTime: Math.floor(ms / 1000), amr: normalizeAmr(row?.amr) };
}

/** The claims a token carries for a session auth (omitted when there is none). */
export function authClaims(auth: SessionAuth | null | undefined) {
  if (!auth) return {};
  return { atm: auth.authTime, ...(auth.amr.length > 0 ? { amr: auth.amr } : {}) };
}

/**
 * The auth of the session behind an authenticated request: the token claims first, then
 * the refresh token row of the session, else the token's issue time with no methods.
 */
export function resolveSessionAuth(params: {
  claims?: { atm?: unknown; amr?: unknown; iat?: unknown } | null;
  row?: Parameters<typeof authFromRefreshRow>[0];
  nowSeconds: number;
}): SessionAuth {
  return (
    authFromClaims(params.claims) ??
    authFromRefreshRow(params.row) ?? {
      authTime: isSeconds(params.claims?.iat)
        ? Math.floor(params.claims!.iat as number)
        : params.nowSeconds,
      amr: [],
    }
  );
}
