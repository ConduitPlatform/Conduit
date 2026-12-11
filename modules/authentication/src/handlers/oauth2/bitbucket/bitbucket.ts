import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import axios from 'axios';
import { BitbucketUser } from './bitbucket.user.js';
import { OAuth2 } from '../OAuth2.js';
import {
  AuthParams,
  ConnectionParams,
  OAuth2Settings,
  Payload,
  ProviderConfig,
} from '../interfaces/index.js';
import bitbucketParameters from './bitbucket.json' with { type: 'json' };
import { makeRequest, pickVerifiedEmail } from '../utils/index.js';

export class BitbucketHandlers extends OAuth2<BitbucketUser, OAuth2Settings> {
  constructor(grpcSdk: ConduitGrpcSdk, config: { bitbucket: ProviderConfig }) {
    super(
      grpcSdk,
      'bitbucket',
      new OAuth2Settings(config.bitbucket, bitbucketParameters),
    );
    this.defaultScopes = ['account'];
  }

  async connectWithProvider(details: ConnectionParams): Promise<Payload<BitbucketUser>> {
    const bitbucket_access_token = details.accessToken;
    const bitbucketProfile = await axios.get('https://api.bitbucket.org/2.0/user', {
      headers: {
        Authorization: `Bearer ${bitbucket_access_token}`,
        Accept: 'application/json',
      },
    });

    // only the primary, confirmed address is used to match accounts
    let email: string | undefined;
    try {
      const bitbucketUserEmail = await axios.get(
        'https://api.bitbucket.org/2.0/user/emails',
        {
          headers: {
            Authorization: `Bearer ${bitbucket_access_token}`,
            Accept: 'application/json',
          },
        },
      );
      email = pickVerifiedEmail(
        (bitbucketUserEmail.data?.values ?? []).map(
          (entry: { email?: string; is_primary?: boolean; is_confirmed?: boolean }) => ({
            email: entry.email,
            primary: entry.is_primary,
            verified: entry.is_confirmed,
          }),
        ),
      );
    } catch {
      // the token may lack the email scope: the account is then matched by its id
      email = undefined;
    }
    return {
      id: bitbucketProfile.data.uuid,
      email,
      data: { ...bitbucketProfile.data },
    };
  }

  makeRequest(data: AuthParams, settings: OAuth2Settings = this.settings) {
    return makeRequest(data, settings);
  }
}
