import { ParsedRouterRequest, UnparsedRouterResponse } from '@conduitplatform/grpc-sdk';
import { OAuthGrant } from '../../models/index.js';
import { eligibilityOf, findUser, issuerRealmId } from './context.js';
import { resolveIssuerContext, verifyOidcJwt } from './issuer.js';
import {
  bearerChallenge,
  jsonResponse,
  NO_STORE_HEADERS,
  OAuthProtocolError,
  errorBody,
} from './oauthError.logic.js';
import { buildUserClaims } from './tokens.logic.js';
import { extractBearerToken } from './userinfo.logic.js';

function bearerError(error: 'invalid_token' | 'invalid_request', description?: string) {
  const status = error === 'invalid_token' ? 401 : 400;
  return jsonResponse(status, errorBody(error, description), {
    ...NO_STORE_HEADERS,
    'WWW-Authenticate': bearerChallenge(error, description),
  });
}

/** GET and POST <issuer>/userinfo. The query string never carries the token (RFC 6750 5.3). */
export class OidcUserInfoHandlers {
  async userinfo(
    call: ParsedRouterRequest,
    realm: string | null,
    acceptBodyToken = true,
  ): Promise<UnparsedRouterResponse> {
    const ctx = await resolveIssuerContext(realm);
    let token: string | null;
    try {
      token = extractBearerToken(
        call.request.headers?.authorization,
        acceptBodyToken ? call.request.params.access_token : undefined,
      );
    } catch (e) {
      if (e instanceof OAuthProtocolError)
        return bearerError('invalid_request', e.description);
      throw e;
    }
    if (!token) {
      return jsonResponse(
        401,
        {},
        { ...NO_STORE_HEADERS, 'WWW-Authenticate': bearerChallenge() },
      );
    }
    const invalid = () =>
      bearerError('invalid_token', 'The access token is invalid or expired');
    let payload;
    try {
      ({ payload } = await verifyOidcJwt(token, {
        issuer: ctx.issuer,
        audience: ctx.issuer,
        typ: 'at+jwt',
      }));
    } catch {
      return invalid();
    }
    if (typeof payload.sub !== 'string' || typeof payload.gid !== 'string')
      return invalid();
    const grant = await OAuthGrant.getInstance().findOne(
      { _id: payload.gid },
      { readPreference: 'primary' },
    );
    if (
      !grant ||
      grant.revokedAt ||
      grant.issuer !== ctx.issuer ||
      String(grant.user) !== payload.sub ||
      (grant.realm ? String(grant.realm) : null) !== issuerRealmId(ctx) ||
      new Date(grant.absoluteExpiresAt).getTime() <= Date.now()
    ) {
      return invalid();
    }
    const user = await findUser(payload.sub);
    const eligibility = user ? await eligibilityOf(ctx, user) : null;
    if (!user || !eligibility?.ok) return invalid();
    const scope = typeof payload.scope === 'string' ? payload.scope.split(' ') : [];
    return jsonResponse(200, {
      sub: payload.sub,
      ...buildUserClaims(user, scope, eligibility.membership),
    });
  }
}
