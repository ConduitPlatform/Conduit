import { ConduitModel, DatabaseProvider, TYPE } from '@conduitplatform/grpc-sdk';
import { ConduitActiveSchema } from '@conduitplatform/module-tools';

// One record per patched route (path + action): the base middlewares a patch removed and
// the order it left the chain in. Kept apart from AdminMiddleware, whose rows older
// replicas read as injected middlewares.
const schema: ConduitModel = {
  _id: TYPE.ObjectId,
  path: {
    type: TYPE.String,
    required: true,
  },
  action: {
    type: TYPE.String,
    required: true,
  },
  base: {
    type: [TYPE.String],
    default: [],
  },
  removed: {
    type: [TYPE.String],
    default: [],
  },
  order: {
    type: [TYPE.String],
    default: [],
  },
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

export class AdminMiddlewareChain extends ConduitActiveSchema<AdminMiddlewareChain> {
  private static _instance: AdminMiddlewareChain;
  _id!: string;
  path!: string;
  action!: string;
  base!: string[];
  removed!: string[];
  order!: string[];
  createdAt!: Date;
  updatedAt!: Date;

  private constructor(database: DatabaseProvider) {
    super(database, AdminMiddlewareChain.name, schema, modelOptions, collectionName);
  }

  static getInstance(database?: DatabaseProvider) {
    if (AdminMiddlewareChain._instance) return AdminMiddlewareChain._instance;
    if (!database) {
      throw new Error('No database instance provided!');
    }
    AdminMiddlewareChain._instance = new AdminMiddlewareChain(database);
    return AdminMiddlewareChain._instance;
  }
}
