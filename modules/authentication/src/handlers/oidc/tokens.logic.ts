import { createHash, randomBytes } from 'node:crypto';
import { toRfc8176Amr } from '../../utils/sessionAuth.logic.js';
import { OAuthProtocolError } from './oauthError.logic.js';

export const REFRESH_GRACE_MS = 10_000;
export const AUTHORIZATION_CODE_TTL_MS = 60_000;
export const AUTHORIZATION_REQUEST_TTL_MS = 10 * 60_000;

export function randomSecret(): string {
  return randomBytes(32).toString('base64url');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Left half of the SHA-256 of the access token, base64url (OIDC Core 3.1.3.6). */
export function atHash(accessToken: string): string {
  return createHash('sha256')
    .update(accessToken)
    .digest()
    .subarray(0, 16)
    .toString('base64url');
}

export type TokenUser = {
  email?: string | null;
  isVerified?: boolean;
  username?: string | null;
};

export function buildAccessTokenClaims(params: {
  clientId: string;
  scope: readonly string[];
  grantId: string;
  jti?: string;
}) {
  return {
    client_id: params.clientId,
    scope: params.scope.join(' '),
    jti: params.jti ?? randomBytes(16).toString('base64url'),
    gid: params.grantId,
  };
}

/** Claims the scopes entitle the user info and id token to (never null values). */
export function buildUserClaims(
  user: TokenUser,
  scope: readonly string[],
  membership: 'home' | 'guest' | null,
) {
  const claims: Record<string, unknown> = {};
  if (scope.includes('email') && user.email) {
    claims.email = user.email;
    claims.email_verified = user.isVerified === true;
  }
  if (scope.includes('profile') && user.username) {
    claims.preferred_username = user.username;
  }
  if (membership) claims.membership = membership;
  return claims;
}

export function buildIdTokenClaims(params: {
  clientId: string;
  scope: readonly string[];
  user: TokenUser;
  membership: 'home' | 'guest' | null;
  authTime: number;
  amr?: readonly string[] | null;
  nonce?: string | null;
  accessToken?: string;
}): Record<string, unknown> {
  const amr = toRfc8176Amr(params.amr);
  return {
    ...buildUserClaims(params.user, params.scope, params.membership),
    auth_time: params.authTime,
    ...(amr.length > 0 ? { amr } : {}),
    azp: params.clientId,
    ...(params.nonce ? { nonce: params.nonce } : {}),
    ...(params.accessToken ? { at_hash: atHash(params.accessToken) } : {}),
  };
}

export function buildTokenResponse(params: {
  accessToken: string;
  expiresIn: number;
  scope: readonly string[];
  idToken?: string;
  refreshToken?: string;
}) {
  return {
    access_token: params.accessToken,
    token_type: 'Bearer',
    expires_in: params.expiresIn,
    ...(params.idToken ? { id_token: params.idToken } : {}),
    ...(params.refreshToken ? { refresh_token: params.refreshToken } : {}),
    scope: params.scope.join(' '),
  };
}

/** A refresh request may only narrow the scopes of the grant (RFC 6749 6). */
export function narrowScopes(granted: readonly string[], requested: unknown): string[] {
  if (requested === undefined || requested === null || requested === '')
    return [...granted];
  if (typeof requested !== 'string') {
    throw new OAuthProtocolError('invalid_request', 'scope is invalid');
  }
  const scope = Array.from(new Set(requested.split(/ +/).filter(Boolean)));
  if (scope.length === 0 || scope.some(s => !granted.includes(s))) {
    throw new OAuthProtocolError(
      'invalid_scope',
      'Requested scope exceeds the granted scope',
    );
  }
  return scope;
}

/**
 * What a refresh may still carry given the current policy: the grant's scopes narrowed to
 * what the client and the server allow now. Offline access that was switched off (server
 * or client) ends the grant.
 */
export function refreshScopePolicy(params: {
  grantScopes: readonly string[];
  clientAllowed: readonly string[];
  serverAllowed: readonly string[];
  offlineAccess: boolean;
}): { ok: true; scopes: string[] } | { ok: false } {
  const scopes = params.grantScopes.filter(
    s => params.clientAllowed.includes(s) && params.serverAllowed.includes(s),
  );
  if (!params.offlineAccess || !scopes.includes('offline_access')) return { ok: false };
  return { ok: true, scopes };
}

export type RefreshableGrant = {
  revokedAt?: Date | string | null;
  absoluteExpiresAt: Date | string;
  refreshTokenHash?: string | null;
  previousRefreshTokenHash?: string | null;
  rotatedAt?: Date | string | null;
};

export type RefreshClassification =
  /** the live token: rotate */
  | 'current'
  /** the token rotated moments ago, presented again (a concurrent refresh): no new refresh token */
  | 'grace'
  /** a rotated token presented after the grace window: the family is compromised */
  | 'reuse'
  | 'dead';

/** How a presented refresh token (by hash) relates to its grant. */
export function classifyRefreshToken(
  grant: RefreshableGrant,
  hash: string,
  now: number,
  graceMs = REFRESH_GRACE_MS,
): RefreshClassification {
  if (grant.revokedAt || new Date(grant.absoluteExpiresAt).getTime() <= now)
    return 'dead';
  if (grant.refreshTokenHash && grant.refreshTokenHash === hash) return 'current';
  if (grant.previousRefreshTokenHash && grant.previousRefreshTokenHash === hash) {
    const rotatedAt = grant.rotatedAt ? new Date(grant.rotatedAt).getTime() : 0;
    return now - rotatedAt <= graceMs ? 'grace' : 'reuse';
  }
  return 'dead';
}
