import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
  isGrpcStatusError,
  ModuleErrorDefinition,
  parseErrorPayload,
  ParsedRouterRequest,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import { isNil, merge } from 'lodash-es';
import { Token, User } from '../../models/index.js';
import axios from 'axios';
import {
  AuthParams,
  ConnectionParams,
  OAuth2Settings,
  OAuthRequest,
  Payload,
  RedirectOptions,
} from './interfaces/index.js';
import { TokenProvider } from '../tokenProvider.js';

import { v4 as uuid } from 'uuid';
import { TeamsHandler } from '../team.js';
import {
  assertOAuthRegistrationAllowed,
  OAUTH_INIT_ROUTE_ERRORS,
  OAUTH_MODE_PARAM,
  OAUTH_ROUTE_ERRORS,
  redirectOnRegistrationNotAllowed,
  resolveOAuthMode,
  type OAuthMode,
  validateStateToken,
  buildStateCookie,
  codeChallengeFor,
  createStateNonce,
  generateCodeVerifier,
  isBrowserRequest,
  resolveStateBindingMode,
  stateCookiePath,
  OAUTH_STATE_COOKIE,
  shouldBindState,
  verifyStateNonce,
} from './utils/index.js';
import { IAuthenticationStrategy } from '../../interfaces/index.js';
import { TokenType } from '../../constants/index.js';
import {
  ConduitBoolean,
  ConduitJson,
  ConduitString,
  ConfigController,
  authErrors,
  ModuleError,
  RoutingManager,
} from '@conduitplatform/module-tools';
import {
  OAUTH_CALLBACK,
  OAUTH_INIT,
  OAUTH_NATIVE_COMPLETE,
} from '../../constants/index.js';
import { AuthUtils } from '../../utils/index.js';
import { assertEmailAllowed } from '../../utils/emailRestrictions.js';
import { errors } from '../../errors.js';
import { CAPTCHA_ERRORS } from '../utils.js';
import {
  assertAnonymousUserInRealm,
  assertStrategyEnabledForRealm,
  grantHomeMembershipForRegistration,
  homeRealmFields,
  isInviteRequired,
  realmIdOf,
  realmParam,
  resolveInvitationRealm,
  resolveRealmFromSlug,
  resolveSignInPrincipal,
  rollbackUserOnFailure,
} from '../realmRequest.js';
import {
  accountLinkOffered,
  assertIdentifierFreeForUser,
  assertRealmPrincipalFree,
  identifierQuery,
  IdentifierKind,
  IdentifierQuery,
  identityMode,
  RealmContext,
  realmsEnabled,
  RealmOAuthProviderKey,
  resolveRealmById,
} from '../../utils/realm.js';
import { anyRealmEnables } from '../../utils/strategyRealms.js';
import {
  assertDiscoveryAllowed,
  DISCOVERY_RESPONSE_FIELDS,
  discoverWithOAuth,
  discoveryRedirectUrl,
} from '../realmDiscovery.js';
import {
  hasCompleteOAuthCredentials,
  isGlobalOAuthAvailable,
  OAuthSettingsCache,
  pickCallbackRedirect,
  settingsForRealm,
  stateRealmRef,
} from './utils/oauthSettings.logic.js';

/**
 * Base of the OAuth2 providers.
 *
 * Realms override the credentials (`clientId`, `clientSecret`, `redirect_uri`,
 * `accountLinking`) per provider, nothing else: the static provider parameters and, for
 * Microsoft, the `tenantId` baked into the endpoint URLs are
 * global per handler and shared by every realm.
 */
export abstract class OAuth2<
  T,
  S extends OAuth2Settings,
> implements IAuthenticationStrategy {
  grpcSdk: ConduitGrpcSdk;
  initialized: boolean = false;
  mapScopes: { [key: string]: string };
  defaultScopes: string[];
  protected settings: S;
  protected readonly providerName: string;
  private readonly realmSettings = new OAuthSettingsCache<S>();

  protected constructor(grpcSdk: ConduitGrpcSdk, providerName: string, settings: S) {
    this.providerName = providerName;
    this.grpcSdk = grpcSdk;
    this.settings = settings;
    this.settings.provider = providerName;
  }

  async validate(): Promise<boolean> {
    const authConfig = ConfigController.getInstance().config;
    if (isGlobalOAuthAvailable(this.providerName, authConfig[this.providerName])) {
      ConduitGrpcSdk.Logger.log(`${this.providerName} authentication is available`);
      return (this.initialized = true);
    }
    // not available globally: still initialised when a realm enables it, the request
    // paths check the credentials of the realm they resolve
    if (await anyRealmEnables(`oauth.${this.providerName}`)) {
      ConduitGrpcSdk.Logger.log(
        `${this.providerName} authentication is available for realms`,
      );
      return (this.initialized = true);
    }
    ConduitGrpcSdk.Logger.log(`${this.providerName} authentication not available`);
    return (this.initialized = false);
  }

  /**
   * The OAuth settings a request runs with: the handler's own (global) settings, or for
   * a realm the same provider parameters with the realm's effective credentials
   * (`clientId`, `clientSecret`, `redirect_uri` -> `finalRedirect`, `accountLinking`).
   * Cached per realm and credential version; see `invalidateOAuthSettingsCache`.
   */
  protected getSettingsFor(ctx: RealmContext | null): S {
    return settingsForRealm({
      globalSettings: this.settings,
      realm: ctx
        ? {
            id: String(ctx.team._id),
            effective:
              ctx.effective.strategies.oauth[this.providerName as RealmOAuthProviderKey],
          }
        : null,
      cache: this.realmSettings,
      build: effective => this.buildRealmSettings(effective),
      // fail closed: a realm without an entry for this provider must never fall back to
      // the global credentials
      missing: () => new ModuleError(errors.STRATEGY_NOT_AVAILABLE_FOR_REALM),
    });
  }

  /** The global settings (static provider params) with realm credentials. */
  protected buildRealmSettings(effective: {
    clientId: string;
    clientSecret: string;
    redirect_uri: string;
    accountLinking: boolean;
  }): S {
    const settings: S = Object.assign(
      Object.create(Object.getPrototypeOf(this.settings)),
      this.settings,
    );
    settings.clientId = effective.clientId;
    settings.clientSecret = effective.clientSecret;
    settings.finalRedirect = effective.redirect_uri;
    settings.accountLinking = effective.accountLinking;
    return settings;
  }

  protected resolveOAuthClientId(
    _call: ParsedRouterRequest,
    realmCtx: RealmContext | null = null,
  ): string {
    void _call;
    return this.getSettingsFor(realmCtx).clientId;
  }

  protected getOAuthStateExtras(_call: ParsedRouterRequest): Record<string, unknown> {
    void _call;
    return {};
  }

  /**
   * Resolves the realm a request names and checks that it enables this provider. No
   * slug means global.
   */
  protected async resolveRealmContext(slug: unknown): Promise<RealmContext | null> {
    return this.checkRealmContext(await resolveRealmFromSlug(slug));
  }

  /**
   * Resolves the realm a state token was created for (callback). By team id when the
   * token has one, so a slug rename mid-flow does not break the flow; tokens created
   * before the id was stored fall back to the slug.
   */
  protected async resolveStateRealm(
    data: Record<string, unknown> | null | undefined,
  ): Promise<RealmContext | null> {
    const ref = stateRealmRef(data);
    if (!ref) return this.checkRealmContext(null);
    if ('slug' in ref) return this.resolveRealmContext(ref.slug);
    if (!realmsEnabled()) throw new ModuleError(errors.REALMS_DISABLED);
    return this.checkRealmContext(await resolveRealmById(ref.id));
  }

  /** Checks that the realm (or global, for null) can run this provider. */
  protected checkRealmContext(realmCtx: RealmContext | null): RealmContext | null {
    assertStrategyEnabledForRealm(realmCtx, `oauth.${this.providerName}`);
    if (realmCtx) {
      // enabled by the realm, but neither the realm nor the global config can sign in
      const effective =
        realmCtx.effective.strategies.oauth[this.providerName as RealmOAuthProviderKey];
      if (!hasCompleteOAuthCredentials(this.providerName, effective)) {
        throw new ModuleError(errors.STRATEGY_NOT_AVAILABLE_FOR_REALM);
      }
    } else if (
      !isGlobalOAuthAvailable(
        this.providerName,
        ConfigController.getInstance().config[this.providerName],
      )
    ) {
      // the routes exist because a realm enables the provider: global calls are refused
      throw new ModuleError(errors.STRATEGY_DISABLED);
    }
    return realmCtx;
  }

  /**
   * Where a callback that fails on realm resolution sends the browser: the validated
   * `customRedirectUri` of the flow, else the realm's own `redirect_uri` (the realm is
   * looked up without validating the provider), else the global `finalRedirect`.
   */
  protected async callbackFallbackRedirect(
    data: Record<string, unknown> | null | undefined,
  ): Promise<string | undefined> {
    let custom: string | undefined;
    try {
      custom = AuthUtils.validateRedirectUri(data?.customRedirectUri as string);
    } catch {
      custom = undefined;
    }
    let realmRedirect: string | undefined;
    const ref = stateRealmRef(data);
    if (ref) {
      try {
        const ctx =
          'slug' in ref
            ? await resolveRealmFromSlug(ref.slug)
            : realmsEnabled()
              ? await resolveRealmById(ref.id)
              : null;
        realmRedirect =
          ctx?.effective.strategies.oauth[this.providerName as RealmOAuthProviderKey]
            ?.redirect_uri;
      } catch {
        realmRedirect = undefined;
      }
    }
    return pickCallbackRedirect([custom, realmRedirect, this.settings.finalRedirect]);
  }

  /**
   * A realm failure at the callback: the state token is spent and the error is sent to
   * the app as a `conduitCode` redirect when it is one the redirect flow reports
   * (STRATEGY_NOT_AVAILABLE_FOR_REALM, REALM_ACCESS_DENIED...), otherwise it is thrown.
   */
  protected async failCallback(
    err: unknown,
    stateToken: Token,
  ): Promise<{ redirect: string }> {
    await Token.getInstance()
      .deleteOne(stateToken)
      .catch(() => undefined);
    return redirectOnRegistrationNotAllowed(
      err,
      await this.callbackFallbackRedirect(stateToken.data),
    );
  }

  async initNative(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const scopes = call.request.params?.scopes ?? this.defaultScopes;
    const { anonymousUser } = call.request.context;
    const discover = this.discoveryRequested(call);
    const realmCtx = await this.resolveRealmContext(call.request.params?.realm);
    const settings = this.getSettingsFor(realmCtx);
    const conduitUrl = (await this.grpcSdk.config.get('router')).hostUrl;

    // returns part of regular redirect options for native usage
    const queryOptions: Partial<RedirectOptions> = {
      client_id: this.resolveOAuthClientId(call, realmCtx),
      redirect_uri: conduitUrl + settings.callbackUrl,
      scope: this.constructScopes(scopes),
    };
    const stateToken = await Token.getInstance()
      .create({
        tokenType: TokenType.STATE_TOKEN,
        token: uuid(),
        data: {
          invitationToken: call.request.params?.invitationToken,
          clientId: call.request.context.clientId,
          scope: queryOptions.scope,
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
          customRedirectUri: call.request.params.redirectUri,
          anonymousUserId: anonymousUser?._id,
          // native flows complete in the app and are not bound to a browser cookie
          native: true,
          mode: resolveOAuthMode(call.request.params?.mode),
          ...(realmCtx
            ? { realm: realmCtx.team.realm!.slug, realmId: realmIdOf(realmCtx) }
            : {}),
          ...(discover ? { discover: true } : {}),
          ...this.getOAuthStateExtras(call),
        },
      })
      .catch(ModuleError.rethrow(errors.AUTH_OPERATION_FAILED));
    queryOptions['state'] = stateToken.token;

    return queryOptions;
  }

  nativeAuthorize(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    throw new ModuleError(errors.OAUTH_NATIVE_NOT_SUPPORTED);
  }

  /**
   * A failure of a request to the identity provider: typed errors pass through, anything
   * else (axios, parsing) becomes OAUTH_PROVIDER_REQUEST_FAILED with the cause logged,
   * never sent to the client.
   */
  protected providerRequestFailed(err: unknown): never {
    if (isGrpcStatusError(err)) throw err;
    ConduitGrpcSdk.Logger.error(
      JSON.stringify((err as { response?: { data?: unknown } })?.response?.data ?? null),
    );
    throw new ModuleError(
      errors.OAUTH_PROVIDER_REQUEST_FAILED,
      parseErrorPayload(err).message,
    );
  }

  async redirect(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const scopes = call.request.params?.scopes ?? this.defaultScopes;
    const { anonymousUser } = call.request.context;
    const discover = this.discoveryRequested(call);
    const realmCtx = await this.resolveRealmContext(call.request.params?.realm);
    const settings = this.getSettingsFor(realmCtx);
    const conduitUrl = (await this.grpcSdk.config.get('router')).hostUrl;
    // a PKCE verifier per flow, kept in the state token
    let codeVerifier: string | undefined;
    let codeChallenge: string | undefined;
    if (!isNil(settings.codeChallengeMethod)) {
      codeVerifier = generateCodeVerifier();
      codeChallenge = codeChallengeFor(codeVerifier);
    }
    const queryOptions: RedirectOptions = {
      client_id: this.resolveOAuthClientId(call, realmCtx),
      redirect_uri: conduitUrl + settings.callbackUrl,
      response_type: settings.responseType,
      response_mode: settings.responseMode,
      scope: this.constructScopes(scopes),
      ...(codeChallenge !== undefined && { code_challenge: codeChallenge }),
      ...(settings.codeChallengeMethod !== undefined && {
        code_challenge_method: settings.codeChallengeMethod,
      }),
    };
    const baseUrl = settings.authorizeUrl.endsWith('?')
      ? settings.authorizeUrl.slice(0, -1)
      : settings.authorizeUrl;
    // ties the callback to the browser that started the flow
    const stateBinding = shouldBindState(ConfigController.getInstance().config, {
      browser: isBrowserRequest(call.request.headers),
    })
      ? createStateNonce()
      : undefined;
    const stateToken = await Token.getInstance()
      .create({
        tokenType: TokenType.STATE_TOKEN,
        token: uuid(),
        data: {
          invitationToken: call.request.params?.invitationToken,
          clientId: call.request.context.clientId,
          scope: queryOptions.scope,
          codeChallenge: codeChallenge,
          ...(codeVerifier ? { codeVerifier } : {}),
          ...(stateBinding ? { stateNonceHash: stateBinding.hash } : {}),
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
          customRedirectUri: call.request.params.redirectUri,
          anonymousUserId: anonymousUser?._id,
          mode: resolveOAuthMode(call.request.params?.mode),
          ...(realmCtx
            ? { realm: realmCtx.team.realm!.slug, realmId: realmIdOf(realmCtx) }
            : {}),
          ...(discover ? { discover: true } : {}),
          ...this.getOAuthStateExtras(call),
        },
      })
      .catch(ModuleError.rethrow(errors.AUTH_OPERATION_FAILED));
    queryOptions['state'] = stateToken.token;

    const keys = Object.keys(queryOptions) as [keyof RedirectOptions];
    const queryString = keys
      .filter(k => !isNil(queryOptions[k]))
      .map(k => `${k}=${encodeURIComponent(String(queryOptions[k]))}`)
      .join('&');
    const url = baseUrl + '?' + queryString;
    if (!stateBinding) return url;
    return {
      result: url,
      setCookies: [
        buildStateCookie(
          stateBinding.nonce,
          settings.responseMode === 'form_post',
          stateCookiePath(conduitUrl),
        ),
      ],
    };
  }

  /**
   * Checks that the callback comes from the browser that started the flow: the state token
   * carries the hash of a nonce that the browser holds in a cookie. Native flows are not
   * bound. A state created without a nonce is accepted unless the binding is `required`
   * (in `auto` mode the init only binds browser requests). The state token is left in
   * place on a mismatch.
   */
  protected assertStateBinding(call: ParsedRouterRequest, stateToken: Token): void {
    const data = stateToken.data ?? {};
    if (data.native === true) return;
    const hash = data.stateNonceHash;
    if (isNil(hash)) {
      if (resolveStateBindingMode(ConfigController.getInstance().config) === 'required') {
        throw new ModuleError(errors.OAUTH_STATE_INVALID);
      }
      return;
    }
    const cookie = call.request.cookies?.[OAUTH_STATE_COOKIE];
    if (!verifyStateNonce(hash, cookie)) {
      throw new ModuleError(errors.OAUTH_STATE_INVALID);
    }
  }

  /**
   * The binding check of a callback. A failure is sent back to the app's redirect as a
   * `conduitCode` redirect like the other callback errors, and thrown when the flow has
   * no redirect to go back to. Returns the redirect to answer with, if any.
   */
  protected async checkStateBinding(
    call: ParsedRouterRequest,
    stateToken: Token,
  ): Promise<{ redirect: string } | undefined> {
    try {
      this.assertStateBinding(call, stateToken);
      return undefined;
    } catch (err) {
      return redirectOnRegistrationNotAllowed(
        err,
        await this.callbackFallbackRedirect(stateToken.data),
      );
    }
  }

  async authorize(call: ParsedRouterRequest) {
    const params = call.request.params;
    const stateToken = await validateStateToken(params.state);
    const bindingFailure = await this.checkStateBinding(call, stateToken);
    if (bindingFailure) return bindingFailure;
    // the realm the flow was started for, re-validated at the callback
    let realmCtx: RealmContext | null;
    try {
      realmCtx = await this.resolveStateRealm(stateToken.data);
    } catch (err) {
      return this.failCallback(err, stateToken);
    }
    const settings = this.getSettingsFor(realmCtx);
    const conduitUrl = (await this.grpcSdk.config.get('router')).hostUrl;
    const config = ConfigController.getInstance().config;
    const myParams: AuthParams = {
      client_id: settings.clientId,
      client_secret: settings.clientSecret,
      code: params.code,
      redirect_uri: `${conduitUrl}/hook/authentication/${settings.providerName}`,
    };

    if (settings.hasOwnProperty('grantType')) {
      myParams['grant_type'] = settings.grantType;
    }
    if (!isNil(settings.codeChallengeMethod)) {
      myParams['code_verifier'] = stateToken.data.codeVerifier;
    }

    const providerOptions = this.makeRequest(myParams, settings);
    const providerResponse: { data: { access_token: string } } = await axios(
      providerOptions,
    ).catch(err => this.providerRequestFailed(err));
    const access_token = providerResponse.data.access_token;

    const clientId = stateToken.data.clientId;
    const scope = stateToken.data.scope;
    const payload = await this.connectWithProvider({
      accessToken: access_token,
      clientId,
      scope: scope,
      providerClientId: settings.clientId,
    }).catch(err => this.providerRequestFailed(err));

    await Token.getInstance().deleteOne(stateToken);
    const redirectUri =
      AuthUtils.validateRedirectUri(stateToken.data.customRedirectUri) ??
      settings.finalRedirect;
    if (stateToken.data.discover === true) {
      return this.discoveryRedirect(payload, redirectUri, clientId);
    }
    try {
      const user = await this.createOrUpdateUser(
        payload,
        stateToken.data.invitationToken,
        stateToken.data.anonymousUserId,
        resolveOAuthMode(stateToken.data.mode),
        realmCtx,
      );
      return await TokenProvider.getInstance().provideUserTokens(
        {
          user,
          clientId,
          config,
          realm: realmIdOf(realmCtx),
        },
        redirectUri,
      );
    } catch (err) {
      return redirectOnRegistrationNotAllowed(err, redirectUri);
    }
  }

  async authenticate(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    ConduitGrpcSdk.Metrics?.increment('login_requests_total');
    const realmCtx = await this.resolveRealmContext(call.request.params?.realm);
    const settings = this.getSettingsFor(realmCtx);
    const scopes = this.constructScopes(
      call.request.params?.scopes ?? this.defaultScopes,
    );
    const payload = await this.connectWithProvider({
      accessToken: call.request.params['access_token'],
      clientId: settings.clientId,
      scope: scopes,
      providerClientId: settings.clientId,
      providerClientSecret: settings.clientSecret,
      native: true,
      idToken: call.request.params['id_token'],
    }).catch(err => this.providerRequestFailed(err));
    const user = await this.createOrUpdateUser(
      payload,
      call.request.params.invitationToken,
      call.request.context.anonymousUser?._id,
      resolveOAuthMode(call.request.params?.mode),
      realmCtx,
    );
    const config = ConfigController.getInstance().config;
    return TokenProvider.getInstance().provideUserTokens({
      user,
      clientId: call.request.context.clientId,
      config,
      realm: realmIdOf(realmCtx),
    });
  }

  async createOrUpdateUser(
    payload: Payload<T>,
    invitationToken?: string,
    anonymousUserId?: string,
    mode: OAuthMode = 'both',
    realmCtx: RealmContext | null = null,
  ): Promise<User> {
    let user: User | null = null;
    // whether the account was found by the provider's own id (a returning sign-in) or only
    // by an email the provider attested (a link into an existing account)
    let matchedByEmail = false;
    const providerKey = `oauth.${this.providerName}`;
    const hasProviderId = !isNil(payload.id) && (payload.id as unknown) !== '';
    const hasEmail = typeof payload.email === 'string' && payload.email !== '';
    if (!hasProviderId && !hasEmail) {
      throw new ModuleError(errors.OAUTH_PROFILE_INCOMPLETE);
    }
    if (hasProviderId) {
      user =
        (
          await resolveSignInPrincipal(
            realmCtx,
            { [this.providerName + '.id']: payload.id },
            providerKey,
          )
        )?.user ?? null;
      // isolated mode: the request realm gets its own account
      if (isNil(user) && (realmCtx || realmsEnabled()) && identityMode() === 'shared') {
        // provider identities are unique across realms: the id belongs to a user of
        // another one, which the realm may take in as a guest when it accepts linked accounts
        const otherRealmUser = await User.getInstance().findOne({
          [this.providerName + '.id']: payload.id,
        });
        if (otherRealmUser) {
          throw new ModuleError(
            (await accountLinkOffered(realmCtx, otherRealmUser))
              ? errors.ACCOUNT_LINK_AVAILABLE
              : errors.REALM_ACCESS_DENIED,
          );
        }
      }
    }
    if (isNil(user) && hasEmail) {
      // the provider attests the email (see the providers): the realm's own account, or its
      // linked guest with direct sign-in
      user =
        (await resolveSignInPrincipal(realmCtx, { email: payload.email }, providerKey))
          ?.user ?? null;
      matchedByEmail = !isNil(user);
      // isolated mode: the address may belong to another realm's account, so the request
      // realm gets its own account (the lookup above already missed)
      if (isNil(user) && (realmCtx || realmsEnabled()) && identityMode() === 'shared') {
        // email is unique across realms: the address belongs to a user of another one, which
        // the realm may take in as a guest when it accepts linked accounts
        const otherRealmUser = await User.getInstance().findOne({
          email: payload.email,
        });
        if (otherRealmUser) {
          throw new ModuleError(
            (await accountLinkOffered(realmCtx, otherRealmUser))
              ? errors.ACCOUNT_LINK_AVAILABLE
              : errors.REALM_ACCESS_DENIED,
          );
        }
      }
    }

    let anonymousUser;
    if (anonymousUserId) {
      anonymousUser = await User.getInstance().findOne({
        _id: anonymousUserId,
        isAnonymous: true,
      });
      if (!anonymousUser) throw new ModuleError(errors.ANONYMOUS_USER_NOT_FOUND);
    }

    if (!isNil(user)) {
      if (!user!.active) throw new ModuleError(authErrors.USER_BLOCKED);
      if (matchedByEmail) {
        const accountLinking = realmCtx
          ? (realmCtx.effective.strategies.oauth[
              this.providerName as RealmOAuthProviderKey
            ]?.accountLinking ?? this.settings.accountLinking)
          : this.settings.accountLinking;
        if (!accountLinking) {
          throw new ModuleError(errors.OAUTH_ACCOUNT_LINKING_DISABLED);
        }
        // only an account whose email was verified can take in a provider account
        if (user!.isVerified !== true) {
          throw new ModuleError(errors.OAUTH_LINK_UNVERIFIED_ACCOUNT);
        }
        // an account linked to one provider account does not switch to another
        // @ts-ignore
        const linkedId = user[this.providerName]?.id;
        if (
          hasProviderId &&
          !isNil(linkedId) &&
          linkedId !== '' &&
          String(linkedId) !== String(payload.id)
        ) {
          throw new ModuleError(errors.OAUTH_ACCOUNT_ALREADY_LINKED);
        }
        // the provider account may be linked only once per scope: the user's home realm and
        // each realm it is a guest of (the user's own id does not count)
        if (hasProviderId) {
          await assertIdentifierFreeForUser(
            user!,
            identifierQuery(
              `oauth.${this.providerName}` as IdentifierKind,
              String(payload.id),
            ),
            'This provider account is already linked to another account',
          );
        }
      }

      // @ts-ignore
      if (!user[this.providerName]) {
        // @ts-ignore
        user[this.providerName] = {};
      }
      // @ts-ignore
      user[this.providerName] = merge(user[this.providerName], payload);
      user = await User.getInstance().findByIdAndUpdate(user._id, user);
    } else {
      assertOAuthRegistrationAllowed(mode, invitationToken);
      if (payload.email) {
        assertEmailAllowed(payload.email);
      }
      if (realmCtx) {
        // a linked guest of the realm holding the email or the provider id is a principal
        // there too, even when direct sign-in is off. Only identifiers the payload carries.
        const identifiers: IdentifierQuery[] = [];
        if (payload.email) identifiers.push(identifierQuery('email', payload.email));
        if (!isNil(payload.id) && payload.id !== '') {
          identifiers.push(
            identifierQuery(
              `oauth.${this.providerName}` as IdentifierKind,
              String(payload.id),
            ),
          );
        }
        await assertRealmPrincipalFree(realmIdOf(realmCtx), identifiers, {
          conflict: 'USER_EXISTS',
        });
      }
      if (anonymousUser) {
        assertAnonymousUserInRealm(anonymousUser, realmCtx);
        return (await User.getInstance().findByIdAndUpdate(anonymousUser._id, {
          email: payload.email,
          [this.providerName]: payload,
          isVerified: hasEmail,
          isAnonymous: false,
        })) as User;
      }
      const teams = ConfigController.getInstance().config.teams;
      if (
        isInviteRequired(realmCtx?.effective.registration, teams) &&
        isNil(invitationToken)
      ) {
        throw new ModuleError(errors.INVITATION_REQUIRED);
      }
      if ((teams.enabled || realmCtx) && invitationToken) {
        const valid = await TeamsHandler.getInstance().inviteValidation(
          invitationToken,
          payload.email,
        );
        if (!valid) {
          throw new ModuleError(errors.INVALID_INVITATION);
        }
        // an invitation into a realm must agree with the realm being registered at
        await resolveInvitationRealm(realmCtx, invitationToken);
      }
      user = await User.getInstance().create({
        email: payload.email,
        [this.providerName]: payload,
        isVerified: hasEmail,
        ...homeRealmFields(realmCtx),
      });
      if (realmCtx) {
        // an invitation into the realm creates the team relation itself, otherwise the
        // user becomes a plain member of the realm team
        const createdUser = user;
        await rollbackUserOnFailure(this.grpcSdk, createdUser, () =>
          grantHomeMembershipForRegistration(
            this.grpcSdk,
            createdUser,
            realmCtx,
            invitationToken,
          ),
        );
      }
      if (invitationToken) {
        await TeamsHandler.getInstance()
          .addUserToTeam(user, invitationToken)
          .catch(err => {
            ConduitGrpcSdk.Logger.error(err);
          });
      } else if (!realmCtx) {
        await TeamsHandler.getInstance()
          .addUserToDefault(user)
          .catch(err => {
            ConduitGrpcSdk.Logger.error(err);
          });
      }
    }
    return user!;
  }

  /**
   * Whether the init call asks for a discovery login (`discover=true`), checked against the
   * realm and invitation params of the same call. Discovery runs on the global provider only.
   */
  protected discoveryRequested(call: ParsedRouterRequest): boolean {
    const params = call.request.params ?? {};
    const discover = params.discover === true;
    assertDiscoveryAllowed({
      discover,
      realm: params.realm,
      invitationToken: params.invitationToken,
    });
    return discover;
  }

  /**
   * The answer of an OAuth discovery login as a redirect to the flow's redirect URI, with the
   * realms and the proof token in the fragment (see discoveryRedirectUrl). The proof is bound to
   * `clientId`, the client that started the flow. An email-only match follows the provider's
   * account linking setting (see discoverWithOAuth).
   */
  protected async discoveryRedirect(
    payload: { id?: unknown; email?: unknown },
    redirectUri: string | undefined,
    clientId: string,
  ): Promise<{ redirect: string }> {
    if (!redirectUri) {
      throw new ModuleError(errors.OAUTH_DISCOVERY_REDIRECT_MISSING);
    }
    const answer = await discoverWithOAuth(this.providerName, payload, {
      clientId,
      globalAccountLinking: this.settings.accountLinking,
    });
    return { redirect: discoveryRedirectUrl(redirectUri, answer) };
  }

  declareRoutes(routingManager: RoutingManager) {
    const config = ConfigController.getInstance().config;
    const initRouteMiddleware = ['authMiddleware?', 'checkAnonymousMiddleware'];
    const initRouteErrors = [...this.providerRouteErrors(), ...OAUTH_INIT_ROUTE_ERRORS];
    if (config.captcha.enabled && config.captcha.routes.oAuth2) {
      initRouteMiddleware.unshift('captchaMiddleware');
      initRouteErrors.push(...CAPTCHA_ERRORS);
    }
    routingManager.route(
      {
        path: `/init/${this.providerName}`,
        description: `Begins ${this.capitalizeProvider()} authentication. Optional mode: "both" (default, login and register) or "signIn" (existing users only; invitation tokens still register).`,
        action: ConduitRouteActions.GET,
        queryParams: this.getInitRouteQueryParams(),
        middlewares: initRouteMiddleware,
        errors: initRouteErrors,
        rateLimit: OAUTH_INIT,
      },
      new ConduitRouteReturnDefinition(
        `${this.capitalizeProvider()}InitResponse`,
        'String',
      ),
      this.redirect.bind(this),
    );
    if (this.settings.supportNative) {
      routingManager.route(
        {
          path: `/initNative/${this.providerName}`,
          description: `Begins ${this.capitalizeProvider()} native authentication. Optional mode: "both" (default, login and register) or "signIn" (existing users only; invitation tokens still register).`,
          action: ConduitRouteActions.GET,
          queryParams: this.getInitNativeRouteQueryParams(),
          middlewares: initRouteMiddleware,
          errors: initRouteErrors,
          rateLimit: OAUTH_INIT,
        },
        new ConduitRouteReturnDefinition(
          `${this.capitalizeProvider()}InitNativeResponse`,
          'String',
        ),
        this.initNative.bind(this),
      );
      routingManager.route(
        {
          path: `/native/${this.providerName}`,
          description: `Completes ${this.capitalizeProvider()} native authentication.`,
          action: ConduitRouteActions.POST,
          bodyParams: {
            code: ConduitString.Required,
            id_token: ConduitString.Required,
            state: ConduitString.Required,
            user: ConduitJson.Optional,
          },
          errors: this.callbackRouteErrors(),
          rateLimit: OAUTH_NATIVE_COMPLETE,
        },
        new ConduitRouteReturnDefinition(`${this.capitalizeProvider()}Response`, {
          accessToken: ConduitString.Optional,
          refreshToken: ConduitString.Optional,
          ...DISCOVERY_RESPONSE_FIELDS,
        }),
        this.nativeAuthorize.bind(this),
      );
    }

    if (this.settings.responseMode === 'query') {
      routingManager.route(
        {
          path: `/hook/${this.providerName}`,
          action: ConduitRouteActions.GET,
          description: `Login/register with ${this.capitalizeProvider()} using redirect.`,
          queryParams: {
            code: ConduitString.Required,
            state: ConduitString.Required,
          },
          errors: this.callbackRouteErrors(),
          rateLimit: OAUTH_CALLBACK,
        },
        new ConduitRouteReturnDefinition(`${this.capitalizeProvider()}Response`, {
          accessToken: ConduitString.Optional,
          refreshToken: ConduitString.Optional,
          ...DISCOVERY_RESPONSE_FIELDS,
        }),
        this.authorize.bind(this),
      );
    } else {
      routingManager.route(
        {
          path: `/hook/${this.providerName}`,
          action: ConduitRouteActions.POST,
          description: `Login/register with ${this.capitalizeProvider()} using redirect.`,
          bodyParams: {
            code: ConduitString.Required,
            state: ConduitString.Required,
          },
          errors: this.callbackRouteErrors(),
          rateLimit: OAUTH_CALLBACK,
        },
        new ConduitRouteReturnDefinition(`${this.capitalizeProvider()}Response`, {
          accessToken: ConduitString.Optional,
          refreshToken: ConduitString.Optional,
          ...DISCOVERY_RESPONSE_FIELDS,
        }),
        this.authorize.bind(this),
      );
    }
  }

  /** Errors only this provider can add to its routes. */
  protected providerRouteErrors(): ModuleErrorDefinition[] {
    return [];
  }

  /** The errors declared on the native completion and callback routes of the provider. */
  protected callbackRouteErrors(): ModuleErrorDefinition[] {
    return [...this.providerRouteErrors(), ...OAUTH_ROUTE_ERRORS];
  }

  protected getInitRouteQueryParams() {
    return {
      scopes: [ConduitString.Optional],
      invitationToken: ConduitString.Optional,
      captchaToken: ConduitString.Optional,
      redirectUri: ConduitString.Optional,
      mode: OAUTH_MODE_PARAM,
      realm: realmParam,
      discover: ConduitBoolean.Optional,
    };
  }

  protected getInitNativeRouteQueryParams() {
    return {
      scopes: [ConduitString.Optional],
      invitationToken: ConduitString.Optional,
      captchaToken: ConduitString.Optional,
      mode: OAUTH_MODE_PARAM,
      realm: realmParam,
      discover: ConduitBoolean.Optional,
    };
  }

  makeRequest(data: AuthParams, settings: OAuth2Settings = this.settings): OAuthRequest {
    return {
      method: settings.accessTokenMethod,
      url: settings.tokenUrl,
      params: { ...data },
      headers: {
        Accept: 'application/json',
      },
    };
  }

  abstract connectWithProvider(details: ConnectionParams): Promise<Payload<T>>;

  constructScopes(scopes: string[]): string {
    return scopes.join(',');
  }

  private capitalizeProvider = () => {
    return this.providerName.charAt(0).toUpperCase() + this.providerName.substr(1);
  };
}
