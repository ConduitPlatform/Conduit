import { ParsedRouterRequest, UnparsedRouterResponse } from '@conduitplatform/grpc-sdk';
import { OAuthGrant } from '../../models/index.js';
import {
  jsonResponse,
  OAuthProtocolError,
  protocolErrorResponse,
} from './oauthError.logic.js';
import { verifyOidcJwt } from './issuer.js';
import { sha256Hex } from './tokens.logic.js';
import { authenticateRequestClient } from './token.js';

/**
 * POST <issuer>/revoke (RFC 7009). A refresh token revokes its whole grant, and so does an
 * access token of this issuer and client (through its `gid` claim). Userinfo rejects it from
 * then on; the JWT itself stays valid for other verifiers until it expires. Unknown or
 * foreign tokens still answer 200.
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
      if (token.split('.').length === 3) {
        const gid = await accessTokenGrantId(token, ctx.issuer, client.clientId);
        if (gid) {
          await OAuthGrant.getInstance().updateMany(
            { _id: gid, client: String(client._id), issuer: ctx.issuer, revokedAt: null },
            { revokedAt: new Date() },
          );
        }
      }
      return jsonResponse(200, {});
    } catch (e) {
      if (e instanceof OAuthProtocolError) return protocolErrorResponse(e);
      throw e;
    }
  }
}

async function accessTokenGrantId(token: string, issuer: string, clientId: string) {
  try {
    const { payload } = await verifyOidcJwt(token, {
      issuer,
      audience: issuer,
      typ: 'at+jwt',
    });
    return payload.client_id === clientId && typeof payload.gid === 'string'
      ? payload.gid
      : null;
  } catch {
    return null;
  }
}
