import {
  CompatibleIndexType,
  ConduitModel,
  DatabaseProvider,
  SQLDataType,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import { ConduitActiveSchema } from '@conduitplatform/module-tools';

const schema: ConduitModel = {
  _id: TYPE.ObjectId,
  codeHash: { type: TYPE.String, required: true },
  usedAt: { type: TYPE.Date, required: false },
  // set when the code was presented again: the grant issued from it is revoked
  reusedAt: { type: TYPE.Date, required: false },
  requestId: { type: TYPE.String, required: true },
  clientId: { type: TYPE.String, required: true },
  user: { type: TYPE.ObjectId, required: true },
  issuer: { type: TYPE.String, required: true },
  realm: { type: TYPE.ObjectId, required: false },
  redirectUri: { type: TYPE.String, sqlType: SQLDataType.TEXT, required: true },
  scope: { type: TYPE.JSON, required: true },
  nonce: { type: TYPE.String, sqlType: SQLDataType.TEXT, required: false },
  // absent when the client does not require PKCE and sent no challenge
  codeChallenge: { type: TYPE.String, required: false },
  authTime: { type: TYPE.Number, required: true },
  amr: { type: TYPE.JSON, required: false },
  sid: { type: TYPE.String, required: false },
  grantId: { type: TYPE.String, required: false },
  expiresAt: { type: TYPE.Date, required: true },
  createdAt: TYPE.Date,
  updatedAt: TYPE.Date,
};
const modelOptions = {
  timestamps: true,
  indexes: [
    {
      fields: ['codeHash'],
      types: [CompatibleIndexType.Ascending],
      options: { unique: true },
    },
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

export class OAuthAuthorizationCode extends ConduitActiveSchema<OAuthAuthorizationCode> {
  private static _instance: OAuthAuthorizationCode;
  _id: string;
  codeHash: string;
  usedAt?: Date | null;
  reusedAt?: Date | null;
  requestId: string;
  clientId: string;
  user: string;
  issuer: string;
  realm?: string | null;
  redirectUri: string;
  scope: string[];
  nonce?: string | null;
  codeChallenge?: string | null;
  authTime: number;
  amr?: string[] | null;
  sid?: string | null;
  grantId?: string | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;

  private constructor(database: DatabaseProvider) {
    super(database, OAuthAuthorizationCode.name, schema, modelOptions, collectionName);
  }

  static getInstance(database?: DatabaseProvider) {
    if (OAuthAuthorizationCode._instance) return OAuthAuthorizationCode._instance;
    if (!database) {
      throw new Error('No database instance provided!');
    }
    OAuthAuthorizationCode._instance = new OAuthAuthorizationCode(database);
    return OAuthAuthorizationCode._instance;
  }
}
