import {
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitNumber,
  ConduitString,
  ModuleError,
  RoutingManager,
} from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import {
  globalIssuer,
  issuerHostUrlError,
  oauthServerSettingsOf,
} from '../utils/oauthServer.logic.js';
import { revokeGlobalGrants } from '../utils/oauthGrants.js';
import { OIDC_SIGNING_KEYS_LOCK } from '../utils/oidcSigningReconciler.js';
import type { SigningKeysAdminDeps } from './signingKeys.js';

export type OidcIssuerAdminDeps = SigningKeysAdminDeps & {
  getHostUrl?: () => Promise<string | undefined>;
};

export class OidcIssuerAdmin {
  constructor(private readonly deps?: OidcIssuerAdminDeps) {}

  /**
   * Recomputes the global issuer from the current router hostUrl (the escape hatch for an
   * issuer frozen to a wrong host) and revokes every global grant: tokens carry the old
   * issuer. Nothing else is touched (keys, clients and settings stay).
   */
  async resetIssuer(): Promise<UnparsedRouterResponse> {
    const deps = this.deps;
    if (!deps?.getHostUrl)
      throw new ModuleError(errors.AUTH_CONFIG_PERSISTENCE_UNAVAILABLE);
    const hostUrl = await deps.getHostUrl();
    const hostError = issuerHostUrlError(hostUrl);
    if (hostError)
      throw new ModuleError({ ...errors.OAUTH_ISSUER_HOST_INVALID, message: hostError });
    const issuer = globalIssuer(hostUrl);
    return deps.withLock(OIDC_SIGNING_KEYS_LOCK, 10_000, async () => {
      const local = deps.getConfig();
      const persisted = await deps.readPersisted();
      if (!persisted) {
        throw new ModuleError(
          errors.AUTH_CONFIG_PERSISTENCE_UNAVAILABLE,
          'Unable to read the persisted config',
        );
      }
      const current = oauthServerSettingsOf(persisted.oauthServer ?? local.oauthServer);
      if (!current.enabled && current.issuer === '') {
        throw new ModuleError(errors.OAUTH_SERVER_NOT_ENABLED);
      }
      const next = {
        ...local,
        oauthServer: { ...local.oauthServer, ...persisted.oauthServer, issuer },
      };
      await deps.persist(next);
      deps.syncConfig(next);
      deps.publish(JSON.stringify(next));
      const revoked = await revokeGlobalGrants();
      return { issuer, previousIssuer: current.issuer, revokedGrants: revoked };
    });
  }

  declareRoutes(routingManager: RoutingManager) {
    routingManager.route(
      {
        path: '/oauth-server/reset-issuer',
        action: ConduitRouteActions.POST,
        name: 'ResetOAuthServerIssuer',
        description:
          'Recomputes the global OIDC issuer from the current router hostUrl and revokes all global grants. Use it after fixing a wrong hostUrl.',
        errors: [
          errors.AUTH_CONFIG_PERSISTENCE_UNAVAILABLE,
          errors.OAUTH_SERVER_NOT_ENABLED,
          errors.OAUTH_ISSUER_HOST_INVALID,
        ],
      },
      new ConduitRouteReturnDefinition('ResetOAuthServerIssuer', {
        issuer: ConduitString.Required,
        previousIssuer: ConduitString.Required,
        revokedGrants: ConduitNumber.Required,
      }),
      this.resetIssuer.bind(this),
    );
  }
}
