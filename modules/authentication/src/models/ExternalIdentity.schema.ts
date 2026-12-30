import {
  CompatibleIndexType,
  ConduitModel,
  DatabaseProvider,
  SQLDataType,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import { ConduitActiveSchema } from '@conduitplatform/module-tools';

// A user's account at an OAuth connection. A separate model, not a User array: the SQL
// adapter cannot index nested arrays. Keyed by connection id (renames are safe) and
// stores the issuer, so a re-pointed connection never inherits linked users. Remote
// tokens are not stored.
const schema: ConduitModel = {
  _id: TYPE.ObjectId,
  connection: { type: TYPE.ObjectId, required: true },
  issuer: { type: TYPE.String, sqlType: SQLDataType.TEXT, required: true },
  sub: { type: TYPE.String, required: true },
  user: { type: TYPE.ObjectId, required: true },
  // realm the identity was established at; set only in isolated identity mode, where each
  // realm keeps its own account for a remote subject (null/absent = global or shared mode)
  realm: { type: TYPE.ObjectId, required: false },
  email: { type: TYPE.String, required: false },
  data: { type: TYPE.JSON, required: false },
  linkedAt: { type: TYPE.Date, required: true },
  createdAt: TYPE.Date,
  updatedAt: TYPE.Date,
};
const modelOptions = {
  timestamps: true,
  indexes: [
    {
      fields: ['connection', 'sub', 'realm'],
      types: [
        CompatibleIndexType.Ascending,
        CompatibleIndexType.Ascending,
        CompatibleIndexType.Ascending,
      ],
      options: { unique: true },
    },
    {
      fields: ['user'],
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

export class ExternalIdentity extends ConduitActiveSchema<ExternalIdentity> {
  private static _instance: ExternalIdentity;
  _id: string;
  connection: string;
  issuer: string;
  sub: string;
  user: string;
  realm?: string | null;
  email?: string | null;
  data?: Record<string, unknown> | null;
  linkedAt: Date;
  createdAt: Date;
  updatedAt: Date;

  private constructor(database: DatabaseProvider) {
    super(database, ExternalIdentity.name, schema, modelOptions, collectionName);
  }

  static getInstance(database?: DatabaseProvider) {
    if (ExternalIdentity._instance) return ExternalIdentity._instance;
    if (!database) {
      throw new Error('No database instance provided!');
    }
    ExternalIdentity._instance = new ExternalIdentity(database);
    return ExternalIdentity._instance;
  }
}
