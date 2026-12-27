import {
  CompatibleIndexType,
  ConduitModel,
  DatabaseProvider,
  SQLDataType,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import { ConduitActiveSchema } from '@conduitplatform/module-tools';

// `realm` is a plain ObjectId (null = global issuer), like RealmMembership.realm.
// String arrays are JSON: SQL joins primitive arrays with ';', which URIs may contain.
const schema: ConduitModel = {
  _id: TYPE.ObjectId,
  realm: { type: TYPE.ObjectId, required: false },
  clientId: { type: TYPE.String, required: true },
  clientSecretHash: { type: TYPE.String, select: false },
  name: { type: TYPE.String, required: true },
  logo: { type: TYPE.String, sqlType: SQLDataType.TEXT, required: false },
  // stored as `clientType`: a model field named `type` collides with the type key
  clientType: { type: TYPE.String, enum: ['confidential', 'public'], required: true },
  redirectUris: { type: TYPE.JSON, required: true },
  allowedScopes: { type: TYPE.JSON, required: true },
  tokenEndpointAuthMethod: {
    type: TYPE.String,
    enum: ['client_secret_basic', 'client_secret_post', 'none'],
    required: true,
  },
  firstParty: { type: TYPE.Boolean, default: false },
  // read sites treat a missing value (clients stored before this field) as true
  requirePkce: { type: TYPE.Boolean, default: true },
  disabled: { type: TYPE.Boolean, default: false },
  createdAt: TYPE.Date,
  updatedAt: TYPE.Date,
};
const modelOptions = {
  timestamps: true,
  indexes: [
    {
      fields: ['clientId'],
      types: [CompatibleIndexType.Ascending],
      options: { unique: true },
    },
    {
      fields: ['realm'],
      types: [CompatibleIndexType.Ascending],
    },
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

export class OAuthClient extends ConduitActiveSchema<OAuthClient> {
  private static _instance: OAuthClient;
  _id: string;
  realm?: string | null;
  clientId: string;
  /** select: false; read with `select: '+clientSecretHash'`. */
  clientSecretHash?: string;
  declare name: string;
  logo?: string | null;
  clientType: 'confidential' | 'public';
  redirectUris: string[];
  allowedScopes: string[];
  tokenEndpointAuthMethod: 'client_secret_basic' | 'client_secret_post' | 'none';
  firstParty: boolean;
  requirePkce?: boolean;
  disabled: boolean;
  createdAt: Date;
  updatedAt: Date;

  private constructor(database: DatabaseProvider) {
    super(database, OAuthClient.name, schema, modelOptions, collectionName);
  }

  static getInstance(database?: DatabaseProvider) {
    if (OAuthClient._instance) return OAuthClient._instance;
    if (!database) {
      throw new Error('No database instance provided!');
    }
    OAuthClient._instance = new OAuthClient(database);
    return OAuthClient._instance;
  }
}
