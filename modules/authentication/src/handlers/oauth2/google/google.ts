import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitString,
  ModuleError,
  RoutingManager,
} from '@conduitplatform/module-tools';
import { errors } from '../../../errors.js';
import { OAUTH_NATIVE_COMPLETE } from '../../../constants/index.js';
import { OAuth2 } from '../OAuth2.js';
import googleParameters from './google.json' with { type: 'json' };
import { GoogleUser } from './google.user.js';
import axios from 'axios';
import {
  ConnectionParams,
  OAuth2Settings,
  Payload,
  ProviderConfig,
} from '../interfaces/index.js';
import {
  emailIfVerified,
  OAUTH_CLIENT_ROUTE_ERRORS,
  OAUTH_MODE_PARAM,
} from '../utils/index.js';
import { realmParam } from '../../realmRequest.js';
import jwksRsa from 'jwks-rsa';
import { verifyGoogleIdToken } from '../utils/providerTokenAudience.js';

// todo migrate to use native method properly
export class GoogleHandlers extends OAuth2<GoogleUser, OAuth2Settings> {
  private readonly jwksClient = jwksRsa({
    jwksUri: 'https://www.googleapis.com/oauth2/v3/certs',
    cache: true,
    rateLimit: true,
  });

  constructor(grpcSdk: ConduitGrpcSdk, config: { google: ProviderConfig }) {
    super(grpcSdk, 'google', new OAuth2Settings(config.google, googleParameters));
    this.defaultScopes = [
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile',
    ];
  }

  async connectWithProvider(details: ConnectionParams): Promise<Payload<GoogleUser>> {
    if (!this.initialized) throw new ModuleError(errors.STRATEGY_DISABLED);

    if (details.native) {
      // identity comes from the id_token issued for this client
      const claims = await verifyGoogleIdToken(
        details.idToken,
        details.providerClientId ?? '',
        kid => this.jwksClient.getSigningKey(kid),
      );
      // an unverified email is not used to match an account: the user is then matched
      // by their Google id
      return {
        id: claims.sub as string,
        email: claims.email_verified === true ? (claims.email as string) : undefined,
        data: {
          name: claims.name,
          given_name: claims.given_name,
          locale: claims.locale,
          verified_email: claims.email_verified === true,
          picture: claims.picture,
          family_name: claims.family_name,
        },
      };
    }

    const googleUser = await axios
      .get(
        `https://www.googleapis.com/oauth2/v1/userinfo?alt=json&access_token=${details.accessToken}&token_type=Bearer`,
      )
      .then(res => res.data)
      .catch(error => {
        ConduitGrpcSdk.Logger.error(`Failed to fetch user`);
        throw new ModuleError(errors.OAUTH_PROVIDER_REQUEST_FAILED, error?.message);
      });

    // the address matches accounts only when Google reports it as verified
    return {
      id: googleUser.id,
      email: emailIfVerified(googleUser.email, googleUser.verified_email),
      data: {
        name: googleUser.name,
        given_name: googleUser.givenName,
        locale: googleUser.locale,
        verified_email: googleUser.verified_email,
        picture: googleUser.picture,
        family_name: googleUser.familyName,
      },
    };
  }

  declareRoutes(routingManager: RoutingManager) {
    super.declareRoutes(routingManager);
    routingManager.route(
      {
        path: '/google',
        action: ConduitRouteActions.POST,
        description: `Login/register with Google by providing a token from the client. Optional mode: "both" (default, login and register) or "signIn" (existing users only; invitation tokens still register).`,
        bodyParams: {
          id_token: ConduitString.Required,
          // unused: identity comes from id_token (kept so existing clients stay valid)
          access_token: ConduitString.Optional,
          expires_in: ConduitString.Optional,
          invitationToken: ConduitString.Optional,
          captchaToken: ConduitString.Optional,
          scopes: [ConduitString.Optional],
          mode: OAUTH_MODE_PARAM,
          realm: realmParam,
        },
        middlewares: ['authMiddleware?', 'checkAnonymousMiddleware'],
        errors: OAUTH_CLIENT_ROUTE_ERRORS,
        rateLimit: OAUTH_NATIVE_COMPLETE,
      },
      new ConduitRouteReturnDefinition('GoogleResponse', {
        userId: ConduitString.Required,
        accessToken: ConduitString.Required,
        refreshToken: ConduitString.Required,
      }),
      this.authenticate.bind(this),
    );
  }

  constructScopes(scopes: string[]): string {
    return scopes.join(' ');
  }
}
