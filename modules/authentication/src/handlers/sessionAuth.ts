import { Indexable } from '@conduitplatform/grpc-sdk';
import { RefreshToken } from '../models/index.js';
import {
  authFromClaims,
  resolveSessionAuth,
  type SessionAuth,
} from '../utils/sessionAuth.logic.js';
import { isSyntheticSid } from './tokenClaims.logic.js';

/**
 * The login time and methods of the session behind an authenticated request (what the
 * auth middleware put on the call context: `jwtPayload` and `sessionId`). Stage 3 of the
 * OAuth server calls it from an authenticated route to enforce `max_age` and to emit
 * `auth_time` and `amr`. Tokens carry the values in `atm` / `amr`; for a token without
 * them (issued before they existed) the refresh token row of the session is read.
 */
export async function getSessionAuthContext(context: Indexable): Promise<SessionAuth> {
  const claims = context?.jwtPayload as Indexable | undefined;
  if (authFromClaims(claims)) {
    return resolveSessionAuth({ claims, nowSeconds: nowSeconds() });
  }
  const sessionId = context?.sessionId ? String(context.sessionId) : undefined;
  const row =
    sessionId && !isSyntheticSid(sessionId)
      ? await RefreshToken.getInstance().findOne(
          { _id: sessionId },
          { select: 'authTime amr issuedAt', readPreference: 'primary' },
        )
      : null;
  return resolveSessionAuth({ claims, row, nowSeconds: nowSeconds() });
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}
