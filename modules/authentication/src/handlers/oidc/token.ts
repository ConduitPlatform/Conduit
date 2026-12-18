import { ParsedRouterRequest, UnparsedRouterResponse } from '@conduitplatform/grpc-sdk';
import {
  OAuthAuthorizationCode,
  OAuthClient,
  OAuthGrant,
  OAuthRefreshTokenHistory,
  User,
} from '../../models/index.js';
import { authenticateClient, parseClientCredentials } from './clientAuth.logic.js';
import { eligibilityOf, findIssuerClient, findUser, issuerRealmId } from './context.js';
import { getOidcSigner, resolveIssuerContext, type IssuerContext } from './issuer.js';
import {
  jsonResponse,
  OAuthProtocolError,
  protocolErrorResponse,
} from './oauthError.logic.js';
import { pkceRequired } from './authorize.logic.js';
import { verifyPkce } from './pkce.logic.js';
import { claimAuthorizationCode, claimOne, findAuthorizationCode } from './store.js';
import {
  buildAccessTokenClaims,
  buildIdTokenClaims,
  buildTokenResponse,
  classifyRefreshToken,
  narrowScopes,
  randomSecret,
  refreshScopePolicy,
  sha256Hex,
} from './tokens.logic.js';

export type AuthenticatedClient = { ctx: IssuerContext; client: OAuthClient };

/** Resolves the issuer and authenticates the client of a token or revoke request. */
export async function authenticateRequestClient(
  call: ParsedRouterRequest,
  realm: string | null,
): Promise<AuthenticatedClient> {
  const ctx = await resolveIssuerContext(realm);
  const credentials = parseClientCredentials(
    call.request.headers?.authorization,
    call.request.params,
  );
  const client = await findIssuerClient(ctx, credentials.clientId);
  authenticateClient(client, credentials);
  return { ctx, client: client! };
}

type IssueParams = {
  ctx: IssuerContext;
  client: OAuthClient;
  user: User;
  grant: OAuthGrant;
  scope: string[];
  membership: 'home' | 'guest' | null;
  nonce?: string | null;
  refreshToken?: string;
};

async function issueTokens(p: IssueParams) {
  const { ctx, client, user, grant, scope } = p;
  const signer = getOidcSigner();
  const expiresIn = ctx.settings.accessTokenLifetime;
  const userId = String(user._id);
  const accessToken = await signer.sign(
    buildAccessTokenClaims({
      clientId: client.clientId,
      scope,
      grantId: String(grant._id),
    }),
    {
      typ: 'at+jwt',
      issuer: ctx.issuer,
      audience: ctx.issuer,
      subject: userId,
      expiresInSeconds: expiresIn,
    },
  );
  const idToken = scope.includes('openid')
    ? await signer.sign(
        buildIdTokenClaims({
          clientId: client.clientId,
          scope,
          user,
          membership: p.membership,
          authTime: grant.authTime,
          amr: grant.amr,
          nonce: p.nonce,
          accessToken,
        }),
        {
          typ: 'JWT',
          issuer: ctx.issuer,
          audience: client.clientId,
          subject: userId,
          expiresInSeconds: expiresIn,
        },
      )
    : undefined;
  return jsonResponse(
    200,
    buildTokenResponse({
      accessToken,
      expiresIn,
      scope,
      idToken,
      refreshToken: p.refreshToken,
    }),
  );
}

const invalidGrant = (description: string) =>
  new OAuthProtocolError('invalid_grant', description);

/** POST <issuer>/token */
export class OidcTokenHandlers {
  async token(
    call: ParsedRouterRequest,
    realm: string | null,
  ): Promise<UnparsedRouterResponse> {
    try {
      const { ctx, client } = await authenticateRequestClient(call, realm);
      const params = call.request.params;
      switch (params.grant_type) {
        case 'authorization_code':
          return await this.authorizationCode(ctx, client, params);
        case 'refresh_token':
          return await this.refreshToken(ctx, client, params);
        case undefined:
        case '':
          throw new OAuthProtocolError('invalid_request', 'grant_type is required');
        default:
          throw new OAuthProtocolError(
            'unsupported_grant_type',
            'Supported grant types: authorization_code, refresh_token',
          );
      }
    } catch (e) {
      if (e instanceof OAuthProtocolError) return protocolErrorResponse(e);
      throw e;
    }
  }

  private async authorizationCode(
    ctx: IssuerContext,
    client: OAuthClient,
    params: Record<string, unknown>,
  ) {
    const { code, redirect_uri: redirectUri, code_verifier: verifier } = params;
    if (typeof code !== 'string' || code === '') {
      throw new OAuthProtocolError('invalid_request', 'code is required');
    }
    if (typeof redirectUri !== 'string' || redirectUri === '') {
      throw new OAuthProtocolError('invalid_request', 'redirect_uri is required');
    }
    const hasVerifier = typeof verifier === 'string' && verifier !== '';
    if (verifier !== undefined && !hasVerifier) {
      throw new OAuthProtocolError(
        'invalid_request',
        'code_verifier must be a non-empty string',
      );
    }
    const codeHash = sha256Hex(code);
    const found = await findAuthorizationCode(codeHash);
    if (!found) throw invalidGrant('Unknown authorization code');
    // everything the client controls is checked before the code is burned, so a wrong
    // attempt cannot be used to invalidate a code the legitimate client still holds
    if (
      found.clientId !== client.clientId ||
      found.issuer !== ctx.issuer ||
      (found.realm ? String(found.realm) : null) !== issuerRealmId(ctx)
    ) {
      throw invalidGrant('The authorization code is invalid or expired');
    }
    if (found.redirectUri !== redirectUri)
      throw invalidGrant('redirect_uri does not match');
    if (found.codeChallenge) {
      if (!hasVerifier) {
        throw new OAuthProtocolError('invalid_request', 'code_verifier is required');
      }
      if (!verifyPkce(verifier, found.codeChallenge))
        throw invalidGrant('PKCE verification failed');
    } else if (hasVerifier) {
      // a verifier for a code issued without a challenge is a downgrade attempt (RFC 9700 2.1.1)
      throw invalidGrant('code_verifier sent for a code issued without PKCE');
    } else if (pkceRequired(client)) {
      // PKCE became required after this code was issued
      throw invalidGrant('PKCE is required for this client');
    }
    const claim = await claimAuthorizationCode(codeHash);
    if (claim.status === 'expired') {
      throw invalidGrant('The authorization code is invalid or expired');
    }
    const stored = claim.code;
    if (claim.status === 'reused') {
      await OAuthGrant.getInstance().updateMany(
        { codeId: String(stored._id), revokedAt: null },
        { revokedAt: new Date() },
      );
      throw invalidGrant('The authorization code was already used');
    }

    const user = await findUser(String(stored.user));
    const eligibility = user ? await eligibilityOf(ctx, user) : null;
    if (!user || !eligibility?.ok) throw invalidGrant('The user may no longer sign in');

    const offline =
      stored.scope.includes('offline_access') &&
      ctx.settings.offlineAccess &&
      client.allowedScopes.includes('offline_access');
    const scope = stored.scope.filter(s => s !== 'offline_access' || offline);
    const now = Date.now();
    const refreshToken = offline ? randomSecret() : undefined;
    const lifetimeSeconds = offline
      ? ctx.settings.refreshTokenLifetime
      : ctx.settings.accessTokenLifetime;
    const grant = await OAuthGrant.getInstance().create({
      user: String(user._id),
      client: String(client._id),
      issuer: ctx.issuer,
      realm: issuerRealmId(ctx),
      scopes: scope,
      sid: stored.sid ?? undefined,
      familyId: randomSecret(),
      codeId: String(stored._id),
      authTime: stored.authTime,
      amr: stored.amr ?? [],
      ...(refreshToken ? { refreshTokenHash: sha256Hex(refreshToken) } : {}),
      absoluteExpiresAt: new Date(now + lifetimeSeconds * 1000),
      lastUsedAt: new Date(now),
    });
    // a concurrent replay of this code may have revoked nothing yet: close that window
    const after = await claimOne(
      OAuthAuthorizationCode.getInstance(),
      { _id: String(stored._id) },
      { grantId: String(grant._id) },
    );
    if (after?.reusedAt) {
      await OAuthGrant.getInstance().updateOne(
        { _id: grant._id },
        { revokedAt: new Date() },
      );
      throw invalidGrant('The authorization code was already used');
    }
    return issueTokens({
      ctx,
      client,
      user,
      grant,
      scope,
      membership: eligibility.membership,
      nonce: stored.nonce,
      refreshToken,
    });
  }

  private async refreshToken(
    ctx: IssuerContext,
    client: OAuthClient,
    params: Record<string, unknown>,
  ) {
    const token = params.refresh_token;
    if (typeof token !== 'string' || token === '') {
      throw new OAuthProtocolError('invalid_request', 'refresh_token is required');
    }
    const hash = sha256Hex(token);
    const model = OAuthGrant.getInstance();
    const revokeGrant = (grant: OAuthGrant) =>
      model
        .updateOne({ _id: grant._id }, { revokedAt: new Date() })
        .catch(() => undefined);

    for (let attempt = 0; attempt < 2; attempt++) {
      const grant = await model.findOne(
        { $or: [{ refreshTokenHash: hash }, { previousRefreshTokenHash: hash }] },
        { readPreference: 'primary' },
      );
      if (!grant) {
        await this.revokeOnRetiredToken(ctx, client, hash);
        throw invalidGrant('Unknown refresh token');
      }
      if (String(grant.client) !== String(client._id) || grant.issuer !== ctx.issuer) {
        throw invalidGrant('The refresh token was not issued to this client');
      }
      const state = classifyRefreshToken(grant, hash, Date.now());
      if (state === 'reuse') {
        await revokeGrant(grant);
        throw invalidGrant('The refresh token was already used');
      }
      if (state === 'dead') throw invalidGrant('The refresh token is invalid or expired');

      const user = await findUser(String(grant.user));
      const eligibility = user ? await eligibilityOf(ctx, user) : null;
      if (!user || !eligibility?.ok) {
        await revokeGrant(grant);
        throw invalidGrant('The user may no longer sign in');
      }
      const policy = refreshScopePolicy({
        grantScopes: grant.scopes,
        clientAllowed: client.allowedScopes,
        serverAllowed: ctx.settings.allowedScopes,
        offlineAccess: ctx.settings.offlineAccess,
      });
      if (!policy.ok) {
        await revokeGrant(grant);
        throw invalidGrant('Offline access is no longer allowed');
      }
      const scope = narrowScopes(policy.scopes, params.scope);

      if (state === 'grace') {
        // The previous token was replayed inside the grace window (a concurrent request).
        // It gets fresh access and id tokens but no refresh token and no change to the
        // grant: the first request already received the successor, which stays valid.
        return issueTokens({
          ctx,
          client,
          user,
          grant,
          scope,
          membership: eligibility.membership,
        });
      }

      const next = randomSecret();
      const now = new Date();
      const rotated = await claimOne(
        model,
        { _id: String(grant._id), refreshTokenHash: hash, revokedAt: null },
        {
          refreshTokenHash: sha256Hex(next),
          previousRefreshTokenHash: hash,
          rotatedAt: now,
          lastUsedAt: now,
        },
      );
      if (!rotated) continue;
      if (grant.previousRefreshTokenHash) {
        await OAuthRefreshTokenHistory.getInstance()
          .create({
            hash: grant.previousRefreshTokenHash,
            grant: String(grant._id),
            retiredAt: now,
            expiresAt: grant.absoluteExpiresAt,
          })
          .catch(() => undefined);
      }
      return issueTokens({
        ctx,
        client,
        user,
        grant: rotated as OAuthGrant,
        scope,
        membership: eligibility.membership,
        refreshToken: next,
      });
    }
    throw invalidGrant('The refresh token is invalid or expired');
  }

  /** A token retired two or more rotations ago was stolen or replayed: the family ends. */
  private async revokeOnRetiredToken(
    ctx: IssuerContext,
    client: OAuthClient,
    hash: string,
  ) {
    const entry = await OAuthRefreshTokenHistory.getInstance().findOne(
      { hash },
      { readPreference: 'primary' },
    );
    if (!entry) return;
    await OAuthGrant.getInstance()
      .updateOne(
        {
          _id: String(entry.grant),
          client: String(client._id),
          issuer: ctx.issuer,
          revokedAt: null,
        },
        { revokedAt: new Date() },
      )
      .catch(() => undefined);
  }
}
