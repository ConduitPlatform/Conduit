import {
  CompatibleIndexType,
  ConduitModel,
  ConduitSchemaOptions,
  DatabaseProvider,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import { ConduitActiveSchema } from '@conduitplatform/module-tools';

/**
 * This is used to model a relation tuple like:
 * user:2131cdad reader token:123aDSA
 */
const schema: ConduitModel = {
  _id: TYPE.ObjectId,
  /**
   * {
   *   "organization:123123#view": "organization:123123#member"
   *   "organization:123123#view": "organization:123124#member"
   * }
   */
  subject: {
    type: TYPE.String,
    required: true,
    index: {
      type: CompatibleIndexType.Ascending,
    },
  },
  subjectId: {
    type: TYPE.String,
    required: true,
    default: '',
  },
  // organization
  subjectType: {
    type: TYPE.String,
    required: true,
    default: '',
  },
  // view
  subjectPermission: {
    type: TYPE.String,
    required: true,
    default: '',
  },
  entity: {
    type: TYPE.String,
    required: true,
    index: {
      type: CompatibleIndexType.Ascending,
    },
  },
  entityId: {
    type: TYPE.String,
    default: '',
    required: true,
  },
  // organization
  entityType: {
    type: TYPE.String,
    required: true,
    default: '',
  },
  entityPermission: {
    type: TYPE.String,
    default: '',
  },
  // member
  relation: {
    type: TYPE.String,
    required: true,
    default: '',
  },
  inheritanceTree: {
    type: [TYPE.String],
    default: [],
    index: {
      type: CompatibleIndexType.Ascending,
    },
  },
  createdAt: TYPE.Date,
  updatedAt: TYPE.Date,
};
const schemaOptions: ConduitSchemaOptions = {
  timestamps: true,
  indexes: [
    {
      fields: ['subjectType', 'subjectPermission', 'entity'],
      types: [
        CompatibleIndexType.Ascending,
        CompatibleIndexType.Ascending,
        CompatibleIndexType.Ascending,
      ],
    },
    {
      fields: ['entity', 'subjectType', 'subjectPermission'],
      types: [
        CompatibleIndexType.Ascending,
        CompatibleIndexType.Ascending,
        CompatibleIndexType.Ascending,
      ],
    },
    {
      // The connection job of versions up to 0.17.0-alpha.14 pages children by it, which
      // matters while both versions run. Now it only finds the rows of an `entityType`.
      fields: ['entityType', 'entityId', 'entityPermission', '_id'],
      types: [
        CompatibleIndexType.Ascending,
        CompatibleIndexType.Ascending,
        CompatibleIndexType.Ascending,
        CompatibleIndexType.Ascending,
      ],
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
};
const collectionName = undefined;

export class ObjectIndex extends ConduitActiveSchema<ObjectIndex> {
  private static _instance: ObjectIndex;
  _id: string;
  subject: string;
  subjectId: string;
  subjectType: string;
  subjectPermission: string;
  entity: string;
  entityId: string;
  entityType: string;
  entityPermission: string;
  inheritanceTree: string[];
  relation: string;
  createdAt: Date;
  updatedAt: Date;

  private constructor(database: DatabaseProvider) {
    super(database, ObjectIndex.name, schema, schemaOptions, collectionName);
  }

  /**
   * MySQL and MariaDB limit an index to 3072 bytes, which three utf8mb4 strings take up.
   * InnoDB ends every index with the primary key, so they lose nothing without `_id`.
   * Call before registering the schema.
   */
  static fitIndexes(databaseType: string) {
    if (databaseType !== 'mysql' && databaseType !== 'mariadb') return;
    schemaOptions.indexes = schemaOptions.indexes?.map(index => {
      const fields = index.fields.filter(field => field !== '_id');
      return { ...index, fields, types: fields.map(() => CompatibleIndexType.Ascending) };
    });
  }

  static getInstance(database?: DatabaseProvider) {
    if (ObjectIndex._instance) return ObjectIndex._instance;
    if (!database) {
      throw new Error('No database instance provided!');
    }
    ObjectIndex._instance = new ObjectIndex(database);
    return ObjectIndex._instance;
  }
}
