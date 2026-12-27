import { ConduitGrpcSdk, ConduitSchema, Indexable } from '@conduitplatform/grpc-sdk';
import { MongooseSchema } from './mongoose-adapter/MongooseSchema.js';
import { SequelizeSchema } from './sequelize-adapter/SequelizeSchema.js';
import { DatabaseAdapter } from './DatabaseAdapter.js';
import { isEmpty, isNil } from 'lodash-es';
import { createHash } from 'crypto';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import type { DatabaseTransaction } from '../transactions/DatabaseTransaction.js';
import type { ResponseCollector } from './utils/responseSize.js';

export type SingleDocQuery = string | Indexable;
export type MultiDocQuery = string | Indexable[];
export type Query = SingleDocQuery | MultiDocQuery;
export type ParsedQuery = Indexable;
export type Doc = ParsedQuery;
export type Fields = ParsedQuery;
export type Schema = MongooseSchema | SequelizeSchema;

export abstract class SchemaAdapter<T> {
  /**
   * The actual underlying model
   */
  model: T;
  /**
   * The original model used to generate this
   */
  originalSchema: ConduitSchema;
  /**
   * A hash of the schema's compiled fields object
   */
  fieldHash: string;

  protected constructor(
    readonly grpcSdk: ConduitGrpcSdk,
    readonly adapter: DatabaseAdapter<any>,
    readonly isView: boolean = false,
  ) {}

  get authzEnabled() {
    return this.originalSchema.modelOptions.conduit?.authorization?.enabled;
  }

  /** Warn when row-level auth is enabled but no subject was provided (intentional for internal calls). */
  protected warnAuthzWithoutContext(operation: string): void {
    // a view only has what its subject can access
    if (this.isView) return;
    ConduitGrpcSdk.Logger.warn(
      `Database schema "${this.originalSchema.name}": authorization enabled but ${operation} was invoked without userId or scope; row-level authorization is skipped.`,
    );
  }

  transformViewName(...names: string[]): string {
    return createHash('sha256').update(names.join('_')).digest('hex');
  }

  async permissionCheck(
    operation: string,
    userId?: string,
    scope?: string,
  ): Promise<SchemaAdapter<T> | undefined> {
    const model = this.originalSchema.name;
    if (this.isView) {
      return undefined;
    }
    if ((!userId && !scope) || !this.authzEnabled) {
      return undefined;
    }
    const isAvailable = this.grpcSdk.isAvailable('authorization');
    if (!isAvailable) {
      throw new ModuleError(errors.SCHEMA_AUTHORIZATION_UNAVAILABLE);
    }
    if (scope) {
      // check user permissions only if user is provided
      if (userId) {
        const allowed = await this.grpcSdk.authorization?.can({
          subject: `User:${userId}`,
          actions: [operation],
          resource: scope,
        });
        if (!allowed?.allow) {
          throw new ModuleError(
            errors.RESOURCE_ACCESS_DENIED,
            `User:${userId} is not allowed to ${operation} ${scope}`,
          );
        }
      }
      const viewName = this.transformViewName(model, scope, operation);
      let view = this.adapter.views[viewName];
      if (!view) {
        await this.guaranteeView(operation, userId, scope);
        view = this.adapter.views[viewName];
        if (!view) {
          view = await this.adapter.guaranteeView(viewName);
        }
      }
      this.adapter.touchViewAccess(viewName).catch(() => {});
      return view;
    } else {
      const viewName = this.transformViewName(model, 'User:' + userId!, operation);
      let view = this.adapter.views[viewName];
      if (!view) {
        await this.guaranteeView(operation, userId);
        view = this.adapter.views[viewName];
        if (!view) {
          view = await this.adapter.guaranteeView(viewName);
        }
      }
      this.adapter.touchViewAccess(viewName).catch(() => {});
      return view;
    }
  }

  private isStaleViewQueryError(error: unknown): boolean {
    const err = error as { code?: number; message?: string; name?: string };
    if (err?.code === 26) return true;
    const msg = err?.message ?? '';
    if (/ns not found|namespace not found/i.test(msg)) return true;
    if (/could not find view|unknown view/i.test(msg)) return true;
    if (
      err?.name === 'SequelizeDatabaseError' &&
      /relation.*does not exist|doesn't exist|no such table/i.test(msg)
    ) {
      return true;
    }
    return false;
  }

  private async runAuthorizedViewQuery<R>(
    operation: string,
    userId: string | undefined,
    scope: string | undefined,
    view: SchemaAdapter<T>,
    run: (v: SchemaAdapter<T>) => Promise<R>,
  ): Promise<R> {
    try {
      return await run(view);
    } catch (e) {
      if (!this.isStaleViewQueryError(e)) throw e;
      await this.guaranteeView(operation, userId, scope);
      const recreated = await this.permissionCheck(operation, userId, scope);
      if (!recreated) throw e;
      return await run(recreated);
    }
  }

  async createPermissionCheck(userId?: string, scope?: string): Promise<void> {
    if (this.isView) {
      throw new ModuleError(errors.VIEW_READ_ONLY, 'Cannot create on view');
    }
    if ((!userId && !scope) || !this.authzEnabled) {
      if (this.authzEnabled && !userId && !scope) {
        this.warnAuthzWithoutContext('createPermissionCheck');
      }
      return;
    }
    const isAvailable = this.grpcSdk.isAvailable('authorization');
    if (!isAvailable) {
      throw new ModuleError(errors.SCHEMA_AUTHORIZATION_UNAVAILABLE);
    }
    if (scope) {
      // check user permissions only if user is provided
      if (userId) {
        const allowed = await this.grpcSdk.authorization?.can({
          subject: `User:${userId}`,
          actions: ['edit'],
          resource: scope,
        });
        if (!allowed?.allow) {
          throw new ModuleError(
            errors.RESOURCE_ACCESS_DENIED,
            `User:${userId} is not allowed to edit ${scope}`,
          );
        }
      }
    }
  }

  async guaranteeView(operation: string, userId?: string, scope?: string) {
    await this.grpcSdk.authorization?.createResourceAccessList({
      subject: scope ?? `User:${userId}`,
      action: operation,
      resourceType: this.originalSchema.name,
    });
  }

  async getAuthorizedQuery(
    operation: string,
    query: Indexable,
    many: boolean = false,
    userId?: string,
    scope?: string,
    transaction?: DatabaseTransaction,
  ) {
    if (!this.authzEnabled || (isNil(userId) && isNil(scope))) {
      if (this.authzEnabled && isNil(userId) && isNil(scope)) {
        this.warnAuthzWithoutContext('getAuthorizedQuery');
      }
      return query;
    }
    const view = await this.permissionCheck(operation, userId, scope);
    if (!view) return query;
    if (many) {
      const docs = await this.runAuthorizedViewQuery(operation, userId, scope, view, v =>
        v.findMany(query, {
          select: '_id',
          userId: undefined,
          scope: undefined,
          transaction,
        }),
      );
      if (isEmpty(docs)) {
        return null;
      }
      return { _id: { $in: docs.map((doc: any) => doc._id) } };
    } else {
      const doc = await this.runAuthorizedViewQuery(operation, userId, scope, view, v =>
        v.findOne(query, {
          userId: undefined,
          scope: undefined,
          transaction,
        }),
      );
      if (isNil(doc)) {
        return null;
      }
      return { _id: doc._id };
    }
  }

  async lookupAuthorizedCandidateIds(
    operation: string,
    candidateIds: Array<string | { toString(): string }>,
    userId?: string,
    scope?: string,
  ): Promise<string[]> {
    const ids = candidateIds.map(id => String(id)).filter(Boolean);
    if (!ids.length) return [];
    if (!this.authzEnabled) return ids;
    if (!userId && !scope) return [];
    const view = await this.permissionCheck(operation, userId, scope);
    if (!view) return [];
    const query = { _id: { $in: ids } };
    const docs = await this.runAuthorizedViewQuery(operation, userId, scope, view, v =>
      v.findMany(query, {
        select: '_id',
        userId: undefined,
        scope: undefined,
      }),
    );
    return (docs ?? []).map((doc: { _id?: unknown }) => String(doc._id));
  }

  async getPaginatedAuthorizedQuery(
    operation: string,
    query: Indexable,
    userId?: string,
    scope?: string,
    skip?: number,
    limit?: number,
    sort?: Indexable,
    transaction?: DatabaseTransaction,
    response?: ResponseCollector,
  ) {
    if (!this.authzEnabled || (isNil(userId) && isNil(scope))) {
      if (this.authzEnabled && isNil(userId) && isNil(scope)) {
        this.warnAuthzWithoutContext('getPaginatedAuthorizedQuery');
      }
      return { query, modified: false };
    }
    const view = await this.permissionCheck(operation, userId, scope);
    if (!view) return { query, modified: false };
    const docs = await this.runAuthorizedViewQuery(operation, userId, scope, view, v =>
      v.findMany(query, {
        select: '_id',
        skip,
        limit,
        sort,
        userId: undefined,
        scope: undefined,
        transaction,
        response: response?.forIds(),
      }),
    );
    if (!docs?.length) {
      return { query: null, modified: false };
    }
    return {
      query: { _id: { $in: docs.map((doc: any) => doc._id) } },
      modified: true,
    };
  }

  /**
   * Makes the caller the owner of the documents it just created. Inside a
   * transaction the relations are written once it commits, so a rollback leaves
   * no orphans; until then the new documents are not visible to scoped reads.
   */
  async addPermissionToData(
    data: Indexable | Indexable[],
    options?: { userId?: string; scope?: string; transaction?: DatabaseTransaction },
  ) {
    if (!this.authzEnabled) return;
    if (!options || (!options?.userId && !options?.scope)) {
      return;
    }
    const subject = options.scope ?? `User:${options.userId}`;
    const relation = 'owner';
    const write = async () => {
      if (Array.isArray(data)) {
        const resources = data.map(d => `${this.originalSchema.name}:${d._id}`);
        await this.grpcSdk.authorization?.createRelations(subject, relation, resources);
      } else {
        await this.grpcSdk.authorization?.createRelation({
          subject,
          relation,
          resource: `${this.originalSchema.name}:${data._id}`,
        });
      }
    };
    if (options.transaction) {
      options.transaction.afterCommit(write);
      return;
    }
    await write();
  }

  async canUpdate(assetId: string, userId?: string, scope?: string) {
    if (this.isView) {
      throw new ModuleError(errors.VIEW_READ_ONLY, 'Cannot update a view');
    }
    if (!userId && !scope) {
      if (this.authzEnabled) {
        this.warnAuthzWithoutContext('canUpdate');
      }
      return true;
    }
    const allowed = await this.grpcSdk.authorization?.can({
      subject: scope ?? `User:${userId}`,
      actions: ['edit'],
      resource: `${this.originalSchema.name}:${assetId}`,
    });
    if (!allowed || !allowed.allow) {
      throw new ModuleError(errors.RESOURCE_ACCESS_DENIED, 'Not allowed to update');
    }
    return true;
  }

  abstract parseStringToQuery(
    query: Query | SingleDocQuery | MultiDocQuery,
  ): ParsedQuery | ParsedQuery[];

  /**
   * Should find one
   */
  abstract findOne(
    query: Query,
    options?: {
      transaction?: DatabaseTransaction;
      userId?: string;
      scope?: string;
      select?: string;
      populate?: string[];
      readPreference?: string;
    },
  ): Promise<any>;

  /**
   * Should find Many
   * @param query
   * @param options `response` limits the size of the result. If it keeps text only, the
   * documents are not returned.
   */
  abstract findMany(
    query: Query,
    options?: {
      transaction?: DatabaseTransaction;
      skip?: number;
      limit?: number;
      select?: string;
      sort?: any;
      populate?: string[];
      userId?: string;
      scope?: string;
      readPreference?: string;
      response?: ResponseCollector;
    },
  ): Promise<any>;

  /**
   * Should create
   * @param query
   * @param options
   */
  abstract create(
    query: SingleDocQuery,
    options?: {
      transaction?: DatabaseTransaction;
      userId?: string;
      scope?: string;
    },
  ): Promise<any>;

  abstract createMany(
    query: MultiDocQuery,
    options?: {
      transaction?: DatabaseTransaction;
      userId?: string;
      scope?: string;
    },
  ): Promise<any>;

  abstract deleteOne(
    query: Query,
    options?: {
      transaction?: DatabaseTransaction;
      userId?: string;
      scope?: string;
    },
  ): Promise<any>;

  abstract deleteMany(
    query: Query,
    options?: {
      transaction?: DatabaseTransaction;
      userId?: string;
      scope?: string;
    },
  ): Promise<any>;

  abstract findByIdAndUpdate(
    id: string,
    query: SingleDocQuery,
    options?: {
      transaction?: DatabaseTransaction;
      userId?: string;
      scope?: string;
      populate?: string[];
      /** Keeps hidden values that the query does not name, for callers that do not see them. */
      keepHidden?: boolean;
    },
  ): Promise<any>;

  abstract findByIdAndReplace(
    id: string,
    query: SingleDocQuery,
    options?: {
      transaction?: DatabaseTransaction;
      userId?: string;
      scope?: string;
      populate?: string[];
      /** Keeps hidden values that the query does not name, for callers that do not see them. */
      keepHidden?: boolean;
    },
  ): Promise<any>;

  abstract replaceOne(
    filterQuery: Query,
    query: SingleDocQuery,
    options?: {
      transaction?: DatabaseTransaction;
      populate?: string[];
      userId?: string;
      scope?: string;
    },
  ): Promise<any>;

  abstract updateOne(
    filterQuery: Query,
    query: SingleDocQuery,
    options?: {
      transaction?: DatabaseTransaction;
      userId?: string;
      scope?: string;
      populate?: string[];
    },
  ): Promise<any>;

  abstract updateMany(
    filterQuery: Query,
    query: SingleDocQuery,
    options?: {
      transaction?: DatabaseTransaction;
      populate?: string[];
      userId?: string;
      scope?: string;
    },
  ): Promise<any>;

  abstract countDocuments(
    query: Query,
    options?: {
      transaction?: DatabaseTransaction;
      userId?: string;
      scope?: string;
      readPreference?: string;
    },
  ): Promise<number>;

  abstract columnExistence(columns: string[]): Promise<boolean>;
}
