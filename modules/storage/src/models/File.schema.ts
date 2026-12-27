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
  name: {
    type: TYPE.String,
    required: false,
  },
  folder: {
    type: TYPE.String,
    required: true,
  },
  alias: {
    type: TYPE.String,
    required: false,
  },
  container: {
    type: TYPE.String,
    required: true,
  },
  size: {
    type: TYPE.Number,
    required: true,
  },
  isPublic: {
    type: TYPE.Boolean,
    default: false,
  },
  owner: {
    type: TYPE.String,
    required: false,
    index: {
      type: CompatibleIndexType.Ascending,
    },
  },
  // signed URLs, and paths that are escaped, get long
  url: { type: TYPE.String, sqlType: SQLDataType.TEXT },
  uri: { type: TYPE.String, sqlType: SQLDataType.TEXT },
  sourceUrl: { type: TYPE.String, sqlType: SQLDataType.TEXT },
  mimeType: TYPE.String,
  createdAt: TYPE.Date,
  updatedAt: TYPE.Date,
};
const modelOptions = {
  timestamps: true,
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

export class File extends ConduitActiveSchema<File> {
  private static _instance: File;
  _id!: string;
  //todo rename
  declare name: string;
  alias: string;
  folder!: string;
  container!: string;
  size!: number;
  isPublic?: boolean;
  owner?: string;
  url?: string;
  uri?: string;
  sourceUrl?: string;
  mimeType!: string;
  createdAt!: Date;
  updatedAt!: Date;

  private constructor(database: DatabaseProvider) {
    super(database, File.name, schema, modelOptions, collectionName);
  }

  static getInstance(database?: DatabaseProvider) {
    if (File._instance) return File._instance;
    if (!database) {
      throw new Error('No database instance provided!');
    }
    File._instance = new File(database);
    return File._instance;
  }
}
