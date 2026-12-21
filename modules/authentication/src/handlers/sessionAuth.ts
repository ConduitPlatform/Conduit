import { Indexable } from '@conduitplatform/grpc-sdk';
import { RefreshToken } from '../models/index.js';
import {
  authFromClaims,
  epochSeconds,
  resolveSessionAuth,
  type SessionAuth,
} from '../utils/sessionAuth.logic.js';
import { isSyntheticSid } from './tokenClaims.logic.js';

/**
 * Login time and methods of the session behind an authenticated request. Tokens carry
 * them in `atm` / `amr`; for older tokens the refresh token row of the session is read.
 */
export async function getSessionAuthContext(context: Indexable): Promise<SessionAuth> {
  const claims = context?.jwtPayload as Indexable | undefined;
  if (authFromClaims(claims)) {
    return resolveSessionAuth({ claims, nowSeconds: epochSeconds() });
  }
  const sessionId = context?.sessionId ? String(context.sessionId) : undefined;
  const row =
    sessionId && !isSyntheticSid(sessionId)
      ? await RefreshToken.getInstance().findOne(
          { _id: sessionId },
          { select: 'authTime amr issuedAt', readPreference: 'primary' },
        )
      : null;
  return resolveSessionAuth({ claims, row, nowSeconds: epochSeconds() });
}
