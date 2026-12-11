import { TokenType } from '../constants/TokenType.js';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// `null`: no default expiry (magic links carry their own, persistent invites are revoked)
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
  [TokenType.TEAM_INVITE_TOKEN]: null,
};

export const EMAIL_INVITE_TTL_MS = 7 * DAY;

interface TokenLike {
  tokenType?: string;
  data?: unknown;
  expiresAt?: Date | string | null;
  createdAt?: Date | string | null;
}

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

// rows stored before tokens carried an expiry fall back to `createdAt` plus the type's lifetime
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
