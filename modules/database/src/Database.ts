import {
  ConduitGrpcSdk,
  ConduitModel,
  ConduitSchema,
  GrpcRequest,
  GrpcResponse,
  HealthCheckStatus,
  VectorIndexDefinition,
  VectorSimilarity,
  defaultVectorIndexMethod,
  isGrpcStatusError,
  isLockContention,
  parseErrorPayload,
} from '@conduitplatform/grpc-sdk';
import { AdminHandlers } from './admin/index.js';
import { emptyImportReport, SchemaAdmin } from './admin/schema.admin.js';
import { CustomEndpointsAdmin } from './admin/customEndpoints/customEndpoints.admin.js';
import { DatabaseRoutes } from './routes/index.js';
import * as models from './models/index.js';
import {
  DATABASE_SYSTEM_SCHEMAS,
  DATABASE_SYSTEM_SCHEMA_NAME_SET,
} from './models/systemSchemas.js';
import { shouldApplyIncomingSchema } from './utils/schemaPublishing.js';
import {
  ColumnExistenceRequest,
  ColumnExistenceResponse,
  CreateViewRequest,
  DeleteViewRequest,
  DropCollectionRequest,
  DropCollectionResponse,
  FindOneRequest,
  FindRequest,
  GetDatabaseTypeResponse,
  GetSchemaRequest,
  GetSchemasRequest,
  TransactionSupportResponse,
  MigrateRequest,
  QueryRequest,
  QueryResponse,
  RawQueryRequest,
  Schema as SchemaDto,
  UpdateManyRequest,
  UpdateRequest,
  DeleteVectorIndexRequest,
  VectorCapabilitiesRequest,
  VectorCapabilitiesResponse,
  VectorIndex,
  VectorIndexListRequest,
  VectorIndexListResponse,
  VectorIndexRequest,
  VectorSearchRequest,
} from './protoTypes/database.js';
import {
  CreateSchemaExtensionRequest,
  SchemaResponse,
  SchemasResponse,
} from './types.js';
import { DatabaseAdapter } from './adapters/DatabaseAdapter.js';
import { MongooseAdapter } from './adapters/mongoose-adapter/index.js';
import { MongooseSchema } from './adapters/mongoose-adapter/MongooseSchema.js';
import { SequelizeSchema } from './adapters/sequelize-adapter/SequelizeSchema.js';
import { ConduitDatabaseSchema, IView, Schema } from './interfaces/index.js';
import {
  canCreate,
  canDelete,
  canModify,
  vectorIndexDeleteMutationData,
  vectorIndexMutationData,
} from './permissions/index.js';
import { runMigrations } from './migrations/index.js';
import { SchemaController } from './controllers/cms/schema.controller.js';
import { CustomEndpointController } from './controllers/customEndpoints/customEndpoint.controller.js';
import { SchemaConverter } from './utils/SchemaConverter.js';
import path from 'path';
import metricsSchema from './metrics/index.js';
import { isNil } from 'lodash-es';
import { PostgresAdapter } from './adapters/sequelize-adapter/postgres-adapter/index.js';
import { SQLAdapter } from './adapters/sequelize-adapter/sql-adapter/index.js';
import {
  ConfigController,
  grpcCallbackError,
  ManagedModule,
  ModuleError,
  type ExportableResource,
  type ExportResult,
  type ImportResult,
} from '@conduitplatform/module-tools';
import { QueueController } from './controllers/queue.controller.js';
import {
  buildMutationEventChunks,
  collectBoundedMutationIds,
  mutationEventChannel,
  shouldPublishMutationEvent,
  callerModuleName,
  resolveAdminOperatorContext,
  assertVectorSearchAccess,
  assertEmbeddingsJobCaller,
  assertEmbeddingsJobRead,
  assertEmbeddingsJobWrite,
  checkResponseSize,
  ResponseCollector,
} from './adapters/utils/index.js';
import AppConfigSchema, { Config } from './config/index.js';
import { Empty } from './protoTypes/google/protobuf/empty.js';
import { fileURLToPath } from 'node:url';
import { RealtimeService } from './realtime/index.js';
import { errors } from './errors.js';
import { toDatabaseError } from './utils/databaseErrors.js';
import { runStartupSteps } from './utils/startupSteps.js';
import {
  DatabaseTransaction,
  transactionOf,
} from './transactions/DatabaseTransaction.js';
import {
  TransactionCall,
  TransactionOperation,
  TransactionStream,
} from './transactions/TransactionStream.js';

function importErrorText(e: unknown): string {
  const { message, conduitCode } = parseErrorPayload(e);
  return conduitCode ? `${conduitCode}: ${message}` : message;
}

// Serialises migrations, system schema sync and index creation across instances. Held
// only while starting, unlike the leader locks (change stream, views). If the lease is
// lost (Redis failover) two instances may overlap, which is fine as every step is
// idempotent. The TTL is short so a crashed holder frees the lock inside the wait budget.
const STARTUP_LOCK = 'startup_sync';
const STARTUP_LOCK_TTL_MS = 15_000;
// Once spent, the steps run without the lock. The wait delays readiness: with the legacy
// probes on "" the pod is neither ready nor live until registration, after the steps.
const STARTUP_LOCK_WAIT_MS = 45_000;
const STARTUP_LOCK_ATTEMPT_TIMEOUT_MS = 10_000;
const STARTUP_LOCK_RETRY_DELAY_MS = 1_000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export default class DatabaseModule extends ManagedModule<Config> {
  configSchema = AppConfigSchema;
  service = {
    protoPath: path.resolve(__dirname, 'database.proto'),
    protoDescription: 'database.DatabaseProvider',
    functions: {
      createSchemaFromAdapter: this.createSchemaFromAdapter.bind(this),
      getSchema: this.getSchema.bind(this),
      getSchemas: this.getSchemas.bind(this),
      deleteSchema: this.deleteSchema.bind(this),
      setSchemaExtension: this.setSchemaExtension.bind(this),
      findOne: this.findOne.bind(this),
      findMany: this.findMany.bind(this),
      create: this.create.bind(this),
      createMany: this.createMany.bind(this),
      createView: this.createView.bind(this),
      deleteView: this.deleteView.bind(this),
      findByIdAndUpdate: this.findByIdAndUpdate.bind(this),
      findByIdAndReplace: this.findByIdAndReplace.bind(this),
      replaceOne: this.replaceOne.bind(this),
      updateOne: this.updateOne.bind(this),
      updateMany: this.updateMany.bind(this),
      deleteOne: this.deleteOne.bind(this),
      deleteMany: this.deleteMany.bind(this),
      countDocuments: this.countDocuments.bind(this),
      rawQuery: this.rawQuery.bind(this),
      columnExistence: this.columnExistence.bind(this),
      migrate: this.migrate.bind(this),
      getDatabaseType: this.getDatabaseType.bind(this),
      generateId: this.generateId.bind(this),
      getTransactionSupport: this.getTransactionSupport.bind(this),
      transaction: this.transaction.bind(this),
      getVectorCapabilities: this.getVectorCapabilities.bind(this),
      createVectorIndex: this.createVectorIndex.bind(this),
      getVectorIndexes: this.getVectorIndexes.bind(this),
      deleteVectorIndex: this.deleteVectorIndex.bind(this),
      vectorSearch: this.vectorSearch.bind(this),
    },
  };
  protected metricsSchema = metricsSchema;
  private adminRouter?: AdminHandlers;
  private userRouter?: DatabaseRoutes;
  private readonly _activeAdapter: DatabaseAdapter<MongooseSchema | SequelizeSchema>;
  private schemaController?: SchemaController;
  private customEndpointController?: CustomEndpointController;
  private _databaseRouterWatchDispose: (() => void) | null = null;
  private realtimeService?: RealtimeService;

  constructor(dbType: string, dbUri: string, peerManifestRoot?: string) {
    super('database', peerManifestRoot);
    this.updateHealth(HealthCheckStatus.UNKNOWN, true);
    if (dbType === 'mongodb') {
      this._activeAdapter = new MongooseAdapter(dbUri);
    } else if (dbType === 'postgres') {
      this._activeAdapter = new PostgresAdapter(dbUri);
    } else if (['mariadb', 'mysql', 'sqlite'].includes(dbType)) {
      this._activeAdapter = new SQLAdapter(dbUri);
    } else {
      throw new Error('Database type not supported');
    }
  }

  async preServerStart() {
    await this._activeAdapter.init(this.grpcSdk);
    await this.registerMetrics();
  }

  async onServerStart() {
    // The presence of a `database` peer says nothing about whether the database is up
    // to date (the SDK has a client for this module too, and during a rolling update the
    // old pod still serves), so the steps run on every start, serialised by a lock.
    const adapter = this._activeAdapter;
    const state = this.grpcSdk.state;
    await runStartupSteps({
      steps: [
        {
          name: 'register system schemas',
          run: async () => {
            await adapter.registerSystemSchema(models.DeclaredSchema);
            await adapter.registerSystemSchema(models.MigratedSchemas);
            for (const model of DATABASE_SYSTEM_SCHEMAS) {
              if (
                model.name === models.DeclaredSchema.name ||
                model.name === models.MigratedSchemas.name
              ) {
                continue;
              }
              await adapter.registerSystemSchema(model);
            }
          },
        },
        {
          name: 'recover schemas and views',
          run: async () => {
            await adapter.retrieveForeignSchemas();
            await adapter.recoverSchemasFromDatabase();
            await adapter.recoverViewsFromDatabase();
          },
        },
        { name: 'run migrations', run: () => runMigrations(adapter) },
        {
          // Syncs additively on SQL, so a start never drops columns another instance may
          // still use. Removing or retyping a system-schema field needs a `runMigrations` step.
          name: 'sync system schemas',
          run: async () => {
            for (const model of DATABASE_SYSTEM_SCHEMAS) {
              await adapter.registerSystemSchema(model);
            }
          },
        },
        {
          // Older versions added another UNIQUE constraint per unique column on every
          // start. Dropping them is opt-in; otherwise they are only reported.
          name: 'dedupe unique constraints',
          run: async () => {
            // housekeeping: must never stop the module
            try {
              const apply = process.env.DB_DEDUPE_UNIQUE_CONSTRAINTS === 'true';
              const { redundant } = await adapter.dedupeUniqueConstraints(apply);
              if (!apply && redundant.length > 0) {
                ConduitGrpcSdk.Logger.warn(
                  `Found ${redundant.length} redundant duplicate unique constraint(s)/index(es) ` +
                    'left by earlier versions. Set DB_DEDUPE_UNIQUE_CONSTRAINTS=true to drop them on the next start.',
                );
              }
            } catch (e) {
              ConduitGrpcSdk.Logger.warn(
                `Could not check for duplicate unique constraints: ${(e as Error).message}`,
              );
            }
          },
        },
      ],
      runWithLock: state
        ? fn => state.usingLock(STARTUP_LOCK, STARTUP_LOCK_TTL_MS, fn)
        : undefined,
      isContention: isLockContention,
      sleep: ms =>
        new Promise<void>(resolve => {
          setTimeout(resolve, ms).unref();
        }),
      now: () => Date.now(),
      logger: ConduitGrpcSdk.Logger,
      waitBudgetMs: STARTUP_LOCK_WAIT_MS,
      attemptTimeoutMs: STARTUP_LOCK_ATTEMPT_TIMEOUT_MS,
      retryDelayMs: STARTUP_LOCK_RETRY_DELAY_MS,
    });
    this.updateHealth(HealthCheckStatus.SERVING);
  }

  async onConfig() {
    const config = ConfigController.getInstance().config;
    if (!config) return;

    if (this._activeAdapter.getDatabaseType() === 'MongoDB') {
      this._activeAdapter.updateQueryDefaults({
        readPreference: config.readPreference ?? 'primary',
        writeConcern: config.writeConcern ?? '1',
        readConcern: config.readConcern ?? 'local',
      });
    }
    void this.realtimeService?.reconcile();
    if (!config.viewCleanup.enabled) {
      try {
        await QueueController.getInstance().drainViewCleanupQueue();
      } catch {
        // Queue was never initialized (cleanup stayed disabled).
      }
      return;
    }
    const queueController = QueueController.getInstance(this.grpcSdk);
    await queueController.drainViewCleanupQueue();
    queueController.addViewCleanupWorker(job =>
      this._activeAdapter.cleanUpStaleViews(
        job.data.stalenessThresholdMs,
        job.data.batchSize,
      ),
    );
    if (!config.viewCleanup.cronPattern) {
      ConduitGrpcSdk.Logger.warn(
        'View cleanup is enabled but no cronPattern is set. Skipping job scheduling.',
      );
      return;
    }
    const repeatOptions = {
      pattern: config.viewCleanup.cronPattern,
    };
    await queueController.addViewCleanupJob(
      config.viewCleanup.stalenessThresholdMs,
      config.viewCleanup.batchSize,
      repeatOptions,
    );
  }

  async onRegister() {
    await this.registerInstanceSyncEvents();
    await this._activeAdapter.applyMissedSchemas();
    // Steps are done and calls are accepted: let registries (router, core admin)
    // re-read schemas; a rolling update never shows this module as down.
    this.grpcSdk.bus?.publish('database:schemas:ready', '');
    const coreHealth = (await this.grpcSdk.core.check()) as unknown as HealthCheckStatus;
    this.onCoreHealthChange(coreHealth);
    this.grpcSdk.core.watch('');
    this.registerDeclaredPeerWatches();
  }

  protected onDeclaredPeerConnectionUpdate(moduleName: string, serving: boolean): void {
    if (
      moduleName !== 'authorization' ||
      !serving ||
      this._activeAdapter.authorizationDefinitionsRegistered
    ) {
      return;
    }
    // marked registered only on success; failures retry with backoff (never rejects)
    void this._activeAdapter.requestAuthorizationDefinitions();
  }

  async initializeMetrics() {
    const customEndpointsTotal = await this._activeAdapter
      .getSchemaModel('CustomEndpoints')
      .model.countDocuments({});
    ConduitGrpcSdk.Metrics?.set('custom_endpoints_total', customEndpointsTotal);
  }

  // Framework export/import (GitOps)
  protected getExportableResources(): ExportableResource[] {
    return [
      { type: 'schemas', description: 'Schemas (database-owned)', priority: 10 },
      {
        type: 'extensions',
        description: 'Schema extensions (database-owned)',
        priority: 11,
      },
      { type: 'customEndpoints', description: 'Custom endpoints', priority: 20 },
    ];
  }

  protected async exportResources(resourceTypes?: string[]): Promise<ExportResult> {
    if (!this.schemaController || !this.customEndpointController) return {};
    const schemaAdmin = new SchemaAdmin(
      this.grpcSdk,
      this._activeAdapter,
      this.schemaController,
      this.customEndpointController,
    );
    const schemaExport = await schemaAdmin.exportSchemas();
    const customEndpointsAdmin = new CustomEndpointsAdmin(
      this.grpcSdk,
      this._activeAdapter,
      this.customEndpointController,
    );
    const endpointExport = await customEndpointsAdmin.exportCustomEndpoints();
    const all: ExportResult = {
      schemas: (schemaExport as { schemas: unknown[] }).schemas ?? [],
      extensions: (schemaExport as { extensions: unknown[] }).extensions ?? [],
      customEndpoints: (endpointExport as { endpoints: unknown[] }).endpoints ?? [],
    };
    if (!resourceTypes || resourceTypes.length === 0) return all;
    const out: ExportResult = {};
    for (const t of resourceTypes) {
      if (all[t]) out[t] = all[t];
    }
    return out;
  }

  protected async importResources(data: ExportResult): Promise<ImportResult> {
    if (!this.schemaController || !this.customEndpointController) return {};
    const result: ImportResult = {
      schemas: { created: 0, updated: 0, failed: 0, errors: [] },
      extensions: { created: 0, updated: 0, failed: 0, errors: [] },
      customEndpoints: { created: 0, updated: 0, failed: 0, errors: [] },
    };
    const schemaAdmin = new SchemaAdmin(
      this.grpcSdk,
      this._activeAdapter,
      this.schemaController,
      this.customEndpointController,
    );
    const customEndpointsAdmin = new CustomEndpointsAdmin(
      this.grpcSdk,
      this._activeAdapter,
      this.customEndpointController,
    );
    if (data.schemas?.length || data.extensions?.length) {
      const schemas = (data.schemas ?? []) as Parameters<SchemaAdmin['applyImport']>[0];
      const extensions = (data.extensions ?? []) as Parameters<
        SchemaAdmin['applyImport']
      >[1];
      const report = emptyImportReport();
      try {
        await schemaAdmin.applyImport(schemas, extensions, report);
      } catch (e) {
        const done = (type: 'schemas' | 'extensions') =>
          report[type].created + report[type].updated;
        result.schemas.failed = schemas.length - done('schemas');
        result.extensions.failed = extensions.length - done('extensions');
        const failed = result.schemas.failed > 0 ? result.schemas : result.extensions;
        failed.errors.push(importErrorText(e));
      }
      for (const type of ['schemas', 'extensions'] as const) {
        const { created, updated, warnings } = report[type];
        Object.assign(result[type], { created, updated });
        if (warnings.length > 0) result[type].warnings = warnings;
      }
    }
    // one at a time, so that one that is refused does not keep the others out
    for (const endpoint of (data.customEndpoints ?? []) as { name: string }[]) {
      try {
        const done = await customEndpointsAdmin.storeImportedEndpoint(endpoint);
        result.customEndpoints[done]++;
      } catch (e) {
        result.customEndpoints.failed++;
        result.customEndpoints.errors.push(`${endpoint.name}: ${importErrorText(e)}`);
      }
    }
    if (result.customEndpoints.created + result.customEndpoints.updated > 0) {
      this.customEndpointController.refreshEndpoints();
    }
    return result;
  }

  // gRPC Service
  /**
   * Should accept a JSON schema and output a .ts interface for the adapter
   * @param call
   * @param callback
   */
  async createSchemaFromAdapter(call: GrpcRequest<SchemaDto>, callback: SchemaResponse) {
    let schema: ConduitSchema;
    try {
      schema = new ConduitSchema(
        call.request.name,
        JSON.parse(call.request.fields),
        JSON.parse(call.request.modelOptions),
        call.request.collectionName,
      );
    } catch (err) {
      return callback(
        grpcCallbackError(
          err instanceof SyntaxError
            ? {
                ...errors.SCHEMA_FIELDS_INVALID,
                message: 'Schema fields or model options are not valid JSON',
              }
            : err,
          errors.SCHEMA_OPERATION_FAILED,
        ),
      );
    }
    if (schema.name.indexOf('-') >= 0 || schema.name.indexOf(' ') >= 0) {
      return callback(grpcCallbackError(errors.SCHEMA_NAME_INVALID));
    }
    schema.ownerModule = call.metadata!.get('module-name')![0] as string;
    await this._activeAdapter
      .createSchemaFromAdapter(schema, false, true)
      .then((schemaAdapter: Schema) => {
        callback(
          null,
          SchemaConverter.dbToGrpc(
            this._activeAdapter,
            schemaAdapter.originalSchema as ConduitDatabaseSchema,
          ),
        ); // @dirty-type-cast
      })
      .catch(err => {
        callback(grpcCallbackError(err, errors.SCHEMA_OPERATION_FAILED));
      });
  }

  /**
   * Given a schema name, returns the schema adapter assigned
   * @param call
   * @param callback
   */
  getSchema(call: GrpcRequest<GetSchemaRequest>, callback: SchemaResponse) {
    try {
      const schemaAdapter = this._activeAdapter.getSchema(call.request.schemaName);
      callback(
        null,
        SchemaConverter.dbToGrpc(
          this._activeAdapter,
          schemaAdapter as ConduitDatabaseSchema,
        ),
      ); // @dirty-type-cast
    } catch (err) {
      callback(grpcCallbackError(err, errors.SCHEMA_OPERATION_FAILED));
    }
  }

  /**
   * Given a schema name, returns the schema adapter assigned
   * @param call
   * @param callback
   */
  async createView(call: GrpcRequest<CreateViewRequest>, callback: GrpcResponse<Empty>) {
    try {
      await this._activeAdapter.createViewFromAdapter({
        modelName: call.request.schemaName,
        viewName: call.request.viewName,
        joinedSchemas: call.request.joinedSchemas,
        query: call.request.query,
      });
      callback(null, {});
    } catch (err) {
      callback(grpcCallbackError(err, errors.VIEW_OPERATION_FAILED));
    }
  }

  /**
   * Given a schema name, returns the schema adapter assigned
   * @param call
   * @param callback
   */
  async deleteView(call: GrpcRequest<DeleteViewRequest>, callback: GrpcResponse<Empty>) {
    try {
      await this._activeAdapter.deleteView(call.request.viewName);
      callback(null, {});
    } catch (err) {
      callback(grpcCallbackError(err, errors.VIEW_OPERATION_FAILED));
    }
  }

  getSchemas(call: GrpcRequest<GetSchemasRequest>, callback: SchemasResponse) {
    try {
      const schemas = this._activeAdapter.getSchemas();
      callback(null, {
        schemas: schemas.map(schema =>
          SchemaConverter.dbToGrpc(this._activeAdapter, schema as ConduitDatabaseSchema),
        ), // @dirty-type-cast
      });
    } catch (err) {
      callback(grpcCallbackError(err, errors.SCHEMA_OPERATION_FAILED));
    }
  }

  async deleteSchema(
    call: GrpcRequest<DropCollectionRequest>,
    callback: GrpcResponse<DropCollectionResponse>,
  ) {
    try {
      const schemas = await this._activeAdapter.deleteSchema(
        call.request.schemaName,
        call.request.deleteData,
        call.metadata!.get('module-name')![0] as string as string,
      );
      callback(null, { result: schemas });
    } catch (err) {
      callback(grpcCallbackError(err, errors.SCHEMA_OPERATION_FAILED));
    }
  }

  /**
   * Create, update or delete caller module's extension for target schema
   * @param call
   * @param callback
   */
  async setSchemaExtension(call: CreateSchemaExtensionRequest, callback: SchemaResponse) {
    try {
      const schemaName = call.request.schemaName;
      const extOwner = call.metadata!.get('module-name')![0] as string;
      const extModel: ConduitModel = JSON.parse(call.request.fields);
      const schema = this._activeAdapter.getSchema(schemaName);
      if (!schema) {
        throw new ModuleError(errors.SCHEMA_NOT_FOUND);
      }
      await this._activeAdapter
        .setSchemaExtension(schemaName, extOwner, extModel)
        .then((schemaAdapter: Schema) => {
          callback(
            null,
            SchemaConverter.dbToGrpc(
              this._activeAdapter,
              schemaAdapter.originalSchema as ConduitDatabaseSchema,
            ),
          ); // @dirty-type-cast
        })
        .catch(err => {
          callback(grpcCallbackError(err, errors.SCHEMA_OPERATION_FAILED));
        });
    } catch (err) {
      callback(grpcCallbackError(err, errors.SCHEMA_OPERATION_FAILED));
    }
  }

  async findOne(
    call: GrpcRequest<FindOneRequest>,
    callback: GrpcResponse<QueryResponse>,
  ) {
    try {
      const schemaAdapter = this._activeAdapter.getSchemaModel(call.request.schemaName);
      if (call.request.embeddingsJob) {
        assertEmbeddingsJobCaller(callerModuleName(call.metadata));
        assertEmbeddingsJobRead({
          query: call.request.query,
          select: call.request.select,
          allowedFields: call.request.embeddingsAllowedFields,
          schema: schemaAdapter.model.originalSchema as ConduitDatabaseSchema,
        });
      }
      const doc = await schemaAdapter.model.findOne(call.request.query, {
        select: call.request.select,
        populate: call.request.populate,
        userId: call.request.userId,
        scope: call.request.scope,
        transaction: transactionOf(call),
        readPreference: call.request.readPreference,
      });
      const result = JSON.stringify(doc);
      checkResponseSize(result, {
        operation: 'findOne',
        schema: call.request.schemaName,
        caller: callerModuleName(call.metadata),
      });
      callback(null, { result });
    } catch (err) {
      transactionOf(call)?.recordFailure(err);
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  async findMany(call: GrpcRequest<FindRequest>, callback: GrpcResponse<QueryResponse>) {
    try {
      const { skip, limit, select, populate } = call.request;
      const _sort = call.request.sort as { [field: string]: -1 | 1 | number };
      // gRPC undefined object field values fall back to  empty objects...
      let sort: { [field: string]: -1 | 1 } | undefined = undefined;
      if (_sort && !!Object.keys(_sort).length) {
        for (const field of Object.keys(_sort)) {
          if (_sort[field] !== 1 && _sort[field] !== -1) {
            return callback(
              grpcCallbackError({
                ...errors.SORT_INVALID,
                message: `Invalid sort field value "${_sort[field]}" in field "${field}", should be -1 or 1.`,
              }),
            );
          }
        }
        sort = _sort as { [field: string]: -1 | 1 };
      }
      const schemaAdapter = this._activeAdapter.getSchemaModel(call.request.schemaName);
      const response = new ResponseCollector(
        {
          operation: 'findMany',
          schema: call.request.schemaName,
          caller: callerModuleName(call.metadata),
          limit,
        },
        'json',
      );
      await schemaAdapter.model.findMany(call.request.query, {
        skip,
        limit,
        select,
        sort,
        populate,
        userId: call.request.userId,
        scope: call.request.scope,
        transaction: transactionOf(call),
        readPreference: call.request.readPreference,
        response,
      });
      callback(null, { result: response.text() });
    } catch (err) {
      transactionOf(call)?.recordFailure(err);
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  async create(call: GrpcRequest<QueryRequest>, callback: GrpcResponse<QueryResponse>) {
    const moduleName = call.metadata!.get('module-name')![0] as string;
    const schemaName = call.request.schemaName;
    try {
      const schemaAdapter = this._activeAdapter.getSchemaModel(schemaName);
      if (!(await canCreate(moduleName, schemaAdapter.model))) {
        return callback(
          grpcCallbackError({
            ...errors.MODULE_NOT_AUTHORIZED,
            message: `Module ${moduleName} is not authorized to create ${schemaName} entries!`,
          }),
        );
      }

      const doc = await schemaAdapter.model.create(call.request.query, {
        userId: call.request.userId,
        scope: call.request.scope,
        transaction: transactionOf(call),
      });
      const docString = JSON.stringify(doc);

      this.publishMutation(
        call,
        mutationEventChannel(this.name, 'create', schemaName),
        docString,
      );

      callback(null, { result: docString });
    } catch (err) {
      transactionOf(call)?.recordFailure(err);
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  async createMany(
    call: GrpcRequest<QueryRequest>,
    callback: GrpcResponse<QueryResponse>,
  ) {
    const moduleName = call.metadata!.get('module-name')![0] as string;
    const schemaName = call.request.schemaName;
    try {
      const schemaAdapter = this._activeAdapter.getSchemaModel(schemaName);
      if (!(await canCreate(moduleName, schemaAdapter.model))) {
        return callback(
          grpcCallbackError({
            ...errors.MODULE_NOT_AUTHORIZED,
            message: `Module ${moduleName} is not authorized to create ${schemaName} entries!`,
          }),
        );
      }

      const docs = await schemaAdapter.model.createMany(call.request.query, {
        userId: call.request.userId,
        scope: call.request.scope,
        transaction: transactionOf(call),
      });
      const docsString = JSON.stringify(docs);

      this.publishMutation(
        call,
        mutationEventChannel(this.name, 'createMany', schemaName),
        docsString,
      );

      callback(null, { result: docsString });
    } catch (err) {
      transactionOf(call)?.recordFailure(err);
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  async findByIdAndUpdate(
    call: GrpcRequest<UpdateRequest>,
    callback: GrpcResponse<QueryResponse>,
  ) {
    const moduleName = callerModuleName(call.metadata);
    const { schemaName } = call.request;
    try {
      const schemaAdapter = this._activeAdapter.getSchemaModel(schemaName);
      if (call.request.embeddingsJob) {
        assertEmbeddingsJobCaller(moduleName);
        assertEmbeddingsJobWrite({
          document: call.request.query,
          schema: schemaAdapter.model.originalSchema as ConduitDatabaseSchema,
        });
      } else if (
        !(await canModify(
          moduleName ?? '',
          schemaAdapter.model,
          JSON.parse(call.request.query),
        ))
      ) {
        return callback(
          grpcCallbackError({
            ...errors.MODULE_NOT_AUTHORIZED,
            message: `Module ${moduleName} is not authorized to modify ${schemaName} entries!`,
          }),
        );
      }

      const result = await schemaAdapter.model.findByIdAndUpdate(
        call.request.id,
        call.request.query,
        {
          populate: call.request.populate,
          userId: call.request.userId,
          scope: call.request.scope,
          transaction: transactionOf(call),
        },
      );
      const resultString = JSON.stringify(result);

      if (shouldPublishMutationEvent(call.request.suppressEvent)) {
        this.publishMutation(
          call,
          mutationEventChannel(this.name, 'update', schemaName),
          resultString,
        );
      }

      callback(null, { result: resultString });
    } catch (err) {
      transactionOf(call)?.recordFailure(err);
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  async findByIdAndReplace(
    call: GrpcRequest<UpdateRequest>,
    callback: GrpcResponse<QueryResponse>,
  ) {
    const moduleName = call.metadata!.get('module-name')![0] as string;
    const { schemaName } = call.request;
    try {
      const schemaAdapter = this._activeAdapter.getSchemaModel(schemaName);
      if (!(await canModify(moduleName, schemaAdapter.model))) {
        return callback(
          grpcCallbackError({
            ...errors.MODULE_NOT_AUTHORIZED,
            message: `Module ${moduleName} is not authorized to modify ${schemaName} entries!`,
          }),
        );
      }

      const result = await schemaAdapter.model.findByIdAndReplace(
        call.request.id,
        call.request.query,
        {
          populate: call.request.populate,
          userId: call.request.userId,
          scope: call.request.scope,
          transaction: transactionOf(call),
        },
      );
      const resultString = JSON.stringify(result);

      if (shouldPublishMutationEvent(call.request.suppressEvent)) {
        this.publishMutation(
          call,
          mutationEventChannel(this.name, 'update', schemaName),
          resultString,
        );
      }

      callback(null, { result: resultString });
    } catch (err) {
      transactionOf(call)?.recordFailure(err);
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  async replaceOne(
    call: GrpcRequest<UpdateManyRequest>,
    callback: GrpcResponse<QueryResponse>,
  ) {
    const moduleName = call.metadata!.get('module-name')![0] as string;
    const { schemaName } = call.request;
    try {
      const schemaAdapter = this._activeAdapter.getSchemaModel(schemaName);
      if (!(await canModify(moduleName, schemaAdapter.model))) {
        return callback(
          grpcCallbackError({
            ...errors.MODULE_NOT_AUTHORIZED,
            message: `Module ${moduleName} is not authorized to modify ${schemaName} entries!`,
          }),
        );
      }

      const result = await schemaAdapter.model.replaceOne(
        call.request.filterQuery,
        call.request.query,
        {
          populate: call.request.populate,
          userId: call.request.userId,
          scope: call.request.scope,
          transaction: transactionOf(call),
        },
      );
      const resultString = JSON.stringify(result);

      if (shouldPublishMutationEvent(call.request.suppressEvent)) {
        this.publishMutation(
          call,
          mutationEventChannel(this.name, 'update', schemaName),
          resultString,
        );
      }

      callback(null, { result: resultString });
    } catch (err) {
      transactionOf(call)?.recordFailure(err);
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  async updateOne(
    call: GrpcRequest<UpdateManyRequest>,
    callback: GrpcResponse<QueryResponse>,
  ) {
    const moduleName = call.metadata!.get('module-name')![0] as string;
    const { schemaName } = call.request;
    try {
      const schemaAdapter = this._activeAdapter.getSchemaModel(schemaName);
      if (
        !(await canModify(
          moduleName,
          schemaAdapter.model,
          JSON.parse(call.request.query),
        ))
      ) {
        return callback(
          grpcCallbackError({
            ...errors.MODULE_NOT_AUTHORIZED,
            message: `Module ${moduleName} is not authorized to modify ${schemaName} entries!`,
          }),
        );
      }

      const result = await schemaAdapter.model.updateOne(
        call.request.filterQuery,
        call.request.query,
        {
          populate: call.request.populate,
          userId: call.request.userId,
          scope: call.request.scope,
          transaction: transactionOf(call),
        },
      );
      const resultString = JSON.stringify(result);

      if (shouldPublishMutationEvent(call.request.suppressEvent)) {
        this.publishMutation(
          call,
          mutationEventChannel(this.name, 'update', schemaName),
          resultString,
        );
      }

      callback(null, { result: resultString });
    } catch (err) {
      transactionOf(call)?.recordFailure(err);
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  async updateMany(
    call: GrpcRequest<UpdateManyRequest>,
    callback: GrpcResponse<QueryResponse>,
  ) {
    const moduleName = call.metadata!.get('module-name')![0] as string;
    const { schemaName } = call.request;
    try {
      const schemaAdapter = this._activeAdapter.getSchemaModel(schemaName);
      if (
        !(await canModify(
          moduleName,
          schemaAdapter.model,
          JSON.parse(call.request.query),
        ))
      ) {
        return callback(
          grpcCallbackError({
            ...errors.MODULE_NOT_AUTHORIZED,
            message: `Module ${moduleName} is not authorized to modify ${schemaName} entries!`,
          }),
        );
      }

      const ids = shouldPublishMutationEvent(call.request.suppressEvent)
        ? await this.collectMutationIds(schemaAdapter.model, call.request.filterQuery, {
            userId: call.request.userId,
            scope: call.request.scope,
            transaction: transactionOf(call),
          })
        : [];
      const result = await schemaAdapter.model.updateMany(
        call.request.filterQuery,
        call.request.query,
        {
          populate: call.request.populate,
          userId: call.request.userId,
          scope: call.request.scope,
          transaction: transactionOf(call),
        },
      );
      const resultString = JSON.stringify(result);

      if (shouldPublishMutationEvent(call.request.suppressEvent)) {
        for (const payload of buildMutationEventChunks(ids)) {
          this.publishMutation(
            call,
            mutationEventChannel(this.name, 'updateMany', schemaName),
            payload,
          );
        }
      }

      callback(null, { result: resultString });
    } catch (err) {
      transactionOf(call)?.recordFailure(err);
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  async deleteOne(
    call: GrpcRequest<QueryRequest>,
    callback: GrpcResponse<QueryResponse>,
  ) {
    const moduleName = call.metadata!.get('module-name')![0] as string;
    const { schemaName, query } = call.request;
    try {
      const schemaAdapter = this._activeAdapter.getSchemaModel(schemaName);
      if (!(await canDelete(moduleName, schemaAdapter.model))) {
        return callback(
          grpcCallbackError({
            ...errors.MODULE_NOT_AUTHORIZED,
            message: `Module ${moduleName} is not authorized to delete ${schemaName} entries!`,
          }),
        );
      }

      const result = await schemaAdapter.model.deleteOne(query, {
        userId: call.request.userId,
        scope: call.request.scope,
        transaction: transactionOf(call),
      });
      const resultString = JSON.stringify(result);

      this.publishMutation(
        call,
        mutationEventChannel(this.name, 'delete', schemaName),
        resultString,
      );

      callback(null, { result: resultString });
    } catch (err) {
      transactionOf(call)?.recordFailure(err);
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  async deleteMany(
    call: GrpcRequest<QueryRequest>,
    callback: GrpcResponse<QueryResponse>,
  ) {
    const moduleName = call.metadata!.get('module-name')![0] as string;
    const { schemaName, query } = call.request;
    try {
      const schemaAdapter = this._activeAdapter.getSchemaModel(schemaName);
      if (!(await canDelete(moduleName, schemaAdapter.model))) {
        return callback(
          grpcCallbackError({
            ...errors.MODULE_NOT_AUTHORIZED,
            message: `Module ${moduleName} is not authorized to delete ${schemaName} entries!`,
          }),
        );
      }

      const result = await schemaAdapter.model.deleteMany(query, {
        userId: call.request.userId,
        scope: call.request.scope,
        transaction: transactionOf(call),
      });
      const resultString = JSON.stringify(result);

      this.publishMutation(
        call,
        mutationEventChannel(this.name, 'delete', schemaName),
        resultString,
      );

      callback(null, { result: resultString });
    } catch (err) {
      transactionOf(call)?.recordFailure(err);
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  async countDocuments(
    call: GrpcRequest<QueryRequest>,
    callback: GrpcResponse<QueryResponse>,
  ) {
    try {
      const schemaAdapter = this._activeAdapter.getSchemaModel(call.request.schemaName);
      const result = await schemaAdapter.model.countDocuments(call.request.query, {
        userId: call.request.userId,
        scope: call.request.scope,
        transaction: transactionOf(call),
        readPreference: call.request.readPreference,
      });
      callback(null, { result: JSON.stringify(result) });
    } catch (err) {
      transactionOf(call)?.recordFailure(err);
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  async rawQuery(
    call: GrpcRequest<RawQueryRequest>,
    callback: GrpcResponse<QueryResponse>,
  ) {
    const { schemaName, query } = call.request;
    const dbType = this._activeAdapter.getDatabaseType();
    if (
      (dbType === 'MongoDB' && isNil(query?.mongoQuery)) ||
      (dbType !== 'MongoDB' && isNil(query?.sqlQuery))
    ) {
      return callback(
        grpcCallbackError({
          ...errors.RAW_QUERY_INVALID,
          message: `Invalid raw query format for ${dbType}`,
        }),
      );
    }
    try {
      const source = {
        operation: 'rawQuery',
        schema: schemaName,
        caller: callerModuleName(call.metadata),
      } as const;
      let result;
      if (dbType === 'MongoDB') {
        const processed: any = query!.mongoQuery!;
        for (const key of Object.keys(query!.mongoQuery!)) {
          if (key === 'operation' || key[0] === '_') {
            delete processed[key];
            continue;
          }
          processed[key] = JSON.parse(processed[key]);
        }
        if (!isNil(processed.aggregate) || !isNil(processed.find)) {
          const response = new ResponseCollector(source, 'json');
          await this._activeAdapter.execRawQuery(schemaName, processed, response);
          return callback(null, { result: response.text() });
        }
        result = await this._activeAdapter.execRawQuery(schemaName, processed);
      } else {
        let options;
        if (query!.sqlQuery!.options) {
          options = JSON.parse(query!.sqlQuery!.options);
        }
        result = await this._activeAdapter.execRawQuery(schemaName, {
          query: query!.sqlQuery!.query,
          options: options,
        });
      }
      const json = JSON.stringify(result);
      // It may have written something, so it must not fail now.
      checkResponseSize(json, source, { reject: false });
      callback(null, { result: json });
    } catch (e) {
      callback(
        grpcCallbackError(
          isGrpcStatusError(e)
            ? e
            : {
                ...errors.DATABASE_OPERATION_FAILED,
                message: `${errors.DATABASE_OPERATION_FAILED.message}: ${parseErrorPayload(e).message}`,
              },
        ),
      );
    }
  }

  async columnExistence(
    call: GrpcRequest<ColumnExistenceRequest>,
    callback: GrpcResponse<ColumnExistenceResponse>,
  ) {
    try {
      const schemaAdapter = this._activeAdapter.getSchemaModel(call.request.schemaName);
      const exist = await schemaAdapter.model.columnExistence(call.request.columns);
      callback(null, { result: exist });
    } catch (err) {
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  async getVectorCapabilities(
    call: GrpcRequest<VectorCapabilitiesRequest>,
    callback: GrpcResponse<VectorCapabilitiesResponse>,
  ) {
    try {
      const result = await this._activeAdapter.getVectorCapabilities(
        call.request.schemaName,
      );
      callback(null, result);
    } catch (err) {
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  async createVectorIndex(
    call: GrpcRequest<VectorIndexRequest>,
    callback: GrpcResponse<QueryResponse>,
  ) {
    try {
      if (!call.request.index) {
        return callback(
          grpcCallbackError({
            ...errors.VECTOR_INDEX_INVALID,
            message: 'Vector index definition is required',
          }),
        );
      }
      const moduleName = call.metadata!.get('module-name')![0] as string;
      const schemaAdapter = this._activeAdapter.getSchemaModel(call.request.schemaName);
      const index = this.parseVectorIndex(call.request.index);
      if (
        !(await canModify(
          moduleName,
          schemaAdapter.model,
          vectorIndexMutationData(index.field),
        ))
      ) {
        return callback(
          grpcCallbackError({
            ...errors.MODULE_NOT_AUTHORIZED,
            message: `Module ${moduleName} is not authorized to create vector indexes for ${call.request.schemaName}!`,
          }),
        );
      }
      const result = await this._activeAdapter.createVectorIndex(
        call.request.schemaName,
        index,
      );
      callback(null, { result: JSON.stringify(result) });
    } catch (err) {
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  async getVectorIndexes(
    call: GrpcRequest<VectorIndexListRequest>,
    callback: GrpcResponse<VectorIndexListResponse>,
  ) {
    try {
      const indexes = await this._activeAdapter.getVectorIndexes(call.request.schemaName);
      callback(null, {
        indexes: indexes.map(index => ({
          field: index.field,
          dimensions: index.dimensions,
          similarity: index.similarity,
          name: index.name,
          method: defaultVectorIndexMethod(index.method),
          filterFields: [...(index.filterFields ?? [])],
          options: index.options ? JSON.stringify(index.options) : undefined,
          status: index.status,
          queryable: index.queryable,
        })),
      });
    } catch (err) {
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  async deleteVectorIndex(
    call: GrpcRequest<DeleteVectorIndexRequest>,
    callback: GrpcResponse<QueryResponse>,
  ) {
    try {
      const moduleName = call.metadata!.get('module-name')![0] as string;
      const schemaAdapter = this._activeAdapter.getSchemaModel(call.request.schemaName);
      const liveIndexes = await this._activeAdapter.getVectorIndexes(
        call.request.schemaName,
      );
      if (
        !(await canModify(
          moduleName,
          schemaAdapter.model,
          vectorIndexDeleteMutationData(liveIndexes, call.request.indexName),
        ))
      ) {
        return callback(
          grpcCallbackError({
            ...errors.MODULE_NOT_AUTHORIZED,
            message: `Module ${moduleName} is not authorized to delete vector indexes for ${call.request.schemaName}!`,
          }),
        );
      }
      const result = await this._activeAdapter.deleteVectorIndex(
        call.request.schemaName,
        call.request.indexName,
      );
      callback(null, { result: JSON.stringify(result) });
    } catch (err) {
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  async vectorSearch(
    call: GrpcRequest<VectorSearchRequest>,
    callback: GrpcResponse<QueryResponse>,
  ) {
    try {
      const schemaAdapter = this._activeAdapter.getSchemaModel(call.request.schemaName);
      const adminOperator = resolveAdminOperatorContext({
        requested: call.request.adminOperator,
        callerModule: callerModuleName(call.metadata),
      });
      assertVectorSearchAccess({
        authzEnabled: !!schemaAdapter.model.authzEnabled,
        userId: call.request.userId,
        scope: call.request.scope,
        adminOperator,
      });
      const result = await this._activeAdapter.vectorSearch({
        schemaName: call.request.schemaName,
        field: call.request.field,
        vector: call.request.vector,
        indexName: call.request.indexName,
        filter: call.request.filter ? JSON.parse(call.request.filter) : undefined,
        limit: call.request.limit,
        numCandidates: call.request.numCandidates,
        select: call.request.select,
        userId: call.request.userId,
        scope: call.request.scope,
        adminOperator,
      });
      const json = JSON.stringify(result);
      checkResponseSize(json, {
        operation: 'vectorSearch',
        schema: call.request.schemaName,
        caller: callerModuleName(call.metadata),
        limit: call.request.limit,
      });
      callback(null, { result: json });
    } catch (err) {
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  async migrate(call: GrpcRequest<MigrateRequest>, callback: GrpcResponse<Empty>) {
    try {
      if (this._activeAdapter.getDatabaseType() !== 'MongoDB') {
        const schemaName = call.request.schemaName;
        // Module-owned schemas, migrated by every start of every replica: additive only.
        await this._activeAdapter.migrateSchema(schemaName).catch(async () => {
          const views: IView[] = await this._activeAdapter
            .getSchemaModel('Views')
            .model.findMany({});
          for (const view of views) {
            if (view.joinedSchemas.includes(schemaName)) {
              await this._activeAdapter.deleteView(view.name);
            }
          }
          await this._activeAdapter.migrateSchema(schemaName);
        });
      }
      callback(null, {});
    } catch (err) {
      callback(grpcCallbackError(err, errors.SCHEMA_OPERATION_FAILED));
    }
  }

  async getDatabaseType(
    call: GrpcRequest<Empty>,
    callback: GrpcResponse<GetDatabaseTypeResponse>,
  ) {
    const result = this._activeAdapter.getDatabaseType();
    callback(null, { result });
  }

  async getTransactionSupport(
    _call: GrpcRequest<Empty>,
    callback: GrpcResponse<TransactionSupportResponse>,
  ) {
    try {
      callback(null, await this._activeAdapter.getTransactionSupport());
    } catch (err) {
      callback(grpcCallbackError(toDatabaseError(err)));
    }
  }

  /**
   * An interactive transaction: the caller streams one operation at a time and
   * everything it wrote is committed or rolled back together.
   */
  transaction(call: GrpcRequest<unknown>) {
    const maxDurationMs =
      ConfigController.getInstance().config?.transactions?.maxDurationMs ?? 60_000;
    // Registered like every other handler, but gRPC hands a duplex stream to it.
    new TransactionStream(call as unknown as TransactionCall, {
      adapter: this._activeAdapter,
      maxDurationMs,
      execute: (operation, request, transaction) =>
        this.executeInTransaction(operation, request, call.metadata, transaction),
      onAfterCommitErrors: errors => {
        for (const error of errors) {
          ConduitGrpcSdk.Logger.error(
            `Transaction committed but a follow-up action failed: ${error.message}`,
          );
        }
      },
      onRollbackError: error => {
        ConduitGrpcSdk.Logger.error(
          `Failed to roll back transaction: ${(error as Error)?.message ?? error}`,
        );
      },
    }).start();
  }

  /** Runs a query handler with the transaction attached to its call. */
  private executeInTransaction(
    operation: TransactionOperation,
    request: unknown,
    metadata: GrpcRequest<unknown>['metadata'],
    transaction: DatabaseTransaction,
  ): Promise<string> {
    const handler = this[operation] as (
      call: GrpcRequest<unknown>,
      callback: GrpcResponse<QueryResponse>,
    ) => Promise<void>;
    return new Promise<string>((resolve, reject) => {
      const call = { request, metadata, transaction };
      handler
        .call(this, call, (error, response) => {
          if (error) return reject(error);
          resolve(response?.result ?? '');
        })
        .catch(reject);
    });
  }

  async generateId(
    call: GrpcRequest<Empty>,
    callback: GrpcResponse<GetDatabaseTypeResponse>,
  ) {
    const result = this._activeAdapter.generateId();
    callback(null, { result });
  }

  private parseVectorIndex(index: VectorIndex): VectorIndexDefinition {
    return {
      field: index.field,
      dimensions: index.dimensions,
      similarity: index.similarity as VectorSimilarity,
      name: index.name,
      method: defaultVectorIndexMethod(index.method),
      filterFields: index.filterFields,
      options: index.options ? JSON.parse(index.options) : undefined,
    };
  }

  /** Resolves when this instance receives what the others announce. */
  private async registerInstanceSyncEvents() {
    this.grpcSdk.bus?.subscribe('database:request:schemas', () => {
      this._activeAdapter.registeredSchemas.forEach(schema => {
        // System schemas are registered by every replica itself, never shared.
        if (!shouldApplyIncomingSchema(schema.name, DATABASE_SYSTEM_SCHEMA_NAME_SET)) {
          return;
        }
        this._activeAdapter.publishSchema(schema as ConduitDatabaseSchema); // @dirty-type-cast
      });
    });
    try {
      this.grpcSdk.bus?.subscribe('database:create:schema', async schemaStr => {
        try {
          const syncSchema: ConduitDatabaseSchema = JSON.parse(schemaStr); // @dirty-type-cast
          if (
            !shouldApplyIncomingSchema(syncSchema.name, DATABASE_SYSTEM_SCHEMA_NAME_SET)
          ) {
            return;
          }
          delete (syncSchema as any).fieldHash;
          await this._activeAdapter.applyPeerSchema(syncSchema);
        } catch (e) {
          ConduitGrpcSdk.Logger.error(
            `Failed to synchronize created schema: ${parseErrorPayload(e).message}`,
          );
        }
      });
      this.grpcSdk.bus?.subscribe('database:create:view', async viewStr => {
        try {
          const viewData = JSON.parse(viewStr);
          await this._activeAdapter.createViewFromAdapter(viewData, true);
        } catch (e) {
          ConduitGrpcSdk.Logger.error(
            `Failed to synchronize created view: ${parseErrorPayload(e).message}`,
          );
        }
      });
      this.grpcSdk.bus?.subscribe('database:delete:schema', async schemaName => {
        try {
          await this._activeAdapter.deleteSchema(schemaName, false, '', true);
        } catch (e) {
          ConduitGrpcSdk.Logger.error(
            `Failed to synchronize deleted schema: ${parseErrorPayload(e).message}`,
          );
        }
      });
      // Redis takes subscriptions in order: with the last one, all are there
      await this.grpcSdk.bus?.subscribeAck(
        'database:delete:view',
        async (viewName: string) => {
          delete this._activeAdapter.views[viewName];
          this._activeAdapter.forgetViewAccess(viewName);
          if (this._activeAdapter instanceof MongooseAdapter) {
            this._activeAdapter.releaseViewModel(viewName);
          }
        },
      );
    } catch {
      ConduitGrpcSdk.Logger.error('Failed to synchronize schema');
    }
  }

  private onCoreHealthChange(state: HealthCheckStatus) {
    const boundFunctionRef = this.onCoreHealthChange.bind(this);
    if (state === HealthCheckStatus.SERVING) {
      this.schemaController = new SchemaController(this.grpcSdk, this._activeAdapter);
      this.customEndpointController = new CustomEndpointController(
        this.grpcSdk,
        this._activeAdapter,
      );
      this.realtimeService = new RealtimeService(this.grpcSdk, this._activeAdapter);
      this.adminRouter = new AdminHandlers(
        this.grpcServer,
        this.grpcSdk,
        this._activeAdapter,
        this.schemaController,
        this.customEndpointController,
        this.realtimeService,
      );
      void this.realtimeService.reconcile();
      this._databaseRouterWatchDispose?.();
      this._databaseRouterWatchDispose = this.grpcSdk.watchPeer(
        'router',
        serving => {
          if (!serving || this.userRouter) return;
          this.userRouter = new DatabaseRoutes(
            this.grpcServer,
            this._activeAdapter,
            this.grpcSdk,
            this.realtimeService,
          );
          this.schemaController?.setRouter(this.userRouter);
          this.customEndpointController?.setRouter(this.userRouter);
        },
        { edge: 'rising', syncInitialState: true },
      );
    } else {
      this._databaseRouterWatchDispose?.();
      this._databaseRouterWatchDispose = null;
      this.grpcSdk.core.healthCheckWatcher.once(
        'grpc-health-change:Core',
        boundFunctionRef,
      );
    }
  }

  async shutdown(): Promise<void> {
    await this.realtimeService?.shutdown();
  }

  private async collectMutationIds(
    model: MongooseSchema | SequelizeSchema,
    filterQuery: string,
    options: { userId?: string; scope?: string; transaction?: DatabaseTransaction },
  ): Promise<string[]> {
    return collectBoundedMutationIds({
      findPage: (skip, limit) =>
        model.findMany(filterQuery, {
          select: '_id',
          skip,
          limit,
          sort: { _id: 1 },
          userId: options.userId,
          scope: options.scope,
          transaction: options.transaction,
        }),
    });
  }

  /** Publishes a mutation event, or holds it until the caller's transaction commits. */
  private publishMutation(call: GrpcRequest<unknown>, channel: string, payload: string) {
    const transaction = transactionOf(call);
    if (transaction) {
      transaction.afterCommit(() => this.grpcSdk.bus?.publish(channel, payload));
      return;
    }
    this.grpcSdk.bus?.publish(channel, payload);
  }
}
