import { ParsedRouterRequest, UnparsedRouterResponse } from '@conduitplatform/grpc-sdk';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';
import { OAuthAuthorizationRequest, OAuthClient } from '../../models/index.js';
import { getSessionAuthContext } from '../sessionAuth.js';
import { isConsentRequired, resolveConsent } from './consent.logic.js';
import {
  eligibilityOf,
  findIssuerClient,
  issuerOfRealm,
  issuerRealmId,
  issuerRealmSlug,
} from './context.js';
import { eligibilityError } from './eligibility.logic.js';
import type { IssuerContext } from './issuer.js';
import {
  findConsentScopes,
  claimRequestCompletion,
  findAuthorizationRequest,
} from './store.js';
import { evaluateReauthentication } from './requests.logic.js';

type LoadedRequest = {
  request: OAuthAuthorizationRequest;
  ctx: IssuerContext;
  client: OAuthClient;
};

async function loadPendingRequest(id: unknown): Promise<LoadedRequest> {
  const request =
    typeof id === 'string' && id !== '' ? await findAuthorizationRequest(id) : null;
  if (
    !request ||
    request.status !== 'pending' ||
    new Date(request.expiresAt).getTime() <= Date.now()
  ) {
    throw new ModuleError(errors.OAUTH_REQUEST_NOT_FOUND);
  }
  const ctx = await issuerOfRealm(request.realm);
  if (ctx.issuer !== request.issuer)
    throw new ModuleError(errors.OAUTH_REQUEST_NOT_FOUND);
  const client = await findIssuerClient(ctx, request.clientId);
  if (!client || client.disabled) throw new ModuleError(errors.OAUTH_REQUEST_NOT_FOUND);
  return { request, ctx, client };
}

/** The session of the caller must be in the realm of the issuer (null for the global one). */
function assertSessionRealm(ctx: IssuerContext, sessionRealm: unknown) {
  const session = sessionRealm ? String(sessionRealm) : null;
  if (session !== issuerRealmId(ctx)) {
    throw new ModuleError(errors.OAUTH_REQUEST_REALM_MISMATCH);
  }
}

async function consentRequiredFor(
  { request, ctx, client }: LoadedRequest,
  userId: string,
) {
  const consented =
    ctx.settings.consentMode === 'once'
      ? await findConsentScopes(userId, String(client._id))
      : null;
  return isConsentRequired({
    mode: ctx.settings.consentMode,
    firstParty: client.firstParty === true,
    prompt: request.prompt ?? [],
    requestedScopes: request.scope,
    consentedScopes: consented,
  });
}

/** The authenticated routes the operator's login app calls: read and complete a request. */
export class OidcRequestHandlers {
  async getRequest(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const loaded = await loadPendingRequest(call.request.params.id);
    const { request, ctx, client } = loaded;
    const { user, realm } = call.request.context;
    assertSessionRealm(ctx, realm);
    return {
      id: request.requestId,
      client: {
        name: client.name,
        logo: client.logo ?? null,
        clientId: client.clientId,
        firstParty: client.firstParty === true,
      },
      scopes: request.scope,
      issuer: ctx.issuer,
      realm: issuerRealmSlug(ctx),
      consentRequired: await consentRequiredFor(loaded, String(user._id)),
      prompt: request.prompt ?? [],
      maxAge: request.maxAge ?? null,
      expiresAt: request.expiresAt,
    };
  }

  async completeRequest(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const loaded = await loadPendingRequest(call.request.params.id);
    const { request, ctx } = loaded;
    const { user, realm, jwtPayload, sessionId } = call.request.context;
    assertSessionRealm(ctx, realm);
    const eligibility = await eligibilityOf(ctx, user, jwtPayload?.authorized === true);
    if (!eligibility.ok) throw new ModuleError(eligibilityError(eligibility.reason));

    const auth = await getSessionAuthContext(call.request.context);
    const reauth = evaluateReauthentication({
      authTime: auth.authTime,
      maxAge: request.maxAge ?? undefined,
      prompt: request.prompt ?? [],
      requestedAt: new Date(request.createdAt).getTime(),
      now: Date.now(),
    });
    const consent = resolveConsent(
      await consentRequiredFor(loaded, String(user._id)),
      call.request.params.consent,
    );
    if (consent.kind === 'missing' && !reauth) {
      throw new ModuleError(errors.OAUTH_CONSENT_REQUIRED);
    }
    const failure =
      reauth ??
      (consent.kind === 'denied'
        ? { error: 'access_denied', description: 'The user denied the request' }
        : null);

    const claimed = await claimRequestCompletion(request.requestId, {
      user: String(user._id),
      authTime: auth.authTime,
      amr: auth.amr,
      sid: sessionId ? String(sessionId) : undefined,
      consentGranted: !failure && consent.kind === 'granted',
      resultError: failure?.error,
      resultErrorDescription: failure?.description,
    });
    if (!claimed) throw new ModuleError(errors.OAUTH_REQUEST_NOT_FOUND);
    return {
      redirectUrl: `${ctx.issuer}/resume?request=${encodeURIComponent(request.requestId)}`,
    };
  }
}
