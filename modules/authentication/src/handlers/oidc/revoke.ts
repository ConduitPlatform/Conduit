import { ParsedRouterRequest, UnparsedRouterResponse } from '@conduitplatform/grpc-sdk';
import { OAuthGrant } from '../../models/index.js';
import {
  jsonResponse,
  OAuthProtocolError,
  protocolErrorResponse,
} from './oauthError.logic.js';
import { sha256Hex } from './tokens.logic.js';
import { authenticateRequestClient } from './token.js';

/**
 * POST <issuer>/revoke (RFC 7009). A refresh token revokes its whole grant. Access tokens
 * are stateless JWTs that cannot be revoked here (they expire within the access token
 * lifetime); the request still answers 200, as it does for unknown tokens.
 */
export class OidcRevokeHandlers {
  async revoke(
    call: ParsedRouterRequest,
    realm: string | null,
  ): Promise<UnparsedRouterResponse> {
    try {
      const { ctx, client } = await authenticateRequestClient(call, realm);
      const token = call.request.params.token;
      if (typeof token !== 'string' || token === '') {
        throw new OAuthProtocolError('invalid_request', 'token is required');
      }
      const hash = sha256Hex(token);
      await OAuthGrant.getInstance().updateMany(
        {
          client: String(client._id),
          issuer: ctx.issuer,
          revokedAt: null,
          $or: [{ refreshTokenHash: hash }, { previousRefreshTokenHash: hash }],
        },
        { revokedAt: new Date() },
      );
      return jsonResponse(200, {});
    } catch (e) {
      if (e instanceof OAuthProtocolError) return protocolErrorResponse(e);
      throw e;
    }
  }
}
