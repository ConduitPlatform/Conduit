import { jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { timingSafeEqual } from 'crypto';

export class IdTokenError extends Error {}

const CLOCK_TOLERANCE_SECONDS = 60;
const MAX_SUBJECT_LENGTH = 255;

export type VerifiedIdToken = JWTPayload & { sub: string };

function sameString(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Validates an id_token of the code flow: signature against the provider keys with an
 * allowed asymmetric algorithm, `iss`, `aud` (this client), `exp`, `sub`, `nonce` and,
 * when it has several audiences, `azp`.
 */
export async function verifyIdToken(
  idToken: string,
  params: {
    keys: JWTVerifyGetKey;
    issuer: string;
    clientId: string;
    nonce: string;
    algorithms: string[];
    currentDate?: Date;
  },
): Promise<VerifiedIdToken> {
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(idToken, params.keys, {
      issuer: params.issuer,
      audience: params.clientId,
      algorithms: params.algorithms,
      requiredClaims: ['exp', 'iat', 'sub'],
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      ...(params.currentDate ? { currentDate: params.currentDate } : {}),
    }));
  } catch (e) {
    throw new IdTokenError(`id_token rejected: ${(e as Error).message}`);
  }
  if (typeof payload.sub !== 'string' || payload.sub === '') {
    throw new IdTokenError('id_token has no subject');
  }
  if (payload.sub.length > MAX_SUBJECT_LENGTH) {
    throw new IdTokenError('id_token subject is too long');
  }
  if (!sameString(payload.nonce, params.nonce)) {
    throw new IdTokenError('id_token nonce does not match');
  }
  if (Array.isArray(payload.aud) && payload.aud.length > 1) {
    if (payload.azp !== params.clientId) {
      throw new IdTokenError('id_token azp does not match the client');
    }
  }
  return payload as VerifiedIdToken;
}

/** What the login needs of a remote identity, from the id_token and optionally userinfo. */
export type RemoteIdentity = {
  sub: string;
  email?: string;
  /** Only a boolean `true` counts: a string "true" is not verification. */
  emailVerified: boolean;
  name?: string;
  picture?: string;
};

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

export function remoteIdentityFrom(
  claims: { sub: string } & Record<string, unknown>,
  userinfo?: Record<string, unknown> | null,
): RemoteIdentity {
  // userinfo only fills what the id_token lacks, and only for the same subject
  const extra = userinfo && userinfo.sub === claims.sub ? userinfo : {};
  const email = (text(claims.email) ?? text(extra.email))?.toLowerCase();
  const emailFromToken = text(claims.email) !== undefined;
  const verifiedClaim = emailFromToken ? claims.email_verified : extra.email_verified;
  return {
    sub: claims.sub,
    ...(email ? { email } : {}),
    emailVerified: email !== undefined && verifiedClaim === true,
    ...(text(claims.name ?? extra.name) ? { name: text(claims.name ?? extra.name) } : {}),
    ...(text(claims.picture ?? extra.picture)
      ? { picture: text(claims.picture ?? extra.picture) }
      : {}),
  };
}
