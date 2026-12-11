import { isNil } from 'lodash-es';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../../errors.js';
import axios from 'axios';
import { OAuth2 } from '../OAuth2.js';
import { User } from '../../../models/index.js';
import { migrateLegacySlackId } from './slack.identity.js';
import { SlackUser } from './slack.user.js';
import slackParameters from './slack.json' with { type: 'json' };
import {
  ConnectionParams,
  OAuth2Settings,
  Payload,
  ProviderConfig,
} from '../interfaces/index.js';
import { SlackAuthTestResponse, SlackResponse } from './slack.response.js';

export class SlackHandlers extends OAuth2<SlackUser, OAuth2Settings> {
  constructor(grpcSdk: ConduitGrpcSdk, config: { slack: ProviderConfig }) {
    super(grpcSdk, 'slack', new OAuth2Settings(config.slack, slackParameters));
    this.defaultScopes = ['users:read'];
  }

  async connectWithProvider(details: ConnectionParams): Promise<Payload<SlackUser>> {
    if (!this.initialized) throw new ModuleError(errors.STRATEGY_DISABLED);
    const slackResponse: SlackResponse = await axios.get(
      'https://slack.com/api/users.profile.get',
      {
        headers: {
          Authorization: 'Bearer ' + details.accessToken,
        },
      },
    );
    const profile = slackResponse.data.profile;
    // the profile holds no user id: it comes from the token's identity
    const identity: SlackAuthTestResponse = await axios.get(
      'https://slack.com/api/auth.test',
      {
        headers: {
          Authorization: 'Bearer ' + details.accessToken,
        },
      },
    );
    const userId = identity.data.user_id;
    if (!identity.data.ok || isNil(userId) || userId === '' || isNil(profile)) {
      throw new ModuleError({
        ...errors.OAUTH_PROVIDER_AUTH_FAILED,
        message: 'Authentication with slack failed',
      });
    }
    // accounts linked before the user id was used hold the avatar hash as their id
    await migrateLegacySlackId(User.getInstance(), {
      userId,
      legacyId: profile.avatar_hash,
      teamId: identity.data.team_id,
    });

    return {
      id: userId,
      email: profile.email,
      data: { ...profile, team: identity.data.team_id ?? profile.team },
    };
  }
}
