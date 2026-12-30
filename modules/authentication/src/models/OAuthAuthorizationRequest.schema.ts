import {
  CompatibleIndexType,
  ConduitModel,
  DatabaseProvider,
  SQLDataType,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import { ConduitActiveSchema } from '@conduitplatform/module-tools';

// `realm` is a plain ObjectId (null = global issuer). `requestId` is the high-entropy
// id the login app carries; it stays a plain string field next to the database id.
const schema: ConduitModel = {
  _id: TYPE.ObjectId,
  requestId: { type: TYPE.String, required: true },
  issuer: { type: TYPE.String, required: true },
  realm: { type: TYPE.ObjectId, required: false },
  clientId: { type: TYPE.String, required: true },
  redirectUri: { type: TYPE.String, sqlType: SQLDataType.TEXT, required: true },
  scope: { type: TYPE.JSON, required: true },
  state: { type: TYPE.String, sqlType: SQLDataType.TEXT, required: false },
  nonce: { type: TYPE.String, sqlType: SQLDataType.TEXT, required: false },
  // absent when the client does not require PKCE and sent no challenge
  codeChallenge: { type: TYPE.String, required: false },
  codeChallengeMethod: { type: TYPE.String, required: false },
  prompt: { type: TYPE.JSON, required: false },
  maxAge: { type: TYPE.Number, required: false },
  browserBindingHash: { type: TYPE.String, required: true },
  status: {
    type: TYPE.String,
    enum: ['pending', 'completed', 'consumed'],
    default: 'pending',
  },
  user: { type: TYPE.ObjectId, required: false },
  authTime: { type: TYPE.Number, required: false },
  amr: { type: TYPE.JSON, required: false },
  sid: { type: TYPE.String, required: false },
  consentGranted: { type: TYPE.Boolean, default: false },
  // set when the login ended in an error the client must be told about
  resultError: { type: TYPE.String, required: false },
  resultErrorDescription: { type: TYPE.String, required: false },
  expiresAt: { type: TYPE.Date, required: true },
  createdAt: TYPE.Date,
  updatedAt: TYPE.Date,
};
const modelOptions = {
  timestamps: true,
  indexes: [
    {
      fields: ['requestId'],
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

export class OAuthAuthorizationRequest extends ConduitActiveSchema<OAuthAuthorizationRequest> {
  private static _instance: OAuthAuthorizationRequest;
  _id: string;
  requestId: string;
  issuer: string;
  realm?: string | null;
  clientId: string;
  redirectUri: string;
  scope: string[];
  state?: string | null;
  nonce?: string | null;
  codeChallenge?: string | null;
  codeChallengeMethod?: 'S256' | null;
  prompt?: string[] | null;
  maxAge?: number | null;
  browserBindingHash: string;
  status: 'pending' | 'completed' | 'consumed';
  user?: string | null;
  authTime?: number | null;
  amr?: string[] | null;
  sid?: string | null;
  consentGranted: boolean;
  resultError?: string | null;
  resultErrorDescription?: string | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;

  private constructor(database: DatabaseProvider) {
    super(database, OAuthAuthorizationRequest.name, schema, modelOptions, collectionName);
  }

  static getInstance(database?: DatabaseProvider) {
    if (OAuthAuthorizationRequest._instance) return OAuthAuthorizationRequest._instance;
    if (!database) {
      throw new Error('No database instance provided!');
    }
    OAuthAuthorizationRequest._instance = new OAuthAuthorizationRequest(database);
    return OAuthAuthorizationRequest._instance;
  }
}
