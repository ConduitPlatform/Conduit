import {
  CompatibleIndexType,
  ConduitModel,
  DatabaseProvider,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import { ConduitActiveSchema } from '@conduitplatform/module-tools';

// One grant is one refresh token family: the refresh token rotates inside it and a reuse
// of a rotated one revokes it. `client` is the internal OAuthClient id.
const schema: ConduitModel = {
  _id: TYPE.ObjectId,
  user: { type: TYPE.ObjectId, required: true },
  client: { type: TYPE.ObjectId, required: true },
  issuer: { type: TYPE.String, required: true },
  realm: { type: TYPE.ObjectId, required: false },
  scopes: { type: TYPE.JSON, required: true },
  // Conduit session of the login; kept after logout (logout does not revoke grants)
  sid: { type: TYPE.String, required: false },
  familyId: { type: TYPE.String, required: true },
  codeId: { type: TYPE.String, required: false },
  authTime: { type: TYPE.Number, required: true },
  amr: { type: TYPE.JSON, required: false },
  refreshTokenHash: { type: TYPE.String, required: false },
  previousRefreshTokenHash: { type: TYPE.String, required: false },
  rotatedAt: { type: TYPE.Date, required: false },
  absoluteExpiresAt: { type: TYPE.Date, required: true },
  revokedAt: { type: TYPE.Date, required: false },
  lastUsedAt: { type: TYPE.Date, required: false },
  createdAt: TYPE.Date,
  updatedAt: TYPE.Date,
};
const modelOptions = {
  timestamps: true,
  indexes: [
    { fields: ['user'], types: [CompatibleIndexType.Ascending] },
    { fields: ['client'], types: [CompatibleIndexType.Ascending] },
    { fields: ['refreshTokenHash'], types: [CompatibleIndexType.Ascending] },
    { fields: ['previousRefreshTokenHash'], types: [CompatibleIndexType.Ascending] },
  ],
  conduit: {
    permissions: {
      extendable: false,
      canCreate: false,
      canModify: 'Nothing',
      canDelete: false,
    },
  },
} as const;
const collectionName = undefined;

export class OAuthGrant extends ConduitActiveSchema<OAuthGrant> {
  private static _instance: OAuthGrant;
  _id: string;
  user: string;
  client: string;
  issuer: string;
  realm?: string | null;
  scopes: string[];
  sid?: string | null;
  familyId: string;
  codeId?: string | null;
  authTime: number;
  amr?: string[] | null;
  refreshTokenHash?: string | null;
  previousRefreshTokenHash?: string | null;
  rotatedAt?: Date | null;
  absoluteExpiresAt: Date;
  revokedAt?: Date | null;
  lastUsedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;

  private constructor(database: DatabaseProvider) {
    super(database, OAuthGrant.name, schema, modelOptions, collectionName);
  }

  static getInstance(database?: DatabaseProvider) {
    if (OAuthGrant._instance) return OAuthGrant._instance;
    if (!database) {
      throw new Error('No database instance provided!');
    }
    OAuthGrant._instance = new OAuthGrant(database);
    return OAuthGrant._instance;
  }
}
