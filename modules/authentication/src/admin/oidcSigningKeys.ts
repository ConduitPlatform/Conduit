import {
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitBoolean,
  ConduitString,
  ModuleError,
  RoutingManager,
} from '@conduitplatform/module-tools';
import { Config } from '../config/index.js';
import { errors } from '../errors.js';
import { ParsedRouterRequest } from '@conduitplatform/grpc-sdk';
import { rotateOidc } from '../utils/oidcSigningKeys.logic.js';
import { OIDC_SIGNING_KEYS_LOCK } from '../utils/oidcSigningReconciler.js';
import { isSigningEmpty, previousKeyActive } from '../utils/signingKeys.logic.js';
import type { SigningKeysAdminDeps } from './signingKeys.js';

export class OidcSigningKeysAdmin {
  constructor(private readonly deps?: SigningKeysAdminDeps) {}

  /**
   * Rotates the OIDC (RS256) signing keypair under the cluster lock: the current key stays
   * published as the previous one for the overlap window (max token lifetime plus the
   * discovery cache), a new current key is minted, persisted, applied and published. A
   * second rotation while the previous key is active is refused unless `force: true`.
   */
  async rotate(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const deps = this.deps;
    if (!deps) throw new ModuleError(errors.AUTH_CONFIG_PERSISTENCE_UNAVAILABLE);
    const force = call.request.params?.force === true;
    const now = deps.now ?? Date.now;
    return deps.withLock(OIDC_SIGNING_KEYS_LOCK, 10_000, async () => {
      const local = deps.getConfig();
      const persisted = await deps.readPersisted();
      if (!persisted) {
        throw new ModuleError(
          errors.AUTH_CONFIG_PERSISTENCE_UNAVAILABLE,
          'Unable to read the persisted config',
        );
      }
      const current = persisted.oauthServer?.signing ?? local.oauthServer.signing;
      if (isSigningEmpty(current))
        throw new ModuleError(errors.OAUTH_SERVER_NOT_APPLICABLE);
      if (!force && previousKeyActive(current, now())) {
        throw new ModuleError(errors.PREVIOUS_SIGNING_KEY_ACTIVE);
      }
      const signing = rotateOidc(current, now());
      const next: Config = {
        ...local,
        oauthServer: { ...local.oauthServer, signing },
      };
      await deps.persist(next);
      deps.syncConfig(next);
      deps.publish(JSON.stringify(next));
      return { kid: signing.kid, previousKid: signing.previousKid };
    });
  }

  declareRoutes(routingManager: RoutingManager) {
    routingManager.route(
      {
        path: '/oauth-server/signing-keys/rotate',
        action: ConduitRouteActions.POST,
        name: 'RotateOidcSigningKeys',
        description:
          'Rotates the OIDC (RS256) signing keypair. The previous key stays published until the longest token lifetime plus the cache time has passed; a further rotation in that window needs force: true.',
        bodyParams: {
          force: ConduitBoolean.Optional,
        },
        errors: [
          errors.AUTH_CONFIG_PERSISTENCE_UNAVAILABLE,
          errors.OAUTH_SERVER_NOT_APPLICABLE,
          errors.PREVIOUS_SIGNING_KEY_ACTIVE,
        ],
      },
      new ConduitRouteReturnDefinition('RotateOidcSigningKeys', {
        kid: ConduitString.Required,
        previousKid: ConduitString.Required,
      }),
      this.rotate.bind(this),
    );
  }
}
