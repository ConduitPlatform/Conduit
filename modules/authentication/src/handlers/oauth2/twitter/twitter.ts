import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import axios from 'axios';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../../errors.js';
import { OAuth2 } from '../OAuth2.js';
import {
  AuthParams,
  ConnectionParams,
  OAuth2Settings,
  Payload,
  ProviderConfig,
} from '../interfaces/index.js';
import twitterParameters from './twitter.json' with { type: 'json' };
import { TwitterUser } from './twitter.user.js';
import { mapTwitterProfile, TWITTER_PROFILE_FIELDS } from './twitter.profile.js';

export class TwitterHandlers extends OAuth2<TwitterUser, OAuth2Settings> {
  constructor(grpcSdk: ConduitGrpcSdk, config: { twitter: ProviderConfig }) {
    super(grpcSdk, 'twitter', new OAuth2Settings(config.twitter, twitterParameters));
    this.defaultScopes = ['tweet.read', 'users.read', 'users.email', 'offline.access'];
  }

  async connectWithProvider(details: ConnectionParams): Promise<Payload<TwitterUser>> {
    const twitter_access_token = details.accessToken;
    const twitterProfile = await axios.get(
      `https://api.twitter.com/2/users/me?${TWITTER_PROFILE_FIELDS}`,
      {
        headers: {
          Authorization: `Bearer ${twitter_access_token}`,
        },
      },
    );
    const payload = mapTwitterProfile(twitterProfile.data?.data);
    if (!payload) {
      throw new ModuleError({
        ...errors.OAUTH_PROVIDER_AUTH_FAILED,
        message: 'Authentication with twitter failed',
      });
    }
    return payload;
  }

  constructScopes(scopes: string[]): string {
    return scopes.join(' ');
  }

  makeRequest(data: AuthParams, settings: OAuth2Settings = this.settings) {
    return {
      method: settings.accessTokenMethod,
      url: settings.tokenUrl,
      data: `grant_type=${data.grant_type}&code=${data.code}&redirect_uri=${data.redirect_uri}&code_verifier=${data.code_verifier}`,
      headers: {
        authorization: `Basic ${Buffer.from(
          settings.clientId + ':' + settings.clientSecret,
        ).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    };
  }
}
