import { ParsedRouterRequest, UnparsedRouterResponse } from '@conduitplatform/grpc-sdk';
import { OAuthClient } from '../../models/index.js';
import { epochSeconds } from '../../utils/sessionAuth.logic.js';
import { hashStateNonce, verifyStateNonce } from '../oauth2/utils/oauthStateBinding.js';
import {
  bindingCookieName,
  checkClientAndRedirect,
  errorRedirectUrl,
  loginRedirectUrl,
  successRedirectUrl,
  validateAuthorizeParams,
} from './authorize.logic.js';
import { findIssuerClient, issuerRealmId } from './context.js';
import { resolveIssuerContext, type IssuerContext } from './issuer.js';
import {
  OAuthProtocolError,
  protocolErrorResponse,
  type OAuthErrorCode,
} from './oauthError.logic.js';
import {
  claimRequestConsumption,
  createAuthorizationCode,
  createAuthorizationRequest,
  findAuthorizationRequest,
  recordConsent,
} from './store.js';
import {
  AUTHORIZATION_CODE_TTL_MS,
  AUTHORIZATION_REQUEST_TTL_MS,
  randomSecret,
  sha256Hex,
} from './tokens.logic.js';

function cookiePath(ctx: IssuerContext) {
  return new URL(ctx.issuer).pathname;
}

const redirect = (url: string, extra: Record<string, unknown> = {}) => ({
  redirect: url,
  ...extra,
});

/** GET <issuer>/authorize and GET <issuer>/resume. */
export class OidcAuthorizeHandlers {
  async authorize(
    call: ParsedRouterRequest,
    realm: string | null,
  ): Promise<UnparsedRouterResponse> {
    const ctx = await resolveIssuerContext(realm);
    const params = call.request.params;
    const client =
      typeof params.client_id === 'string'
        ? await findIssuerClient(ctx, params.client_id)
        : null;
    const check = checkClientAndRedirect(params, client, issuerRealmId(ctx));
    if (!check.ok) {
      return protocolErrorResponse(
        new OAuthProtocolError('invalid_request', check.description),
      );
    }
    const state = typeof params.state === 'string' ? params.state : undefined;
    const validation = validateAuthorizeParams(params, client!, ctx.settings);
    if (!validation.ok) {
      return redirect(
        errorRedirectUrl(
          check.redirectUri,
          ctx.issuer,
          validation.error,
          validation.description,
          state,
        ),
      );
    }
    const { request } = validation;
    const requestId = randomSecret();
    const binding = randomSecret();
    await createAuthorizationRequest({
      requestId,
      issuer: ctx.issuer,
      realm: issuerRealmId(ctx),
      clientId: client!.clientId,
      redirectUri: check.redirectUri,
      scope: request.scope,
      state: request.state,
      nonce: request.nonce,
      codeChallenge: request.codeChallenge,
      codeChallengeMethod: request.codeChallengeMethod,
      prompt: request.prompt,
      maxAge: request.maxAge,
      browserBindingHash: hashStateNonce(binding),
      status: 'pending',
      expiresAt: new Date(Date.now() + AUTHORIZATION_REQUEST_TTL_MS),
    });
    return redirect(loginRedirectUrl(ctx.settings.loginUrl, requestId), {
      setCookies: [
        {
          name: bindingCookieName(requestId),
          value: binding,
          options: {
            httpOnly: true,
            secure: true,
            sameSite: 'lax',
            maxAge: AUTHORIZATION_REQUEST_TTL_MS,
            path: cookiePath(ctx),
          },
        },
      ],
    });
  }

  async resume(
    call: ParsedRouterRequest,
    realm: string | null,
  ): Promise<UnparsedRouterResponse> {
    const ctx = await resolveIssuerContext(realm);
    const requestId = call.request.params.request;
    const request =
      typeof requestId === 'string' && requestId !== ''
        ? await findAuthorizationRequest(requestId)
        : null;
    const unusable = () =>
      protocolErrorResponse(
        new OAuthProtocolError(
          'invalid_request',
          'Unknown or expired authorization request',
        ),
      );
    if (
      !request ||
      request.issuer !== ctx.issuer ||
      new Date(request.expiresAt).getTime() <= Date.now() ||
      request.status === 'consumed'
    ) {
      return unusable();
    }
    const client = await findIssuerClient(ctx, request.clientId);
    const check = checkClientAndRedirect(
      { client_id: request.clientId, redirect_uri: request.redirectUri },
      client,
      issuerRealmId(ctx),
    );
    if (!check.ok) return unusable();
    const state = request.state ?? undefined;
    const fail = (error: OAuthErrorCode, description: string) =>
      redirect(
        errorRedirectUrl(check.redirectUri, ctx.issuer, error, description, state),
      );

    const cookies = call.request.cookies as Record<string, unknown> | undefined;
    if (
      !verifyStateNonce(
        request.browserBindingHash,
        cookies?.[bindingCookieName(request.requestId)],
      )
    ) {
      return fail(
        'invalid_request',
        'The browser does not match the authorization request',
      );
    }
    if (request.status !== 'completed') {
      return fail('invalid_request', 'The login has not been completed');
    }
    if (!(await claimRequestConsumption(request.requestId))) return unusable();
    const removeCookies = [
      { name: bindingCookieName(request.requestId), options: { path: cookiePath(ctx) } },
    ];

    if (request.resultError || !request.user) {
      return redirect(
        errorRedirectUrl(
          check.redirectUri,
          ctx.issuer,
          (request.resultError as OAuthErrorCode | null) ?? 'access_denied',
          request.resultErrorDescription ?? undefined,
          state,
        ),
        { removeCookies },
      );
    }
    const code = randomSecret();
    await createAuthorizationCode({
      codeHash: sha256Hex(code),
      requestId: request.requestId,
      clientId: request.clientId,
      user: String(request.user),
      issuer: ctx.issuer,
      realm: issuerRealmId(ctx),
      redirectUri: request.redirectUri,
      scope: request.scope,
      nonce: request.nonce,
      codeChallenge: request.codeChallenge,
      authTime: request.authTime ?? epochSeconds(),
      amr: request.amr ?? [],
      sid: request.sid,
      expiresAt: new Date(Date.now() + AUTHORIZATION_CODE_TTL_MS),
    });
    if (request.consentGranted) {
      await recordConsent(
        String(request.user),
        String((client as OAuthClient)._id),
        request.scope,
      );
    }
    return redirect(successRedirectUrl(check.redirectUri, ctx.issuer, code, state), {
      removeCookies,
    });
  }
}
