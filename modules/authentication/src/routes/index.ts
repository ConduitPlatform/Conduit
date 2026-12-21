import { LocalHandlers } from '../handlers/local.js';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import {
  ConfigController,
  GrpcServer,
  RoutingManager,
} from '@conduitplatform/module-tools';
import { CommonHandlers } from '../handlers/common.js';
import * as oauth2 from '../handlers/oauth2/index.js';
import { PhoneHandlers } from '../handlers/phone.js';
import { OAuth2 } from '../handlers/oauth2/OAuth2.js';
import { OAuth2Settings } from '../handlers/oauth2/interfaces/OAuth2Settings.js';
import { TwoFa } from '../handlers/twoFa.js';
import {
  checkAnonymousMiddleware,
  authMiddleware,
  refreshAuthMiddleware,
  captchaMiddleware,
  denyAnonymousMiddleware,
} from './middleware.js';
import { MagicLinkHandlers } from '../handlers/magicLink.js';
import { Config } from '../config/index.js';
import { TeamsHandler } from '../handlers/team.js';
import { BiometricHandlers } from '../handlers/biometric.js';
import { UsernameHandlers } from '../handlers/username.js';
import { MetamaskHandlers } from '../handlers/metamask.js';
import { RealmHandlers } from '../handlers/realm.js';
import { OidcDiscoveryHandlers } from '../handlers/oidc/discovery.js';
import { OidcFlowHandlers } from '../handlers/oidc/flows.js';
import { ConduitOAuthHandlers } from '../handlers/connections/conduitOAuth.js';
import { realmsEnabled } from '../utils/realm.js';
import { activeOrRealmEnabled } from '../utils/strategyRealms.js';

type OAuthHandler = typeof oauth2;

export class AuthenticationRoutes {
  private readonly localHandlers: LocalHandlers;
  private readonly commonHandlers: CommonHandlers;
  private readonly phoneHandlers: PhoneHandlers;
  private readonly _routingManager: RoutingManager;
  private readonly twoFaHandlers: TwoFa;
  private readonly magicLinkHandlers: MagicLinkHandlers;
  private readonly biometricHandlers: BiometricHandlers;
  private readonly usernameHandlers: UsernameHandlers;
  private readonly metamaskHandlers: MetamaskHandlers;
  private readonly realmHandlers: RealmHandlers;
  private readonly oidcHandlers: OidcDiscoveryHandlers;
  private readonly oidcFlowHandlers: OidcFlowHandlers;
  private readonly connectionHandlers: ConduitOAuthHandlers;

  constructor(
    readonly server: GrpcServer,
    private readonly grpcSdk: ConduitGrpcSdk,
  ) {
    this._routingManager = new RoutingManager(this.grpcSdk.router!, server);
    this.commonHandlers = new CommonHandlers(grpcSdk);
    this.phoneHandlers = new PhoneHandlers(grpcSdk);
    this.localHandlers = new LocalHandlers(this.grpcSdk);
    this.twoFaHandlers = new TwoFa(this.grpcSdk);
    this.magicLinkHandlers = new MagicLinkHandlers(this.grpcSdk);
    this.biometricHandlers = new BiometricHandlers(this.grpcSdk);
    this.usernameHandlers = new UsernameHandlers(this.grpcSdk);
    this.metamaskHandlers = new MetamaskHandlers(this.grpcSdk);
    this.realmHandlers = new RealmHandlers(this.grpcSdk);
    this.oidcHandlers = new OidcDiscoveryHandlers();
    this.oidcFlowHandlers = new OidcFlowHandlers();
    this.connectionHandlers = new ConduitOAuthHandlers(grpcSdk);
  }

  async registerRoutes() {
    const config: Config = ConfigController.getInstance().config;
    this._routingManager.clear();
    let enabled = false;

    // A strategy's routes exist when it is enabled globally or by any active realm
    // (realms enable strategies on their own; calls without a realm are still checked
    // by the handlers). OAuth, local, magic link and phone fold the realm check into
    // their own `validate()` (so e.g. a missing email transport still disables magic
    // link); the others are OR-ed with realm enablement here.
    const phoneActive = await this.phoneHandlers
      .validate()
      .catch(e => ConduitGrpcSdk.Logger.error(e));

    if (phoneActive) {
      await this.phoneHandlers.declareRoutes(this._routingManager);
    }

    const biometricActive = await this.biometricHandlers
      .validate()
      .catch(e => ConduitGrpcSdk.Logger.error(e))
      .then(active => activeOrRealmEnabled(active, 'biometric'));

    if (biometricActive) {
      await this.biometricHandlers.declareRoutes(this._routingManager);
    }

    const magicLinkActive = await this.magicLinkHandlers
      .validate()
      .catch(e => ConduitGrpcSdk.Logger.error(e));
    if (magicLinkActive) {
      await this.magicLinkHandlers.declareRoutes(this._routingManager);
    }
    const authActive = await this.localHandlers
      .validate()
      .catch(e => ConduitGrpcSdk.Logger.error(e));
    if (authActive) {
      await this.localHandlers.declareRoutes(this._routingManager);
      enabled = true;
    }
    const teamsActivated = await TeamsHandler.getInstance(this.grpcSdk)
      .validate()
      .catch(e => ConduitGrpcSdk.Logger.error(e));
    if (teamsActivated) {
      TeamsHandler.getInstance().declareRoutes(this._routingManager);
      enabled = true;
    }
    const twoFaActive = await this.twoFaHandlers
      .validate()
      .catch(e => ConduitGrpcSdk.Logger.error(e));
    if (twoFaActive) {
      this.twoFaHandlers.declareRoutes(this._routingManager);
      enabled = true;
    }

    await Promise.all(
      (Object.keys(oauth2) as (keyof OAuthHandler)[]).map((key: keyof OAuthHandler) => {
        const handler: OAuth2<unknown, OAuth2Settings> = new oauth2[key](
          this.grpcSdk,
          config,
        );
        return handler
          .validate()
          .then((active: boolean) => {
            if (active) {
              handler.declareRoutes(this._routingManager);
              enabled = true;
            }
            return;
          })
          .catch(e => {
            ConduitGrpcSdk.Logger.error(e);
          });
      }),
    );

    const connectionsActive = await this.connectionHandlers
      .validate()
      .catch(e => ConduitGrpcSdk.Logger.error(e));
    if (connectionsActive) {
      this.connectionHandlers.declareRoutes(this._routingManager);
      enabled = true;
    }

    const usernameActive = await this.usernameHandlers
      .validate()
      .catch(e => ConduitGrpcSdk.Logger.error(e))
      .then(active => activeOrRealmEnabled(active, 'username'));
    if (usernameActive) {
      await this.usernameHandlers.declareRoutes(this._routingManager);
      enabled = true;
    }

    const metamaskActive = await this.metamaskHandlers
      .validate()
      .then(active => activeOrRealmEnabled(active, 'metamask'));
    if (metamaskActive) {
      await this.metamaskHandlers.declareRoutes(this._routingManager);
      enabled = true;
    }

    if (enabled && realmsEnabled()) {
      this.realmHandlers.declareRoutes(this._routingManager);
    }

    await this.oidcHandlers.declareRoutes(this._routingManager);
    await this.oidcFlowHandlers.declareRoutes(this._routingManager);

    if (enabled) {
      this.commonHandlers.declareRoutes(this._routingManager);
      this._routingManager.middleware(
        { path: '/', name: 'authMiddleware' },
        authMiddleware,
      );
      this._routingManager.middleware(
        { path: '/', name: 'refreshAuthMiddleware' },
        refreshAuthMiddleware,
      );
      this._routingManager.middleware(
        { path: '/', name: 'captchaMiddleware' },
        captchaMiddleware,
      );
      this._routingManager.middleware(
        { path: '/', name: 'checkAnonymousMiddleware' },
        checkAnonymousMiddleware,
      );
      this._routingManager.middleware(
        { path: '/', name: 'denyAnonymousMiddleware' },
        denyAnonymousMiddleware,
      );
    }
    return this._routingManager.registerRoutes().catch((err: Error) => {
      ConduitGrpcSdk.Logger.error('Failed to register routes for module');
      ConduitGrpcSdk.Logger.error(err);
    });
  }
}
