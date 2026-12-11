import { OAuth2 } from '../OAuth2.js';
import {
  ConnectionParams,
  OAuth2Settings,
  Payload,
  ProviderConfig,
} from '../interfaces/index.js';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ModuleError } from '@conduitplatform/module-tools';
import linkedInParameters from './linkedin.json' with { type: 'json' };
import axios from 'axios';
import { errors } from '../../../errors.js';
import { LinkedInUser } from './linkedin.user.js';
import {
  LINKEDIN_DEFAULT_SCOPES,
  LINKEDIN_USERINFO_URL,
  mapLinkedInProfile,
} from './linkedin.profile.js';

export class LinkedInHandlers extends OAuth2<LinkedInUser, OAuth2Settings> {
  constructor(grpcSdk: ConduitGrpcSdk, config: { linkedin: ProviderConfig }) {
    super(grpcSdk, 'linkedin', new OAuth2Settings(config.linkedin, linkedInParameters));
    this.defaultScopes = [...LINKEDIN_DEFAULT_SCOPES];
  }

  async connectWithProvider(details: ConnectionParams): Promise<Payload<LinkedInUser>> {
    const linkedInProfile = await axios.get(LINKEDIN_USERINFO_URL, {
      headers: {
        Authorization: `Bearer ${details.accessToken}`,
      },
    });
    const payload = mapLinkedInProfile(linkedInProfile.data);
    if (!payload) {
      throw new ModuleError({
        ...errors.OAUTH_PROVIDER_AUTH_FAILED,
        message: 'Authentication with linkedin failed',
      });
    }
    return payload;
  }
}
