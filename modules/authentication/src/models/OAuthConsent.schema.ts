import {
  CompatibleIndexType,
  ConduitModel,
  DatabaseProvider,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import { ConduitActiveSchema } from '@conduitplatform/module-tools';

// `user` and `client` (the internal OAuthClient id) are plain ObjectIds so the compound
// index stays portable.
const schema: ConduitModel = {
  _id: TYPE.ObjectId,
  user: { type: TYPE.ObjectId, required: true },
  client: { type: TYPE.ObjectId, required: true },
  scopes: { type: TYPE.JSON, required: true },
  grantedAt: { type: TYPE.Date, required: true },
  createdAt: TYPE.Date,
  updatedAt: TYPE.Date,
};
const modelOptions = {
  timestamps: true,
  indexes: [
    {
      fields: ['user', 'client'],
      types: [CompatibleIndexType.Ascending, CompatibleIndexType.Ascending],
      options: { unique: true },
    },
    { fields: ['client'], types: [CompatibleIndexType.Ascending] },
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

export class OAuthConsent extends ConduitActiveSchema<OAuthConsent> {
  private static _instance: OAuthConsent;
  _id: string;
  user: string;
  client: string;
  scopes: string[];
  grantedAt: Date;
  createdAt: Date;
  updatedAt: Date;

  private constructor(database: DatabaseProvider) {
    super(database, OAuthConsent.name, schema, modelOptions, collectionName);
  }

  static getInstance(database?: DatabaseProvider) {
    if (OAuthConsent._instance) return OAuthConsent._instance;
    if (!database) {
      throw new Error('No database instance provided!');
    }
    OAuthConsent._instance = new OAuthConsent(database);
    return OAuthConsent._instance;
  }
}
