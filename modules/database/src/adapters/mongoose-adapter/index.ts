import { ClientSession, ConnectOptions, mongo, Mongoose, Types } from 'mongoose';
import type { IndexSpecification } from 'mongodb';
import { MongooseSchema } from './MongooseSchema.js';
import { schemaConverter } from './SchemaConverter.js';
import {
  ConduitGrpcSdk,
  ConduitSchema,
  ModelOptionsIndexes,
  MongoIndexType,
  RawMongoQuery,
  VectorCapabilities,
  VectorIndexDefinition,
  VectorSearchInput,
  VectorSearchResult,
} from '@conduitplatform/grpc-sdk';
import { DatabaseAdapter } from '../DatabaseAdapter.js';
import {
  DatabaseTransaction,
  TransactionSupport,
} from '../../transactions/DatabaseTransaction.js';
import { topologyFromHello } from '../../realtime/topology.js';
import {
  validateFieldChanges,
  validateFieldConstraints,
  mongoVectorCapabilities,
  fromMongoVectorIndex,
  toMongoVectorIndexDefinition,
  assertVectorSearchAccess,
  completeVectorSearch,
  declaredVectorIndexes,
  mergeVectorIndexes,
  planMongoVectorSearch,
  bindVectorIndexToField,
  planMongoVectorIndexCreate,
  assertMongoVectorSearchIndexDropTarget,
} from '../utils/index.js';
import {
  assertUniqueIndexPrivilege,
  bindDeclaredIndexesToLive,
  ensureIndexName,
  findLiveIndex,
  indexNameCollection,
  isIndexAlreadyExistsError,
  isIndexKeySpecsConflictError,
  isMongoNamespaceMissingError,
  liveIndexFromMongo,
  liveNameConflictAllowsReuse,
  mapCompatibleToMongo,
  mongoAllowsIndexType,
  normalizeIndexTypes,
  overlayDeclaredOnLive,
  removeIndexFromSchemaFields,
  toMutableIndexes,
  validateIndexFields,
} from '../utils/indexes.js';
import pluralize from '../../utils/pluralize.js';
import { mongoSchemaConverter } from '../../introspection/mongoose/utils.js';
import { checkIfMongoOptions } from './utils.js';
import {
  ConduitDatabaseSchema,
  introspectedSchemaCmsOptionsDefaults,
} from '../../interfaces/index.js';
import { isArray, isEqual } from 'lodash-es';
import { parseSchema } from 'mongodb-schema';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';
import type { ResponseCollector } from '../utils/responseSize.js';
import { isStaleSchemaSync } from '../../utils/schemaPublishing.js';

const VIEW_LOCK_TTL_MS = 60_000;
const VIEW_READINESS_TIMEOUT_MS = 5_000;
const VIEW_READINESS_POLL_MS = 50;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type ViewReadinessStatus = 'ready' | 'waiting' | 'needs_reconcile';

export class MongooseAdapter extends DatabaseAdapter<MongooseSchema> {
  connected: boolean = false;
  mongoose: Mongoose;
  connectionString: string;
  options: ConnectOptions = {
    minPoolSize: 5,
    connectTimeoutMS: this.maxConnTimeoutMs,
    serverSelectionTimeoutMS: this.maxConnTimeoutMs,
  };
  private pendingViewCreations = new Map<string, Promise<void>>();
  private transactionsSupported = false;

  constructor(connectionString: string) {
    super();
    this.connectionString = connectionString;
    this.mongoose = new Mongoose();
  }

  async retrieveForeignSchemas(): Promise<void> {
    const declaredSchemas = await this.getSchemaModel('_DeclaredSchema').model.findMany(
      {},
      { readPreference: 'primary' },
    );
    const collectionNames: string[] = [];
    (await this.mongoose.connection?.db?.listCollections()?.toArray())?.forEach(c =>
      collectionNames.push(c.name),
    );
    const declaredSchemaCollectionName =
      this.models['_DeclaredSchema'].originalSchema.collectionName;
    for (const collection of collectionNames) {
      if (collection === declaredSchemaCollectionName) continue;
      const collectionInDeclaredSchemas = (declaredSchemas as unknown as ConduitSchema[]) // @dirty-type-cast
        .some((declaredSchema: ConduitSchema) => {
          if (declaredSchema.collectionName && declaredSchema.collectionName !== '') {
            return declaredSchema.collectionName === collection;
          } else {
            return pluralize(declaredSchema.name) === collection;
          }
        });
      if (!collectionInDeclaredSchemas) {
        this.foreignSchemaCollections.add(collection);
      }
    }
  }

  async createView(
    modelName: string,
    viewName: string,
    joinedSchemas: string[],
    query: any,
  ): Promise<void> {
    if (this.views[viewName] && isEqual(this.views[viewName]?.viewQuery, query)) {
      return;
    }

    const pending = this.pendingViewCreations.get(viewName);
    if (pending) {
      await pending;
      if (this.views[viewName] && isEqual(this.views[viewName]?.viewQuery, query)) {
        return;
      }
    }

    const promise = this.runCreateViewLocked(
      modelName,
      viewName,
      joinedSchemas,
      query,
    ).finally(() => this.pendingViewCreations.delete(viewName));
    this.pendingViewCreations.set(viewName, promise);
    return promise;
  }

  private static viewLockResource(viewName: string): string {
    return `view:${viewName}`;
  }

  private async runCreateViewLocked(
    modelName: string,
    viewName: string,
    joinedSchemas: string[],
    query: any,
  ): Promise<void> {
    const state = this.grpcSdk.state;
    if (!state) {
      throw new ModuleError(
        errors.VIEW_OPERATION_FAILED,
        'State manager not initialized; cannot create view safely',
      );
    }

    const resource = MongooseAdapter.viewLockResource(viewName);
    const lock = await state.tryAcquireLock(resource, VIEW_LOCK_TTL_MS);
    if (lock) {
      try {
        await this.createViewLocked(modelName, viewName, joinedSchemas, query);
        return;
      } finally {
        await state.releaseLock(lock);
      }
    }

    const ready = await this.waitForViewReadiness(
      modelName,
      viewName,
      joinedSchemas,
      query,
    );
    if (ready) {
      return;
    }

    return this.waitForViewOrCreateWhenUnlocked(
      state,
      resource,
      modelName,
      viewName,
      joinedSchemas,
      query,
    );
  }

  private async waitForViewOrCreateWhenUnlocked(
    state: NonNullable<ConduitGrpcSdk['state']>,
    resource: string,
    modelName: string,
    viewName: string,
    joinedSchemas: string[],
    query: any,
  ): Promise<void> {
    const deadline = Date.now() + VIEW_LOCK_TTL_MS;

    while (Date.now() < deadline) {
      const readiness = await this.assessViewReadinessOnce(modelName, viewName, query);
      if (readiness === 'ready') {
        return;
      }

      const lock = await state.tryAcquireLock(resource, VIEW_LOCK_TTL_MS);
      if (lock) {
        try {
          await this.createViewLocked(modelName, viewName, joinedSchemas, query);
          return;
        } finally {
          await state.releaseLock(lock);
        }
      }

      await sleep(VIEW_READINESS_POLL_MS);
    }

    throw new ModuleError(
      errors.VIEW_OPERATION_FAILED,
      `Timed out waiting to create view ${viewName} after ${VIEW_LOCK_TTL_MS}ms`,
    );
  }

  private async waitForViewReadiness(
    modelName: string,
    viewName: string,
    _joinedSchemas: string[],
    query: any,
    timeoutMs: number = VIEW_READINESS_TIMEOUT_MS,
  ): Promise<boolean> {
    if (!this.models[modelName]) {
      throw new ModuleError({
        ...errors.SCHEMA_NOT_FOUND,
        message: `Model ${modelName} not found`,
      });
    }

    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const readiness = await this.assessViewReadinessOnce(modelName, viewName, query);
      if (readiness === 'ready') {
        return true;
      }
      if (readiness === 'needs_reconcile') {
        return false;
      }

      await sleep(VIEW_READINESS_POLL_MS);
    }

    return false;
  }

  private async assessViewReadinessOnce(
    modelName: string,
    viewName: string,
    query: any,
  ): Promise<ViewReadinessStatus> {
    if (!this.models[modelName]) {
      throw new ModuleError({
        ...errors.SCHEMA_NOT_FOUND,
        message: `Model ${modelName} not found`,
      });
    }

    if (this.views[viewName] && isEqual(this.views[viewName]?.viewQuery, query)) {
      return 'ready';
    }

    const model = this.models[modelName];
    const viewOn = model.originalSchema.collectionName;
    const pipeline = this.parseViewPipeline(query);

    const metadata = await this.models['Views'].findOne(
      { name: viewName },
      { readPreference: 'primary' },
    );

    if (metadata && !isEqual(metadata.query, query)) {
      return 'needs_reconcile';
    }

    if (metadata && isEqual(metadata.query, query)) {
      const namespaceExists = await this.mongoViewNamespaceExists(viewName);
      if (namespaceExists) {
        const definition = await this.readMongoViewDefinition(viewName);
        if (!definition || !this.viewDefinitionMatches(definition, viewOn, pipeline)) {
          return 'needs_reconcile';
        }
        this.buildViewModel(modelName, viewName, query);
        return 'ready';
      }
    }

    return 'waiting';
  }

  private parseViewPipeline(query: any): object[] {
    const raw = query.mongoQuery;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  }

  private async mongoViewNamespaceExists(viewName: string): Promise<boolean> {
    const collections = await this.mongoose.connection
      .db!.listCollections({ name: viewName })
      .toArray();
    return collections.length > 0;
  }

  private async readMongoViewDefinition(viewName: string): Promise<{
    viewOn: string;
    pipeline: object[];
  } | null> {
    const collections = await this.mongoose.connection
      .db!.listCollections({ name: viewName })
      .toArray();
    if (!collections.length) {
      return null;
    }
    const options = (
      collections[0] as { options?: { viewOn?: string; pipeline?: object[] } }
    ).options;
    if (!options?.viewOn) {
      return null;
    }
    return {
      viewOn: options.viewOn,
      pipeline: options.pipeline ?? [],
    };
  }

  private clearStaleLocalViewModel(viewName: string): void {
    if (this.mongoose.models[viewName] && !this.views[viewName]) {
      this.mongoose.connection.deleteModel(viewName);
    }
  }

  private buildViewModel(
    modelName: string,
    viewName: string,
    query: any,
  ): MongooseSchema {
    const model = this.models[modelName];
    const orgSchema = Object.assign({}, model.schema);
    const newSchema: ConduitSchema = new ConduitSchema(
      viewName,
      orgSchema.fields,
      orgSchema.modelOptions,
      viewName,
    );
    this.clearStaleLocalViewModel(viewName);
    const viewModel = new MongooseSchema(
      this.grpcSdk,
      this.mongoose,
      newSchema as ConduitSchema,
      model.originalSchema,
      this,
      true,
      query,
    );
    this.views[viewName] = viewModel;
    return viewModel;
  }

  private viewDefinitionMatches(
    definition: { viewOn: string; pipeline: object[] } | null,
    viewOn: string,
    pipeline: object[],
  ): boolean {
    if (!definition) {
      return false;
    }
    return definition.viewOn === viewOn && isEqual(definition.pipeline, pipeline);
  }

  private isNamespaceExistsError(error: unknown): boolean {
    const err = error as { code?: number; codeName?: string; message?: string };
    if (err?.codeName === 'NamespaceExists' || err?.code === 48) {
      return true;
    }
    return /namespace exists/i.test(err?.message ?? '');
  }

  private async reconcileStaleView(viewName: string): Promise<void> {
    if (this.views[viewName]) {
      await this.views[viewName].model.collection.drop().catch((e: Error) => {
        if (!e.message.includes('ns not found')) throw e;
      });
    } else {
      const namespaceExists = await this.mongoViewNamespaceExists(viewName);
      if (namespaceExists) {
        const definition = await this.readMongoViewDefinition(viewName);
        if (!definition) {
          throw new ModuleError({
            ...errors.VIEW_CONFLICT,
            message: `Collection ${viewName} exists but is not a MongoDB view`,
          });
        }
        await this.mongoose.connection.db!.dropCollection(viewName).catch((e: Error) => {
          if (!e.message.includes('ns not found')) throw e;
        });
      }
    }

    await this.models['Views'].deleteOne({ name: viewName });
    delete this.views[viewName];
    if (this.mongoose.models[viewName]) {
      this.mongoose.connection.deleteModel(viewName);
    }
  }

  private async ensurePhysicalMongoView(
    viewName: string,
    viewOn: string,
    pipeline: object[],
  ): Promise<void> {
    try {
      await this.mongoose.connection.db!.createCollection(viewName, {
        viewOn,
        pipeline,
      });
    } catch (error) {
      if (!this.isNamespaceExistsError(error)) {
        throw error;
      }

      const definition = await this.readMongoViewDefinition(viewName);
      if (this.viewDefinitionMatches(definition, viewOn, pipeline)) {
        return;
      }

      await this.reconcileStaleView(viewName);
      await this.mongoose.connection.db!.createCollection(viewName, {
        viewOn,
        pipeline,
      });
    }
  }

  private async upsertViewMetadata(
    viewName: string,
    modelName: string,
    joinedSchemas: string[],
    query: any,
  ): Promise<void> {
    await this.models['Views'].model.updateOne(
      { name: viewName },
      {
        $set: {
          originalSchema: modelName,
          joinedSchemas: [...new Set(joinedSchemas.concat(modelName))],
          query,
          lastAccessedAt: new Date(),
        },
      },
      { upsert: true },
    );
  }

  private async createViewLocked(
    modelName: string,
    viewName: string,
    joinedSchemas: string[],
    query: any,
  ): Promise<void> {
    if (!this.models[modelName]) {
      throw new ModuleError({
        ...errors.SCHEMA_NOT_FOUND,
        message: `Model ${modelName} not found`,
      });
    }

    const existingView = this.views[viewName];
    if (existingView && isEqual(existingView.viewQuery, query)) {
      return;
    }

    const model = this.models[modelName];
    const viewOn = model.originalSchema.collectionName;
    const pipeline = this.parseViewPipeline(query);

    if (existingView && !isEqual(existingView.viewQuery, query)) {
      await this.reconcileStaleView(viewName);
    }

    const metadata = await this.models['Views'].findOne(
      { name: viewName },
      { readPreference: 'primary' },
    );

    if (metadata && !isEqual(metadata.query, query)) {
      await this.reconcileStaleView(viewName);
    }

    const namespaceExists = await this.mongoViewNamespaceExists(viewName);
    if (namespaceExists) {
      const definition = await this.readMongoViewDefinition(viewName);
      if (!definition) {
        throw new ModuleError({
          ...errors.VIEW_CONFLICT,
          message: `Collection ${viewName} exists but is not a MongoDB view`,
        });
      }
      if (this.viewDefinitionMatches(definition, viewOn, pipeline)) {
        this.buildViewModel(modelName, viewName, query);
        await this.upsertViewMetadata(viewName, modelName, joinedSchemas, query);
        return;
      }
      await this.reconcileStaleView(viewName);
    }

    await this.ensurePhysicalMongoView(viewName, viewOn, pipeline);
    this.buildViewModel(modelName, viewName, query);
    await this.upsertViewMetadata(viewName, modelName, joinedSchemas, query);
  }

  async guaranteeView(viewName: string) {
    const view = await this.models['Views'].findOne({
      name: viewName,
    });
    if (!view) {
      throw new ModuleError(errors.VIEW_NOT_FOUND);
    }
    await this.createView(view.originalSchema, view.name, view.joinedSchemas, view.query);
    return this.views[viewName];
  }

  /**
   * Removes a view's compiled model. The model is registered on the connection as well as
   * on the mongoose instance, so deleting the key from `mongoose.models` alone keeps it alive.
   */
  releaseViewModel(viewName: string) {
    if (this.mongoose.models[viewName]) {
      this.mongoose.connection.deleteModel(viewName);
    }
  }

  async deleteView(viewName: string, instanceSync = false): Promise<void> {
    if (this.views[viewName]) {
      await this.views[viewName].model.collection.drop().catch((e: Error) => {
        if (!e.message.includes('ns not found')) throw e;
      });
    }
    await this.models['Views'].deleteOne({ name: viewName });
    delete this.views[viewName];
    this.forgetViewAccess(viewName);
    this.releaseViewModel(viewName);
    if (!instanceSync) {
      this.publishViewDeletion(viewName);
    }
  }

  async introspectDatabase(): Promise<ConduitSchema[]> {
    const introspectedSchemas: ConduitSchema[] = [];
    const db = this.mongoose.connection.db!;
    const modelOptions = {
      timestamps: true,
      conduit: {
        noSync: true,
        permissions: {
          extendable: false,
          canCreate: false,
          canModify: 'Nothing' as 'Everything' | 'Nothing' | 'ExtensionOnly',
          canDelete: false,
        },
        cms: introspectedSchemaCmsOptionsDefaults,
      },
    };
    const declaredSchemas = await this.getSchemaModel('_DeclaredSchema').model.findMany(
      {},
    );
    // Wipe Pending Schemas
    const pendingSchemaCollectionName =
      this.models['_PendingSchemas'].originalSchema.collectionName;
    await db?.collection(pendingSchemaCollectionName).deleteMany({});
    // Update Collection Names and Find Introspectable Schemas
    const importedSchemas: string[] = [];
    (declaredSchemas as unknown as ConduitSchema[]).forEach(schema => {
      // @dirty-type-cast
      if (schema.modelOptions.conduit!.imported) {
        importedSchemas.push(schema.collectionName);
      }
    });
    const introspectableSchemas = Array.from(this.foreignSchemaCollections).concat(
      importedSchemas,
    );
    // Process Schemas
    await Promise.all(
      introspectableSchemas.map(async collectionName => {
        const _originalSchema = await parseSchema(db.collection(collectionName).find());
        let originalSchema = mongoSchemaConverter(_originalSchema);
        const schema = new ConduitSchema(
          collectionName,
          originalSchema,
          modelOptions,
          collectionName,
        );
        schema.ownerModule = 'database';
        introspectedSchemas.push(schema);
        ConduitGrpcSdk.Logger.log(`Introspected schema ${collectionName}`);
      }),
    );
    return introspectedSchemas;
  }

  tableExists(collectionName: string): Promise<boolean> {
    return this.mongoose.connection
      .db!.listCollections({ name: collectionName }, { nameOnly: true })
      .hasNext();
  }

  getCollectionName(schema: ConduitSchema) {
    return schema.collectionName && schema.collectionName !== ''
      ? schema.collectionName
      : pluralize(schema.name);
  }

  getSchemaModel(schemaName: string): { model: MongooseSchema } {
    if (this.models && this.models[schemaName]) {
      return { model: this.models[schemaName] };
    } else if (this.views && this.views[schemaName]) {
      return { model: this.views[schemaName] };
    }
    throw new ModuleError({
      ...errors.SCHEMA_NOT_FOUND,
      message: `Schema ${schemaName} not defined yet`,
    });
  }

  deleteSchema(
    schemaName: string,
    deleteData: boolean,
    callerModule: string = 'database',
    instanceSync = false,
  ): Promise<string> {
    return this.runSchemaExclusive(schemaName, () =>
      this._deleteSchema(schemaName, deleteData, callerModule, instanceSync),
    );
  }

  private async _deleteSchema(
    schemaName: string,
    deleteData: boolean,
    callerModule: string,
    instanceSync: boolean,
  ): Promise<string> {
    // A delete announced by another instance that lost a race against a re-creation
    // (the schema is declared again) must not remove the model.
    if (
      instanceSync &&
      isStaleSchemaSync('delete', await this.isSchemaDeclared(schemaName))
    ) {
      return 'Instance synchronized!';
    }
    if (!this.models?.[schemaName]) throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    if (instanceSync) {
      delete this.models[schemaName];
      this.mongoose.connection.deleteModel(schemaName);
      // forgotten like on the instance that deleted it: a re-creation is a new schema
      this.registeredSchemas.delete(schemaName);
      return 'Instance synchronized!';
    }
    if (this.models[schemaName].originalSchema.ownerModule !== callerModule) {
      throw new ModuleError(errors.SCHEMA_NOT_OWNED);
    }
    await this.deleteViewsOf(schemaName);
    if (deleteData) {
      await this.models[schemaName].model.collection.drop().catch((e: Error) => {
        throw new ModuleError(errors.SCHEMA_OPERATION_FAILED, e.message);
      });
    }
    // awaited: it is part of the work the schema lock covers, and a failure reaches the caller
    const declared = await this.models['_DeclaredSchema'].findOne(
      JSON.stringify({ name: schemaName }),
    );
    if (declared) {
      await this.models['_DeclaredSchema']
        .deleteOne(JSON.stringify({ name: schemaName }))
        .catch((e: Error) => {
          throw new ModuleError(errors.SCHEMA_OPERATION_FAILED, e.message);
        });
      ConduitGrpcSdk.Metrics?.decrement('registered_schemas_total', 1, {
        imported: String(!!declared.modelOptions.conduit?.imported),
      });
    }

    delete this.models[schemaName];
    this.mongoose.connection.deleteModel(schemaName);
    this.registeredSchemas.delete(schemaName);
    this.grpcSdk.bus!.publish('database:delete:schema', schemaName);
    return 'Schema deleted!';
  }

  getDatabaseType(): string {
    return 'MongoDB';
  }

  generateId(): string {
    return new Types.ObjectId().toHexString();
  }

  async getTransactionSupport(): Promise<TransactionSupport> {
    // A deployment does not stop being a replica set, so only a positive answer is cached.
    if (this.transactionsSupported) return { supported: true };
    const hello = await this.mongoose.connection.db
      ?.admin()
      .command({ hello: 1 })
      .catch(() => null);
    if (!hello) {
      return { supported: false, message: 'Unable to determine MongoDB topology' };
    }
    if (!topologyFromHello(hello).supported) {
      return {
        supported: false,
        message: 'Transactions require a replica set or sharded MongoDB deployment',
      };
    }
    this.transactionsSupported = true;
    return { supported: true };
  }

  async beginTransaction(): Promise<DatabaseTransaction<ClientSession>> {
    const session = await this.mongoose.startSession();
    try {
      session.startTransaction(this.transactionOptions());
    } catch (e) {
      await session.endSession().catch(() => {});
      throw e;
    }
    return new DatabaseTransaction(session);
  }

  async commitTransaction(transaction: DatabaseTransaction): Promise<Error[]> {
    const session = transaction.native as ClientSession;
    try {
      await session.commitTransaction();
    } catch (e) {
      transaction.discardAfterCommit();
      throw e;
    } finally {
      await session.endSession().catch(() => {});
    }
    return transaction.runAfterCommit();
  }

  async rollbackTransaction(transaction: DatabaseTransaction): Promise<void> {
    const session = transaction.native as ClientSession;
    transaction.discardAfterCommit();
    try {
      if (session.inTransaction()) await session.abortTransaction();
    } finally {
      await session.endSession().catch(() => {});
    }
  }

  /**
   * Read and write concerns are fixed for the whole transaction, and its reads
   * always go to the primary, so the per-query defaults are applied here instead.
   */
  private transactionOptions(): mongo.TransactionOptions {
    const { writeConcern, readConcern } = this.getQueryDefaults();
    const options: mongo.TransactionOptions = { readPreference: 'primary' };
    if (writeConcern === 'majority') {
      options.writeConcern = { w: 'majority' };
    } else if (writeConcern && writeConcern !== '1') {
      options.writeConcern = { w: parseInt(writeConcern, 10) };
    }
    if (['local', 'majority', 'snapshot'].includes(readConcern)) {
      options.readConcern = { level: readConcern as mongo.ReadConcernLevel };
    }
    return options;
  }

  protected async ensureSchemaStorage(
    schemaName: string,
    withIndexes: boolean,
  ): Promise<void> {
    const model = this.models[schemaName];
    if (!model || model.isView) return;
    await model.model.createCollection().catch((e: { codeName?: string }) => {
      if (e?.codeName !== 'NamespaceExists') throw e; // a peer created it first
    });
    if (withIndexes) await this.createMongooseFieldIndexes(schemaName);
  }

  async createIndexes(
    schemaName: string,
    indexes: readonly ModelOptionsIndexes[],
    callerModule: string,
    options?: { privileged?: boolean },
  ): Promise<string> {
    if (!this.models[schemaName]) throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    const collectionName = indexNameCollection(this.models[schemaName].originalSchema);
    const live = await this.listLiveIndexes(schemaName);
    const prepared = bindDeclaredIndexesToLive(
      this.checkIndexes(schemaName, indexes, callerModule, options?.privileged),
      live,
      collectionName,
    );
    const collection = this.mongoose.model(schemaName).collection;
    const applied: ModelOptionsIndexes[] = [];
    let failure: unknown;
    for (const index of prepared) {
      const existing = findLiveIndex(live, index);
      if (existing) {
        applied.push(index);
        continue;
      }
      const spec: Record<string, MongoIndexType> = {};
      const types = normalizeIndexTypes(index.types, index.fields.length);
      for (let i = 0; i < index.fields.length; i++) {
        spec[index.fields[i]] = types
          ? mapCompatibleToMongo(types[i])
          : MongoIndexType.Ascending;
      }
      try {
        await collection.createIndex(spec, index.options);
        applied.push(index);
        live.push(index);
      } catch (e) {
        if (isIndexAlreadyExistsError(e)) {
          const relisted = await this.listLiveIndexes(schemaName);
          if (liveNameConflictAllowsReuse(index, relisted)) {
            applied.push(index);
            live.splice(0, live.length, ...relisted);
            continue;
          }
          failure = e;
          break;
        }
        if (isIndexKeySpecsConflictError(e)) {
          const relisted = await this.listLiveIndexes(schemaName);
          const match = findLiveIndex(relisted, index);
          if (match) {
            applied.push(bindDeclaredIndexesToLive([index], relisted, collectionName)[0]);
            live.splice(0, live.length, ...relisted);
            continue;
          }
        }
        failure = e;
        break;
      }
    }
    if (!failure || applied.length > 0) {
      await this.persistIndexesAndPublish({
        schemaName,
        originalSchema: this.models[schemaName].originalSchema,
        applied,
      });
    }
    if (failure) {
      throw new ModuleError({
        ...errors.INDEX_OPERATION_FAILED,
        message: `Index operation failed: ${(failure as Error).message}`,
      });
    }
    return 'Indexes created!';
  }

  private async listLiveIndexes(schemaName: string): Promise<ModelOptionsIndexes[]> {
    try {
      const result = await this.mongoose.model(schemaName).collection.indexes();
      return result.map(liveIndexFromMongo);
    } catch (e) {
      if (isMongoNamespaceMissingError(e)) return [];
      throw e;
    }
  }

  private async createMongooseFieldIndexes(schemaName: string): Promise<void> {
    const model = this.models[schemaName];
    if (!model) throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    if (model.isView) return;

    const declaredIndexes = model.model.schema.indexes();
    if (!declaredIndexes.length) return;

    const live = await this.listLiveIndexes(schemaName);
    const collection = this.mongoose.model(schemaName).collection;
    for (const [keys, rawOptions] of declaredIndexes) {
      const indexKeys = keys as IndexSpecification;
      if (this.isDefaultIdIndex(indexKeys)) continue;

      const options = this.sanitizeMongooseIndexOptions(
        rawOptions as Record<string, unknown>,
      );
      const declared = {
        fields: Object.keys((indexKeys as Record<string, unknown>) ?? {}),
        options: {
          unique: options?.unique === true,
          name: typeof options?.name === 'string' ? options.name : undefined,
        },
      };
      if (findLiveIndex(live, declared)) continue;
      try {
        await collection.createIndex(indexKeys, options);
      } catch (e) {
        if (isIndexAlreadyExistsError(e) || isIndexKeySpecsConflictError(e)) continue;
        throw new ModuleError({
          ...errors.INDEX_OPERATION_FAILED,
          message: `Index operation failed: ${(e as Error).message}`,
        });
      }
    }
  }

  private isDefaultIdIndex(keys: IndexSpecification): boolean {
    if (!keys || typeof keys !== 'object' || Array.isArray(keys)) return false;
    const entries = Object.entries(keys as Record<string, unknown>);
    return entries.length === 1 && entries[0][0] === '_id' && entries[0][1] === 1;
  }

  private sanitizeMongooseIndexOptions(
    options?: Record<string, unknown>,
  ): Record<string, unknown> | undefined {
    if (!options) return undefined;
    const sanitized = { ...options };
    delete sanitized._autoIndex;
    return Object.keys(sanitized).length > 0 ? sanitized : undefined;
  }

  async getIndexes(schemaName: string): Promise<ModelOptionsIndexes[]> {
    if (!this.models[schemaName]) throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    const collection = this.mongoose.model(schemaName).collection;
    let result: Awaited<ReturnType<typeof collection.indexes>>;
    try {
      result = await collection.indexes();
    } catch (e) {
      if (isMongoNamespaceMissingError(e)) return [];
      throw e;
    }
    const declared = this.models[schemaName].originalSchema.modelOptions.indexes;
    return result.map(index => {
      const options: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(index)) {
        if (key === 'key' || key === 'options' || key === 'v') continue;
        options[key] = value;
      }
      const fields: string[] = [];
      const types: MongoIndexType[] = [];
      for (const [field, type] of Object.entries(index.key ?? {})) {
        fields.push(field);
        types.push(type as MongoIndexType);
      }
      const name = typeof options.name === 'string' ? options.name : index.name;
      return overlayDeclaredOnLive(
        {
          name,
          fields,
          types,
          options: { ...options, name },
        },
        declared,
      );
    });
  }

  async deleteIndexes(schemaName: string, indexNames: string[]): Promise<string> {
    if (!this.models[schemaName]) throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    const collection = this.mongoose.model(schemaName).collection;
    const dropped: string[] = [];
    let failure: unknown;
    for (const name of indexNames) {
      try {
        await collection.dropIndex(name);
        dropped.push(name);
      } catch (e) {
        failure = e;
        break;
      }
    }
    const original = this.models[schemaName].originalSchema;
    for (const name of dropped) {
      removeIndexFromSchemaFields(original, name);
    }
    if (!failure || dropped.length > 0) {
      await this.persistIndexesAndPublish({
        schemaName,
        originalSchema: original,
        droppedNames: dropped,
      });
    }
    if (failure) {
      throw new ModuleError(errors.INDEX_OPERATION_FAILED);
    }
    return 'Indexes deleted';
  }

  async getVectorCapabilities(schemaName?: string): Promise<VectorCapabilities> {
    const modelName = schemaName ?? Object.keys(this.models)[0];
    if (!modelName || !this.models[modelName]) {
      return mongoVectorCapabilities({ hasSchema: false });
    }

    try {
      const collection: any = this.mongoose.model(modelName).collection;
      if (typeof collection.listSearchIndexes !== 'function') {
        return mongoVectorCapabilities({
          hasSchema: true,
          searchIndexCommandsAvailable: false,
        });
      }
      await collection.listSearchIndexes().toArray();
      return mongoVectorCapabilities({ hasSchema: true });
    } catch (err) {
      return mongoVectorCapabilities({
        hasSchema: true,
        probeError: (err as Error).message,
      });
    }
  }

  async createVectorIndex(
    schemaName: string,
    index: VectorIndexDefinition,
  ): Promise<string> {
    if (!this.models[schemaName]) throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    const schema = this.models[schemaName].originalSchema;
    const field = schema.compiledFields?.[index.field] ?? schema.fields?.[index.field];
    const bound = bindVectorIndexToField({
      provider: 'mongodb',
      index,
      field,
    });
    const collection: any = this.mongoose.model(schemaName).collection;
    if (typeof collection.createSearchIndex !== 'function') {
      throw new ModuleError(errors.VECTOR_INDEX_COMMANDS_UNAVAILABLE);
    }
    const existing = await this.getVectorIndexes(schemaName);
    const plan = planMongoVectorIndexCreate({ requested: bound, existing });
    if (plan.action === 'reuse') return 'Vector index created!';
    await collection.createSearchIndex({
      name: bound.name,
      type: 'vectorSearch',
      definition: toMongoVectorIndexDefinition(bound),
    });
    return 'Vector index created!';
  }

  async getVectorIndexes(schemaName: string): Promise<VectorIndexDefinition[]> {
    if (!this.models[schemaName]) throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    const collection: any = this.mongoose.model(schemaName).collection;
    if (typeof collection.listSearchIndexes !== 'function') return [];
    const indexes = await collection.listSearchIndexes().toArray();
    return indexes
      .filter((index: any) => index.type === 'vectorSearch')
      .map((index: any) => fromMongoVectorIndex(index));
  }

  async deleteVectorIndex(schemaName: string, indexName: string): Promise<string> {
    if (!this.models[schemaName]) throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    const collection: any = this.mongoose.model(schemaName).collection;
    if (
      typeof collection.dropSearchIndex !== 'function' ||
      typeof collection.listSearchIndexes !== 'function'
    ) {
      throw new ModuleError(errors.VECTOR_INDEX_COMMANDS_UNAVAILABLE);
    }
    const indexes = await collection.listSearchIndexes().toArray();
    const existing = (indexes as Array<{ name?: string; type?: string }>).find(
      index => index.name === indexName,
    );
    assertMongoVectorSearchIndexDropTarget({ indexName, existing });
    await collection.dropSearchIndex(indexName);
    return 'Vector index deleted';
  }

  async vectorSearch(request: VectorSearchInput): Promise<VectorSearchResult[]> {
    if (!this.models[request.schemaName]) throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    const model = this.models[request.schemaName];
    const schemaField =
      model.originalSchema.compiledFields?.[request.field] ??
      model.originalSchema.fields?.[request.field];
    if (schemaField?.type !== 'Vector') {
      throw new ModuleError({
        ...errors.VECTOR_FIELD_INVALID,
        message: 'Requested field is not a vector',
      });
    }
    if (request.vector.length !== schemaField.dimensions) {
      throw new ModuleError({
        ...errors.VECTOR_DIMENSIONS_INVALID,
        message: `Vector dimensions mismatch: expected ${schemaField.dimensions}`,
      });
    }

    assertVectorSearchAccess({
      authzEnabled: !!model.authzEnabled,
      userId: request.userId,
      scope: request.scope,
      adminOperator: request.adminOperator,
    });

    const schemaFields = (model.originalSchema.compiledFields ??
      model.originalSchema.fields) as Record<string, unknown>;
    const liveIndexes = await this.getVectorIndexes(request.schemaName);
    const planned = planMongoVectorSearch({
      request,
      indexes: mergeVectorIndexes(
        declaredVectorIndexes(model.originalSchema),
        liveIndexes,
      ),
      schemaFields,
    });
    return completeVectorSearch({
      emptyResult: planned.emptyResult,
      limit: planned.limits.limit,
      authzEnabled: !!model.authzEnabled,
      adminOperator: request.adminOperator,
      provider: 'mongodb',
      metric: schemaField.similarity,
      fetchCandidates: async () =>
        this.mongoose
          .model(request.schemaName)
          .collection.aggregate(planned.pipeline)
          .toArray(),
      lookupAuthorizedIds: ids =>
        model.lookupAuthorizedCandidateIds('read', ids, request.userId, request.scope),
    });
  }

  /** With `response`, the documents of an aggregate or find go there while they are read. */
  async execRawQuery(
    schemaName: string,
    rawQuery: RawMongoQuery,
    response?: ResponseCollector,
  ) {
    let collection = this.models[schemaName]?.model.collection;
    if (!collection) {
      collection = this.views[schemaName]?.model.collection;
    }
    let result;
    try {
      const queryOperation = Object.keys(rawQuery).filter(v => {
        if (v !== 'options') return v;
      })[0];
      const queryObjects = rawQuery[queryOperation as keyof RawMongoQuery];
      // @ts-ignore
      result = await collection[queryOperation](
        ...(isArray(queryObjects) && queryOperation !== 'aggregate'
          ? queryObjects
          : [queryObjects]), // spread if array
        rawQuery.options,
      );
      if (queryOperation === 'aggregate' || queryOperation === 'find') {
        if (!response) return await result.toArray();
        for await (const document of result) response.add(document);
        return response.end();
      }
    } catch (e) {
      throw ModuleError.from(e, errors.DATABASE_OPERATION_FAILED);
    }
    return result;
  }

  async syncSchema(name: string) {
    return;
  }

  async migrateSchema() {
    return;
  }

  protected connect() {
    this.mongoose = new Mongoose();
    ConduitGrpcSdk.Logger.log('Connecting to database...');
    this.mongoose
      .connect(this.connectionString, this.options)
      .catch(err => {
        ConduitGrpcSdk.Logger.error('Unable to connect to the database: ', err);
        throw new Error();
      })
      .then(() => {
        ConduitGrpcSdk.Logger.log('Mongoose connection established successfully');
      });
    this.mongoose.set('debug', () => {
      ConduitGrpcSdk.Metrics?.increment('database_queries_total');
    });
  }

  protected async ensureConnected(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const db = this.mongoose.connection;
      db.on('connected', () => {
        ConduitGrpcSdk.Logger.log('MongoDB: Database is connected');
        resolve();
      });

      db.on('error', err => {
        ConduitGrpcSdk.Logger.error('MongoDB: Connection error:', err.message);
        reject();
      });

      db.once('open', function callback() {
        ConduitGrpcSdk.Logger.info('MongoDB: Connection open!');
        resolve();
      });

      db.on('reconnected', function () {
        ConduitGrpcSdk.Logger.log('MongoDB: Database reconnected!');
        resolve();
      });

      db.on('disconnected', function () {
        ConduitGrpcSdk.Logger.warn('MongoDB: Database Disconnected');
        reject();
      });
    });
  }

  protected async hasLegacyCollections() {
    return !!(await this.mongoose.connection.db?.listCollections().toArray())?.find(
      c => c.name === '_declaredschemas',
    );
  }

  async missingRelatedSchemas(): Promise<string[]> {
    return []; // MongoDB does not wait for them
  }

  protected async _createSchemaFromAdapter(
    schema: ConduitDatabaseSchema,
    saveToDb: boolean = true,
    isInstanceSync: boolean = false,
    beforeStore?: () => Promise<unknown>,
  ): Promise<MongooseSchema> {
    let compiledSchema = JSON.parse(JSON.stringify(schema));
    validateFieldConstraints(compiledSchema, 'mongodb');
    compiledSchema.fields = (schema as ConduitDatabaseSchema).compiledFields;
    if (this.registeredSchemas.has(compiledSchema.name)) {
      if (compiledSchema.name !== 'Config') {
        compiledSchema = validateFieldChanges(
          this.registeredSchemas.get(compiledSchema.name)!,
          compiledSchema,
        );
      }
      this.mongoose.connection.deleteModel(compiledSchema.name);
    }

    const newSchema = schemaConverter(compiledSchema);
    const indexes = newSchema.modelOptions.indexes;
    delete newSchema.modelOptions.indexes;
    this.models[schema.name] = new MongooseSchema(
      this.grpcSdk,
      this.mongoose,
      newSchema,
      schema,
      this,
    );
    try {
      if (!isInstanceSync && schema.modelOptions.indexes?.length) {
        const live = await this.listLiveIndexes(schema.name);
        schema.modelOptions.indexes = bindDeclaredIndexesToLive(
          schema.modelOptions.indexes,
          live,
          indexNameCollection(schema),
        );
      }
      if (beforeStore) {
        // they are created last, when it is too late to refuse them
        this.checkIndexes(schema.name, indexes ?? [], schema.ownerModule);
        await beforeStore();
      }
      if (saveToDb) {
        await this.compareAndStoreMigratedSchema(schema);
        await this.saveSchemaToDatabase(schema);
      }

      if (indexes && !isInstanceSync) {
        await this.createIndexes(schema.name, indexes, schema.ownerModule);
      }
      if (!isInstanceSync) {
        await this.createMongooseFieldIndexes(schema.name);
      }
    } finally {
      this.snapshotRegisteredSchema(schema);
    }
    await this.applyDeclaredVectorIndexes(schema.name, isInstanceSync);
    return this.models[schema.name];
  }

  private checkIndexes(
    schemaName: string,
    indexes: readonly ModelOptionsIndexes[],
    callerModule: string,
    privileged?: boolean,
  ): ModelOptionsIndexes[] {
    const schema = this.models[schemaName].originalSchema;
    const collectionName = indexNameCollection(schema);
    const prepared: ModelOptionsIndexes[] = [];
    for (const raw of toMutableIndexes(indexes)) {
      const index = ensureIndexName(raw, collectionName);
      validateIndexFields(schema, index);
      const options = index.options;
      const types = index.types;
      if (options) {
        if (!checkIfMongoOptions(options)) {
          throw new ModuleError({
            ...errors.INDEX_DEFINITION_INVALID,
            message: 'Invalid index options for mongoDB',
          });
        }
        assertUniqueIndexPrivilege({
          unique: options.unique === true,
          schemaOwner: schema.ownerModule,
          callerModule,
          privileged,
        });
      }
      if (types) {
        const typeList = normalizeIndexTypes(types, index.fields.length) ?? [];
        if (Array.isArray(types) && typeList.length !== index.fields.length) {
          throw new ModuleError({
            ...errors.INDEX_DEFINITION_INVALID,
            message: 'Invalid index types format',
          });
        }
        for (const type of typeList) {
          if (!mongoAllowsIndexType(type)) {
            throw new ModuleError({
              ...errors.INDEX_DEFINITION_INVALID,
              message: 'Invalid index type for mongoDB',
            });
          }
        }
        index.types = typeList.map(mapCompatibleToMongo);
      }
      prepared.push(index);
    }
    return prepared;
  }
}
