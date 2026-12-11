import { ConduitModel, DatabaseProvider, Query, TYPE } from '@conduitplatform/grpc-sdk';
import { ConduitActiveSchema } from '@conduitplatform/module-tools';
import { User } from './index.js';
import { defaultTokenExpiry, isTokenExpired } from '../utils/tokenExpiry.js';

const schema: ConduitModel = {
  _id: TYPE.ObjectId,
  tokenType: {
    type: TYPE.String,
    required: true,
  },
  user: {
    type: TYPE.Relation,
    model: 'User',
    required: false,
  },
  token: {
    type: TYPE.String,
    required: true,
  },
  data: {
    type: TYPE.JSON,
  },
  expiresAt: {
    type: TYPE.Date,
    required: false,
  },
  createdAt: TYPE.Date,
  updatedAt: TYPE.Date,
};
// Mongo deletes a document when expiresAt is reached. Postgres skips this index.
const modelOptions = {
  timestamps: true,
  indexes: [
    {
      fields: ['expiresAt'],
      options: {
        expireAfterSeconds: 0,
      },
    },
  ],
  conduit: {
    permissions: {
      extendable: true,
      canCreate: false,
      canModify: 'ExtensionOnly',
      canDelete: false,
    },
  },
} as const;
const collectionName = undefined;

function withDefaultExpiry(query: Query<Token>): Query<Token> {
  const doc = query as Partial<Token>;
  if (doc.expiresAt !== undefined) return query;
  const expiresAt = defaultTokenExpiry(doc);
  return expiresAt ? { ...query, expiresAt } : query;
}

/** A lookup by a missing or empty token value would match any token of the other filters. */
function hasBlankTokenFilter(query: Query<Token>): boolean {
  if (!Object.prototype.hasOwnProperty.call(query, 'token')) return false;
  const value = (query as { token?: unknown }).token;
  return value === undefined || value === null || value === '';
}

export class Token extends ConduitActiveSchema<Token> {
  private static _instance: Token;
  _id: string;
  tokenType: string;
  user?: string | User;
  token: string;
  data?: any;
  expiresAt?: Date;
  createdAt: Date;
  updatedAt: Date;

  private constructor(database: DatabaseProvider) {
    super(database, Token.name, schema, modelOptions, collectionName);
  }

  /** Tokens get the default expiry of their type unless `expiresAt` is passed (null opts out). */
  create(
    query: Query<Token>,
    options?: Parameters<ConduitActiveSchema<Token>['create']>[1],
  ) {
    return super.create(withDefaultExpiry(query), options);
  }

  createMany(
    query: Query<Token>[],
    options?: Parameters<ConduitActiveSchema<Token>['createMany']>[1],
  ) {
    return super.createMany(query.map(withDefaultExpiry), options);
  }

  /** Expired tokens are not returned, whether or not the database already removed them. */
  async findOne(
    query: Query<Token>,
    options?: Parameters<ConduitActiveSchema<Token>['findOne']>[1],
  ) {
    if (hasBlankTokenFilter(query)) return null;
    const found = await super.findOne(query, options);
    return found && isTokenExpired(found) ? null : found;
  }

  async findMany(
    query: Query<Token>,
    options?: Parameters<ConduitActiveSchema<Token>['findMany']>[1],
  ) {
    if (hasBlankTokenFilter(query)) return [];
    const found = await super.findMany(query, options);
    const now = Date.now();
    return found.filter(token => !isTokenExpired(token, now));
  }

  static getInstance(database?: DatabaseProvider) {
    if (Token._instance) return Token._instance;
    if (!database) {
      throw new Error('No database instance provided!');
    }
    Token._instance = new Token(database);
    return Token._instance;
  }
}
