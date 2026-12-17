import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
  Indexable,
  ParsedRouterRequest,
  SMS,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';

import {
  ConduitBoolean,
  ConduitJson,
  ConduitString,
  ConfigController,
  RoutingManager,
  ModuleError,
} from '@conduitplatform/module-tools';
import { isNil } from 'lodash-es';
import { Token, User } from '../models/index.js';
import { AuthUtils } from '../utils/index.js';
import { PHONE_CODE_VERIFY, PHONE_SMS_SEND, TokenType } from '../constants/index.js';
import { IAuthenticationStrategy } from '../interfaces/AuthenticationStrategy.js';
import { TokenProvider } from './tokenProvider.js';
import { v4 as uuid } from 'uuid';
import { TeamsHandler } from './team.js';
import { errors } from '../errors.js';
import {
  ANONYMOUS_CONFIG_ERRORS,
  CAPTCHA_ERRORS,
  LOGIN_ROUTE_ERRORS,
  REALM_RESOLUTION_ERRORS,
  SESSION_AUTH_ERRORS,
} from './utils.js';
import {
  identifierQuery,
  realmPrincipalClash,
  RealmContext,
  uniqueIdentifierQuery,
} from '../utils/realm.js';
import {
  admitPrincipal,
  assertAnonymousUserInRealm,
  assertGlobalStrategyAvailable,
  assertStrategyEnabledForRealm,
  grantHomeMembershipForRegistration,
  homeRealmFields,
  isInviteRequired,
  realmIdOf,
  realmParam,
  resolveInvitationRealm,
  resolveRealmFromCall,
  resolveRealmFromSlug,
  resolveSignInPrincipal,
  rollbackUserOnFailure,
} from './realmRequest.js';
import { anyRealmEnables } from '../utils/strategyRealms.js';
import {
  assertDiscoveryAllowed,
  DISCOVERY_RESPONSE_FIELDS,
  discoverWithPhone,
} from './realmDiscovery.js';

function pendingPhoneTokenQuery(phone: string) {
  return {
    tokenType: {
      $in: [
        TokenType.LOGIN_WITH_PHONE_NUMBER_TOKEN,
        TokenType.REGISTER_WITH_PHONE_NUMBER_TOKEN,
      ],
    },
    'data.phone': phone,
  };
}

export class PhoneHandlers implements IAuthenticationStrategy {
  private sms: SMS;
  private initialized: boolean = false;

  constructor(private readonly grpcSdk: ConduitGrpcSdk) {}

  async validate(): Promise<boolean> {
    const config = ConfigController.getInstance().config;
    const isAvailable = this.grpcSdk.isAvailable('sms');
    // a realm may enable phone on its own: the sms client is needed then as well
    const enabled =
      config.phoneAuthentication.enabled || (await anyRealmEnables('phone'));
    if (enabled && isAvailable) {
      this.sms = this.grpcSdk.sms!;
      ConduitGrpcSdk.Logger.log('Phone authentication is available');
      return (this.initialized = true);
    } else {
      ConduitGrpcSdk.Logger.log('Phone authentication not available');
      return (this.initialized = false);
    }
  }

  async declareRoutes(routingManager: RoutingManager) {
    const config = ConfigController.getInstance().config;
    const captchaConfig = config.captcha;
    routingManager.route(
      {
        path: '/phone',
        action: ConduitRouteActions.POST,
        description: `Endpoint that can be used to authenticate with phone. 
              A message will be returned which indicates that a verification code has been sent.`,
        bodyParams: {
          phone: ConduitString.Required,
          captchaToken: ConduitString.Optional,
          invitationToken: ConduitString.Optional,
          realm: realmParam,
          discover: ConduitBoolean.Optional,
        },
        middlewares:
          captchaConfig.enabled && captchaConfig.routes.login
            ? ['captchaMiddleware']
            : undefined,
        errors: [
          errors.INVITATION_REQUIRED,
          errors.INVALID_INVITATION,
          errors.DISCOVERY_REQUEST_INVALID,
          errors.VERIFICATION_RESEND_THROTTLED,
          errors.VERIFICATION_CODE_SEND_FAILED,
          ...REALM_RESOLUTION_ERRORS,
          ...(captchaConfig.enabled && captchaConfig.routes.login ? CAPTCHA_ERRORS : []),
        ],
        rateLimit: PHONE_SMS_SEND,
      },
      new ConduitRouteReturnDefinition('PhoneAuthenticateResponse', {
        token: ConduitString.Required,
      }),
      this.authenticate.bind(this),
    );
    routingManager.route(
      {
        path: '/phone/verify',
        action: ConduitRouteActions.POST,
        description: `Verifies the token which is used for phone authentication.`,
        bodyParams: {
          code: ConduitString.Required,
          token: ConduitString.Required,
          userData: ConduitJson.Optional,
        },
        middlewares: ['authMiddleware?', 'checkAnonymousMiddleware'],
        errors: [
          errors.PHONE_TOKEN_INVALID,
          errors.CODE_VERIFICATION_FAILED,
          errors.DISCOVERY_REQUEST_INVALID,
          errors.USER_DATA_INVALID,
          errors.INVALID_CREDENTIALS,
          ...LOGIN_ROUTE_ERRORS,
          ...ANONYMOUS_CONFIG_ERRORS,
          ...SESSION_AUTH_ERRORS,
        ],
        rateLimit: PHONE_CODE_VERIFY,
      },
      new ConduitRouteReturnDefinition('VerifyPhoneLoginResponse', {
        accessToken: ConduitString.Optional,
        refreshToken: ConduitString.Optional,
        ...DISCOVERY_RESPONSE_FIELDS,
      }),
      this.phoneLogin.bind(this),
    );
  }

  async phoneLogin(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { token, code, userData } = call.request.params;
    const { anonymousUser, user: existingUser } = call.request.context;
    const config = ConfigController.getInstance().config;

    // only the tokens of a phone login or registration are accepted here
    const existingToken: Token | null = await Token.getInstance().findOne(
      {
        token: token,
        tokenType: {
          $in: [
            TokenType.LOGIN_WITH_PHONE_NUMBER_TOKEN,
            TokenType.REGISTER_WITH_PHONE_NUMBER_TOKEN,
          ],
        },
      },
      { readPreference: 'primary' },
    );
    if (!existingToken) {
      throw new ModuleError(errors.PHONE_TOKEN_INVALID);
    }
    const verified = await AuthUtils.verifyCode(this.grpcSdk, existingToken, code);
    if (!verified) {
      throw new ModuleError(errors.CODE_VERIFICATION_FAILED);
    }

    // a discovery login: the code proves the number, the answer lists its accounts and opens
    // no session (the code token is spent by verifyCode)
    if (existingToken.data?.discover === true) {
      assertDiscoveryAllowed({ discover: true });
      return discoverWithPhone(
        String(existingToken.data.phone),
        String(existingToken.data.clientId ?? ''),
      );
    }

    // the realm the code was requested for, re-validated at verification
    const realmCtx = await resolveRealmFromSlug(existingToken.data.realm);
    if (!realmCtx) assertGlobalStrategyAvailable('phone');
    assertStrategyEnabledForRealm(realmCtx, 'phone');
    const isRegistration =
      existingToken.tokenType === TokenType.REGISTER_WITH_PHONE_NUMBER_TOKEN;
    // a login is for the account the code was sent to; it is admitted again here (a linked
    // guest needs direct sign-in and the strategy at its home realm)
    const loginUser =
      isRegistration || !existingToken.user
        ? null
        : await User.getInstance().findOne({ _id: existingToken.user as string });

    let user: User | null;
    if (isRegistration) {
      // shared mode: a number that belongs to a user of another realm cannot be registered
      // here (isolated mode: only the same home realm is checked). The refusal happens
      // only once the code was proven so that `authenticate` does not reveal which numbers
      // exist. A linked guest of the realm holding the number refuses the same way.
      const phoneOwner = await User.getInstance().findOne(
        uniqueIdentifierQuery(
          { phoneNumber: existingToken.data.phone },
          realmIdOf(realmCtx),
        ),
      );
      const guestHolder = await realmPrincipalClash(realmIdOf(realmCtx), [
        identifierQuery('phoneNumber', existingToken.data.phone),
      ]);
      if (phoneOwner || guestHolder) {
        throw new ModuleError(errors.CODE_VERIFICATION_FAILED);
      }
      user = await this.handlePhoneRegistration(
        existingUser ?? anonymousUser,
        existingToken,
        realmCtx,
        userData,
      );
    } else {
      const admitted = await admitPrincipal(realmCtx, loginUser, 'phone');
      if (isNil(admitted)) {
        // the same answer as a wrong code: the account must not be revealed
        throw new ModuleError(errors.INVALID_CREDENTIALS, 'user not found');
      }
      user = admitted.user;
    }
    return TokenProvider.getInstance().provideUserTokens({
      authMethod: 'sms',
      user,
      clientId: existingToken.data.clientId,
      config,
      realm: realmIdOf(realmCtx),
    });
  }

  async authenticate(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    ConduitGrpcSdk.Metrics?.increment('login_requests_total');
    const { phone, invitationToken, discover } = call.request.params;
    const { clientId } = call.request.context;
    // a discovery login names no realm and sends the code like a login; the answer is given
    // at verification (see phoneLogin)
    const discovering = discover === true;
    assertDiscoveryAllowed({
      discover: discovering,
      realm: call.request.params.realm,
      invitationToken,
    });
    const realmCtx = discovering ? null : await resolveRealmFromCall(call);
    if (!realmCtx && !discovering) assertGlobalStrategyAvailable('phone');
    const user: User | null = discovering
      ? null
      : ((await resolveSignInPrincipal(realmCtx, { phoneNumber: phone }, 'phone'))
          ?.user ?? null);
    let foundInvitationToken;
    if (invitationToken) {
      foundInvitationToken = await Token.getInstance().findOne(
        { token: invitationToken },
        { readPreference: 'primary' },
      );
    }
    if (!discovering && !user) {
      await this.assertPhoneRegistrationAllowed(
        realmCtx,
        invitationToken,
        foundInvitationToken,
      );
    }
    await this.clearPendingPhoneTokens(phone);

    const token = await this.sendPhoneCode(phone, {
      user,
      discovering,
      realmCtx,
      clientId,
      invitationToken,
    });
    return {
      token: token.token,
    };
  }

  private async assertPhoneRegistrationAllowed(
    realmCtx: RealmContext | null,
    invitationToken: string | undefined,
    foundInvitationToken: Token | null | undefined,
  ) {
    const teams = ConfigController.getInstance().config.teams;
    if ((teams.enabled || realmCtx) && invitationToken) {
      // an invitation into a realm must agree with the realm being registered at
      await resolveInvitationRealm(realmCtx, invitationToken);
    }
    if (
      isInviteRequired(realmCtx?.effective.registration, teams) &&
      !foundInvitationToken
    ) {
      throw new ModuleError(errors.INVITATION_REQUIRED);
    }

    if ((teams.enabled || realmCtx) && invitationToken) {
      const valid = await TeamsHandler.getInstance().inviteValidation(invitationToken);
      if (!valid) {
        throw new ModuleError(errors.INVALID_INVITATION);
      }
    }
  }

  private async clearPendingPhoneTokens(phone: string) {
    const existingToken = await Token.getInstance().findOne(
      pendingPhoneTokenQuery(phone),
      { readPreference: 'primary' },
    );
    if (existingToken) {
      AuthUtils.checkResendThreshold(existingToken);
      await Token.getInstance().deleteMany(pendingPhoneTokenQuery(phone));
    }
  }

  private async sendPhoneCode(
    phone: string,
    options: {
      user: User | null;
      discovering: boolean;
      realmCtx: RealmContext | null;
      clientId: string | undefined;
      invitationToken: string | undefined;
    },
  ): Promise<Token> {
    const { user, discovering, realmCtx } = options;
    const verificationSid = await AuthUtils.sendVerificationCode(this.sms!, phone);
    if (verificationSid === '') {
      throw new ModuleError(errors.VERIFICATION_CODE_SEND_FAILED);
    }
    return Token.getInstance().create({
      tokenType:
        isNil(user) && !discovering
          ? TokenType.REGISTER_WITH_PHONE_NUMBER_TOKEN
          : TokenType.LOGIN_WITH_PHONE_NUMBER_TOKEN,
      user: user ? user._id : undefined,
      data: {
        clientId: options.clientId,
        phone,
        verification: verificationSid,
        invitationToken: options.invitationToken,
        ...(realmCtx ? { realm: realmCtx.team.realm!.slug } : {}),
        ...(discovering ? { discover: true } : {}),
      },
      token: uuid(),
    });
  }

  private async handlePhoneRegistration(
    anonymousOrExisting: User | undefined,
    existingToken: Token,
    realmCtx: RealmContext | null,
    userData?: Indexable,
  ) {
    if (anonymousOrExisting) {
      // converting a user of another realm must fail before anything is written
      assertAnonymousUserInRealm(anonymousOrExisting, realmCtx);
      return (await User.getInstance().findByIdAndUpdate(anonymousOrExisting._id, {
        phoneNumber: existingToken.data.phone,
      })) as User;
    }
    if (userData) {
      AuthUtils.checkUserData(userData);
    }
    const user = await User.getInstance().create({
      phoneNumber: existingToken.data.phone,
      ...userData,
      ...homeRealmFields(realmCtx),
    });
    if (realmCtx) {
      // an invitation into the realm creates the team relation itself, otherwise the
      // user becomes a plain member of the realm team
      await rollbackUserOnFailure(this.grpcSdk, user, () =>
        grantHomeMembershipForRegistration(
          this.grpcSdk,
          user,
          realmCtx,
          existingToken.data.invitationToken,
        ),
      );
    }
    if (isNil(existingToken.data.invitationToken)) {
      if (!realmCtx) {
        await TeamsHandler.getInstance()
          .addUserToDefault(user)
          .catch(err => {
            ConduitGrpcSdk.Logger.error(err);
          });
      }
    } else {
      await TeamsHandler.getInstance()
        .addUserToTeam(user, existingToken.data.invitationToken)
        .catch(err => {
          ConduitGrpcSdk.Logger.error(err);
        });
    }
    return user;
  }
}
