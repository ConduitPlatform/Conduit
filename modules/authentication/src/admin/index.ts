import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitBoolean,
  ConduitDate,
  ConduitNumber,
  ConduitString,
  ConfigController,
  GrpcServer,
  RoutingManager,
} from '@conduitplatform/module-tools';
import { UserAdmin } from './user.js';
import { TeamsAdmin } from './team.js';
import { RealmsAdmin } from './realm.js';
import { OAuthClientsAdmin } from './oauthClients.js';
import { OAuthConnectionsAdmin } from './oauthConnections.js';
import { SigningKeysAdmin, SigningKeysAdminDeps } from './signingKeys.js';
import { OidcSigningKeysAdmin } from './oidcSigningKeys.js';
import { OidcIssuerAdmin } from './oidcIssuer.js';
import { User } from '../models/index.js';
import { Config } from '../config/index.js';
import { errors } from '../errors.js';

export type AdminHandlersDeps = SigningKeysAdminDeps & {
  /** mints the OIDC keyset when missing (a realm just enabled its OAuth server) */
  ensureOidcSigningKeys?: () => Promise<void>;
  /** the router hostUrl, the base of every issuer */
  getHostUrl?: () => Promise<string | undefined>;
};

export class AdminHandlers {
  private readonly userAdmin: UserAdmin;
  private registrationGeneration = 0;
  private readonly teamsAdmin: TeamsAdmin;
  private readonly realmsAdmin: RealmsAdmin;
  private readonly oauthClientsAdmin: OAuthClientsAdmin;
  private readonly oauthConnectionsAdmin: OAuthConnectionsAdmin;
  private readonly signingKeysAdmin: SigningKeysAdmin;
  private readonly oidcSigningKeysAdmin: OidcSigningKeysAdmin;
  private readonly oidcIssuerAdmin: OidcIssuerAdmin;
  private readonly routingManager: RoutingManager;
  private teamsUnavailableWarned = false;

  constructor(
    private readonly server: GrpcServer,
    private readonly grpcSdk: ConduitGrpcSdk,
    onRealmChange?: () => void,
    deps?: AdminHandlersDeps,
  ) {
    this.userAdmin = new UserAdmin(this.grpcSdk);
    this.teamsAdmin = new TeamsAdmin(this.grpcSdk);
    this.realmsAdmin = new RealmsAdmin(this.grpcSdk, onRealmChange, {
      ensureOidcSigningKeys: deps?.ensureOidcSigningKeys,
      getHostUrl: deps?.getHostUrl,
    });
    this.oauthClientsAdmin = new OAuthClientsAdmin();
    this.oauthConnectionsAdmin = new OAuthConnectionsAdmin(this.grpcSdk, onRealmChange);
    this.signingKeysAdmin = new SigningKeysAdmin(deps);
    this.oidcSigningKeysAdmin = new OidcSigningKeysAdmin(deps);
    this.oidcIssuerAdmin = new OidcIssuerAdmin(deps);
    this.routingManager = new RoutingManager(this.grpcSdk.admin, this.server);
    this.registerAdminRoutes();
  }

  async registerAdminRoutes() {
    this.routingManager.clear();
    this.routingManager.route(
      {
        path: '/users/capabilities',
        action: ConduitRouteActions.GET,
        description: `Returns the user-admin filters, sorts and actions this server supports.`,
      },
      new ConduitRouteReturnDefinition('UserAdminCapabilities', {
        version: ConduitNumber.Required,
        filters: [ConduitString.Required],
        sort: [ConduitString.Required],
        actions: [ConduitString.Required],
      }),
      this.userAdmin.getUserCapabilities.bind(this.userAdmin),
    );
    this.routingManager.route(
      {
        path: '/users/:id',
        action: ConduitRouteActions.GET,
        description: `Returns a user by id, whatever the id format.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
        errors: [errors.USER_NOT_FOUND],
      },
      new ConduitRouteReturnDefinition('GetUser', User.name),
      this.userAdmin.getUser.bind(this.userAdmin),
    );
    this.routingManager.route(
      {
        path: '/users',
        action: ConduitRouteActions.GET,
        description: `Returns queried users and their total count. Filters: search, isActive, isAnonymous (false matches users with no flag), isVerified, hasTwoFA, provider (local, phone, metamask, username or an OAuth provider) and homeRealm. sort is a field or -field and cannot target secrets.`,
        queryParams: {
          skip: ConduitNumber.Optional,
          limit: ConduitNumber.Optional,
          sort: ConduitString.Optional,
          search: ConduitString.Optional,
          isActive: ConduitBoolean.Optional,
          isAnonymous: ConduitBoolean.Optional,
          isVerified: ConduitBoolean.Optional,
          hasTwoFA: ConduitBoolean.Optional,
          provider: ConduitString.Optional,
          homeRealm: ConduitString.Optional,
          realm: ConduitString.Optional,
        },
        errors: [
          errors.USER_PROVIDER_INVALID,
          errors.USER_SORT_INVALID,
          errors.USER_SORT_FORBIDDEN,
        ],
      },
      new ConduitRouteReturnDefinition('GetUsers', {
        users: [User.name],
        count: ConduitNumber.Required,
      }),
      this.userAdmin.getUsers.bind(this.userAdmin),
    );
    this.routingManager.route(
      {
        path: '/users',
        action: ConduitRouteActions.POST,
        description: `Creates a new user using email/username and password.`,
        bodyParams: {
          email: ConduitString.OptionalWith({ format: 'email' }),
          username: ConduitString.Optional,
          password: ConduitString.RequiredWith({ minLength: 8 }),
          homeRealm: ConduitString.Optional,
        },
        errors: [
          errors.USER_IDENTIFIER_INVALID,
          errors.USER_EMAIL_INVALID,
          errors.EMAIL_NOT_ALLOWED,
          errors.REALMS_DISABLED,
          errors.REALM_NOT_FOUND,
          errors.USER_EXISTS,
        ],
      },
      new ConduitRouteReturnDefinition(User.name),
      this.userAdmin.createUser.bind(this.userAdmin),
    );
    this.routingManager.route(
      {
        path: '/users/:id',
        action: ConduitRouteActions.PATCH,
        description: `Updates a user's email, verification, phone number or two-factor flags. email is optional. phoneNumber "" clears the number. hasTwoFA false clears the method. twoFaMethod is sms or authenticator (authenticator needs an existing secret). Changing the email deletes outstanding verification and reset tokens and leaves isVerified as sent.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
        bodyParams: {
          email: ConduitString.Optional,
          isVerified: ConduitBoolean.Optional,
          hasTwoFA: ConduitBoolean.Optional,
          phoneNumber: ConduitString.Optional,
          twoFaMethod: ConduitString.Optional,
        },
        errors: [
          errors.USER_NOT_FOUND,
          errors.USER_EMAIL_INVALID,
          errors.USER_EMAIL_TAKEN,
          errors.EMAIL_NOT_ALLOWED,
          errors.PHONE_NUMBER_INVALID,
          errors.PHONE_NUMBER_TAKEN,
          errors.PHONE_NUMBER_REQUIRED_FOR_2FA,
          errors.PHONE_NUMBER_IN_USE_BY_2FA,
          errors.TWO_FA_METHOD_INVALID,
          errors.TWO_FA_METHOD_REQUIRES_TWO_FA,
          errors.TWO_FA_AUTHENTICATOR_SECRET_REQUIRED,
        ],
      },
      new ConduitRouteReturnDefinition('PatchUser', User.name),
      this.userAdmin.patchUser.bind(this.userAdmin),
    );
    this.routingManager.route(
      {
        path: '/users',
        action: ConduitRouteActions.DELETE,
        description: `Deletes queried users, their sessions, realm memberships and (when the authorization module is present) authorization relations.`,
        queryParams: {
          ids: { type: [TYPE.String], required: true }, // handler array check is still required
        },
        errors: [errors.USER_IDS_REQUIRED, errors.USER_NOT_FOUND],
      },
      new ConduitRouteReturnDefinition('DeleteUsers', 'String'),
      this.userAdmin.deleteUsers.bind(this.userAdmin),
    );
    this.routingManager.route(
      {
        path: '/users/:id',
        action: ConduitRouteActions.DELETE,
        description: `Deletes a user.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
        errors: [errors.USER_NOT_FOUND],
      },
      new ConduitRouteReturnDefinition('DeleteUser', 'String'),
      this.userAdmin.deleteUser.bind(this.userAdmin),
    );
    this.routingManager.route(
      {
        path: '/users/:id/block',
        action: ConduitRouteActions.POST,
        description: `Blocks/inactivates a user.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
        errors: [errors.USER_NOT_FOUND, errors.USER_ALREADY_BLOCKED],
      },
      new ConduitRouteReturnDefinition('BlockUser', 'String'),
      this.userAdmin.blockUser.bind(this.userAdmin),
    );
    this.routingManager.route(
      {
        path: '/users/:id/unblock',
        action: ConduitRouteActions.POST,
        description: `Unblocks/activates a user.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
        errors: [errors.USER_NOT_FOUND, errors.USER_ALREADY_ACTIVE],
      },
      new ConduitRouteReturnDefinition('UnblockUser', 'String'),
      this.userAdmin.unblockUser.bind(this.userAdmin),
    );
    this.routingManager.route(
      {
        path: '/users/:id/password',
        action: ConduitRouteActions.POST,
        description: `Sets a local password. Refuses anonymous users and users without password authentication. Clears outstanding reset tokens and signs the user out unless revokeSessions is false.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
        bodyParams: {
          password: ConduitString.RequiredWith({ minLength: 8 }),
          revokeSessions: ConduitBoolean.Optional,
        },
        errors: [
          errors.ADMIN_PASSWORD_TOO_SHORT,
          errors.USER_NOT_FOUND,
          errors.ANONYMOUS_USER_NOT_ELIGIBLE,
          errors.PASSWORD_AUTH_NOT_AVAILABLE,
        ],
      },
      new ConduitRouteReturnDefinition('SetUserPassword', 'String'),
      this.userAdmin.setPassword.bind(this.userAdmin),
    );
    const emailAvailable = this.grpcSdk.isAvailable('email');
    // advertised only once the routes are registered (see below); a later registration
    // (authorization and email can come up close together) wins over an earlier one
    const generation = ++this.registrationGeneration;
    this.userAdmin.passwordResetRouteRegistered = false;
    if (emailAvailable) {
      this.routingManager.route(
        {
          path: '/users/:id/password-reset',
          action: ConduitRouteActions.POST,
          description: `Emails the user a password reset link. Does not change the password or sign the user out.`,
          urlParams: {
            id: { type: TYPE.String, required: true },
          },
          bodyParams: {
            redirectUri: ConduitString.Optional,
          },
          errors: [
            errors.USER_NOT_FOUND,
            errors.ANONYMOUS_USER_NOT_ELIGIBLE,
            errors.PASSWORD_AUTH_NOT_AVAILABLE,
            errors.USER_EMAIL_MISSING,
            errors.REDIRECT_URI_NOT_ALLOWED,
            errors.AUTH_EMAIL_DELIVERY_FAILED,
          ],
        },
        new ConduitRouteReturnDefinition('SendUserPasswordReset', 'String'),
        this.userAdmin.sendPasswordReset.bind(this.userAdmin),
      );
    }
    this.routingManager.route(
      {
        path: '/users/:id/two-fa/reset',
        action: ConduitRouteActions.POST,
        description: `Turns off two-factor authentication and deletes the stored secret, backup codes and pending 2FA tokens. Signs the user out only when revokeSessions is true.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
        bodyParams: {
          revokeSessions: ConduitBoolean.Optional,
        },
        errors: [errors.USER_NOT_FOUND],
      },
      new ConduitRouteReturnDefinition('ResetUserTwoFa', 'String'),
      this.userAdmin.resetTwoFa.bind(this.userAdmin),
    );
    this.routingManager.route(
      {
        path: '/users/:id/realms',
        action: ConduitRouteActions.GET,
        description: `Returns the home realm and the guest realms of a user. Each guest realm carries when the user was linked into it.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
        errors: [errors.USER_NOT_FOUND],
      },
      new ConduitRouteReturnDefinition('UserAdminRealms', {
        home: {
          type: {
            _id: ConduitString.Required,
            name: ConduitString.Required,
            slug: ConduitString.Required,
          },
          required: false,
        },
        guests: [
          {
            _id: ConduitString.Required,
            name: ConduitString.Required,
            slug: ConduitString.Required,
            createdAt: ConduitDate.Required,
          },
        ],
      }),
      this.userAdmin.getUserRealms.bind(this.userAdmin),
    );
    this.routingManager.route(
      {
        path: '/users/:id/oauth-grants',
        action: ConduitRouteActions.GET,
        description: `Returns the live OAuth grants of a user: the applications that hold refresh tokens or access tokens issued by this Conduit's OAuth server.`,
        urlParams: { id: { type: TYPE.String, required: true } },
        errors: [errors.USER_NOT_FOUND],
      },
      new ConduitRouteReturnDefinition('UserAdminOAuthGrants', {
        grants: [
          {
            _id: ConduitString.Required,
            client: {
              _id: ConduitString.Required,
              name: ConduitString.Required,
              clientId: ConduitString.Required,
            },
            realm: ConduitString.Optional,
            scopes: [ConduitString.Required],
            createdAt: ConduitDate.Required,
            lastUsedAt: ConduitDate.Optional,
          },
        ],
      }),
      this.userAdmin.getUserOAuthGrants.bind(this.userAdmin),
    );
    this.routingManager.route(
      {
        path: '/users/:id/oauth-grants/:grantId',
        action: ConduitRouteActions.DELETE,
        description: `Revokes an OAuth grant of a user: its refresh token stops working and its access tokens are rejected at userinfo.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
          grantId: { type: TYPE.String, required: true },
        },
        errors: [errors.OAUTH_GRANT_NOT_FOUND],
      },
      new ConduitRouteReturnDefinition('RevokeUserOAuthGrant', {
        message: ConduitString.Required,
      }),
      this.userAdmin.revokeUserOAuthGrant.bind(this.userAdmin),
    );
    this.routingManager.route(
      {
        path: '/users/toggle',
        action: ConduitRouteActions.POST,
        description: `Blocks or unblocks queried users. block true sets active to false and signs out every listed user. block false sets active to true and leaves sessions in place.`,
        bodyParams: {
          ids: { type: [TYPE.String], required: true }, // handler array check is still required
          block: ConduitBoolean.Required,
        },
        errors: [errors.USER_IDS_REQUIRED, errors.USER_NOT_FOUND],
      },
      new ConduitRouteReturnDefinition('ToggleUsers', 'String'),
      this.userAdmin.toggleUsers.bind(this.userAdmin),
    );

    this.signingKeysAdmin.declareRoutes(this.routingManager);
    this.oidcSigningKeysAdmin.declareRoutes(this.routingManager);
    this.oidcIssuerAdmin.declareRoutes(this.routingManager);
    this.oauthClientsAdmin.declareRoutes(this.routingManager, { realms: false });
    this.oauthConnectionsAdmin.declareRoutes(this.routingManager);

    const config: Config = ConfigController.getInstance().config;
    const teamsActivated =
      config.teams.enabled && this.grpcSdk.isAvailable('authorization');
    if (config.teams.enabled && !teamsActivated) {
      if (!this.teamsUnavailableWarned) {
        this.teamsUnavailableWarned = true;
        ConduitGrpcSdk.Logger.warn(
          'Teams are enabled but authorization is not available: teams and realms admin routes are omitted until it is up',
        );
      }
    } else {
      this.teamsUnavailableWarned = false;
    }
    if (teamsActivated) {
      this.teamsAdmin.declareRoutes(this.routingManager);
      this.realmsAdmin.declareRoutes(this.routingManager);
      this.oauthClientsAdmin.declareRoutes(this.routingManager, { realms: true });
    }

    return this.routingManager
      .registerRoutes()
      .then(() => {
        if (generation === this.registrationGeneration) {
          this.userAdmin.passwordResetRouteRegistered = emailAvailable;
        }
      })
      .catch((err: Error) => {
        ConduitGrpcSdk.Logger.error('Failed to register admin routes for module');
        ConduitGrpcSdk.Logger.error(err);
      });
  }
}
