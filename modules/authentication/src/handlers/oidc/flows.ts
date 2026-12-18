import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
  ConduitRouteOptions,
  ParsedRouterRequest,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitBoolean,
  ConduitDate,
  ConduitNumber,
  ConduitString,
  ConfigController,
  RoutingManager,
} from '@conduitplatform/module-tools';
import { oauthRateLimitsOf } from '../../utils/oauthRateLimits.logic.js';
import { errors } from '../../errors.js';
import { oidcRouteScopes } from './discovery.js';
import { OidcAuthorizeHandlers } from './authorize.js';
import { OidcRequestHandlers } from './requests.js';
import { OidcRevokeHandlers } from './revoke.js';
import { OidcTokenHandlers } from './token.js';
import { OidcUserInfoHandlers } from './userinfo.js';

const lookupErrors = [errors.OAUTH_SERVER_NOT_ENABLED, errors.REALM_NOT_FOUND];

// RFC parameters are declared loosely (all optional strings) and validated by the
// handlers, so errors keep the RFC 6749 shape; unknown keys pass through
const authorizeQuery = {
  response_type: ConduitString.Optional,
  client_id: ConduitString.Optional,
  redirect_uri: ConduitString.Optional,
  scope: ConduitString.Optional,
  state: ConduitString.Optional,
  nonce: ConduitString.Optional,
  code_challenge: ConduitString.Optional,
  code_challenge_method: ConduitString.Optional,
  prompt: ConduitString.Optional,
  max_age: ConduitString.Optional,
  response_mode: ConduitString.Optional,
  request: ConduitString.Optional,
  request_uri: ConduitString.Optional,
};

const tokenBody = {
  grant_type: ConduitString.Optional,
  code: ConduitString.Optional,
  redirect_uri: ConduitString.Optional,
  code_verifier: ConduitString.Optional,
  refresh_token: ConduitString.Optional,
  scope: ConduitString.Optional,
  client_id: ConduitString.Optional,
  client_secret: ConduitString.Optional,
};

const revokeBody = {
  token: ConduitString.Optional,
  token_type_hint: ConduitString.Optional,
  client_id: ConduitString.Optional,
  client_secret: ConduitString.Optional,
};

const errorFields = {
  error: ConduitString.Optional,
  error_description: ConduitString.Optional,
};

const tokenFields = {
  ...errorFields,
  access_token: ConduitString.Optional,
  token_type: ConduitString.Optional,
  expires_in: ConduitNumber.Optional,
  id_token: ConduitString.Optional,
  refresh_token: ConduitString.Optional,
  scope: ConduitString.Optional,
};

const userInfoFields = {
  ...errorFields,
  sub: ConduitString.Optional,
  email: ConduitString.Optional,
  email_verified: ConduitBoolean.Optional,
  preferred_username: ConduitString.Optional,
  membership: ConduitString.Optional,
};

type OidcHandler = (
  call: ParsedRouterRequest,
  realm: string | null,
) => Promise<UnparsedRouterResponse>;

type EndpointSpec = {
  /** path relative to the issuer */
  path: string;
  action: ConduitRouteActions;
  name: string;
  description: string;
  queryParams?: ConduitRouteOptions['queryParams'];
  bodyParams?: ConduitRouteOptions['bodyParams'];
  rateLimit: ConduitRouteOptions['rateLimit'];
  returnName: string;
  returnFields: ConstructorParameters<typeof ConduitRouteReturnDefinition>[1];
  handler: OidcHandler;
};

/** Routes of the OAuth/OIDC server: the issuer endpoints and the login app's request routes. */
export class OidcFlowHandlers {
  private readonly authorizeHandlers = new OidcAuthorizeHandlers();
  private readonly requestHandlers = new OidcRequestHandlers();
  private readonly tokenHandlers = new OidcTokenHandlers();
  private readonly userInfoHandlers = new OidcUserInfoHandlers();
  private readonly revokeHandlers = new OidcRevokeHandlers();

  private rateLimits() {
    return oauthRateLimitsOf(
      ConfigController.getInstance().config?.oauthServer?.rateLimits,
    );
  }

  private endpoints(): EndpointSpec[] {
    const limits = this.rateLimits();
    return [
      {
        path: 'authorize',
        action: ConduitRouteActions.GET,
        name: 'OidcAuthorize',
        description:
          'OAuth authorization endpoint: validates the request and redirects the browser to the issuer login page.',
        queryParams: authorizeQuery,
        rateLimit: limits.authorize,
        returnName: 'OidcErrorResponse',
        returnFields: errorFields,
        handler: (call, realm) => this.authorizeHandlers.authorize(call, realm),
      },
      {
        path: 'authorize',
        action: ConduitRouteActions.POST,
        name: 'OidcAuthorizePost',
        description:
          'OAuth authorization endpoint, form-serialized POST variant (OpenID Connect Core 3.1.2.1).',
        bodyParams: authorizeQuery,
        rateLimit: limits.authorize,
        returnName: 'OidcErrorResponse',
        returnFields: errorFields,
        handler: (call, realm) => this.authorizeHandlers.authorize(call, realm),
      },
      {
        path: 'resume',
        action: ConduitRouteActions.GET,
        name: 'OidcResume',
        description:
          'Returns the browser to the client with an authorization code after the login completed.',
        queryParams: { request: ConduitString.Optional },
        rateLimit: limits.resume,
        returnName: 'OidcErrorResponse',
        returnFields: errorFields,
        handler: (call, realm) => this.authorizeHandlers.resume(call, realm),
      },
      {
        path: 'token',
        action: ConduitRouteActions.POST,
        name: 'OidcToken',
        description:
          'OAuth token endpoint: authorization_code and refresh_token grants (form-urlencoded).',
        bodyParams: tokenBody,
        rateLimit: limits.token,
        returnName: 'OidcTokenResponse',
        returnFields: tokenFields,
        handler: (call, realm) => this.tokenHandlers.token(call, realm),
      },
      {
        path: 'userinfo',
        action: ConduitRouteActions.GET,
        name: 'OidcUserInfoGet',
        description: 'OpenID Connect userinfo endpoint (Bearer access token).',
        rateLimit: limits.userinfo,
        returnName: 'OidcUserInfoResponse',
        returnFields: userInfoFields,
        handler: (call, realm) => this.userInfoHandlers.userinfo(call, realm, false),
      },
      {
        path: 'userinfo',
        action: ConduitRouteActions.POST,
        name: 'OidcUserInfoPost',
        description:
          'OpenID Connect userinfo endpoint (Bearer access token in the header or the access_token form field).',
        bodyParams: { access_token: ConduitString.Optional },
        rateLimit: limits.userinfo,
        returnName: 'OidcUserInfoResponse',
        returnFields: userInfoFields,
        handler: (call, realm) => this.userInfoHandlers.userinfo(call, realm),
      },
      {
        path: 'revoke',
        action: ConduitRouteActions.POST,
        name: 'OidcRevoke',
        description:
          'RFC 7009 token revocation: a refresh token revokes its grant; access tokens expire on their own.',
        bodyParams: revokeBody,
        rateLimit: limits.revoke,
        returnName: 'OidcErrorResponse',
        returnFields: errorFields,
        handler: (call, realm) => this.revokeHandlers.revoke(call, realm),
      },
    ];
  }

  async declareRoutes(routingManager: RoutingManager) {
    const scopes = await oidcRouteScopes().catch(e => {
      ConduitGrpcSdk.Logger.error(e);
      return { global: false, realms: false };
    });
    for (const endpoint of this.endpoints()) {
      const common = {
        action: endpoint.action,
        queryParams: endpoint.queryParams,
        bodyParams: endpoint.bodyParams,
        rateLimit: endpoint.rateLimit,
        hydrateUser: false,
        strictParams: false,
      };
      const returns = () =>
        new ConduitRouteReturnDefinition(endpoint.returnName, endpoint.returnFields);
      const suffix = endpoint.name.replace(/^Oidc/, '');
      if (scopes.global) {
        routingManager.route(
          {
            ...common,
            path: `/hook/oidc/${endpoint.path}`,
            name: endpoint.name,
            description: `${endpoint.description} (global issuer)`,
            errors: [errors.OAUTH_SERVER_NOT_ENABLED],
          },
          returns(),
          (call: ParsedRouterRequest) => endpoint.handler(call, null),
        );
      }
      if (scopes.realms) {
        routingManager.route(
          {
            ...common,
            path: `/hook/oidc/:realm/${endpoint.path}`,
            name: `OidcRealm${suffix}`,
            description: `${endpoint.description} (realm issuer)`,
            urlParams: { realm: ConduitString.Required },
            errors: lookupErrors,
          },
          returns(),
          (call: ParsedRouterRequest) =>
            endpoint.handler(call, call.request.params.realm),
        );
      }
    }
    if (scopes.global || scopes.realms) this.declareRequestRoutes(routingManager);
  }

  private declareRequestRoutes(routingManager: RoutingManager) {
    const limits = this.rateLimits();
    const middlewares = ['authMiddleware'];
    if (ConfigController.getInstance().config?.anonymousUsers) {
      middlewares.push('denyAnonymousMiddleware');
    }
    const requestErrors = [
      errors.OAUTH_REQUEST_NOT_FOUND,
      errors.OAUTH_REQUEST_REALM_MISMATCH,
      errors.OAUTH_SERVER_NOT_ENABLED,
    ];
    routingManager.route(
      {
        path: '/oauth/requests/:id',
        action: ConduitRouteActions.GET,
        description:
          'Reads a pending OAuth authorization request for the consent screen of the login app.',
        urlParams: { id: ConduitString.Required },
        middlewares,
        rateLimit: limits.request,
        errors: requestErrors,
        name: 'GetOAuthRequest',
      },
      new ConduitRouteReturnDefinition('OAuthRequestDetails', {
        id: ConduitString.Required,
        client: {
          name: ConduitString.Required,
          logo: ConduitString.Optional,
          clientId: ConduitString.Required,
          firstParty: ConduitBoolean.Required,
        },
        scopes: [ConduitString.Required],
        issuer: ConduitString.Required,
        realm: ConduitString.Optional,
        consentRequired: ConduitBoolean.Required,
        prompt: [ConduitString.Required],
        maxAge: ConduitNumber.Optional,
        expiresAt: ConduitDate.Required,
      }),
      (call: ParsedRouterRequest) => this.requestHandlers.getRequest(call),
    );
    routingManager.route(
      {
        path: '/oauth/requests/:id/complete',
        action: ConduitRouteActions.POST,
        description:
          'Completes an OAuth authorization request for the signed-in user with the consent decision; returns the URL the browser continues to.',
        urlParams: { id: ConduitString.Required },
        bodyParams: { consent: ConduitString.Optional },
        middlewares,
        rateLimit: limits.request,
        errors: [
          ...requestErrors,
          errors.OAUTH_CONSENT_REQUIRED,
          errors.REALM_ACCESS_DENIED,
          errors.GUESTS_NOT_ALLOWED,
          errors.TWO_FA_REQUIRED_FOR_REALM,
        ],
        name: 'CompleteOAuthRequest',
      },
      new ConduitRouteReturnDefinition('OAuthRequestCompletion', {
        redirectUrl: ConduitString.Required,
      }),
      (call: ParsedRouterRequest) => this.requestHandlers.completeRequest(call),
    );
  }
}
