import { v4 as uuid } from 'uuid';
import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
  ModuleErrorDefinition,
  ParsedRouterRequest,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import {
  authErrors,
  ConduitString,
  ConfigController,
  ModuleError,
  RoutingManager,
} from '@conduitplatform/module-tools';
import { isNil } from 'lodash-es';
import { ExternalIdentity, OAuthConnection, Token, User } from '../../models/index.js';
import { errors } from '../../errors.js';
import { AuthUtils } from '../../utils/index.js';
import { TokenType } from '../../constants/index.js';
import { canonicalHostUrl } from '../../utils/oauthServer.logic.js';
import { oauthRateLimitsOf } from '../../utils/oauthRateLimits.logic.js';
import {
  accountLinkOffered,
  connectionStrategyKey,
  identityMode,
  realmConnectionEntry,
  RealmContext,
  realmsEnabled,
  resolveRealmById,
} from '../../utils/realm.js';
import {
  admitPrincipal,
  assertStrategyEnabledForRealm,
  realmIdOf,
  realmParam,
  resolveRealmFromSlug,
  resolveSignInPrincipal,
  rollbackRegisteredUser,
} from '../realmRequest.js';
import { stateRealmRef } from '../oauth2/utils/oauthSettings.logic.js';
import { CAPTCHA_ERRORS } from '../utils.js';
import { TokenProvider } from '../tokenProvider.js';
import {
  buildStateCookie,
  codeChallengeFor,
  createStateNonce,
  generateCodeVerifier,
  isBrowserRequest,
  OAUTH_INIT_ROUTE_ERRORS,
  OAUTH_MODE_PARAM,
  OAUTH_ROUTE_ERRORS,
  OAUTH_STATE_COOKIE,
  redirectOnRegistrationNotAllowed,
  registerOAuthUser,
  resolveOAuthMode,
  resolveStateBindingMode,
  shouldBindState,
  stateCookiePath,
  validateStateToken,
  verifyStateNonce,
  type OAuthMode,
} from '../oauth2/utils/index.js';
import {
  buildAuthorizeUrl,
  connectionCallbackUrl,
  decideUserResolution,
  effectiveAccountLinking,
  identityData,
  issuerParamValid,
} from './connection.logic.js';
import {
  anyConnectionEnabled,
  discoveryFor,
  findConnectionBySlug,
} from './connectionStore.js';
import { randomSecret } from '../oidc/tokens.logic.js';
import { allowedIdTokenAlgs } from './discovery.logic.js';
import { remoteIdentityFrom, RemoteIdentity, verifyIdToken } from './idToken.logic.js';
import { OidcClient } from './oidcClient.js';

const STATE_TTL_MS = 10 * 60 * 1000;

const CONNECTION_ROUTE_ERRORS = [
  errors.OAUTH_CONNECTION_NOT_FOUND,
  errors.OAUTH_DISCOVERY_FAILED,
  errors.OAUTH_ISSUER_MISMATCH,
];

/**
 * Login through an OAuth connection (another Conduit or any OpenID provider). One
 * parameterized pair of routes serves every connection: the connection is resolved from
 * the slug on each request, so adding or editing one needs no route rebuild.
 */
export class ConduitOAuthHandlers {
  initialized = false;

  constructor(
    private readonly grpcSdk: ConduitGrpcSdk,
    private readonly oidc: OidcClient = new OidcClient(),
  ) {}

  async validate(): Promise<boolean> {
    this.initialized = await anyConnectionEnabled();
    ConduitGrpcSdk.Logger.log(
      `Conduit OAuth connections ${this.initialized ? 'are' : 'are not'} available`,
    );
    return this.initialized;
  }

  declareRoutes(routingManager: RoutingManager) {
    const config = ConfigController.getInstance().config;
    const limits = oauthRateLimitsOf(config.oauthServer?.rateLimits);
    const initMiddleware = ['authMiddleware?', 'checkAnonymousMiddleware'];
    const initErrors: ModuleErrorDefinition[] = [
      ...CONNECTION_ROUTE_ERRORS,
      ...OAUTH_INIT_ROUTE_ERRORS,
    ];
    if (config.captcha?.enabled && config.captcha.routes?.oAuth2) {
      initMiddleware.unshift('captchaMiddleware');
      initErrors.push(...CAPTCHA_ERRORS);
    }
    routingManager.route(
      {
        path: '/init/conduit/:connection',
        name: 'ConduitOAuthInit',
        description: `Begins login through an OAuth connection. Optional mode: "both" (default, login and register) or "signIn" (existing users only; invitation tokens still register).`,
        action: ConduitRouteActions.GET,
        urlParams: { connection: ConduitString.Required },
        queryParams: {
          invitationToken: ConduitString.Optional,
          captchaToken: ConduitString.Optional,
          redirectUri: ConduitString.Optional,
          mode: OAUTH_MODE_PARAM,
          realm: realmParam,
        },
        middlewares: initMiddleware,
        errors: initErrors,
        rateLimit: limits.connectionInit,
      },
      new ConduitRouteReturnDefinition('ConduitOAuthInitResponse', 'String'),
      this.redirect.bind(this),
    );
    routingManager.route(
      {
        path: '/hook/conduit/:connection',
        name: 'ConduitOAuthCallback',
        description: `Completes login through an OAuth connection (redirect target of the issuer).`,
        action: ConduitRouteActions.GET,
        urlParams: { connection: ConduitString.Required },
        queryParams: {
          code: ConduitString.Optional,
          state: ConduitString.Required,
          iss: ConduitString.Optional,
          error: ConduitString.Optional,
          error_description: ConduitString.Optional,
        },
        errors: [
          ...CONNECTION_ROUTE_ERRORS,
          ...OAUTH_ROUTE_ERRORS,
          errors.OAUTH_PROFILE_INCOMPLETE,
        ],
        rateLimit: limits.connectionCallback,
      },
      new ConduitRouteReturnDefinition('ConduitOAuthResponse', {
        accessToken: ConduitString.Optional,
        refreshToken: ConduitString.Optional,
      }),
      this.authorize.bind(this),
    );
  }

  /** An enabled connection by slug; a missing and a disabled one look the same. */
  private async requireConnection(slug: unknown): Promise<OAuthConnection> {
    const connection =
      typeof slug === 'string' && slug !== '' ? await findConnectionBySlug(slug) : null;
    if (!connection || connection.enabled !== true) {
      throw new ModuleError(errors.OAUTH_CONNECTION_NOT_FOUND);
    }
    return connection;
  }

  /** The realm must list the connection (fail closed); no realm = available if enabled. */
  private checkRealmContext(
    realmCtx: RealmContext | null,
    connection: OAuthConnection,
  ): RealmContext | null {
    assertStrategyEnabledForRealm(realmCtx, connectionStrategyKey(connection._id));
    return realmCtx;
  }

  private async resolveStateRealm(
    data: Record<string, unknown>,
    connection: OAuthConnection,
  ): Promise<RealmContext | null> {
    const ref = stateRealmRef(data);
    if (!ref) return this.checkRealmContext(null, connection);
    if ('slug' in ref) {
      return this.checkRealmContext(await resolveRealmFromSlug(ref.slug), connection);
    }
    if (!realmsEnabled()) throw new ModuleError(errors.REALMS_DISABLED);
    return this.checkRealmContext(await resolveRealmById(ref.id), connection);
  }

  private async hostUrl(): Promise<string> {
    return canonicalHostUrl((await this.grpcSdk.config.get('router')).hostUrl);
  }

  async redirect(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const params = call.request.params;
    const connection = await this.requireConnection(params.connection);
    const realmCtx = this.checkRealmContext(
      await resolveRealmFromSlug(params.realm),
      connection,
    );
    const mode = resolveOAuthMode(params.mode);
    const customRedirectUri = AuthUtils.validateRedirectUri(params.redirectUri);
    const discovery = await discoveryFor(connection, this.oidc);
    const hostUrl = await this.hostUrl();
    const redirectUri = connectionCallbackUrl(hostUrl, connection.slug);

    const codeVerifier = generateCodeVerifier();
    const nonce = randomSecret();
    const stateBinding = shouldBindState(
      ConfigController.getInstance().config,
      isBrowserRequest(call.request.headers),
    )
      ? createStateNonce()
      : undefined;
    const stateToken = await Token.getInstance()
      .create({
        tokenType: TokenType.STATE_TOKEN,
        token: uuid(),
        data: {
          connection: String(connection._id),
          redirectUri,
          nonce,
          codeVerifier,
          ...(stateBinding ? { stateNonceHash: stateBinding.hash } : {}),
          invitationToken: params.invitationToken,
          clientId: call.request.context.clientId,
          expiresAt: new Date(Date.now() + STATE_TTL_MS),
          customRedirectUri,
          anonymousUserId: call.request.context.anonymousUser?._id,
          mode,
          ...(realmCtx
            ? { realm: realmCtx.team.realm!.slug, realmId: realmIdOf(realmCtx) }
            : {}),
        },
      })
      .catch(ModuleError.rethrow(errors.AUTH_OPERATION_FAILED));

    const url = buildAuthorizeUrl({
      authorizationEndpoint: discovery.authorization_endpoint,
      clientId: connection.clientId,
      redirectUri,
      scopes: connection.scopes,
      state: stateToken.token,
      nonce,
      codeChallenge: codeChallengeFor(codeVerifier),
    });
    if (!stateBinding) return url;
    return {
      result: url,
      setCookies: [buildStateCookie(stateBinding.nonce, false, stateCookiePath(hostUrl))],
    };
  }

  /** The state binding cookie must match the hash the state token holds. */
  private stateBindingValid(call: ParsedRouterRequest, stateToken: Token): boolean {
    const data = stateToken.data ?? {};
    const hash = data.stateNonceHash;
    if (isNil(hash)) {
      return (
        resolveStateBindingMode(ConfigController.getInstance().config) !== 'required'
      );
    }
    return verifyStateNonce(hash, call.request.cookies?.[OAUTH_STATE_COOKIE]);
  }

  private fallbackRedirect(data: Record<string, unknown> | undefined) {
    try {
      return AuthUtils.validateRedirectUri(data?.customRedirectUri as string);
    } catch {
      return undefined;
    }
  }

  async authorize(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const params = call.request.params;
    const stateToken = await validateStateToken(params.state);
    const data: Record<string, any> = stateToken.data ?? {};
    const connection = await this.requireConnection(params.connection);
    // the state belongs to the connection it was issued for
    if (data.connection !== String(connection._id)) {
      throw new ModuleError(errors.OAUTH_STATE_INVALID);
    }
    if (!this.stateBindingValid(call, stateToken)) {
      return redirectOnRegistrationNotAllowed(
        new ModuleError(errors.OAUTH_STATE_INVALID),
        this.fallbackRedirect(data),
      );
    }
    // single use: spent before anything is requested from the issuer
    await Token.getInstance().deleteOne({ _id: stateToken._id });
    const fallback = this.fallbackRedirect(data);

    let realmCtx: RealmContext | null;
    try {
      realmCtx = await this.resolveStateRealm(data, connection);
    } catch (err) {
      return redirectOnRegistrationNotAllowed(err, fallback);
    }

    const discovery = await discoveryFor(connection, this.oidc);
    if (!issuerParamValid(params.iss, discovery.issuer, discovery)) {
      throw new ModuleError(errors.OAUTH_ISSUER_MISMATCH);
    }
    if (params.error) {
      throw new ModuleError(errors.OAUTH_PROVIDER_AUTH_FAILED, String(params.error));
    }
    if (typeof params.code !== 'string' || params.code === '') {
      throw new ModuleError(errors.OAUTH_PROVIDER_AUTH_FAILED, 'no authorization code');
    }

    const tokens = await this.oidc.exchangeCode(discovery, {
      clientId: connection.clientId,
      clientSecret: connection.clientSecret ?? '',
      code: params.code,
      redirectUri: data.redirectUri,
      codeVerifier: data.codeVerifier,
    });
    let claims;
    try {
      claims = await verifyIdToken(tokens.idToken, {
        keys: this.oidc.keyResolver(discovery.jwks_uri),
        issuer: discovery.issuer,
        clientId: connection.clientId,
        nonce: data.nonce,
        algorithms: allowedIdTokenAlgs(discovery.id_token_signing_alg_values_supported),
      });
    } catch (e) {
      if (e instanceof ModuleError) throw e;
      throw new ModuleError(errors.OAUTH_PROVIDER_AUTH_FAILED, (e as Error).message);
    }
    const needsEmail = typeof claims.email !== 'string' || claims.email === '';
    const userinfo =
      needsEmail && tokens.accessToken && connection.scopes.includes('email')
        ? await this.oidc.fetchUserinfo(discovery, tokens.accessToken)
        : null;
    const identity = remoteIdentityFrom(claims, userinfo);

    try {
      const user = await this.resolveUser(connection, identity, {
        realmCtx,
        mode: resolveOAuthMode(data.mode),
        invitationToken: data.invitationToken,
        anonymousUserId: data.anonymousUserId,
      });
      return await TokenProvider.getInstance().provideUserTokens(
        {
          authMethod: 'oauth',
          user,
          clientId: data.clientId,
          config: ConfigController.getInstance().config,
          realm: realmIdOf(realmCtx),
        },
        fallback,
      );
    } catch (err) {
      return redirectOnRegistrationNotAllowed(err, fallback);
    }
  }

  /** Maps the remote identity to a local user (see decideUserResolution). */
  async resolveUser(
    connection: OAuthConnection,
    identity: RemoteIdentity,
    context: {
      realmCtx: RealmContext | null;
      mode: OAuthMode;
      invitationToken?: string;
      anonymousUserId?: string;
    },
  ): Promise<User> {
    const { realmCtx } = context;
    const key = connectionStrategyKey(connection._id);
    const entry = realmCtx
      ? realmConnectionEntry(realmCtx.effective.strategies, connection._id)
      : null;

    const identityRealm = this.identityRealm(realmCtx);
    const existing = await ExternalIdentity.getInstance().findOne({
      connection: connection._id,
      issuer: connection.issuerUrl,
      sub: identity.sub,
      ...(identityMode() === 'isolated' ? { realm: identityRealm } : {}),
    });
    if (existing) {
      const linked = await User.getInstance().findOne({ _id: existing.user });
      if (linked) {
        const principal = await admitPrincipal(realmCtx, linked, key);
        if (!principal) await this.denyOtherRealmUser(realmCtx, linked);
        if (!linked.active) throw new ModuleError(authErrors.USER_BLOCKED);
        await this.touchIdentity(existing, identity);
        return linked;
      }
      // the user is gone: the identity is a leftover
      await ExternalIdentity.getInstance().deleteOne({ _id: existing._id });
    }

    let holder: User | null = null;
    if (identity.email) {
      holder =
        (await resolveSignInPrincipal(realmCtx, { email: identity.email }, key))?.user ??
        null;
      if (!holder && (realmCtx || realmsEnabled()) && identityMode() === 'shared') {
        const otherRealmUser = await User.getInstance().findOne({
          email: identity.email,
        });
        if (otherRealmUser) await this.denyOtherRealmUser(realmCtx, otherRealmUser);
      }
    }
    const decision = decideUserResolution({
      identityExists: false,
      email: identity.email,
      emailVerified: identity.emailVerified,
      trustEmail: connection.trustEmail === true,
      accountLinking: effectiveAccountLinking(connection, entry),
      emailHolder: holder
        ? { active: holder.active, isVerified: holder.isVerified === true }
        : null,
    });
    if (decision.action === 'reject') {
      throw new ModuleError(
        decision.error === 'USER_BLOCKED'
          ? authErrors.USER_BLOCKED
          : errors[decision.error],
      );
    }
    if (decision.action === 'link') {
      const other = await ExternalIdentity.getInstance().findOne({
        connection: connection._id,
        user: holder!._id,
        sub: { $ne: identity.sub },
      });
      if (other) throw new ModuleError(errors.OAUTH_ACCOUNT_ALREADY_LINKED);
      await this.createIdentity(connection, identity, holder!._id, identityRealm);
      return holder!;
    }
    if (decision.action !== 'register') {
      throw new ModuleError(errors.AUTH_OPERATION_FAILED);
    }

    let anonymousUser: User | null = null;
    if (context.anonymousUserId) {
      anonymousUser = await User.getInstance().findOne({
        _id: context.anonymousUserId,
        isAnonymous: true,
      });
      if (!anonymousUser) throw new ModuleError(errors.ANONYMOUS_USER_NOT_FOUND);
    }
    // an anonymous user keeps its id through the upgrade, so its identity can be created
    // first and undone if the upgrade fails, instead of leaving it half converted
    let anonymousIdentity: ExternalIdentity | null = null;
    if (anonymousUser) {
      anonymousIdentity = await this.createIdentity(
        connection,
        identity,
        anonymousUser._id,
        identityRealm,
      );
    }
    let user: User;
    try {
      user = await registerOAuthUser(this.grpcSdk, {
        mode: context.mode,
        invitationToken: context.invitationToken,
        anonymousUser,
        realmCtx,
        email: decision.storeEmail ? identity.email : undefined,
        userFields: {},
        isVerified: decision.isVerified,
      });
    } catch (err) {
      if (anonymousIdentity) {
        await ExternalIdentity.getInstance()
          .deleteOne({ _id: anonymousIdentity._id })
          .catch(e => ConduitGrpcSdk.Logger.error(e as Error));
      }
      throw err;
    }
    if (anonymousIdentity) return user;
    try {
      await this.createIdentity(connection, identity, user._id, identityRealm);
    } catch (err) {
      await rollbackRegisteredUser(this.grpcSdk, user);
      throw err;
    }
    return user;
  }

  /**
   * Isolated mode gives every realm its own account for a remote subject, so identities are
   * scoped to the realm they were established at; elsewhere they are global.
   */
  private identityRealm(realmCtx: RealmContext | null): string | null {
    return identityMode() === 'isolated' ? realmIdOf(realmCtx) : null;
  }

  /** A user of another realm holds the identity: offer linking or refuse. */
  private async denyOtherRealmUser(
    realmCtx: RealmContext | null,
    holder: User,
  ): Promise<never> {
    throw new ModuleError(
      (await accountLinkOffered(realmCtx, holder))
        ? errors.ACCOUNT_LINK_AVAILABLE
        : errors.REALM_ACCESS_DENIED,
    );
  }

  private createIdentity(
    connection: OAuthConnection,
    identity: RemoteIdentity,
    userId: string,
    realm: string | null,
  ) {
    return ExternalIdentity.getInstance().create({
      connection: connection._id,
      issuer: connection.issuerUrl,
      sub: identity.sub,
      user: userId,
      ...(realm ? { realm } : {}),
      ...(identity.email ? { email: identity.email } : {}),
      data: identityData(identity),
      linkedAt: new Date(),
    });
  }

  /** Keeps the remote email and profile of a linked identity current. */
  private async touchIdentity(existing: ExternalIdentity, identity: RemoteIdentity) {
    await ExternalIdentity.getInstance()
      .findByIdAndUpdate(existing._id, {
        ...(identity.email ? { email: identity.email } : {}),
        data: identityData(identity),
      })
      .catch(e => ConduitGrpcSdk.Logger.error(e as Error));
  }
}
