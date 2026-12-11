import { TokenType } from '../constants/TokenType.js';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Default lifetime per token type, in milliseconds. `null` means the token does not
 * expire on its own (magic links carry their own expiry, persistent invites are revoked
 * explicitly).
 */
export const TOKEN_TTL_MS: Record<TokenType, number | null> = {
  [TokenType.PASSWORD_RESET_TOKEN]: HOUR,
  [TokenType.VERIFICATION_TOKEN]: DAY,
  [TokenType.CHANGE_EMAIL_TOKEN]: HOUR,
  [TokenType.TWO_FA_CHANGE_PASSWORD_TOKEN]: 10 * MINUTE,
  [TokenType.PHONE_TWO_FA_VERIFICATION_TOKEN]: 10 * MINUTE,
  [TokenType.AUTHENTICATOR_VERIFICATION_TOKEN]: 10 * MINUTE,
  [TokenType.VERIFY_PHONE_NUMBER_TOKEN]: 10 * MINUTE,
  [TokenType.LOGIN_WITH_PHONE_NUMBER_TOKEN]: 10 * MINUTE,
  [TokenType.REGISTER_WITH_PHONE_NUMBER_TOKEN]: 10 * MINUTE,
  [TokenType.REGISTER_BIOMETRICS_TOKEN]: 10 * MINUTE,
  [TokenType.LOGIN_BIOMETRICS_TOKEN]: 10 * MINUTE,
  [TokenType.STATE_TOKEN]: 10 * MINUTE,
  [TokenType.REALM_LINK_PROOF]: 10 * MINUTE,
  [TokenType.MAGIC_LINK]: null,
  // email-bound invites only, see `tokenTtlMs`
  [TokenType.TEAM_INVITE_TOKEN]: null,
};

export const EMAIL_INVITE_TTL_MS = 7 * DAY;

interface TokenLike {
  tokenType?: string;
  data?: unknown;
  expiresAt?: Date | string | null;
  createdAt?: Date | string | null;
}

/** The lifetime of a token of this type, `null` when it does not expire by default. */
export function tokenTtlMs(tokenType: string | undefined, data?: unknown): number | null {
  if (tokenType === TokenType.TEAM_INVITE_TOKEN) {
    const email = (data as { email?: unknown } | null | undefined)?.email;
    return typeof email === 'string' && email !== '' ? EMAIL_INVITE_TTL_MS : null;
  }
  if (!tokenType || !Object.prototype.hasOwnProperty.call(TOKEN_TTL_MS, tokenType)) {
    return null;
  }
  return TOKEN_TTL_MS[tokenType as TokenType];
}

/** The expiry a new token of this kind gets, `null` when it should not expire. */
export function defaultTokenExpiry(
  doc: Pick<TokenLike, 'tokenType' | 'data'>,
  now: number = Date.now(),
): Date | null {
  const ttl = tokenTtlMs(doc.tokenType, doc.data);
  return ttl === null ? null : new Date(now + ttl);
}

function toTime(value: Date | string): number {
  return new Date(value).getTime();
}

/**
 * Whether a stored token is past its lifetime. Uses `expiresAt` when set, otherwise
 * `createdAt` plus the default lifetime of its type, so rows stored before tokens
 * carried an expiry expire as well.
 */
export function isTokenExpired(token: TokenLike, now: number = Date.now()): boolean {
  if (token.expiresAt !== undefined && token.expiresAt !== null) {
    const expiry = toTime(token.expiresAt);
    return Number.isNaN(expiry) || expiry <= now;
  }
  if (token.createdAt === undefined || token.createdAt === null) return false;
  const ttl = tokenTtlMs(token.tokenType, token.data);
  if (ttl === null) return false;
  const created = toTime(token.createdAt);
  return !Number.isNaN(created) && created + ttl <= now;
}
