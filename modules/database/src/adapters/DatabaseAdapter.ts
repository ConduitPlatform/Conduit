import {
  ConduitGrpcSdk,
  ConduitModel,
  ConduitSchema,
  ConduitSchemaOptions,
  Indexable,
  ModelOptionsIndexes,
  RawMongoQuery,
  RawSQLQuery,
  TYPE,
  VectorCapabilities,
  VectorIndexDefinition,
  VectorSearchInput,
  VectorSearchResult,
} from '@conduitplatform/grpc-sdk';
import { ConfigController, ModuleError } from '@conduitplatform/module-tools';
import type { Config } from '../config/index.js';
import { unsupportedVectorCapabilities } from './utils/vectorCapabilities.js';
import { declaredVectorIndexes } from './utils/vectorSearchQuery.js';
import {
  _ConduitSchema,
  ConduitDatabaseSchema,
  IView,
  Schema,
} from '../interfaces/index.js';
import { stitchSchema, validateExtensionFields } from './utils/extensions.js';
import type { ResponseCollector } from './utils/responseSize.js';
import {
  indexNameCollection,
  keepDeclaredIndexExtras,
  persistDeclaredSchemaIndexes,
} from './utils/indexes.js';
import type {
  DatabaseTransaction,
  TransactionSupport,
} from '../transactions/DatabaseTransaction.js';
import { isEqual, isNil } from 'lodash-es';
import ObjectHash from 'object-hash';
import { DATABASE_SYSTEM_SCHEMA_NAME_SET } from '../models/systemSchemas.js';
import {
  isStaleSchemaSync,
  reconcilePeerSchema,
  shouldPublishSchema,
} from '../utils/schemaPublishing.js';
import { mayStoreOverDeclaredSchema } from '../utils/schemaOwnership.js';
import { KeyedMutex } from '../utils/keyedMutex.js';
import { isDeadlockError, isUniqueViolationError } from '../utils/concurrentDdl.js';
import { AuthorizationDefinitionSync } from '../utils/authorizationDefinitionSync.js';
import { errors } from '../errors.js';

// a create or delete queued behind another for one schema name this long is worth a line
const SCHEMA_LOCK_SLOW_WAIT_MS = 30000;

/** Changes whenever the row of a schema is written. */
const declaredVersion = (row: _ConduitSchema) =>
  new Date((row as unknown as { updatedAt: Date | string }).updatedAt).getTime();

export abstract class DatabaseAdapter<T extends Schema> {
  registeredSchemas: Map<string, ConduitDatabaseSchema>;
  models: { [name: string]: T } = {};
  views: { [name: string]: T } = {};
  foreignSchemaCollections: Set<string> = new Set([]); // not in DeclaredSchemas
  protected readonly maxConnTimeoutMs: number;
  protected grpcSdk: ConduitGrpcSdk;
  private authorizationSync?: AuthorizationDefinitionSync;
  protected queryDefaults: {
    readPreference: string;
    writeConcern: string;
    readConcern: string;
  } = {
    readPreference: 'primary',
    writeConcern: '1',
    readConcern: 'local',
  };
  private legacyDeployment = false; // unprefixed declared schema collection
  private readonly _systemSchemas: Set<string> = new Set();
  // schemas whose row had to be written again because a peer deleted it mid-save
  private _resurrectedSchemas?: Set<string>;
  private declaredLookupWarned = false;
  /** name -> version of the declared schemas this instance started with */
  private recoveredSchemas = new Map<string, number>();
  private viewAccessTimestamps: Map<string, number> = new Map();
  // A model is compiled at one point and only recorded in registeredSchemas after several
  // awaits, so two concurrent calls for one name would both compile it (mongoose throws
  // OverwriteModelError). Serialized per schema name; nothing locked may await another
  // locked call, for any name.
  private readonly schemaLocks = new KeyedMutex({
    slowWaitMs: SCHEMA_LOCK_SLOW_WAIT_MS,
    onSlowWait: name =>
      ConduitGrpcSdk.Logger.warn(`still waiting for schema lock on ${name}`),
  });

  protected constructor() {
    this.registeredSchemas = new Map();
    this.maxConnTimeoutMs = parseInt(process.env.MAX_CONN_TIMEOUT_MS ?? '5000');
    this.maxConnTimeoutMs =
      isNaN(this.maxConnTimeoutMs) || this.maxConnTimeoutMs < 0
        ? 5000
        : this.maxConnTimeoutMs;
  }

  private get resurrected(): Set<string> {
    return (this._resurrectedSchemas ??= new Set());
  }

  get systemSchemas() {
    return Array.from(this._systemSchemas);
  }

  updateQueryDefaults(config: {
    readPreference: string;
    writeConcern: string;
    readConcern: string;
  }) {
    this.queryDefaults = config;
  }

  getQueryDefaults() {
    return this.queryDefaults;
  }

  async init(grpcSdk: ConduitGrpcSdk) {
    this.grpcSdk = grpcSdk;
    this.connect();
    await this.ensureConnected();
    this.legacyDeployment = await this.hasLegacyCollections();
  }

  async registerSystemSchema(schema: ConduitSchema) {
    // Never published: every instance registers its own system schemas, and a peer of
    // another version must not rebuild its models from this one's definition.
    // @dirty-type-cast
    await this.createSchemaFromAdapter(schema, false, false, false, false);
    this._systemSchemas.add(schema.name);
  }

  schemaInSystemSchemas(schemaName: string) {
    const systemSchemas = this.systemSchemas.map(s => s.toLowerCase());
    return systemSchemas.includes(schemaName.toLowerCase());
  }

  /**
   * Introspects all schemas of current db connection, registers them to Conduit
   */
  abstract introspectDatabase(): Promise<ConduitSchema[]>;

  /**
   * Retrieves all schemas not related to Conduit and stores them in adapter
   */
  abstract retrieveForeignSchemas(): Promise<void>;

  /**-
   * Registers a schema, creates its collection in the database and updates routing types
   * @param {ConduitSchema} schema
   * @param {boolean} imported Whether schema is an introspected schema
   * @param {boolean} gRPC Merge existing extensions before stitching schema from gRPC
   * @param {boolean} instanceSync Do not republish schema changes for multi-instance sync calls
   * @param {boolean} publish Set to false to save and sync the schema without notifying peers
   * @param beforeStore Runs when the schema is accepted, before it is stored
   */
  createSchemaFromAdapter(
    schema: ConduitSchema,
    imported = false,
    gRPC = false,
    instanceSync = false,
    publish = true,
    beforeStore?: () => Promise<unknown>,
  ): Promise<Schema> {
    // not async, so a missing schema has to reject explicitly
    if (!schema) return Promise.reject(new TypeError('schema is required'));
    return this.schemaLocks.runExclusive(schema.name, () =>
      this.createSchemaLocked(schema, imported, gRPC, instanceSync, publish, beforeStore),
    );
  }

  /**
   * Serialized with createSchemaFromAdapter() per schema name.
   * Subclasses implement deleteSchema() and must wrap it in this.
   */
  protected runSchemaExclusive<T>(
    schemaName: string,
    task: () => Promise<T>,
  ): Promise<T> {
    return this.schemaLocks.runExclusive(schemaName, task);
  }

  /**
   * Applies a schema announced by another instance (`database:create:schema`). The check
   * for a create that lost a race against a delete happens under the schema lock, after
   * whatever local work was queued before it.
   */
  applyPeerSchema(schema: ConduitSchema): Promise<Schema | undefined> {
    // set by a peer that had to re-create the row of a schema deleted under it
    const resync = (schema as { resync?: unknown }).resync === true;
    delete (schema as { resync?: unknown }).resync;
    return this.runSchemaExclusive(schema.name, async () => {
      const row = await this.declaredSchemaLookup(schema.name);
      if (isStaleSchemaSync('create', row === undefined ? undefined : !!row)) {
        ConduitGrpcSdk.Logger.warn(
          `Ignoring creation of ${schema.name} announced by another instance: it was deleted since`,
        );
        return undefined;
      }
      const created = await this.createSchemaLocked(
        reconcilePeerSchema(schema, row),
        false,
        false,
        true,
        true,
      );
      if (resync) await this.ensureSchemaStorage(schema.name, true);
      return created;
    });
  }

  private async createSchemaLocked(
    schema: ConduitSchema,
    imported: boolean,
    gRPC: boolean,
    instanceSync: boolean,
    publish: boolean,
    beforeStore?: () => Promise<unknown>,
  ): Promise<Schema> {
    this.resurrected.delete(schema.name);
    this.models = this.models || {};
    this.assignFields(schema);
    await this.updateCollectionName(schema, imported);
    await this.checkModelOwnershipAndPermissions(schema);
    await this.addExtensionsFromSchemaModel(schema, gRPC);
    stitchSchema(schema as ConduitDatabaseSchema); // @dirty-type-cast
    const schemaUpdate = this.registeredSchemas.has(schema.name);
    let createdSchema: Schema;
    try {
      createdSchema = await this._createSchemaFromAdapter(
        schema,
        !instanceSync,
        instanceSync,
        beforeStore,
      );
    } catch (e) {
      await this.restoreDeclaredModel(schema, e);
      throw e;
    }
    this.hashSchemaFields(schema as ConduitDatabaseSchema); // @dirty-type-cast
    if (!instanceSync && !schemaUpdate) {
      ConduitGrpcSdk.Metrics?.increment('registered_schemas_total', 1, {
        imported: imported ? 'true' : 'false',
      });
    }
    if (shouldPublishSchema({ instanceSync, publish })) {
      this.publishSchema(schema as ConduitDatabaseSchema); // @dirty-type-cast
    }
    return createdSchema;
  }

  /**
   * A registration that lost a create race to another owner fails when it stores its row,
   * after its model was compiled. Compiles the winner's definition again so that memory
   * matches the row (no DDL, nothing stored or published).
   */
  private async restoreDeclaredModel(schema: ConduitSchema, error: unknown) {
    const row = (error as { declaredRow?: Record<string, any> } | undefined)?.declaredRow;
    if (!row?.fields) return;
    try {
      const winner = {
        ...reconcilePeerSchema(schema as ConduitDatabaseSchema, row),
      } as ConduitDatabaseSchema;
      if (!winner.compiledFields) winner.compiledFields = winner.fields;
      this.snapshotRegisteredSchema(winner);
      await this._createSchemaFromAdapter(winner, false, true);
      this.hashSchemaFields(winner);
    } catch (restoreError) {
      ConduitGrpcSdk.Logger.error(
        `Could not restore ${schema.name} as stored by its owner: ${(restoreError as Error).message}`,
      );
    }
  }

  async createViewFromAdapter(
    viewData: {
      modelName: string;
      viewName: string;
      joinedSchemas: string[];
      query: any;
    },
    instanceSync = false,
  ) {
    await this.createView(
      viewData.modelName,
      viewData.viewName,
      viewData.joinedSchemas,
      viewData.query,
    );
    if (!instanceSync) {
      this.publishView(
        viewData.modelName,
        viewData.viewName,
        viewData.joinedSchemas,
        viewData.query,
      );
    }
  }

  abstract getCollectionName(schema: ConduitSchema): string;

  /**
   * The related schemas that do not exist and that registering a schema with these fields
   * would wait for, without a limit.
   */
  abstract missingRelatedSchemas(
    schemaName: string,
    fields: ConduitModel,
  ): Promise<string[]>;

  /**
   * Given a schema name, returns the schema adapter assigned
   * @param schemaName
   */
  getSchema(schemaName: string): ConduitSchema {
    if (this.models && this.models[schemaName]) {
      return this.models[schemaName].originalSchema;
    } else if (this.views && this.views[schemaName]) {
      return this.views[schemaName].originalSchema;
    }
    throw new ModuleError({
      ...errors.SCHEMA_NOT_FOUND,
      message: `Schema ${schemaName} not defined yet`,
    });
  }

  getSchemas(): ConduitSchema[] {
    if (!this.models) {
      return [];
    }
    const self = this;
    return Object.keys(this.models).map(modelName => {
      return self.models[modelName].originalSchema;
    });
  }

  abstract deleteSchema(
    schemaName: string,
    deleteData: boolean,
    callerModule: string,
    instanceSync?: boolean,
  ): Promise<string>;

  abstract getSchemaModel(schemaName: string): {
    model: Schema;
  };

  abstract getDatabaseType(): string;

  abstract generateId(): string;

  /** Whether the connected deployment can run multi-document transactions. */
  abstract getTransactionSupport(): Promise<TransactionSupport>;

  /**
   * Opens a transaction. Pass it to schema adapter calls through their
   * `transaction` option, then settle it with `commitTransaction` or
   * `rollbackTransaction`.
   */
  abstract beginTransaction(): Promise<DatabaseTransaction>;

  /** Commits, then runs the transaction's after-commit hooks. */
  abstract commitTransaction(transaction: DatabaseTransaction): Promise<Error[]>;

  abstract rollbackTransaction(transaction: DatabaseTransaction): Promise<void>;

  abstract createIndexes(
    schemaName: string,
    indexes: readonly ModelOptionsIndexes[],
    callerModule: string,
    options?: { privileged?: boolean },
  ): Promise<string>;

  abstract getIndexes(schemaName: string): Promise<ModelOptionsIndexes[]>;

  abstract createView(
    modelName: string,
    viewName: string,
    joinedSchemas: string[],
    query: any,
  ): Promise<void>;

  abstract deleteView(viewName: string, instanceSync?: boolean): Promise<void>;

  /**
   * Finds stale authorization views and deletes each via {@link deleteView}.
   * @param batchSize Maximum rows to process; use 0 for no limit.
   */
  async cleanUpStaleViews(
    stalenessThresholdMs: number,
    batchSize: number,
  ): Promise<void> {
    const threshold = new Date(Date.now() - stalenessThresholdMs);
    const staleQuery: Indexable = {
      $or: [
        { lastAccessedAt: { $lt: threshold } },
        { lastAccessedAt: { $exists: false }, updatedAt: { $lt: threshold } },
      ],
    };
    const limit = batchSize === 0 ? undefined : batchSize;
    const staleViews = (await this.models['Views'].findMany(staleQuery, {
      select: 'name',
      limit,
      sort: { lastAccessedAt: 1 },
    })) as { name: string }[];

    const failed: string[] = [];
    let firstError: Error | undefined;

    for (const view of staleViews) {
      await this.deleteView(view.name).catch((err: Error) => {
        failed.push(view.name);
        if (!firstError) firstError = err;
      });
    }

    const deletedCount = staleViews.length - failed.length;
    if (deletedCount > 0) {
      ConduitGrpcSdk.Logger.info(
        `Deleted ${deletedCount} stale view(s) (batch queried: ${staleViews.length})`,
      );
    }
    if (failed.length > 0) {
      ConduitGrpcSdk.Logger.warn(
        `Failed to delete ${failed.length}/${
          staleViews.length
        } stale views: ${failed.join(', ')}`,
      );
      ConduitGrpcSdk.Logger.error(firstError!);
    }
  }

  /**
   * Throttled update of Views.lastAccessedAt (interval from module config).
   */
  async touchViewAccess(viewName: string): Promise<void> {
    const cfg = ConfigController.getInstance().config as Config | undefined;
    const accessUpdateIntervalMs =
      cfg?.viewCleanup?.accessUpdateIntervalMs ?? 60 * 60 * 1000;
    const now = Date.now();
    const lastTouch = this.viewAccessTimestamps.get(viewName) ?? 0;
    if (now - lastTouch <= accessUpdateIntervalMs) {
      return;
    }
    this.viewAccessTimestamps.set(viewName, now);
    const viewsModel = this.models['Views'];
    if (!viewsModel) return;
    const view = await viewsModel.findOne({ name: viewName });
    if (view) {
      await viewsModel.findByIdAndUpdate(view._id, {
        lastAccessedAt: new Date(now),
      });
    }
  }

  /** Drops the access-throttle entry of a deleted view, so the map does not grow with every view ever created. */
  forgetViewAccess(viewName: string) {
    this.viewAccessTimestamps.delete(viewName);
  }

  /** Notifies other database instances to drop an authorization view from in-memory caches. */
  protected publishViewDeletion(viewName: string) {
    this.grpcSdk.bus?.publish('database:delete:view', viewName);
  }

  abstract deleteIndexes(schemaName: string, indexNames: string[]): Promise<string>;

  abstract execRawQuery(
    schemaName: string,
    rawQuery: RawMongoQuery | RawSQLQuery,
    response?: ResponseCollector,
  ): Promise<any>;

  getVectorCapabilities(schemaName?: string): Promise<VectorCapabilities> {
    void schemaName;
    return Promise.resolve(unsupportedVectorCapabilities(this.getDatabaseType()));
  }

  createVectorIndex(schemaName: string, index: VectorIndexDefinition): Promise<string> {
    void schemaName;
    void index;
    throw new ModuleError({
      ...errors.VECTOR_UNSUPPORTED,
      message: `${this.getDatabaseType()} does not support vector indexes`,
    });
  }

  getVectorIndexes(schemaName: string): Promise<VectorIndexDefinition[]> {
    void schemaName;
    return Promise.resolve([]);
  }

  deleteVectorIndex(schemaName: string, indexName: string): Promise<string> {
    void schemaName;
    void indexName;
    throw new ModuleError({
      ...errors.VECTOR_UNSUPPORTED,
      message: `${this.getDatabaseType()} does not support vector indexes`,
    });
  }

  protected async applyDeclaredVectorIndexes(
    schemaName: string,
    isInstanceSync: boolean,
  ): Promise<void> {
    if (isInstanceSync) return;
    const declared = declaredVectorIndexes(this.models[schemaName]?.originalSchema ?? {});
    if (!declared.length) return;
    const capabilities = await this.getVectorCapabilities(schemaName);
    if (!capabilities.indexing) return;
    for (const index of declared) {
      await this.createVectorIndex(schemaName, index);
    }
  }

  vectorSearch(request: VectorSearchInput): Promise<VectorSearchResult[]> {
    void request;
    throw new ModuleError({
      ...errors.VECTOR_UNSUPPORTED,
      message: `${this.getDatabaseType()} does not support vector search`,
    });
  }

  /** Destructive: may drop/re-type columns. Only for schemas a user edited through the admin API. */
  abstract syncSchema(name: string): Promise<void>;

  /** Non-destructive sync of a module-owned schema (see SequelizeAdapter.migrateSchema). */
  abstract migrateSchema(name: string): Promise<void>;

  /** Whether the table or collection of that name exists. */
  abstract tableExists(collectionName: string): Promise<boolean>;

  /**
   * SQL only. The columns of the table that the schema has or had, those it no longer has
   * included, which of the latter are of another type than the fields ask for, and the
   * columns of the fields that the table lacks.
   */
  compareWithTable(
    schema: { name: string; collectionName: string; modelOptions: ConduitSchemaOptions },
    fields: ConduitModel,
  ): Promise<{ columns: string[]; conflicts: string[]; missing: string[] }> {
    void schema;
    void fields;
    return Promise.resolve({ columns: [], conflicts: [], missing: [] });
  }

  /** SQL only. Lists (and with `apply` drops) redundant unique constraints. */
  async dedupeUniqueConstraints(
    apply: boolean,
  ): Promise<{ redundant: string[]; dropped: string[]; failed: string[] }> {
    void apply;
    return { redundant: [], dropped: [], failed: [] };
  }

  fixDatabaseSchemaOwnership(schema: ConduitSchema) {
    const dbSchemas = ['CustomEndpoints', '_PendingSchemas', 'MigratedSchemas', 'Views'];
    if (dbSchemas.includes(schema.name)) {
      schema.ownerModule = 'database';
    }
  }

  async checkModelOwnership(schema: ConduitSchema) {
    this.fixDatabaseSchemaOwnership(schema);
    if (schema.name === '_DeclaredSchema') return true;

    const model = await this.models['_DeclaredSchema'].findOne(
      { name: schema.name },
      { readPreference: 'primary' },
    );
    return mayStoreOverDeclaredSchema(model, schema.ownerModule);
  }

  async compareAndStoreMigratedSchema(schema: ConduitSchema) {
    if (['_DeclaredSchema', 'MigratedSchemas'].includes(schema.name)) {
      return;
    }
    const storedSchema = await this.models['_DeclaredSchema'].findOne(
      {
        name: schema.name,
      },
      { readPreference: 'primary' },
    );
    if (isNil(storedSchema)) {
      return;
    }
    if (isEqual(schema.fields, storedSchema.fields)) {
      return;
    }
    const lastMigratedSchemas = await this.models['MigratedSchemas'].findMany(
      { name: storedSchema.name },
      { skip: 1, sort: { version: -1 }, readPreference: 'primary' },
    );
    const lastVersion =
      lastMigratedSchemas.length === 0 ? 0 : lastMigratedSchemas[0].version;
    await this.models['MigratedSchemas'].create({
      name: storedSchema.name,
      ownerModule: storedSchema.ownerModule,
      version: lastVersion + 1,
      schema: storedSchema,
    });
  }

  async defineAuthorizationResource(name: string): Promise<void> {
    await this.grpcSdk.authorization!.defineResource({
      name,
      relations: [
        { name: 'owner', resourceType: ['User', '*'] },
        { name: 'reader', resourceType: ['User', '*'] },
        { name: 'editor', resourceType: ['User', '*'] },
      ],
      permissions: [
        {
          name: 'read',
          roles: [
            'reader',
            'reader->read',
            'editor',
            'editor->read',
            'owner',
            'owner->read',
          ],
        },
        { name: 'edit', roles: ['editor', 'editor->edit', 'owner', 'owner->edit'] },
        {
          name: 'delete',
          roles: ['editor', 'editor->delete', 'owner', 'owner->delete'],
        },
      ],
    });
  }

  /** Rejects when any definition failed (after trying all), so the caller can retry. */
  async registerAuthorizationDefinitions() {
    const models = await this.models!['_DeclaredSchema'].findMany(
      {
        'modelOptions.conduit.authorization.enabled': true,
      },
      { readPreference: 'primary' },
    );
    let firstError: unknown;
    let failed = 0;
    for (const model of models) {
      try {
        await this.defineAuthorizationResource(model.name);
      } catch (err) {
        failed++;
        firstError ??= err;
      }
    }
    if (failed > 0) {
      throw new Error(
        `${failed}/${models.length} definitions failed: ${
          firstError instanceof Error ? firstError.message : String(firstError)
        }`,
      );
    }
  }

  /**
   * Runs registerAuthorizationDefinitions until it succeeds (while authorization is
   * available). Never rejects.
   */
  requestAuthorizationDefinitions(): Promise<void> {
    this.authorizationSync ??= new AuthorizationDefinitionSync({
      register: () => this.registerAuthorizationDefinitions(),
      isAvailable: () => this.grpcSdk.isAvailable('authorization'),
      sleep: ms =>
        new Promise<void>(resolve => {
          setTimeout(resolve, ms).unref();
        }),
      log: message => ConduitGrpcSdk.Logger.warn(message),
    });
    return this.authorizationSync.request();
  }

  /** A definition is missing: the next authorization up-edge registers them again. */
  invalidateAuthorizationDefinitions() {
    this.authorizationSync?.invalidate();
  }

  get authorizationDefinitionsRegistered() {
    return this.authorizationSync?.isRegistered ?? false;
  }

  private async declaredSchemas(): Promise<_ConduitSchema[]> {
    const rows = await this.models!['_DeclaredSchema'].findMany(
      {
        $or: [
          {
            parentSchema: '',
          },
          {
            parentSchema: null,
          },
          { parentSchema: { $exists: false } },
        ],
      },
      { readPreference: 'primary' },
    );
    // system schemas are registered by every instance itself
    return rows.filter(
      (row: _ConduitSchema) => !DATABASE_SYSTEM_SCHEMA_NAME_SET.has(row.name),
    );
  }

  /**
   * Applies what peers stored or deleted between recoverSchemasFromDatabase() and the
   * subscription to their announcements. Without it this instance would keep the older
   * definition and drop the fields it does not know from every write.
   */
  async applyMissedSchemas(): Promise<void> {
    const rows = await this.declaredSchemas();
    const declared = new Set(rows.map(row => row.name));
    for (const name of this.recoveredSchemas.keys()) {
      if (declared.has(name) || !this.models[name]) continue;
      await this.deleteSchema(name, false, 'database', true);
    }
    for (const row of rows) {
      if (this.recoveredSchemas.get(row.name) === declaredVersion(row)) continue;
      try {
        await this.applyPeerSchema(row as unknown as ConduitSchema); // @dirty-type-cast
      } catch (e) {
        ConduitGrpcSdk.Logger.error(
          `Failed to synchronize schema ${row.name}: ${(e as Error).message}`,
        );
      }
    }
    this.recoveredSchemas.clear();
  }

  async recoverSchemasFromDatabase() {
    const rows = await this.declaredSchemas();
    this.recoveredSchemas = new Map(rows.map(row => [row.name, declaredVersion(row)]));
    const models = rows
      .map((model: _ConduitSchema) => {
        const schema = new ConduitSchema(
          model.name,
          model.fields,
          model.modelOptions,
          model.collectionName,
        );
        schema.ownerModule = model.ownerModule;
        (schema as ConduitDatabaseSchema).extensions = model.extensions; // @dirty-type-cast
        (schema as ConduitDatabaseSchema).compiledFields = model.compiledFields; // @dirty-type-cast
        return schema;
      })
      .map((model: ConduitSchema) => {
        return this.createSchemaFromAdapter(
          model,
          !!model.modelOptions.conduit?.imported,
          true,
          true,
        );
      });

    await Promise.all(models);
  }

  /** They read the table of the schema, and mean nothing without it. */
  protected async deleteViewsOf(schemaName: string): Promise<void> {
    for (const [key, value] of Object.entries(this.views)) {
      if (value.originalSchema.name === schemaName) {
        await this.deleteView(key);
      }
    }
  }

  async recoverViewsFromDatabase() {
    let views = await this.models!['Views'].findMany({}, { readPreference: 'primary' });
    views = views.map((view: IView) => {
      if (!this.models[view.originalSchema]) {
        // left behind by a schema that was deleted
        return this.deleteView(view.name, true);
      }
      return this.createView(
        view.originalSchema,
        view.name,
        view.joinedSchemas,
        view.query,
      );
    });
    await Promise.all(views);
  }

  setSchemaExtension(
    schemaName: string,
    extOwner: string,
    extFields: ConduitModel,
  ): Promise<Schema> {
    const baseSchema = this.getSchema(schemaName);
    if (
      !baseSchema.modelOptions.conduit ||
      !baseSchema.modelOptions.conduit.permissions ||
      !baseSchema.modelOptions.conduit.permissions.extendable
    ) {
      throw new ModuleError({
        ...errors.SCHEMA_NOT_EXTENDABLE,
        message: `Schema ${schemaName} is not extendable`,
      });
    }
    // Hacky input type conversion, clean up input flow types asap // @dirty-type-cast
    const schema: ConduitDatabaseSchema = baseSchema as ConduitDatabaseSchema;
    if (!schema.extensions) {
      schema.extensions = [];
    }
    if (!schema.compiledFields) {
      // could technically be empty, repeated in stitchSchema() call from createSchemaFromAdapter()
      schema.compiledFields = JSON.parse(JSON.stringify(schema.fields));
    }
    validateExtensionFields(schema, extFields, extOwner);
    const extIndex = schema.extensions.findIndex(ext => ext.ownerModule === extOwner);
    const extFieldsCount = Object.keys(extFields).length;
    if (extIndex === -1 && extFieldsCount === 0) {
      return Promise.resolve(schema as unknown as Schema); // @dirty-type-cast
    } else if (extIndex === -1) {
      const date = new Date(); // TODO FORMAT
      // Create Extension
      schema.extensions.push({
        fields: extFields,
        ownerModule: extOwner,
        createdAt: date,
        updatedAt: date,
      });
    } else {
      if (extFieldsCount === 0) {
        // Remove Extension
        schema.extensions.splice(extIndex, 1);
      } else {
        // Update Extension
        schema.extensions[extIndex].fields = extFields;
        schema.extensions[extIndex].updatedAt = new Date(); // TODO FORMAT
      }
    }
    return this.createSchemaFromAdapter(schema);
  }

  /**
   * Publishes schema types for Database (multi-instance) and Hermes synchronization
   * @param {ConduitDatabaseSchema} schema
   */
  publishSchema(schema: ConduitDatabaseSchema) {
    // @dirty-type-cast
    this.grpcSdk.bus!.publish(
      'database:create:schema',
      JSON.stringify({
        ...schema,
        fieldHash: this.models[schema.name].fieldHash,
        // peers must make sure the storage is there, see saveSchemaToDatabase
        ...(this.resurrected.delete(schema.name) ? { resync: true } : {}),
      }),
    );
  }

  /**
   * Publishes view for Database (multi-instance) synchronization
   */
  publishView(modelName: string, viewName: string, joinedSchemas: string[], query: any) {
    // @dirty-type-cast
    this.grpcSdk.bus!.publish(
      'database:create:view',
      JSON.stringify({
        modelName,
        viewName,
        joinedSchemas,
        query,
      }),
    );
  }

  /**
   * Makes sure the table/collection (and the indexes the adapter creates with it) of a
   * registered schema exists, without touching `_DeclaredSchema`. Idempotent.
   * `withIndexes: false` is for callers that create the declared indexes themselves next.
   */
  protected abstract ensureSchemaStorage(
    schemaName: string,
    withIndexes: boolean,
  ): Promise<void>;

  protected abstract connect(): void;

  protected abstract ensureConnected(): Promise<void>;

  /**
   * Checks whether DeclaredSchema collection name is unprefixed
   */
  protected abstract hasLegacyCollections(): Promise<boolean>;

  abstract guaranteeView(viewName: string): Promise<T>;

  protected abstract _createSchemaFromAdapter(
    schema: ConduitSchema,
    saveToDb: boolean,
    instanceSync: boolean,
    beforeStore?: () => Promise<unknown>,
  ): Promise<Schema>;

  protected snapshotRegisteredSchema(schema: ConduitSchema) {
    this.registeredSchemas.set(
      schema.name,
      Object.freeze(JSON.parse(JSON.stringify(schema))),
    );
  }

  protected async persistIndexesAndPublish(args: {
    schemaName: string;
    originalSchema: ConduitDatabaseSchema;
    applied?: ModelOptionsIndexes[];
    droppedNames?: string[];
  }): Promise<boolean> {
    if (!this.models['_DeclaredSchema']) return false;
    const persisted = await persistDeclaredSchemaIndexes({
      declaredSchemaModel: this.models['_DeclaredSchema'],
      schemaName: args.schemaName,
      originalSchema: args.originalSchema,
      applied: args.applied,
      droppedNames: args.droppedNames,
    });
    if (persisted) this.publishSchema(args.originalSchema);
    return persisted;
  }

  /** Refuses to replace the row of another owner, and keeps what only the row knows. */
  private prepareToReplace(row: Indexable, schema: ConduitSchema) {
    // a peer may have stored the row since the ownership check ran
    if (!mayStoreOverDeclaredSchema(row, schema.ownerModule)) {
      // lets the caller restore the winner's model
      throw Object.assign(new ModuleError(errors.SCHEMA_NOT_OWNED), { declaredRow: row });
    }
    schema.modelOptions.indexes = keepDeclaredIndexExtras(
      schema.modelOptions.indexes ?? [],
      row.modelOptions?.indexes,
      indexNameCollection(schema),
    );
  }

  /**
   * Stores the declared schema. A peer can create the row between our read and our create
   * (unique violation on `name`) or delete it between our read and our update; in both
   * cases the row is read again and acted on. The write replaces the whole row, so with
   * concurrent registrations of different versions the last write wins.
   */
  protected async saveSchemaToDatabase(schema: ConduitSchema) {
    if (schema.name === '_DeclaredSchema') return;
    const declared = this.models['_DeclaredSchema'];
    const maxAttempts = 3;
    for (let attempt = 1; ; attempt++) {
      const last = attempt >= maxAttempts;
      const model = await declared.findOne(
        { name: schema.name },
        { readPreference: 'primary' },
      );
      const fields = {
        name: schema.name,
        fields: schema.fields,
        parentSchema: schema.parentSchema,
        extensions: (schema as ConduitDatabaseSchema).extensions, // @dirty-type-cast
        compiledFields: (schema as ConduitDatabaseSchema).compiledFields, // @dirty-type-cast
        modelOptions: schema.modelOptions,
        ownerModule: schema.ownerModule,
        collectionName: schema.collectionName,
      };
      if (model) {
        this.prepareToReplace(model, schema);
        let updated: unknown;
        try {
          updated = await declared.findByIdAndUpdate(model._id, fields);
        } catch (e) {
          // a peer updated the row at the same time; nothing of ours was written
          if (!last && isDeadlockError(e)) continue;
          // a failure is only "the peer deleted it" if the row is gone now
          if (last || (await this.declaredSchemaRow(schema.name))) throw e;
        }
        if (updated) return;
        if (last) {
          throw new ModuleError(
            errors.SCHEMA_OPERATION_FAILED,
            `Schema ${schema.name} was deleted while it was being updated`,
          );
        }
        ConduitGrpcSdk.Logger.warn(
          `Schema ${schema.name} was deleted by another instance while it was being updated, storing it again`,
        );
        await this.resurrect(schema.name);
        continue;
      }
      if (attempt === 1 && this.registeredSchemas?.has(schema.name)) {
        // known here, declared nowhere: deleted between our table sync and this read
        await this.resurrect(schema.name);
      }
      try {
        await declared.create(fields);
        return;
      } catch (e) {
        // A peer registered the same schema first. A unique violation with no row under
        // this name comes from another schema owning the collection name: a real error.
        if (
          last ||
          !isUniqueViolationError(e) ||
          !(await this.declaredSchemaRow(schema.name))
        ) {
          throw e;
        }
        ConduitGrpcSdk.Logger.warn(
          `Schema ${schema.name} was stored by another instance first, updating it`,
        );
      }
    }
  }

  /**
   * A concurrent delete with data drops the table before it removes the row, voiding this
   * registration's table sync. The registration wins: the storage is created again
   * before the row, and the next publish tells peers to check theirs.
   */
  private async resurrect(schemaName: string) {
    await this.ensureSchemaStorage(schemaName, false);
    this.resurrected.add(schemaName);
  }

  /**
   * Whether a schema is declared in the database, the truth every replica shares;
   * `undefined` while `_DeclaredSchema` itself is not registered yet or cannot be read.
   */
  async isSchemaDeclared(schemaName: string): Promise<boolean | undefined> {
    const row = await this.declaredSchemaLookup(schemaName);
    return row === undefined ? undefined : !!row;
  }

  /**
   * The `_DeclaredSchema` row (`null`: none), to tell whether a peer's message is stale.
   * A failed or slow read gives `undefined` (unknown, the message is applied) instead of
   * throwing, and is bounded so it does not hold the per-name lock for the whole
   * database timeout.
   */
  private async declaredSchemaLookup(
    schemaName: string,
  ): Promise<Record<string, any> | null | undefined> {
    if (!this.models?.['_DeclaredSchema']) return undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      const read = this.declaredSchemaRow(schemaName);
      const limit = this.maxConnTimeoutMs;
      if (!(limit > 0)) return (await read) ?? null;
      read.catch(() => undefined); // the race loser must not become an unhandled rejection
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${limit}ms`)), limit);
        timer.unref();
      });
      const row = await Promise.race([read, timeout]);
      this.declaredLookupWarned = false;
      return row ?? null;
    } catch (e) {
      if (!this.declaredLookupWarned) {
        this.declaredLookupWarned = true;
        ConduitGrpcSdk.Logger.warn(
          `Could not look up the declared schema ${schemaName} (${(e as Error).message}); applying the change announced by another instance as is`,
        );
      }
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async declaredSchemaRow(schemaName: string) {
    return this.models['_DeclaredSchema'].findOne(
      { name: schemaName },
      { readPreference: 'primary' },
    );
  }

  protected addSchemaPermissions(schema: ConduitSchema) {
    const defaultPermissions: NonNullable<
      NonNullable<ConduitSchema['modelOptions']['conduit']>['permissions']
    > = {
      extendable: true,
      canCreate: true,
      canModify: 'Everything',
      canDelete: true,
    };

    if (isNil(schema.modelOptions.conduit)) schema.modelOptions.conduit = {};

    schema.modelOptions.conduit.permissions = {
      ...defaultPermissions,
      ...schema.modelOptions.conduit.permissions,
    };
    return schema;
  }

  private assignFields(schema: ConduitSchema) {
    if (!Object(schema.modelOptions).hasOwnProperty('timestamps')) {
      schema.modelOptions.timestamps = true;
    }
    const fields = {
      _id: { type: TYPE.ObjectId, required: true, unique: true },
    };
    if (schema.modelOptions.timestamps) {
      Object.assign(fields, {
        createdAt: { type: TYPE.Date, required: false },
        updatedAt: { type: TYPE.Date, required: false },
      });
    }
    Object.assign(schema.fields, fields);
  }

  private async updateCollectionName(schema: ConduitSchema, imported: boolean) {
    if (imported) {
      this.foreignSchemaCollections.delete(schema.collectionName);
    } else {
      let collectionName = this.getCollectionName(schema);
      if (!this.legacyDeployment && !this.models['_DeclaredSchema']) {
        collectionName = collectionName.startsWith('_')
          ? `cnd${collectionName}`
          : `cnd_${collectionName}`;
      } else if (schema.name !== '_DeclaredSchema') {
        const declaredSchema = await this.models['_DeclaredSchema'].findOne(
          { name: schema.name },
          { readPreference: 'primary' },
        );
        if (!declaredSchema) {
          if (!collectionName.startsWith('cnd_')) {
            collectionName = collectionName.startsWith('_')
              ? `cnd${collectionName}`
              : `cnd_${collectionName}`;
          }
        } else {
          // recover collection name from DeclaredSchema
          collectionName = declaredSchema.collectionName;
        }
      }
      (schema as _ConduitSchema).collectionName = collectionName; // @dirty-type-cast
    }
  }

  private async checkModelOwnershipAndPermissions(schema: ConduitSchema) {
    const owned = await this.checkModelOwnership(schema);
    if (!owned) {
      throw new ModuleError(errors.SCHEMA_NOT_OWNED);
    }
    this.addSchemaPermissions(schema);
  }

  private async addExtensionsFromSchemaModel(schema: ConduitSchema, gRPC: boolean) {
    if (schema.name !== '_DeclaredSchema' && gRPC) {
      const schemaModel = await this.getSchemaModel('_DeclaredSchema').model.findOne(
        {
          name: schema.name,
        },
        { readPreference: 'primary' },
      );
      if (schemaModel?.extensions?.length > 0) {
        (schema as _ConduitSchema).extensions = schemaModel.extensions; // @dirty-type-cast
      }
    }
  }

  private hashSchemaFields(schema: ConduitDatabaseSchema) {
    return (this.models[schema.name].fieldHash = ObjectHash.sha1(schema.compiledFields));
  }
}
