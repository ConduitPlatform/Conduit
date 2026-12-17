import {
  CompatibleIndexType,
  ConduitModel,
  DatabaseProvider,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import { ConduitActiveSchema } from '@conduitplatform/module-tools';

// Hashes of the refresh tokens a grant has retired: presenting one again is a reuse of the
// family. Rows live as long as the grant could (`expiresAt` = its absolute expiry).
const schema: ConduitModel = {
  _id: TYPE.ObjectId,
  hash: { type: TYPE.String, required: true },
  grant: { type: TYPE.ObjectId, required: true },
  retiredAt: { type: TYPE.Date, required: true },
  expiresAt: { type: TYPE.Date, required: true },
  createdAt: TYPE.Date,
  updatedAt: TYPE.Date,
};
const modelOptions = {
  timestamps: true,
  indexes: [
    {
      fields: ['hash'],
      types: [CompatibleIndexType.Ascending],
      options: { unique: true },
    },
    { fields: ['grant'], types: [CompatibleIndexType.Ascending] },
    { fields: ['expiresAt'], types: [CompatibleIndexType.Ascending] },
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

export class OAuthRefreshTokenHistory extends ConduitActiveSchema<OAuthRefreshTokenHistory> {
  private static _instance: OAuthRefreshTokenHistory;
  _id: string;
  hash: string;
  grant: string;
  retiredAt: Date;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;

  private constructor(database: DatabaseProvider) {
    super(database, OAuthRefreshTokenHistory.name, schema, modelOptions, collectionName);
  }

  static getInstance(database?: DatabaseProvider) {
    if (OAuthRefreshTokenHistory._instance) return OAuthRefreshTokenHistory._instance;
    if (!database) {
      throw new Error('No database instance provided!');
    }
    OAuthRefreshTokenHistory._instance = new OAuthRefreshTokenHistory(database);
    return OAuthRefreshTokenHistory._instance;
  }
}
