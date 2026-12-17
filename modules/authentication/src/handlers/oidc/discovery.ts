import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
  Indexable,
  ParsedRouterRequest,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitBoolean,
  ConduitJson,
  ConduitString,
  ConfigController,
  ModuleError,
  RoutingManager,
} from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';
import { RealmSettings } from '../../models/index.js';
import { oauthServerSettingsOf } from '../../utils/oauthServer.logic.js';
import { realmsEnabled } from '../../utils/realm.js';
import {
  buildDiscoveryDocument,
  buildJwks,
  OIDC_CACHE_CONTROL,
} from './discovery.logic.js';
import { resolveIssuerContext } from './issuer.js';

const discoveryFields = {
  issuer: ConduitString.Required,
  authorization_endpoint: ConduitString.Required,
  token_endpoint: ConduitString.Required,
  userinfo_endpoint: ConduitString.Required,
  revocation_endpoint: ConduitString.Required,
  jwks_uri: ConduitString.Required,
  response_types_supported: [ConduitString.Required],
  response_modes_supported: [ConduitString.Required],
  grant_types_supported: [ConduitString.Required],
  subject_types_supported: [ConduitString.Required],
  id_token_signing_alg_values_supported: [ConduitString.Required],
  token_endpoint_auth_methods_supported: [ConduitString.Required],
  revocation_endpoint_auth_methods_supported: [ConduitString.Required],
  code_challenge_methods_supported: [ConduitString.Required],
  scopes_supported: [ConduitString.Required],
  claims_supported: [ConduitString.Required],
  authorization_response_iss_parameter_supported: ConduitBoolean.Required,
  request_parameter_supported: ConduitBoolean.Required,
  request_uri_parameter_supported: ConduitBoolean.Required,
  claims_parameter_supported: ConduitBoolean.Required,
};

const jwksFields = { keys: [ConduitJson.Required] };

/** Which OIDC route families the current config and realms call for. */
export async function oidcRouteScopes(): Promise<{ global: boolean; realms: boolean }> {
  const global = oauthServerSettingsOf(
    ConfigController.getInstance().config?.oauthServer,
  ).enabled;
  let realms = false;
  if (realmsEnabled()) {
    const query: Indexable = { 'oauthServer.enabled': true, active: true };
    realms = (await RealmSettings.getInstance().countDocuments(query)) > 0;
  }
  return { global, realms };
}

export class OidcDiscoveryHandlers {
  async declareRoutes(routingManager: RoutingManager) {
    const scopes = await oidcRouteScopes().catch(e => {
      ConduitGrpcSdk.Logger.error(e);
      return { global: false, realms: false };
    });
    const common = {
      action: ConduitRouteActions.GET,
      cacheControl: OIDC_CACHE_CONTROL,
      hydrateUser: false,
    };
    const lookupErrors = [errors.OAUTH_SERVER_NOT_ENABLED, errors.REALM_NOT_FOUND];
    if (scopes.global) {
      routingManager.route(
        {
          ...common,
          path: '/hook/oidc/.well-known/openid-configuration',
          name: 'OidcDiscovery',
          description: 'OpenID Connect discovery document of the global issuer.',
          errors: [errors.OAUTH_SERVER_NOT_ENABLED],
        },
        new ConduitRouteReturnDefinition('OidcDiscoveryDocument', discoveryFields),
        (call: ParsedRouterRequest) => this.discovery(call, null),
      );
      routingManager.route(
        {
          ...common,
          path: '/hook/oidc/jwks',
          name: 'OidcJwks',
          description: 'Public signing keys of the global issuer.',
          errors: [errors.OAUTH_SERVER_NOT_ENABLED, errors.OIDC_SIGNING_KEYS_UNAVAILABLE],
        },
        new ConduitRouteReturnDefinition('OidcJwksDocument', jwksFields),
        (call: ParsedRouterRequest) => this.jwks(call, null),
      );
    }
    if (scopes.realms) {
      routingManager.route(
        {
          ...common,
          path: '/hook/oidc/:realm/.well-known/openid-configuration',
          name: 'OidcRealmDiscovery',
          description: 'OpenID Connect discovery document of a realm issuer.',
          urlParams: { realm: ConduitString.Required },
          errors: lookupErrors,
        },
        new ConduitRouteReturnDefinition('OidcDiscoveryDocument', discoveryFields),
        (call: ParsedRouterRequest) => this.discovery(call, call.request.params.realm),
      );
      routingManager.route(
        {
          ...common,
          path: '/hook/oidc/:realm/jwks',
          name: 'OidcRealmJwks',
          description: 'Public signing keys of a realm issuer.',
          urlParams: { realm: ConduitString.Required },
          errors: [...lookupErrors, errors.OIDC_SIGNING_KEYS_UNAVAILABLE],
        },
        new ConduitRouteReturnDefinition('OidcJwksDocument', jwksFields),
        (call: ParsedRouterRequest) => this.jwks(call, call.request.params.realm),
      );
    }
  }

  async discovery(
    _call: ParsedRouterRequest,
    realm: string | null,
  ): Promise<UnparsedRouterResponse> {
    const { issuer, settings } = await resolveIssuerContext(realm);
    return buildDiscoveryDocument({
      issuer,
      allowedScopes: settings.allowedScopes,
      offlineAccess: settings.offlineAccess,
    });
  }

  async jwks(
    _call: ParsedRouterRequest,
    realm: string | null,
  ): Promise<UnparsedRouterResponse> {
    await resolveIssuerContext(realm);
    const signing = ConfigController.getInstance().config?.oauthServer?.signing;
    const jwks = await buildJwks(signing, Date.now());
    if (jwks.keys.length === 0) {
      throw new ModuleError(errors.OIDC_SIGNING_KEYS_UNAVAILABLE);
    }
    return jwks;
  }
}
