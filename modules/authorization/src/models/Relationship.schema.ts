import {
  ConduitModel,
  ConduitSchemaOptions,
  DatabaseProvider,
  MongoIndexType,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import { ConduitActiveSchema } from '@conduitplatform/module-tools';

/**
 * This is used to model a relation tuple like:
 * user:2131cdad reader token:123aDSA
 */
const schema: ConduitModel = {
  _id: TYPE.ObjectId,
  // organization:123123
  resource: {
    type: TYPE.String,
    required: true,
    index: {
      type: MongoIndexType.Ascending,
    },
  },
  resourceId: {
    type: TYPE.String,
    required: true,
    default: '',
  },
  // organization
  resourceType: {
    type: TYPE.String,
    required: true,
    default: '',
  },
  // user:1adasdas
  subject: {
    type: TYPE.String,
    required: true,
    index: {
      type: MongoIndexType.Ascending,
    },
  },
  // user:1adasdas
  subjectId: {
    type: TYPE.String,
    required: true,
    default: '',
  },
  // user
  subjectType: {
    type: TYPE.String,
    required: true,
    default: '',
  },
  // member relation: "owner"
  relation: {
    type: TYPE.String,
    required: true,
  },
  // user:12312312#owner@organization:123123
  computedTuple: {
    type: TYPE.String,
    required: true,
    index: {
      type: MongoIndexType.Ascending,
      options: {
        unique: true,
      },
    },
  },
  createdAt: TYPE.Date,
  updatedAt: TYPE.Date,
};
const schemaOptions: ConduitSchemaOptions = {
  timestamps: true,
  // index jobs must see what was just written, whatever the MongoDB URI prefers
  ...{ read: 'primary' },
  conduit: {
    permissions: {
      extendable: false,
      canCreate: false,
      canModify: 'Nothing',
      canDelete: false,
    },
  },
};
const collectionName = undefined;

/**
 * SQL databases ignore the indexes of single fields, and index jobs look relations up by
 * these. Not unique, as earlier versions could store a relation twice there. Call before
 * registering the schema.
 */
export function addRelationshipIndexes(databaseType: string) {
  if (databaseType === 'MongoDB') return;
  schemaOptions.indexes = [{ fields: ['computedTuple'] }, { fields: ['resource'] }];
}

export class Relationship extends ConduitActiveSchema<Relationship> {
  private static _instance: Relationship;
  _id: string;
  resource: string;
  resourceId: string;
  resourceType: string;
  subject: string;
  subjectId: string;
  subjectType: string;
  relation: string;
  computedTuple: string;
  createdAt: Date;
  updatedAt: Date;

  private constructor(database: DatabaseProvider) {
    super(database, Relationship.name, schema, schemaOptions, collectionName);
  }

  static getInstance(database?: DatabaseProvider) {
    if (Relationship._instance) return Relationship._instance;
    if (!database) {
      throw new Error('No database instance provided!');
    }
    Relationship._instance = new Relationship(database);
    return Relationship._instance;
  }
}
