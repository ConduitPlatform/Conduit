import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import axios from 'axios';
import { GithubUser } from './github.user.js';
import { OAuth2 } from '../OAuth2.js';
import {
  ConnectionParams,
  OAuth2Settings,
  Payload,
  ProviderConfig,
} from '../interfaces/index.js';
import { pickVerifiedEmail } from '../utils/index.js';
import githubParameters from './github.json' with { type: 'json' };

export class GithubHandlers extends OAuth2<GithubUser, OAuth2Settings> {
  constructor(grpcSdk: ConduitGrpcSdk, config: { github: ProviderConfig }) {
    super(grpcSdk, 'github', new OAuth2Settings(config.github, githubParameters));
    this.defaultScopes = ['read:user', 'user:email', 'repo'];
  }

  async connectWithProvider(details: ConnectionParams): Promise<Payload<GithubUser>> {
    const github_access_token = details.accessToken;
    const githubProfile = await axios.get('https://api.github.com/user', {
      headers: {
        Authorization: `token ${github_access_token}`,
      },
    });
    // the public profile email is user-set: only the primary, verified address is used to
    // match accounts (it needs the user:email scope)
    let email: string | undefined;
    try {
      const githubEmails = await axios.get('https://api.github.com/user/emails', {
        headers: {
          Authorization: `token ${github_access_token}`,
        },
      });
      email = pickVerifiedEmail(githubEmails.data);
    } catch {
      email = undefined;
    }
    return {
      id: githubProfile.data.id,
      email,
      data: { ...githubProfile.data },
    };
  }
}
