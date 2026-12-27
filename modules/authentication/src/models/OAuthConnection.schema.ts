import {
  CompatibleIndexType,
  ConduitModel,
  DatabaseProvider,
  SQLDataType,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import { ConduitActiveSchema } from '@conduitplatform/module-tools';
import type { DiscoveryDocument } from '../handlers/connections/discovery.logic.js';

// Stored as `connectionType`: a model field named `type` collides with the type key.
// `clientSecret` is hidden from reads (`select: false`), not encrypted, like realm
// `oauthSecrets`. String arrays and the discovery cache are JSON, which keeps SQL and
// Mongo identical.
const schema: ConduitModel = {
  _id: TYPE.ObjectId,
  slug: { type: TYPE.String, required: true },
  displayName: { type: TYPE.String, required: true },
  icon: { type: TYPE.String, sqlType: SQLDataType.TEXT, required: false },
  connectionType: { type: TYPE.String, enum: ['conduit', 'oidc'], required: true },
  issuerUrl: { type: TYPE.String, sqlType: SQLDataType.TEXT, required: true },
  clientId: { type: TYPE.String, sqlType: SQLDataType.TEXT, required: true },
  clientSecret: { type: TYPE.String, sqlType: SQLDataType.TEXT, select: false },
  scopes: { type: TYPE.JSON, required: true },
  trustEmail: { type: TYPE.Boolean, default: false },
  accountLinking: { type: TYPE.Boolean, default: false },
  enabled: { type: TYPE.Boolean, default: true },
  discovery: { type: TYPE.JSON, required: false },
  discoveryFetchedAt: { type: TYPE.Date, required: false },
  createdAt: TYPE.Date,
  updatedAt: TYPE.Date,
};
const modelOptions = {
  timestamps: true,
  indexes: [
    {
      fields: ['slug'],
      types: [CompatibleIndexType.Ascending],
      options: { unique: true },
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

export class OAuthConnection extends ConduitActiveSchema<OAuthConnection> {
  private static _instance: OAuthConnection;
  _id: string;
  slug: string;
  displayName: string;
  icon?: string | null;
  connectionType: 'conduit' | 'oidc';
  issuerUrl: string;
  clientId: string;
  /** select: false; read with `select: '+clientSecret'`. */
  clientSecret?: string;
  scopes: string[];
  trustEmail: boolean;
  accountLinking: boolean;
  enabled: boolean;
  discovery?: DiscoveryDocument | null;
  discoveryFetchedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;

  private constructor(database: DatabaseProvider) {
    super(database, OAuthConnection.name, schema, modelOptions, collectionName);
  }

  static getInstance(database?: DatabaseProvider) {
    if (OAuthConnection._instance) return OAuthConnection._instance;
    if (!database) {
      throw new Error('No database instance provided!');
    }
    OAuthConnection._instance = new OAuthConnection(database);
    return OAuthConnection._instance;
  }
}
